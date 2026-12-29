import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxOverviewSub, type MuxOverview } from "../shared/rpc.js";
import type { SubscriptionDescriptor } from "./backend/types.js";
import { mayReloadChats } from "./host.js";
import type { ManagementContext, PaseoApi } from "./rpc-context.js";
import { buildOverviewSnapshot } from "./rpc-overview.js";

/** Minimum interval (ms) between coalesced overview push rebuilds during event bursts. */
export const DEFAULT_OVERVIEW_PUSH_COALESCE_MS = 250;
/** Periodic reconciliation check interval (ms) for non-event overview facts; pushes only when semantic state changed. */
export const DEFAULT_OVERVIEW_SAFETY_SNAPSHOT_MS = 30_000;
/** Consecutive `buildOverviewSnapshot` failures before closing active subscriptions with an error. */
export const DEFAULT_MAX_OVERVIEW_BUILD_FAILURES = 4;
/** Maximum concurrent `mux.overview.subscribe` subscriptions globally across all clients. */
export const MAX_OVERVIEW_SUBSCRIPTIONS = 32;
/** Maximum concurrent `mux.overview.subscribe` subscriptions per `clientId`. */
export const MAX_OVERVIEW_SUBSCRIPTIONS_PER_CLIENT = 4;

const BACKEND_STREAM_RETRY_BASE_MS = 1_000;
const BACKEND_STREAM_RETRY_MAX_MS = 30_000;
const BUILD_RETRY_BASE_MS = 250;
const BUILD_RETRY_MAX_MS = 10_000;

/**
 * Non-empty unscoped backend descriptors for the single shared overview event stream.
 * Passing `[]` to `composite.subscribe` returns an empty stream, so all 4 lifecycle event types are explicit.
 */
const OVERVIEW_BACKEND_SUBSCRIPTIONS: SubscriptionDescriptor[] = [
  { type: "pane.agent_detected" },
  { type: "pane.agent_status_changed" },
  { type: "pane.updated" },
  { type: "pane.moved" },
];

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const field = record[key];
    if (field === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(field)}`);
  }
  return `{${parts.join(",")}}`;
}

/** Canonical semantic fingerprint of an overview snapshot omitting `serverNow`. */
export function canonicalOverviewKey(snapshot: MuxOverview): string {
  const { serverNow: _ignored, ...rest } = snapshot;
  return canonicalJson(rest);
}

interface OverviewSubscriber {
  readonly clientKey: string;
  readonly paseo: PaseoApi;
  readonly mayReload: boolean;
  readonly push: (snapshot: MuxOverview) => Promise<void>;
  readonly signal: AbortSignal;
  closed: boolean;
  pushing: boolean;
  pending: MuxOverview | null;
  needsInitial: boolean;
  lastPushedKey: string | null;
  lastPushAt: number;
  cleanup: () => void;
  fail: (error: Error) => void;
}

export interface OverviewSubscriptionHub {
  /** Mark overview state dirty; schedules a single-flight coalesced rebuild if any subscriber is active. */
  markDirty(): void;
  /** Rebind the shared backend event stream and push a fresh snapshot after backend config invalidation. */
  onBackendInvalidated(): void;
  /** Current active subscriber count (for tests/inspection). */
  subscriberCount(): number;
  /** Tear down all subscribers, backend stream, poll lease, and timers on plugin shutdown. */
  stop(): void;
}

export function createOverviewSubscriptionHub(
  server: Pick<PluginServerContext, "handle">,
  ctx: ManagementContext,
  options: { isStopped: () => boolean },
): OverviewSubscriptionHub {
  const { deps, now, statePoll } = ctx;
  const { isStopped } = options;
  const coalesceMs = Math.max(0, deps.overviewPushCoalesceMs ?? DEFAULT_OVERVIEW_PUSH_COALESCE_MS);
  const safetySnapshotMs = Math.max(0, deps.overviewSafetySnapshotMs ?? DEFAULT_OVERVIEW_SAFETY_SNAPSHOT_MS);
  const maxBuildFailures = Math.max(1, deps.maxOverviewBuildFailures ?? DEFAULT_MAX_OVERVIEW_BUILD_FAILURES);
  const maxGlobal = Math.max(1, deps.maxOverviewSubscriptions ?? MAX_OVERVIEW_SUBSCRIPTIONS);
  const maxPerClient = Math.max(1, deps.maxOverviewSubscriptionsPerClient ?? MAX_OVERVIEW_SUBSCRIPTIONS_PER_CLIENT);

  const subscribers = new Set<OverviewSubscriber>();
  const clientCounts = new Map<string, number>();

  let releaseStatePollLease: (() => void) | null = null;
  let streamEpoch = 0;
  let streamAbort: AbortController | null = null;
  let streamRetryTimer: ReturnType<typeof setTimeout> | undefined;

  let inFlight: Promise<void> | null = null;
  let dirty = false;
  let suppressUnseenDirty = false;
  let microtaskScheduled = false;
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
  let buildRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let consecutiveBuildFailures = 0;
  let safetyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBuildAt: number | null = null;

  const clearCoalesceTimer = (): void => {
    if (coalesceTimer !== undefined) {
      clearTimeout(coalesceTimer);
      coalesceTimer = undefined;
    }
  };

  const clearBuildRetryTimer = (): void => {
    if (buildRetryTimer !== undefined) {
      clearTimeout(buildRetryTimer);
      buildRetryTimer = undefined;
    }
  };

  const clearSafetyTimer = (): void => {
    if (safetyTimer !== undefined) {
      clearTimeout(safetyTimer);
      safetyTimer = undefined;
    }
  };

  const stopBackendStream = (): void => {
    streamEpoch += 1;
    if (streamRetryTimer !== undefined) {
      clearTimeout(streamRetryTimer);
      streamRetryTimer = undefined;
    }
    if (streamAbort) {
      streamAbort.abort();
      streamAbort = null;
    }
  };

  const hasPendingInitial = (): boolean => {
    for (const sub of subscribers) {
      if (!sub.closed && !sub.signal.aborted && sub.needsInitial) return true;
    }
    return false;
  };

  const enqueuePush = (sub: OverviewSubscriber, snapshot: MuxOverview): void => {
    if (sub.closed || isStopped() || sub.signal.aborted) return;
    sub.pending = snapshot;
    if (sub.pushing) return;
    sub.pushing = true;
    const pump = () => {
      const next = sub.pending;
      sub.pending = null;
      if (!next || sub.closed || isStopped() || sub.signal.aborted) {
        sub.pushing = false;
        return;
      }
      Promise.resolve()
        .then(() => {
          if (sub.closed || isStopped() || sub.signal.aborted) return;
          return sub.push(next);
        })
        .catch(() => {
          // Swallow transport rejection on closed/aborted subscriptions without unhandled rejections.
        })
        .finally(() => {
          if (sub.pending && !sub.closed && !isStopped() && !sub.signal.aborted) {
            pump();
          } else {
            sub.pushing = false;
          }
        });
    };
    pump();
  };

  const scheduleSafetyTimer = (minDelayMs = 0): void => {
    clearSafetyTimer();
    if (isStopped() || subscribers.size === 0 || safetySnapshotMs <= 0 || lastBuildAt === null) return;
    let hasSyncedSubscriber = false;
    for (const sub of subscribers) {
      if (!sub.closed && !sub.signal.aborted && !sub.needsInitial) {
        hasSyncedSubscriber = true;
        break;
      }
    }
    if (!hasSyncedSubscriber) return;
    const currentNow = now();
    const dueAt = lastBuildAt + safetySnapshotMs;
    const delay = Math.max(minDelayMs, Math.max(1, dueAt - currentNow));
    safetyTimer = setTimeout(() => {
      safetyTimer = undefined;
      if (isStopped() || subscribers.size === 0) return;
      markDirty();
    }, delay);
    safetyTimer.unref?.();
  };

  const flushBuild = (): void => {
    if (isStopped() || subscribers.size === 0 || inFlight) return;
    if (!dirty && !hasPendingInitial()) return;
    const lead = [...subscribers].find((sub) => !sub.closed && !sub.signal.aborted);
    if (!lead) return;

    dirty = false;
    clearCoalesceTimer();
    clearBuildRetryTimer();

    let buildFailed = false;
    let buildError: unknown = null;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const snapshot = await buildOverviewSnapshot(ctx, {
          paseo: lead.paseo,
          mayReload: lead.mayReload,
          noAutoStart: false,
          renewPollLease: false,
          lastRequiresAttention: ctx.lastRequiresAttention,
          runUnseenSync: (fn) => {
            suppressUnseenDirty = true;
            try {
              fn();
            } finally {
              suppressUnseenDirty = false;
            }
          },
        });
        if (isStopped() || subscribers.size === 0) return;
        // The build used the lead's handle, which Paseo 0.23.0 closes when its subscription ends: the chats may be
        // missing from this snapshot, so build again with another subscriber's.
        if (lead.closed || lead.signal.aborted) {
          dirty = true;
          return;
        }
        consecutiveBuildFailures = 0;
        const key = canonicalOverviewKey(snapshot);
        const at = now();
        lastBuildAt = at;
        for (const sub of [...subscribers]) {
          if (sub.closed || sub.signal.aborted) continue;
          const changed = sub.lastPushedKey === null || sub.lastPushedKey !== key;
          if (sub.needsInitial || changed) {
            sub.needsInitial = false;
            sub.lastPushedKey = key;
            sub.lastPushAt = at;
            enqueuePush(sub, snapshot);
          }
        }
      } catch (error) {
        buildFailed = true;
        buildError = error;
        consecutiveBuildFailures += 1;
        lastBuildAt = now();
      } finally {
        if (inFlight === run) inFlight = null;
        if (!isStopped() && subscribers.size > 0) {
          if (buildFailed) {
            if (consecutiveBuildFailures >= maxBuildFailures) {
              const detail = buildError instanceof Error ? buildError.message : String(buildError ?? "unknown error");
              const terminalError = new Error(
                `Overview snapshot failed after ${consecutiveBuildFailures} consecutive attempts: ${detail}`,
              );
              consecutiveBuildFailures = 0;
              for (const sub of [...subscribers]) {
                sub.fail(terminalError);
              }
            } else {
              dirty = true;
              scheduleSafetyTimer(safetySnapshotMs);
              if (buildRetryTimer === undefined && (dirty || hasPendingInitial())) {
                const baseDelay = Math.max(coalesceMs, BUILD_RETRY_BASE_MS);
                const delayMs = Math.min(BUILD_RETRY_MAX_MS, baseDelay * 2 ** Math.min(consecutiveBuildFailures - 1, 5));
                buildRetryTimer = setTimeout(() => {
                  buildRetryTimer = undefined;
                  if (isStopped() || subscribers.size === 0) return;
                  flushBuild();
                }, delayMs);
                buildRetryTimer.unref?.();
              }
            }
          } else {
            scheduleSafetyTimer();
            if (dirty || hasPendingInitial()) {
              scheduleBuild();
            }
          }
        }
      }
    })();
    inFlight = run;
  };

  const scheduleBuild = (): void => {
    if (isStopped() || subscribers.size === 0) return;
    if (inFlight) return;
    if (hasPendingInitial()) {
      clearCoalesceTimer();
      if (!microtaskScheduled) {
        microtaskScheduled = true;
        queueMicrotask(() => {
          microtaskScheduled = false;
          flushBuild();
        });
      }
      return;
    }
    if (!dirty) return;
    const remaining = lastBuildAt === null || coalesceMs <= 0
      ? 0
      : Math.max(0, coalesceMs - (now() - lastBuildAt));
    if (remaining <= 0) {
      clearCoalesceTimer();
      if (!microtaskScheduled) {
        microtaskScheduled = true;
        queueMicrotask(() => {
          microtaskScheduled = false;
          flushBuild();
        });
      }
      return;
    }
    if (coalesceTimer === undefined) {
      coalesceTimer = setTimeout(() => {
        coalesceTimer = undefined;
        flushBuild();
      }, remaining);
      coalesceTimer.unref?.();
    }
  };

  const markDirty = (): void => {
    if (isStopped() || subscribers.size === 0) return;
    clearBuildRetryTimer();
    dirty = true;
    scheduleBuild();
  };

  const unsubscribeUnseen = ctx.finishedUnseen.onChange(() => {
    if (suppressUnseenDirty) return;
    markDirty();
  });

  const startBackendStream = (retryAttempt = 0): void => {
    stopBackendStream();
    if (isStopped() || subscribers.size === 0) return;
    const epoch = streamEpoch;
    const controller = new AbortController();
    streamAbort = controller;

    void (async () => {
      let attempt = retryAttempt;
      try {
        const { backendMode } = await deps.readSettings();
        if (epoch !== streamEpoch || isStopped() || subscribers.size === 0 || controller.signal.aborted) return;
        const active = await ctx.backend.resolve(backendMode);
        if (epoch !== streamEpoch || isStopped() || subscribers.size === 0 || controller.signal.aborted) return;
        if (!active.subscribe) return;
        const stream = active.subscribe(OVERVIEW_BACKEND_SUBSCRIPTIONS, { signal: controller.signal });
        try {
          for await (const envelope of stream) {
            if (epoch !== streamEpoch || isStopped() || subscribers.size === 0 || controller.signal.aborted) break;
            if (envelope.event !== "observer.disconnected") {
              attempt = 0;
            }
            markDirty();
          }
        } finally {
          try {
            stream.close();
          } catch {
            // Ignore stream close errors during teardown or reconnect.
          }
        }
      } catch {
        // Backend unavailable or retired; fall through to bounded retry while subscribers remain.
      }
      if (epoch !== streamEpoch || isStopped() || subscribers.size === 0 || controller.signal.aborted) return;
      const delayMs = Math.min(BACKEND_STREAM_RETRY_MAX_MS, BACKEND_STREAM_RETRY_BASE_MS * 2 ** Math.min(attempt, 5));
      streamRetryTimer = setTimeout(() => {
        streamRetryTimer = undefined;
        if (epoch !== streamEpoch || isStopped() || subscribers.size === 0) return;
        startBackendStream(attempt + 1);
      }, delayMs);
      streamRetryTimer.unref?.();
    })();
  };

  const teardownActiveResources = (): void => {
    stopBackendStream();
    clearCoalesceTimer();
    clearBuildRetryTimer();
    clearSafetyTimer();
    consecutiveBuildFailures = 0;
    dirty = false;
    lastBuildAt = null;
    if (releaseStatePollLease) {
      const release = releaseStatePollLease;
      releaseStatePollLease = null;
      release();
    }
  };

  // Returns a lifecycle Promise that stays pending while open, resolves on abort/stop, and rejects on sustained
  // build failures so Paseo acknowledges immediately and sends `plugin.rpc.closed` with the error on failure.
  server.handle(muxOverviewSub, (input, context) => {
    if (isStopped() || context.signal.aborted) return;

    const clientKey = input.clientId ?? "__anonymous__";
    if (subscribers.size >= maxGlobal) {
      throw new Error(`Too many overview subscriptions (limit ${maxGlobal})`);
    }
    if ((clientCounts.get(clientKey) ?? 0) >= maxPerClient) {
      throw new Error(`Too many overview subscriptions for this client (limit ${maxPerClient})`);
    }

    let resolveLifecycle!: () => void;
    let rejectLifecycle!: (error: Error) => void;
    let lifecycleSettled = false;
    const lifecycle = new Promise<void>((resolve, reject) => {
      resolveLifecycle = resolve;
      rejectLifecycle = reject;
    });

    const detach = (): void => {
      if (sub.closed) return;
      sub.closed = true;
      sub.pending = null;
      subscribers.delete(sub);
      const remaining = (clientCounts.get(clientKey) ?? 1) - 1;
      if (remaining <= 0) clientCounts.delete(clientKey);
      else clientCounts.set(clientKey, remaining);
      if (subscribers.size === 0) {
        teardownActiveResources();
      } else {
        scheduleSafetyTimer();
      }
    };

    const wasEmpty = subscribers.size === 0;
    const sub: OverviewSubscriber = {
      clientKey,
      paseo: context.paseo,
      mayReload: mayReloadChats(context),
      push: context.push,
      signal: context.signal,
      closed: false,
      pushing: false,
      pending: null,
      needsInitial: true,
      lastPushedKey: null,
      lastPushAt: now(),
      cleanup: () => {
        detach();
        if (!lifecycleSettled) {
          lifecycleSettled = true;
          resolveLifecycle();
        }
      },
      fail: (error: Error) => {
        detach();
        if (!lifecycleSettled) {
          lifecycleSettled = true;
          rejectLifecycle(error);
        }
      },
    };

    subscribers.add(sub);
    clientCounts.set(clientKey, (clientCounts.get(clientKey) ?? 0) + 1);
    context.signal.addEventListener("abort", sub.cleanup, { once: true });

    if (wasEmpty) {
      releaseStatePollLease = statePoll.acquireLease();
      startBackendStream(0);
    }

    scheduleBuild();
    return lifecycle;
  });

  return {
    markDirty,
    onBackendInvalidated: () => {
      if (isStopped() || subscribers.size === 0) return;
      startBackendStream(0);
      markDirty();
    },
    subscriberCount: () => subscribers.size,
    stop: () => {
      unsubscribeUnseen();
      for (const sub of [...subscribers]) {
        sub.cleanup();
      }
      subscribers.clear();
      clientCounts.clear();
      teardownActiveResources();
    },
  };
}
