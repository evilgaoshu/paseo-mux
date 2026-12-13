import * as pluginClient from "@getpaseo/plugin/client";
import * as reactQuery from "@tanstack/react-query";
import type { UseQueryOptions, UseQueryResult } from "@tanstack/react-query";
import { MUX_METADATA_KEY } from "../../shared/contracts.js";
import {
  agentActivityMs,
  summarizeRemoteMuxProviders,
  unwrapAgentEntry,
  type RemoteMuxProviderSummary,
  type RemoteProviderEntry,
} from "../../shared/remote.js";
import { muxSettings } from "../../shared/settings.js";
import {
  OVERVIEW_STALE_MS,
  remoteBoundIndex,
  type RemoteAgentListEntry,
  type RemoteAgentSnapshot,
  type RemoteBoundChats,
  type RemoteHostSummary,
} from "../helpers.js";
import {
  OVERVIEW_RETRY_COUNT,
  overviewRefetchInterval,
  overviewRetryDelay,
  type OverviewRefetchQuery,
} from "./base-hooks.js";

// Derived from the SDK: Paseo's compiler can't resolve @getpaseo/client in an install without node_modules (#152).
type PaseoApi = ReturnType<typeof pluginClient.getPaseoClient>;

export type MuxSettingsState = pluginClient.SettingsState<typeof muxSettings.schema>;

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

export const EMPTY_HOSTS: readonly RemoteHostSummary[] = [];
const EMPTY_QUERY_RESULTS: readonly UseQueryResult<RemoteHostProbeData>[] = [];

export interface RemoteHostProbeData {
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

export function providersKeyOf(providers: ReadonlySet<string> | undefined): string | null {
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

export function hasUseQueriesFn(): boolean {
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

export const useSafeSdkHosts = createSafeSdkHostsHook();
export const useSafeQueries = createSafeQueriesHook();
export const useSafeSettings = createSafeSettingsHook();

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
