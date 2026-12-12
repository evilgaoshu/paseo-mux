import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGY_LSOF_CACHE_TTL_MS,
  AGY_LSOF_MISS_TTL_MS,
  AgyLsofCache,
  agyBrainRoot,
  agyDataDir,
  agyTranscriptCandidates,
  clearAgyLsofCache,
  extractAgyConversationIdFromPath,
  normalizeAgyTranscriptPath,
  parseLsofNameLines,
  readAgyPidSessionId,
  resolveAgyTranscriptPath,
  sanitizeAgySessionId,
} from "../server/harness/agy/paths.js";
import { agyAdapter, agyResumeArgs, openAgyTranscript } from "../server/harness/agy/adapter.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await realpath(await mkdtemp(join(tmpdir(), "agy-paths-test-")));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("agy path helpers", () => {
  it("resolves default and AGY_DATA_DIR roots with tilde expansion", () => {
    expect(agyDataDir({ home: "/home/alice", env: {} })).toBe("/home/alice/.gemini/antigravity-cli");
    expect(agyBrainRoot({ home: "/home/alice", env: {} })).toBe("/home/alice/.gemini/antigravity-cli/brain");
    expect(agyDataDir({ home: "/home/alice", env: { AGY_DATA_DIR: "~/custom-agy" } })).toBe("/home/alice/custom-agy");
    expect(agyBrainRoot({ home: "/home/alice", env: { AGY_DATA_DIR: "/var/lib/agy" } })).toBe("/var/lib/agy/brain");
  });

  it("validates conversation IDs against path traversal and CLI flag injection", () => {
    expect(sanitizeAgySessionId("7bfcb033-b3c5-4803-afea-69af80aba7d3")).toBe("7bfcb033-b3c5-4803-afea-69af80aba7d3");
    expect(sanitizeAgySessionId("conv_123.abc")).toBe("conv_123.abc");
    for (const bad of ["", " ", "..", ".", "../secret", "a/b", "a\\b", "-flag", "--conversation", "id\0null", "a..b", " leading"]) {
      expect(sanitizeAgySessionId(bad)).toBeNull();
      expect(agyTranscriptCandidates(bad, { home: tempDir, env: {} })).toBeNull();
    }
  });

  it("prefers transcript_full.jsonl over transcript.jsonl and falls back cleanly", async () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const ctx = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", id, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    const compactPath = join(logsDir, "transcript.jsonl");

    // Before creation: requireExists=true returns null (for lazy polling), requireExists=false returns fullPath.
    expect(await resolveAgyTranscriptPath({ kind: "id", value: id }, ctx, { requireExists: true })).toBeNull();
    expect(await resolveAgyTranscriptPath({ kind: "id", value: id }, ctx, { requireExists: false })).toBe(fullPath);

    // Only compact exists -> falls back to transcript.jsonl.
    await mkdir(logsDir, { recursive: true });
    await writeFile(compactPath, '{"step_index":0,"type":"USER_INPUT","content":"hi"}\n');
    expect(await resolveAgyTranscriptPath({ kind: "id", value: id }, ctx, { requireExists: true })).toBe(compactPath);

    // Both exist -> always prefers transcript_full.jsonl.
    await writeFile(fullPath, '{"step_index":0,"type":"USER_INPUT","content":"hi"}\n');
    expect(await resolveAgyTranscriptPath({ kind: "id", value: id }, ctx, { requireExists: true })).toBe(fullPath);
  });

  it("handles kind: path refs inside session roots, upgrades transcript.jsonl to sibling transcript_full.jsonl, and rejects outside paths", async () => {
    const id = "22222222-3333-4444-5555-666666666666";
    const ctx = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", id, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    const compactPath = join(logsDir, "transcript.jsonl");
    await mkdir(logsDir, { recursive: true });
    await writeFile(compactPath, "{}\n");

    expect(await resolveAgyTranscriptPath({ kind: "path", value: compactPath }, ctx, { requireExists: true })).toBe(compactPath);
    expect(await agyAdapter.resolveTranscript({ kind: "path", value: compactPath }, ctx)).toMatchObject({
      path: compactPath,
      nativeSessionKey: compactPath,
    });
    await writeFile(fullPath, "{}\n");
    expect(await resolveAgyTranscriptPath({ kind: "path", value: compactPath }, ctx, { requireExists: true })).toBe(fullPath);
    expect(await agyAdapter.resolveTranscript({ kind: "path", value: compactPath }, ctx)).toMatchObject({
      path: fullPath,
      // The key stays the reported path so item ids don't change when the full sibling appears.
      nativeSessionKey: compactPath,
      agyRef: { kind: "path", value: compactPath },
    });

    // Rejects files outside session roots (including when ctx doesn't authorize tempDir).
    const outsidePath = join(tempDir, "outside.jsonl");
    await writeFile(outsidePath, "{}\n");
    expect(await resolveAgyTranscriptPath({ kind: "path", value: outsidePath }, ctx, { requireExists: true })).toBeNull();
    expect(await resolveAgyTranscriptPath({ kind: "path", value: outsidePath }, ctx, { requireExists: false })).toBeNull();
    expect(await agyAdapter.resolveTranscript({ kind: "path", value: outsidePath }, ctx)).toBeNull();
    expect(await resolveAgyTranscriptPath({ kind: "path", value: compactPath }, { home: tempDir, env: {} }, { requireExists: true })).toBeNull();

    // Rejects symlinked ancestor directory escaping brain root (both requireExists true and false).
    const escapeDir = join(tempDir, "escape");
    await mkdir(escapeDir, { recursive: true });
    await writeFile(join(escapeDir, "stolen.jsonl"), "{}\n");
    await symlink(escapeDir, join(tempDir, "brain", "link-out"));
    expect(
      await resolveAgyTranscriptPath({ kind: "path", value: join(tempDir, "brain", "link-out", "stolen.jsonl") }, ctx, { requireExists: true }),
    ).toBeNull();
    expect(
      await resolveAgyTranscriptPath({ kind: "path", value: join(tempDir, "brain", "link-out", "future.jsonl") }, ctx, { requireExists: false }),
    ).toBeNull();
    expect(
      await agyAdapter.resolveTranscript({ kind: "path", value: join(tempDir, "brain", "link-out", "stolen.jsonl") }, ctx),
    ).toBeNull();

    // Rejects relative or non-jsonl paths.
    expect(normalizeAgyTranscriptPath("relative/transcript.jsonl")).toBeNull();
    expect(normalizeAgyTranscriptPath("/tmp/not-jsonl.txt")).toBeNull();
  });

  it("re-resolves a path ref under a symlinked data dir when the reader opens it", async () => {
    const id = "44444444-5555-6666-7777-888888888888";
    const realData = join(tempDir, "real-data");
    const linkData = join(tempDir, "link-data");
    await mkdir(join(realData, "brain", id, ".system_generated", "logs"), { recursive: true });
    await symlink(realData, linkData);
    const ctx = { home: tempDir, env: { AGY_DATA_DIR: linkData } };
    const reported = join(linkData, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    await writeFile(reported, '{"step_index":0,"type":"USER_INPUT","content":"hi"}\n');
    const locator = await agyAdapter.resolveTranscript({ kind: "path", value: reported }, ctx);
    expect(locator).toMatchObject({ nativeSessionKey: reported, agyRef: { kind: "path", value: reported } });
    const reader = openAgyTranscript(locator!, { pollMs: 20 });
    try {
      const snapshot = await reader.snapshot();
      expect(snapshot.items.length).toBeGreaterThan(0);
    } finally {
      reader.close();
    }
  });

  it("builds safe --conversation resume args and rejects unsafe refs", () => {
    const id = "33333333-4444-5555-6666-777777777777";
    expect(agyResumeArgs({ kind: "id", value: id })).toEqual(["--conversation", id]);

    const fullPath = join(tempDir, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
    expect(extractAgyConversationIdFromPath(fullPath)).toBe(id);
    expect(agyResumeArgs({ kind: "path", value: fullPath })).toEqual(["--conversation", id]);

    expect(() => agyResumeArgs({ kind: "id", value: "../escape" })).toThrow();
    expect(() => agyResumeArgs({ kind: "id", value: "--evil" })).toThrow();
    expect(() => agyResumeArgs({ kind: "path", value: "/tmp/unrelated.jsonl" })).toThrow();
  });

  it("rejects '..' traversal segments in path refs and rejects symlinked transcript files", async () => {
    expect(normalizeAgyTranscriptPath("/tmp/brain/id/../secret.jsonl")).toBeNull();
    expect(normalizeAgyTranscriptPath("/tmp/../etc/transcript.jsonl")).toBeNull();
    expect(await resolveAgyTranscriptPath({ kind: "path", value: `${tempDir}/a/../b.jsonl` }, {}, { requireExists: false })).toBeNull();

    const id = "88888888-9999-aaaa-bbbb-cccccccccccc";
    const ctx = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", id, ".system_generated", "logs");
    const outsideTarget = join(tempDir, "outside.jsonl");
    const fullLink = join(logsDir, "transcript_full.jsonl");
    const compactPath = join(logsDir, "transcript.jsonl");
    await mkdir(logsDir, { recursive: true });
    await writeFile(outsideTarget, '{"step_index":0,"type":"USER_INPUT","content":"secret"}\n');
    await symlink(outsideTarget, fullLink);

    // Symlinked transcript_full.jsonl is rejected; with no regular fallback, returns null.
    expect(await resolveAgyTranscriptPath({ kind: "id", value: id }, ctx, { requireExists: true })).toBeNull();
    expect(await resolveAgyTranscriptPath({ kind: "path", value: fullLink }, ctx, { requireExists: true })).toBeNull();

    // When a regular transcript.jsonl exists beside a symlinked transcript_full.jsonl, falls back to the regular file.
    await writeFile(compactPath, '{"step_index":0,"type":"USER_INPUT","content":"ok"}\n');
    expect(await resolveAgyTranscriptPath({ kind: "id", value: id }, ctx, { requireExists: true })).toBe(compactPath);
    expect(await resolveAgyTranscriptPath({ kind: "path", value: compactPath }, ctx, { requireExists: true })).toBe(compactPath);
  });

  it("reads active agy conversation ID from /proc/<pid>/fd presence/<uuid>.lock and ignores deleted/foreign/unsafe FDs", async () => {
    const procRoot = join(tempDir, "proc");
    const dataDir = join(tempDir, "agy-data");
    const presenceDir = join(dataDir, "presence");
    const fdDir = join(procRoot, "893877", "fd");
    await mkdir(presenceDir, { recursive: true });
    await mkdir(fdDir, { recursive: true });

    const liveId = "11111111-2222-4333-8444-555555555555";
    const lockPath = join(presenceDir, `${liveId}.lock`);
    await writeFile(lockPath, "");

    // Foreign, deleted, non-lock, nested, and unsafe-id targets must all be ignored.
    await symlink("/dev/pts/3", join(fdDir, "0"));
    await symlink(join(tempDir, "other-dir", "presence", "11111111-1111-1111-1111-111111111111.lock"), join(fdDir, "10"));
    await symlink(`${join(presenceDir, "22222222-2222-2222-2222-222222222222.lock")} (deleted)`, join(fdDir, "11"));
    await symlink(join(presenceDir, "nested", "33333333-3333-3333-3333-333333333333.lock"), join(fdDir, "12"));
    await symlink(join(presenceDir, "-evil-flag.lock"), join(fdDir, "13"));
    await symlink(join(presenceDir, "not-a-lock.txt"), join(fdDir, "14"));
    await symlink(lockPath, join(fdDir, "81"));

    const ctx = { home: tempDir, env: { AGY_DATA_DIR: dataDir }, procRoot };
    expect(await readAgyPidSessionId(893877, ctx)).toBe(liveId);

    // Invalid PIDs or missing /proc/<pid>/fd return null cleanly.
    expect(await readAgyPidSessionId(0, ctx)).toBeNull();
    expect(await readAgyPidSessionId(-5, ctx)).toBeNull();
    expect(await readAgyPidSessionId(999999, ctx)).toBeNull();
  });

  it("picks the newest conversation by transcript/lock mtime when multiple live presence locks exist", async () => {
    const procRoot = join(tempDir, "proc-multi");
    const dataDir = join(tempDir, "agy-multi");
    const presenceDir = join(dataDir, "presence");
    const fdDir = join(procRoot, "424242", "fd");
    await mkdir(presenceDir, { recursive: true });
    await mkdir(fdDir, { recursive: true });

    const olderId = "aaaa1111-1111-1111-1111-111111111111";
    const newerId = "bbbb2222-2222-2222-2222-222222222222";
    const olderLock = join(presenceDir, `${olderId}.lock`);
    const newerLock = join(presenceDir, `${newerId}.lock`);
    await writeFile(olderLock, "");
    await writeFile(newerLock, "");
    await symlink(olderLock, join(fdDir, "50"));
    await symlink(newerLock, join(fdDir, "51"));

    const olderLogs = join(dataDir, "brain", olderId, ".system_generated", "logs");
    const newerLogs = join(dataDir, "brain", newerId, ".system_generated", "logs");
    await mkdir(olderLogs, { recursive: true });
    await mkdir(newerLogs, { recursive: true });
    const olderTranscript = join(olderLogs, "transcript_full.jsonl");
    const newerTranscript = join(newerLogs, "transcript_full.jsonl");
    await writeFile(olderTranscript, "{}\n");
    await writeFile(newerTranscript, "{}\n");
    await utimes(olderTranscript, new Date("2026-12-06T01:00:00Z"), new Date("2026-12-06T01:00:00Z"));
    await utimes(newerTranscript, new Date("2026-12-06T02:00:00Z"), new Date("2026-12-06T02:00:00Z"));

    const ctx = { home: tempDir, env: { AGY_DATA_DIR: dataDir }, procRoot };
    expect(await readAgyPidSessionId(424242, ctx)).toBe(newerId);
  });

  it("parses lsof -Fn output and resolves presence locks on macOS via listOpenFiles", async () => {
    const dataDir = join(tempDir, "agy-macos");
    const presenceDir = join(dataDir, "presence");
    await mkdir(presenceDir, { recursive: true });
    const liveId = "5465ff8e-d099-4fda-83be-1e3f762a2a66";
    const lockPath = join(presenceDir, `${liveId}.lock`);
    await writeFile(lockPath, "");

    const lsofOut = [
      "p54703",
      "fcwd",
      "n/Users/alice/repo",
      "f42",
      `n${presenceDir}`,
      "f142",
      `n${lockPath}`,
      "",
    ].join("\n");
    const parsed = parseLsofNameLines(lsofOut);
    expect(parsed).toEqual(["/Users/alice/repo", presenceDir, lockPath]);

    expect(
      await readAgyPidSessionId(54703, {
        home: tempDir,
        env: { AGY_DATA_DIR: dataDir },
        platform: "darwin",
        listOpenFiles: async () => parsed,
      }),
    ).toBe(liveId);
  });

  it("caches macOS lsof lookups with TTL, coalesces concurrent reads, supports shorter miss TTL, fresh bypass, and bounded capacity (#154)", async () => {
    const dataDir = join(tempDir, "agy-macos-cache");
    const presenceDir = join(dataDir, "presence");
    await mkdir(presenceDir, { recursive: true });
    const idA = "aaaaaaaa-1111-4111-8111-111111111111";
    const idB = "bbbbbbbb-2222-4222-8222-222222222222";
    const lockA = join(presenceDir, `${idA}.lock`);
    const lockB = join(presenceDir, `${idB}.lock`);
    await writeFile(lockA, "");
    await writeFile(lockB, "");

    let clock = 1000;
    let lsofCalls = 0;
    let currentFiles: string[] | null = ["/Users/alice/repo", `${lockB} (deleted)`, lockA];

    const cache = new AgyLsofCache({
      now: () => clock,
      maxEntries: 3,
      listOpenFiles: async () => {
        lsofCalls += 1;
        return currentFiles;
      },
    });
    const baseCtx = {
      home: tempDir,
      env: { AGY_DATA_DIR: dataDir },
      platform: "darwin" as const,
      lsofCache: cache,
    };

    // Concurrent calls for the same PID coalesce into a single lsof invocation.
    const concurrent = await Promise.all([
      readAgyPidSessionId(5001, baseCtx),
      readAgyPidSessionId(5001, baseCtx),
      readAgyPidSessionId(5001, baseCtx),
    ]);
    expect(concurrent).toEqual([idA, idA, idA]);
    expect(lsofCalls).toBe(1);

    // Repeated polling within hit TTL uses cache (0 extra forks).
    clock += AGY_LSOF_CACHE_TTL_MS - 1;
    expect(await readAgyPidSessionId(5001, baseCtx)).toBe(idA);
    expect(lsofCalls).toBe(1);

    // Fresh bypass forces a live lookup and updates the cache immediately.
    currentFiles = ["/Users/alice/repo", lockB];
    expect(await readAgyPidSessionId(5001, { ...baseCtx, fresh: true })).toBe(idB);
    expect(lsofCalls).toBe(2);
    expect(await readAgyPidSessionId(5001, baseCtx)).toBe(idB);
    expect(lsofCalls).toBe(2);

    // After hit TTL expires, the next read refreshes.
    clock += AGY_LSOF_CACHE_TTL_MS;
    expect(await readAgyPidSessionId(5001, baseCtx)).toBe(idB);
    expect(lsofCalls).toBe(3);

    // Miss / empty lock uses the shorter miss TTL so newly started sessions appear promptly.
    currentFiles = ["/Users/alice/repo", "/tmp/unrelated.lock"];
    expect(await readAgyPidSessionId(5002, baseCtx)).toBeNull();
    expect(lsofCalls).toBe(4);
    clock += AGY_LSOF_MISS_TTL_MS - 1;
    expect(await readAgyPidSessionId(5002, baseCtx)).toBeNull();
    expect(lsofCalls).toBe(4);
    currentFiles = ["/Users/alice/repo", lockA];
    clock += 1;
    expect(await readAgyPidSessionId(5002, baseCtx)).toBe(idA);
    expect(lsofCalls).toBe(5);

    // Bounded maxEntries (3) evicts oldest PIDs when exceeded.
    await readAgyPidSessionId(5003, baseCtx);
    await readAgyPidSessionId(5004, baseCtx);
    await readAgyPidSessionId(5005, baseCtx);
    expect(cache.size).toBe(3);

    // clear() drops entries and clearAgyLsofCache() is safe to call.
    cache.clear();
    expect(cache.size).toBe(0);
    clearAgyLsofCache();
  });

  it("caps macOS agy lsof forks for N=5 panes over 60s of 1.5s polling (#154)", async () => {
    const dataDir = join(tempDir, "agy-macos-5-panes");
    const presenceDir = join(dataDir, "presence");
    await mkdir(presenceDir, { recursive: true });
    const pids = [6001, 6002, 6003, 6004, 6005];
    const locks = new Map<number, string>();
    for (const pid of pids) {
      const id = `11111111-2222-3333-4444-55555555${pid}`;
      const lockPath = join(presenceDir, `${id}.lock`);
      await writeFile(lockPath, "");
      locks.set(pid, lockPath);
    }

    let clock = 0;
    let lsofForks = 0;
    const cache = new AgyLsofCache({
      now: () => clock,
      listOpenFiles: async (pid) => {
        lsofForks += 1;
        return ["/Users/alice/repo", locks.get(pid)!];
      },
    });
    const polls = 40; // 60s / 1.5s
    for (let i = 0; i < polls; i++) {
      await Promise.all(
        pids.map((pid) =>
          readAgyPidSessionId(pid, {
            home: tempDir,
            env: { AGY_DATA_DIR: dataDir },
            platform: "darwin",
            lsofCache: cache,
          }),
        ),
      );
      clock += 1500;
    }
    // 60s / 10s TTL = 6 refreshes * 5 panes = 30 forks (vs 200 uncached).
    expect(lsofForks).toBe(30);
  });
});
