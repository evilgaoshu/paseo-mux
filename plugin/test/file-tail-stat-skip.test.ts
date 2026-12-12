import { appendFile, mkdtemp, open as realOpen, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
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
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      counts.stat++;
      return actual.lstat(...args);
    }) as typeof actual.lstat,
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
  it("skips open() and consumer callbacks when dev/ino/size/mtime/ctime are unchanged past the racy window", async () => {
    const { path, tail } = await setup();
    await writeFile(path, "header\nline-1\nline-2\n");
    const past = new Date(Date.now() - 60_000);
    await utimes(path, past, past);

    counts.open = 0;
    counts.stat = 0;
    const first = await tail.readDelta();
    expect(first.lines).toEqual(["header", "line-1", "line-2"]);
    expect(first.reset).toBe(true);
    expect(first.unchanged).toBe(false);
    expect(counts.open).toBe(1);

    counts.open = 0;
    counts.stat = 0;
    const onReset = vi.fn();
    const onLines = vi.fn();
    const second = await tail.read({ onReset, onLines });
    const third = await tail.read({ onReset, onLines });
    expect(second.unchanged).toBe(true);
    expect(second.reset).toBe(false);
    expect(second.newLineCount).toBe(0);
    expect(second.lineCount).toBe(3);
    expect(second.generation).toBe(first.generation);
    expect(third).toBe(second);
    expect(onReset).not.toHaveBeenCalled();
    expect(onLines).not.toHaveBeenCalled();
    expect(counts.open).toBe(0);
    expect(counts.stat).toBe(2);
  });

  it("verifies header during the racy window, then stops opening once the window elapses", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { path, tail } = await setup();
    await writeFile(path, "old title\nbody\n");

    counts.open = 0;
    const s1 = await tail.readDelta();
    expect(s1.lines).toEqual(["old title", "body"]);
    expect(counts.open).toBe(1);

    // Still inside the 2s racy window: re-opens to guard against same-tick equal-size rewrites,
    // but returns the cached unchanged result without delivering lines when unchanged.
    counts.open = 0;
    const onLines = vi.fn();
    const s2 = await tail.read({ onLines });
    expect(s2.unchanged).toBe(true);
    expect(s2.generation).toBe(s1.generation);
    expect(onLines).not.toHaveBeenCalled();
    expect(counts.open).toBe(1);

    // Advance past the 2s racy window: one verification read clears cachedRacy, after which open() is skipped.
    vi.advanceTimersByTime(3_000);
    counts.open = 0;
    const s3 = await tail.read({ onLines });
    expect(s3).toBe(s2);
    expect(counts.open).toBe(1);

    counts.open = 0;
    const s4 = await tail.read({ onLines });
    expect(s4).toBe(s2);
    expect(onLines).not.toHaveBeenCalled();
    expect(counts.open).toBe(0);
  });

  it("re-reads on append (delta only), truncation (including to 0 bytes), inode rotation (even with identical size+mtime), mtime/ctime rewrite, and deletion/recreation", async () => {
    const { root, path, tail } = await setup();
    const past = new Date(Date.now() - 60_000);
    await writeFile(path, "header\nline-1\n");
    await utimes(path, past, past);

    const s0 = await tail.readDelta();
    expect(s0.lines).toEqual(["header", "line-1"]);
    expect(s0.reset).toBe(true);

    // 1. Append (size increases) -> delivers ONLY newly appended line
    await appendFile(path, "line-2\n");
    await utimes(path, past, past);
    counts.open = 0;
    const s1 = await tail.readDelta();
    expect(s1.reset).toBe(false);
    expect(s1.unchanged).toBe(false);
    expect(s1.generation).toBe(s0.generation);
    expect(s1.startLineIndex).toBe(2);
    expect(s1.lineCount).toBe(3);
    expect(s1.lines).toEqual(["line-2"]);
    expect(s0.lines).toEqual(["header", "line-1"]);
    expect(counts.open).toBe(1);

    // 2. Truncation to smaller non-empty content
    await writeFile(path, "header\n");
    await utimes(path, past, past);
    counts.open = 0;
    const s2 = await tail.readDelta();
    expect(s2.reset).toBe(true);
    expect(s2.lines).toEqual(["header"]);
    expect(counts.open).toBe(1);

    // 3. Truncation to 0 bytes
    await writeFile(path, "");
    await utimes(path, past, past);
    counts.open = 0;
    const s3 = await tail.readDelta();
    expect(s3.exists).toBe(true);
    expect(s3.reset).toBe(true);
    expect(s3.lines).toEqual([]);
    expect(counts.open).toBe(1);

    // 4. Write content and stabilize stat
    await writeFile(path, "alpha\nbeta!\n");
    await utimes(path, past, past);
    const s4 = await tail.readDelta();
    expect(s4.lines).toEqual(["alpha", "beta!"]);

    // 5. Same-size in-place rewrite after racy window (mtime/ctime change)
    const fh = await realOpen(path, "r+");
    try {
      await fh.write("gamma\nbeta!\n", 0, "utf8");
    } finally {
      await fh.close();
    }
    counts.open = 0;
    const s5 = await tail.readDelta();
    expect(s5.reset).toBe(true);
    expect(s5.lines).toEqual(["gamma", "beta!"]);
    expect(counts.open).toBe(1);

    // Stabilize mtime in the past again
    await utimes(path, past, past);
    const s5b = await tail.readDelta();
    expect(s5b.lines).toEqual(["gamma", "beta!"]);

    // 6. Inode replacement (rotation) with exact same size and exact same mtime
    const replacement = join(root, "rotated.jsonl");
    await writeFile(replacement, "delta\nbeta!\n");
    await utimes(replacement, past, past);
    await rename(replacement, path);
    counts.open = 0;
    const s6 = await tail.readDelta();
    expect(s6.reset).toBe(true);
    expect(s6.lines).toEqual(["delta", "beta!"]);
    expect(counts.open).toBe(1);

    // 7. Deletion -> cached missing result without open() on repeated missing reads
    await rm(path);
    counts.open = 0;
    const missing1 = await tail.read();
    expect(missing1).toMatchObject({ exists: false, lineCount: 0, reset: true, unchanged: false });
    expect(counts.open).toBe(0);
    const missing2 = await tail.read();
    const missing3 = await tail.read();
    expect(missing2).toMatchObject({ exists: false, lineCount: 0, reset: false, unchanged: true, generation: missing1.generation });
    expect(missing3).toBe(missing2);
    expect(counts.open).toBe(0);

    // 8. Recreation
    await writeFile(path, "reborn\n");
    counts.open = 0;
    const s7 = await tail.readDelta();
    expect(s7.reset).toBe(true);
    expect(s7.lines).toEqual(["reborn"]);
    expect(counts.open).toBe(1);
  });

  it("does not fire spurious poll notifications when fs.watch is active and stat has not changed", async () => {
    const { path, tail } = await setup();
    await writeFile(path, "initial\n");
    const past = new Date(Date.now() - 60_000);
    await utimes(path, past, past);
    await tail.read();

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

  it("caches unusable oversized and symlinked files without re-opening or spin-notifying", async () => {
    const root = await mkdtemp(join(tmpdir(), "mux-file-tail-unusable-skip-"));
    roots.push(root);
    const past = new Date(Date.now() - 60_000);

    // 1. Oversized file (> maxBytes) never opens at all and caches unchanged result.
    const bigPath = join(root, "big.jsonl");
    await writeFile(bigPath, "a".repeat(2048) + "\n");
    await utimes(bigPath, past, past);
    const bigTail = new FileTail(bigPath, { pollMs: 50, maxBytes: 1024 });
    tails.push(bigTail);

    counts.open = 0;
    const u1 = await bigTail.read();
    const u2 = await bigTail.read();
    const u3 = await bigTail.read();
    expect(u1.unusable).toBe("oversized");
    expect(u2.unusable).toBe("oversized");
    expect(u2.unchanged).toBe(true);
    expect(u3).toBe(u2);
    expect(counts.open).toBe(0);

    // 2. Symlink never opens and caches its unsafe result.
    const targetPath = join(root, "target.jsonl");
    await writeFile(targetPath, "ok\n");
    const linkPath = join(root, "link.jsonl");
    await symlink(targetPath, linkPath);
    const linkTail = new FileTail(linkPath, { pollMs: 50 });
    tails.push(linkTail);

    counts.open = 0;
    const s1 = await linkTail.read();
    const s2 = await linkTail.read();
    const s3 = await linkTail.read();
    expect(s1.unusable).toBe("unsafe");
    expect(s2.unusable).toBe("unsafe");
    expect(s2.unchanged).toBe(true);
    expect(s3).toBe(s2);
    expect(counts.open).toBe(0);
  });

  it("updates cached stat and preserves stat-skip when pollStatAndNotify observes an oversized file growing before read()", async () => {
    const root = await mkdtemp(join(tmpdir(), "mux-file-tail-oversized-poll-"));
    roots.push(root);
    const path = join(root, "over-lines.jsonl");
    const nowSec = Math.floor(Date.now() / 1000) * 1000;
    const t1 = new Date(nowSec - 120_000);
    const t2 = new Date(nowSec - 60_000);
    await writeFile(path, "l1\nl2\nl3\nl4\n");
    await utimes(path, t1, t1);

    const tail = new FileTail(path, { pollMs: 50, maxLines: 3 });
    tails.push(tail);

    const r1 = await tail.read();
    expect(r1.unusable).toBe("oversized");
    expect(r1.updatedAt).toBe(t1.toISOString());

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const listener = vi.fn();
    const unsubscribe = tail.subscribe(listener);
    try {
      // Grow the already-oversized file with a newer (still past-racy-window) mtime, then let pollStatAndNotify
      // observe the new stat key BEFORE calling read().
      await appendFile(path, "l5\n");
      await utimes(path, t2, t2);
      await vi.advanceTimersByTimeAsync(50);
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());

      counts.open = 0;
      const r2 = await tail.read();
      expect(r2.unusable).toBe("oversized");
      expect(r2.unchanged).toBe(false);
      expect(r2.updatedAt).toBe(t2.toISOString());
      expect(counts.open).toBe(1);

      // Subsequent idle reads must skip open() because committed stat fields were updated to t2 / new size.
      counts.open = 0;
      const r3 = await tail.read();
      const r4 = await tail.read();
      expect(r3.unusable).toBe("oversized");
      expect(r3.unchanged).toBe(true);
      expect(r3.updatedAt).toBe(t2.toISOString());
      expect(r4).toBe(r3);
      expect(counts.open).toBe(0);
    } finally {
      unsubscribe();
    }
  });
});
