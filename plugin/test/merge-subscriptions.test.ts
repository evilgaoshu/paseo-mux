import { describe, expect, it } from "vitest";
import { mergeSubscriptions } from "../server/backend/observer.js";
import type { BackendSubscription, SubscriptionEventEnvelope } from "../server/backend/types.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const settle = async (ticks = 10) => { for (let i = 0; i < ticks; i++) await tick(); };

/** An endless source that answers every `next()` on the next macrotask; counts pulls, closes and returns. */
function firehose(name: string) {
  const stats = { pulls: 0, closes: 0, returns: 0 };
  let stopped = false;
  const subscription: BackendSubscription = {
    [Symbol.asyncIterator]: () => ({
      async next() {
        await tick();
        if (stopped) return { value: undefined, done: true };
        return { value: { event: "pane.updated", data: { src: name, n: stats.pulls++ } }, done: false };
      },
      async return() {
        stats.returns++;
        stopped = true;
        return { value: undefined, done: true };
      },
    }),
    close() { stats.closes++; stopped = true; },
  };
  return { subscription, stats };
}

/** A source the test drives: `push` answers the pending `next()` (or queues), `end` / `fail` finish it. */
function controlled() {
  const stats = { pulls: 0, closes: 0, returns: 0 };
  const queued: Array<IteratorResult<SubscriptionEventEnvelope> | Error> = [];
  let waiter: { resolve: (r: IteratorResult<SubscriptionEventEnvelope>) => void; reject: (e: Error) => void } | null = null;
  const settleWith = (item: IteratorResult<SubscriptionEventEnvelope> | Error) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      if (item instanceof Error) w.reject(item);
      else w.resolve(item);
    } else {
      queued.push(item);
    }
  };
  const subscription: BackendSubscription = {
    [Symbol.asyncIterator]: () => ({
      next() {
        stats.pulls++;
        const item = queued.shift();
        if (item instanceof Error) return Promise.reject(item);
        if (item) return Promise.resolve(item);
        return new Promise((resolve, reject) => { waiter = { resolve, reject }; });
      },
      return() {
        stats.returns++;
        settleWith({ value: undefined, done: true });
        return Promise.resolve({ value: undefined, done: true });
      },
    }),
    close() {
      stats.closes++;
      settleWith({ value: undefined, done: true });
    },
  };
  return {
    subscription,
    stats,
    push: (event: string, data?: unknown) => settleWith({ value: { event, data }, done: false }),
    end: () => settleWith({ value: undefined, done: true }),
    fail: (message: string) => settleWith(new Error(message)),
    get pending() { return waiter !== null; },
  };
}

describe("mergeSubscriptions backpressure", () => {
  it("does not pull from sources faster than a stalled consumer takes events", async () => {
    const sources = [firehose("a"), firehose("b"), firehose("c")];
    const merged = mergeSubscriptions(sources.map((s) => s.subscription));
    const iter = merged[Symbol.asyncIterator]();
    const pulls = () => sources.reduce((sum, s) => sum + s.stats.pulls, 0);

    // Stalled consumer: at most one event per source may be produced before anyone asks.
    await settle(20);
    expect(pulls()).toBeLessThanOrEqual(sources.length);

    await iter.next();
    await settle(20);
    expect(pulls()).toBeLessThanOrEqual(1 + sources.length);

    for (let i = 0; i < 50; i++) await iter.next();
    await settle(20);
    expect(pulls()).toBeLessThanOrEqual(51 + sources.length);
    // Every source keeps getting a turn.
    for (const s of sources) expect(s.stats.pulls).toBeGreaterThan(5);

    merged.close();
  });

  it("holds a source's event until it is taken and only then pulls that source again", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();
    expect(a.stats.pulls).toBe(1);

    a.push("pane.updated", 1);
    await settle();
    // Nobody is reading: `a` is not asked for more.
    expect(a.stats.pulls).toBe(1);
    expect(a.pending).toBe(false);

    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "pane.updated", data: 1 } });
    await settle();
    expect(a.stats.pulls).toBe(2);
    expect(b.stats.pulls).toBe(1);
    merged.close();
  });

  it("delivers every event exactly once, in per-source order, to a slow consumer", async () => {
    const scripted = (name: string, count: number): BackendSubscription => {
      const iterator = (async function* () {
        for (let n = 0; n < count; n++) {
          await tick();
          yield { event: "pane.updated", data: { src: name, n } };
        }
      })();
      return { [Symbol.asyncIterator]: () => iterator, close: () => { void iterator.return(undefined); } };
    };
    const merged = mergeSubscriptions([scripted("a", 30), scripted("b", 20), scripted("c", 10)]);
    const seen: Array<{ src: string; n: number }> = [];
    for await (const event of merged) {
      seen.push(event.data as { src: string; n: number });
      if (seen.length % 3 === 0) await settle(2);
    }
    expect(seen).toHaveLength(60);
    for (const [src, count] of [["a", 30], ["b", 20], ["c", 10]] as const) {
      expect(seen.filter((e) => e.src === src).map((e) => e.n)).toEqual(Array.from({ length: count }, (_, i) => i));
    }
  });

  it("keeps synthesizing connectivity correctly while a source is paused", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    a.push("observer.connected");
    b.push("observer.connected");
    a.push("pane.updated", "a1");
    await settle();
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });
    // `b`'s redundant connect is swallowed; `a` was paused behind its connect and resumes with its pane event.
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "pane.updated", data: "a1" } });

    // Only the second disconnect makes every backend unavailable.
    a.push("observer.disconnected", { reason: "a down" });
    await settle();
    b.push("observer.disconnected", { reason: "b down" });
    await expect(iter.next()).resolves.toEqual({
      done: false,
      value: { event: "observer.disconnected", data: { reason: "b down" } },
    });
    merged.close();
  });
});

describe("mergeSubscriptions connectivity when a source ends", () => {
  const disconnected = (data?: unknown) => ({ done: false, value: { event: "observer.disconnected", data } });

  it("a connected source that ends while the others are disconnected reports the disconnect", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    a.push("observer.connected");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });
    b.push("observer.disconnected", { reason: "b down" });
    await settle();

    a.end();
    await expect(iter.next()).resolves.toEqual(disconnected({ reason: "b down" }));
    expect(a.stats.closes).toBe(1);

    // `b` keeps flowing, and its reconnect is reported again.
    b.push("observer.connected");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });
    b.push("pane.updated", "b1");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "pane.updated", data: "b1" } });
    merged.close();
  });

  it("a connected source that ends no longer masks a later disconnect of the others", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    a.push("observer.connected");
    b.push("observer.connected");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });

    // `b` is still connected: `a` ending is not a disconnect.
    a.end();
    await settle();
    b.push("observer.disconnected", { reason: "b down" });
    await expect(iter.next()).resolves.toEqual(disconnected({ reason: "b down" }));
    merged.close();
  });

  it("the last source ending while connected reports the disconnect before the stream ends", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    a.end();
    b.push("observer.connected");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });

    // Nobody is reading when `b` ends: the disconnect is held and drains before the end.
    b.end();
    await settle();
    expect(b.stats.closes).toBe(1);
    await expect(iter.next()).resolves.toEqual(disconnected());
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("the last source ending while connected wakes a waiting consumer with the disconnect", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    a.push("observer.connected");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });
    b.end();
    await settle();

    const waiting = iter.next();
    a.end();
    await expect(waiting).resolves.toEqual(disconnected());
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("an ending source that was never connected reports nothing", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    a.end();
    b.end();
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it("an explicit close does not synthesize a disconnect", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    a.push("observer.connected");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });
    merged.close();
    await settle();
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
  });
});

describe("mergeSubscriptions cleanup", () => {
  it("abort closes every source once, returns its iterator and ends a waiting consumer", async () => {
    const a = controlled();
    const b = controlled();
    const controller = new AbortController();
    const merged = mergeSubscriptions([a.subscription, b.subscription], controller.signal);
    const iter = merged[Symbol.asyncIterator]();
    const waiting = iter.next();
    controller.abort();
    await expect(waiting).resolves.toEqual({ done: true, value: undefined });
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
    for (const s of [a, b]) {
      expect(s.stats.closes).toBe(1);
      expect(s.stats.returns).toBe(1);
    }
    merged.close();
    for (const s of [a, b]) expect(s.stats.closes).toBe(1);
  });

  it("an already-aborted signal closes every source without pulling", async () => {
    const a = controlled();
    const b = controlled();
    const controller = new AbortController();
    controller.abort();
    const merged = mergeSubscriptions([a.subscription, b.subscription], controller.signal);
    await expect(merged[Symbol.asyncIterator]().next()).resolves.toEqual({ done: true, value: undefined });
    for (const s of [a, b]) {
      expect(s.stats.closes).toBe(1);
      expect(s.stats.pulls).toBe(0);
    }
  });

  it("consumer return() closes every source and drops held events", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();
    a.push("pane.updated", "held");
    await settle();
    await iter.return!();
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
    for (const s of [a, b]) {
      expect(s.stats.closes).toBe(1);
      expect(s.stats.returns).toBe(1);
    }
  });

  it("returns a source generator suspended on a held event so its finally runs", async () => {
    let cleaned = false;
    const gen = (async function* () {
      try {
        yield { event: "pane.updated", data: 1 };
        yield { event: "pane.updated", data: 2 };
      } finally {
        cleaned = true;
      }
    })();
    const other = controlled();
    const merged = mergeSubscriptions([{ [Symbol.asyncIterator]: () => gen, close: () => {} }, other.subscription]);
    await settle();
    merged.close();
    await settle();
    expect(cleaned).toBe(true);
  });

  it("a source that ends is closed at once; the merged stream drains and ends with the last source", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();
    a.end();
    await settle();
    expect(a.stats.closes).toBe(1);
    expect(a.stats.returns).toBe(0);
    expect(b.stats.closes).toBe(0);

    b.push("pane.updated", "last");
    await settle();
    b.end();
    await settle();
    // `b` is paused behind its held event; it ends only after the consumer takes it.
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "pane.updated", data: "last" } });
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
    expect(b.stats.closes).toBe(1);
    expect(a.stats.closes).toBe(1);
  });

  it("a source that throws is closed and reported; the others keep flowing until close", async () => {
    const a = controlled();
    const b = controlled();
    const merged = mergeSubscriptions([a.subscription, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();
    a.push("observer.connected");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });

    a.fail("socket reset");
    await expect(iter.next()).resolves.toEqual({
      done: false,
      value: { event: "observer.disconnected", data: { reason: "socket reset" } },
    });
    expect(a.stats.closes).toBe(1);
    expect(a.stats.returns).toBe(0);

    b.push("pane.updated", "still here");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "pane.updated", data: "still here" } });
    merged.close();
    expect(a.stats.closes).toBe(1);
    expect(b.stats.closes).toBe(1);
    expect(b.stats.returns).toBe(1);
  });

  it("a source whose iterator throws synchronously is treated as failed", async () => {
    const b = controlled();
    let closes = 0;
    const broken: BackendSubscription = {
      [Symbol.asyncIterator]: () => { throw new Error("boom"); },
      close: () => { closes++; },
    };
    const merged = mergeSubscriptions([broken, b.subscription]);
    const iter = merged[Symbol.asyncIterator]();
    expect(closes).toBe(1);
    b.push("pane.updated", "ok");
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "pane.updated", data: "ok" } });
    b.end();
    await expect(iter.next()).resolves.toEqual({ done: true, value: undefined });
  });
});
