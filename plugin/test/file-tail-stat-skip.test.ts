import { appendFile, mkdtemp, open as realOpen, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const counts = vi.hoisted(() => ({ open: 0, stat: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      counts.open++;
      return actual.open(...args);
    }) as typeof actual.open,
    stat: (async (...args: Parameters<typeof actual.stat>) => {
      counts.stat++;
      return actual.stat(...args);
    }) as typeof actual.stat,
  };
});

const { FileTail } = await import("../server/file-tail.js");

const roots: string[] = [];
const tails: InstanceType<typeof FileTail>[] = [];

afterEach(async () => {
  for (const tail of tails.splice(0)) tail.close();
  vi.useRealTimers();
  counts.open = 0;
  counts.stat = 0;
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-skip-"));
  roots.push(root);
  const path = join(root, "session.jsonl");
  const tail = new FileTail(path, { pollMs: 50 });
  tails.push(tail);
  return { root, path, tail };
}

describe("FileTail stat-based skip and stat-gated polling (#18-1, #18-3)", () => {
  it("skips open() and array shallow copy when dev/ino/size/mtime/ctime are unchanged past the racy window", async () => {
    const { path, tail } = await setup();
    await writeFile(path, "header\nline-1\nline-2\n");
    const past = new Date(Date.now() - 60_000);
    await utimes(path, past, past);

    counts.open = 0;
    counts.stat = 0;
    const first = await tail.snapshot();
    expect(first.lines).toEqual(["header", "line-1", "line-2"]);
    expect(counts.open).toBe(1);

    counts.open = 0;
    counts.stat = 0;
    const second = await tail.snapshot();
    const third = await tail.snapshot();
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(second.lines).toBe(first.lines);
    expect(counts.open).toBe(0);
    expect(counts.stat).toBe(2);
  });

  it("verifies header during the racy window, then stops opening once the window elapses", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { path, tail } = await setup();
    await writeFile(path, "old title\nbody\n");

    counts.open = 0;
    const s1 = await tail.snapshot();
    expect(s1.lines).toEqual(["old title", "body"]);
    expect(counts.open).toBe(1);

    // Still inside the 2s racy window: re-opens to guard against same-tick equal-size rewrites,
    // but returns the cached snapshot without copying lines when unchanged.
    counts.open = 0;
    const s2 = await tail.snapshot();
    expect(s2).toBe(s1);
    expect(counts.open).toBe(1);

    // Advance past the 2s racy window: one verification read clears cachedRacy, after which open() is skipped.
    vi.advanceTimersByTime(3_000);
    counts.open = 0;
    const s3 = await tail.snapshot();
    expect(s3).toBe(s1);
    expect(counts.open).toBe(1);

    counts.open = 0;
    const s4 = await tail.snapshot();
    expect(s4).toBe(s1);
    expect(counts.open).toBe(0);
  });

  it("re-reads on append, truncation (including to 0 bytes), inode rotation (even with identical size+mtime), mtime/ctime rewrite, and deletion/recreation", async () => {
    const { root, path, tail } = await setup();
    const past = new Date(Date.now() - 60_000);
    await writeFile(path, "header\nline-1\n");
    await utimes(path, past, past);

    const s0 = await tail.snapshot();
    expect(s0.lines).toEqual(["header", "line-1"]);

    // 1. Append (size increases)
    await appendFile(path, "line-2\n");
    await utimes(path, past, past);
    counts.open = 0;
    const s1 = await tail.snapshot();
    expect(s1).not.toBe(s0);
    expect(s1.lines).toEqual(["header", "line-1", "line-2"]);
    expect(s0.lines).toEqual(["header", "line-1"]);
    expect(counts.open).toBe(1);

    // 2. Truncation to smaller non-empty content
    await writeFile(path, "header\n");
    await utimes(path, past, past);
    counts.open = 0;
    const s2 = await tail.snapshot();
    expect(s2.lines).toEqual(["header"]);
    expect(counts.open).toBe(1);

    // 3. Truncation to 0 bytes
    await writeFile(path, "");
    await utimes(path, past, past);
    counts.open = 0;
    const s3 = await tail.snapshot();
    expect(s3.exists).toBe(true);
    expect(s3.lines).toEqual([]);
    expect(counts.open).toBe(1);

    // 4. Write content and stabilize stat
    await writeFile(path, "alpha\nbeta!\n");
    await utimes(path, past, past);
    const s4 = await tail.snapshot();
    expect(s4.lines).toEqual(["alpha", "beta!"]);

    // 5. Same-size in-place rewrite after racy window (mtime/ctime change)
    const fh = await realOpen(path, "r+");
    try {
      await fh.write("gamma\nbeta!\n", 0, "utf8");
    } finally {
      await fh.close();
    }
    counts.open = 0;
    const s5 = await tail.snapshot();
    expect(s5.lines).toEqual(["gamma", "beta!"]);
    expect(counts.open).toBe(1);

    // Stabilize mtime in the past again
    await utimes(path, past, past);
    const s5b = await tail.snapshot();
    expect(s5b.lines).toEqual(["gamma", "beta!"]);

    // 6. Inode replacement (rotation) with exact same size and exact same mtime
    const replacement = join(root, "rotated.jsonl");
    await writeFile(replacement, "delta\nbeta!\n");
    await utimes(replacement, past, past);
    await rename(replacement, path);
    counts.open = 0;
    const s6 = await tail.snapshot();
    expect(s6.lines).toEqual(["delta", "beta!"]);
    expect(counts.open).toBe(1);

    // 7. Deletion -> cached missing snapshot without open() on repeated missing snapshots
    await rm(path);
    counts.open = 0;
    const missing1 = await tail.snapshot();
    expect(missing1).toEqual({ lines: [], exists: false });
    expect(counts.open).toBe(0);
    const missing2 = await tail.snapshot();
    expect(missing2).toBe(missing1);
    expect(counts.open).toBe(0);

    // 8. Recreation
    await writeFile(path, "reborn\n");
    counts.open = 0;
    const s7 = await tail.snapshot();
    expect(s7.lines).toEqual(["reborn"]);
    expect(counts.open).toBe(1);
  });

  it("does not fire spurious poll notifications when fs.watch is active and stat has not changed", async () => {
    const { path, tail } = await setup();
    await writeFile(path, "initial\n");
    const past = new Date(Date.now() - 60_000);
    await utimes(path, past, past);
    await tail.snapshot();

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const listener = vi.fn();
    const unsubscribe = tail.subscribe(listener);
    try {
      // macOS FSEvents can replay the setup writes above shortly after the directory watcher starts. Let any such
      // replay land (only the poll interval is faked, so this is real time) before asserting the poll stays silent.
      if (process.platform === "darwin") await new Promise((resolve) => setTimeout(resolve, 1000));
      listener.mockClear();
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(listener).not.toHaveBeenCalled();

      // Modifying the file triggers notification (via fs.watch or stat poll).
      await appendFile(path, "appended\n");
      await vi.advanceTimersByTimeAsync(50);
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    } finally {
      unsubscribe();
    }
  });
});
