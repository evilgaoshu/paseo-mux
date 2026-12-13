import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatWatch, type StatPollResult, type WatchHandle } from "../server/stat-watch.js";

const FAST = 2_000;
const IDLE = 15_000;
const HOT = 30_000;
const WARMUP = 10_000;

class FakeWatcher implements WatchHandle {
  closed = false;
  eventCount = 0;
  private errorListener?: (error: Error) => void;
  private closeListener?: () => void;
  constructor(readonly dir: string, readonly listener: (event: string, file: string | Buffer | null) => void) {}
  close(): void {
    this.closed = true;
  }
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: () => void): this;
  on(event: "error" | "close", listener: ((error: Error) => void) | (() => void)): this {
    if (event === "error") {
      this.errorListener = listener as (error: Error) => void;
    } else if (event === "close") {
      this.closeListener = listener as () => void;
    }
    return this;
  }
  emit(file: string | Buffer | null, event: "change" | "rename" = "change"): void {
    if (!this.closed) {
      this.eventCount++;
      this.listener(event, file);
    }
  }
  fail(): void {
    this.errorListener?.(new Error("watch failed"));
  }
  emitClose(): void {
    this.closeListener?.();
  }
}

function harness(options: { watchThrows?: () => boolean } = {}) {
  const watchers: FakeWatcher[] = [];
  const notify = vi.fn();
  let next: StatPollResult | undefined = { changed: false, missing: false };
  const poll = vi.fn(async () => {
    const result = next;
    next = result ? { ...result, changed: false } : result;
    return result;
  });
  const statWatch = new StatWatch({
    path: "/sessions/a.jsonl",
    fastMs: FAST,
    idleMs: IDLE,
    hotMs: HOT,
    warmupMs: WARMUP,
    notify,
    poll,
    deps: {
      watch: (dir, listener) => {
        if (options.watchThrows?.()) throw new Error("ENOENT");
        const watcher = new FakeWatcher(dir, listener);
        watchers.push(watcher);
        return watcher;
      },
    },
  });
  return {
    statWatch,
    watchers,
    notify,
    poll,
    setNext(result: StatPollResult | undefined) {
      next = result;
    },
    current: () => watchers.at(-1)!,
  };
}

/** Advance fake time in fast-poll steps so every tick's poll promise settles before the next. */
async function advance(ms: number, step = FAST): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("StatWatch fallback poll", () => {
  it("polls every 2s until a quiet watcher has warmed up, then relaxes to the idle interval", async () => {
    const h = harness();
    h.statWatch.start();
    try {
      expect(h.watchers).toHaveLength(1);
      expect(h.watchers[0]!.dir).toBe("/sessions");
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      await advance(WARMUP - FAST);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      await advance(FAST);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
      const polls = h.poll.mock.calls.length;
      await advance(IDLE * 4, IDLE);
      expect(h.poll.mock.calls.length - polls).toBe(4);
    } finally {
      h.statWatch.stop();
    }
  });

  it("switches back to 2s on a watcher event, notifies, and relaxes again only after the hot window", async () => {
    const h = harness();
    h.statWatch.start();
    try {
      await advance(WARMUP);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
      h.current().emit("other.jsonl");
      expect(h.notify).not.toHaveBeenCalled();
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
      h.current().emit("a.jsonl");
      expect(h.notify).toHaveBeenCalledTimes(1);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      await advance(HOT - FAST);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      await advance(FAST);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
      // An unnamed event (some platforms omit the filename) counts as an event for the file.
      h.current().emit(null);
      expect(h.notify).toHaveBeenCalledTimes(2);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
    } finally {
      h.statWatch.stop();
    }
  });

  it("distrusts and re-creates a watcher that missed a change, keeping 2s until it reports an event again", async () => {
    const h = harness();
    h.statWatch.start();
    try {
      await advance(WARMUP);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
      // The file changed but the watcher stayed silent (e.g. an FSEvents drop on macOS): the idle poll catches it.
      h.setNext({ changed: true, missing: false });
      await advance(IDLE, IDLE);
      expect(h.watchers).toHaveLength(2);
      expect(h.watchers[0]!.closed).toBe(true);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      // Untrusted: still 2s long after the warm-up and hot window have passed.
      await advance(HOT + WARMUP);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      // The new watcher proves itself; after the hot window it may relax again.
      h.current().emit("a.jsonl");
      await advance(HOT);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
    } finally {
      h.statWatch.stop();
    }
  });

  it("does not count a change the watcher already announced as a miss", async () => {
    const h = harness();
    h.statWatch.start();
    try {
      await advance(WARMUP);
      h.current().emit("a.jsonl");
      h.setNext({ changed: true, missing: false });
      await advance(FAST);
      expect(h.watchers).toHaveLength(1);
      await advance(HOT);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
    } finally {
      h.statWatch.stop();
    }
  });

  it("keeps 2s while the file is missing or the watcher has errored", async () => {
    const h = harness();
    h.setNext({ changed: false, missing: true });
    h.statWatch.start();
    try {
      await advance(WARMUP + HOT);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      h.setNext({ changed: false, missing: false });
      await advance(FAST);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
      h.current().fail();
      expect(h.current().closed).toBe(true);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      // The next tick attaches a fresh watcher and runs poll() without spuriously notifying when unchanged.
      h.notify.mockClear();
      h.poll.mockClear();
      await advance(FAST);
      expect(h.watchers).toHaveLength(2);
      expect(h.poll).toHaveBeenCalledTimes(1);
      expect(h.notify).not.toHaveBeenCalled();
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      await advance(WARMUP);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);
    } finally {
      h.statWatch.stop();
    }
  });

  it("never relaxes without a watcher (absent parent or unsupported filesystem)", async () => {
    const h = harness({ watchThrows: () => true });
    h.statWatch.start();
    try {
      await advance(WARMUP + HOT + IDLE);
      expect(h.watchers).toHaveLength(0);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      expect(h.poll.mock.calls.length).toBe(Math.floor((WARMUP + HOT + IDLE) / FAST));
    } finally {
      h.statWatch.stop();
    }
  });

  it("stops polling and closes the watcher on stop", async () => {
    const h = harness();
    h.statWatch.start();
    h.statWatch.stop();
    expect(h.statWatch.pollIntervalMs).toBe(0);
    expect(h.watchers[0]!.closed).toBe(true);
    await advance(IDLE);
    expect(h.poll).not.toHaveBeenCalled();
    h.watchers[0]!.listener("change", "a.jsonl");
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("does not spin-notify or skip poll when fs.watch errors asynchronously, and backs off flapping re-attaches", async () => {
    const watchers: FakeWatcher[] = [];
    let flapping = true;
    const notify = vi.fn();
    let next: StatPollResult | undefined = { changed: false, missing: false };
    // Follows the StatPollResult contract: poll() notifies listeners itself when the file actually changed.
    const poll = vi.fn(async () => {
      const result = next;
      next = result ? { ...result, changed: false } : result;
      if (result?.changed) notify();
      return result;
    });
    const statWatch = new StatWatch({
      path: "/sessions/a.jsonl",
      fastMs: FAST,
      idleMs: IDLE,
      hotMs: HOT,
      warmupMs: WARMUP,
      notify,
      poll,
      deps: {
        watch: (dir, listener) => {
          const watcher = new FakeWatcher(dir, listener);
          watchers.push(watcher);
          if (flapping) {
            queueMicrotask(() => watcher.fail());
          }
          return watcher;
        },
      },
    });

    statWatch.start();
    try {
      // Flush the microtask error for the initial watcher created in start() (quick loss #1 at t=0).
      await Promise.resolve();
      expect(watchers).toHaveLength(1);
      expect(watchers[0]!.closed).toBe(true);
      expect(notify).not.toHaveBeenCalled();

      // Ticks at t=2s (loss #2), t=4s (loss #3 -> 10s backoff until t=14s), t=6s (in backoff), t=8s, t=10s:
      // poll() runs on every fastMs cycle, notify() stays silent while the file is unchanged, and watch creation pauses.
      await advance(FAST * 5);
      expect(poll).toHaveBeenCalledTimes(5);
      expect(notify).not.toHaveBeenCalled();
      expect(watchers).toHaveLength(3);
      expect(statWatch.pollIntervalMs).toBe(FAST);

      // While still backed off (t=12s), a real file change IS detected by poll() and calls notify() once.
      next = { changed: true, missing: false };
      await advance(FAST);
      expect(poll).toHaveBeenCalledTimes(6);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(watchers).toHaveLength(3);

      // Backoff expires at t=14s: re-attaches watcher #4, which also fails (loss #4 -> doubled 20s backoff until t=34s).
      await advance(FAST);
      expect(poll).toHaveBeenCalledTimes(7);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(watchers).toHaveLength(4);
      expect(watchers[3]!.closed).toBe(true);

      // During the doubled backoff (t=14s..24s), poll() continues every fastMs with no new watchers or spurious notifies.
      await advance(FAST * 5);
      expect(poll).toHaveBeenCalledTimes(12);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(watchers).toHaveLength(4);

      // Once watching stops flapping, the next retry at t=34s attaches cleanly and relaxes after warm-up.
      flapping = false;
      await advance(FAST * 5);
      expect(poll).toHaveBeenCalledTimes(17);
      expect(watchers).toHaveLength(5);
      expect(watchers[4]!.closed).toBe(false);
      expect(notify).toHaveBeenCalledTimes(1);

      await advance(WARMUP);
      expect(statWatch.pollIntervalMs).toBe(IDLE);

      // Surviving warm-up resets the flap streak: a later single failure recovers immediately on the next fast tick.
      watchers[4]!.fail();
      expect(statWatch.pollIntervalMs).toBe(FAST);
      await advance(FAST);
      expect(watchers).toHaveLength(6);
      expect(watchers[5]!.closed).toBe(false);
    } finally {
      statWatch.stop();
    }
  });

  it("does not distrust a freshly recovered watcher when poll sees a change that happened while unwatched", async () => {
    const h = harness();
    h.statWatch.start();
    try {
      await advance(WARMUP);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);

      h.current().fail();
      expect(h.statWatch.pollIntervalMs).toBe(FAST);

      // File changed while no watcher was attached; recovery tick attaches watcher #2 and polls the change.
      h.setNext({ changed: true, missing: false });
      await advance(FAST);
      expect(h.watchers).toHaveLength(2);
      expect(h.watchers[1]!.closed).toBe(false);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);

      // Watcher #2 was not distrusted, so it relaxes to IDLE once the hot window elapses.
      await advance(HOT);
      expect(h.statWatch.pollIntervalMs).toBe(IDLE);

      // A later unannounced change while watcher #2 IS active is still detected as a real miss and recreates it.
      h.setNext({ changed: true, missing: false });
      await advance(IDLE, IDLE);
      expect(h.watchers).toHaveLength(3);
      expect(h.watchers[1]!.closed).toBe(true);
      expect(h.watchers[2]!.closed).toBe(false);
    } finally {
      h.statWatch.stop();
    }
  });
});

function sharedWatchPool(options: { watchThrows?: () => boolean } = {}) {
  const watchers: FakeWatcher[] = [];
  const watch = vi.fn((dir: string, listener: (event: string, file: string | Buffer | null) => void) => {
    if (options.watchThrows?.()) throw new Error("ENOENT");
    const watcher = new FakeWatcher(dir, listener);
    watchers.push(watcher);
    return watcher;
  });
  return {
    watchers,
    watch,
    activeWatchers: () => watchers.filter((w) => !w.closed),
    forDir: (dir: string) => watchers.filter((w) => w.dir === dir),
    create(
      path: string,
      overrides: { notify?: () => void; nextPoll?: () => StatPollResult | undefined | Promise<StatPollResult | undefined> } = {},
    ) {
      const notify = vi.fn(overrides.notify);
      let next: StatPollResult | undefined = { changed: false, missing: false };
      const poll = vi.fn(async () => {
        if (overrides.nextPoll) return overrides.nextPoll();
        const result = next;
        next = result ? { ...result, changed: false } : result;
        return result;
      });
      const statWatch = new StatWatch({
        path,
        fastMs: FAST,
        idleMs: IDLE,
        hotMs: HOT,
        warmupMs: WARMUP,
        notify,
        poll,
        deps: { watch },
      });
      return {
        statWatch,
        notify,
        poll,
        setNext(result: StatPollResult | undefined) {
          next = result;
        },
      };
    },
  };
}

describe("StatWatch shared per-directory watcher", () => {
  it("shares one fs.watch across N=20 files in the same directory and dispatches named writes in O(N)", () => {
    const pool = sharedWatchPool();
    const N = 20;
    const entries = Array.from({ length: N }, (_, i) => pool.create(`/sessions/session-${i}.jsonl`));

    try {
      for (const entry of entries) entry.statWatch.start();

      // Single shared OS watcher for all 20 files in /sessions.
      expect(pool.watch).toHaveBeenCalledTimes(1);
      expect(pool.activeWatchers()).toHaveLength(1);
      expect(pool.watchers[0]!.dir).toBe("/sessions");

      const shared = pool.watchers[0]!;
      // Deliver 20 named writes (one per file): each wakes ONLY its own subscriber.
      for (let i = 0; i < N; i++) {
        shared.emit(`session-${i}.jsonl`);
      }

      expect(shared.eventCount).toBe(N);
      const totalNotifies = entries.reduce((sum, e) => sum + e.notify.mock.calls.length, 0);
      expect(totalNotifies).toBe(N);
      for (const entry of entries) {
        expect(entry.notify).toHaveBeenCalledTimes(1);
      }

      // Unrelated files in the same directory wake zero subscribers.
      shared.emit("unrelated.jsonl");
      expect(entries.reduce((sum, e) => sum + e.notify.mock.calls.length, 0)).toBe(N);

      // Buffer filenames also route strictly to the matching basename.
      shared.emit(Buffer.from("session-3.jsonl"));
      expect(entries[3]!.notify).toHaveBeenCalledTimes(2);
      expect(entries[4]!.notify).toHaveBeenCalledTimes(1);
    } finally {
      for (const entry of entries) entry.statWatch.stop();
    }

    expect(pool.activeWatchers()).toHaveLength(0);
    expect(pool.watchers[0]!.closed).toBe(true);
  });

  it("uses separate watchers for different directories and reference-counts teardown cleanly", () => {
    const pool = sharedWatchPool();
    const a1 = pool.create("/dir-a/one.jsonl");
    const a2 = pool.create("/dir-a/two.jsonl");
    const aSame = pool.create("/dir-a/one.jsonl");
    const b1 = pool.create("/dir-b/one.jsonl");

    try {
      a1.statWatch.start();
      a2.statWatch.start();
      aSame.statWatch.start();
      b1.statWatch.start();

      expect(pool.watch).toHaveBeenCalledTimes(2);
      expect(pool.forDir("/dir-a")).toHaveLength(1);
      expect(pool.forDir("/dir-b")).toHaveLength(1);

      // Both subscribers to /dir-a/one.jsonl wake; /dir-a/two.jsonl and /dir-b/one.jsonl do not.
      pool.forDir("/dir-a")[0]!.emit("one.jsonl");
      expect(a1.notify).toHaveBeenCalledTimes(1);
      expect(aSame.notify).toHaveBeenCalledTimes(1);
      expect(a2.notify).not.toHaveBeenCalled();
      expect(b1.notify).not.toHaveBeenCalled();

      // Stopping a1 and aSame keeps /dir-a watcher alive while a2 is still active.
      a1.statWatch.stop();
      expect(pool.forDir("/dir-a")[0]!.closed).toBe(false);
      aSame.statWatch.stop();
      expect(pool.forDir("/dir-a")[0]!.closed).toBe(false);

      // Stopping the last subscriber in /dir-a closes its watcher without affecting /dir-b.
      a2.statWatch.stop();
      expect(pool.forDir("/dir-a")[0]!.closed).toBe(true);
      expect(pool.forDir("/dir-b")[0]!.closed).toBe(false);

      // Re-starting in /dir-a creates a fresh watcher (confirming the old entry was evicted).
      a1.statWatch.start();
      expect(pool.forDir("/dir-a")).toHaveLength(2);
      expect(pool.forDir("/dir-a")[1]!.closed).toBe(false);
    } finally {
      a1.statWatch.stop();
      a2.statWatch.stop();
      aSame.statWatch.stop();
      b1.statWatch.stop();
    }

    expect(pool.activeWatchers()).toHaveLength(0);
  });

  it("wakes all subscribers in the directory on unnamed or directory-level events", () => {
    const pool = sharedWatchPool();
    const a = pool.create("/sessions/a.jsonl");
    const b = pool.create("/sessions/b.jsonl");

    try {
      a.statWatch.start();
      b.statWatch.start();
      const shared = pool.watchers[0]!;

      shared.emit(null);
      expect(a.notify).toHaveBeenCalledTimes(1);
      expect(b.notify).toHaveBeenCalledTimes(1);

      shared.emit("");
      expect(a.notify).toHaveBeenCalledTimes(2);
      expect(b.notify).toHaveBeenCalledTimes(2);

      shared.emit(".");
      expect(a.notify).toHaveBeenCalledTimes(3);
      expect(b.notify).toHaveBeenCalledTimes(3);
    } finally {
      a.statWatch.stop();
      b.statWatch.stop();
    }
  });

  it("recovers all subscribers onto a single shared watcher after error, close, or absent directory", async () => {
    let missingDir = true;
    const pool = sharedWatchPool({ watchThrows: () => missingDir });
    const a = pool.create("/sessions/a.jsonl");
    const b = pool.create("/sessions/b.jsonl");

    try {
      a.statWatch.start();
      b.statWatch.start();
      expect(pool.watchers).toHaveLength(0);
      expect(a.statWatch.pollIntervalMs).toBe(FAST);
      expect(b.statWatch.pollIntervalMs).toBe(FAST);

      // Directory appears: next tick attaches both subscribers to ONE shared watcher and runs their polls.
      missingDir = false;
      a.poll.mockClear();
      b.poll.mockClear();
      await advance(FAST);
      expect(pool.watchers).toHaveLength(1);
      expect(a.poll).toHaveBeenCalledTimes(1);
      expect(b.poll).toHaveBeenCalledTimes(1);
      expect(a.notify).not.toHaveBeenCalled();
      expect(b.notify).not.toHaveBeenCalled();

      // Both warm up and relax to IDLE.
      await advance(WARMUP);
      expect(a.statWatch.pollIntervalMs).toBe(IDLE);
      expect(b.statWatch.pollIntervalMs).toBe(IDLE);

      // Shared watcher errors: both drop to FAST and recover onto ONE fresh handle on next tick.
      pool.watchers[0]!.fail();
      expect(pool.watchers[0]!.closed).toBe(true);
      expect(a.statWatch.pollIntervalMs).toBe(FAST);
      expect(b.statWatch.pollIntervalMs).toBe(FAST);

      a.notify.mockClear();
      b.notify.mockClear();
      a.poll.mockClear();
      b.poll.mockClear();
      await advance(FAST);
      expect(pool.watchers).toHaveLength(2);
      expect(pool.activeWatchers()).toHaveLength(1);
      expect(a.poll).toHaveBeenCalledTimes(1);
      expect(b.poll).toHaveBeenCalledTimes(1);
      expect(a.notify).not.toHaveBeenCalled();
      expect(b.notify).not.toHaveBeenCalled();

      // Unexpected close event also evicts cleanly and recovers onto ONE fresh handle.
      await advance(WARMUP);
      expect(a.statWatch.pollIntervalMs).toBe(IDLE);
      expect(b.statWatch.pollIntervalMs).toBe(IDLE);

      pool.watchers[1]!.emitClose();
      expect(pool.watchers[1]!.closed).toBe(true);
      expect(a.statWatch.pollIntervalMs).toBe(FAST);
      expect(b.statWatch.pollIntervalMs).toBe(FAST);

      await advance(FAST);
      expect(pool.watchers).toHaveLength(3);
      expect(pool.activeWatchers()).toHaveLength(1);
    } finally {
      a.statWatch.stop();
      b.statWatch.stop();
    }

    expect(pool.activeWatchers()).toHaveLength(0);
  });

  it("recreates the shared watcher once when concurrent in-flight polls catch missed events", async () => {
    const pool = sharedWatchPool();
    let holdPolls = false;
    const heldResolvers: Array<() => void> = [];
    const gate = () =>
      holdPolls
        ? new Promise<void>((resolve) => {
            heldResolvers.push(resolve);
          })
        : Promise.resolve();

    let nextA: StatPollResult | undefined = { changed: false, missing: false };
    let nextB: StatPollResult | undefined = { changed: false, missing: false };
    const a = pool.create("/sessions/a.jsonl", {
      nextPoll: async () => {
        await gate();
        const result = nextA;
        nextA = result ? { ...result, changed: false } : result;
        return result;
      },
    });
    const b = pool.create("/sessions/b.jsonl", {
      nextPoll: async () => {
        await gate();
        const result = nextB;
        nextB = result ? { ...result, changed: false } : result;
        return result;
      },
    });

    try {
      a.statWatch.start();
      b.statWatch.start();
      await advance(WARMUP);
      expect(a.statWatch.pollIntervalMs).toBe(IDLE);
      expect(b.statWatch.pollIntervalMs).toBe(IDLE);

      // Hold both idle polls in flight against watchers[0] so both observe the same stale handle.
      holdPolls = true;
      nextA = { changed: true, missing: false };
      nextB = { changed: true, missing: false };
      await advance(IDLE, IDLE);
      expect(heldResolvers).toHaveLength(2);
      holdPolls = false;
      for (const release of heldResolvers.splice(0)) release();
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Only ONE replacement handle is created (no thundering-herd recreation).
      expect(pool.watchers).toHaveLength(2);
      expect(pool.watchers[0]!.closed).toBe(true);
      expect(pool.watchers[1]!.closed).toBe(false);
      expect(a.statWatch.pollIntervalMs).toBe(FAST);
      expect(b.statWatch.pollIntervalMs).toBe(FAST);

      // Proving the replacement for a.jsonl lets a relax after HOT while b stays FAST until proven.
      pool.watchers[1]!.emit("a.jsonl");
      await advance(HOT);
      expect(a.statWatch.pollIntervalMs).toBe(IDLE);
      expect(b.statWatch.pollIntervalMs).toBe(FAST);

      // Proving the replacement for b.jsonl lets b relax too.
      pool.watchers[1]!.emit("b.jsonl");
      await advance(HOT);
      expect(b.statWatch.pollIntervalMs).toBe(IDLE);
    } finally {
      a.statWatch.stop();
      b.statWatch.stop();
    }
  });

  it("avoids cascading watcher recreations when a sibling catches up after replacement, but still catches new misses", async () => {
    const pool = sharedWatchPool();
    const a = pool.create("/sessions/a.jsonl");
    const b = pool.create("/sessions/b.jsonl");

    try {
      a.statWatch.start();
      b.statWatch.start();
      await advance(WARMUP);
      expect(a.statWatch.pollIntervalMs).toBe(IDLE);
      expect(b.statWatch.pollIntervalMs).toBe(IDLE);

      // Both files changed while watchers[0] was stale; a's tick runs first and replaces watchers[0] -> watchers[1].
      a.setNext({ changed: true, missing: false });
      b.setNext({ changed: true, missing: false });
      await advance(IDLE, IDLE);
      expect(pool.watchers).toHaveLength(2);

      // On b's first catch-up poll under watchers[1], b sees its pre-replacement change without destroying watchers[1].
      await advance(FAST);
      expect(pool.watchers).toHaveLength(2);
      expect(pool.watchers[1]!.closed).toBe(false);
      expect(b.statWatch.pollIntervalMs).toBe(FAST);

      // A subsequent unannounced change under watchers[1] IS a real miss by watchers[1] and recreates it.
      b.setNext({ changed: true, missing: false });
      await advance(FAST);
      expect(pool.watchers).toHaveLength(3);
      expect(pool.watchers[1]!.closed).toBe(true);
      expect(pool.watchers[2]!.closed).toBe(false);
    } finally {
      a.statWatch.stop();
      b.statWatch.stop();
    }
  });

  it("evicts all subscribers cleanly if watcher recreation throws and recovers once the directory returns", async () => {
    let dirMissing = false;
    const pool = sharedWatchPool({ watchThrows: () => dirMissing });
    const a = pool.create("/sessions/a.jsonl");
    const b = pool.create("/sessions/b.jsonl");

    try {
      a.statWatch.start();
      b.statWatch.start();
      await advance(WARMUP);
      expect(a.statWatch.pollIntervalMs).toBe(IDLE);
      expect(b.statWatch.pollIntervalMs).toBe(IDLE);

      // Directory disappears just as a's poll triggers watcher recreation.
      dirMissing = true;
      a.setNext({ changed: true, missing: false });
      await advance(IDLE, IDLE);
      expect(pool.watchers).toHaveLength(1);
      expect(pool.watchers[0]!.closed).toBe(true);
      expect(a.statWatch.pollIntervalMs).toBe(FAST);
      expect(b.statWatch.pollIntervalMs).toBe(FAST);

      // Directory reappears: next tick attaches both to ONE new shared watcher.
      dirMissing = false;
      await advance(FAST);
      expect(pool.watchers).toHaveLength(2);
      expect(pool.activeWatchers()).toHaveLength(1);
    } finally {
      a.statWatch.stop();
      b.statWatch.stop();
    }
  });

  it("handles re-entrant stop inside notify without notifying stopped siblings", () => {
    const pool = sharedWatchPool();
    let stopB: (() => void) | undefined;
    const a = pool.create("/sessions/a.jsonl", {
      notify: () => stopB?.(),
    });
    const b = pool.create("/sessions/b.jsonl");
    stopB = () => b.statWatch.stop();

    try {
      a.statWatch.start();
      b.statWatch.start();
      pool.watchers[0]!.emit(null);
      expect(a.notify).toHaveBeenCalledTimes(1);
      expect(b.notify).not.toHaveBeenCalled();
      expect(pool.watchers[0]!.closed).toBe(false);
    } finally {
      a.statWatch.stop();
      b.statWatch.stop();
    }

    expect(pool.watchers[0]!.closed).toBe(true);
  });
});
