import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WatchHandle } from "../server/stat-watch.js";

/** Virtual files: `lstat` answers from this table, so neither reader touches the real filesystem. */
const files = vi.hoisted(() => new Map<string, { ino: bigint; size: bigint }>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: (async (path: string, options?: unknown) => {
      if (!path.startsWith("/virtual/")) return actual.lstat(path, options as never);
      const file = files.get(path);
      if (!file) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return {
        dev: 1n,
        ino: file.ino,
        size: file.size,
        mtimeNs: file.size,
        ctimeNs: file.size,
        isFile: () => true,
      };
    }) as unknown as typeof actual.lstat,
  };
});

const { FileTail } = await import("../server/file-tail.js");
const { openPiTranscript } = await import("../server/harness/pi/transcript-reader.js");

class FakeWatcher implements WatchHandle {
  closed = false;
  constructor(readonly dir: string, readonly listener: (event: string, file: string | Buffer | null) => void) {}
  close(): void {
    this.closed = true;
  }
  on(): this {
    return this;
  }
}

const FAST = 2_000;
const IDLE = 15_000;
const HOT = 30_000;
const WARMUP = 10_000;

function fakeWatch() {
  const watchers: FakeWatcher[] = [];
  return {
    watchers,
    deps: {
      watch: (dir: string, listener: (event: string, file: string | Buffer | null) => void) => {
        const watcher = new FakeWatcher(dir, listener);
        watchers.push(watcher);
        return watcher;
      },
    },
  };
}

async function advance(ms: number, step = FAST): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

beforeEach(() => {
  files.clear();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("transcript fallback polls follow watcher health", () => {
  it("FileTail relaxes its lstat poll under a quiet watcher and still delivers a change the watcher missed", async () => {
    const path = "/virtual/claude/session.jsonl";
    files.set(path, { ino: 1n, size: 10n });
    const watch = fakeWatch();
    const tail = new FileTail(path, { watch: { idleMs: IDLE, hotMs: HOT, warmupMs: WARMUP, deps: watch.deps } });
    const listener = vi.fn();
    const unsubscribe = tail.subscribe(listener);
    try {
      expect(watch.watchers[0]!.dir).toBe("/virtual/claude");
      expect(tail.pollIntervalMs).toBe(FAST);
      await advance(WARMUP);
      expect(tail.pollIntervalMs).toBe(IDLE);

      // A watcher event notifies at once and restores the 2s backstop for the hot window.
      listener.mockClear();
      watch.watchers[0]!.listener("change", "session.jsonl");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(tail.pollIntervalMs).toBe(FAST);
      await advance(HOT);
      expect(tail.pollIntervalMs).toBe(IDLE);

      // An append the watcher never reports is still found by the relaxed poll, which then distrusts the watcher.
      listener.mockClear();
      files.set(path, { ino: 1n, size: 20n });
      await advance(IDLE, IDLE);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(tail.pollIntervalMs).toBe(FAST);
      expect(watch.watchers).toHaveLength(2);
      await advance(HOT + WARMUP);
      expect(tail.pollIntervalMs).toBe(FAST);
    } finally {
      unsubscribe();
      tail.close();
    }
    expect(tail.pollIntervalMs).toBe(0);
  });

  it("FileTail keeps the 2s poll while its file is missing", async () => {
    const path = "/virtual/codex/rollout.jsonl";
    const watch = fakeWatch();
    const tail = new FileTail(path, { watch: { idleMs: IDLE, hotMs: HOT, warmupMs: WARMUP, deps: watch.deps } });
    const listener = vi.fn();
    tail.subscribe(listener);
    try {
      await advance(WARMUP + HOT);
      expect(tail.pollIntervalMs).toBe(FAST);
      expect(listener).not.toHaveBeenCalled();
      files.set(path, { ino: 7n, size: 1n });
      await advance(FAST);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      tail.close();
    }
  });

  it("the Pi transcript reader uses the same watcher-health poll", async () => {
    const path = "/virtual/pi/session.jsonl";
    files.set(path, { ino: 3n, size: 5n });
    const watch = fakeWatch();
    const reader = openPiTranscript(
      { path, nativeSessionKey: path },
      { watch: { idleMs: IDLE, hotMs: HOT, warmupMs: WARMUP, deps: watch.deps } },
    );
    const listener = vi.fn();
    const unsubscribe = reader.subscribe(listener);
    try {
      expect(watch.watchers[0]!.dir).toBe("/virtual/pi");
      await advance(WARMUP);
      listener.mockClear();
      // Relaxed: a full hot window passes with at most two idle polls and no notifications for an unchanged file.
      await advance(HOT, IDLE);
      expect(listener).not.toHaveBeenCalled();
      watch.watchers[0]!.listener("rename", "session.jsonl");
      expect(listener).toHaveBeenCalledTimes(1);
      watch.watchers[0]!.listener("rename", "other.jsonl");
      expect(listener).toHaveBeenCalledTimes(1);
      files.set(path, { ino: 4n, size: 5n });
      await advance(FAST);
      // Announced by the event above, so the replaced inode is not counted as a missed event.
      expect(watch.watchers).toHaveLength(1);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      reader.close();
    }
    expect(watch.watchers[0]!.closed).toBe(true);
  });
});
