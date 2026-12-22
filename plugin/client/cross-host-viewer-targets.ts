import {
  configuredRemoteHostAlias,
  localTerminalIdOnRemote,
  normalizeRemoteHostAliases,
  remoteHostOf,
  remoteTerminalIdFor,
  type RemoteHostAliases,
} from "../shared/remote.js";
import type { BackendKind } from "../shared/rpc.js";
import type {
  CrossHostActiveView,
  CrossHostAliasesReader,
  RemoteHostMappingsInput,
} from "./cross-host-viewer-hub.js";

const MAX_OPENED_MAPPINGS = 256;

function backendKindOfLocalTerminalId(localTerminalId: string): BackendKind | null {
  if (localTerminalId.startsWith("hc:")) return "herdr-core";
  if (localTerminalId.startsWith("rex:")) return "rex";
  return null;
}

function agentMapKey(serverId: string, agentId: string): string {
  return `${serverId}\0${agentId}`;
}

export interface CrossHostTargetResolver {
  resolveTargets(view: CrossHostActiveView): Set<string>;
  getLocalHostId(): string | null;
  registerAliasesReader(nextReader: CrossHostAliasesReader): () => void;
  setLocalHostId(hostId: string | null | undefined): void;
  recordOpenedRemoteChat(serverId: string, remoteAgentId: string, remoteTerminalId: string): void;
  syncRemoteHostMappings(mappings: RemoteHostMappingsInput): void;
  syncRemoteHostAliases(aliases: RemoteHostAliases): void;
  dispose(): void;
}

export function createCrossHostTargetResolver(options: {
  readonly instanceId: string;
  readonly hasActiveTransport: () => boolean;
  readonly onMappingsChanged: () => void;
}): CrossHostTargetResolver {
  const { instanceId, hasActiveTransport, onMappingsChanged } = options;

  let myHostId: string | null = null;
  let aliasesReader: CrossHostAliasesReader | null = null;

  let hasOverviewKnowledge = false;
  let hasAliasesKnowledge = false;
  let aliasesReadInFlight = false;
  let aliasesByMachine: Record<string, string> = {};
  let aliasesByServerId: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  let machinesByServerId: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  let backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>> = new Map();
  let overviewAgentMap: ReadonlyMap<string, string> = new Map();
  let overviewOwnerByTerminal: ReadonlyMap<string, string> = new Map();
  const openedAgentMap = new Map<string, string>();

  const applyAliases = (next: RemoteHostAliases): void => {
    const normalized = normalizeRemoteHostAliases(next);
    aliasesByMachine = normalized;
    const byServer = new Map<string, Set<string>>();
    for (const [machine, serverId] of Object.entries(normalized)) {
      let set = byServer.get(serverId);
      if (!set) {
        set = new Set();
        byServer.set(serverId, set);
      }
      set.add(machine);
    }
    aliasesByServerId = byServer;
    hasAliasesKnowledge = true;
  };

  return {
    resolveTargets(view) {
      const targets = new Set<string>();
      if (!hasActiveTransport()) return targets;
      if (view.sourceInstanceId === instanceId) return targets;
      if (myHostId && view.hostId && view.hostId === myHostId) return targets;
      if (!view.hostId) return targets;

      const isOwnedByOtherChat = (remoteTerminalId: string): boolean => {
        const owner = overviewOwnerByTerminal.get(remoteTerminalId);
        return owner !== undefined && owner !== view.agentId;
      };

      const lookupKey = agentMapKey(view.hostId, view.agentId);
      const mapped = overviewAgentMap.get(lookupKey) ?? openedAgentMap.get(lookupKey);
      if (mapped && remoteHostOf(mapped) !== null && !isOwnedByOtherChat(mapped)) {
        const mappedLocal = localTerminalIdOnRemote(mapped);
        if (!view.localTerminalId || !mappedLocal || mappedLocal === view.localTerminalId) {
          targets.add(mapped);
        }
      }

      const localTid = view.localTerminalId;
      if (localTid && remoteHostOf(localTid) === null) {
        const localBackend = backendKindOfLocalTerminalId(localTid);
        if (localBackend) {
          if (hasOverviewKnowledge) {
            const machines = machinesByServerId.get(view.hostId);
            if (machines) {
              for (const machine of machines) {
                const machineBackends = backendsByMachine.get(machine);
                if (machineBackends && machineBackends.size > 0 && !machineBackends.has(localBackend)) continue;
                const candidate = remoteTerminalIdFor(machine, localTid);
                if (candidate && !isOwnedByOtherChat(candidate)) targets.add(candidate);
              }
            }
          } else if (targets.size === 0) {
            if (!hasAliasesKnowledge && !aliasesReadInFlight && aliasesReader) {
              const reader = aliasesReader;
              aliasesReadInFlight = true;
              void Promise.resolve()
                .then(() => reader())
                .then((loaded) => {
                  if (aliasesReader !== reader) return;
                  aliasesReadInFlight = false;
                  if (loaded) {
                    applyAliases(loaded);
                    onMappingsChanged();
                  }
                })
                .catch(() => {
                  if (aliasesReader === reader) aliasesReadInFlight = false;
                });
            }
            const aliasedMachines = aliasesByServerId.get(view.hostId);
            if (aliasedMachines && aliasedMachines.size > 0) {
              for (const machine of aliasedMachines) {
                const candidate = remoteTerminalIdFor(machine, localTid);
                if (candidate && !isOwnedByOtherChat(candidate)) targets.add(candidate);
              }
            } else {
              const fallbackLabel =
                view.hostLabel && configuredRemoteHostAlias(view.hostLabel, aliasesByMachine) === null
                  ? view.hostLabel
                  : null;
              const fallbackId =
                configuredRemoteHostAlias(view.hostId, aliasesByMachine) === null ? view.hostId : null;
              const fallback =
                (fallbackLabel ? remoteTerminalIdFor(fallbackLabel, localTid) : null) ??
                (fallbackId ? remoteTerminalIdFor(fallbackId, localTid) : null);
              if (fallback && !isOwnedByOtherChat(fallback)) targets.add(fallback);
            }
          }
        }
      }

      return targets;
    },
    getLocalHostId() {
      return myHostId;
    },
    registerAliasesReader(nextReader) {
      aliasesReader = nextReader;
      aliasesReadInFlight = false;
      onMappingsChanged();
      return () => {
        if (aliasesReader === nextReader) {
          aliasesReader = null;
          aliasesReadInFlight = false;
        }
      };
    },
    setLocalHostId(hostId) {
      const normalized = typeof hostId === "string" && hostId.trim() ? hostId.trim() : null;
      if (!normalized || normalized === myHostId) return;
      myHostId = normalized;
      onMappingsChanged();
    },
    recordOpenedRemoteChat(serverId, remoteAgentId, remoteTerminalId) {
      if (!serverId || !remoteAgentId || !remoteTerminalId || remoteHostOf(remoteTerminalId) === null) return;
      const key = agentMapKey(serverId, remoteAgentId);
      openedAgentMap.delete(key);
      openedAgentMap.set(key, remoteTerminalId);
      while (openedAgentMap.size > MAX_OPENED_MAPPINGS) {
        const oldest = openedAgentMap.keys().next().value;
        if (oldest === undefined) break;
        openedAgentMap.delete(oldest);
      }
      onMappingsChanged();
    },
    syncRemoteHostMappings(mappings) {
      if (mappings.currentServerId) {
        myHostId = mappings.currentServerId;
      }
      hasOverviewKnowledge = true;
      machinesByServerId = mappings.machinesByServerId;
      backendsByMachine = mappings.backendsByMachine;
      overviewAgentMap = mappings.agentToRemoteTerminalId;
      overviewOwnerByTerminal = mappings.remoteTerminalToOwnerAgentId ?? new Map();
      onMappingsChanged();
    },
    syncRemoteHostAliases(aliases) {
      applyAliases(aliases);
      onMappingsChanged();
    },
    dispose() {
      aliasesReader = null;
      aliasesReadInFlight = false;
    },
  };
}
