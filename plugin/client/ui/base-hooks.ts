import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import * as pluginClient from "@getpaseo/plugin/client";
import * as reactQuery from "@tanstack/react-query";
import { muxPaneSeenRpc, type OverviewAgent } from "../../shared/rpc.js";
import { OVERVIEW_QUERY_KEY, OVERVIEW_REFETCH_MS } from "../helpers.js";

/*
 * Leaf hooks shared by hooks.ts, remote-hosts.ts and remote-open.ts: foreground tracking, the overview's polling backoff
 * and the optimistic "seen" update. It imports none of those modules, so they never form an import cycle.
 */

const { useRpc } = pluginClient;
const { useQueryClient } = reactQuery;

interface VisibilityDocument {
  visibilityState?: string;
  addEventListener?(type: "visibilitychange", listener: () => void): void;
  removeEventListener?(type: "visibilitychange", listener: () => void): void;
}

function getVisibilityDocument(): VisibilityDocument | undefined {
  return (globalThis as { document?: VisibilityDocument }).document;
}

/**
 * True unless the app is backgrounded/inactive (RN AppState) or the page is hidden (Web visibilityState). Unrecognised
 * states (iOS reports `unknown` until its native module answers, `extension` in app extensions) count as foreground, so
 * the overview never stalls on "Loading…" waiting for an AppState change event that may not come.
 */
export function isForegroundState(
  appState: string | undefined = AppState?.currentState,
  visibilityState: string | undefined = getVisibilityDocument()?.visibilityState,
): boolean {
  const appActive = appState !== "background" && appState !== "inactive";
  const docVisible = visibilityState !== "hidden";
  return appActive && docVisible;
}

type ForegroundListener = (foreground: boolean) => void;

const foregroundListeners = new Set<ForegroundListener>();
let sharedAppState: string | undefined;
let detachForegroundSources: (() => void) | null = null;

function attachForegroundSources(): void {
  if (detachForegroundSources) return;
  sharedAppState = AppState?.currentState;
  const notify = () => {
    const next = isForegroundState(sharedAppState);
    for (const listener of foregroundListeners) listener(next);
  };
  const subscription = AppState?.addEventListener?.("change", (next) => {
    sharedAppState = next;
    notify();
  });
  const doc = getVisibilityDocument();
  doc?.addEventListener?.("visibilitychange", notify);
  detachForegroundSources = () => {
    subscription?.remove?.();
    doc?.removeEventListener?.("visibilitychange", notify);
    detachForegroundSources = null;
  };
}

function subscribeForeground(listener: ForegroundListener): () => void {
  foregroundListeners.add(listener);
  attachForegroundSources();
  return () => {
    foregroundListeners.delete(listener);
    if (foregroundListeners.size === 0) detachForegroundSources?.();
  };
}

/**
 * Tracks whether the app/page is in the foreground across React Native (`AppState`) and Web (`visibilitychange`).
 * Shares a single pair of platform listeners across all mounted callers; pass `enabled = false` to avoid subscribing.
 */
export function useAppForeground(enabled = true): boolean {
  const [foreground, setForeground] = useState(() => isForegroundState());
  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = subscribeForeground(setForeground);
    setForeground(isForegroundState(sharedAppState));
    return unsubscribe;
  }, [enabled]);
  return foreground;
}

export const OVERVIEW_RETRY_COUNT = 1;
export const OVERVIEW_ERROR_REFETCH_MAX_MS = 60_000;
export const overviewRetryDelay = (attempt: number): number => Math.min(1_000 * 2 ** attempt, 30_000);

export interface OverviewRefetchQuery {
  state: {
    status: string;
    errorUpdateCount?: number;
    dataUpdateCount?: number;
  };
}

interface ErrorBackoffTracker {
  lastDataUpdateCount: number;
  errorBaseline: number;
}

const overviewErrorBackoff = new WeakMap<object, ErrorBackoffTracker>();

/** Resets the exponential error-backoff tracker for an overview query cache entry (e.g. when the host reconnects). */
export function resetOverviewErrorBackoff(query: OverviewRefetchQuery | null | undefined): void {
  if (!query || typeof query !== "object" || !query.state) return;
  const { errorUpdateCount = 0, dataUpdateCount = 0 } = query.state;
  overviewErrorBackoff.set(query, {
    lastDataUpdateCount: dataUpdateCount,
    errorBaseline: errorUpdateCount,
  });
}

/** Capped exponential backoff interval for foreground overview polling while consecutive fetches fail. */
export function overviewErrorRefetchMs(consecutiveErrors: number): number {
  const step = Math.max(1, Math.min(consecutiveErrors, 10));
  return Math.min(OVERVIEW_REFETCH_MS * 2 ** step, OVERVIEW_ERROR_REFETCH_MAX_MS);
}

export const overviewRefetchInterval = (query: OverviewRefetchQuery): number | false => {
  const { status, errorUpdateCount = 0, dataUpdateCount = 0 } = query.state;
  let tracker = overviewErrorBackoff.get(query);

  if (!tracker) {
    tracker = {
      lastDataUpdateCount: dataUpdateCount,
      errorBaseline: status === "success" ? errorUpdateCount : 0,
    };
    overviewErrorBackoff.set(query, tracker);
  } else if (dataUpdateCount < tracker.lastDataUpdateCount || errorUpdateCount < tracker.errorBaseline) {
    tracker.lastDataUpdateCount = dataUpdateCount;
    tracker.errorBaseline = status === "success" ? errorUpdateCount : 0;
  } else if (status === "success") {
    tracker.lastDataUpdateCount = dataUpdateCount;
    tracker.errorBaseline = errorUpdateCount;
  } else if (dataUpdateCount > tracker.lastDataUpdateCount) {
    // A success happened while this callback wasn't running (e.g. while backgrounded); restart the streak fresh.
    tracker.lastDataUpdateCount = dataUpdateCount;
    tracker.errorBaseline = status === "error" ? Math.max(0, errorUpdateCount - 1) : errorUpdateCount;
  }

  if (status === "error") {
    return overviewErrorRefetchMs(Math.max(1, errorUpdateCount - tracker.errorBaseline));
  }
  if (status === "pending" && errorUpdateCount > tracker.errorBaseline) {
    // Initial load has no cached data so TanStack flips status to "pending" while a backoff retry is in flight;
    // keep the current backoff interval instead of snapping back to OVERVIEW_REFETCH_MS mid-flight.
    return overviewErrorRefetchMs(errorUpdateCount - tracker.errorBaseline);
  }
  return OVERVIEW_REFETCH_MS;
};

export type OverviewCache = {
  workspaces?: readonly {
    tabs: readonly {
      agents: readonly OverviewAgent[];
    }[];
  }[];
};

/** Pure cache update: clears `finishedUnseen` for matching agents without mutating unaffected objects. */
export function clearFinishedUnseenInOverview<T extends OverviewCache | undefined>(
  data: T,
  match: { terminalId?: string; agentId?: string },
): T {
  if (!data?.workspaces) return data;
  let changed = false;
  const workspaces = data.workspaces.map((workspace) => {
    let wsChanged = false;
    const tabs = workspace.tabs.map((tab) => {
      let tabChanged = false;
      const agents = tab.agents.map((agent) => {
        if (!agent.finishedUnseen) return agent;
        const hit =
          (match.terminalId !== undefined && agent.terminalId === match.terminalId) ||
          (match.agentId !== undefined && agent.paseoAgentId === match.agentId);
        if (!hit) return agent;
        tabChanged = true;
        return { ...agent, finishedUnseen: false };
      });
      if (!tabChanged) return tab;
      wsChanged = true;
      return { ...tab, agents };
    });
    if (!wsChanged) return workspace;
    changed = true;
    return { ...workspace, tabs };
  });
  return changed ? ({ ...data, workspaces } as T) : data;
}

/** Optimistically clears `finishedUnseen` in the overview cache and notifies the daemon (best-effort for older daemons). */
export function useMarkPaneSeen() {
  const queryClient = useQueryClient();
  const markSeen = useRpc(muxPaneSeenRpc);
  return useCallback(
    (input: { terminalId?: string; agentId?: string }) => {
      if (!input.terminalId && !input.agentId) return;
      // An overview fetch already in flight was computed before the daemon saw this; landing after the optimistic
      // write it would bring the dot back until the next refresh. Cancel it (synchronously) first.
      void queryClient.cancelQueries({ queryKey: OVERVIEW_QUERY_KEY }).catch(() => undefined);
      queryClient.setQueryData<OverviewCache | undefined>(OVERVIEW_QUERY_KEY, (prev) =>
        clearFinishedUnseenInOverview(prev, input),
      );
      try {
        void Promise.resolve(markSeen(input)).catch(() => undefined);
      } catch {
        // Older daemons without `mux.pane.seen`: ignore cleanly.
      }
    },
    [queryClient, markSeen],
  );
}
