import { execFile } from "node:child_process";
import { mkdtemp, writeFile, appendFile, rm, rename, open, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { FileTail } from "../server/file-tail.js";

const execFileAsync = promisify(execFile);

const roots: string[] = [];
const tails: FileTail[] = [];
afterEach(async () => {
  for (const tail of tails.splice(0)) tail.close();
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-"));
  roots.push(root);
  const path = join(root, "session.jsonl");
  const tail = new FileTail(path, { pollMs: 20 });
  tails.push(tail);
  return { root, path, tail };
}

it("waits for a missing transcript and preserves partial UTF-8 records across appends", async () => {
  const { path, tail } = await setup();
  expect(await tail.snapshot()).toEqual({ lines: [], exists: false });
  const row = Buffer.from('{"text":"é"}\n');
  const split = row.indexOf(Buffer.from("é")) + 1;
  await writeFile(path, row.subarray(0, split));
  expect((await tail.snapshot()).lines).toEqual([]);
  await appendFile(path, row.subarray(split));
  expect((await tail.snapshot()).lines).toEqual(['{"text":"é"}']);
  await appendFile(path, '{"next":true}\n{"partial":');
  expect((await tail.snapshot()).lines).toEqual(['{"text":"é"}', '{"next":true}']);
  await appendFile(path, '1}\n');
  expect((await tail.snapshot()).lines).toEqual(['{"text":"é"}', '{"next":true}', '{"partial":1}']);
});

it("re-reads equal-size title rewrites even when messages also append", async () => {
  const { path, tail } = await setup();
  await writeFile(path, 'old title\nmessage\n');
  const before = await tail.snapshot();
  const file = await open(path, "r+");
  await file.write('new title\n', 0, "utf8");
  await file.close();
  await appendFile(path, 'reply\n');
  expect((await tail.snapshot()).lines).toEqual(['new title', 'message', 'reply']);
  expect(before.lines).toEqual(['old title', 'message']);
  const rewrite = await open(path, "r+");
  await rewrite.write('end title\n', 0, "utf8");
  await rewrite.close();
  expect((await tail.snapshot()).lines).toEqual(['end title', 'message', 'reply']);
});

it("drops stale records after truncation, inode replacement, and deletion", async () => {
  const { root, path, tail } = await setup();
  await writeFile(path, 'header\nold\ntrailing\n');
  await tail.snapshot();
  await writeFile(path, 'header\n');
  expect((await tail.snapshot()).lines).toEqual(['header']);
  const replacement = join(root, "replacement");
  await writeFile(replacement, 'header\nnew\n');
  await rename(replacement, path);
  expect((await tail.snapshot()).lines).toEqual(['header', 'new']);
  await rm(path);
  expect(await tail.snapshot()).toEqual({ lines: [], exists: false });
  await writeFile(path, 'created\n');
  expect((await tail.snapshot()).lines).toEqual(['created']);
});

it("serializes simultaneous snapshots without duplicate lines", async () => {
  const { path, tail } = await setup();
  const row = "x".repeat(80_000);
  await writeFile(path, `${row}\nlast\n`);
  const snapshots = await Promise.all([tail.snapshot(), tail.snapshot(), tail.snapshot()]);
  for (const snapshot of snapshots) expect(snapshot.lines).toEqual([row, "last"]);
});

it("polls a missing parent, observes late creation, and stops notifications on close", async () => {
  const { root } = await setup();
  const parent = join(root, "late");
  const path = join(parent, "session");
  const tail = new FileTail(path, { pollMs: 20 });
  tails.push(tail);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const notify = vi.fn();
  tail.subscribe(notify);
  await mkdir(parent);
  await writeFile(path, 'ready\n');
  vi.advanceTimersByTime(20);
  expect(notify).toHaveBeenCalled();
  expect((await tail.snapshot()).lines).toEqual(['ready']);
  tail.close();
  notify.mockClear();
  await appendFile(path, 'later\n');
  vi.advanceTimersByTime(60);
  expect(notify).not.toHaveBeenCalled();
  await expect(tail.snapshot()).rejects.toThrow("closed");
});

it("rejects symlinks, directories, and FIFOs without blocking and recovers if replaced by a regular file", async () => {
  const { root, path, tail } = await setup();
  const outside = join(root, "outside.jsonl");
  await writeFile(outside, '{"secret":true}\n');

  // Symlink is rejected as unsafe.
  await symlink(outside, path);
  const symSnap = await tail.snapshot();
  expect(symSnap.exists).toBe(true);
  expect(symSnap.unusable).toBe("unsafe");
  expect(symSnap.lines).toEqual([]);

  // Directory is rejected as unsafe.
  await rm(path);
  await mkdir(path);
  const dirSnap = await tail.snapshot();
  expect(dirSnap.exists).toBe(true);
  expect(dirSnap.unusable).toBe("unsafe");
  expect(dirSnap.lines).toEqual([]);

  // FIFO (named pipe) is rejected immediately without hanging on open().
  await rm(path, { recursive: true });
  await execFileAsync("mkfifo", [path]);
  const fifoSnap = await tail.snapshot();
  expect(fifoSnap.exists).toBe(true);
  expect(fifoSnap.unusable).toBe("unsafe");
  expect(fifoSnap.lines).toEqual([]);

  // Replacing with a regular file recovers cleanly.
  await rm(path);
  await writeFile(path, '{"recovered":true}\n');
  const okSnap = await tail.snapshot();
  expect(okSnap.exists).toBe(true);
  expect(okSnap.unusable).toBeUndefined();
  expect(okSnap.lines).toEqual(['{"recovered":true}']);
});

it("enforces maxBytes, maxLineBytes (complete and partial), and maxLines caps and recovers after truncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-caps-"));
  roots.push(root);

  // 1. File size exceeding maxBytes
  const bytesPath = join(root, "bytes.jsonl");
  const bytesTail = new FileTail(bytesPath, { pollMs: 20, maxBytes: 128 });
  tails.push(bytesTail);
  await writeFile(bytesPath, "x".repeat(200) + "\n");
  const overBytes = await bytesTail.snapshot();
  expect(overBytes.exists).toBe(true);
  expect(overBytes.unusable).toBe("oversized");
  expect(overBytes.lines).toEqual([]);

  // Truncating below maxBytes recovers cleanly.
  await writeFile(bytesPath, "small\n");
  const smallSnap = await bytesTail.snapshot();
  expect(smallSnap.unusable).toBeUndefined();
  expect(smallSnap.lines).toEqual(["small"]);

  // 2. Single complete line exceeding maxLineBytes
  const linePath = join(root, "line.jsonl");
  const lineTail = new FileTail(linePath, { pollMs: 20, maxBytes: 4096, maxLineBytes: 32 });
  tails.push(lineTail);
  await writeFile(linePath, "ok\n" + "a".repeat(33) + "\n");
  expect((await lineTail.snapshot()).unusable).toBe("oversized");

  // Exact boundary (32 bytes) succeeds.
  await writeFile(linePath, "ok\n" + "a".repeat(32) + "\n");
  const exactLine = await lineTail.snapshot();
  expect(exactLine.unusable).toBeUndefined();
  expect(exactLine.lines).toEqual(["ok", "a".repeat(32)]);

  // 3. Partial trailing line exceeding maxLineBytes across incremental appends
  const partialPath = join(root, "partial.jsonl");
  const partialTail = new FileTail(partialPath, { pollMs: 20, maxBytes: 4096, maxLineBytes: 20 });
  tails.push(partialTail);
  await writeFile(partialPath, "first\n" + "p".repeat(15));
  expect((await partialTail.snapshot()).lines).toEqual(["first"]);
  await appendFile(partialPath, "p".repeat(6)); // partial is now 21 bytes > 20
  expect((await partialTail.snapshot()).unusable).toBe("oversized");
  // Even after appending a newline, the oversized line remains unusable (not silently skipped).
  await appendFile(partialPath, "\n");
  expect((await partialTail.snapshot()).unusable).toBe("oversized");

  // 4. Line count exceeding maxLines
  const countPath = join(root, "count.jsonl");
  const countTail = new FileTail(countPath, { pollMs: 20, maxLines: 3 });
  tails.push(countTail);
  await writeFile(countPath, "l1\nl2\nl3\n");
  expect((await countTail.snapshot()).lines).toEqual(["l1", "l2", "l3"]);
  await appendFile(countPath, "l4\n");
  expect((await countTail.snapshot()).unusable).toBe("oversized");
  // Further appends stay oversized; an in-place rewrite with a different first line is read afresh.
  await appendFile(countPath, "l5\n");
  expect((await countTail.snapshot()).unusable).toBe("oversized");
  await writeFile(countPath, "a-new-first-line\n");
  const rewritten = await countTail.snapshot();
  expect(rewritten.unusable).toBeUndefined();
  expect(rewritten.lines).toEqual(["a-new-first-line"]);
});

it("does not re-read an over-line-count file from the start on every append", async () => {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-sticky-"));
  roots.push(root);
  const path = join(root, "count.jsonl");
  const tail = new FileTail(path, { pollMs: 20, maxLines: 3 });
  tails.push(tail);
  await writeFile(path, "l1\nl2\nl3\nl4\n");
  expect((await tail.snapshot()).unusable).toBe("oversized");
  const fsPromises = await import("node:fs/promises");
  const handle = await fsPromises.open(path, "r");
  const proto = Object.getPrototypeOf(handle) as { read: (...args: unknown[]) => Promise<{ bytesRead: number }> };
  await handle.close();
  const readSpy = vi.spyOn(proto, "read");
  try {
    await appendFile(path, "l5\n");
    expect((await tail.snapshot()).unusable).toBe("oversized");
    // Only the first-line comparison is read, not the whole file.
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect((readSpy.mock.calls[0]![0] as Buffer).length).toBe(3);
  } finally {
    readSpy.mockRestore();
  }
});
