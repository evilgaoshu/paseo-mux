import { useEffect, useState } from "react";
import type { PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import type { MuxOverview } from "../shared/rpc.js";
import { OVERVIEW_QUERY_KEY } from "./helpers.js";
import { getClientSubscriptionId, isUnsupportedSubscriptionError } from "./subscription-support.js";

export type OverviewSubscriptionStatus = "unsupported" | "idle" | "connecting" | "live" | "fallback";

/** True while a registered overview subscriber owns live refreshes for active windows (suppressing mount/interval polling). */
export function isOverviewSubscriptionManaged(current: OverviewSubscriptionStatus): boolean {
  return current === "idle" || current === "connecting" || current === "live";
}

export type OverviewSubscribeFn = (
  input: { clientId?: string },
  onEvent: (snapshot: MuxOverview) => void,
  options?: PluginSubscribeOptions,
) => PluginSubscriptionHandle;

export interface OverviewQueryCacheWriter {
  /** Optional underlying cache identity (e.g. TanStack `QueryClient`) used to deduplicate writes across consumers sharing one cache while updating distinct caches. */
  getTarget?(): unknown;
  setQueryData?(queryKey: readonly unknown[], data: MuxOverview): unknown;
}

/** Exponential reconnect delays after transient subscription failures/closes while consumers remain active. */
export const OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS = [5_000, 15_000, 30_000] as const;

let subscriber: OverviewSubscribeFn | null = null;
let permanentlyUnsupported = false;
let status: OverviewSubscriptionStatus = "unsupported";
let activeConsumers = 0;
let activeHandle: PluginSubscriptionHandle | null = null;
let activeGeneration = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
const activeWriters = new Set<OverviewQueryCacheWriter>();
const statusListeners = new Set<(next: OverviewSubscriptionStatus) => void>();

function writeOverviewSnapshot(snapshot: MuxOverview): void {
  const seenTargets = new Set<unknown>();
  for (const writer of activeWriters) {
    if (typeof writer.setQueryData !== "function") continue;
    const target = typeof writer.getTarget === "function" ? writer.getTarget() : writer;
    if (target != null) {
      if (seenTargets.has(target)) continue;
      seenTargets.add(target);
    }
    writer.setQueryData(OVERVIEW_QUERY_KEY, snapshot);
  }
}

function setStatus(next: OverviewSubscriptionStatus): void {
  if (status === next) return;
  status = next;
  for (const listener of [...statusListeners]) {
    listener(next);
  }
}

function clearRetryTimer(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function closeActiveHandle(): void {
  activeGeneration += 1;
  const handle = activeHandle;
  activeHandle = null;
  if (handle) {
    try {
      handle();
    } catch {
      // Ignore teardown errors from host subscriptions.
    }
  }
}

function scheduleRetry(): void {
  if (activeConsumers <= 0 || !subscriber || permanentlyUnsupported) return;
  clearRetryTimer();
  const delay =
    OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[
      Math.min(retryAttempt, OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS.length - 1)
    ]!;
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (activeConsumers > 0 && subscriber && !permanentlyUnsupported && !activeHandle) {
      openSubscription();
    }
  }, delay);
}

function handleSubscriptionFailure(gen: number, error: unknown): void {
  if (gen !== activeGeneration) return;
  activeGeneration += 1;
  const handle = activeHandle;
  activeHandle = null;
  if (handle) {
    try {
      handle();
    } catch {
      // Ignore teardown errors from host subscriptions.
    }
  }
  if (isUnsupportedSubscriptionError(error)) {
    permanentlyUnsupported = true;
    clearRetryTimer();
    setStatus("fallback");
    return;
  }
  setStatus("fallback");
  if (activeConsumers > 0) {
    scheduleRetry();
  }
}

function openSubscription(): void {
  if (!subscriber) {
    setStatus("unsupported");
    return;
  }
  if (permanentlyUnsupported) {
    setStatus("fallback");
    return;
  }
  if (activeConsumers <= 0) return;

  clearRetryTimer();
  closeActiveHandle();
  const gen = ++activeGeneration;
  setStatus("connecting");

  try {
    const handle = subscriber(
      { clientId: getClientSubscriptionId() },
      (snapshot) => {
        if (gen !== activeGeneration) return;
        writeOverviewSnapshot(snapshot);
      },
      {
        onClosed: (closed) => {
          handleSubscriptionFailure(gen, closed?.error);
        },
      },
    );
    if (gen !== activeGeneration) {
      // Already closed or superseded synchronously inside subscribe().
      try {
        handle();
      } catch {
        // Ignore teardown errors.
      }
      return;
    }
    activeHandle = handle;
    void Promise.resolve(handle.ready).then(
      () => {
        if (gen !== activeGeneration) return;
        retryAttempt = 0;
        setStatus("live");
      },
      (error) => {
        handleSubscriptionFailure(gen, error);
      },
    );
  } catch (error) {
    handleSubscriptionFailure(gen, error);
  }
}

/**
 * Registers the host's imperative `mux.overview.subscribe` function (called once from `index.client.tsx`
 * when `typeof client.subscribe === "function"`). Returns an idempotent cleanup that releases any active
 * subscription and resets registration state.
 */
export function registerOverviewSubscriber(subscribeFn: OverviewSubscribeFn): () => void {
  subscriber = subscribeFn;
  permanentlyUnsupported = false;
  retryAttempt = 0;
  clearRetryTimer();
  if (activeConsumers > 0) {
    openSubscription();
  } else {
    setStatus("idle");
  }
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    if (subscriber !== subscribeFn) return;
    subscriber = null;
    permanentlyUnsupported = false;
    retryAttempt = 0;
    clearRetryTimer();
    closeActiveHandle();
    setStatus("unsupported");
  };
}

/**
 * Ref-counted acquisition of the single host-wide `mux.overview.subscribe` stream shared across all active
 * `useOverview()` callers (`MuxSidebarItem`, every `MuxWorkspaceRowBadge`, `MuxOverviewScreen`).
 *
 * - `0 -> 1`: opens one subscription (immediately retrying after any transient fallback) and writes pushed
 *   `MuxOverview` snapshots straight into `OVERVIEW_QUERY_KEY`.
 * - `1 -> 0`: immediately releases the handle and cancels any pending retry timer so the daemon drops its
 *   `statePoll` lease when blurred, idle, backgrounded, or unmounted.
 */
export function acquireOverviewSubscription(queryClient: OverviewQueryCacheWriter): () => void {
  const trackWriter = typeof queryClient?.setQueryData === "function";
  if (trackWriter) {
    activeWriters.add(queryClient);
  }
  const prevCount = activeConsumers;
  activeConsumers += 1;
  if (prevCount === 0) {
    retryAttempt = 0;
    if (subscriber && !permanentlyUnsupported) {
      openSubscription();
    } else if (!subscriber) {
      setStatus("unsupported");
    } else {
      setStatus("fallback");
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (trackWriter) {
      activeWriters.delete(queryClient);
    }
    activeConsumers = Math.max(0, activeConsumers - 1);
    if (activeConsumers === 0) {
      clearRetryTimer();
      closeActiveHandle();
      retryAttempt = 0;
      if (!subscriber) {
        setStatus("unsupported");
      } else if (permanentlyUnsupported) {
        setStatus("fallback");
      } else {
        setStatus("idle");
      }
    }
  };
}

/** Current overview subscription status (`"unsupported" | "connecting" | "live" | "fallback"`). */
export function getOverviewSubscriptionStatus(): OverviewSubscriptionStatus {
  return status;
}

/** Subscribes to status transitions; returns an unsubscribe function. */
export function subscribeOverviewSubscriptionStatus(
  listener: (next: OverviewSubscriptionStatus) => void,
): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

/** React hook tracking the host's singleton overview subscription status. */
export function useOverviewSubscriptionStatus(): OverviewSubscriptionStatus {
  const [current, setCurrent] = useState<OverviewSubscriptionStatus>(getOverviewSubscriptionStatus);
  useEffect(() => {
    setCurrent(getOverviewSubscriptionStatus());
    return subscribeOverviewSubscriptionStatus(setCurrent);
  }, []);
  return current;
}

/** Resets all module state (intended for unit tests). */
export function resetOverviewSubscriptionState(): void {
  clearRetryTimer();
  closeActiveHandle();
  subscriber = null;
  permanentlyUnsupported = false;
  activeConsumers = 0;
  retryAttempt = 0;
  activeWriters.clear();
  setStatus("unsupported");
}
