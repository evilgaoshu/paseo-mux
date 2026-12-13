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

/** Fallback renewal interval when Host A is in RPC mode while Host B holds a timer-free subscription lease. */
export const CROSS_HOST_VIEWER_RENEW_MS = 20_000;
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
  pendingUpgradeHandle: PluginSubscriptionHandle | null;
  pendingUpgradeGen: number;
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
  clearUpgradeRetryTimer(entry: ForwardedTargetEntry): void;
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

  const clearUpgradeRetryTimer = (entry: ForwardedTargetEntry): void => {
    if (entry.upgradeRetryTimer !== null) {
      clearTimeout(entry.upgradeRetryTimer);
      entry.upgradeRetryTimer = null;
    }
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

  const handleEntryUpgradeFailure = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
    upgradeGen: number,
    error: unknown,
  ): void => {
    if (entry.mode !== "rpc" || active.get(remoteTerminalId) !== entry || entry.pendingUpgradeGen !== upgradeGen) {
      return;
    }
    entry.pendingUpgradeGen += 1;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);
    if (isUnsupportedSubscriptionError(error)) {
      markSubscribeUnsupported();
      return;
    }
    if (getSubscriber() && !isSubscribeUnsupported()) {
      scheduleEntryUpgradeRetry(entry, active, remoteTerminalId);
    }
  };

  const attemptEntryUpgradeToSubscription = (
    entry: ForwardedTargetEntry,
    active: Map<string, ForwardedTargetEntry>,
    remoteTerminalId: string,
  ): void => {
    const activeSubscriber = getSubscriber();
    if (
      entry.mode !== "rpc" ||
      active.get(remoteTerminalId) !== entry ||
      entry.pendingUpgradeHandle !== null ||
      !activeSubscriber ||
      isSubscribeUnsupported()
    ) {
      return;
    }
    const upgradeGen = ++entry.pendingUpgradeGen;
    const openedSettled = entry.settled;
    let promoted = false;
    let promotedGen = 0;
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
              handleEntryUpgradeFailure(entry, active, remoteTerminalId, upgradeGen, closed?.error);
            }
          },
        },
      );
      if (entry.mode !== "rpc" || active.get(remoteTerminalId) !== entry || entry.pendingUpgradeGen !== upgradeGen) {
        safeCloseHandle(handle);
        return;
      }
      entry.pendingUpgradeHandle = handle;
      void Promise.resolve(handle.ready).then(
        () => {
          if (
            entry.mode !== "rpc" ||
            active.get(remoteTerminalId) !== entry ||
            entry.pendingUpgradeGen !== upgradeGen ||
            entry.pendingUpgradeHandle !== handle
          ) {
            safeCloseHandle(handle);
            return;
          }
          // Subscription lease is active on the server: switch over and immediately release the RPC lease
          // so there is neither an unleased gap nor a double-held lease.
          promoted = true;
          promotedGen = ++entry.gen;
          entry.pendingUpgradeHandle = null;
          clearUpgradeRetryTimer(entry);
          entry.upgradeRetryAttempt = 0;
          clearFallbackTimer(entry);
          entry.mode = "subscription";
          entry.subHandle = handle;
          if (entry.hasRpcLease) {
            entry.hasRpcLease = false;
            dispatchPaneSeen(remoteTerminalId, false, entry.viewerId);
          }
          if (!openedSettled && entry.settled) {
            upgradeTargetSubscriptionSettled(entry, active, remoteTerminalId);
          }
        },
        (error) => {
          handleEntryUpgradeFailure(entry, active, remoteTerminalId, upgradeGen, error);
        },
      );
    } catch (error) {
      handleEntryUpgradeFailure(entry, active, remoteTerminalId, upgradeGen, error);
    }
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
    entry.pendingUpgradeGen += 1;
    const prevSub = entry.subHandle;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.subHandle = null;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);
    safeCloseHandle(prevSub);
    entry.mode = "rpc";
    entry.hasRpcLease = Boolean(getSender());
    dispatchPaneSeen(remoteTerminalId, true, entry.viewerId, entry.settled);
    syncFallbackTimer(entry, remoteTerminalId);
    if (!unsupported && getSubscriber() && !isSubscribeUnsupported()) {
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
    const gen = ++entry.gen;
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
      void Promise.resolve(handle.ready).then(
        () => {
          if (entry.gen !== gen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") return;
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
    const oldHandle = entry.subHandle;
    const prevUpgrade = entry.pendingUpgradeHandle;
    entry.pendingUpgradeHandle = null;
    safeCloseHandle(prevUpgrade);

    const upgradeGen = ++entry.gen;
    const input: CrossHostPaneViewingSubInput = {
      terminalId: remoteTerminalId,
      settled: true,
      clientId: getClientSubscriptionId(),
    };
    try {
      const newHandle = activeSubscriber(
        input,
        () => {},
        {
          onClosed: (closed) => {
            fallbackEntryToRpc(entry, active, remoteTerminalId, upgradeGen, closed?.error);
          },
        },
      );
      if (entry.gen !== upgradeGen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") {
        safeCloseHandle(newHandle);
        return;
      }
      entry.pendingUpgradeHandle = newHandle;
      void Promise.resolve(newHandle.ready).then(
        () => {
          if (entry.gen !== upgradeGen || active.get(remoteTerminalId) !== entry || entry.mode !== "subscription") {
            safeCloseHandle(newHandle);
            return;
          }
          entry.subHandle = newHandle;
          entry.pendingUpgradeHandle = null;
          safeCloseHandle(oldHandle);
        },
        (error) => {
          fallbackEntryToRpc(entry, active, remoteTerminalId, upgradeGen, error);
        },
      );
    } catch (error) {
      fallbackEntryToRpc(entry, active, remoteTerminalId, upgradeGen, error);
    }
  };

  return {
    clearFallbackTimer,
    clearUpgradeRetryTimer,
    syncFallbackTimer,
    attemptEntryUpgradeToSubscription,
    fallbackEntryToRpc,
    openTargetSubscription,
    upgradeTargetSubscriptionSettled,
  };
}
