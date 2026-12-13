import type { RemoteHostAliases } from "../../shared/remote.js";
import type { BackendKind, OverviewWorkspace } from "../../shared/rpc.js";
import {
  remoteHostOf,
  type RemoteBoundChat,
  type RemoteBoundChats,
  type RemoteHostConnectionStatus,
  type RemoteHostResolution,
  type RemoteHostSummary,
  type RemoteHostTargetState,
} from "../helpers.js";
import { OPTIMISTIC_BIND_TTL_MS } from "./remote-hosts-probe.js";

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

export interface OptimisticBindEntry {
  readonly remoteAgentId: string;
  /** Harness adapter id of the bound pane (`claude`), so the row's harness check accepts the optimistic chat. */
  readonly harness: string;
  /** The native session the pane ran when bound, if known, so the row's session check still applies before the listing. */
  readonly sessionRef: RemoteBoundChat["sessionRef"];
  readonly recordedAt: number;
}

/** A host marked as lacking paseo-mux after a failed bind, and the probe data it was marked against. */
export interface MissingPluginMark {
  readonly dataUpdatedAt: number;
  /** Sorted `mux-*` providers the host listed when marked; the mark clears only once that list changes. */
  readonly providersKey: string | null;
}

export interface CollectedRemoteMachines {
  readonly machines: readonly string[];
  readonly backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>>;
}

export const EMPTY_BY_MACHINE: ReadonlyMap<string, RemoteMachineStatus> = new Map();

export function collectRemoteMachines(workspaces: readonly OverviewWorkspace[]): CollectedRemoteMachines {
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

export function sameMachineBackends(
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
export function mergeOptimisticBinds(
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

export function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sameHostSummaryArray(a: readonly RemoteHostSummary[], b: readonly RemoteHostSummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ha = a[i]!;
    const hb = b[i]!;
    if (ha.serverId !== hb.serverId || ha.label !== hb.label || ha.status !== hb.status) return false;
  }
  return true;
}

export function sameAliasesMap(a: RemoteHostAliases, b: RemoteHostAliases): boolean {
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

export function sameRemoteHostResolution(a: RemoteHostResolution | undefined, b: RemoteHostResolution | undefined): boolean {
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

export function stabilizeByMachine(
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
