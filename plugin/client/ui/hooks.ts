import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import type { PaseoApi } from "@getpaseo/client";
import * as pluginClient from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import * as reactQuery from "@tanstack/react-query";
import type { UseQueryOptions, UseQueryResult } from "@tanstack/react-query";
import { MUX_METADATA_KEY } from "../../shared/contracts.js";
import {
  muxChatReadyRpc,
  muxCompanionRpc,
  muxFoldersSuggestRpc,
  muxOverviewRpc,
  muxPaneSeenRpc,
  type OverviewAgent,
  type OverviewWorkspace,
} from "../../shared/rpc.js";
import { bindMuxChat, openMuxTerminal, type ResolveHome } from "../actions.js";
import { remotePollServerIds, type HostFilter } from "../view.js";
import {
  backendLabel,
  backendOf,
  errorMessage,
  localTerminalIdOnRemote,
  OVERVIEW_QUERY_KEY,
  OVERVIEW_REFETCH_MS,
  OVERVIEW_STALE_MS,
  remoteBoundIndex,
  remoteHostOf,
  remoteMuxProviders,
  resolveRemoteHost,
  rowActions,
  type CompanionAction,
  type RemoteAgentListEntry,
  type RemoteAgentSnapshot,
  type RemoteBoundChat,
  type RemoteBoundChats,
  type RemoteHostConnectionStatus,
  type RemoteHostResolution,
  type RemoteHostSummary,
  type RemoteHostTargetState,
  type RowActions,
} from "../helpers.js";
import type { Navigation } from "./styles.js";
import { useViewedAgentIds } from "../viewed-agents.js";

const { usePaseo, useRpc } = pluginClient;
const { useMutation, useQuery, useQueryClient } = reactQuery;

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

export type RemoteMachineStatus =
  | {
      readonly kind: "ready";
      readonly serverId: string;
      readonly hostLabel: string;
      readonly target: RemoteHostTargetState & { readonly serverId: string };
    }
  | {
      readonly kind: "loading";
      readonly serverId: string;
      readonly hostLabel: string;
    }
  | {
      readonly kind: "offline";
      readonly serverId: string;
      readonly hostLabel: string;
      readonly connectionStatus: RemoteHostConnectionStatus;
    }
  | {
      readonly kind: "missing-plugin";
      readonly serverId: string;
      readonly hostLabel: string;
    }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unmatched" }
  | {
      readonly kind: "query-error";
      readonly serverId: string;
      readonly hostLabel: string;
      readonly error: string;
    };

export interface RemoteHostsState {
  readonly supported: boolean;
  readonly currentServerId: string | null;
  readonly byMachine: ReadonlyMap<string, RemoteMachineStatus>;
  readonly refreshRemote: (serverId?: string) => void;
  readonly markMissingPlugin: (serverId: string) => void;
  readonly recordOptimisticBind: (
    serverId: string,
    localTerminalId: string,
    remoteAgentId: string,
    harness: string,
    sessionRef?: RemoteBoundChat["sessionRef"],
  ) => void;
}

export const REMOTE_HOST_QUERY_KEY_PREFIX = ["mux", "remote-host"] as const;
export const remoteHostQueryKey = (serverId: string) => ["mux", "remote-host", serverId] as const;
export const OPTIMISTIC_BIND_TTL_MS = 30_000;
/**
 * Remote hosts are polled less often than the local overview: each probe pages through every chat on that host, over
 * the network, just to rebuild the pane-to-chat index. Explicit refreshes and cross-host binds still refetch at once.
 */
export const REMOTE_HOST_REFETCH_MS = 30_000;
const REMOTE_HOST_PAGE_LIMIT = 200;
const REMOTE_HOST_MAX_PAGES = 50;

const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_HOSTS: readonly RemoteHostSummary[] = [];
const EMPTY_BY_MACHINE: ReadonlyMap<string, RemoteMachineStatus> = new Map();
const EMPTY_QUERY_RESULTS: readonly UseQueryResult<RemoteHostProbeData>[] = [];
/**
 * A cross-host bind can't reach the remote plugin's `mux.chat.ready` RPC (`getPaseoClient` only exposes Paseo's core
 * API), so the remote daemon flushes the replayed history after its own fallback delay (`BIND_HISTORY_FALLBACK_MS`,
 * 5s in server/session.ts) instead of at once. Expected: the chat opens first and its history arrives a few seconds later.
 */
const NOOP_READY = async () => undefined;

interface RemoteHostProbeData {
  readonly muxCapable: boolean;
  readonly muxProviders: ReadonlySet<string> | undefined;
  readonly boundAgents: RemoteBoundChats;
  readonly inactiveAgentIds: ReadonlySet<string>;
}

interface OptimisticBindEntry {
  readonly remoteAgentId: string;
  /** Harness adapter id of the bound pane (`claude`), so the row's harness check accepts the optimistic chat. */
  readonly harness: string;
  /** The native session the pane ran when bound, if known, so the row's session check still applies before the listing. */
  readonly sessionRef: RemoteBoundChat["sessionRef"];
  readonly recordedAt: number;
}

/** A host marked as lacking paseo-mux after a failed bind, and the probe data it was marked against. */
interface MissingPluginMark {
  readonly dataUpdatedAt: number;
  /** Sorted `mux-*` providers the host listed when marked; the mark clears only once that list changes. */
  readonly providersKey: string | null;
}

function providersKeyOf(providers: ReadonlySet<string> | undefined): string | null {
  return providers === undefined ? null : [...providers].sort().join(",");
}

function getPaseoClientFn(): ((serverId: string) => PaseoApi) | null {
  try {
    const fn = (pluginClient as Record<string, unknown>).getPaseoClient;
    return typeof fn === "function" ? (fn as (serverId: string) => PaseoApi) : null;
  } catch {
    return null;
  }
}

function hasUseQueriesFn(): boolean {
  try {
    return typeof (reactQuery as Record<string, unknown>).useQueries === "function";
  } catch {
    return false;
  }
}

function createSafeSdkHostsHook() {
  return (): { readonly supported: boolean; readonly hosts: readonly RemoteHostSummary[] } => {
    try {
      const hostsFn = (pluginClient as Record<string, unknown>).useHosts;
      const clientFn = (pluginClient as Record<string, unknown>).getPaseoClient;
      if (typeof hostsFn === "function" && typeof clientFn === "function") {
        return {
          supported: true,
          hosts: (hostsFn as () => readonly RemoteHostSummary[])(),
        };
      }
    } catch {
      // Older Paseo client or unit-test mock without `useHosts` / `getPaseoClient`.
    }
    return { supported: false, hosts: EMPTY_HOSTS };
  };
}

function createSafeQueriesHook() {
  return (
    queries: readonly UseQueryOptions<RemoteHostProbeData>[],
  ): readonly UseQueryResult<RemoteHostProbeData>[] => {
    let fn: unknown;
    try {
      fn = (reactQuery as Record<string, unknown>).useQueries;
    } catch {
      return EMPTY_QUERY_RESULTS;
    }
    if (typeof fn !== "function") return EMPTY_QUERY_RESULTS;
    return (
      fn as (opts: {
        queries: readonly UseQueryOptions<RemoteHostProbeData>[];
      }) => readonly UseQueryResult<RemoteHostProbeData>[]
    )({ queries });
  };
}

const useSafeSdkHosts = createSafeSdkHostsHook();
const useSafeQueries = createSafeQueriesHook();

function unwrapRemoteAgentSnapshot(entry: RemoteAgentListEntry): RemoteAgentSnapshot | null {
  if (typeof entry !== "object" || entry === null) return null;
  if ("agent" in entry && typeof entry.agent === "object" && entry.agent !== null) {
    return entry.agent;
  }
  return entry as RemoteAgentSnapshot;
}

function snapshotActivityMs(agent: RemoteAgentSnapshot): number {
  const updated = agent.updatedAt ? Date.parse(agent.updatedAt) || 0 : 0;
  const user = agent.lastUserMessageAt ? Date.parse(agent.lastUserMessageAt) || 0 : 0;
  if (updated > 0 || user > 0) return Math.max(updated, user);
  return agent.createdAt ? Date.parse(agent.createdAt) || 0 : 0;
}

function isFrozenMuxMetadata(metadata: RemoteAgentSnapshot["metadata"]): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  const mux = metadata[MUX_METADATA_KEY];
  if (!mux || typeof mux !== "object" || Array.isArray(mux)) return false;
  return (mux as Record<string, unknown>).outcome === "readonly";
}

function collectInactiveRemoteAgentIds(entries: readonly RemoteAgentListEntry[]): ReadonlySet<string> {
  const newestById = new Map<string, { agent: RemoteAgentSnapshot; activityMs: number }>();
  for (const entry of entries) {
    const agent = unwrapRemoteAgentSnapshot(entry);
    if (!agent || typeof agent.id !== "string" || !agent.id) continue;
    const activityMs = snapshotActivityMs(agent);
    const prev = newestById.get(agent.id);
    if (
      !prev ||
      activityMs > prev.activityMs ||
      (activityMs === prev.activityMs && (Boolean(agent.archivedAt) || !prev.agent.archivedAt))
    ) {
      newestById.set(agent.id, { agent, activityMs });
    }
  }
  const inactive = new Set<string>();
  for (const { agent } of newestById.values()) {
    if (agent.archivedAt || isFrozenMuxMetadata(agent.metadata)) {
      inactive.add(agent.id);
    }
  }
  return inactive;
}

async function probeRemoteHost(serverId: string): Promise<RemoteHostProbeData> {
  const getClient = getPaseoClientFn();
  if (!getClient) {
    throw new Error("Cross-host Paseo client is unavailable");
  }
  const client = getClient(serverId);
  const providersPromise = (async (): Promise<ReadonlySet<string> | undefined> => {
    try {
      const providersApi = (client as { providers?: { listAvailable?: () => Promise<{ providers?: readonly { provider: string; available?: boolean }[] }> } }).providers;
      const listAvailable = providersApi?.listAvailable;
      if (typeof listAvailable !== "function") return undefined;
      const res = await listAvailable.call(providersApi);
      if (!res || !Array.isArray(res.providers)) return undefined;
      return remoteMuxProviders(res.providers);
    } catch {
      return undefined;
    }
  })();

  const entries: RemoteAgentListEntry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < REMOTE_HOST_MAX_PAGES; page++) {
    const result = await client.agents.list({
      page: { limit: REMOTE_HOST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });
    if (Array.isArray(result.entries)) {
      entries.push(...(result.entries as unknown as RemoteAgentListEntry[]));
    }
    if (!result.pageInfo?.hasMore || !result.pageInfo?.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }

  const boundAgents = remoteBoundIndex(entries);
  const inactiveAgentIds = collectInactiveRemoteAgentIds(entries);
  const muxProviders = await providersPromise;
  if (muxProviders !== undefined) {
    return {
      muxCapable: muxProviders.size > 0,
      muxProviders,
      boundAgents,
      inactiveAgentIds,
    };
  }
  return {
    muxCapable: true,
    muxProviders: undefined,
    boundAgents,
    inactiveAgentIds,
  };
}

/**
 * `polling` is false for a host out of the Host filter's scope or while the app is in the background (see
 * {@link remotePollServerIds}): the query stays observed under the same key, so its cached probe still renders, but it
 * neither polls nor refetches on invalidation until it is back in scope.
 */
export function remoteHostQueryOptions(
  serverId: string,
  polling: boolean,
): UseQueryOptions<RemoteHostProbeData> {
  return {
    queryKey: remoteHostQueryKey(serverId),
    queryFn: () => probeRemoteHost(serverId),
    enabled: polling,
    retry: OVERVIEW_RETRY_COUNT,
    retryDelay: overviewRetryDelay,
    refetchInterval: polling ? remoteHostRefetchInterval : false,
    refetchIntervalInBackground: false,
    staleTime: OVERVIEW_STALE_MS,
  };
}

/** The overview's error backoff, but never more often than {@link REMOTE_HOST_REFETCH_MS}. */
const remoteHostRefetchInterval = (query: OverviewRefetchQuery): number | false => {
  const interval = overviewRefetchInterval(query);
  return interval === false ? false : Math.max(interval, REMOTE_HOST_REFETCH_MS);
};

function collectRemoteHcMachines(workspaces: readonly OverviewWorkspace[]): string[] {
  const seen = new Set<string>();
  for (const workspace of workspaces) {
    for (const tab of workspace.tabs) {
      for (const agent of tab.agents) {
        if (!agent.terminalId.startsWith("hc:")) continue;
        const machine = remoteHostOf(agent.terminalId);
        if (machine) seen.add(machine);
      }
    }
  }
  return [...seen];
}

/**
 * Puts a just-bound chat first for its pane until the remote host lists it (or the TTL runs out), so the row doesn't fall
 * back to "Attach chat" while the new chat is not yet in `agents.list`. Another chat already listed for the pane (an
 * older or frozen one) doesn't hide the new chat. The chat keeps the session the pane ran when bound, so a pane that has
 * since moved on to another session (`/new`) doesn't pick it up.
 */
function mergeOptimisticBinds(
  base: RemoteBoundChats,
  inactiveAgentIds: ReadonlySet<string>,
  optimistic: ReadonlyMap<string, OptimisticBindEntry> | undefined,
  nowMs: number,
): RemoteBoundChats {
  if (!optimistic || optimistic.size === 0) return base;
  let merged: Map<string, readonly RemoteBoundChat[]> | null = null;
  for (const [localTerminalId, entry] of optimistic) {
    if (nowMs - entry.recordedAt > OPTIMISTIC_BIND_TTL_MS) continue;
    if (inactiveAgentIds.has(entry.remoteAgentId)) continue;
    const listed = base.get(localTerminalId) ?? [];
    if (listed.some((chat) => chat.agentId === entry.remoteAgentId)) continue;
    if (!merged) merged = new Map(base);
    const optimisticChat: RemoteBoundChat = {
      agentId: entry.remoteAgentId,
      harness: entry.harness,
      sessionRef: entry.sessionRef,
      outcome: "active",
      activityMs: entry.recordedAt,
    };
    merged.set(localTerminalId, [optimisticChat, ...listed]);
  }
  return merged ?? base;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameRemoteHostResolution(a: RemoteHostResolution | undefined, b: RemoteHostResolution | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.status !== b.status) return false;
  if (a.status === "matched" || a.status === "offline") {
    const bh = (b as typeof a).host;
    return a.host.serverId === bh.serverId && a.host.label === bh.label && a.host.status === bh.status;
  }
  return true;
}

function sameStringIterableSet(
  a: ReadonlySet<string> | readonly string[] | undefined,
  b: ReadonlySet<string> | readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const setA = a instanceof Set ? a : new Set(a);
  const setB = b instanceof Set ? b : new Set(b);
  if (setA.size !== setB.size) return false;
  for (const value of setA) {
    if (!setB.has(value)) return false;
  }
  return true;
}

function sameBoundChat(a: RemoteBoundChat, b: RemoteBoundChat): boolean {
  return (
    a.agentId === b.agentId &&
    a.harness === b.harness &&
    a.outcome === b.outcome &&
    a.activityMs === b.activityMs &&
    a.sessionRef?.kind === b.sessionRef?.kind &&
    a.sessionRef?.value === b.sessionRef?.value
  );
}

function sameBoundChats(a: RemoteBoundChats | undefined, b: RemoteBoundChats | undefined): boolean {
  if (a === b) return true;
  const sizeA = a?.size ?? 0;
  const sizeB = b?.size ?? 0;
  if (sizeA !== sizeB) return false;
  if (a && b) {
    for (const [key, chats] of a) {
      const other = b.get(key);
      if (!other || other.length !== chats.length) return false;
      for (let i = 0; i < chats.length; i++) {
        if (!sameBoundChat(chats[i]!, other[i]!)) return false;
      }
    }
  }
  return true;
}

function sameRemoteTarget(
  a: RemoteHostTargetState & { readonly serverId: string },
  b: RemoteHostTargetState & { readonly serverId: string },
): boolean {
  if (a === b) return true;
  return (
    a.serverId === b.serverId &&
    a.muxCapable === b.muxCapable &&
    sameStringIterableSet(a.muxProviders, b.muxProviders) &&
    sameBoundChats(a.boundAgents, b.boundAgents)
  );
}

function sameRemoteMachineStatus(a: RemoteMachineStatus, b: RemoteMachineStatus): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "ambiguous":
    case "unmatched":
      return true;
    case "loading":
    case "missing-plugin": {
      const other = b as typeof a;
      return a.serverId === other.serverId && a.hostLabel === other.hostLabel;
    }
    case "offline": {
      const other = b as typeof a;
      return (
        a.serverId === other.serverId &&
        a.hostLabel === other.hostLabel &&
        a.connectionStatus === other.connectionStatus
      );
    }
    case "query-error": {
      const other = b as typeof a;
      return a.serverId === other.serverId && a.hostLabel === other.hostLabel && a.error === other.error;
    }
    case "ready": {
      const other = b as typeof a;
      return (
        a.serverId === other.serverId &&
        a.hostLabel === other.hostLabel &&
        sameRemoteTarget(a.target, other.target)
      );
    }
  }
}

function stabilizeByMachine(
  prev: ReadonlyMap<string, RemoteMachineStatus>,
  next: Map<string, RemoteMachineStatus>,
): ReadonlyMap<string, RemoteMachineStatus> {
  if (next.size === 0) {
    return prev.size === 0 ? prev : EMPTY_BY_MACHINE;
  }
  for (const [machine, status] of next) {
    const prevStatus = prev.get(machine);
    if (prevStatus && sameRemoteMachineStatus(prevStatus, status)) {
      next.set(machine, prevStatus);
    }
  }
  if (prev.size !== next.size) return next;
  const prevIter = prev.entries();
  for (const [machine, status] of next) {
    const step = prevIter.next();
    if (step.done || step.value[0] !== machine || step.value[1] !== status) {
      return next;
    }
  }
  return prev;
}

/**
 * Resolves remote `herdr-core` machines appearing in `workspaces` against configured Paseo hosts (`useHosts`) and probes
 * each online matched host (`getPaseoClient(serverId)`) in an isolated TanStack Query so one host's failure never blocks
 * local panes or other remote hosts. Degrades cleanly (`supported: false`) on older Paseo clients without multi-host APIs.
 * Only hosts in `hostFilter`'s scope poll, and only in the foreground (see {@link remotePollServerIds}).
 */
export function useRemoteHosts(
  workspaces: readonly OverviewWorkspace[],
  currentServerId?: string | null,
  hostFilter: HostFilter = "all",
): RemoteHostsState {
  const normalizedCurrentServerId = currentServerId ?? null;
  const foreground = useAppForeground();
  const queryClient = useQueryClient();
  const { supported: hasHostsSdk, hosts } = useSafeSdkHosts();
  const supported = hasHostsSdk && hasUseQueriesFn();

  const [missingPluginAt, setMissingPluginAt] = useState<ReadonlyMap<string, MissingPluginMark>>(() => new Map());
  const [optimisticBinds, setOptimisticBinds] = useState<
    ReadonlyMap<string, ReadonlyMap<string, OptimisticBindEntry>>
  >(() => new Map());
  const latestProbeRef = useRef<Map<string, MissingPluginMark>>(new Map());
  const prevMachinesRef = useRef<readonly string[]>(EMPTY_STRINGS);
  const prevMatchedServerIdsRef = useRef<readonly string[]>(EMPTY_STRINGS);
  const prevResolutionsRef = useRef<{
    readonly byMachine: ReadonlyMap<string, RemoteHostResolution>;
    readonly matchedServerIds: readonly string[];
  }>({ byMachine: new Map(), matchedServerIds: EMPTY_STRINGS });
  const prevByMachineRef = useRef<ReadonlyMap<string, RemoteMachineStatus>>(EMPTY_BY_MACHINE);

  const machines = useMemo(() => {
    const next = collectRemoteHcMachines(workspaces);
    if (sameStringArray(prevMachinesRef.current, next)) {
      return prevMachinesRef.current;
    }
    prevMachinesRef.current = next;
    return next;
  }, [workspaces]);

  const resolutions = useMemo(() => {
    const byMachine = new Map<string, RemoteHostResolution>();
    const nextMatchedServerIds: string[] = [];
    const seenServerIds = new Set<string>();
    if (supported) {
      for (const machine of machines) {
        const resolved = resolveRemoteHost(machine, hosts, normalizedCurrentServerId);
        byMachine.set(machine, resolved);
        if (resolved.status === "matched" && !seenServerIds.has(resolved.host.serverId)) {
          seenServerIds.add(resolved.host.serverId);
          nextMatchedServerIds.push(resolved.host.serverId);
        }
      }
    }
    const matchedServerIds = sameStringArray(prevMatchedServerIdsRef.current, nextMatchedServerIds)
      ? prevMatchedServerIdsRef.current
      : nextMatchedServerIds;
    prevMatchedServerIdsRef.current = matchedServerIds;

    const prev = prevResolutionsRef.current;
    if (prev.matchedServerIds === matchedServerIds && prev.byMachine.size === byMachine.size) {
      let allSame = true;
      const prevIter = prev.byMachine.entries();
      for (const [machine, resolved] of byMachine) {
        const step = prevIter.next();
        if (step.done || step.value[0] !== machine || !sameRemoteHostResolution(step.value[1], resolved)) {
          allSame = false;
          break;
        }
      }
      if (allSame) return prev;
    }

    const next = { byMachine, matchedServerIds };
    prevResolutionsRef.current = next;
    return next;
  }, [supported, machines, hosts, normalizedCurrentServerId]);

  const pollServerIds = useMemo(
    () => remotePollServerIds(resolutions.byMachine, hostFilter, foreground),
    [resolutions.byMachine, hostFilter, foreground],
  );
  const queries = useMemo(
    () => resolutions.matchedServerIds.map((serverId) => remoteHostQueryOptions(serverId, pollServerIds.has(serverId))),
    [resolutions.matchedServerIds, pollServerIds],
  );
  const queryResults = useSafeQueries(queries);

  const latestProbeByServer = new Map<string, MissingPluginMark>();
  resolutions.matchedServerIds.forEach((serverId, index) => {
    const result = queryResults[index];
    if (result && typeof result.dataUpdatedAt === "number") {
      latestProbeByServer.set(serverId, {
        dataUpdatedAt: result.dataUpdatedAt,
        providersKey: providersKeyOf(result.data?.muxProviders),
      });
    }
  });
  latestProbeRef.current = latestProbeByServer;

  const byMachine = useMemo(() => {
    const out = new Map<string, RemoteMachineStatus>();
    if (!supported) {
      for (const machine of machines) {
        out.set(machine, { kind: "unmatched" });
      }
      const stabilized = stabilizeByMachine(prevByMachineRef.current, out);
      prevByMachineRef.current = stabilized;
      return stabilized;
    }

    const resultByServerId = new Map<string, UseQueryResult<RemoteHostProbeData>>();
    resolutions.matchedServerIds.forEach((serverId, index) => {
      const result = queryResults[index];
      if (result) resultByServerId.set(serverId, result);
    });

    const statusByServerKey = new Map<string, RemoteMachineStatus>();
    const nowMs = Date.now();

    for (const machine of machines) {
      const resolved = resolutions.byMachine.get(machine);
      if (!resolved || resolved.status === "unmatched") {
        out.set(machine, { kind: "unmatched" });
        continue;
      }
      if (resolved.status === "ambiguous") {
        out.set(machine, { kind: "ambiguous" });
        continue;
      }
      if (resolved.status === "offline") {
        out.set(machine, {
          kind: "offline",
          serverId: resolved.host.serverId,
          hostLabel: resolved.host.label,
          connectionStatus: resolved.host.status,
        });
        continue;
      }

      if (resolved.status !== "matched") {
        out.set(machine, { kind: "unmatched" });
        continue;
      }

      const { serverId, label: hostLabel } = resolved.host;
      const cacheKey = `${serverId}\0${hostLabel}`;
      const cached = statusByServerKey.get(cacheKey);
      if (cached) {
        out.set(machine, cached);
        continue;
      }

      const result = resultByServerId.get(serverId);
      const data = result?.data;
      const mark = missingPluginAt.get(serverId);
      // A failed bind marks the host; a later probe clears the mark only when the host's mux providers changed (the
      // plugin was installed or updated). The same list as when marked would just offer the failing bind again.
      const autoRecovered =
        mark !== undefined &&
        data !== undefined &&
        (result?.dataUpdatedAt ?? 0) > mark.dataUpdatedAt &&
        data.muxProviders !== undefined &&
        data.muxProviders.size > 0 &&
        providersKeyOf(data.muxProviders) !== mark.providersKey;
      const isMarkedMissing = mark !== undefined && !autoRecovered;

      let status: RemoteMachineStatus;
      if (isMarkedMissing) {
        status = { kind: "missing-plugin", serverId, hostLabel };
      } else if (data === undefined && (Boolean(result?.error) || result?.isError)) {
        // A failed background refetch keeps its last good `data` (TanStack sets `error` alongside it): keep using it, so
        // a brief network drop doesn't hide every chat button on the host until the next successful poll.
        status = {
          kind: "query-error",
          serverId,
          hostLabel,
          error: errorMessage(result?.error),
        };
      } else if (data) {
        if (!data.muxCapable) {
          status = { kind: "missing-plugin", serverId, hostLabel };
        } else {
          const boundAgents = mergeOptimisticBinds(
            data.boundAgents,
            data.inactiveAgentIds,
            optimisticBinds.get(serverId),
            nowMs,
          );
          status = {
            kind: "ready",
            serverId,
            hostLabel,
            target: {
              serverId,
              muxCapable: true,
              ...(data.muxProviders !== undefined ? { muxProviders: data.muxProviders } : {}),
              boundAgents,
            },
          };
        }
      } else {
        status = { kind: "loading", serverId, hostLabel };
      }

      statusByServerKey.set(cacheKey, status);
      out.set(machine, status);
    }

    const stabilized = stabilizeByMachine(prevByMachineRef.current, out);
    prevByMachineRef.current = stabilized;
    return stabilized;
  }, [supported, machines, resolutions, queryResults, missingPluginAt, optimisticBinds]);

  const refreshRemote = useCallback(
    (serverId?: string) => {
      if (serverId !== undefined && !serverId) return;
      setMissingPluginAt((prev) => {
        if (prev.size === 0) return prev;
        if (!serverId) return new Map();
        if (!prev.has(serverId)) return prev;
        const next = new Map(prev);
        next.delete(serverId);
        return next;
      });
      if (!supported) return;
      const queryKey = serverId ? remoteHostQueryKey(serverId) : REMOTE_HOST_QUERY_KEY_PREFIX;
      try {
        void Promise.resolve(queryClient.invalidateQueries({ queryKey })).catch(() => undefined);
      } catch {
        // Ignore mock or torn-down QueryClient errors.
      }
    },
    [queryClient, supported],
  );

  const markMissingPlugin = useCallback((serverId: string) => {
    if (!serverId) return;
    const mark = latestProbeRef.current.get(serverId) ?? { dataUpdatedAt: 0, providersKey: null };
    setMissingPluginAt((prev) => {
      const current = prev.get(serverId);
      if (current && current.dataUpdatedAt === mark.dataUpdatedAt && current.providersKey === mark.providersKey) return prev;
      const next = new Map(prev);
      next.set(serverId, mark);
      return next;
    });
  }, []);

  const recordOptimisticBind = useCallback(
    (serverId: string, localTerminalId: string, remoteAgentId: string, harness: string, sessionRef?: RemoteBoundChat["sessionRef"]) => {
      if (!serverId || !localTerminalId || !remoteAgentId || !harness) return;
      const nowMs = Date.now();
      setOptimisticBinds((prev) => {
        const next = new Map<string, ReadonlyMap<string, OptimisticBindEntry>>();
        for (const [srv, byTerminal] of prev) {
          const kept = new Map<string, OptimisticBindEntry>();
          for (const [termId, entry] of byTerminal) {
            if (nowMs - entry.recordedAt <= OPTIMISTIC_BIND_TTL_MS) {
              kept.set(termId, entry);
            }
          }
          if (kept.size > 0) next.set(srv, kept);
        }
        const forServer = new Map(next.get(serverId));
        forServer.set(localTerminalId, { remoteAgentId, harness, sessionRef: sessionRef ?? null, recordedAt: nowMs });
        next.set(serverId, forServer);
        return next;
      });
    },
    [],
  );

  return useMemo(
    () => ({
      supported,
      currentServerId: normalizedCurrentServerId,
      byMachine,
      refreshRemote,
      markMissingPlugin,
      recordOptimisticBind,
    }),
    [supported, normalizedCurrentServerId, byMachine, refreshRemote, markMissingPlugin, recordOptimisticBind],
  );
}

interface CrossHostBindPlan {
  readonly serverId: string;
  readonly localTerminalId: string;
  readonly localPaneId: string;
  readonly preVerifiedMuxProviders: boolean;
}

const MISSING_PROVIDER_CODES = new Set([
  "provider_not_found",
  "unknown_provider",
  "provider_unregistered",
  "unsupported_provider",
  "missing_provider",
]);

/**
 * Whether a failed cross-host bind means the target host has no such mux provider (paseo-mux missing or too old), as
 * opposed to an ordinary bind error. Structured error codes decide when present; otherwise only messages that name
 * the provider registry itself count. Words like "not installed" or "missing" are left out on purpose: they also appear
 * in harness errors ("The Pi input companion is not installed") that a reinstall of paseo-mux wouldn't fix.
 */
function isMissingMuxProviderError(error: unknown, preVerifiedMuxProviders: boolean): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const rawCode = (error as { code?: unknown }).code;
    if (typeof rawCode === "string") {
      const code = rawCode.trim().toLowerCase();
      if (MISSING_PROVIDER_CODES.has(code)) return true;
      if (!preVerifiedMuxProviders && code === "provider_unavailable") return true;
    }
  }
  const userMsg =
    typeof error === "object" &&
    error !== null &&
    "userMessage" in error &&
    typeof (error as { userMessage?: unknown }).userMessage === "string"
      ? (error as { userMessage: string }).userMessage
      : "";
  const text = `${errorMessage(error)} ${userMsg}`;
  if (/\bunknown provider\b/i.test(text) || /\bno such provider\b/i.test(text)) return true;
  // "Provider mux-pi not found", "provider 'mux-pi' is not registered": the provider id, then the registry verdict.
  if (/\bprovider\s+["'`]?mux-[\w-]+["'`]?\s+(?:was\s+|is\s+)?(?:not found|not registered|unregistered|does not exist)\b/i.test(text)) {
    return true;
  }
  if (!preVerifiedMuxProviders && /\bprovider\s+["'`]?mux-[\w-]+["'`]?\s+(?:is\s+)?(?:unavailable|not available)\b/i.test(text)) {
    return true;
  }
  return false;
}

function resolveCrossHostAction(
  agent: OverviewAgent,
  navigation: Navigation,
  remoteHosts: RemoteHostsState | null | undefined,
): { actions: RowActions; target: RemoteHostTargetState & { readonly serverId: string } } | null {
  if (!remoteHosts?.supported || !agent.terminalId.startsWith("hc:")) return null;
  const machine = remoteHostOf(agent.terminalId);
  if (!machine) return null;
  const status = remoteHosts.byMachine.get(machine);
  if (status?.kind !== "ready") return null;
  const actions = rowActions(agent, {
    canNavigate: Boolean(navigation),
    remoteTarget: status.target,
    currentServerId: remoteHosts.currentServerId,
  });
  return { actions, target: status.target };
}

function resolveCrossHostBindPlan(
  agent: OverviewAgent,
  navigation: Navigation,
  remoteHosts: RemoteHostsState | null | undefined,
): CrossHostBindPlan | null {
  const resolved = resolveCrossHostAction(agent, navigation, remoteHosts);
  if (!resolved || resolved.actions.openAgent !== "bind" || !resolved.actions.serverId) return null;
  const localTerminalId = localTerminalIdOnRemote(agent.terminalId);
  if (!localTerminalId) return null;
  const localPaneId = localTerminalIdOnRemote(agent.paneId) ?? localTerminalId;
  return {
    serverId: resolved.actions.serverId,
    localTerminalId,
    localPaneId,
    preVerifiedMuxProviders: resolved.target.muxProviders !== undefined,
  };
}

type Toast = ReturnType<typeof useToast>;

/**
 * Prefix key of every `useOpenAgent` bind. The pane's terminal id lives in the mutation's variables, so any instance
 * (its row, its sheet, or the sheet reopened) can see an attach already in flight for the same pane.
 */
export const OPEN_AGENT_MUTATION_KEY = ["mux", "open-agent"] as const;

/** Toast after a cross-host attach: the remote daemon replays the history only after its fallback delay (see NOOP_READY). */
export const CROSS_HOST_HISTORY_HINT = "Chat attached on the other host. Its history can take a few seconds to appear.";

/** True when `variables` are those of an open-agent mutation for the pane `terminalId`. */
export function isOpenAgentVariablesFor(variables: unknown, terminalId: string): boolean {
  if (typeof variables !== "object" || variables === null) return false;
  const agent = (variables as { agent?: unknown }).agent;
  return typeof agent === "object" && agent !== null && (agent as { terminalId?: unknown }).terminalId === terminalId;
}

function openAgentMutationFilters(terminalId: string) {
  return {
    mutationKey: OPEN_AGENT_MUTATION_KEY,
    predicate: (mutation: { state: { variables?: unknown } }) => isOpenAgentVariablesFor(mutation.state.variables, terminalId),
  };
}

/** True while any `useOpenAgent` instance is attaching a chat to the pane `terminalId`. */
export function useOpenAgentInFlight(terminalId: string): boolean {
  // Read lazily: tests that mock `@tanstack/react-query` without `useIsMutating` still load this module.
  return reactQuery.useIsMutating(openAgentMutationFilters(terminalId)) > 0;
}

/** Opens a chat on another host; says so in a toast (and returns false) when the host shell declines the switch. */
function openRemoteAgentSafely(navigation: Navigation, agentId: string, serverId: string, toast: Toast): boolean {
  try {
    navigation?.openAgent({ agentId, serverId });
    return true;
  } catch (error) {
    toast.error(`Couldn't open the chat on the other host: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * Opens an agent's Paseo chat. An agent with none gets a chat bound to the running process (nothing new is started),
 * which then opens. For a remote `herdr-core` pane matched to an online mux-capable Paseo host, opens or attaches the
 * chat directly on that remote host (`serverId`) using its restored local `hc:<addr>` ID.
 */
export function useOpenAgent(
  navigation: Navigation,
  onChanged: () => void,
  remoteHosts?: RemoteHostsState | null,
) {
  const paseo = usePaseo();
  const ready = useRpc(muxChatReadyRpc);
  const markPaneSeen = useMarkPaneSeen();
  const queryClient = useQueryClient();
  const toast = useToast();
  const link = useMutation({
    mutationKey: OPEN_AGENT_MUTATION_KEY,
    mutationFn: async ({
      agent,
      label,
      crossHost,
    }: {
      agent: OverviewAgent;
      label: string;
      crossHost?: CrossHostBindPlan;
    }) => {
      const plan = crossHost ?? resolveCrossHostBindPlan(agent, navigation, remoteHosts);
      if (!plan) {
        return bindMuxChat(paseo, ready, agent, label);
      }
      const getClient = getPaseoClientFn();
      if (!getClient) {
        throw new Error("Cross-host Paseo client is unavailable");
      }
      const remoteClient = getClient(plan.serverId);
      try {
        return await bindMuxChat(
          remoteClient,
          NOOP_READY,
          { ...agent, terminalId: plan.localTerminalId, paneId: plan.localPaneId },
          label,
        );
      } catch (error) {
        if (isMissingMuxProviderError(error, plan.preVerifiedMuxProviders)) {
          remoteHosts?.markMissingPlugin(plan.serverId);
        }
        throw error;
      }
    },
    onSuccess: (agentId, { agent, crossHost }) => {
      const plan = crossHost ?? resolveCrossHostBindPlan(agent, navigation, remoteHosts);
      if (plan) {
        const harness = agent.provider?.startsWith("mux-") ? agent.provider.slice(4) : "";
        remoteHosts?.recordOptimisticBind(plan.serverId, plan.localTerminalId, agentId, harness, agent.sessionRef);
        remoteHosts?.refreshRemote(plan.serverId);
        // The "finished, unseen" state of a remote pane lives in this daemon (keyed by its `hc:<machine>/<addr>` id).
        markPaneSeen({ terminalId: agent.terminalId });
        onChanged();
        if (openRemoteAgentSafely(navigation, agentId, plan.serverId, toast)) {
          toast.show(CROSS_HOST_HISTORY_HINT, { variant: "info" });
        }
        return;
      }
      markPaneSeen({ terminalId: agent.terminalId });
      onChanged();
      navigation?.openAgent({ agentId });
    },
    // Options-level, so it still shows if the row or sheet that started the attach unmounted meanwhile.
    onError: (error) => toast.error(`Couldn't open a chat: ${errorMessage(error)}`),
  });
  const { mutate, isPending } = link;
  const open = useCallback(
    (agent: OverviewAgent, label: string) => {
      // `isPending` lags a render behind a double tap and is per instance; the mutation cache is neither.
      const inFlight = () => isPending || queryClient.isMutating(openAgentMutationFilters(agent.terminalId)) > 0;
      const crossHost = resolveCrossHostAction(agent, navigation, remoteHosts);
      if (crossHost) {
        const { actions, target } = crossHost;
        if (actions.openAgent === "open") {
          if (actions.serverId && actions.remoteAgentId) {
            markPaneSeen({ terminalId: agent.terminalId });
            openRemoteAgentSafely(navigation, actions.remoteAgentId, actions.serverId, toast);
            return;
          }
          if (agent.paseoAgentId) {
            markPaneSeen({ terminalId: agent.terminalId });
            navigation?.openAgent({ agentId: agent.paseoAgentId });
          }
          return;
        }
        if (actions.openAgent === "bind" && actions.serverId) {
          const localTerminalId = localTerminalIdOnRemote(agent.terminalId);
          if (!localTerminalId || inFlight()) return;
          const localPaneId = localTerminalIdOnRemote(agent.paneId) ?? localTerminalId;
          mutate({
            agent,
            label,
            crossHost: {
              serverId: actions.serverId,
              localTerminalId,
              localPaneId,
              preVerifiedMuxProviders: target.muxProviders !== undefined,
            },
          });
          return;
        }
        return;
      }
      if (agent.paseoAgentId) {
        markPaneSeen({ terminalId: agent.terminalId });
        navigation?.openAgent({ agentId: agent.paseoAgentId });
      } else if (!inFlight() && remoteHostOf(agent.terminalId) === null) {
        mutate({ agent, label });
      }
    },
    [navigation, remoteHosts, isPending, mutate, markPaneSeen, queryClient, toast],
  );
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

