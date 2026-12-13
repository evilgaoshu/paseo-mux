import { useEffect, useState } from "react";
import type { PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import type { MuxOverview } from "../shared/rpc.js";
import { OVERVIEW_QUERY_KEY } from "./helpers.js";
import {
  getClientSubscriptionId,
  isUnsupportedSubscriptionError,
  safeCloseSubscriptionHandle,
  SUBSCRIPTION_RETRY_DELAYS_MS,
} from "./subscription-support.js";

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
export const OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS = SUBSCRIPTION_RETRY_DELAYS_MS;
/** Bounded timeout (ms) waiting for `handle.ready` to settle on a newly opened overview subscription. */
export const OVERVIEW_SUBSCRIPTION_READY_TIMEOUT_MS = 10_000;
/** Bounded timeout (ms) waiting for the first valid `MuxOverview` frame after `handle.ready` resolves. */
export const OVERVIEW_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS = 10_000;

let subscriber: OverviewSubscribeFn | null = null;
let permanentlyUnsupported = false;
let status: OverviewSubscriptionStatus = "unsupported";
let activeConsumers = 0;
let activeHandle: PluginSubscriptionHandle | null = null;
let activeGeneration = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let readyTimer: ReturnType<typeof setTimeout> | null = null;
let firstFrameTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
const activeWriters = new Set<OverviewQueryCacheWriter>();
const statusListeners = new Set<(next: OverviewSubscriptionStatus) => void>();

function isValidOverviewSnapshot(value: unknown): value is MuxOverview {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { connection?: unknown; workspaces?: unknown };
  if (!candidate.connection || typeof candidate.connection !== "object" || Array.isArray(candidate.connection)) {
    return false;
  }
  const connStatus = (candidate.connection as { status?: unknown }).status;
  if (connStatus !== "connected" && connStatus !== "unavailable") return false;
  return Array.isArray(candidate.workspaces);
}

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

function notifyStatusListeners(next: OverviewSubscriptionStatus): void {
  for (const listener of [...statusListeners]) {
    listener(next);
  }
}

function setStatus(next: OverviewSubscriptionStatus): void {
  if (status === next) return;
  status = next;
  notifyStatusListeners(next);
}

function clearRetryTimer(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function clearReadyTimer(): void {
  if (readyTimer !== null) {
    clearTimeout(readyTimer);
    readyTimer = null;
  }
}

function clearFirstFrameTimer(): void {
  if (firstFrameTimer !== null) {
    clearTimeout(firstFrameTimer);
    firstFrameTimer = null;
  }
}

function clearConnectionTimers(): void {
  clearReadyTimer();
  clearFirstFrameTimer();
}

function closeActiveHandle(): void {
  activeGeneration += 1;
  clearConnectionTimers();
  const handle = activeHandle;
  activeHandle = null;
  safeCloseSubscriptionHandle(handle);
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
      // Keep status in `"fallback"` while retrying so `useQuery.enabled` never oscillates and breaks polling backoff.
      openSubscription({ preserveFallback: true });
    }
  }, delay);
}

function handleSubscriptionFailure(gen: number, error: unknown): void {
  if (gen !== activeGeneration) return;
  activeGeneration += 1;
  clearConnectionTimers();
  const handle = activeHandle;
  activeHandle = null;
  safeCloseSubscriptionHandle(handle);
  if (isUnsupportedSubscriptionError(error)) {
    const flippedPermanent = !permanentlyUnsupported;
    permanentlyUnsupported = true;
    clearRetryTimer();
    if (status === "fallback") {
      if (flippedPermanent) notifyStatusListeners(status);
    } else {
      setStatus("fallback");
    }
    return;
  }
  setStatus("fallback");
  if (activeConsumers > 0) {
    scheduleRetry();
  }
}

function openSubscription(options: { preserveFallback?: boolean } = {}): void {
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
  if (!(options.preserveFallback && status === "fallback")) {
    setStatus("connecting");
  }

  let readySettled = false;
  let receivedValidFrame = false;

  readyTimer = setTimeout(() => {
    readyTimer = null;
    if (gen !== activeGeneration || readySettled || receivedValidFrame) return;
    handleSubscriptionFailure(gen, new Error("Overview subscription ready timed out"));
  }, OVERVIEW_SUBSCRIPTION_READY_TIMEOUT_MS);

  try {
    const handle = subscriber(
      { clientId: getClientSubscriptionId() },
      (snapshot) => {
        if (gen !== activeGeneration) return;
        if (!isValidOverviewSnapshot(snapshot)) return;
        writeOverviewSnapshot(snapshot);
        if (!receivedValidFrame) {
          receivedValidFrame = true;
          clearConnectionTimers();
          retryAttempt = 0;
          setStatus("live");
        }
      },
      {
        onClosed: (closed) => {
          handleSubscriptionFailure(gen, closed?.error);
        },
      },
    );
    if (gen !== activeGeneration) {
      // Already closed or superseded synchronously inside subscribe().
      safeCloseSubscriptionHandle(handle);
      return;
    }
    activeHandle = handle;
    void Promise.resolve(handle.ready).then(
      () => {
        if (gen !== activeGeneration) return;
        readySettled = true;
        clearReadyTimer();
        if (receivedValidFrame) return;
        // Stay in `"connecting"` / `"fallback"` until valid overview data arrives; abandon half-open streams on timeout.
        firstFrameTimer = setTimeout(() => {
          firstFrameTimer = null;
          if (gen !== activeGeneration || receivedValidFrame) return;
          handleSubscriptionFailure(gen, new Error("Overview subscription initial snapshot timed out"));
        }, OVERVIEW_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS);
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

/** True when the overview subscription is in transient fallback waiting to retry (not permanently unsupported). */
export function isOverviewSubscriptionTransientFallback(): boolean {
  return status === "fallback" && !permanentlyUnsupported && subscriber !== null;
}

/**
 * Immediately clears any pending retry backoff and reopens the overview subscription when consumers are active
 * and the host supports subscriptions. Returns `true` if a reconnect attempt started, `false` otherwise.
 */
export function reconnectOverviewSubscriptionNow(): boolean {
  if (activeConsumers <= 0 || !subscriber || permanentlyUnsupported) return false;
  clearRetryTimer();
  retryAttempt = 0;
  openSubscription();
  return true;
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

export interface OverviewSubscriptionSnapshot {
  readonly status: OverviewSubscriptionStatus;
  readonly transientFallback: boolean;
}

function getOverviewSubscriptionSnapshot(): OverviewSubscriptionSnapshot {
  return {
    status: getOverviewSubscriptionStatus(),
    transientFallback: isOverviewSubscriptionTransientFallback(),
  };
}

/** React hook tracking both overview subscription status and whether a `"fallback"` is transient vs permanently unsupported. */
export function useOverviewSubscriptionSnapshot(): OverviewSubscriptionSnapshot {
  const [snapshot, setSnapshot] = useState<OverviewSubscriptionSnapshot>(getOverviewSubscriptionSnapshot);
  useEffect(() => {
    const sync = () => {
      const next = getOverviewSubscriptionSnapshot();
      setSnapshot((prev) =>
        prev.status === next.status && prev.transientFallback === next.transientFallback ? prev : next,
      );
    };
    sync();
    return subscribeOverviewSubscriptionStatus(sync);
  }, []);
  return snapshot;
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
