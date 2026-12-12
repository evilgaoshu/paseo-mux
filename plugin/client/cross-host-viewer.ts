import { localTerminalIdOnRemote, remoteHostOf, remoteTerminalIdFor } from "../shared/remote.js";
import type { BackendKind } from "../shared/rpc.js";
import { markTerminalViewed } from "./viewed-agents.js";

/**
 * Cross-host active-viewer bridge shared across separate per-host evaluations of this plugin's client bundle
 * in the same Paseo JS realm (`globalThis`).
 *
 * When a user reads a `mux-*` chat hosted on Host B (`MuxChatViewer` running in Host B's plugin instance),
 * Host B's `useRpc(muxPaneSeenRpc)` only renews the lease on Host B's daemon. Meanwhile Host A's daemon still
 * tracks that remote pane under its prefixed ID (`hc:<machine>/<addr>` or `rex:<host>/block:<uuid>`) with no
 * active viewer lease, so each completed turn sets `finishedUnseen` locally.
 *
 * This bridge lets Host B's `MuxChatViewer` publish its active viewing heartbeats/releases (already gated by
 * foreground, window focus, embedded-frame focus, and idle timeout) to a `Symbol.for`-keyed hub on `globalThis`,
 * and lets Host A's plugin instance forward `mux.pane.seen` leases for the matching remote terminal ID to Host A's
 * daemon (even while `MuxOverviewScreen` is unmounted) and mask `finishedUnseen` in Host A's overview at read time.
 *
 * Local chats are never echoed back to their own host/instance (zero extra RPCs for local chats), and zero extra
 * timers are created: renewals piggyback on the owning `MuxChatViewer`'s existing 20 s lease heartbeat.
 */
const CROSS_HOST_VIEWER_HUB_KEY = Symbol.for("paseo-mux.cross-host-viewer.v1");
const MAX_OPENED_MAPPINGS = 256;
const MAX_SEQ_ENTRIES = 512;

export interface CrossHostPaneSeenInput {
  readonly terminalId: string;
  readonly viewing: boolean;
  readonly viewerId: string;
  readonly seq: number;
  readonly settled?: boolean;
}

export type CrossHostPaneSeenSender = (input: CrossHostPaneSeenInput) => Promise<unknown> | unknown;

export interface CrossHostActiveView {
  readonly key: string;
  readonly sourceInstanceId: string;
  readonly hostId: string;
  readonly hostLabel: string | null;
  readonly agentId: string;
  readonly localTerminalId: string | null;
  readonly viewerId: string;
  readonly settled: boolean;
}

export interface PublishCrossHostViewInput {
  readonly hostId: string;
  readonly hostLabel?: string | null;
  readonly agentId: string;
  readonly localTerminalId?: string | null;
  readonly viewerId: string;
  readonly settled?: boolean;
}

export interface RemoteHostMappingsInput {
  readonly currentServerId?: string | null;
  /** Online matched remote `serverId` -> set of `<machine>` names appearing in this host's overview. */
  readonly machinesByServerId: ReadonlyMap<string, ReadonlySet<string>>;
  /** Remote `<machine>` name -> backends seen for that machine in this host's overview. */
  readonly backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>>;
  /** `${remoteServerId}\0${remoteAgentId}` -> this host's exact remote `terminalId` (`hc:homelab/t3`, `rex:...`). */
  readonly agentToRemoteTerminalId: ReadonlyMap<string, string>;
  /** This host's remote `terminalId` -> currently reconciled owner `remoteAgentId` on that remote host, when known. */
  readonly remoteTerminalToOwnerAgentId?: ReadonlyMap<string, string>;
}

type HubEvent =
  | { readonly type: "heartbeat"; readonly view: CrossHostActiveView }
  | { readonly type: "update"; readonly view: CrossHostActiveView }
  | { readonly type: "release"; readonly key: string; readonly sourceInstanceId: string };

interface CrossHostViewerHub {
  readonly activeViews: Map<string, CrossHostActiveView>;
  readonly listeners: Set<(event: HubEvent) => void>;
}

function getSharedHub(): CrossHostViewerHub {
  const root = globalThis as Record<PropertyKey, unknown>;
  const existing = root[CROSS_HOST_VIEWER_HUB_KEY];
  if (
    existing &&
    typeof existing === "object" &&
    (existing as Partial<CrossHostViewerHub>).activeViews instanceof Map &&
    (existing as Partial<CrossHostViewerHub>).listeners instanceof Set
  ) {
    return existing as CrossHostViewerHub;
  }
  const created: CrossHostViewerHub = {
    activeViews: new Map(),
    listeners: new Set(),
  };
  root[CROSS_HOST_VIEWER_HUB_KEY] = created;
  return created;
}

let nextInstanceSeq = 0;

function createInstanceId(): string {
  nextInstanceSeq += 1;
  return `inst-${nextInstanceSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

function forwardedViewerIdOf(viewerId: string): string {
  const trimmed = viewerId.trim();
  const raw = trimmed ? `xh-${trimmed}` : "xh-remote";
  return raw.length <= 64 ? raw : raw.slice(0, 64);
}

function backendKindOfLocalTerminalId(localTerminalId: string): BackendKind | null {
  if (localTerminalId.startsWith("hc:")) return "herdr-core";
  if (localTerminalId.startsWith("rex:")) return "rex";
  return null;
}

function agentMapKey(serverId: string, agentId: string): string {
  return `${serverId}\0${agentId}`;
}

export interface CrossHostViewerParticipant {
  readonly instanceId: string;
  registerRpc(sender: CrossHostPaneSeenSender): () => void;
  setLocalHostId(hostId: string | null | undefined): void;
  recordOpenedRemoteChat(serverId: string, remoteAgentId: string, remoteTerminalId: string): void;
  syncRemoteHostMappings(mappings: RemoteHostMappingsInput): void;
  publishView(kind: "heartbeat" | "update", input: PublishCrossHostViewInput): void;
  releaseView(agentId: string, viewerId: string): void;
  dispose(): void;
}

/**
 * Creates one host installation's participant on the shared cross-host viewer hub.
 * Production code uses the module-level default participant; unit tests can instantiate multiple
 * participants to simulate distinct per-host plugin bundles communicating through `globalThis`.
 */
export function createCrossHostViewerParticipant(options?: {
  readonly markViewed?: (terminalId: string) => () => void;
}): CrossHostViewerParticipant {
  const instanceId = createInstanceId();
  const markViewed = options?.markViewed ?? markTerminalViewed;

  let myHostId: string | null = null;
  let sender: CrossHostPaneSeenSender | null = null;
  let unsubscribeHub: (() => void) | null = null;

  let hasOverviewKnowledge = false;
  let machinesByServerId: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  let backendsByMachine: ReadonlyMap<string, ReadonlySet<BackendKind>> = new Map();
  let overviewAgentMap: ReadonlyMap<string, string> = new Map();
  let overviewOwnerByTerminal: ReadonlyMap<string, string> = new Map();
  const openedAgentMap = new Map<string, string>();

  /** `view.key` -> (`remoteTerminalId` -> active forwarded lease handle). */
  const forwardedByViewKey = new Map<string, Map<string, { viewerId: string; releaseViewed: () => void }>>();
  /** Per-forwarded-viewer monotonic `seq` counter (matches `FinishedUnseenStore.viewerSeqs` keyed by `viewerId`). */
  const seqByViewerId = new Map<string, number>();

  const nextSeq = (viewerId: string): number => {
    const seq = (seqByViewerId.get(viewerId) ?? 0) + 1;
    seqByViewerId.delete(viewerId);
    seqByViewerId.set(viewerId, seq);
    while (seqByViewerId.size > MAX_SEQ_ENTRIES) {
      const oldest = seqByViewerId.keys().next().value;
      if (oldest === undefined) break;
      seqByViewerId.delete(oldest);
    }
    return seq;
  };

  const dispatchPaneSeen = (
    remoteTerminalId: string,
    viewing: boolean,
    viewerId: string,
    settled?: boolean,
  ): void => {
    const activeSender = sender;
    if (!activeSender) return;
    const seq = nextSeq(viewerId);
    const payload: CrossHostPaneSeenInput = {
      terminalId: remoteTerminalId,
      viewing,
      viewerId,
      seq,
      ...(viewing && settled ? { settled: true } : {}),
    };
    try {
      void Promise.resolve(activeSender(payload)).catch(() => undefined);
    } catch {
      // Older daemons without `mux.pane.seen` or disconnected host: ignore cleanly.
    }
  };

  const resolveTargets = (view: CrossHostActiveView): Set<string> => {
    const targets = new Set<string>();
    if (!sender) return targets;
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
          const fallback =
            (view.hostLabel ? remoteTerminalIdFor(view.hostLabel, localTid) : null) ??
            remoteTerminalIdFor(view.hostId, localTid);
          if (fallback && !isOwnedByOtherChat(fallback)) targets.add(fallback);
        }
      }
    }

    return targets;
  };

  const releaseAllForKey = (viewKey: string, notifyServer: boolean): void => {
    const current = forwardedByViewKey.get(viewKey);
    if (!current) return;
    forwardedByViewKey.delete(viewKey);
    for (const [remoteTerminalId, entry] of current) {
      entry.releaseViewed();
      if (notifyServer) {
        dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
      }
    }
  };

  const reconcileView = (view: CrossHostActiveView, renewExisting: boolean): void => {
    const nextTargets = resolveTargets(view);
    const prev = forwardedByViewKey.get(view.key);

    if (nextTargets.size === 0) {
      if (prev) releaseAllForKey(view.key, true);
      return;
    }

    const viewerId = forwardedViewerIdOf(view.viewerId);
    const active = prev ?? new Map<string, { viewerId: string; releaseViewed: () => void }>();
    if (!prev) forwardedByViewKey.set(view.key, active);

    // Release any target that no longer matches (e.g. fallback label replaced by exact serverId machine name).
    for (const [remoteTerminalId, entry] of [...active]) {
      if (!nextTargets.has(remoteTerminalId)) {
        active.delete(remoteTerminalId);
        entry.releaseViewed();
        dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
      }
    }

    // Acquire newly resolved targets and (on heartbeat) renew already-leased targets.
    for (const remoteTerminalId of nextTargets) {
      const existing = active.get(remoteTerminalId);
      if (!existing) {
        active.set(remoteTerminalId, {
          viewerId,
          releaseViewed: markViewed(remoteTerminalId),
        });
        dispatchPaneSeen(remoteTerminalId, true, viewerId, view.settled);
      } else if (renewExisting) {
        dispatchPaneSeen(remoteTerminalId, true, existing.viewerId, view.settled);
      }
    }

    if (active.size === 0) {
      forwardedByViewKey.delete(view.key);
    }
  };

  const reconcileAllActive = (): void => {
    if (!sender) return;
    const hub = getSharedHub();
    for (const viewKey of [...forwardedByViewKey.keys()]) {
      if (!hub.activeViews.has(viewKey)) {
        releaseAllForKey(viewKey, true);
      }
    }
    for (const view of hub.activeViews.values()) {
      reconcileView(view, false);
    }
  };

  const onHubEvent = (event: HubEvent): void => {
    if (event.type === "release") {
      releaseAllForKey(event.key, true);
      return;
    }
    reconcileView(event.view, event.type === "heartbeat");
  };

  const releaseOwnPublishedViews = (): void => {
    const hub = getSharedHub();
    const ownKeys: string[] = [];
    for (const [key, view] of hub.activeViews) {
      if (view.sourceInstanceId === instanceId) ownKeys.push(key);
    }
    for (const key of ownKeys) {
      hub.activeViews.delete(key);
      for (const listener of [...hub.listeners]) {
        listener({ type: "release", key, sourceInstanceId: instanceId });
      }
    }
  };

  const viewKeyOf = (agentId: string, viewerId: string): string => `${instanceId}\0${viewerId}\0${agentId}`;

  return {
    instanceId,
    registerRpc(nextSender) {
      sender = nextSender;
      if (!unsubscribeHub) {
        const hub = getSharedHub();
        hub.listeners.add(onHubEvent);
        unsubscribeHub = () => {
          hub.listeners.delete(onHubEvent);
          unsubscribeHub = null;
        };
      }
      reconcileAllActive();
      return () => {
        releaseOwnPublishedViews();
        for (const viewKey of [...forwardedByViewKey.keys()]) {
          releaseAllForKey(viewKey, true);
        }
        if (sender === nextSender) sender = null;
        unsubscribeHub?.();
      };
    },
    setLocalHostId(hostId) {
      const normalized = typeof hostId === "string" && hostId.trim() ? hostId.trim() : null;
      if (!normalized || normalized === myHostId) return;
      myHostId = normalized;
      reconcileAllActive();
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
      reconcileAllActive();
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
      reconcileAllActive();
    },
    publishView(kind, input) {
      const hostId = input.hostId.trim();
      if (!hostId || !input.agentId || !input.viewerId) return;
      const key = viewKeyOf(input.agentId, input.viewerId);
      const localTerminalId =
        typeof input.localTerminalId === "string" &&
        input.localTerminalId.trim().length > 0 &&
        remoteHostOf(input.localTerminalId.trim()) === null
          ? input.localTerminalId.trim()
          : null;
      const view: CrossHostActiveView = {
        key,
        sourceInstanceId: instanceId,
        hostId,
        hostLabel: typeof input.hostLabel === "string" && input.hostLabel.trim() ? input.hostLabel.trim() : null,
        agentId: input.agentId,
        localTerminalId,
        viewerId: input.viewerId,
        settled: Boolean(input.settled),
      };
      const hub = getSharedHub();
      hub.activeViews.set(key, view);
      const event: HubEvent = { type: kind, view };
      for (const listener of [...hub.listeners]) {
        listener(event);
      }
    },
    releaseView(agentId, viewerId) {
      if (!agentId || !viewerId) return;
      const key = viewKeyOf(agentId, viewerId);
      const hub = getSharedHub();
      if (!hub.activeViews.delete(key)) return;
      const event: HubEvent = { type: "release", key, sourceInstanceId: instanceId };
      for (const listener of [...hub.listeners]) {
        listener(event);
      }
    },
    dispose() {
      releaseOwnPublishedViews();
      for (const viewKey of [...forwardedByViewKey.keys()]) {
        releaseAllForKey(viewKey, false);
      }
      sender = null;
      unsubscribeHub?.();
    },
  };
}

const defaultParticipant = createCrossHostViewerParticipant();

/** Registers this host installation's `mux.pane.seen` RPC sender on the cross-host viewer bridge. */
export function registerCrossHostViewerRpc(sender: CrossHostPaneSeenSender): () => void {
  return defaultParticipant.registerRpc(sender);
}

/** Records this plugin installation's own Paseo host `serverId` so local chats are never echoed back. */
export function setLocalHostId(hostId: string | null | undefined): void {
  defaultParticipant.setLocalHostId(hostId);
}

/** Records a just-opened or just-bound remote chat so its remote pane ID resolves immediately on mount. */
export function recordOpenedRemoteChat(serverId: string, remoteAgentId: string, remoteTerminalId: string): void {
  defaultParticipant.recordOpenedRemoteChat(serverId, remoteAgentId, remoteTerminalId);
}

/** Updates this host installation's known remote host/machine/chat mappings from `useRemoteHosts`. */
export function syncRemoteHostMappings(mappings: RemoteHostMappingsInput): void {
  defaultParticipant.syncRemoteHostMappings(mappings);
}

/** Publishes an active chat view heartbeat or metadata update from `MuxChatViewer` to peer host instances. */
export function publishCrossHostView(kind: "heartbeat" | "update", input: PublishCrossHostViewInput): void {
  defaultParticipant.publishView(kind, input);
}

/** Releases a previously published active chat view from `MuxChatViewer`. */
export function releaseCrossHostView(agentId: string, viewerId: string): void {
  defaultParticipant.releaseView(agentId, viewerId);
}
