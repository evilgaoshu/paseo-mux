import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { muxChatReadyRpc, muxFoldersSuggestRpc, muxOverviewRpc, muxCompanionRpc, muxPaneSeenRpc, type OverviewAgent } from "../../shared/rpc.js";
import { bindMuxChat, openMuxTerminal, type ResolveHome } from "../actions.js";
import { backendLabel, backendOf, errorMessage, OVERVIEW_QUERY_KEY, OVERVIEW_REFETCH_MS, OVERVIEW_STALE_MS, type CompanionAction } from "../helpers.js";
import type { Navigation } from "./styles.js";
import { useViewedAgentIds } from "../viewed-agents.js";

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
  appState: string | undefined = AppState.currentState,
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
  sharedAppState = AppState.currentState;
  const notify = () => {
    const next = isForegroundState(sharedAppState);
    for (const listener of foregroundListeners) listener(next);
  };
  const subscription = AppState.addEventListener?.("change", (next) => {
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

/** Capped exponential backoff interval for foreground overview polling while consecutive fetches fail. */
export function overviewErrorRefetchMs(consecutiveErrors: number): number {
  const step = Math.max(1, Math.min(consecutiveErrors, 10));
  return Math.min(OVERVIEW_REFETCH_MS * 2 ** step, OVERVIEW_ERROR_REFETCH_MAX_MS);
}

const overviewRefetchInterval = (query: OverviewRefetchQuery): number | false => {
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

/**
 * Query options for `useOverview`: pauses polling when backgrounded/hidden, backs off exponentially up to
 * `OVERVIEW_ERROR_REFETCH_MAX_MS` on consecutive foreground errors (resetting to `OVERVIEW_REFETCH_MS` on recovery),
 * caps per-fetch retries with exponential backoff, and keeps a short `staleTime`.
 */
export function overviewQueryOptions(foreground: boolean) {
  return {
    queryKey: OVERVIEW_QUERY_KEY,
    enabled: foreground,
    retry: OVERVIEW_RETRY_COUNT,
    retryDelay: overviewRetryDelay,
    refetchInterval: foreground ? overviewRefetchInterval : (false as const),
    refetchIntervalInBackground: false,
    staleTime: OVERVIEW_STALE_MS,
  };
}

/** The overview, refetched while in the foreground, plus a manual refresh whose spinner lasts until that fetch lands. */
export function useOverview() {
  const fetchOverview = useRpc(muxOverviewRpc);
  const foreground = useAppForeground();
  const viewed = useViewedAgentIds();
  // A new `select` per change of the viewed set makes TanStack re-run it on the cached data; the same set keeps it memoized.
  const select = useMemo(
    () => (data: Awaited<ReturnType<typeof fetchOverview>>) => maskViewedAgents(data, viewed),
    [viewed],
  );
  const query = useQuery({
    ...overviewQueryOptions(foreground),
    queryFn: () => fetchOverview({}),
    select,
  });
  const [manual, setManual] = useState(false);
  const mounted = useRef(true);
  const manualSeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { refetch } = query;
  const refresh = useCallback(() => {
    const seq = ++manualSeq.current;
    setManual(true);
    void Promise.resolve(refetch())
      .catch(() => undefined)
      .finally(() => {
        if (mounted.current && manualSeq.current === seq) setManual(false);
      });
  }, [refetch]);
  return { query, refresh, refreshing: manual };
}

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

/** Hides `finishedUnseen` for every agent in `viewed` (chats open and focused on this client); returns `data` itself when nothing changes. */
export function maskViewedAgents<T extends OverviewCache | undefined>(data: T, viewed: ReadonlySet<string>): T {
  let out = data;
  for (const agentId of viewed) out = clearFinishedUnseenInOverview(out, { agentId });
  return out;
}

/** Optimistically clears `finishedUnseen` in the overview cache and notifies the daemon (best-effort for older daemons). */
export function useMarkPaneSeen() {
  const queryClient = useQueryClient();
  const markSeen = useRpc(muxPaneSeenRpc);
  return useCallback(
    (input: { terminalId?: string; agentId?: string }) => {
      if (!input.terminalId && !input.agentId) return;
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

/**
 * Opens an agent's Paseo chat. An agent with none gets a chat bound to the running process (nothing new is started),
 * which then opens.
 */
export function useOpenAgent(navigation: Navigation, onChanged: () => void) {
  const paseo = usePaseo();
  const ready = useRpc(muxChatReadyRpc);
  const markPaneSeen = useMarkPaneSeen();
  const link = useMutation({
    mutationFn: ({ agent, label }: { agent: OverviewAgent; label: string }) => bindMuxChat(paseo, ready, agent, label),
    onSuccess: (agentId, { agent }) => {
      markPaneSeen({ terminalId: agent.terminalId });
      onChanged();
      navigation?.openAgent({ agentId });
    },
  });
  const { mutate, isPending } = link;
  const open = useCallback((agent: OverviewAgent, label: string) => {
    if (agent.paseoAgentId) {
      markPaneSeen({ terminalId: agent.terminalId });
      navigation?.openAgent({ agentId: agent.paseoAgentId });
    } else if (!isPending) {
      mutate({ agent, label });
    }
  }, [navigation, isPending, mutate, markPaneSeen]);
  return { link, open };
}

/** Turns a `~` path into the daemon's absolute path (the client can't know the daemon's home). */
export function useResolveHome(): ResolveHome {
  const suggest = useRpc(muxFoldersSuggestRpc);
  return useCallback(async (path: string) => (await suggest({ query: path })).resolved, [suggest]);
}

/** Copies text and says so in a toast; when the clipboard is unavailable, tells the user to select the text. */
export function useCopyText() {
  const toast = useToast();
  return useCallback(async (text: string, done = "Copied") => {
    try {
      await copyText(text);
      toast.show(done, { variant: "success" });
    } catch {
      toast.error("Couldn't copy. Select the text instead.");
    }
  }, [toast]);
}

/** Opens a backend pane as a Paseo terminal (the backend's attach command, no shell) and goes there. */
export function useOpenTerminal(navigation: Navigation) {
  const paseo = usePaseo();
  const resolveHome = useResolveHome();
  const markPaneSeen = useMarkPaneSeen();
  return useMutation({
    mutationFn: ({ agent, label, workspaceId }: { agent: OverviewAgent; label: string; workspaceId?: string }) =>
      openMuxTerminal(paseo, { cwd: agent.cwd, attach: agent.attach, name: `${backendLabel(backendOf(agent))}: ${label}`, terminalId: agent.terminalId, workspaceId }, resolveHome),
    onSuccess: (workspaceId, { agent }) => {
      markPaneSeen({ terminalId: agent.terminalId });
      navigation?.openWorkspace({ workspaceId });
    },
  });
}

/**
 * A leaf clock that re-arms after each tick with `intervalMs`, schedules no timer when `intervalMs` is null,
 * and pauses while the app is in the background.
 */
export function useTick(intervalMs: number | null): number {
  const [tick, setTick] = useState(0);
  const foreground = useAppForeground(intervalMs !== null);
  const paused = useRef(false);
  useEffect(() => {
    if (intervalMs === null) {
      paused.current = false;
      return;
    }
    if (!foreground) {
      paused.current = true;
      return;
    }
    if (paused.current) {
      paused.current = false;
      setTick((n) => n + 1);
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        if (cancelled) return;
        setTick((n) => n + 1);
        arm();
      }, intervalMs);
    };
    arm();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [intervalMs, foreground]);
  return tick;
}

export const PI_COMPANION_QUERY_KEY = ["mux", "pi-companion"] as const;

/**
 * Installs, updates or replaces the Pi input companion when the user presses the button; never otherwise. On success it
 * refreshes everything that shows the companion's state and says what to do next.
 */
export function useInstallCompanion() {
  const run = useRpc(muxCompanionRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (action: CompanionAction) => run({ action }),
    onSuccess: (status) => {
      void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: PI_COMPANION_QUERY_KEY });
      if (status.state === "current") toast.show("Companion installed. Run /reload in Pi agents, or restart them from ⋯.", { variant: "success" });
      else toast.error(`The companion is still ${status.state}${status.path ? ` at ${status.path}` : ""}.`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
}

