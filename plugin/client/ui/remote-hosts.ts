import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as reactQuery from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  filterAliasTargetHosts,
  normalizeRemoteHostAliases,
  validateRemoteHostAlias,
  type RemoteHostAliases,
} from "../../shared/remote.js";
import type { BackendKind, OverviewWorkspace } from "../../shared/rpc.js";
import { remotePollServerIds, type BackendFilter, type HostFilter } from "../view.js";
import {
  errorMessage,
  localTerminalIdOnRemote,
  pickRemoteBoundChat,
  remoteHostOf,
  resolveRemoteHost,
  type RemoteBoundChat,
  type RemoteHostResolution,
  type RemoteHostSummary,
} from "../helpers.js";
import { setLocalHostId, syncRemoteHostAliases, syncRemoteHostMappings } from "../cross-host-viewer.js";
import { useAppForeground } from "./base-hooks.js";
import { useWindowAttention } from "./window-focus.js";
import {
  EMPTY_HOSTS,
  hasUseQueriesFn,
  OPTIMISTIC_BIND_TTL_MS,
  providersKeyOf,
  REMOTE_HOST_QUERY_KEY_PREFIX,
  remoteHostQueryKey,
  remoteHostQueryOptions,
  useSafeQueries,
  useSafeSdkHosts,
  useSafeSettings,
  type MuxSettingsState,
  type RemoteHostProbeData,
} from "./remote-hosts-probe.js";
import {
  collectRemoteMachines,
  EMPTY_BY_MACHINE,
  mergeOptimisticBinds,
  sameAliasesMap,
  sameHostSummaryArray,
  sameMachineBackends,
  sameRemoteHostResolution,
  sameStringArray,
  stabilizeByMachine,
  type CollectedRemoteMachines,
  type MissingPluginMark,
  type OptimisticBindEntry,
  type RemoteMachineStatus,
} from "./remote-hosts-stability.js";

const { useQueryClient } = reactQuery;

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

const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_MACHINE_BACKENDS: ReadonlyMap<string, ReadonlySet<BackendKind>> = new Map();
const EMPTY_ALIASES: RemoteHostAliases = {};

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
