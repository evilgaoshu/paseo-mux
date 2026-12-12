import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pluginClient from "@getpaseo/plugin/client";
import * as reactQuery from "@tanstack/react-query";
import type { UseQueryOptions, UseQueryResult } from "@tanstack/react-query";
import { MUX_METADATA_KEY } from "../../shared/contracts.js";
import {
  agentActivityMs,
  filterAliasTargetHosts,
  normalizeRemoteHostAliases,
  summarizeRemoteMuxProviders,
  unwrapAgentEntry,
  validateRemoteHostAlias,
  type RemoteHostAliases,
  type RemoteMuxProviderSummary,
  type RemoteProviderEntry,
} from "../../shared/remote.js";
import type { BackendKind, OverviewWorkspace } from "../../shared/rpc.js";
import { muxSettings } from "../../shared/settings.js";
import { remotePollServerIds, type BackendFilter, type HostFilter } from "../view.js";
import {
  errorMessage,
  localTerminalIdOnRemote,
  OVERVIEW_STALE_MS,
  pickRemoteBoundChat,
  remoteBoundIndex,
  remoteHostOf,
  resolveRemoteHost,
  type RemoteAgentListEntry,
  type RemoteAgentSnapshot,
  type RemoteBoundChat,
  type RemoteBoundChats,
  type RemoteHostConnectionStatus,
  type RemoteHostResolution,
  type RemoteHostSummary,
  type RemoteHostTargetState,
} from "../helpers.js";
import { setLocalHostId, syncRemoteHostAliases, syncRemoteHostMappings } from "../cross-host-viewer.js";
import {
  OVERVIEW_RETRY_COUNT,
  overviewRefetchInterval,
  overviewRetryDelay,
  useAppForeground,
  type OverviewRefetchQuery,
} from "./base-hooks.js";
import { useWindowAttention } from "./window-focus.js";

// Derived from the SDK: Paseo's compiler can't resolve @getpaseo/client in an install without node_modules (#152).
type PaseoApi = ReturnType<typeof pluginClient.getPaseoClient>;

const { useQueryClient } = reactQuery;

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
  | {
      /**
       * paseo-mux is installed on the host (it lists `mux-*` providers), but reports every one of them unavailable,
       * e.g. no terminal backend (tmux, herdr-core, Rex) is reachable there. No bind is offered, as for `missing-plugin`.
       */
      readonly kind: "no-backend";
      readonly serverId: string;
      readonly hostLabel: string;
      /** The reason the host gave for its mux providers being unavailable, if any. */
      readonly reason: string | null;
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
  /** Non-self configured Paseo hosts available as explicit alias targets. */
  readonly availableHosts?: readonly RemoteHostSummary[];
  /** Saved `machine -> serverId` aliases from host-scoped Mux settings. */
  readonly aliases?: RemoteHostAliases;
  /** Whether alias edits can be saved right now (`useSettings(muxSettings)` is ready). */
  readonly canEditAliases?: boolean;
  /** Whether an alias settings write is currently in flight. */
  readonly savingAliases?: boolean;
  /** Last settings save error while editing remote host aliases. */
  readonly aliasSaveError?: string | null;
  /** Save an explicit `machine -> serverId` alias; rejects self-host or unknown hosts. */
  readonly setAlias?: (machine: string, serverId: string) => Promise<boolean>;
  /** Remove a saved alias for `machine`. */
  readonly removeAlias?: (machine: string) => Promise<boolean>;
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
const EMPTY_MACHINE_BACKENDS: ReadonlyMap<string, ReadonlySet<BackendKind>> = new Map();
const EMPTY_HOSTS: readonly RemoteHostSummary[] = [];
const EMPTY_ALIASES: RemoteHostAliases = {};
const EMPTY_BY_MACHINE: ReadonlyMap<string, RemoteMachineStatus> = new Map();
const EMPTY_QUERY_RESULTS: readonly UseQueryResult<RemoteHostProbeData>[] = [];

interface RemoteHostProbeData {
  readonly muxCapable: boolean;
  readonly muxProviders: ReadonlySet<string> | undefined;
  /**
   * Set when the host lists `mux-*` providers but none is available (paseo-mux installed, no usable backend), with the
   * reason the host gave; null otherwise (usable providers, none listed, or the listing is unknown).
   */
  readonly noBackend: { readonly reason: string | null } | null;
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

export function getPaseoClientFn(): ((serverId: string) => PaseoApi) | null {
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

type MuxSettingsState = pluginClient.SettingsState<typeof muxSettings.schema>;

function createSafeSettingsHook() {
  return (): MuxSettingsState | null => {
    try {
      const settingsFn = (pluginClient as Record<string, unknown>).useSettings;
      if (typeof settingsFn === "function") {
        return (settingsFn as typeof pluginClient.useSettings)(muxSettings);
      }
    } catch {
      // Older Paseo client or unit-test mock without `useSettings`.
    }
    return null;
  };
}

const useSafeSdkHosts = createSafeSdkHostsHook();
const useSafeQueries = createSafeQueriesHook();
const useSafeSettings = createSafeSettingsHook();

function isFrozenMuxMetadata(metadata: RemoteAgentSnapshot["metadata"]): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  const mux = metadata[MUX_METADATA_KEY];
  if (!mux || typeof mux !== "object" || Array.isArray(mux)) return false;
  return (mux as Record<string, unknown>).outcome === "readonly";
}

function collectInactiveRemoteAgentIds(entries: readonly RemoteAgentListEntry[]): ReadonlySet<string> {
  const newestById = new Map<string, { agent: RemoteAgentSnapshot; activityMs: number }>();
  for (const entry of entries) {
    const agent = unwrapAgentEntry(entry);
    if (!agent || typeof agent.id !== "string" || !agent.id) continue;
    const activityMs = agentActivityMs(agent);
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
  const providersPromise = (async (): Promise<RemoteMuxProviderSummary | undefined> => {
    try {
      const providersApi = (client as { providers?: { listAvailable?: () => Promise<{ providers?: readonly RemoteProviderEntry[] }> } }).providers;
      const listAvailable = providersApi?.listAvailable;
      if (typeof listAvailable !== "function") return undefined;
      const res = await listAvailable.call(providersApi);
      if (!res || !Array.isArray(res.providers)) return undefined;
      return summarizeRemoteMuxProviders(res.providers);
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
  const summary = await providersPromise;
  if (summary !== undefined) {
    const muxCapable = summary.available.size > 0;
    return {
      muxCapable,
      muxProviders: summary.available,
      // Listed but all unavailable: paseo-mux is there, its backend isn't. Nothing listed: paseo-mux is missing.
      noBackend: !muxCapable && summary.listed ? { reason: summary.unavailableReason } : null,
      boundAgents,
      inactiveAgentIds,
    };
  }
  return {
    muxCapable: true,
    muxProviders: undefined,
    noBackend: null,
    boundAgents,
    inactiveAgentIds,
  };
}

/**
 * `enabled` is false for a host out of the Host or Backend filter's scope or while the app is in the background (see
 * {@link remotePollServerIds}): the query stays observed under the same key, so its cached probe still renders, but it
 * neither polls nor refetches on invalidation until it is back in scope. `polling` additionally pauses periodic
 * refetching while a visible desktop window is blurred or idle without blocking initial load or manual refreshes.
 */
export function remoteHostQueryOptions(
  serverId: string,
  enabled: boolean,
  polling = enabled,
): UseQueryOptions<RemoteHostProbeData> {
  return {
    queryKey: remoteHostQueryKey(serverId),
    queryFn: () => probeRemoteHost(serverId),
    enabled,
    retry: OVERVIEW_RETRY_COUNT,
    retryDelay: overviewRetryDelay,
    refetchInterval: enabled && polling ? remoteHostRefetchInterval : false,
    refetchIntervalInBackground: false,
    staleTime: OVERVIEW_STALE_MS,
  };
}

/** The overview's error backoff, but never more often than {@link REMOTE_HOST_REFETCH_MS}. */
const remoteHostRefetchInterval = (query: OverviewRefetchQuery): number | false => {
  const interval = overviewRefetchInterval(query);
  return interval === false ? false : Math.max(interval, REMOTE_HOST_REFETCH_MS);
};

interface CollectedRemoteMachines {
  readonly machines: readonly string[];
  readonly backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>>;
}

function collectRemoteMachines(workspaces: readonly OverviewWorkspace[]): CollectedRemoteMachines {
  const machines: string[] = [];
  const backendsByMachine = new Map<string, Set<BackendKind>>();
  for (const workspace of workspaces) {
    for (const tab of workspace.tabs) {
      for (const agent of tab.agents) {
        const machine = remoteHostOf(agent.terminalId);
        if (!machine) continue;
        let backends = backendsByMachine.get(machine);
        if (!backends) {
          backends = new Set();
          backendsByMachine.set(machine, backends);
          machines.push(machine);
        }
        const backend: BackendKind | null = agent.terminalId.startsWith("hc:")
          ? "herdr-core"
          : agent.terminalId.startsWith("rex:")
            ? "rex"
            : null;
        if (backend) backends.add(backend);
      }
    }
  }
  return { machines, backendsByMachine };
}

function sameMachineBackends(
  a: ReadonlyMap<string, ReadonlySet<BackendKind>>,
  b: ReadonlyMap<string, ReadonlySet<BackendKind>>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [machine, backendsA] of a) {
    const backendsB = b.get(machine);
    if (!backendsB || !sameStringIterableSet(backendsA, backendsB)) return false;
  }
  return true;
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

function sameHostSummaryArray(a: readonly RemoteHostSummary[], b: readonly RemoteHostSummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ha = a[i]!;
    const hb = b[i]!;
    if (ha.serverId !== hb.serverId || ha.label !== hb.label || ha.status !== hb.status) return false;
  }
  return true;
}

function sameAliasesMap(a: RemoteHostAliases, b: RemoteHostAliases): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (key !== keysB[i] || a[key] !== b[key]) return false;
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
    case "no-backend": {
      const other = b as typeof a;
      return a.serverId === other.serverId && a.hostLabel === other.hostLabel && a.reason === other.reason;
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
 * Resolves remote `herdr-core` and `Rex` machines appearing in `workspaces` against configured Paseo hosts (`useHosts`)
 * and probes each online matched host (`getPaseoClient(serverId)`) in an isolated TanStack Query so one host's failure
 * never blocks local panes or other remote hosts. Degrades cleanly (`supported: false`) on older Paseo clients without
 * multi-host APIs. Only hosts in `hostFilter` and `backendFilter`'s scope poll, none under `"tmux"`, and only in the
 * foreground (see {@link remotePollServerIds}).
 */
export function useRemoteHosts(
  workspaces: readonly OverviewWorkspace[],
  currentServerId?: string | null,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
  overviewLoaded = true,
): RemoteHostsState {
  const normalizedCurrentServerId = currentServerId ?? null;
  const foreground = useAppForeground();
  const attended = useWindowAttention(foreground);
  const activePolling = foreground && attended;
  const queryClient = useQueryClient();
  const { supported: hasHostsSdk, hosts } = useSafeSdkHosts();
  const settings = useSafeSettings();
  const supported = hasHostsSdk && hasUseQueriesFn();

  const [missingPluginAt, setMissingPluginAt] = useState<ReadonlyMap<string, MissingPluginMark>>(() => new Map());
  const [optimisticBinds, setOptimisticBinds] = useState<
    ReadonlyMap<string, ReadonlyMap<string, OptimisticBindEntry>>
  >(() => new Map());
  const latestProbeRef = useRef<Map<string, MissingPluginMark>>(new Map());
  const prevCollectedRef = useRef<CollectedRemoteMachines>({
    machines: EMPTY_STRINGS,
    backendsByMachine: EMPTY_MACHINE_BACKENDS,
  });
  const prevAvailableHostsRef = useRef<readonly RemoteHostSummary[]>(EMPTY_HOSTS);
  const prevAliasesRef = useRef<RemoteHostAliases>(EMPTY_ALIASES);
  const prevMatchedServerIdsRef = useRef<readonly string[]>(EMPTY_STRINGS);
  const prevResolutionsRef = useRef<{
    readonly byMachine: ReadonlyMap<string, RemoteHostResolution>;
    readonly matchedServerIds: readonly string[];
  }>({ byMachine: new Map(), matchedServerIds: EMPTY_STRINGS });
  const prevByMachineRef = useRef<ReadonlyMap<string, RemoteMachineStatus>>(EMPTY_BY_MACHINE);
  const settingsRef = useRef<MuxSettingsState | null>(settings);
  settingsRef.current = settings;

  const availableHosts = useMemo(() => {
    if (!supported) return EMPTY_HOSTS;
    const next = filterAliasTargetHosts(hosts, normalizedCurrentServerId);
    if (sameHostSummaryArray(prevAvailableHostsRef.current, next)) {
      return prevAvailableHostsRef.current;
    }
    prevAvailableHostsRef.current = next;
    return next;
  }, [supported, hosts, normalizedCurrentServerId]);
  const availableHostsRef = useRef<readonly RemoteHostSummary[]>(availableHosts);
  availableHostsRef.current = availableHosts;

  const settingsReady = settings?.status === "ready";
  const rawAliases = settingsReady ? settings.values.remoteHostAliases : undefined;
  const aliases = useMemo(() => {
    const next = normalizeRemoteHostAliases(rawAliases);
    if (sameAliasesMap(prevAliasesRef.current, next)) {
      return prevAliasesRef.current;
    }
    prevAliasesRef.current = next;
    return next;
  }, [rawAliases]);

  useEffect(() => {
    if (settingsReady) syncRemoteHostAliases(aliases);
  }, [settingsReady, aliases]);

  const collected = useMemo(() => {
    const next = collectRemoteMachines(workspaces);
    if (
      sameStringArray(prevCollectedRef.current.machines, next.machines) &&
      sameMachineBackends(prevCollectedRef.current.backendsByMachine, next.backendsByMachine)
    ) {
      return prevCollectedRef.current;
    }
    prevCollectedRef.current = next;
    return next;
  }, [workspaces]);
  const { machines, backendsByMachine } = collected;

  const resolutions = useMemo(() => {
    const byMachine = new Map<string, RemoteHostResolution>();
    const nextMatchedServerIds: string[] = [];
    const seenServerIds = new Set<string>();
    if (supported) {
      for (const machine of machines) {
        const resolved = resolveRemoteHost(machine, hosts, normalizedCurrentServerId, aliases);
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
  }, [supported, machines, hosts, normalizedCurrentServerId, aliases]);

  const pollServerIds = useMemo(
    () => remotePollServerIds(resolutions.byMachine, hostFilter, foreground, backendFilter, backendsByMachine),
    [resolutions.byMachine, hostFilter, foreground, backendFilter, backendsByMachine],
  );
  const queries = useMemo(
    () =>
      resolutions.matchedServerIds.map((serverId) =>
        remoteHostQueryOptions(serverId, pollServerIds.has(serverId), attended),
      ),
    [resolutions.matchedServerIds, pollServerIds, attended],
  );
  const queryResults = useSafeQueries(queries);

  const prevActivePollingRef = useRef(activePolling);
  useEffect(() => {
    const wasActive = prevActivePollingRef.current;
    prevActivePollingRef.current = activePolling;
    if (!wasActive && activePolling && supported && pollServerIds.size > 0) {
      try {
        void Promise.resolve(
          queryClient.invalidateQueries({ queryKey: REMOTE_HOST_QUERY_KEY_PREFIX }, { cancelRefetch: false }),
        ).catch(() => undefined);
      } catch {
        // Ignore mock or torn-down QueryClient errors.
      }
    }
  }, [activePolling, supported, pollServerIds, queryClient]);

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
      // A probe newer than the mark that lists paseo-mux's providers, all unavailable, shows the plugin is installed: say
      // so (`no-backend`) instead of "not installed". The mark stays, so the same providers coming back still don't offer
      // the bind that failed.
      const noBackendSinceMark =
        mark !== undefined && data?.noBackend != null && (result?.dataUpdatedAt ?? 0) > mark.dataUpdatedAt;
      const isMarkedMissing = mark !== undefined && !autoRecovered && !noBackendSinceMark;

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
          status = data.noBackend
            ? { kind: "no-backend", serverId, hostLabel, reason: data.noBackend.reason }
            : { kind: "missing-plugin", serverId, hostLabel };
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

  useEffect(() => {
    if (normalizedCurrentServerId) setLocalHostId(normalizedCurrentServerId);
    if (!supported || !overviewLoaded) return;
    const machinesByServerId = new Map<string, Set<string>>();
    for (const [machine, resolved] of resolutions.byMachine) {
      if (resolved.status !== "matched") continue;
      let set = machinesByServerId.get(resolved.host.serverId);
      if (!set) {
        set = new Set();
        machinesByServerId.set(resolved.host.serverId, set);
      }
      set.add(machine);
    }
    const agentToRemoteTerminalId = new Map<string, string>();
    const remoteTerminalToOwnerAgentId = new Map<string, string>();
    for (const workspace of workspaces) {
      for (const tab of workspace.tabs) {
        for (const agent of tab.agents) {
          const machine = remoteHostOf(agent.terminalId);
          if (!machine) continue;
          const status = byMachine.get(machine);
          if (status?.kind !== "ready") continue;
          const localTerminalId = localTerminalIdOnRemote(agent.terminalId);
          if (!localTerminalId) continue;
          const bound = pickRemoteBoundChat(status.target.boundAgents?.get(localTerminalId), agent);
          if (!bound) continue;
          agentToRemoteTerminalId.set(`${status.serverId}\0${bound.agentId}`, agent.terminalId);
          remoteTerminalToOwnerAgentId.set(agent.terminalId, bound.agentId);
        }
      }
    }
    syncRemoteHostMappings({
      currentServerId: normalizedCurrentServerId,
      machinesByServerId,
      backendsByMachine,
      agentToRemoteTerminalId,
      remoteTerminalToOwnerAgentId,
    });
  }, [supported, overviewLoaded, normalizedCurrentServerId, resolutions, backendsByMachine, workspaces, byMachine]);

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

  const setAlias = useCallback(
    async (machine: string, serverId: string): Promise<boolean> => {
      const current = settingsRef.current;
      if (current?.status !== "ready") return false;
      const checked = validateRemoteHostAlias(
        machine,
        serverId,
        availableHostsRef.current,
        normalizedCurrentServerId,
      );
      if (!checked.ok) return false;
      const nextAliases = normalizeRemoteHostAliases({
        ...current.values.remoteHostAliases,
        [checked.machine]: checked.serverId,
      });
      const ok = await current.save(
        { ...current.values, remoteHostAliases: nextAliases },
        current.revision,
      );
      if (ok) {
        syncRemoteHostAliases(nextAliases);
        refreshRemote(checked.serverId);
      }
      return ok;
    },
    [normalizedCurrentServerId, refreshRemote],
  );

  const removeAlias = useCallback(
    async (machine: string): Promise<boolean> => {
      const current = settingsRef.current;
      if (current?.status !== "ready") return false;
      const existing = normalizeRemoteHostAliases(current.values.remoteHostAliases);
      const trimmed = machine.trim();
      if (!trimmed || !Object.hasOwn(existing, trimmed)) return false;
      const { [trimmed]: _removed, ...rest } = existing;
      const ok = await current.save(
        { ...current.values, remoteHostAliases: rest },
        current.revision,
      );
      if (ok) {
        syncRemoteHostAliases(rest);
        refreshRemote();
      }
      return ok;
    },
    [refreshRemote],
  );

  const canEditAliases = supported && settingsReady;
  const savingAliases = Boolean(settings?.saving);
  const aliasSaveError = settings?.saveError ?? null;

  return useMemo(
    () => ({
      supported,
      currentServerId: normalizedCurrentServerId,
      byMachine,
      refreshRemote,
      markMissingPlugin,
      recordOptimisticBind,
      availableHosts,
      aliases,
      canEditAliases,
      savingAliases,
      aliasSaveError,
      setAlias,
      removeAlias,
    }),
    [
      supported,
      normalizedCurrentServerId,
      byMachine,
      refreshRemote,
      markMissingPlugin,
      recordOptimisticBind,
      availableHosts,
      aliases,
      canEditAliases,
      savingAliases,
      aliasSaveError,
      setAlias,
      removeAlias,
    ],
  );
}
