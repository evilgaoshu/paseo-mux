import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import * as reactQuery from "@tanstack/react-query";
import {
  muxCompanionRpc,
  muxFoldersSuggestRpc,
  muxHooksRpc,
  muxOverviewRpc,
  type MuxHooksOutput,
  type OverviewAgent,
} from "../../shared/rpc.js";
import { openMuxTerminal, type ResolveHome } from "../actions.js";
import { openWorkspaceTerminal } from "../terminal-focus.js";
import { errorMessage, OVERVIEW_QUERY_KEY, OVERVIEW_STALE_MS } from "../helpers.js";
import { backendLabel, backendOf } from "../helpers-backend.js";
import type { CompanionAction } from "../helpers-companion.js";
import type { Navigation } from "./styles.js";
import { useViewedAgentIds, useViewedTerminalIds } from "../viewed-agents.js";
import {
  acquireOverviewSubscription,
  getOverviewSubscriptionStatus,
  isOverviewSubscriptionManaged,
  reconnectOverviewSubscriptionNow,
  useOverviewSubscriptionSnapshot,
} from "../overview-subscription.js";
import {
  classifyOverviewFreshness,
  hostRecoveryCoordinator,
  nextReconnectEpisode,
  resolveCurrentHostStatus,
  type CurrentHostStatus,
  type HostStatusSummary,
  type OverviewFreshness,
  type ReconnectEpisode,
} from "../overview-freshness.js";
import { notifyViewerHostRecovery } from "../viewer-subscription.js";
import {
  clearFinishedUnseenInOverview,
  OVERVIEW_RETRY_COUNT,
  overviewRefetchInterval,
  overviewRetryDelay,
  resetOverviewErrorBackoff,
  useAppForeground,
  useMarkPaneSeen,
  type OverviewCache,
  type OverviewRefetchQuery,
} from "./base-hooks.js";
import { useWindowAttention } from "./window-focus.js";

// The remote-host and open-agent hooks live in their own modules; this file stays the import surface for both.
export {
  clearFinishedUnseenInOverview,
  isForegroundState,
  OVERVIEW_ERROR_REFETCH_MAX_MS,
  OVERVIEW_RETRY_COUNT,
  overviewErrorRefetchMs,
  overviewRetryDelay,
  resetOverviewErrorBackoff,
  useAppForeground,
  useMarkPaneSeen,
  type OverviewCache,
  type OverviewRefetchQuery,
} from "./base-hooks.js";
export type { CurrentHostStatus, OverviewFreshness } from "../overview-freshness.js";
export { useRemoteHosts, type RemoteHostsState } from "./remote-hosts.js";
export {
  OPTIMISTIC_BIND_TTL_MS,
  REMOTE_HOST_QUERY_KEY_PREFIX,
  REMOTE_HOST_REFETCH_MS,
  remoteHostQueryKey,
  remoteHostQueryOptions,
} from "./remote-hosts-probe.js";
export type { RemoteMachineStatus } from "./remote-hosts-stability.js";
export {
  CROSS_HOST_HISTORY_HINT,
  isOpenAgentVariablesFor,
  OPEN_AGENT_MUTATION_KEY,
  useOpenAgent,
  useOpenAgentInFlight,
} from "./remote-open.js";
export {
  isWindowFocused,
  useWindowAttention,
  WINDOW_ATTENTION_CHECK_MS,
  WINDOW_IDLE_MS,
} from "./window-focus.js";

const { usePaseo, useRpc } = pluginClient;
const { useMutation, useQuery, useQueryClient } = reactQuery;
const EMPTY_HOST_LIST: readonly HostStatusSummary[] = [];

function useSafeHostList(): readonly HostStatusSummary[] {
  try {
    const hostsFn = (pluginClient as Record<string, unknown>).useHosts;
    if (typeof hostsFn === "function") {
      const hosts = (hostsFn as () => unknown)();
      return Array.isArray(hosts) ? (hosts as readonly HostStatusSummary[]) : EMPTY_HOST_LIST;
    }
  } catch {
    // Older Paseo client or unit-test mock without `useHosts`.
  }
  return EMPTY_HOST_LIST;
}

/**
 * Safely reads the connection status of `hostId` from Paseo's `useHosts()` hook.
 * Returns `null` on older Paseo hosts without `useHosts` or when `hostId` is omitted/unmatched.
 */
export function useCurrentHostStatus(hostId?: string | null): CurrentHostStatus {
  const hosts = useSafeHostList();
  return resolveCurrentHostStatus(hosts, hostId);
}

/**
 * Query options for `useOverview`: disables fetching when backgrounded/hidden (`foreground = false`), pauses periodic
 * polling when a visible desktop window is blurred or idle (`active = false`, letting the server's 60 s `statePoll`
 * lease expire cleanly), disables both mount-time and interval unary `mux.overview` polling while an active window is
 * managed by the live push subscription (`subscriptionManaged = true`, preventing startup race overwrites and 60 s
 * unary poll-lease pinning while keeping explicit manual `refetch()` working), backs off exponentially up to
 * `OVERVIEW_ERROR_REFETCH_MAX_MS` on consecutive active errors (resetting to `OVERVIEW_REFETCH_MS` on recovery), caps
 * per-fetch retries with exponential backoff, and keeps a short `staleTime`.
 */
export function overviewQueryOptions(foreground: boolean, active = foreground, subscriptionManaged = false) {
  const managedActive = foreground && active && subscriptionManaged;
  return {
    queryKey: OVERVIEW_QUERY_KEY,
    enabled: foreground && !managedActive,
    retry: OVERVIEW_RETRY_COUNT,
    retryDelay: overviewRetryDelay,
    refetchInterval: foreground && active && !subscriptionManaged ? overviewRefetchInterval : (false as const),
    refetchIntervalInBackground: false,
    staleTime: OVERVIEW_STALE_MS,
  };
}

/** The overview, driven by the host push subscription when live (falling back to foreground polling), plus a manual refresh whose spinner lasts until that fetch lands. */
export function useOverview(hostId?: string | null) {
  const normalizedHostId = hostId ?? null;
  const fetchOverview = useRpc(muxOverviewRpc);
  const queryClient = useQueryClient();
  const queryClientRef = useRef(queryClient);
  queryClientRef.current = queryClient;
  const foreground = useAppForeground();
  const attended = useWindowAttention(foreground);
  const activePolling = foreground && attended;
  const hostStatus = useCurrentHostStatus(normalizedHostId);
  const { status: subStatus, transientFallback: subTransientFallback } = useOverviewSubscriptionSnapshot();
  const subscriptionManaged = isOverviewSubscriptionManaged(subStatus);
  const viewed = useViewedAgentIds();
  const viewedTerminals = useViewedTerminalIds();
  // A new `select` per change of the viewed sets makes TanStack re-run it on the cached data; the same sets keep it memoized.
  const select = useMemo(
    () => (data: Awaited<ReturnType<typeof fetchOverview>>) => maskViewedAgents(data, viewed, viewedTerminals),
    [viewed, viewedTerminals],
  );
  const query = useQuery({
    ...overviewQueryOptions(foreground, attended, subscriptionManaged),
    queryFn: () => fetchOverview({}),
    select,
  });
  const [manual, setManual] = useState(false);
  const [, setGraceVersion] = useState(0);
  const mounted = useRef(true);
  const manualSeq = useRef(0);
  const prevActivePolling = useRef(activePolling);
  const { refetch } = query;
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;
  const latestRecoveryStateRef = useRef<{
    hostId: string | null;
    hostStatus: CurrentHostStatus;
    activePolling: boolean;
  }>({ hostId: normalizedHostId, hostStatus, activePolling });
  latestRecoveryStateRef.current = { hostId: normalizedHostId, hostStatus, activePolling };
  const deferredRecoveryTimerRef = useRef<{ hostId: string | null; timer: ReturnType<typeof setTimeout> } | null>(null);
  const episodeRef = useRef<{ hostId: string | null; episode: ReconnectEpisode | null }>({
    hostId: normalizedHostId,
    episode: null,
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const pending = deferredRecoveryTimerRef.current;
      if (pending) {
        clearTimeout(pending.timer);
        deferredRecoveryTimerRef.current = null;
        hostRecoveryCoordinator.cancelDeferred(pending.hostId);
      }
    };
  }, []);
  useEffect(() => {
    if (!activePolling) return;
    return acquireOverviewSubscription({
      getTarget: () => queryClientRef.current,
      setQueryData: (queryKey, data) => {
        const client = queryClientRef.current as { setQueryData?: (key: readonly unknown[], value: unknown) => unknown } | null;
        return client?.setQueryData?.(queryKey, data);
      },
    });
  }, [activePolling]);
  useEffect(() => {
    const executeHostRecoverySync = (recoveredHostId: string | null) => {
      notifyViewerHostRecovery(recoveredHostId);
      const client = queryClientRef.current as {
        getQueryCache?: () => {
          find?: (filters: { queryKey: readonly unknown[] }) => OverviewRefetchQuery | undefined;
        };
      } | null;
      const entry = client?.getQueryCache?.()?.find?.({ queryKey: OVERVIEW_QUERY_KEY });
      if (entry) resetOverviewErrorBackoff(entry);
      if (!reconnectOverviewSubscriptionNow()) {
        void Promise.resolve(refetchRef.current({ cancelRefetch: false })).catch(() => undefined);
      }
    };

    if (!activePolling || hostStatus !== "online") {
      const pending = deferredRecoveryTimerRef.current;
      if (pending && pending.hostId === normalizedHostId) {
        clearTimeout(pending.timer);
        deferredRecoveryTimerRef.current = null;
        hostRecoveryCoordinator.cancelDeferred(normalizedHostId);
      }
    }

    const decision = hostRecoveryCoordinator.observe(normalizedHostId, hostStatus, activePolling, Date.now());
    if (decision.action === "sync") {
      executeHostRecoverySync(normalizedHostId);
    } else if (decision.action === "defer") {
      const prev = deferredRecoveryTimerRef.current;
      if (prev) {
        clearTimeout(prev.timer);
        hostRecoveryCoordinator.cancelDeferred(prev.hostId);
      }
      const timer = setTimeout(() => {
        deferredRecoveryTimerRef.current = null;
        const latest = latestRecoveryStateRef.current;
        const followUp = hostRecoveryCoordinator.consumeDeferred(
          normalizedHostId,
          latest.hostId === normalizedHostId ? latest.hostStatus : null,
          latest.activePolling,
          Date.now(),
        );
        if (followUp.action === "sync") {
          executeHostRecoverySync(normalizedHostId);
        }
      }, decision.deferMs);
      deferredRecoveryTimerRef.current = { hostId: normalizedHostId, timer };
    }
  }, [normalizedHostId, hostStatus, activePolling]);
  useEffect(() => {
    const wasActive = prevActivePolling.current;
    prevActivePolling.current = activePolling;
    // Refresh immediately when focus/activity or visibility returns after polling was paused.
    // When the overview subscription is supported ("connecting" / "live"), the 0 -> 1 re-acquire
    // above already triggers an immediate fresh server snapshot (avoiding a redundant unary RPC).
    // `cancelRefetch: false` coalesces with any fetch TanStack already started on `enabled: false -> true`.
    if (!wasActive && activePolling) {
      const currentSubStatus = getOverviewSubscriptionStatus();
      if (currentSubStatus === "unsupported" || currentSubStatus === "fallback") {
        void Promise.resolve(refetch({ cancelRefetch: false })).catch(() => undefined);
      }
    }
  }, [activePolling, refetch]);

  const nowMs = Date.now();
  const hasData = Boolean(query.data);
  const lastUpdatedAt = query.dataUpdatedAt ?? 0;
  const dataUpdateCount = (query as { dataUpdateCount?: number }).dataUpdateCount;
  const prevEpisode = episodeRef.current.hostId === normalizedHostId ? episodeRef.current.episode : null;
  const episode = nextReconnectEpisode(prevEpisode, {
    hasData,
    hostStatus,
    subscriptionStatus: subStatus,
    subscriptionTransientFallback: subTransientFallback,
    nowMs,
    lastUpdatedAt,
    dataUpdateCount,
    queryError: query.error,
  });
  episodeRef.current = { hostId: normalizedHostId, episode };
  const rawFreshness = classifyOverviewFreshness({
    hasData,
    lastUpdatedAt,
    queryError: query.error,
    episode,
    nowMs,
  });
  const freshness = useMemo<OverviewFreshness>(
    () => ({
      kind: rawFreshness.kind,
      stale: rawFreshness.stale,
      reconnecting: rawFreshness.reconnecting,
      reason: rawFreshness.reason,
      graceRemainingMs: rawFreshness.graceRemainingMs,
    }),
    [
      rawFreshness.kind,
      rawFreshness.stale,
      rawFreshness.reconnecting,
      rawFreshness.reason,
      rawFreshness.graceRemainingMs,
    ],
  );
  const episodeSinceMs = episode?.sinceMs ?? null;
  const hasGracePending = rawFreshness.graceRemainingMs !== null;
  const graceRemainingMsRef = useRef<number | null>(rawFreshness.graceRemainingMs);
  graceRemainingMsRef.current = rawFreshness.graceRemainingMs;
  useEffect(() => {
    if (episodeSinceMs === null || !hasGracePending) return;
    const delayMs = Math.max(0, graceRemainingMsRef.current ?? 0);
    const timer = setTimeout(() => {
      setGraceVersion((n) => n + 1);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [episodeSinceMs, hasGracePending]);

  const refresh = useCallback(() => {
    const seq = ++manualSeq.current;
    setManual(true);
    void Promise.resolve(refetch())
      .catch(() => undefined)
      .finally(() => {
        if (mounted.current && manualSeq.current === seq) setManual(false);
      });
  }, [refetch]);
  return { query, refresh, refreshing: manual, freshness };
}

/** Hides `finishedUnseen` for every agent in `viewed` and every terminal in `viewedTerminals` (chats open and focused on this client); returns `data` itself when nothing changes. */
export function maskViewedAgents<T extends OverviewCache | undefined>(
  data: T,
  viewed: ReadonlySet<string>,
  viewedTerminals?: ReadonlySet<string>,
): T {
  let out = data;
  for (const agentId of viewed) out = clearFinishedUnseenInOverview(out, { agentId });
  if (viewedTerminals) {
    for (const terminalId of viewedTerminals) out = clearFinishedUnseenInOverview(out, { terminalId });
  }
  return out;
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
    onSuccess: ({ workspaceId, terminalId }, { agent }) => {
      markPaneSeen({ terminalId: agent.terminalId });
      openWorkspaceTerminal(navigation, workspaceId, terminalId);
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

export type CompanionMutationRequest =
  | CompanionAction
  | { action: CompanionAction | "reload"; target?: { terminalId: string; paneId: string } };

/**
 * Installs, updates, replaces, or reloads the Pi input companion when the user presses the button; never otherwise.
 * On success it refreshes everything that shows the companion's state and reports the reload outcome when targeted.
 */
export function useInstallCompanion() {
  const run = useRpc(muxCompanionRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (request: CompanionMutationRequest) =>
      typeof request === "string" ? run({ action: request }) : run(request),
    onSuccess: (status, request) => {
      void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: PI_COMPANION_QUERY_KEY });
      const action = typeof request === "string" ? request : request.action;
      if (status.state !== "current") {
        toast.error(`The companion is still ${status.state}${status.path ? ` at ${status.path}` : ""}.`);
        return;
      }
      if (action === "reload") {
        if (status.reload?.status === "reloaded") {
          toast.show("Pi reloaded; companion active.", { variant: "success" });
        } else {
          const detail = status.reload?.reason ? `${status.reload.reason} ` : "";
          toast.show(`${detail}Run /reload in Pi or restart it.`, { variant: "warning" });
        }
        return;
      }
      if (status.reload?.status === "reloaded") {
        toast.show("Companion installed and Pi reloaded.", { variant: "success" });
      } else if (status.reload?.status === "skipped") {
        const reason = status.reload.reason ? ` (${status.reload.reason})` : "";
        toast.show(`Companion installed. Auto-reload skipped${reason} — run /reload in Pi.`, { variant: "success" });
      } else if (status.reload?.status === "failed") {
        const reason = status.reload.reason ? ` (${status.reload.reason})` : "";
        toast.show(`Companion installed, but auto-reload didn't complete${reason} — run /reload in Pi.`, { variant: "warning" });
      } else {
        toast.show("Companion installed. Run /reload in Pi agents, or restart them from ⋯.", { variant: "success" });
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
}

export const SESSION_HOOKS_QUERY_KEY = ["mux", "session-hooks"] as const;
const DIAGNOSTICS_QUERY_KEY = ["mux", "diagnostics"] as const;

export type SessionHooksMutationInput = {
  action: "install" | "remove";
  targets?: string[];
};

/** Read-only status of optional session hooks across all supported agents. Never writes to disk. */
export function useSessionHooksStatus(enabled = true) {
  const fetchHooks = useRpc(muxHooksRpc);
  return useQuery({
    queryKey: SESSION_HOOKS_QUERY_KEY,
    enabled,
    queryFn: () => fetchHooks({ action: "status" }),
  });
}

/**
 * Installs, updates, or removes optional session hooks only after explicit user confirmation.
 * Updates and invalidates session-hook, overview, and diagnostics queries and surfaces a summary toast.
 */
export function useSessionHooksAction() {
  const run = useRpc(muxHooksRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (input: SessionHooksMutationInput) => run(input),
    onSuccess: (result: MuxHooksOutput) => {
      const client = queryClient as { setQueryData?: (key: readonly unknown[], value: unknown) => unknown };
      client.setQueryData?.(SESSION_HOOKS_QUERY_KEY, result);
      void queryClient.invalidateQueries({ queryKey: SESSION_HOOKS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: DIAGNOSTICS_QUERY_KEY });
      if (!result.ok) {
        toast.error(result.summary || "Session hook update completed with errors.");
        return;
      }
      const hasSkipped = result.results.some((entry) => entry.outcome === "skipped");
      if (hasSkipped || result.notices.length > 0) {
        toast.show(result.summary, { variant: "warning" });
      } else {
        toast.show(result.summary, { variant: "success" });
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
}

