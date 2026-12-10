import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatWatch, type StatPollResult, type WatchHandle } from "../server/stat-watch.js";

const FAST = 2_000;
const IDLE = 15_000;
const HOT = 30_000;
const WARMUP = 10_000;

class FakeWatcher implements WatchHandle {
  closed = false;
  private errorListener?: (error: Error) => void;
  constructor(readonly dir: string, readonly listener: (event: string, file: string | Buffer | null) => void) {}
  close(): void {
    this.closed = true;
  }
  on(_event: "error", listener: (error: Error) => void): this {
    this.errorListener = listener;
    return this;
  }
  emit(file: string | null): void {
    if (!this.closed) this.listener("change", file);
  }
  fail(): void {
    this.errorListener?.(new Error("watch failed"));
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
      // The next tick attaches a fresh watcher and notifies, since changes may have been missed meanwhile.
      h.notify.mockClear();
      await advance(FAST);
      expect(h.watchers).toHaveLength(2);
      expect(h.notify).toHaveBeenCalledTimes(1);
      expect(h.statWatch.pollIntervalMs).toBe(FAST);
      await advance(HOT);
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
});
