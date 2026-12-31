import type { PluginServerContext } from "@getpaseo/plugin/server";
import { muxOverviewSub, type MuxOverview } from "../shared/rpc.js";
import type { SubscriptionDescriptor } from "./backend/types.js";
import { mayReloadChats } from "./host.js";
import type { ManagementContext, PaseoApi } from "./rpc-context.js";
import { buildOverviewSnapshot } from "./rpc-overview.js";
import { type ChatListing, type ChatListingResult, groupByListing, startChatListing, unionOfListings, withoutArchived } from "./rpc-overview-views.js";
import { canonicalJson, withDeadline } from "./rpc-support.js";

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
/** Longest a rebuild waits for a viewer's chat list; past it that viewer is served when the list arrives. */
export const OVERVIEW_LISTING_DEADLINE_MS = 2_000;
/** A chat list still unanswered after this long is given up and asked for again. */
export const OVERVIEW_LISTING_ABANDON_MS = 30_000;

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
  /** The chat list being read with this viewer's `paseo`, until a rebuild uses it. */
  listing: ChatListing | null;
  /** The last list missed the deadline, so rebuilds no longer wait for this viewer's. */
  slow: boolean;
  /** A rebuild left without `listing`, and its arrival will start another. */
  waiting: boolean;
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
  /** A late chat list arrived, or a hung one is due to be asked again. */
  let arrived = false;
  let listingRetryTimer: ReturnType<typeof setTimeout> | undefined;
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

  const isLive = (sub: OverviewSubscriber): boolean => !sub.closed && !sub.signal.aborted;

  const hasPendingInitial = (): boolean => {
    for (const sub of subscribers) {
      if (isLive(sub) && sub.needsInitial && !sub.waiting) return true;
    }
    return false;
  };

  const clearListingRetryTimer = (): void => {
    if (listingRetryTimer !== undefined) {
      clearTimeout(listingRetryTimer);
      listingRetryTimer = undefined;
    }
  };

  /**
   * Reads each viewer's chats with its own handle: `context.paseo` carries that caller's rights, so no viewer may be
   * served from another's list. Waits a bounded time, and not at all for one that was too slow before.
   */
  const listForViewers = async (viewers: readonly OverviewSubscriber[], everyone: boolean): Promise<void> => {
    // Paseo before 0.23.0 gives every call the same handle: one list serves those.
    const started = new Map<PaseoApi, ChatListing>();
    for (const sub of viewers) {
      const hung = sub.listing !== null && sub.listing.result === null && now() - sub.listing.startedAt >= OVERVIEW_LISTING_ABANDON_MS;
      // A late list arriving is no reason to ask other slow viewers again: they would keep waking each other.
      if (!hung && (sub.listing !== null || (sub.slow && !everyone))) continue;
      let listing = started.get(sub.paseo);
      if (!listing) {
        listing = startChatListing(ctx, sub.paseo);
        started.set(sub.paseo, listing);
      }
      sub.listing = listing;
      sub.waiting = false;
    }
    const awaited = viewers.flatMap((sub) => (sub.listing && !sub.slow ? [sub.listing.done] : []));
    if (awaited.length > 0) {
      await withDeadline(Promise.all(awaited).then(() => true), OVERVIEW_LISTING_DEADLINE_MS);
    }
  };

  const awaitLateListing = (sub: OverviewSubscriber, listing: ChatListing): void => {
    sub.slow = true;
    if (listingRetryTimer === undefined) {
      listingRetryTimer = setTimeout(() => {
        listingRetryTimer = undefined;
        arrived = true;
        scheduleBuild();
      }, OVERVIEW_LISTING_ABANDON_MS);
      listingRetryTimer.unref?.();
    }
    if (sub.waiting) return;
    sub.waiting = true;
    void listing.done.then(() => {
      if (sub.closed || sub.listing !== listing) return;
      sub.waiting = false;
      arrived = true;
      scheduleBuild();
    });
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

  /** Takes every viewer's list that is in; the rest are served when theirs arrives. */
  const takeListings = (viewers: readonly OverviewSubscriber[]) => {
    const listed: Array<{ viewer: OverviewSubscriber; result: ChatListingResult }> = [];
    for (const sub of viewers) {
      const listing = sub.listing;
      if (!listing) continue;
      if (!listing.result) {
        awaitLateListing(sub, listing);
        continue;
      }
      sub.listing = null;
      sub.waiting = false;
      sub.slow = listing.tookMs > OVERVIEW_LISTING_DEADLINE_MS;
      if (listing.superseded) dirty = true;
      listed.push({ viewer: sub, result: withoutArchived(ctx, listing.result, listing.archiveSeq) });
    }
    return listed;
  };

  /**
   * One snapshot per set of viewers that list the same chats. With more than one set, the server-wide state (unseen
   * dots, notifications, chat maps) is first updated from all their chats together, in a build nobody receives.
   */
  const buildAndPush = async (viewers: readonly OverviewSubscriber[]): Promise<boolean> => {
    const listed = takeListings(viewers);
    if (listed.length === 0) return false;
    const results = listed.map((entry) => entry.result);
    const partial = listed.length < viewers.length
      || (results.some((result) => result.status === "rejected") && results.some((result) => result.status === "fulfilled"));
    const archiveSeq = ctx.archiveSeq();
    const groups = groupByListing(listed);
    const build = (paseo: PaseoApi, mayReload: boolean, result: ChatListingResult, observe: boolean) =>
      buildOverviewSnapshot(ctx, {
        paseo,
        mayReload,
        noAutoStart: false,
        renewPollLease: false,
        listing: { result, archiveSeq },
        observe,
        partial,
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
    if (groups.length > 1) {
      await build(listed[0]!.viewer.paseo, false, unionOfListings(results), true);
    }
    for (const group of groups) {
      if (isStopped()) break;
      // Only chats a viewer who may reload them listed itself are reconnected.
      const reloader = group.viewers.find((sub) => isLive(sub) && sub.mayReload);
      const snapshot = await build((reloader ?? group.viewers[0]!).paseo, reloader !== undefined, group.result, groups.length === 1);
      if (isStopped()) break;
      const key = canonicalOverviewKey(snapshot);
      const at = now();
      for (const sub of group.viewers) {
        if (!isLive(sub)) continue;
        if (sub.needsInitial || sub.lastPushedKey !== key) {
          sub.needsInitial = false;
          sub.lastPushedKey = key;
          sub.lastPushAt = at;
          enqueuePush(sub, snapshot);
        }
      }
    }
    return true;
  };

  const flushBuild = (): void => {
    if (isStopped() || subscribers.size === 0 || inFlight) return;
    if (!dirty && !arrived && !hasPendingInitial()) return;
    const viewers = [...subscribers].filter(isLive);
    if (viewers.length === 0) return;
    const everyone = dirty || viewers.some((sub) => sub.needsInitial && !sub.listing);

    dirty = false;
    arrived = false;
    clearCoalesceTimer();
    clearBuildRetryTimer();

    let buildFailed = false;
    let buildError: unknown = null;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        await listForViewers(viewers, everyone);
        if (isStopped() || subscribers.size === 0) return;
        // A viewer that left while its list was read is dropped along with that list.
        const built = await buildAndPush(viewers.filter(isLive));
        if (built) consecutiveBuildFailures = 0;
        lastBuildAt = now();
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
            if (dirty || arrived || hasPendingInitial()) {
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
    if (!dirty && !arrived) return;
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
    // A list read that started before this change may not show it.
    for (const sub of subscribers) {
      if (sub.listing) sub.listing.superseded = true;
    }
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
    clearListingRetryTimer();
    dirty = false;
    arrived = false;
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
      sub.listing = null;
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
      listing: null,
      slow: false,
      waiting: false,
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
