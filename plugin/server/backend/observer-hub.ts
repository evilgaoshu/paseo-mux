import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "./types.js";

/** Default per-subscriber bounded queue depth before dropping oldest events and emitting `observer.resync`. */
export const DEFAULT_SUBSCRIBER_MAX_QUEUE_SIZE = 1024;

export interface SharedObserverHubOptions {
  /** Maximum queued envelopes per subscriber before evicting oldest and signaling `observer.resync`. */
  maxQueueSize?: number;
}

export interface SharedSubscribeOptions {
  signal?: AbortSignal;
}

export type UpstreamObserverFactory = (signal: AbortSignal) => BackendSubscription;

/**
 * Unified subscription filter shared across backends and `SharedObserverHub`.
 * - Empty or omitted `subscriptions` matches all events.
 * - Control/lifecycle events (`observer.*`, `events_lost`, `eventsLost: true`) always pass through.
 * - Matches `sub.type === event.event` and any specified `pane_id`, `workspace_id`, or `agent_status`.
 */
export function matchesSubscription(
  event: SubscriptionEventEnvelope,
  subscriptions: readonly SubscriptionDescriptor[] | undefined,
): boolean {
  if (!subscriptions || subscriptions.length === 0) return true;
  if (event.event.startsWith("observer.") || event.event === "events_lost" || event.eventsLost) return true;

  const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<string, unknown>;
  const paneObj = (data.pane && typeof data.pane === "object" ? data.pane : undefined) as
    | Record<string, unknown>
    | undefined;
  const eventPaneId =
    typeof data.pane_id === "string"
      ? data.pane_id
      : typeof paneObj?.pane_id === "string"
        ? paneObj.pane_id
        : undefined;
  const eventWorkspaceId =
    typeof data.workspace_id === "string"
      ? data.workspace_id
      : typeof paneObj?.workspace_id === "string"
        ? paneObj.workspace_id
        : undefined;
  const eventStatus =
    typeof data.agent_status === "string"
      ? data.agent_status
      : typeof paneObj?.agent_status === "string"
        ? paneObj.agent_status
        : undefined;

  for (const sub of subscriptions) {
    if (sub.type !== event.event) continue;
    if (typeof sub.pane_id === "string" && sub.pane_id.length > 0 && eventPaneId !== sub.pane_id) continue;
    if (typeof sub.workspace_id === "string" && sub.workspace_id.length > 0 && eventWorkspaceId !== sub.workspace_id) {
      continue;
    }
    if (typeof sub.agent_status === "string" && sub.agent_status.length > 0 && eventStatus !== sub.agent_status) {
      continue;
    }
    return true;
  }
  return false;
}

type ConnectionState = "connecting" | "connected" | "disconnected";

interface SubscriberHandle {
  readonly push: (event: SubscriptionEventEnvelope) => void;
  readonly finishUpstream: () => void;
  readonly close: () => void;
}

interface HubEntry {
  readonly key: string;
  readonly controller: AbortController;
  readonly upstream: BackendSubscription;
  readonly subscribers: Set<SubscriberHandle>;
  connectionState: ConnectionState;
  lastDisconnectData: unknown;
  closed: boolean;
}

function emptySubscription(): BackendSubscription {
  const empty: AsyncIterator<SubscriptionEventEnvelope> = {
    next: () => Promise.resolve({ value: undefined, done: true }),
    return: () => Promise.resolve({ value: undefined, done: true }),
  };
  return { [Symbol.asyncIterator]: () => empty, close: () => {} };
}

/**
 * Ref-counted observer multiplexer keyed by backend/host (e.g. `"local"` or `"host:<name>"`).
 * - Refcount 0 -> 1 starts ONE shared unfiltered upstream `BackendSubscription`.
 * - Refcount N > 1 reuses the same upstream observer and fans out filtered events per subscriber.
 * - Late-joining subscribers immediately receive current connection state (`observer.connected` / `observer.disconnected`).
 * - Each subscriber has an isolated bounded queue: overflow emits `observer.resync` for that subscriber only.
 * - Refcount 1 -> 0 (or `dispose()`) immediately tears down the upstream observer.
 */
export class SharedObserverHub {
  private readonly maxQueueSize: number;
  private readonly entries = new Map<string, HubEntry>();
  private disposed = false;

  constructor(options: SharedObserverHubOptions = {}) {
    this.maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize ?? DEFAULT_SUBSCRIBER_MAX_QUEUE_SIZE));
  }

  /** Number of currently active upstream observers across all keys. */
  get activeObserverCount(): number {
    return this.entries.size;
  }

  /** Number of active subscribers for `key`, or across all keys if omitted. */
  subscriberCount(key?: string): number {
    if (key !== undefined) return this.entries.get(key)?.subscribers.size ?? 0;
    let total = 0;
    for (const entry of this.entries.values()) total += entry.subscribers.size;
    return total;
  }

  subscribe(
    key: string,
    subscriptions: readonly SubscriptionDescriptor[],
    createUpstream: UpstreamObserverFactory,
    options: SharedSubscribeOptions = {},
  ): BackendSubscription {
    if (this.disposed || options.signal?.aborted) {
      return emptySubscription();
    }

    const filter = [...subscriptions];
    const signal = options.signal;

    let entry = this.entries.get(key);
    const isNewEntry = !entry || entry.closed;
    if (isNewEntry) {
      const controller = new AbortController();
      const upstream = createUpstream(controller.signal);
      entry = {
        key,
        controller,
        upstream,
        subscribers: new Set(),
        connectionState: "connecting",
        lastDisconnectData: undefined,
        closed: false,
      };
      this.entries.set(key, entry);
    }

    const activeEntry = entry!;
    let subClosed = false;
    let upstreamDone = false;
    let needsResync = false;
    const queue: SubscriptionEventEnvelope[] = [];
    const waiters: Array<(result: IteratorResult<SubscriptionEventEnvelope>) => void> = [];

    const flushWaiters = () => {
      while (waiters.length > 0) {
        if (needsResync) {
          needsResync = false;
          if (queue[0]?.event === "observer.resync") queue.shift();
          waiters.shift()!({ value: { event: "observer.resync", data: undefined }, done: false });
          continue;
        }
        if (queue.length > 0) {
          waiters.shift()!({ value: queue.shift()!, done: false });
          continue;
        }
        if (subClosed || upstreamDone) {
          waiters.shift()!({ value: undefined, done: true });
          continue;
        }
        break;
      }
    };

    const push = (event: SubscriptionEventEnvelope) => {
      if (subClosed || upstreamDone) return;
      if (!matchesSubscription(event, filter)) return;
      if (waiters.length > 0 && !needsResync && queue.length === 0) {
        waiters.shift()!({ value: event, done: false });
        return;
      }
      if (event.event === "observer.resync") {
        if (needsResync || queue[queue.length - 1]?.event === "observer.resync") return;
      }
      if (queue.length >= this.maxQueueSize) {
        queue.shift();
        needsResync = true;
      }
      queue.push(event);
      flushWaiters();
    };

    const finishUpstream = () => {
      if (subClosed || upstreamDone) return;
      upstreamDone = true;
      signal?.removeEventListener("abort", close);
      flushWaiters();
    };

    const close = () => {
      if (subClosed) return;
      subClosed = true;
      queue.length = 0;
      needsResync = false;
      signal?.removeEventListener("abort", close);
      activeEntry.subscribers.delete(handle);
      flushWaiters();
      if (activeEntry.subscribers.size === 0) {
        this.teardownEntry(activeEntry);
      }
    };

    const handle: SubscriberHandle = { push, finishUpstream, close };
    activeEntry.subscribers.add(handle);
    signal?.addEventListener("abort", close, { once: true });

    if (!isNewEntry) {
      if (activeEntry.connectionState === "connected") {
        push({ event: "observer.connected", data: undefined });
      } else if (activeEntry.connectionState === "disconnected") {
        push({ event: "observer.disconnected", data: activeEntry.lastDisconnectData });
      }
    } else {
      void this.pumpEntry(activeEntry);
    }

    const iterator: AsyncIterator<SubscriptionEventEnvelope> = {
      next() {
        if (needsResync) {
          needsResync = false;
          if (queue[0]?.event === "observer.resync") queue.shift();
          return Promise.resolve({ value: { event: "observer.resync", data: undefined }, done: false });
        }
        if (queue.length > 0) {
          return Promise.resolve({ value: queue.shift()!, done: false });
        }
        if (subClosed || upstreamDone) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<SubscriptionEventEnvelope>>((resolve) => {
          waiters.push(resolve);
        });
      },
      return() {
        close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };

    return {
      [Symbol.asyncIterator]: () => iterator,
      close,
    };
  }

  /** Tear down all active shared observers and close every subscriber cleanly. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of [...this.entries.values()]) {
      const subs = [...entry.subscribers];
      entry.subscribers.clear();
      this.teardownEntry(entry);
      for (const sub of subs) {
        sub.close();
      }
    }
    this.entries.clear();
  }

  private teardownEntry(entry: HubEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    entry.controller.abort();
    try {
      entry.upstream.close();
    } catch {
      // Ignore upstream close errors during teardown.
    }
  }

  private async pumpEntry(entry: HubEntry): Promise<void> {
    try {
      for await (const event of entry.upstream) {
        if (entry.closed) break;
        if (event.event === "observer.connected") {
          entry.connectionState = "connected";
          entry.lastDisconnectData = undefined;
        } else if (event.event === "observer.disconnected") {
          entry.connectionState = "disconnected";
          entry.lastDisconnectData = event.data;
        }
        for (const sub of [...entry.subscribers]) {
          sub.push(event);
        }
      }
    } catch (error) {
      if (!entry.closed) {
        const reason = error instanceof Error ? error.message : String(error);
        const data = reason ? { reason } : undefined;
        entry.connectionState = "disconnected";
        entry.lastDisconnectData = data;
        for (const sub of [...entry.subscribers]) {
          sub.push({ event: "observer.disconnected", data });
        }
      }
    } finally {
      this.teardownEntry(entry);
      for (const sub of [...entry.subscribers]) {
        sub.finishUpstream();
      }
      entry.subscribers.clear();
    }
  }
}
