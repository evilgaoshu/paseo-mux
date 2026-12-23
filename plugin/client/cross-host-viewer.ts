import { remoteHostOf, type RemoteHostAliases } from "../shared/remote.js";
import { markTerminalViewed } from "./viewed-agents.js";
import {
  createInstanceId,
  getSharedHub,
  type CrossHostActiveView,
  type CrossHostAliasesReader,
  type CrossHostPaneSeenSender,
  type CrossHostPaneViewingSubscriber,
  type CrossHostViewerParticipant,
  type HubEvent,
  type PublishCrossHostViewInput,
  type RemoteHostMappingsInput,
} from "./cross-host-viewer-hub.js";
import { createCrossHostLeaseManager } from "./cross-host-viewer-leases.js";
import { createCrossHostTargetResolver } from "./cross-host-viewer-targets.js";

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

  let unsubscribeHub: (() => void) | null = null;

  const ensureHubSubscription = (): void => {
    if (unsubscribeHub) return;
    const hub = getSharedHub();
    hub.listeners.add(onHubEvent);
    unsubscribeHub = () => {
      hub.listeners.delete(onHubEvent);
      unsubscribeHub = null;
    };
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

  const reconcileView = (view: CrossHostActiveView, renewExisting: boolean): void => {
    leases.reconcileView(view, targets.resolveTargets(view), renewExisting);
  };

  const reconcileAllActive = (): void => {
    if (!leases.hasActiveTransport()) return;
    const hub = getSharedHub();
    leases.pruneInactiveViews(hub.activeViews);
    for (const view of hub.activeViews.values()) {
      reconcileView(view, false);
    }
  };

  const onHubEvent = (event: HubEvent): void => {
    if (event.type === "release") {
      leases.releaseAllForKey(event.key, true);
      return;
    }
    reconcileView(event.view, event.type === "heartbeat");
  };

  const leases = createCrossHostLeaseManager({
    markViewed,
    getLocalHostId: () => targets.getLocalHostId(),
    ensureHubSubscription,
    unsubscribeHub: () => unsubscribeHub?.(),
    releaseOwnPublishedViews,
    reconcileAllActive,
  });

  const targets = createCrossHostTargetResolver({
    instanceId,
    hasActiveTransport: () => leases.hasActiveTransport(),
    onMappingsChanged: reconcileAllActive,
  });

  const viewKeyOf = (agentId: string, viewerId: string): string => `${instanceId}\0${viewerId}\0${agentId}`;

  return {
    instanceId,
    registerRpc(nextSender) {
      return leases.registerRpc(nextSender);
    },
    registerSubscribe(nextSubscriber) {
      return leases.registerSubscribe(nextSubscriber);
    },
    registerAliasesReader(nextReader) {
      return targets.registerAliasesReader(nextReader);
    },
    setLocalHostId(hostId) {
      targets.setLocalHostId(hostId);
    },
    recordOpenedRemoteChat(serverId, remoteAgentId, remoteTerminalId) {
      targets.recordOpenedRemoteChat(serverId, remoteAgentId, remoteTerminalId);
    },
    syncRemoteHostMappings(mappings) {
      targets.syncRemoteHostMappings(mappings);
    },
    syncRemoteHostAliases(aliases) {
      targets.syncRemoteHostAliases(aliases);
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
        subscriptionBacked: Boolean(input.subscriptionBacked),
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
      leases.dispose();
      targets.dispose();
      unsubscribeHub?.();
    },
  };
}

const defaultParticipant = createCrossHostViewerParticipant();

/** Registers this host installation's `mux.pane.seen` RPC sender on the cross-host viewer bridge. */
export function registerCrossHostViewerRpc(sender: CrossHostPaneSeenSender): () => void {
  return defaultParticipant.registerRpc(sender);
}

/** Registers this host installation's `mux.pane.viewing` subscription opener on the cross-host viewer bridge. */
export function registerCrossHostViewerSubscribe(subscriber: CrossHostPaneViewingSubscriber): () => void {
  return defaultParticipant.registerSubscribe(subscriber);
}

/** Registers a lazy reader for this host's saved `remoteHostAliases` before `MuxOverviewScreen` mounts. */
export function registerCrossHostAliasesReader(reader: CrossHostAliasesReader): () => void {
  return defaultParticipant.registerAliasesReader(reader);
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

/** Updates this host installation's known `remoteHostAliases` map on the cross-host viewer bridge. */
export function syncRemoteHostAliases(aliases: RemoteHostAliases): void {
  defaultParticipant.syncRemoteHostAliases(aliases);
}

/** Publishes an active chat view heartbeat or metadata update from `MuxChatViewer` to peer host instances. */
export function publishCrossHostView(kind: "heartbeat" | "update", input: PublishCrossHostViewInput): void {
  defaultParticipant.publishView(kind, input);
}

/** Releases a previously published active chat view from `MuxChatViewer`. */
export function releaseCrossHostView(agentId: string, viewerId: string): void {
  defaultParticipant.releaseView(agentId, viewerId);
}
