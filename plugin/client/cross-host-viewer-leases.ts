import { safeCloseSubscriptionHandle } from "./subscription-support.js";
import type {
  CrossHostActiveView,
  CrossHostPaneSeenInput,
  CrossHostPaneSeenSender,
  CrossHostPaneViewingSubscriber,
} from "./cross-host-viewer-hub.js";
import {
  createCrossHostSubscriptionOps,
  type ForwardedTargetEntry,
} from "./cross-host-viewer-subscription.js";
import { isDocumentHidden, subscribeViewerHostRecovery } from "./viewer-subscription.js";

const MAX_SEQ_ENTRIES = 512;

function forwardedViewerIdOf(viewerId: string): string {
  const trimmed = viewerId.trim();
  const raw = trimmed ? `xh-${trimmed}` : "xh-remote";
  return raw.length <= 64 ? raw : raw.slice(0, 64);
}

const safeCloseHandle = safeCloseSubscriptionHandle;

export interface CrossHostLeaseManager {
  hasActiveTransport(): boolean;
  registerRpc(nextSender: CrossHostPaneSeenSender): () => void;
  registerSubscribe(nextSubscriber: CrossHostPaneViewingSubscriber): () => void;
  reconcileView(view: CrossHostActiveView, nextTargets: ReadonlySet<string>, renewExisting: boolean): void;
  pruneInactiveViews(activeViews: ReadonlyMap<string, CrossHostActiveView>): void;
  releaseAllForKey(viewKey: string, notifyServer: boolean): void;
  dispose(): void;
}

export function createCrossHostLeaseManager(options: {
  readonly markViewed: (terminalId: string) => () => void;
  readonly getLocalHostId?: () => string | null;
  readonly ensureHubSubscription: () => void;
  readonly unsubscribeHub: () => void;
  readonly releaseOwnPublishedViews: () => void;
  readonly reconcileAllActive: () => void;
}): CrossHostLeaseManager {
  const {
    markViewed,
    getLocalHostId,
    ensureHubSubscription,
    unsubscribeHub,
    releaseOwnPublishedViews,
    reconcileAllActive,
  } = options;

  let sender: CrossHostPaneSeenSender | null = null;
  let subscriber: CrossHostPaneViewingSubscriber | null = null;
  let subscribeUnsupported = false;
  let unsubscribeHostRecovery: (() => void) | null = null;

  /** `view.key` -> (`remoteTerminalId` -> active forwarded lease handle). */
  const forwardedByViewKey = new Map<string, Map<string, ForwardedTargetEntry>>();
  /** Per-forwarded-viewer monotonic `seq` counter (matches `FinishedUnseenStore.viewerSeqs` keyed by `viewerId`). */
  const seqByViewerId = new Map<string, number>();

  const hasActiveTransport = (): boolean => Boolean(sender || (subscriber && !subscribeUnsupported));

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

  const clearAllUpgradeRetryTimers = (): void => {
    for (const targets of forwardedByViewKey.values()) {
      for (const entry of targets.values()) {
        subOps.clearUpgradeRetryTimer(entry);
      }
    }
  };

  const subOps = createCrossHostSubscriptionOps({
    getSender: () => sender,
    getSubscriber: () => subscriber,
    isSubscribeUnsupported: () => subscribeUnsupported,
    markSubscribeUnsupported: () => {
      subscribeUnsupported = true;
      clearAllUpgradeRetryTimers();
    },
    dispatchPaneSeen,
  });

  const releaseEntry = (
    remoteTerminalId: string,
    entry: ForwardedTargetEntry,
    notifyServer: boolean,
  ): void => {
    entry.gen += 1;
    entry.pendingUpgradeGen += 1;
    subOps.clearFallbackTimer(entry);
    subOps.clearReadyTimers(entry);
    subOps.clearUpgradeRetryTimer(entry);
    entry.upgradeRetryAttempt = 0;
    const prevSub = entry.subHandle;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.subHandle = null;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);
    safeCloseHandle(prevSub);
    entry.releaseViewed();
    if (notifyServer && (entry.mode === "rpc" || entry.hasRpcLease)) {
      entry.hasRpcLease = false;
      dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
    }
  };

  const ensureHostRecoverySubscription = (): void => {
    if (unsubscribeHostRecovery) return;
    unsubscribeHostRecovery = subscribeViewerHostRecovery((recoveredHostId) => {
      if (!hasActiveTransport()) return;
      const localHostId = getLocalHostId?.() ?? null;
      if (recoveredHostId && localHostId && recoveredHostId !== localHostId) return;
      if (isDocumentHidden()) return;
      for (const targets of [...forwardedByViewKey.values()]) {
        for (const [remoteTerminalId, entry] of [...targets]) {
          if (targets.get(remoteTerminalId) !== entry) continue;
          subOps.recoverEntry(entry, targets, remoteTerminalId);
        }
      }
    });
  };

  const clearHostRecoverySubscription = (): void => {
    unsubscribeHostRecovery?.();
    unsubscribeHostRecovery = null;
  };

  const releaseAllForKey = (viewKey: string, notifyServer: boolean): void => {
    const current = forwardedByViewKey.get(viewKey);
    if (!current) return;
    forwardedByViewKey.delete(viewKey);
    for (const [remoteTerminalId, entry] of current) {
      releaseEntry(remoteTerminalId, entry, notifyServer);
    }
  };

  return {
    hasActiveTransport,
    registerRpc(nextSender) {
      sender = nextSender;
      ensureHubSubscription();
      ensureHostRecoverySubscription();
      reconcileAllActive();
      return () => {
        if (sender !== nextSender) return;
        if (!subscriber) {
          releaseOwnPublishedViews();
          for (const viewKey of [...forwardedByViewKey.keys()]) {
            releaseAllForKey(viewKey, true);
          }
          sender = null;
          clearHostRecoverySubscription();
          unsubscribeHub();
          return;
        }
        // Subscription transport is still registered: release only RPC-mode fallback leases (and any pre-upgrade RPC lease).
        for (const [viewKey, targets] of [...forwardedByViewKey]) {
          for (const [remoteTerminalId, entry] of [...targets]) {
            if (entry.mode === "rpc") {
              targets.delete(remoteTerminalId);
              releaseEntry(remoteTerminalId, entry, true);
            } else if (entry.hasRpcLease) {
              entry.hasRpcLease = false;
              dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
            }
          }
          if (targets.size === 0) forwardedByViewKey.delete(viewKey);
        }
        sender = null;
      };
    },
    registerSubscribe(nextSubscriber) {
      subscriber = nextSubscriber;
      subscribeUnsupported = false;
      ensureHubSubscription();
      ensureHostRecoverySubscription();
      for (const targets of forwardedByViewKey.values()) {
        for (const [remoteTerminalId, entry] of targets) {
          if (entry.mode === "rpc") {
            subOps.clearUpgradeRetryTimer(entry);
            entry.upgradeRetryAttempt = 0;
            subOps.attemptEntryUpgradeToSubscription(entry, targets, remoteTerminalId);
          }
        }
      }
      reconcileAllActive();
      return () => {
        if (subscriber !== nextSubscriber) return;
        subscriber = null;
        subscribeUnsupported = false;
        clearAllUpgradeRetryTimers();
        if (!sender) {
          releaseOwnPublishedViews();
          for (const viewKey of [...forwardedByViewKey.keys()]) {
            releaseAllForKey(viewKey, false);
          }
          clearHostRecoverySubscription();
          unsubscribeHub();
          return;
        }
        // RPC sender is still registered: fall back any active subscription entries to RPC cleanly and cancel in-flight upgrades.
        for (const targets of forwardedByViewKey.values()) {
          for (const [remoteTerminalId, entry] of targets) {
            if (entry.mode === "subscription") {
              subOps.fallbackEntryToRpc(entry, targets, remoteTerminalId, entry.gen, undefined);
            } else if (entry.pendingUpgradeHandle) {
              subOps.cancelPendingUpgrade(entry);
            }
          }
        }
      };
    },
    reconcileView(view, nextTargets, renewExisting) {
      const prev = forwardedByViewKey.get(view.key);

      if (nextTargets.size === 0) {
        if (prev) releaseAllForKey(view.key, true);
        return;
      }

      const viewerId = forwardedViewerIdOf(view.viewerId);
      const active = prev ?? new Map<string, ForwardedTargetEntry>();
      if (!prev) forwardedByViewKey.set(view.key, active);

      // Release any target that no longer matches (e.g. fallback label replaced by exact serverId machine name).
      for (const [remoteTerminalId, entry] of [...active]) {
        if (!nextTargets.has(remoteTerminalId)) {
          active.delete(remoteTerminalId);
          releaseEntry(remoteTerminalId, entry, true);
        }
      }

      const nextSubscriptionBacked = Boolean(view.subscriptionBacked);

      // Acquire newly resolved targets and keep existing targets in sync.
      for (const remoteTerminalId of nextTargets) {
        const existing = active.get(remoteTerminalId);
        if (!existing) {
          const entry: ForwardedTargetEntry = {
            viewerId,
            releaseViewed: markViewed(remoteTerminalId),
            mode: subscriber && !subscribeUnsupported ? "subscription" : "rpc",
            hasRpcLease: false,
            settled: view.settled,
            subscriptionBacked: nextSubscriptionBacked,
            gen: 0,
            subHandle: null,
            subReadyTimer: null,
            pendingUpgradeHandle: null,
            pendingUpgradeGen: 0,
            pendingUpgradeReadyTimer: null,
            fallbackTimer: null,
            upgradeRetryTimer: null,
            upgradeRetryAttempt: 0,
          };
          active.set(remoteTerminalId, entry);
          if (entry.mode === "subscription") {
            subOps.openTargetSubscription(entry, active, remoteTerminalId, view.settled);
          } else {
            entry.hasRpcLease = Boolean(sender);
            dispatchPaneSeen(remoteTerminalId, true, viewerId, view.settled);
            subOps.syncFallbackTimer(entry, remoteTerminalId);
          }
        } else {
          const prevSettled = existing.settled;
          const prevSubscriptionBacked = existing.subscriptionBacked;
          existing.settled = view.settled;
          existing.subscriptionBacked = nextSubscriptionBacked;
          if (existing.mode === "subscription") {
            if (!prevSettled && view.settled) {
              subOps.upgradeTargetSubscriptionSettled(existing, active, remoteTerminalId);
            }
          } else {
            if (renewExisting) {
              dispatchPaneSeen(remoteTerminalId, true, existing.viewerId, view.settled);
              subOps.syncFallbackTimer(existing, remoteTerminalId);
            } else if (prevSubscriptionBacked !== nextSubscriptionBacked) {
              subOps.syncFallbackTimer(existing, remoteTerminalId);
            }
          }
        }
      }

      if (active.size === 0) {
        forwardedByViewKey.delete(view.key);
      }
    },
    pruneInactiveViews(activeViews) {
      for (const viewKey of [...forwardedByViewKey.keys()]) {
        if (!activeViews.has(viewKey)) {
          releaseAllForKey(viewKey, true);
        }
      }
    },
    releaseAllForKey,
    dispose() {
      clearHostRecoverySubscription();
      for (const viewKey of [...forwardedByViewKey.keys()]) {
        releaseAllForKey(viewKey, false);
      }
      sender = null;
      subscriber = null;
      subscribeUnsupported = false;
    },
  };
}
