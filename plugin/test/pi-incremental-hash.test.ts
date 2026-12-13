import { appendFile, mkdtemp, open, readFile, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PiTranscriptSnapshot } from "../server/harness/pi/transcript-reader.js";

const hashCounts = vi.hoisted(() => ({ sha256: 0 }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    createHash: ((algorithm: string, options?: Parameters<typeof actual.createHash>[1]) => {
      if (algorithm === "sha256") hashCounts.sha256++;
      return actual.createHash(algorithm, options);
    }) as typeof actual.createHash,
  };
});

const { openPiTranscript } = await import("../server/harness/pi/transcript-reader.js");

const dirs: string[] = [];
async function sandbox() {
  const root = await realpath(new URL("../node_modules/", import.meta.url));
  const dir = await mkdtemp(join(root, "pi-inc-hash-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  hashCounts.sha256 = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function comparablePiSnapshot(snap: PiTranscriptSnapshot): Record<string, unknown> {
  const { extendsPrevious: _fn, ...rest } = snap;
  return rest;
}

function makePiHeader(id = "pi-inc-session"): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T09:00:00.000Z",
    cwd: "/workspace/example",
  });
}

function makePiMessage(id: string, parentId: string | null, role: "user" | "assistant", text: string): string {
  if (role === "user") {
    return JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: "2026-01-01T09:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T09:00:02.000Z",
    message: {
      role: "assistant",
      provider: "example",
      model: "plain-chat",
      stopReason: "stop",
      content: [{ type: "text", text }],
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    },
  });
}

describe("Pi incremental read and SHA-256 hashing (#18-4)", () => {
  it("hashes only newly appended entries on append and reads only incremental bytes without full-file Buffer.alloc", async () => {
    const dir = await sandbox();
    const path = join(dir, "session.jsonl");
    const lines: string[] = [makePiHeader()];
    let prevId: string | null = null;
    for (let i = 0; i < 40; i++) {
      const id = `e-${i}`;
      lines.push(makePiMessage(id, prevId, i % 2 === 0 ? "user" : "assistant", `Message number ${i} ${"x".repeat(200)}`));
      prevId = id;
    }
    await writeFile(path, `${lines.join("\n")}\n`);

    // Spy on FileHandle.prototype.read to verify bounded reads and incremental offset reads.
    const probe = await open(path, "r");
    const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<{ bytesRead: number }> };
    await probe.close();
    const readSpy = vi.spyOn(proto, "read");

    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      // 1. Initial load: hashes the 40 entries once.
      hashCounts.sha256 = 0;
      const s0 = await reader.snapshot();
      expect(s0.chainIds).toHaveLength(40);
      expect(hashCounts.sha256).toBe(40);

      // 2. Append 2 new entries (plus a partial torn trailing line) -> hashes ONLY the 2 new entries!
      const e40 = makePiMessage("e-40", prevId, "user", "Appended prompt");
      const e41 = makePiMessage("e-41", "e-40", "assistant", "Appended answer");
      const e42 = makePiMessage("e-42", "e-41", "user", "Split across appends");
      const splitAt = Math.floor(e42.length / 2);

      readSpy.mockClear();
      hashCounts.sha256 = 0;
      await appendFile(path, `${e40}\n${e41}\n${e42.slice(0, splitAt)}`);
      const s1 = await reader.snapshot();
      expect(s1.chainIds).toHaveLength(42);
      expect(s1.extendsPrevious(s0)).toBe(true);
      expect(hashCounts.sha256).toBe(2);
      // Total bytes read on append should be small (header + 64B tail + appended bytes), NOT the whole ~12 KB file.
      const appendBytesRead = readSpy.mock.calls.reduce((sum, call) => sum + ((call[2] as number) ?? 0), 0);
      expect(appendBytesRead).toBeLessThan(2048);

      // 3. Finish the partial trailing line -> hashes ONLY the 1 newly completed entry!
      hashCounts.sha256 = 0;
      await appendFile(path, `${e42.slice(splitAt)}\n`);
      const s2 = await reader.snapshot();
      expect(s2.chainIds).toHaveLength(43);
      expect(s2.extendsPrevious(s1)).toBe(true);
      expect(hashCounts.sha256).toBe(1);

      // Verify exact equivalence against a brand-new full-parse reader.
      const fresh = openPiTranscript({ path, nativeSessionKey: path });
      try {
        const full = await fresh.snapshot();
        expect(comparablePiSnapshot(s2)).toEqual(comparablePiSnapshot(full));
      } finally {
        fresh.close();
      }
    } finally {
      readSpy.mockRestore();
      reader.close();
    }
  });

  it("serializes overlapping snapshots so concurrent appends never stage the same entries twice", async () => {
    const dir = await sandbox();
    const path = join(dir, "concurrent.jsonl");
    const lines = [makePiHeader("pi-concurrent"), makePiMessage("c-0", null, "user", "First")];
    await writeFile(path, `${lines.join("\n")}\n`);

    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      await reader.snapshot();
      // A large append spans many bounded 64 KiB reads, so both snapshots start reading from the same offset.
      const appended: string[] = [];
      const ids = ["c-0"];
      for (let i = 1; i <= 2000; i++) {
        appended.push(makePiMessage(`c-${i}`, `c-${i - 1}`, i % 2 ? "assistant" : "user", `Entry ${i} ${"y".repeat(300)}`));
        ids.push(`c-${i}`);
      }
      await appendFile(path, `${appended.join("\n")}\n`);
      const [a, b] = await Promise.all([reader.snapshot(), reader.snapshot()]);
      expect(a.turnState).not.toBe("unknown");
      expect(b.turnState).not.toBe("unknown");
      expect(a.chainIds).toEqual(ids);
      expect(b.chainIds).toEqual(ids);

      await appendFile(path, `${makePiMessage("c-2001", "c-2000", "user", "Tail")}\n`);
      const next = await reader.snapshot();
      expect(next.chainIds).toEqual([...ids, "c-2001"]);
      expect(next.extendsPrevious(b)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("avoids re-hashing on live-leaf switch when file is unchanged outside the racy window", async () => {
    const dir = await sandbox();
    const path = join(dir, "tree.jsonl");
    const fixtureText = await readFile(new URL("./fixtures/pi/idle-tree.jsonl", import.meta.url), "utf8");
    await writeFile(path, fixtureText);
    const past = new Date(Date.now() - 60_000);
    await utimes(path, past, past);

    let leaf: string | undefined;
    const reader = openPiTranscript({ path, nativeSessionKey: path }, { liveLeaf: () => leaf });
    try {
      hashCounts.sha256 = 0;
      const s0 = await reader.snapshot();
      expect(hashCounts.sha256).toBeGreaterThan(0);

      // Switch live leaf without modifying the file: 0 hashes!
      hashCounts.sha256 = 0;
      leaf = "00000004";
      const s1 = await reader.snapshot();
      expect(hashCounts.sha256).toBe(0);
      expect(s1.chainHead).toBe("00000004");
      expect(s1.extendsPrevious(s0)).toBe(false);
    } finally {
      reader.close();
    }
  });

  it("falls back to full re-read/re-hash on truncation, inode rotation, and header mismatch with full-parse parity", async () => {
    const dir = await sandbox();
    const path = join(dir, "reset.jsonl");
    const header = makePiHeader("s-reset");
    const e1 = makePiMessage("e-1", null, "user", "First");
    const e2 = makePiMessage("e-2", "e-1", "assistant", "Second");
    const e3 = makePiMessage("e-3", "e-2", "user", "Third");
    await writeFile(path, `${header}\n${e1}\n${e2}\n${e3}\n`);

    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      hashCounts.sha256 = 0;
      const s0 = await reader.snapshot();
      expect(hashCounts.sha256).toBe(3);

      // 1. Truncation -> full re-read/re-hash of remaining 1 entry
      hashCounts.sha256 = 0;
      await writeFile(path, `${header}\n${e1}\n`);
      const sTrunc = await reader.snapshot();
      expect(hashCounts.sha256).toBe(1);
      expect(sTrunc.chainIds).toEqual(["e-1"]);
      expect(sTrunc.extendsPrevious(s0)).toBe(false);

      // 2. Rotation (inode replacement via rename) -> full re-read/re-hash
      const rotatedPath = join(dir, "rotated.jsonl");
      const e2New = makePiMessage("e-2-rot", "e-1", "assistant", "Rotated answer");
      await writeFile(rotatedPath, `${header}\n${e1}\n${e2New}\n`);
      await rename(rotatedPath, path);
      hashCounts.sha256 = 0;
      const sRot = await reader.snapshot();
      expect(hashCounts.sha256).toBe(2);
      expect(sRot.chainIds).toEqual(["e-1", "e-2-rot"]);
      expect(sRot.extendsPrevious(sTrunc)).toBe(false);

      // 3. Header rewrite + append (larger file, same inode, different header) -> full re-read/re-hash
      const newHeader = makePiHeader("s-other");
      const e3New = makePiMessage("e-3-new", "e-2-rot", "user", "After header change");
      await writeFile(path, `${newHeader}\n${e1}\n${e2New}\n${e3New}\n`);
      hashCounts.sha256 = 0;
      const sHdr = await reader.snapshot();
      expect(hashCounts.sha256).toBe(3);
      expect(sHdr.chainIds).toEqual(["e-1", "e-2-rot", "e-3-new"]);
      expect(sHdr.extendsPrevious(sRot)).toBe(false);

      // Parity against fresh full parse
      const fresh = openPiTranscript({ path, nativeSessionKey: path });
      try {
        const full = await fresh.snapshot();
        expect(comparablePiSnapshot(sHdr)).toEqual(comparablePiSnapshot(full));
      } finally {
        fresh.close();
      }
    } finally {
      reader.close();
    }
  });

  it("matches full parse across real Pi fixtures fed incrementally line-by-line and bounds read buffers to <= 64 KiB", async () => {
    const dir = await sandbox();
    for (const fixtureName of ["plain-chat", "thinking-tools", "title-clearing", "cache-usage", "custom-control"]) {
      const text = await readFile(new URL(`./fixtures/pi/${fixtureName}.jsonl`, import.meta.url), "utf8");
      const fixtureLines = text.trimEnd().split("\n");
      const filePath = join(dir, `${fixtureName}.jsonl`);
      await writeFile(filePath, `${fixtureLines[0]}\n`);
      const reader = openPiTranscript({ path: filePath, nativeSessionKey: filePath });
      try {
        let last = await reader.snapshot();
        for (let i = 1; i < fixtureLines.length; i++) {
          await appendFile(filePath, `${fixtureLines[i]}\n`);
          last = await reader.snapshot();
        }
        const fresh = openPiTranscript({ path: filePath, nativeSessionKey: filePath });
        try {
          const full = await fresh.snapshot();
          expect(comparablePiSnapshot(last), fixtureName).toEqual(comparablePiSnapshot(full));
        } finally {
          fresh.close();
        }
      } finally {
        reader.close();
      }
    }

    // Large transcript (> 128 KiB): verify read buffer never exceeds 64 KiB and 50 appends hash strictly O(N).
    const bigPath = join(dir, "large.jsonl");
    const initEntries = 500;
    const appendEntries = 50;
    const initLines: string[] = [makePiHeader("pi-large")];
    let prevId: string | null = null;
    for (let i = 0; i < initEntries; i++) {
      const id = `b-${i}`;
      initLines.push(makePiMessage(id, prevId, i % 2 === 0 ? "user" : "assistant", `Large entry ${i}: ${"a".repeat(260)}`));
      prevId = id;
    }
    await writeFile(bigPath, `${initLines.join("\n")}\n`);

    const probe = await open(bigPath, "r");
    const proto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<{ bytesRead: number }> };
    await probe.close();
    const readSpy = vi.spyOn(proto, "read");

    const bigReader = openPiTranscript({ path: bigPath, nativeSessionKey: bigPath });
    try {
      hashCounts.sha256 = 0;
      let prev = await bigReader.snapshot();
      expect(hashCounts.sha256).toBe(initEntries);

      for (let k = 0; k < appendEntries; k++) {
        const id = `b-${initEntries + k}`;
        const line = makePiMessage(id, prevId, k % 2 === 0 ? "user" : "assistant", `Append ${k}`);
        prevId = id;
        await appendFile(bigPath, `${line}\n`);
        const next = await bigReader.snapshot();
        expect(next.extendsPrevious(prev)).toBe(true);
        prev = next;
      }

      // Strictly O(N): 500 initial + 50 appended = 550 hashes total (instead of quadratic ~26,275).
      expect(hashCounts.sha256).toBe(initEntries + appendEntries);
      // Every FileHandle.read() buffer must stay bounded <= 64 KiB (no full-file Buffer.alloc(size)).
      for (const call of readSpy.mock.calls) {
        const buf = call[0] as Buffer;
        expect(buf.length).toBeLessThanOrEqual(64 * 1024);
      }
    } finally {
      readSpy.mockRestore();
      bigReader.close();
    }
  });
});
