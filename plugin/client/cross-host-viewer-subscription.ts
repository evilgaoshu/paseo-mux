import type { PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import {
  getClientSubscriptionId,
  isUnsupportedSubscriptionError,
  safeCloseSubscriptionHandle,
  SUBSCRIPTION_RETRY_DELAYS_MS,
} from "./subscription-support.js";
import type {
  CrossHostPaneSeenSender,
  CrossHostPaneViewingSubInput,
  CrossHostPaneViewingSubscriber,
} from "./cross-host-viewer-hub.js";
import { VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS } from "./viewer-subscription.js";

/** Fallback renewal interval when Host A is in RPC mode while Host B holds a timer-free subscription lease. */
export const CROSS_HOST_VIEWER_RENEW_MS = 20_000;
/** Bounded timeout (ms) waiting for `handle.ready` on cross-host `mux.pane.viewing` subscriptions. */
export const CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS = VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS;
/** Exponential backoff delays (ms) when retrying to upgrade a degraded cross-host viewer entry back to `mux.pane.viewing`. */
export const CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS = SUBSCRIPTION_RETRY_DELAYS_MS;

export interface ForwardedTargetEntry {
  viewerId: string;
  releaseViewed: () => void;
  mode: "subscription" | "rpc";
  hasRpcLease: boolean;
  settled: boolean;
  subscriptionBacked: boolean;
  gen: number;
  subHandle: PluginSubscriptionHandle | null;
  subReadyTimer: ReturnType<typeof setTimeout> | null;
  pendingUpgradeHandle: PluginSubscriptionHandle | null;
  pendingUpgradeGen: number;
  pendingUpgradeReadyTimer: ReturnType<typeof setTimeout> | null;
  fallbackTimer: ReturnType<typeof setInterval> | null;
  upgradeRetryTimer: ReturnType<typeof setTimeout> | null;
  upgradeRetryAttempt: number;
}

const safeCloseHandle = safeCloseSubscriptionHandle;

export interface CrossHostSubscriptionOpsContext {
  readonly getSender: () => CrossHostPaneSeenSender | null;
  readonly getSubscriber: () => CrossHostPaneViewingSubscriber | null;
  readonly isSubscribeUnsupported: () => boolean;
  readonly markSubscribeUnsupported: () => void;
  readonly dispatchPaneSeen: (
    remoteTerminalId: string,
    viewing: boolean,
    viewerId: string,
    settled?: boolean,
  ) => void;
}

export interface CrossHostSubscriptionOps {
  clearFallbackTimer(entry: ForwardedTargetEntry): void;
  clearReadyTimers(entry: ForwardedTargetEntry): void;
  clearUpgradeRetryTimer(entry: ForwardedTargetEntry): void;
  cancelPendingUpgrade(entry: ForwardedTargetEntry): void;
  syncFallbackTimer(entry: ForwardedTargetEntry, remoteTerminalId: string): void;
  attemptEntryUpgradeToSubscription(
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void;
  fallbackEntryToRpc(
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    gen: number,
    error: unknown,
  ): void;
  openTargetSubscription(
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    settled: boolean,
  ): void;
  upgradeTargetSubscriptionSettled(
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void;
  recoverEntry(
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void;
}

export function createCrossHostSubscriptionOps(
  ctx: CrossHostSubscriptionOpsContext,
): CrossHostSubscriptionOps {
  const {
    getSender,
    getSubscriber,
    isSubscribeUnsupported,
    markSubscribeUnsupported,
    dispatchPaneSeen,
  } = ctx;

  const clearFallbackTimer = (entry: ForwardedTargetEntry): void => {
    if (entry.fallbackTimer !== null) {
      clearInterval(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
  };

  const clearSubReadyTimer = (entry: ForwardedTargetEntry): void => {
    if (entry.subReadyTimer !== null) {
      clearTimeout(entry.subReadyTimer);
      entry.subReadyTimer = null;
    }
  };

  const clearPendingUpgradeReadyTimer = (entry: ForwardedTargetEntry): void => {
    if (entry.pendingUpgradeReadyTimer !== null) {
      clearTimeout(entry.pendingUpgradeReadyTimer);
      entry.pendingUpgradeReadyTimer = null;
    }
  };

  const clearReadyTimers = (entry: ForwardedTargetEntry): void => {
    clearSubReadyTimer(entry);
    clearPendingUpgradeReadyTimer(entry);
  };

  const clearUpgradeRetryTimer = (entry: ForwardedTargetEntry): void => {
    if (entry.upgradeRetryTimer !== null) {
      clearTimeout(entry.upgradeRetryTimer);
      entry.upgradeRetryTimer = null;
    }
  };

  const cancelPendingUpgrade = (entry: ForwardedTargetEntry): void => {
    entry.pendingUpgradeGen += 1;
    clearPendingUpgradeReadyTimer(entry);
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);
  };

  const syncFallbackTimer = (entry: ForwardedTargetEntry, remoteTerminalId: string): void => {
    clearFallbackTimer(entry);
    if (entry.mode !== "rpc" || !entry.subscriptionBacked || !getSender()) return;
    entry.fallbackTimer = setInterval(() => {
      if (entry.mode !== "rpc" || !entry.subscriptionBacked || !getSender()) {
        clearFallbackTimer(entry);
        return;
      }
      dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, entry.settled);
    }, CROSS_HOST_VIEWER_RENEW_MS);
  };

  const handlePendingFailure = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    upgradeGen: number,
    error: unknown,
  ): void => {
    if (active.get(remoteTerminalId) !== entry || entry.pendingUpgradeGen !== upgradeGen) {
      return;
    }
    entry.pendingUpgradeGen += 1;
    clearPendingUpgradeReadyTimer(entry);
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.pendingUpgradeHandle = null;
    if (entry.mode === "subscription") {
      fallbackEntryToRpc(entry, active, remoteTerminalId, entry.gen, error);
      safeCloseHandle(prevUpgrade);
      return;
    }
    safeCloseHandle(prevUpgrade);
    if (isUnsupportedSubscriptionError(error)) {
      markSubscribeUnsupported();
      return;
    }
    if (getSubscriber() && !isSubscribeUnsupported()) {
      scheduleEntryUpgradeRetry(entry, active, remoteTerminalId);
    }
  };

  const openPendingEntrySubscription = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    openedSettled: boolean,
  ): void => {
    const activeSubscriber = getSubscriber();
    if (
      active.get(remoteTerminalId) !== entry ||
      entry.pendingUpgradeHandle !== null ||
      !activeSubscriber ||
      isSubscribeUnsupported()
    ) {
      return;
    }
    const upgradeGen = ++entry.pendingUpgradeGen;
    let promoted = false;
    let promotedGen = 0;
    let readySettled = false;
    const input: CrossHostPaneViewingSubInput = {
      terminalId: remoteTerminalId,
      ...(openedSettled ? { settled: true } : {}),
      clientId: getClientSubscriptionId(),
    };
    try {
      const handle = activeSubscriber(
        input,
        () => {},
        {
          onClosed: (closed) => {
            if (promoted) {
              fallbackEntryToRpc(entry, active, remoteTerminalId, promotedGen, closed?.error);
            } else {
              handlePendingFailure(entry, active, remoteTerminalId, upgradeGen, closed?.error);
            }
          },
        },
      );
      if (active.get(remoteTerminalId) !== entry || entry.pendingUpgradeGen !== upgradeGen) {
        safeCloseHandle(handle);
        return;
      }
      entry.pendingUpgradeHandle = handle;
      entry.pendingUpgradeReadyTimer = setTimeout(() => {
        entry.pendingUpgradeReadyTimer = null;
        if (
          active.get(remoteTerminalId) !== entry ||
          entry.pendingUpgradeGen !== upgradeGen ||
          entry.pendingUpgradeHandle !== handle ||
          readySettled
        ) {
          return;
        }
        handlePendingFailure(
          entry,
          active,
          remoteTerminalId,
          upgradeGen,
          new Error("Cross-host viewer subscription ready timed out"),
        );
      }, CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      void Promise.resolve(handle.ready).then(
        () => {
          if (
            active.get(remoteTerminalId) !== entry ||
            entry.pendingUpgradeGen !== upgradeGen ||
            entry.pendingUpgradeHandle !== handle
          ) {
            safeCloseHandle(handle);
            return;
          }
          readySettled = true;
          clearPendingUpgradeReadyTimer(entry);
          // Subscription lease is active on the server: switch over and immediately release the prior lease
          // (RPC lease or previous subscription handle) so there is neither an unleased gap nor a double-hold.
          promoted = true;
          promotedGen = ++entry.gen;
          entry.pendingUpgradeHandle = null;
          clearSubReadyTimer(entry);
          clearUpgradeRetryTimer(entry);
          entry.upgradeRetryAttempt = 0;
          clearFallbackTimer(entry);
          const prevSub = entry.subHandle;
          entry.mode = "subscription";
          entry.subHandle = handle;
          safeCloseHandle(prevSub);
          if (entry.hasRpcLease) {
            entry.hasRpcLease = false;
            dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
          }
          if (!openedSettled && entry.settled) {
            upgradeTargetSubscriptionSettled(entry, active, remoteTerminalId);
          }
        },
        (error) => {
          handlePendingFailure(entry, active, remoteTerminalId, upgradeGen, error);
        },
      );
    } catch (error) {
      handlePendingFailure(entry, active, remoteTerminalId, upgradeGen, error);
    }
  };

  const attemptEntryUpgradeToSubscription = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    if (entry.mode !== "rpc") return;
    openPendingEntrySubscription(entry, active, remoteTerminalId, entry.settled);
  };

  const scheduleEntryUpgradeRetry = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    if (entry.mode !== "rpc" || active.get(remoteTerminalId) !== entry || !getSubscriber() || isSubscribeUnsupported()) {
      return;
    }
    clearUpgradeRetryTimer(entry);
    const delay =
      CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[
        Math.min(entry.upgradeRetryAttempt, CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS.length - 1)
      ]!;
    entry.upgradeRetryAttempt += 1;
    entry.upgradeRetryTimer = setTimeout(() => {
      entry.upgradeRetryTimer = null;
      attemptEntryUpgradeToSubscription(entry, active, remoteTerminalId);
    }, delay);
  };

  const fallbackEntryToRpc = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    gen: number,
    error: unknown,
  ): void => {
    if (entry.gen !== gen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") return;
    const unsupported = isUnsupportedSubscriptionError(error);
    if (unsupported) {
      markSubscribeUnsupported();
    }
    entry.gen += 1;
    clearSubReadyTimer(entry);
    const prevSub = entry.subHandle;
    entry.subHandle = null;
    if ((unsupported || !getSubscriber() || isSubscribeUnsupported()) && entry.pendingUpgradeHandle) {
      cancelPendingUpgrade(entry);
    }
    entry.mode = "rpc";
    entry.hasRpcLease = Boolean(getSender());
    // Start the RPC lease before closing the previous subscription handle so a still-healthy server
    // lease never drops to zero during fallback.
    dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, entry.settled);
    safeCloseHandle(prevSub);
    syncFallbackTimer(entry, remoteTerminalId);
    if (!unsupported && getSubscriber() && !isSubscribeUnsupported() && entry.pendingUpgradeHandle === null) {
      scheduleEntryUpgradeRetry(entry, active, remoteTerminalId);
    }
  };

  const openTargetSubscription = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    settled: boolean,
  ): void => {
    const activeSubscriber = getSubscriber();
    if (!activeSubscriber || isSubscribeUnsupported()) {
      entry.mode = "rpc";
      entry.hasRpcLease = Boolean(getSender());
      dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, settled);
      syncFallbackTimer(entry, remoteTerminalId);
      return;
    }
    entry.mode = "subscription";
    clearFallbackTimer(entry);
    clearSubReadyTimer(entry);
    const gen = ++entry.gen;
    let readySettled = false;
    const input: CrossHostPaneViewingSubInput = {
      terminalId: remoteTerminalId,
      ...(settled ? { settled: true } : {}),
      clientId: getClientSubscriptionId(),
    };
    try {
      const handle = activeSubscriber(
        input,
        () => {},
        {
          onClosed: (closed) => {
            fallbackEntryToRpc(entry, active, remoteTerminalId, gen, closed?.error);
          },
        },
      );
      if (entry.gen !== gen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") {
        safeCloseHandle(handle);
        return;
      }
      entry.subHandle = handle;
      entry.subReadyTimer = setTimeout(() => {
        entry.subReadyTimer = null;
        if (
          entry.gen !== gen ||
          active.get(remoteTerminalId) !== entry ||
          entry.mode !== "subscription" ||
          entry.subHandle !== handle ||
          readySettled
        ) {
          return;
        }
        fallbackEntryToRpc(
          entry,
          active,
          remoteTerminalId,
          gen,
          new Error("Cross-host viewer subscription ready timed out"),
        );
      }, CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      void Promise.resolve(handle.ready).then(
        () => {
          if (
            entry.gen !== gen ||
            active.get(remoteTerminalId) !== entry ||
            entry.mode !== "subscription" ||
            entry.subHandle !== handle
          ) {
            safeCloseHandle(handle);
            return;
          }
          readySettled = true;
          clearSubReadyTimer(entry);
          if (entry.hasRpcLease) {
            entry.hasRpcLease = false;
            dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
          }
        },
        (error) => {
          fallbackEntryToRpc(entry, active, remoteTerminalId, gen, error);
        },
      );
    } catch (error) {
      fallbackEntryToRpc(entry, active, remoteTerminalId, gen, error);
    }
  };

  const upgradeTargetSubscriptionSettled = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    const activeSubscriber = getSubscriber();
    if (!activeSubscriber || isSubscribeUnsupported()) {
      fallbackEntryToRpc(entry, active, remoteTerminalId, entry.gen, undefined);
      return;
    }
    if (entry.pendingUpgradeHandle) {
      cancelPendingUpgrade(entry);
    }
    openPendingEntrySubscription(entry, active, remoteTerminalId, true);
  };

  const recoverEntry = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    if (active.get(remoteTerminalId) !== entry) return;
    if (getSubscriber() && !isSubscribeUnsupported()) {
      clearUpgradeRetryTimer(entry);
      entry.upgradeRetryAttempt = 0;
      if (entry.pendingUpgradeHandle) {
        cancelPendingUpgrade(entry);
      }
      openPendingEntrySubscription(entry, active, remoteTerminalId, entry.settled);
    } else if (entry.mode === "subscription") {
      fallbackEntryToRpc(entry, active, remoteTerminalId, entry.gen, undefined);
    } else {
      dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, entry.settled);
    }
  };

  return {
    clearFallbackTimer,
    clearReadyTimers,
    clearUpgradeRetryTimer,
    cancelPendingUpgrade,
    syncFallbackTimer,
    attemptEntryUpgradeToSubscription,
    fallbackEntryToRpc,
    openTargetSubscription,
    upgradeTargetSubscriptionSettled,
    recoverEntry,
  };
}
