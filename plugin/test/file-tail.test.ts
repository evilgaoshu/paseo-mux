import { execFile } from "node:child_process";
import { mkdtemp, writeFile, appendFile, rm, rename, open, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_MAX_LINE_BYTES, FileTail, type FileTailResetEvent } from "../server/file-tail.js";
import { openJsonlTranscript, type IncrementalJsonlParser } from "../server/harness/jsonl-tail.js";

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

it("waits for a missing transcript, delivers only new lines on append, and preserves partial UTF-8 records", async () => {
  const { path, tail } = await setup();
  const missing = await tail.readDelta();
  expect(missing).toMatchObject({ exists: false, lines: [], lineCount: 0, newLineCount: 0, reset: true, unchanged: false });

  const row = Buffer.from('{"text":"é"}\n');
  const split = row.indexOf(Buffer.from("é")) + 1;
  await writeFile(path, row.subarray(0, split));
  const d0 = await tail.readDelta();
  expect(d0).toMatchObject({ exists: true, lines: [], lineCount: 0, newLineCount: 0, reset: true, unchanged: false });

  await appendFile(path, row.subarray(split));
  const d1 = await tail.readDelta();
  expect(d1).toMatchObject({
    exists: true,
    lines: ['{"text":"é"}'],
    startLineIndex: 0,
    lineCount: 1,
    newLineCount: 1,
    reset: false,
    unchanged: false,
    generation: d0.generation,
  });

  await appendFile(path, '{"next":true}\n{"partial":');
  const d2 = await tail.readDelta();
  expect(d2).toMatchObject({
    lines: ['{"next":true}'],
    startLineIndex: 1,
    lineCount: 2,
    newLineCount: 1,
    reset: false,
    generation: d0.generation,
  });

  await appendFile(path, '1}\n');
  const d3 = await tail.readDelta();
  expect(d3).toMatchObject({
    lines: ['{"partial":1}'],
    startLineIndex: 2,
    lineCount: 3,
    newLineCount: 1,
    reset: false,
    generation: d0.generation,
  });
});

it("re-reads equal-size title rewrites even when messages also append", async () => {
  const { path, tail } = await setup();
  await writeFile(path, "old title\nmessage\n");
  const before = await tail.readDelta();
  expect(before.lines).toEqual(["old title", "message"]);
  expect(before.reset).toBe(true);

  const file = await open(path, "r+");
  await file.write("new title\n", 0, "utf8");
  await file.close();
  await appendFile(path, "reply\n");
  const afterRewriteAndAppend = await tail.readDelta();
  expect(afterRewriteAndAppend.reset).toBe(true);
  expect(afterRewriteAndAppend.generation).toBeGreaterThan(before.generation);
  expect(afterRewriteAndAppend.lines).toEqual(["new title", "message", "reply"]);
  expect(before.lines).toEqual(["old title", "message"]);

  const rewrite = await open(path, "r+");
  await rewrite.write("end title\n", 0, "utf8");
  await rewrite.close();
  const afterSecondRewrite = await tail.readDelta();
  expect(afterSecondRewrite.reset).toBe(true);
  expect(afterSecondRewrite.generation).toBeGreaterThan(afterRewriteAndAppend.generation);
  expect(afterSecondRewrite.lines).toEqual(["end title", "message", "reply"]);
});

it("drops stale records after truncation, inode replacement, and deletion", async () => {
  const { root, path, tail } = await setup();
  await writeFile(path, "header\nold\ntrailing\n");
  const initial = await tail.readDelta();
  expect(initial.lines).toEqual(["header", "old", "trailing"]);

  await writeFile(path, "header\n");
  const truncated = await tail.readDelta();
  expect(truncated.reset).toBe(true);
  expect(truncated.lines).toEqual(["header"]);

  const replacement = join(root, "replacement");
  await writeFile(replacement, "header\nnew\n");
  await rename(replacement, path);
  const rotated = await tail.readDelta();
  expect(rotated.reset).toBe(true);
  expect(rotated.lines).toEqual(["header", "new"]);

  await rm(path);
  const deleted = await tail.readDelta();
  expect(deleted).toMatchObject({ exists: false, lines: [], lineCount: 0, reset: true });

  await writeFile(path, "created\n");
  const recreated = await tail.readDelta();
  expect(recreated.reset).toBe(true);
  expect(recreated.lines).toEqual(["created"]);
});

it("serializes simultaneous reads without duplicate lines", async () => {
  const { path, tail } = await setup();
  const row = "x".repeat(80_000);
  await writeFile(path, `${row}\nlast\n`);
  const [first, second, third] = await Promise.all([tail.readDelta(), tail.readDelta(), tail.readDelta()]);
  expect(first).toMatchObject({ reset: true, unchanged: false, lineCount: 2, newLineCount: 2, lines: [row, "last"] });
  expect(second).toMatchObject({ reset: false, unchanged: true, lineCount: 2, newLineCount: 0, lines: [] });
  expect(third).toMatchObject({ reset: false, unchanged: true, lineCount: 2, newLineCount: 0, lines: [] });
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
  await writeFile(path, "ready\n");
  await vi.advanceTimersByTimeAsync(20);
  await vi.waitFor(() => expect(notify).toHaveBeenCalled());
  expect((await tail.readDelta()).lines).toEqual(["ready"]);
  tail.close();
  notify.mockClear();
  await appendFile(path, "later\n");
  await vi.advanceTimersByTimeAsync(60);
  expect(notify).not.toHaveBeenCalled();
  await expect(tail.read()).rejects.toThrow("closed");
});

it("rejects symlinks, directories, and FIFOs without blocking and recovers if replaced by a regular file", async () => {
  const { root, path, tail } = await setup();
  const outside = join(root, "outside.jsonl");
  await writeFile(outside, '{"secret":true}\n');

  // Symlink is rejected as unsafe.
  await symlink(outside, path);
  const symSnap = await tail.readDelta();
  expect(symSnap.exists).toBe(true);
  expect(symSnap.unusable).toBe("unsafe");
  expect(symSnap.lines).toEqual([]);

  // Directory is rejected as unsafe.
  await rm(path);
  await mkdir(path);
  const dirSnap = await tail.readDelta();
  expect(dirSnap.exists).toBe(true);
  expect(dirSnap.unusable).toBe("unsafe");
  expect(dirSnap.lines).toEqual([]);

  // FIFO (named pipe) is rejected immediately without hanging on open().
  await rm(path, { recursive: true });
  await execFileAsync("mkfifo", [path]);
  const fifoSnap = await tail.readDelta();
  expect(fifoSnap.exists).toBe(true);
  expect(fifoSnap.unusable).toBe("unsafe");
  expect(fifoSnap.lines).toEqual([]);

  // Replacing with a regular file recovers cleanly.
  await rm(path);
  await writeFile(path, '{"recovered":true}\n');
  const okSnap = await tail.readDelta();
  expect(okSnap.exists).toBe(true);
  expect(okSnap.unusable).toBeUndefined();
  expect(okSnap.lines).toEqual(['{"recovered":true}']);
});

it("enforces maxBytes, maxLineBytes (complete, partial, and default 4 MiB), and maxLines caps and recovers after truncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-caps-"));
  roots.push(root);

  // 1. Optional file size cap (maxBytes)
  const bytesPath = join(root, "bytes.jsonl");
  const bytesTail = new FileTail(bytesPath, { pollMs: 20, maxBytes: 128 });
  tails.push(bytesTail);
  await writeFile(bytesPath, "x".repeat(200) + "\n");
  const overBytes = await bytesTail.readDelta();
  expect(overBytes.exists).toBe(true);
  expect(overBytes.unusable).toBe("oversized");
  expect(overBytes.lines).toEqual([]);

  // Truncating below maxBytes recovers cleanly.
  await writeFile(bytesPath, "small\n");
  const smallSnap = await bytesTail.readDelta();
  expect(smallSnap.unusable).toBeUndefined();
  expect(smallSnap.lines).toEqual(["small"]);

  // 2. Single complete line exceeding maxLineBytes
  const linePath = join(root, "line.jsonl");
  const lineTail = new FileTail(linePath, { pollMs: 20, maxBytes: 4096, maxLineBytes: 32 });
  tails.push(lineTail);
  await writeFile(linePath, "ok\n" + "a".repeat(33) + "\n");
  expect((await lineTail.readDelta()).unusable).toBe("oversized");

  // Exact boundary (32 bytes) succeeds.
  await writeFile(linePath, "ok\n" + "a".repeat(32) + "\n");
  const exactLine = await lineTail.readDelta();
  expect(exactLine.unusable).toBeUndefined();
  expect(exactLine.lines).toEqual(["ok", "a".repeat(32)]);

  // 3. Default maxLineBytes (4 MiB) is still enforced even when maxBytes/maxLines are unlimited.
  const defaultLinePath = join(root, "default-line-cap.jsonl");
  const defaultLineTail = new FileTail(defaultLinePath, { pollMs: 20 });
  tails.push(defaultLineTail);
  await writeFile(defaultLinePath, "ok\n" + "z".repeat(DEFAULT_MAX_LINE_BYTES + 1) + "\n");
  expect((await defaultLineTail.readDelta()).unusable).toBe("oversized");

  // 4. Partial trailing line exceeding maxLineBytes across incremental appends
  const partialPath = join(root, "partial.jsonl");
  const partialTail = new FileTail(partialPath, { pollMs: 20, maxBytes: 4096, maxLineBytes: 20 });
  tails.push(partialTail);
  await writeFile(partialPath, "first\n" + "p".repeat(15));
  expect((await partialTail.readDelta()).lines).toEqual(["first"]);
  await appendFile(partialPath, "p".repeat(6)); // partial is now 21 bytes > 20
  expect((await partialTail.readDelta()).unusable).toBe("oversized");
  // Even after appending a newline, the oversized line remains unusable (not silently skipped).
  await appendFile(partialPath, "\n");
  expect((await partialTail.readDelta()).unusable).toBe("oversized");

  // 5. Optional line count cap (maxLines)
  const countPath = join(root, "count.jsonl");
  const countTail = new FileTail(countPath, { pollMs: 20, maxLines: 3 });
  tails.push(countTail);
  await writeFile(countPath, "l1\nl2\nl3\n");
  expect((await countTail.readDelta()).lines).toEqual(["l1", "l2", "l3"]);
  await appendFile(countPath, "l4\n");
  expect((await countTail.readDelta()).unusable).toBe("oversized");
  // Further appends stay oversized; an in-place rewrite with a different first line is read afresh.
  await appendFile(countPath, "l5\n");
  expect((await countTail.readDelta()).unusable).toBe("oversized");
  await writeFile(countPath, "a-new-first-line\n");
  const rewritten = await countTail.readDelta();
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
  expect((await tail.read()).unusable).toBe("oversized");
  const fsPromises = await import("node:fs/promises");
  const handle = await fsPromises.open(path, "r");
  const proto = Object.getPrototypeOf(handle) as { read: (...args: unknown[]) => Promise<{ bytesRead: number }> };
  await handle.close();
  const readSpy = vi.spyOn(proto, "read");
  try {
    await appendFile(path, "l5\n");
    expect((await tail.read()).unusable).toBe("oversized");
    // Only the first-line comparison is read, not the whole file.
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect((readSpy.mock.calls[0]![0] as Buffer).length).toBe(3);
  } finally {
    readSpy.mockRestore();
  }
});

it("supports progressive catch-up via maxBytesPerRead and detects mid-catch-up truncation", async () => {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-budget-"));
  roots.push(root);
  const path = join(root, "budget.jsonl");
  const allLines = Array.from({ length: 40 }, (_, i) => `line-${String(i).padStart(3, "0")}-${"x".repeat(40)}`);
  await writeFile(path, `${allLines.join("\n")}\n`);

  const tail = new FileTail(path, { pollMs: 20, maxBytesPerRead: 512 });
  tails.push(tail);

  const collected: string[] = [];
  let firstGen: number | undefined;
  let reads = 0;
  let hasMore = true;
  while (hasMore) {
    const delta = await tail.readDelta();
    reads++;
    if (firstGen === undefined) {
      firstGen = delta.generation;
      expect(delta.reset).toBe(true);
    } else {
      expect(delta.reset).toBe(false);
      expect(delta.generation).toBe(firstGen);
    }
    expect(delta.startLineIndex).toBe(collected.length);
    collected.push(...delta.lines);
    hasMore = delta.hasMore;
  }
  expect(reads).toBeGreaterThan(2);
  expect(collected).toEqual(allLines);

  // Subsequent read with no change returns unchanged: true.
  const idle = await tail.readDelta();
  expect(idle).toMatchObject({ unchanged: true, hasMore: false, lines: [], lineCount: allLines.length });

  // Mid-catch-up truncation detection: start a fresh tail, read one slice, then truncate to a size still > offset.
  const tail2 = new FileTail(path, { pollMs: 20, maxBytesPerRead: 200 });
  tails.push(tail2);
  const slice1 = await tail2.readDelta();
  expect(slice1.hasMore).toBe(true);
  expect(slice1.reset).toBe(true);

  const truncatedLines = allLines.slice(0, 12); // ~600 bytes: > 200 byte offset, but < original ~2000 byte fileSize
  await writeFile(path, `${truncatedLines.join("\n")}\n`);

  const afterTrunc: string[] = [];
  const slice2 = await tail2.readDelta();
  expect(slice2.reset).toBe(true);
  expect(slice2.generation).toBeGreaterThan(slice1.generation);
  afterTrunc.push(...slice2.lines);
  let more = slice2.hasMore;
  while (more) {
    const next = await tail2.readDelta();
    expect(next.reset).toBe(false);
    expect(next.generation).toBe(slice2.generation);
    afterTrunc.push(...next.lines);
    more = next.hasMore;
  }
  expect(afterTrunc).toEqual(truncatedLines);
});

it("recovers cleanly from a consumer throw in onLines or a mid-read AbortSignal without losing lines", async () => {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-recover-"));
  roots.push(root);
  const path = join(root, "multi-chunk.jsonl");
  // > 128 KiB so FileTail reads multiple 64 KiB chunks.
  const lines = Array.from({ length: 200 }, (_, i) => `row-${i}-${"a".repeat(900)}`);
  await writeFile(path, `${lines.join("\n")}\n`);

  // 1. Consumer throws on the second chunk batch.
  const tail1 = new FileTail(path, { pollMs: 20 });
  tails.push(tail1);
  let batchCalls = 0;
  await expect(
    tail1.read({
      onLines() {
        batchCalls++;
        if (batchCalls === 2) throw new Error("consumer boom");
      },
    }),
  ).rejects.toThrow("consumer boom");

  const recovered1 = await tail1.readDelta();
  expect(recovered1.reset).toBe(true);
  expect(recovered1.lines).toEqual(lines);
  expect(recovered1.lineCount).toBe(lines.length);

  // 2. AbortSignal aborts mid-read after chunk 1 has been delivered.
  const tail2 = new FileTail(path, { pollMs: 20 });
  tails.push(tail2);
  const controller = new AbortController();
  const partialEvents: FileTailResetEvent[] = [];
  let abortedAfterFirstChunk = false;
  await expect(
    tail2.read(
      {
        onReset(event) {
          partialEvents.push(event);
        },
        onLines() {
          if (!abortedAfterFirstChunk) {
            abortedAfterFirstChunk = true;
            controller.abort(new Error("mid-read abort"));
          }
        },
      },
      controller.signal,
    ),
  ).rejects.toThrow("mid-read abort");
  expect(partialEvents).toHaveLength(1);

  // Next read cleanly resyncs from offset 0 without losing any lines.
  const recovered2 = await tail2.readDelta();
  expect(recovered2.reset).toBe(true);
  expect(recovered2.lines).toEqual(lines);
  expect(recovered2.lineCount).toBe(lines.length);
});

it("streams a >= 200 MB JSONL file with bounded heap in both FileTail and incremental openJsonlTranscript", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "mux-file-tail-200mb-"));
  roots.push(root);
  const path = join(root, "huge.jsonl");

  // Write >= 200 MiB (> 64 MiB DEFAULT_MAX_FILE_BYTES and > 50,000 DEFAULT_MAX_JSONL_LINES) in ~1 MiB chunks.
  const totalLines = 53_500;
  const padding = "p".repeat(3950);
  const chunkLines = 256;
  const fh = await open(path, "w");
  let bytesWritten = 0;
  try {
    for (let start = 0; start < totalLines; start += chunkLines) {
      const end = Math.min(totalLines, start + chunkLines);
      let chunk = "";
      for (let i = start; i < end; i++) {
        chunk += `{"id":${i},"p":"${padding}"}\n`;
      }
      const buf = Buffer.from(chunk, "utf8");
      await fh.write(buf);
      bytesWritten += buf.length;
    }
  } finally {
    await fh.close();
  }
  expect(bytesWritten).toBeGreaterThanOrEqual(200 * 1024 * 1024);

  // 1. Stream through FileTail.read(consumer) directly.
  const tail = new FileTail(path, { pollMs: 60_000 });
  tails.push(tail);
  let seenLines = 0;
  let lastLine = "";
  let resetCount = 0;
  const tailHeapBefore = process.memoryUsage().heapUsed;
  const tailResult = await tail.read({
    onReset() {
      resetCount++;
      seenLines = 0;
      lastLine = "";
    },
    onLines(batch, startLineIndex) {
      expect(startLineIndex).toBe(seenLines);
      seenLines += batch.length;
      lastLine = batch.at(-1) ?? "";
    },
  });
  const tailHeapDelta = process.memoryUsage().heapUsed - tailHeapBefore;
  expect(tailResult.exists).toBe(true);
  expect(tailResult.unusable).toBeUndefined();
  expect(tailResult.reset).toBe(true);
  expect(tailResult.lineCount).toBe(totalLines);
  expect(tailResult.newLineCount).toBe(totalLines);
  expect(resetCount).toBe(1);
  expect(seenLines).toBe(totalLines);
  expect(JSON.parse(lastLine)).toMatchObject({ id: totalLines - 1 });
  expect(tailHeapDelta).toBeLessThan(80 * 1024 * 1024);

  // Subsequent small append delivers ONLY the newly appended lines with reset: false and constant generation.
  const appendedLines: string[] = [];
  let appendStart = -1;
  await appendFile(path, `{"id":${totalLines},"p":"tail-1"}\n{"id":${totalLines + 1},"p":"tail-2"}\n`);
  const appendResult = await tail.read({
    onReset() {
      resetCount++;
    },
    onLines(batch, startLineIndex) {
      if (appendStart === -1) appendStart = startLineIndex;
      appendedLines.push(...batch);
    },
  });
  expect(appendResult.reset).toBe(false);
  expect(appendResult.generation).toBe(tailResult.generation);
  expect(appendResult.newLineCount).toBe(2);
  expect(appendResult.lineCount).toBe(totalLines + 2);
  expect(resetCount).toBe(1);
  expect(appendStart).toBe(totalLines);
  expect(appendedLines).toEqual([
    `{"id":${totalLines},"p":"tail-1"}`,
    `{"id":${totalLines + 1},"p":"tail-2"}`,
  ]);
  tail.close();

  // 2. Stream the same >= 200 MB file through incremental openJsonlTranscript with bounded state.
  interface BoundedState {
    count: number;
    lastId: number;
    lastPayloadLen: number;
  }
  const boundedParser: IncrementalJsonlParser<BoundedState> = {
    createState: () => ({ count: 0, lastId: -1, lastPayloadLen: 0 }),
    fold(state, batch) {
      for (const raw of batch) {
        const rec = JSON.parse(raw) as { id: number; p: string };
        state.count++;
        state.lastId = rec.id;
        state.lastPayloadLen = rec.p.length;
      }
    },
    chainGeneration: () => 0,
    toSnapshot(state, { updatedAt }) {
      const head = state.lastId >= 0 ? `id:${state.lastId}` : null;
      return {
        items: head ? [{ id: head, type: "assistant_message", text: `count=${state.count}` }] : [],
        timestamps: {},
        updatedAt,
        chainHead: head,
        chainIds: head ? [head] : [],
        turnState: "idle",
      };
    },
  };

  const reader = openJsonlTranscript({ path, incremental: boundedParser, pollMs: 60_000 });
  try {
    const readerHeapBefore = process.memoryUsage().heapUsed;
    const snap1 = await reader.snapshot();
    const readerHeapDelta = process.memoryUsage().heapUsed - readerHeapBefore;
    expect(snap1.unreadable).toBeUndefined();
    expect(snap1.turnState).toBe("idle");
    expect(snap1.chainHead).toBe(`id:${totalLines + 1}`);
    expect(snap1.items).toEqual([{ id: `id:${totalLines + 1}`, type: "assistant_message", text: `count=${totalLines + 2}` }]);
    expect(readerHeapDelta).toBeLessThan(80 * 1024 * 1024);

    // Append one more line -> incremental fold only touches the new line.
    await appendFile(path, `{"id":${totalLines + 2},"p":"tail-3"}\n`);
    const snap2 = await reader.snapshot();
    expect(snap2.unreadable).toBeUndefined();
    expect(snap2.chainHead).toBe(`id:${totalLines + 2}`);
    expect(snap2.items).toEqual([{ id: `id:${totalLines + 2}`, type: "assistant_message", text: `count=${totalLines + 3}` }]);
  } finally {
    reader.close();
  }
});

it("retries cleanly instead of emitting a torn empty reset when a concurrent O_TRUNC rewrite causes shortRead, and rejects with EAGAIN if shortRead persists", async () => {
  const { path, tail } = await setup();
  const initialLines = ['{"step":0,"role":"user","text":"hi"}', '{"step":1,"role":"assistant","text":"ok"}'];
  const rewrittenLines = [
    ...initialLines,
    '{"step":2,"role":"user","text":"hi"}',
    '{"step":3,"role":"assistant","text":"ok"}',
  ];
  await writeFile(path, `${initialLines.join("\n")}\n`);
  const d1 = await tail.readDelta();
  expect(d1.lines).toEqual(initialLines);

  const probe = await open(path, "r");
  const proto = Object.getPrototypeOf(probe) as {
    read: (buffer: Buffer, offset?: number, length?: number, position?: number | null) => Promise<{ bytesRead: number; buffer: Buffer }>;
  };
  await probe.close();

  // 1. Simulate O_TRUNC landing right between fstat() and file.read() on attempt 1, then rewrite completing before retry.
  let injectedShortRead = false;
  const origRead = proto.read;
  const readSpy = vi.spyOn(proto, "read").mockImplementation(async function (this: unknown, buffer, offset, length, position) {
    if (!injectedShortRead) {
      injectedShortRead = true;
      await writeFile(path, `${rewrittenLines.join("\n")}\n`);
      return { bytesRead: 0, buffer };
    }
    return origRead.call(this, buffer, offset, length, position);
  });
  try {
    let resetCalls = 0;
    const delivered: string[] = [];
    const res = await tail.read({
      onReset() {
        resetCalls++;
      },
      onLines(batch) {
        delivered.push(...batch);
      },
    });
    expect(injectedShortRead).toBe(true);
    expect(resetCalls).toBe(0);
    expect(res.reset).toBe(false);
    expect(res.lineCount).toBe(4);
    expect(delivered).toEqual(rewrittenLines.slice(2));
  } finally {
    readSpy.mockRestore();
  }

  // 2. Persistent shortRead across all retries must fail with EAGAIN instead of returning a fabricated empty reset.
  const alwaysShortSpy = vi.spyOn(proto, "read").mockImplementation(async (buffer) => ({ bytesRead: 0, buffer }));
  try {
    await expect(tail.read()).rejects.toMatchObject({ code: "EAGAIN" });
  } finally {
    alwaysShortSpy.mockRestore();
  }
});
