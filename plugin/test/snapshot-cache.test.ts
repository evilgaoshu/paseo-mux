import { describe, expect, it, vi } from "vitest";
import { SnapshotCache, type SnapshotCacheOptions } from "../server/backend/snapshot-cache.js";

interface Snap {
  id: string;
  fetchedAt: number;
}

class AbortedError extends Error {}

function raceAbort<V>(promise: Promise<V>, signal: AbortSignal | undefined): Promise<V> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new AbortedError("aborted"));
  return new Promise<V>((resolve, reject) => {
    const onAbort = () => reject(new AbortedError("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(overrides: Partial<SnapshotCacheOptions> = {}) {
  let clock = 1_000;
  const cache = new SnapshotCache<Snap>({ ttlMs: 100, now: () => clock, raceAbort, ...overrides });
  const pending: Array<ReturnType<typeof deferred<Snap>>> = [];
  const fetch = vi.fn((..._args: unknown[]) => {
    const d = deferred<Snap>();
    pending.push(d);
    return d.promise;
  });
  const snap = (id: string): Snap => ({ id, fetchedAt: clock });
  return {
    cache,
    fetch,
    pending,
    snap,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

describe("SnapshotCache", () => {
  it("coalesces concurrent callers onto one shared fetch", async () => {
    const { cache, fetch, pending, snap } = setup();
    const a = cache.get(fetch, undefined);
    const b = cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cache.hasInFlight()).toBe(true);
    pending[0]!.resolve(snap("one"));
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe(rb);
    expect(ra.id).toBe("one");
    expect(cache.hasInFlight()).toBe(false);
  });

  it("serves the stored snapshot within the TTL and refetches once it expires", async () => {
    const { cache, fetch, pending, snap, advance } = setup();
    const first = cache.get(fetch, undefined);
    pending[0]!.resolve(snap("one"));
    await first;
    advance(99);
    expect(cache.fresh()?.id).toBe("one");
    expect((await cache.get(fetch, undefined)).id).toBe("one");
    expect(fetch).toHaveBeenCalledTimes(1);

    advance(1);
    expect(cache.fresh()).toBeNull();
    expect(cache.peek()?.id).toBe("one");
    const second = cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(snap("two"));
    expect((await second).id).toBe("two");
  });

  it("stores nothing with a non-positive TTL but still coalesces", async () => {
    const { cache, fetch, pending, snap } = setup({ ttlMs: 0 });
    const a = cache.get(fetch, undefined);
    const b = cache.get(fetch, undefined);
    pending[0]!.resolve(snap("one"));
    await Promise.all([a, b]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cache.peek()).toBeNull();
    void cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("treats a negative age as stale", async () => {
    const { cache, fetch, pending } = setup();
    const p = cache.get(fetch, undefined);
    pending[0]!.resolve({ id: "future", fetchedAt: 2_000 }); // the clock reads 1_000
    await p;
    expect(cache.peek()?.id).toBe("future");
    expect(cache.fresh()).toBeNull();
  });

  it("a backward clock step makes the stored snapshot stale and costs exactly one refetch", async () => {
    const { cache, fetch, pending, snap, advance } = setup();
    const first = cache.get(fetch, undefined);
    pending[0]!.resolve(snap("before-step"));
    await first;
    expect(cache.fresh()?.id).toBe("before-step");

    // The wall clock steps back an hour: the snapshot must not stay fresh for the hour until the clock catches up.
    advance(-3_600_000);
    expect(cache.fresh()).toBeNull();
    const second = cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(snap("after-step"));
    expect((await second).id).toBe("after-step");

    // The refetched snapshot is stamped in the new clock frame, so the TTL works normally from here.
    advance(99);
    expect((await cache.get(fetch, undefined)).id).toBe("after-step");
    expect(fetch).toHaveBeenCalledTimes(2);
    advance(1);
    expect(cache.fresh()).toBeNull();
  });

  it("invalidation during a fetch: later callers start a new fetch and the stale one never stores", async () => {
    const { cache, fetch, pending, snap } = setup();
    const stale = cache.get(fetch, undefined);
    const generation = cache.generation;
    cache.invalidate();
    expect(cache.generation).toBe(generation + 1);
    expect(cache.hasInFlight()).toBe(false);

    const fresh = cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(2);

    // The pre-invalidation fetch finishes first: its caller still gets its result, but nothing is stored and the
    // newer in-flight fetch stays published.
    pending[0]!.resolve(snap("stale"));
    expect((await stale).id).toBe("stale");
    expect(cache.peek()).toBeNull();
    expect(cache.hasInFlight()).toBe(true);

    pending[1]!.resolve(snap("fresh"));
    expect((await fresh).id).toBe("fresh");
    expect(cache.peek()?.id).toBe("fresh");
  });

  it("invalidate drops the stored snapshot", async () => {
    const { cache, fetch, pending, snap } = setup();
    const p = cache.get(fetch, undefined);
    pending[0]!.resolve(snap("one"));
    await p;
    cache.invalidate();
    expect(cache.peek()).toBeNull();
    expect(cache.fresh()).toBeNull();
  });

  it("rejects every waiter on a failed fetch, caches nothing, and lets the next caller retry", async () => {
    const { cache, fetch, pending, snap } = setup();
    const a = cache.get(fetch, undefined);
    const b = cache.get(fetch, undefined);
    const boom = new Error("boom");
    pending[0]!.reject(boom);
    await expect(a).rejects.toBe(boom);
    await expect(b).rejects.toBe(boom);
    expect(cache.peek()).toBeNull();
    expect(cache.hasInFlight()).toBe(false);

    const retry = cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(snap("ok"));
    expect((await retry).id).toBe("ok");
  });

  it("one caller aborting never cancels the shared fetch for the others", async () => {
    const { cache, fetch, pending, snap } = setup();
    const controller = new AbortController();
    const aborted = cache.get(fetch, controller.signal);
    const other = cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]).toEqual([]);

    controller.abort();
    await expect(aborted).rejects.toBeInstanceOf(AbortedError);
    expect(cache.hasInFlight()).toBe(true);

    pending[0]!.resolve(snap("one"));
    expect((await other).id).toBe("one");
    expect(cache.peek()?.id).toBe("one");
  });

  it("rejects an already-aborted caller without touching a fresh fetch's other waiters", async () => {
    const { cache, fetch, pending, snap } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(cache.get(fetch, controller.signal)).rejects.toBeInstanceOf(AbortedError);
    // The shared fetch was still started (callers pre-check their own signal before calling get).
    expect(cache.hasInFlight()).toBe(true);
    pending[0]!.resolve(snap("one"));
    expect((await cache.get(fetch, undefined)).id).toBe("one");
  });

  describe("bypass (force)", () => {
    it("ignores a fresh snapshot and a running shared fetch, and stores its own result", async () => {
      const { cache, fetch, pending, snap } = setup();
      const first = cache.get(fetch, undefined);
      pending[0]!.resolve(snap("cached"));
      await first;

      const shared = cache.join(fetch); // fresh snapshot present, so this starts a shared fetch regardless
      expect(fetch).toHaveBeenCalledTimes(2);
      const signal = new AbortController().signal;
      const forced = cache.bypass(() => fetch(signal), signal);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch.mock.calls[2]).toEqual([signal]);

      pending[2]!.resolve(snap("forced"));
      expect((await forced).id).toBe("forced");
      expect(cache.peek()?.id).toBe("forced");
      // The forced fetch never published itself: the shared one is still the in-flight fetch.
      expect(cache.hasInFlight()).toBe(true);
      // The shared fetch started before the forced one, so finishing later does not roll the cache back.
      pending[1]!.resolve(snap("shared"));
      expect((await shared).id).toBe("shared");
      expect(cache.peek()?.id).toBe("forced");
    });

    it("does not store when the caller aborted or the generation moved on", async () => {
      const { cache, fetch, pending, snap } = setup();
      const controller = new AbortController();
      const aborted = cache.bypass(() => fetch(), controller.signal);
      controller.abort();
      pending[0]!.resolve(snap("aborted"));
      expect((await aborted).id).toBe("aborted");
      expect(cache.peek()).toBeNull();

      const invalidated = cache.bypass(() => fetch(), undefined);
      cache.invalidate();
      pending[1]!.resolve(snap("pre-write"));
      expect((await invalidated).id).toBe("pre-write");
      expect(cache.peek()).toBeNull();
    });

    it("propagates errors without caching them", async () => {
      const { cache, fetch, pending } = setup();
      const forced = cache.bypass(() => fetch(), undefined);
      pending[0]!.reject(new Error("boom"));
      await expect(forced).rejects.toThrow("boom");
      expect(cache.peek()).toBeNull();
      expect(cache.hasInFlight()).toBe(false);
    });
  });

  it("start replaces the running shared fetch; later callers join the new one", async () => {
    const { cache, fetch, pending, snap } = setup();
    const older = cache.get(fetch, undefined);
    const newer = cache.start(fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    const joined = cache.get(fetch, undefined);
    expect(fetch).toHaveBeenCalledTimes(2);

    pending[1]!.resolve(snap("newer"));
    expect((await joined).id).toBe("newer");
    expect((await newer).id).toBe("newer");
    pending[0]!.resolve(snap("older"));
    expect((await older).id).toBe("older");
    expect(cache.hasInFlight()).toBe(false);
    // The replaced fetch's caller still gets its own result, but it is not stored over the newer one.
    expect(cache.peek()?.id).toBe("newer");
  });

  describe("store ordering (#109 follow-up)", () => {
    it("an older shared fetch that finishes after a newer start never overwrites it, even with a later fetchedAt", async () => {
      const { cache, fetch, pending, snap, advance } = setup();
      const older = cache.get(fetch, undefined);
      const newer = cache.start(fetch);
      pending[1]!.resolve(snap("newer"));
      await newer;
      advance(10); // the older fetch finishes later, so its own fetchedAt is the larger one
      pending[0]!.resolve(snap("older"));
      expect((await older).id).toBe("older");
      expect(cache.peek()?.id).toBe("newer");
      expect((await cache.get(fetch, undefined)).id).toBe("newer");
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("an older shared fetch that finishes after a newer bypass never overwrites it", async () => {
      const { cache, fetch, pending, snap, advance } = setup();
      const shared = cache.get(fetch, undefined);
      const forced = cache.bypass(() => fetch(), undefined);
      pending[1]!.resolve(snap("forced"));
      await forced;
      advance(10);
      pending[0]!.resolve(snap("shared"));
      await shared;
      expect(cache.peek()?.id).toBe("forced");
      expect(cache.fresh()?.id).toBe("forced");
    });

    it("an older bypass that finishes after a newer shared fetch never overwrites it", async () => {
      const { cache, fetch, pending, snap } = setup();
      const forced = cache.bypass(() => fetch(), undefined);
      const shared = cache.get(fetch, undefined);
      pending[1]!.resolve(snap("shared"));
      await shared;
      pending[0]!.resolve(snap("forced"));
      expect((await forced).id).toBe("forced");
      expect(cache.peek()?.id).toBe("shared");
    });

    it("results that finish in start order still replace each other, and a newer failure keeps the older result", async () => {
      const { cache, fetch, pending, snap } = setup();
      const a = cache.start(fetch);
      const b = cache.start(fetch);
      const c = cache.bypass(() => fetch(), undefined);
      pending[0]!.resolve(snap("a"));
      await a;
      expect(cache.peek()?.id).toBe("a");
      pending[1]!.resolve(snap("b"));
      await b;
      expect(cache.peek()?.id).toBe("b");
      pending[2]!.reject(new Error("boom"));
      await expect(c).rejects.toThrow("boom");
      expect(cache.peek()?.id).toBe("b");
    });

    it("a fetch started after an invalidation stores even though older fetches stored before it", async () => {
      const { cache, fetch, pending, snap } = setup();
      const older = cache.start(fetch);
      const newer = cache.start(fetch);
      pending[1]!.resolve(snap("newer"));
      await newer;
      cache.invalidate();
      const afterWrite = cache.get(fetch, undefined);
      pending[0]!.resolve(snap("older")); // pre-write and older-started: blocked on both counts
      await older;
      expect(cache.peek()).toBeNull();
      pending[2]!.resolve(snap("after-write"));
      await afterWrite;
      expect(cache.peek()?.id).toBe("after-write");
    });

    it("a stale fallback (rex remote: old snapshot with a re-stamped fetchedAt) from an older fetch never overwrites a newer snapshot", async () => {
      const { cache, snap, advance, now } = setup();
      const seed = cache.start(async () => snap("v0"));
      await seed;

      // Like `RexHostSnapshots.startRemoteHostFetch`: on failure, resolve to the stored snapshot with a fresh
      // `fetchedAt`, read only once the failure arrives.
      const olderFailure = deferred<void>();
      const older = cache.join(() =>
        olderFailure.promise.then(() => {
          const prev = cache.peek();
          return prev ? { ...prev, fetchedAt: now() } : { id: "empty", fetchedAt: now() };
        }),
      );
      // A captured pre-fallback snapshot, as an older fetch would hold if it read `prev` before the newer one stored.
      const staleCapture = cache.peek();
      const newerSnap = snap("v1");
      const newer = cache.start(async () => newerSnap);
      await newer;
      expect(cache.peek()).toBe(newerSnap);

      advance(50);
      olderFailure.resolve();
      const fallback = await older;
      expect(fallback.fetchedAt).toBeGreaterThan(newerSnap.fetchedAt);
      // Not stored: the cache keeps the newer object and its own fetchedAt, so the TTL is not extended either.
      expect(cache.peek()).toBe(newerSnap);

      // And a fallback built from the pre-newer snapshot is rejected the same way.
      const olderStale = deferred<void>();
      const older2 = cache.bypass(() => olderStale.promise.then(() => ({ ...staleCapture!, fetchedAt: now() })), undefined);
      const newest = snap("v2");
      await cache.start(async () => newest);
      olderStale.resolve();
      expect((await older2).id).toBe("v0");
      expect(cache.peek()).toBe(newest);
    });
  });

  it("join ignores freshness and canStore can veto storing", async () => {
    let open = true;
    const { cache, fetch, pending, snap } = setup({ canStore: () => open });
    const p = cache.get(fetch, undefined);
    pending[0]!.resolve(snap("one"));
    await p;
    const second = cache.join(fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    open = false;
    pending[1]!.resolve(snap("closed"));
    expect((await second).id).toBe("closed");
    expect(cache.peek()?.id).toBe("one");
  });
});
