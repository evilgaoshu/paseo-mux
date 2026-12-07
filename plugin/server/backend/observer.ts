import type { BackendSubscription, SubscriptionEventEnvelope } from "./types.js";

/**
 * Multiplex several `BackendSubscription` event streams (e.g. The backend + tmux) into one unified stream.
 * - Emits `observer.connected` when connectivity transitions from disconnected to connected on at least one backend.
 * - Emits `observer.disconnected` only when every active backend is disconnected (partial availability stays connected).
 * - Forwards all non-synthetic pane/lifecycle events directly without dropping.
 * - Closing the merged subscription (or aborting `signal`) closes every underlying source cleanly.
 */
export function mergeSubscriptions(
  sources: readonly BackendSubscription[],
  signal?: AbortSignal,
): BackendSubscription {
  if (sources.length === 1) return sources[0]!;

  let closed = false;
  const queue: SubscriptionEventEnvelope[] = [];
  const waiters: Array<(item: IteratorResult<SubscriptionEventEnvelope>) => void> = [];
  const connected = new Array<boolean>(sources.length).fill(false);
  let wasAnyConnected = false;
  let lastDisconnectData: unknown = undefined;
  let remaining = sources.length;

  const push = (envelope: SubscriptionEventEnvelope) => {
    if (closed) return;
    const waiter = waiters.shift();
    if (waiter) waiter({ value: envelope, done: false });
    else queue.push(envelope);
  };

  const finishAll = () => {
    while (waiters.length) {
      waiters.shift()!({ value: undefined, done: true });
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    for (const source of sources) {
      try { source.close(); } catch { /* ignore */ }
    }
    finishAll();
  };

  if (signal) {
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
  }

  const noteState = (index: number, isConnected: boolean, data?: unknown) => {
    connected[index] = isConnected;
    if (!isConnected && data !== undefined) lastDisconnectData = data;
    const anyConnected = connected.some(Boolean);
    if (anyConnected && !wasAnyConnected) {
      wasAnyConnected = true;
      lastDisconnectData = undefined;
      push({ event: "observer.connected", data: undefined });
    } else if (!anyConnected && wasAnyConnected) {
      wasAnyConnected = false;
      push({ event: "observer.disconnected", data: lastDisconnectData });
    }
  };

  if (sources.length === 0) {
    closed = true;
  } else {
    sources.forEach((source, index) => {
      void (async () => {
        try {
          for await (const event of source) {
            if (closed) break;
            if (event.event === "observer.connected") {
              noteState(index, true);
              continue;
            }
            if (event.event === "observer.disconnected") {
              noteState(index, false, event.data);
              continue;
            }
            push(event);
          }
        } catch (error) {
          if (!closed) {
            const reason = error instanceof Error ? error.message : String(error);
            noteState(index, false, reason ? { reason } : undefined);
          }
        } finally {
          remaining--;
          if (!closed && remaining === 0) {
            close();
          }
        }
      })();
    });
  }

  const iterator: AsyncIterator<SubscriptionEventEnvelope> = {
    next() {
      if (queue.length > 0) {
        return Promise.resolve({ value: queue.shift()!, done: false });
      }
      if (closed) {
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
