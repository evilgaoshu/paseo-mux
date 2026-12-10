import type { BackendSubscription, SubscriptionEventEnvelope } from "./types.js";

/**
 * Multiplex several `BackendSubscription` event streams (e.g. The backend + tmux) into one unified stream.
 * - Emits `observer.connected` when connectivity transitions from disconnected to connected on at least one backend.
 * - Emits `observer.disconnected` only when every active backend is disconnected (partial availability stays connected).
 * - Forwards all non-synthetic pane/lifecycle events directly without dropping, in per-source order.
 * - Pull-based: each source has at most one `next()` in flight and is not pulled again until the consumer has taken the
 *   event it produced, so the merged stream holds at most one event per source. A slow consumer leaves the backlog in
 *   the sources, whose `SharedObserverHub` subscriber queues are bounded and collapse overflow into `observer.resync`.
 * - Closing the merged subscription (or aborting `signal`) closes every underlying source and returns its iterator; a
 *   source that ends or throws is closed at once while the others keep flowing, and no longer counts as connected.
 */
export function mergeSubscriptions(
  sources: readonly BackendSubscription[],
  signal?: AbortSignal,
): BackendSubscription {
  // A lone source is returned as is, so callers must bind `signal` to each source themselves (they all do).
  if (sources.length === 1) return sources[0]!;

  interface Slot {
    source: BackendSubscription;
    iterator: AsyncIterator<SubscriptionEventEnvelope> | null;
    ended: boolean;
    released: boolean;
  }

  let closed = false;
  // Events waiting for the consumer; `from` is the source to pull again once it is taken (-1: none, it has ended).
  const ready: Array<{ envelope: SubscriptionEventEnvelope; from: number }> = [];
  const waiters: Array<(item: IteratorResult<SubscriptionEventEnvelope>) => void> = [];
  const slots: Slot[] = sources.map((source) => ({ source, iterator: null, ended: false, released: false }));
  const connected = new Array<boolean>(sources.length).fill(false);
  let wasAnyConnected = false;
  let lastDisconnectData: unknown = undefined;
  let remaining = sources.length;

  const release = (slot: Slot, returnIterator: boolean) => {
    if (slot.released) return;
    slot.released = true;
    try { slot.source.close(); } catch { /* ignore */ }
    if (returnIterator && slot.iterator?.return) {
      try {
        void Promise.resolve(slot.iterator.return()).catch(() => { /* ignore */ });
      } catch { /* ignore */ }
    }
  };

  /** Stop pulling. `drop` (explicit close / abort) discards undelivered events; natural end lets them drain. */
  const shutdown = (drop: boolean) => {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    if (drop) ready.length = 0;
    for (const slot of slots) release(slot, !slot.ended);
    while (waiters.length) {
      waiters.shift()!({ value: undefined, done: true });
    }
  };

  function close() {
    shutdown(true);
  }

  const deliver = (envelope: SubscriptionEventEnvelope, from: number) => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter({ value: envelope, done: false });
      if (from >= 0) pull(from);
    } else {
      ready.push({ envelope, from });
    }
  };

  const noteState = (index: number, isConnected: boolean, data?: unknown): SubscriptionEventEnvelope | null => {
    connected[index] = isConnected;
    if (!isConnected && data !== undefined) lastDisconnectData = data;
    const anyConnected = connected.some(Boolean);
    if (anyConnected && !wasAnyConnected) {
      wasAnyConnected = true;
      lastDisconnectData = undefined;
      return { event: "observer.connected", data: undefined };
    }
    if (!anyConnected && wasAnyConnected) {
      wasAnyConnected = false;
      return { event: "observer.disconnected", data: lastDisconnectData };
    }
    return null;
  };

  const finish = (index: number) => {
    const slot = slots[index]!;
    if (slot.ended) return;
    slot.ended = true;
    release(slot, false);
    remaining--;
    if (remaining === 0) shutdown(false);
  };

  const onError = (index: number, error: unknown) => {
    if (closed || slots[index]!.ended) return;
    const reason = error instanceof Error ? error.message : String(error);
    const synthetic = noteState(index, false, reason ? { reason } : undefined);
    if (synthetic) deliver(synthetic, -1);
    finish(index);
  };

  const onResult = (index: number, result: IteratorResult<SubscriptionEventEnvelope>) => {
    if (closed) return;
    if (result.done) {
      // An ended source no longer counts as connected: if it was the last connected one, report the disconnect
      // (queued ahead of the end, so it still drains when this was the last source).
      const synthetic = noteState(index, false);
      if (synthetic) deliver(synthetic, -1);
      finish(index);
      return;
    }
    const event = result.value;
    if (event.event === "observer.connected" || event.event === "observer.disconnected") {
      const synthetic = noteState(index, event.event === "observer.connected", event.data);
      if (synthetic) deliver(synthetic, index);
      else pull(index);
      return;
    }
    deliver(event, index);
  };

  function pull(index: number) {
    const slot = slots[index]!;
    if (closed || slot.ended || !slot.iterator) return;
    let pending: Promise<IteratorResult<SubscriptionEventEnvelope>>;
    try {
      pending = slot.iterator.next();
    } catch (error) {
      onError(index, error);
      return;
    }
    Promise.resolve(pending).then(
      (result) => onResult(index, result),
      (error: unknown) => onError(index, error),
    );
  }

  if (signal) {
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
  }

  if (sources.length === 0) {
    closed = true;
  } else if (!closed) {
    slots.forEach((slot, index) => {
      try {
        slot.iterator = slot.source[Symbol.asyncIterator]();
      } catch (error) {
        onError(index, error);
      }
    });
    for (let index = 0; index < slots.length; index++) pull(index);
  }

  const iterator: AsyncIterator<SubscriptionEventEnvelope> = {
    next() {
      const item = ready.shift();
      if (item) {
        if (item.from >= 0) pull(item.from);
        return Promise.resolve({ value: item.envelope, done: false });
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
