import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mapConcurrent, raceAbort, sleep } from "../server/backend/async.js";
import { DisposeScope } from "../server/backend/dispose-scope.js";
import { BackendError } from "../server/backend/types.js";
import { HcDisposeScope } from "../server/herdr-core/core.js";
import { raceAbort as hcRaceAbort } from "../server/herdr-core/transport.js";
import { RexDisposeScope } from "../server/rex/core.js";
import { raceAbort as rexRaceAbort } from "../server/rex/transport.js";
import { raceAbort as tmuxRaceAbort } from "../server/tmux/exec.js";

/** An AbortSignal plus a live count of the abort listeners currently attached to it. */
function countingSignal(controller = new AbortController()) {
  const signal = controller.signal;
  return { controller, signal, listeners: () => getEventListeners(signal, "abort").length };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("raceAbort", () => {
  it("returns the promise itself without a signal", () => {
    const p = Promise.resolve(1);
    expect(raceAbort(p, undefined)).toBe(p);
  });

  it("rejects with BackendError(aborted) on an already-aborted signal, without adding a listener", async () => {
    const { controller, signal, listeners } = countingSignal();
    controller.abort(new Error("custom reason"));
    const err = await raceAbort(new Promise(() => {}), signal, "x request aborted").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendError);
    expect((err as BackendError).code).toBe("aborted");
    expect((err as BackendError).message).toBe("x request aborted");
    expect(listeners()).toBe(0);
  });

  it("rejects as soon as the signal aborts mid-flight, while the underlying promise still pending", async () => {
    const { controller, signal, listeners } = countingSignal();
    const pending = deferred<number>();
    const raced = raceAbort(pending.promise, signal);
    expect(listeners()).toBe(1);
    controller.abort();
    await expect(raced).rejects.toMatchObject({ code: "aborted", message: "request aborted" });
    expect(listeners()).toBe(0);
    // A late settle of the underlying promise is ignored and does not surface as unhandled.
    pending.reject(new Error("late"));
    await Promise.resolve();
  });

  it("removes its abort listener once the promise resolves or rejects", async () => {
    const ok = countingSignal();
    await expect(raceAbort(Promise.resolve("v"), ok.signal)).resolves.toBe("v");
    expect(ok.listeners()).toBe(0);

    const bad = countingSignal();
    const boom = new Error("boom");
    await expect(raceAbort(Promise.reject(boom), bad.signal)).rejects.toBe(boom);
    expect(bad.listeners()).toBe(0);

    // Aborting after settle changes nothing.
    ok.controller.abort();
    bad.controller.abort();
  });

  it("keeps each backend's abort message through its wrapper", async () => {
    const controller = new AbortController();
    controller.abort();
    const never = new Promise<never>(() => {});
    await expect(hcRaceAbort(never, controller.signal)).rejects.toMatchObject({ code: "aborted", message: "herdr-core request aborted" });
    await expect(rexRaceAbort(never, controller.signal)).rejects.toMatchObject({ code: "aborted", message: "rex request aborted" });
    await expect(tmuxRaceAbort(never, controller.signal)).rejects.toMatchObject({ code: "aborted", message: "tmux request aborted" });
  });
});

describe("sleep", () => {
  it("resolves after the delay", async () => {
    vi.useFakeTimers();
    let done = false;
    const p = sleep(100).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
  });

  it("resolves immediately for a non-positive delay or an already-aborted signal, without a timer or listener", async () => {
    vi.useFakeTimers();
    const { controller, signal, listeners } = countingSignal();
    controller.abort();
    await sleep(0);
    await sleep(-5);
    await sleep(10_000, signal);
    expect(vi.getTimerCount()).toBe(0);
    expect(listeners()).toBe(0);
  });

  it("resolves (does not reject) when the signal aborts mid-sleep, clearing its timer and listener", async () => {
    vi.useFakeTimers();
    const { controller, signal, listeners } = countingSignal();
    const p = sleep(10_000, signal);
    expect(vi.getTimerCount()).toBe(1);
    expect(listeners()).toBe(1);
    controller.abort();
    await expect(p).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(listeners()).toBe(0);
  });

  it("removes its abort listener when the timer fires", async () => {
    vi.useFakeTimers();
    const { signal, listeners } = countingSignal();
    const p = sleep(50, signal);
    await vi.advanceTimersByTimeAsync(50);
    await p;
    expect(listeners()).toBe(0);
  });
});

describe("mapConcurrent", () => {
  it("returns [] for no items without calling fn", async () => {
    const fn = vi.fn(async () => 1);
    await expect(mapConcurrent([], 4, fn)).resolves.toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it("preserves input order regardless of completion order and passes the index", async () => {
    const delays = [30, 5, 20, 1, 10];
    const out = await mapConcurrent(delays, 3, async (ms, i) => {
      await new Promise((r) => setTimeout(r, ms));
      return `${i}:${ms}`;
    });
    expect(out).toEqual(["0:30", "1:5", "2:20", "3:1", "4:10"]);
  });

  it("never runs more than `limit` calls at once, and reaches the bound", async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 10 }, (_, i) => i);
    const out = await mapConcurrent(items, 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1 + (n % 3)));
      active--;
      return n * 2;
    });
    expect(peak).toBe(3);
    expect(out).toEqual(items.map((n) => n * 2));
  });

  it("treats a non-positive or non-finite limit as a floor of one or no bound", async () => {
    let active = 0;
    let peak = 0;
    const track = async (n: number) => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return n;
    };
    await expect(mapConcurrent([1, 2, 3], 0, track)).resolves.toEqual([1, 2, 3]);
    expect(peak).toBe(1);
    peak = 0;
    await expect(mapConcurrent([1, 2, 3], Number.NaN, track)).resolves.toEqual([1, 2, 3]);
    expect(peak).toBe(3);
  });

  it("rejects with the first failure and starts no new items after it", async () => {
    const started: number[] = [];
    const boom = new Error("boom");
    const items = [0, 1, 2, 3, 4, 5];
    await expect(
      mapConcurrent(items, 2, async (n) => {
        started.push(n);
        await new Promise((r) => setTimeout(r, 1));
        if (n === 1) throw boom;
        return n;
      }),
    ).rejects.toBe(boom);
    // Items 0 and 1 start together; 1 fails, so at most the item worker 0 picked up next (2) also ran.
    await new Promise((r) => setTimeout(r, 10));
    expect(started.length).toBeLessThanOrEqual(3);
    expect(started).not.toContain(4);
    expect(started).not.toContain(5);
  });
});

describe("DisposeScope", () => {
  it("starts live: not disposed, signal not aborted, effectiveSignal(undefined) is the dispose signal", () => {
    const scope = new DisposeScope();
    expect(scope.disposed).toBe(false);
    expect(scope.signal.aborted).toBe(false);
    expect(scope.effectiveSignal()).toBe(scope.signal);
  });

  it("effectiveSignal aborts when either the caller's signal or the scope aborts", () => {
    const scope = new DisposeScope();
    const caller = new AbortController();
    const combined = scope.effectiveSignal(caller.signal);
    expect(combined.aborted).toBe(false);
    caller.abort(new Error("caller"));
    expect(combined.aborted).toBe(true);
    expect(scope.signal.aborted).toBe(false);

    const other = scope.effectiveSignal(new AbortController().signal);
    const reason = new BackendError("aborted", "client disposed");
    scope.dispose(reason);
    expect(other.aborted).toBe(true);
    expect(other.reason).toBe(reason);
  });

  it("dispose marks the scope disposed and aborts with the given reason; a second dispose keeps the first reason", () => {
    const scope = new DisposeScope();
    const first = new Error("first");
    scope.dispose(first);
    expect(scope.disposed).toBe(true);
    expect(scope.signal.aborted).toBe(true);
    expect(scope.signal.reason).toBe(first);
    scope.dispose(new Error("second"));
    expect(scope.disposed).toBe(true);
    expect(scope.signal.reason).toBe(first);
  });

  it("signals derived after dispose are already aborted", () => {
    const scope = new DisposeScope();
    scope.dispose("gone");
    expect(scope.effectiveSignal().aborted).toBe(true);
    expect(scope.effectiveSignal(new AbortController().signal).aborted).toBe(true);
  });

  it("is the class behind the herdr-core and Rex scope aliases", () => {
    expect(HcDisposeScope).toBe(DisposeScope);
    expect(RexDisposeScope).toBe(DisposeScope);
  });
});
