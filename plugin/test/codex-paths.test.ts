import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, AgentSessionInfo } from "../server/backend/protocol.js";
import { resolveLayeredSessionRef, type LiveResumeOutcome } from "../server/backend/session-ref.js";
import { bindingOf } from "../server/binding.js";
import {
  clearCodexRolloutPathCache,
  codexSessionCreatedAtMs,
  codexHome,
  codexSessionRoots,
  extractCodexSessionIdFromRolloutFilename,
  findCodexRolloutFile,
  isSafeCodexSessionId,
  normalizeCodexPath,
  parseLsofNameLines,
  readCodexPidSessionId,
  readCodexPidSessionIds,
  resolveCodexSessionFile,
} from "../server/harness/codex/paths.js";
import { codexAdapter, openCodexTranscript, resolveCodexTranscript } from "../server/harness/codex/adapter.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const dirs: string[] = [];
const activeSessions: MuxHarnessSession[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-mux-codex-paths-")));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const session of activeSessions.splice(0)) session.close();
  clearCodexRolloutPathCache();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("codex paths", () => {
  it("reads a session's creation time from its UUIDv7 id only", () => {
    const at = Date.parse("2026-12-24T10:01:00.123Z");
    const hex = at.toString(16).padStart(12, "0");
    const id = `${hex.slice(0, 8)}-${hex.slice(8)}-7bf0-b36a-ade484d467df`;
    expect(codexSessionCreatedAtMs({ kind: "id", value: id })).toBe(at);
    expect(codexSessionCreatedAtMs({ kind: "path", value: `/h/.codex/sessions/2026/12/24/rollout-2026-12-24T10-01-00-${id}.jsonl` })).toBe(at);
    expect(codexSessionCreatedAtMs({ kind: "id", value: id.replace("-7bf0-", "-4bf0-") })).toBeNull();
    expect(codexSessionCreatedAtMs({ kind: "path", value: "/h/other.jsonl" })).toBeNull();
  });

  it("resolves CODEX_HOME from env or falls back to ~/.codex", () => {
    expect(codexHome({ home: "/home/alice", env: {} })).toBe("/home/alice/.codex");
    expect(codexHome({ home: "/home/alice", env: { CODEX_HOME: "/custom/codex" } })).toBe("/custom/codex");
    expect(codexHome({ home: "/home/alice", env: { CODEX_HOME: "~/my-codex" } })).toBe("/home/alice/my-codex");
    expect(codexSessionRoots({ home: "/home/alice", env: {} })).toEqual([
      "/home/alice/.codex/sessions",
      "/home/alice/.codex/archived_sessions",
    ]);
  });

  it("validates session IDs and explicit paths against traversal and flags", () => {
    expect(isSafeCodexSessionId("01a236f5-d757-7942-b0d8-da27ca53d755")).toBe(true);
    expect(isSafeCodexSessionId("-flag")).toBe(false);
    expect(isSafeCodexSessionId("../escape")).toBe(false);
    expect(isSafeCodexSessionId("a/b")).toBe(false);
    expect(isSafeCodexSessionId("id\nwith-newline")).toBe(false);
    expect(isSafeCodexSessionId("abc")).toBe(false);

    expect(normalizeCodexPath("/tmp/rollout-1.jsonl")).toBe("/tmp/rollout-1.jsonl");
    expect(normalizeCodexPath("/tmp/sub/../rollout-1.jsonl")).toBeNull();
    expect(normalizeCodexPath("relative/rollout.jsonl")).toBeNull();
    expect(normalizeCodexPath("/tmp/not-jsonl.txt")).toBeNull();
    expect(normalizeCodexPath("/tmp/bad\0.jsonl")).toBeNull();
  });

  it("rejects symlinked, escaping, and out-of-root rollout files for both id and path refs", async () => {
    const root = await makeTempDir();
    const id = "symlink-1234-5678-90ab-cdef01234567";
    const dayDir = join(root, "sessions", "2026", "12", "06");
    await mkdir(dayDir, { recursive: true });
    const outsideTarget = join(root, "outside.jsonl");
    await writeFile(outsideTarget, "{}\n", "utf8");
    const linkPath = join(dayDir, `rollout-2026-12-06T09-00-00-${id}.jsonl`);
    await symlink(outsideTarget, linkPath);

    const ctx = { home: root, env: { CODEX_HOME: root } };
    expect(await findCodexRolloutFile(id, ctx)).toBeNull();
    expect(await resolveCodexSessionFile({ kind: "path", value: linkPath }, ctx)).toBeNull();
    expect(await resolveCodexTranscript({ kind: "path", value: linkPath }, ctx)).toBeNull();

    // Outside-root regular file is rejected.
    expect(await resolveCodexSessionFile({ kind: "path", value: outsideTarget }, ctx)).toBeNull();
    expect(await resolveCodexTranscript({ kind: "path", value: outsideTarget }, ctx)).toBeNull();
    expect(await codexAdapter.resolveTranscript({ kind: "path", value: outsideTarget }, { cwd: root, ...ctx })).toBeNull();

    // Regular file inside sessions root is accepted.
    const validFile = join(dayDir, "rollout-2026-12-06T10-00-00-valid.jsonl");
    await writeFile(validFile, "{}\n", "utf8");
    expect(await resolveCodexSessionFile({ kind: "path", value: validFile }, ctx)).toBe(validFile);
    expect(await resolveCodexTranscript({ kind: "path", value: validFile }, ctx)).toMatchObject({
      path: validFile,
      nativeSessionKey: validFile,
    });
    expect(await codexAdapter.resolveTranscript({ kind: "path", value: validFile }, { cwd: root, ...ctx })).toMatchObject({
      path: validFile,
    });

    // Regular file inside a symlinked directory escaping sessions root is rejected.
    const escapeDir = join(root, "escape-dir");
    await mkdir(escapeDir, { recursive: true });
    await writeFile(join(escapeDir, "stolen.jsonl"), "{}\n", "utf8");
    await symlink(escapeDir, join(root, "sessions", "link-out"));
    const escaped = join(root, "sessions", "link-out", "stolen.jsonl");
    expect(await resolveCodexSessionFile({ kind: "path", value: escaped }, ctx)).toBeNull();
    expect(await resolveCodexTranscript({ kind: "path", value: escaped }, ctx)).toBeNull();

    // Default ~/.codex/sessions remains allowed when CODEX_HOME points elsewhere (env mismatch resilience).
    const defaultDayDir = join(root, ".codex", "sessions", "2026", "12", "06");
    await mkdir(defaultDayDir, { recursive: true });
    const defaultFile = join(defaultDayDir, "rollout-default.jsonl");
    await writeFile(defaultFile, "{}\n", "utf8");
    expect(await resolveCodexTranscript({ kind: "path", value: defaultFile }, ctx)).toMatchObject({
      path: defaultFile,
    });
  });

  it("finds nested YYYY/MM/DD rollout files newest-first", async () => {
    const root = await makeTempDir();
    const id = "01a236f5-d757-7942-b0d8-da27ca53d755";
    const olderDir = join(root, "sessions", "2026", "12", "01");
    const newerDir = join(root, "sessions", "2026", "12", "02");
    await mkdir(olderDir, { recursive: true });
    await mkdir(newerDir, { recursive: true });
    const olderFile = join(olderDir, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
    const newerFile = join(newerDir, `rollout-2026-12-02T21-33-40-${id}.jsonl`);
    await writeFile(olderFile, "", "utf8");
    await writeFile(newerFile, "", "utf8");

    const found = await findCodexRolloutFile(id, { home: root, env: { CODEX_HOME: root } });
    expect(found).toBe(newerFile);
  });

  it("falls back to archived_sessions when absent from sessions", async () => {
    const root = await makeTempDir();
    const id = "archived-1234-5678-90ab-cdef01234567";
    const archiveDir = join(root, "archived_sessions");
    await mkdir(archiveDir, { recursive: true });
    const archivedFile = join(archiveDir, `rollout-2026-11-20T09-00-00-${id}.jsonl`);
    await writeFile(archivedFile, "", "utf8");

    const found = await resolveCodexSessionFile({ kind: "id", value: id }, { home: root, env: { CODEX_HOME: root } });
    expect(found).toBe(archivedFile);
  });

  it("resolves lazy rollouts created after reader open", async () => {
    const root = await makeTempDir();
    const id = "lazy-1234-5678-90ab-cdef01234567";
    const locator = await resolveCodexTranscript({ kind: "id", value: id }, { home: root, env: { CODEX_HOME: root } });
    expect(locator).not.toBeNull();
    expect(locator!.path).toBe("");

    const reader = openCodexTranscript(locator!, { pollMs: 50 });
    try {
      // Before turn 1 creates the rollout file, snapshot is cleanly empty & idle.
      const before = await reader.snapshot();
      expect(before.items).toEqual([]);
      expect(before.turnState).toBe("idle");

      // Turn 1 writes the rollout file lazily.
      const dayDir = join(root, "sessions", "2026", "12", "06");
      await mkdir(dayDir, { recursive: true });
      const rolloutPath = join(dayDir, `rollout-2026-12-06T09-00-00-${id}.jsonl`);
      await writeFile(
        rolloutPath,
        [
          JSON.stringify({ timestamp: "2026-12-06T09:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id } }),
          JSON.stringify({ timestamp: "2026-12-06T09:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
          JSON.stringify({ timestamp: "2026-12-06T09:00:01.100Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "Hello Codex" }] } }),
          JSON.stringify({ timestamp: "2026-12-06T09:00:02.000Z", ordinal: 3, type: "response_item", payload: { type: "message", id: "a1", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "Hi there!" }] } }),
          JSON.stringify({ timestamp: "2026-12-06T09:00:02.100Z", ordinal: 4, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
        ].join("\n") + "\n",
        "utf8",
      );

      const after = await reader.snapshot();
      expect(after.turnState).toBe("idle");
      expect(after.lastTurnEnd).toBe("completed");
      expect(after.lastTurnEndId).toBe("t1");
      expect(after.items.map((item) => item.type)).toEqual(["user_message", "assistant_message"]);
      expect(after.extendsPrevious(before)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("extracts validated session IDs from rollout filenames and rejects unsafe or malformed names", () => {
    const uuid = "01a263bb-2910-72b1-8c8f-84cb38cfe055";
    expect(extractCodexSessionIdFromRolloutFilename(`rollout-2026-12-11T07-25-33-${uuid}.jsonl`)).toBe(uuid);
    expect(extractCodexSessionIdFromRolloutFilename(`rollout-2026-12-11T07-25-33.123Z-${uuid}.jsonl`)).toBe(uuid);
    expect(extractCodexSessionIdFromRolloutFilename("rollout-2026-12-11T07-25-33-sess_alpha1.jsonl")).toBe("sess_alpha1");
    expect(extractCodexSessionIdFromRolloutFilename(`${uuid}.jsonl`)).toBe(uuid);
    expect(extractCodexSessionIdFromRolloutFilename(`rollout-custom-${uuid}.jsonl`)).toBe(uuid);

    for (const bad of [
      "rollout-2026-12-11T07-25-33--evil-flag.jsonl",
      "rollout-2026-12-11T07-25-33-a..b.jsonl",
      "rollout-2026-12-11T07-25-33-.jsonl",
      "rollout-2026-12-11T07-25-33-abc.jsonl",
      "rollout-default.jsonl",
      "-evil-flag.jsonl",
      "a..b.jsonl",
      "abc.jsonl",
      "not-a-rollout.txt",
    ]) {
      expect(extractCodexSessionIdFromRolloutFilename(bad)).toBeNull();
    }
  });

  it("reads active codex session ID from /proc/<pid>/fd rollout and lock files while ignoring deleted/foreign/unsafe FDs", async () => {
    const root = await makeTempDir();
    const procRoot = join(root, "proc");
    const codexDir = join(root, "codex-home");
    const dayDir = join(codexDir, "sessions", "2026", "12", "11");
    const archiveDir = join(codexDir, "archived_sessions");
    const locksDir = join(codexDir, "thread-writer-locks");
    await mkdir(dayDir, { recursive: true });
    await mkdir(archiveDir, { recursive: true });
    await mkdir(locksDir, { recursive: true });

    const rolloutId = "01a263bb-2910-72b1-8c8f-84cb38cfe055";
    const rolloutPath = join(dayDir, `rollout-2026-12-11T07-25-33-${rolloutId}.jsonl`);
    await writeFile(rolloutPath, "{}\n", "utf8");

    const fdDir = join(procRoot, "515001", "fd");
    await mkdir(fdDir, { recursive: true });
    // Ignored targets: tty, foreign dir, deleted target, unexpected nesting, unsafe IDs, non-jsonl/non-lock
    await symlink("/dev/pts/3", join(fdDir, "0"));
    await symlink(join(root, "other-codex", "sessions", "2026", "12", "11", `rollout-2026-12-11T07-25-33-11111111-1111-1111-1111-111111111111.jsonl`), join(fdDir, "10"));
    await symlink(`${join(dayDir, "rollout-2026-12-11T07-25-33-22222222-2222-2222-2222-222222222222.jsonl")} (deleted)`, join(fdDir, "11"));
    await symlink(`${join(locksDir, "33333333-3333-3333-3333-333333333333.lock")} (deleted)`, join(fdDir, "12"));
    await symlink(join(codexDir, "sessions", "nested", "44444444-4444-4444-4444-444444444444.jsonl"), join(fdDir, "13"));
    await symlink(join(locksDir, "nested", "55555555-5555-5555-5555-555555555555.lock"), join(fdDir, "14"));
    await symlink(join(dayDir, "rollout-2026-12-11T07-25-33--evil-flag.jsonl"), join(fdDir, "15"));
    await symlink(join(locksDir, "-evil-flag.lock"), join(fdDir, "16"));
    await symlink(join(locksDir, "not-a-lock.txt"), join(fdDir, "17"));
    await symlink(rolloutPath, join(fdDir, "20"));

    const ctx = { home: root, env: { CODEX_HOME: codexDir }, procRoot };
    expect(await readCodexPidSessionId(515001, ctx)).toBe(rolloutId);

    // Bare lock-only FD (no rollout on disk yet) returns null; once its rollout exists on disk, it resolves.
    const lockId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const lockPath = join(locksDir, `${lockId}.lock`);
    await writeFile(lockPath, "", "utf8");
    const lockFdDir = join(procRoot, "515002", "fd");
    await mkdir(lockFdDir, { recursive: true });
    await symlink(lockPath, join(lockFdDir, "31"));
    expect(await readCodexPidSessionId(515002, ctx)).toBeNull();
    const lockRollout = join(dayDir, `rollout-2026-12-11T07-30-00-${lockId}.jsonl`);
    await writeFile(lockRollout, "{}\n", "utf8");
    expect(await readCodexPidSessionId(515002, ctx)).toBe(lockId);

    // Flat sessions/<id>.jsonl and archived_sessions/rollout-...-<id>.jsonl also resolve
    const flatId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const flatPath = join(codexDir, "sessions", `${flatId}.jsonl`);
    await writeFile(flatPath, "{}\n", "utf8");
    const flatFdDir = join(procRoot, "515003", "fd");
    await mkdir(flatFdDir, { recursive: true });
    await symlink(flatPath, join(flatFdDir, "32"));
    expect(await readCodexPidSessionId(515003, ctx)).toBe(flatId);

    const archivedId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const archivedPath = join(archiveDir, `rollout-2026-12-10T12-00-00-${archivedId}.jsonl`);
    await writeFile(archivedPath, "{}\n", "utf8");
    const archFdDir = join(procRoot, "515004", "fd");
    await mkdir(archFdDir, { recursive: true });
    await symlink(archivedPath, join(archFdDir, "33"));
    expect(await readCodexPidSessionId(515004, ctx)).toBe(archivedId);

    // Invalid PIDs or missing /proc/<pid>/fd return null cleanly
    expect(await readCodexPidSessionId(0, ctx)).toBeNull();
    expect(await readCodexPidSessionId(-5, ctx)).toBeNull();
    expect(await readCodexPidSessionId(1.5, ctx)).toBeNull();
    expect(await readCodexPidSessionId(999999, ctx)).toBeNull();
  });

  it("matches default ~/.codex when CODEX_HOME differs and handles realpath-symlinked CODEX_HOME", async () => {
    const root = await makeTempDir();
    const procRoot = join(root, "proc-env");

    // Daemon has CODEX_HOME pointing elsewhere, while live pane process uses default ~/.codex
    const defaultDayDir = join(root, ".codex", "sessions", "2026", "12", "11");
    await mkdir(defaultDayDir, { recursive: true });
    const defaultId = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const defaultRollout = join(defaultDayDir, `rollout-2026-12-11T08-00-00-${defaultId}.jsonl`);
    await writeFile(defaultRollout, "{}\n", "utf8");

    const fdDir1 = join(procRoot, "610001", "fd");
    await mkdir(fdDir1, { recursive: true });
    await symlink(defaultRollout, join(fdDir1, "19"));

    expect(
      await readCodexPidSessionId(610001, {
        home: root,
        env: { CODEX_HOME: join(root, "custom-codex") },
        procRoot,
      }),
    ).toBe(defaultId);

    // Symlinked CODEX_HOME (like macOS /var -> /private/var) where FD target uses the realpath
    const realCodex = join(root, "real-codex");
    const linkCodex = join(root, "link-codex");
    const realDayDir = join(realCodex, "sessions", "2026", "12", "11");
    await mkdir(join(realCodex, "thread-writer-locks"), { recursive: true });
    await mkdir(realDayDir, { recursive: true });
    await symlink(realCodex, linkCodex);

    const realLockId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const realLockPath = join(realCodex, "thread-writer-locks", `${realLockId}.lock`);
    await writeFile(realLockPath, "", "utf8");
    await writeFile(join(realDayDir, `rollout-2026-12-11T08-00-00-${realLockId}.jsonl`), "{}\n", "utf8");

    expect(
      await readCodexPidSessionId(610002, {
        home: root,
        env: { CODEX_HOME: linkCodex },
        platform: "darwin",
        listOpenFiles: async () => [realLockPath],
      }),
    ).toBe(realLockId);
  });

  it("tie-breaks multiple open codex candidates by rollout presence and newest rollout/lock mtime", async () => {
    const root = await makeTempDir();
    const procRoot = join(root, "proc-tie");
    const codexDir = join(root, "codex-tie");
    const dayDir = join(codexDir, "sessions", "2026", "12", "11");
    const locksDir = join(codexDir, "thread-writer-locks");
    await mkdir(dayDir, { recursive: true });
    await mkdir(locksDir, { recursive: true });
    const ctx = { home: root, env: { CODEX_HOME: codexDir }, procRoot };

    // 1. Two open rollout FDs -> newest rollout mtime wins
    const olderId = "11110000-1111-4111-8111-111111111111";
    const newerId = "22220000-2222-4222-8222-222222222222";
    const olderRollout = join(dayDir, `rollout-2026-12-11T01-00-00-${olderId}.jsonl`);
    const newerRollout = join(dayDir, `rollout-2026-12-11T02-00-00-${newerId}.jsonl`);
    await writeFile(olderRollout, "{}\n", "utf8");
    await writeFile(newerRollout, "{}\n", "utf8");
    await utimes(olderRollout, new Date("2026-12-11T01:00:00Z"), new Date("2026-12-11T01:00:00Z"));
    await utimes(newerRollout, new Date("2026-12-11T02:00:00Z"), new Date("2026-12-11T02:00:00Z"));

    const fdDir1 = join(procRoot, "710001", "fd");
    await mkdir(fdDir1, { recursive: true });
    await symlink(olderRollout, join(fdDir1, "40"));
    await symlink(newerRollout, join(fdDir1, "41"));
    expect(await readCodexPidSessionId(710001, ctx)).toBe(newerId);

    // 2. Rollout-backed candidate beats a lock-only candidate (no rollout on disk) even if lock mtime is newer
    const lockOnlyId = "33330000-3333-4333-8333-333333333333";
    const newerLockOnly = join(locksDir, `${lockOnlyId}.lock`);
    await writeFile(newerLockOnly, "", "utf8");
    await utimes(newerLockOnly, new Date("2026-12-11T05:00:00Z"), new Date("2026-12-11T05:00:00Z"));

    const fdDir2 = join(procRoot, "710002", "fd");
    await mkdir(fdDir2, { recursive: true });
    await symlink(newerLockOnly, join(fdDir2, "40"));
    await symlink(olderRollout, join(fdDir2, "41"));
    expect(await readCodexPidSessionId(710002, ctx)).toBe(olderId);

    // 3. Two bare lock-only candidates (no rollouts on disk, e.g. Codex 0.180.0 cold-start main + aux locks) -> null
    const lockOnlyOldId = "44440000-4444-4444-8444-444444444444";
    const lockOnlyOld = join(locksDir, `${lockOnlyOldId}.lock`);
    await writeFile(lockOnlyOld, "", "utf8");
    await utimes(lockOnlyOld, new Date("2026-12-11T03:00:00Z"), new Date("2026-12-11T03:00:00Z"));

    const fdDir3 = join(procRoot, "710003", "fd");
    await mkdir(fdDir3, { recursive: true });
    await symlink(lockOnlyOld, join(fdDir3, "40"));
    await symlink(newerLockOnly, join(fdDir3, "41"));
    expect(await readCodexPidSessionId(710003, ctx)).toBeNull();

    // 4. Two lock FDs whose rollouts exist on disk -> resolves via on-disk rollout mtime
    const olderLockForRollout = join(locksDir, `${olderId}.lock`);
    const newerLockForRollout = join(locksDir, `${newerId}.lock`);
    await writeFile(olderLockForRollout, "", "utf8");
    await writeFile(newerLockForRollout, "", "utf8");
    // Deliberately make olderId's lock newer than newerId's lock so rollout mtime proves decisive
    await utimes(olderLockForRollout, new Date("2026-12-11T09:00:00Z"), new Date("2026-12-11T09:00:00Z"));
    await utimes(newerLockForRollout, new Date("2026-12-11T01:00:00Z"), new Date("2026-12-11T01:00:00Z"));

    const fdDir4 = join(procRoot, "710004", "fd");
    await mkdir(fdDir4, { recursive: true });
    await symlink(olderLockForRollout, join(fdDir4, "40"));
    await symlink(newerLockForRollout, join(fdDir4, "41"));
    expect(await readCodexPidSessionId(710004, ctx)).toBe(newerId);
  });

  it("parses lsof -Fn output and resolves rollout/lock FDs on macOS via listOpenFiles", async () => {
    const root = await makeTempDir();
    const codexDir = join(root, "codex-macos");
    const dayDir = join(codexDir, "sessions", "2026", "12", "11");
    await mkdir(dayDir, { recursive: true });
    const liveId = "01a263bb-2910-72b1-8c8f-84cb38cfe055";
    const rolloutPath = join(dayDir, `rollout-2026-12-11T07-25-33-${liveId}.jsonl`);
    await writeFile(rolloutPath, "{}\n", "utf8");

    const lsofOut = [
      "p54703",
      "fcwd",
      "n/Users/alice/repo\r",
      "f42",
      `n${dayDir}`,
      "f81",
      `n${rolloutPath}`,
      "",
    ].join("\n");
    const parsed = parseLsofNameLines(lsofOut);
    expect(parsed).toEqual(["/Users/alice/repo", dayDir, rolloutPath]);

    expect(
      await readCodexPidSessionId(54703, {
        home: root,
        env: { CODEX_HOME: codexDir },
        platform: "darwin",
        listOpenFiles: async () => parsed,
      }),
    ).toBe(liveId);
  });

  it("ignores bare thread-writer-locks until a rollout exists, while preserving readCodexPidSessionIds and /clear transitions", async () => {
    const root = await makeTempDir();
    const procRoot = join(root, "proc-dual-lock");
    const codexDir = join(root, "codex-home");
    const dayDir = join(codexDir, "sessions", "2026", "12", "26");
    const locksDir = join(codexDir, "thread-writer-locks");
    const fdDir = join(procRoot, "810001", "fd");
    await mkdir(dayDir, { recursive: true });
    await mkdir(locksDir, { recursive: true });
    await mkdir(fdDir, { recursive: true });
    const ctx = { home: root, env: { CODEX_HOME: codexDir }, procRoot };

    const mainId = "01a2c000-1111-7000-8000-aaaaaaaaaaaa";
    const auxId = "01a2c000-2222-7000-8000-bbbbbbbbbbbb";
    const clearedId = "01a2c000-3333-7000-8000-cccccccccccc";
    const clearedAuxId = "01a2c000-4444-7000-8000-dddddddddddd";

    // Cold start t=0: only main bare lock open -> null (no rollout on disk yet)
    const mainLock = join(locksDir, `${mainId}.lock`);
    await writeFile(mainLock, "", "utf8");
    await utimes(mainLock, new Date("2026-12-26T10:00:00Z"), new Date("2026-12-26T10:00:00Z"));
    await symlink(mainLock, join(fdDir, "10"));
    expect(await readCodexPidSessionId(810001, ctx)).toBeNull();
    expect(await readCodexPidSessionIds(810001, ctx)).toEqual([mainId]);

    // Cold start t+0.5s: auxiliary bare lock opens with newer mtime -> still null
    const auxLock = join(locksDir, `${auxId}.lock`);
    await writeFile(auxLock, "", "utf8");
    await utimes(auxLock, new Date("2026-12-26T10:00:01Z"), new Date("2026-12-26T10:00:01Z"));
    await symlink(auxLock, join(fdDir, "11"));
    expect(await readCodexPidSessionId(810001, ctx)).toBeNull();
    expect(await readCodexPidSessionIds(810001, ctx)).toEqual([mainId, auxId]);

    // Turn 1 writes rollout for mainId on disk (even with only lock FDs open) -> resolves mainId, ignoring auxId
    const mainRollout = join(dayDir, `rollout-2026-12-26T10-00-05-${mainId}.jsonl`);
    await writeFile(mainRollout, "{}\n", "utf8");
    await utimes(mainRollout, new Date("2026-12-26T10:00:05Z"), new Date("2026-12-26T10:00:05Z"));
    expect(await readCodexPidSessionId(810001, ctx)).toBe(mainId);

    // /clear opens clearedId + clearedAuxId bare locks (newer mtimes, no rollouts) -> stays on mainId
    const clearedLock = join(locksDir, `${clearedId}.lock`);
    const clearedAuxLock = join(locksDir, `${clearedAuxId}.lock`);
    await writeFile(clearedLock, "", "utf8");
    await writeFile(clearedAuxLock, "", "utf8");
    await utimes(clearedLock, new Date("2026-12-26T10:01:00Z"), new Date("2026-12-26T10:01:00Z"));
    await utimes(clearedAuxLock, new Date("2026-12-26T10:01:01Z"), new Date("2026-12-26T10:01:01Z"));
    await symlink(clearedLock, join(fdDir, "12"));
    await symlink(clearedAuxLock, join(fdDir, "13"));
    expect(await readCodexPidSessionId(810001, ctx)).toBe(mainId);

    // Turn 2 writes newer rollout for clearedId -> switches to clearedId
    const clearedRollout = join(dayDir, `rollout-2026-12-26T10-01-05-${clearedId}.jsonl`);
    await writeFile(clearedRollout, "{}\n", "utf8");
    await utimes(clearedRollout, new Date("2026-12-26T10:01:05Z"), new Date("2026-12-26T10:01:05Z"));
    expect(await readCodexPidSessionId(810001, ctx)).toBe(clearedId);
  });
});

type ColdStartBackend = "herdr-core" | "rex" | "tmux";

const COLD_START_BACKENDS: Record<
  ColdStartBackend,
  { terminalId: string; paneId: string; prefix: string; caps: BackendCapabilities }
> = {
  "herdr-core": {
    terminalId: "hc:t1",
    paneId: "hc:t1",
    prefix: "hc",
    caps: {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach: true,
      ansiScreenRead: false,
      nativeInterrupt: true,
      liveSessionRef: true,
      requireRecognisedInputBox: true,
    },
  },
  rex: {
    terminalId: "rex:b1",
    paneId: "rex:b1",
    prefix: "rex",
    caps: {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach: false,
      ansiScreenRead: true,
      nativeInterrupt: false,
      liveSessionRef: false,
      requireRecognisedInputBox: false,
    },
  },
  tmux: {
    terminalId: "tmux:%1",
    paneId: "tmux:%1",
    prefix: "tmux",
    caps: {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "atomic",
      terminalAttach: true,
      ansiScreenRead: true,
      nativeInterrupt: false,
      liveSessionRef: false,
      requireRecognisedInputBox: false,
    },
  },
};

describe("Codex 0.180.0 cold-start dual thread-writer-locks session stability", () => {
  async function runColdStartScenario(backend: ColdStartBackend, trap: "trap1-late-aux" | "trap2-both-at-open") {
    const root = await makeTempDir();
    const codexDir = join(root, "codex-home");
    const dayDir = join(codexDir, "sessions", "2026", "12", "26");
    const locksDir = join(codexDir, "thread-writer-locks");
    const procRoot = join(root, "proc");
    const pid = 4321;
    const fdDir = join(procRoot, String(pid), "fd");
    await mkdir(dayDir, { recursive: true });
    await mkdir(locksDir, { recursive: true });
    await mkdir(fdDir, { recursive: true });

    const idA = "01a2c100-aaaa-7000-8000-111111111111";
    const idB = "01a2c100-bbbb-7000-8000-222222222222";
    const lockA = join(locksDir, `${idA}.lock`);
    const lockB = join(locksDir, `${idB}.lock`);
    await writeFile(lockA, "", "utf8");
    await utimes(lockA, new Date("2026-12-26T10:00:00Z"), new Date("2026-12-26T10:00:00Z"));
    await symlink(lockA, join(fdDir, "10"));

    const openAuxLock = async () => {
      await writeFile(lockB, "", "utf8");
      await utimes(lockB, new Date("2026-12-26T10:00:01Z"), new Date("2026-12-26T10:00:01Z"));
      await symlink(lockB, join(fdDir, "11"));
    };
    if (trap === "trap2-both-at-open") await openAuxLock();

    const pathCtx = { home: root, env: { CODEX_HOME: codexDir }, procRoot };
    const probes = createAgentProbeTable([
      {
        kind: "codex",
        isProcess: codexAdapter.isOccupant,
        pidStrategy: "fg-first",
        readPidSessionId: (targetPid, ctx) => readCodexPidSessionId(targetPid, { ...ctx, ...pathCtx }),
      },
    ]);
    const cfg = COLD_START_BACKENDS[backend];
    let oscResume: LiveResumeOutcome = { kind: "absent" };
    const events: ProviderEvent[] = [];

    const resolveSession = (): Promise<AgentSessionInfo | null> =>
      resolveLayeredSessionRef({
        paneId: cfg.paneId,
        agentKind: "codex",
        argvSourcePrefix: cfg.prefix,
        isLocal: true,
        ...(backend === "herdr-core" ? { readLiveResume: async () => oscResume } : {}),
        foregroundArgv: ["codex", "--no-daemon"],
        pid,
        pidContext: pathCtx,
        probes,
      });

    const buildAgent = async (): Promise<AgentInfo> => ({
      terminal_id: cfg.terminalId,
      pane_id: cfg.paneId,
      workspace_id: `${cfg.prefix}:ws:1`,
      tab_id: `${cfg.prefix}:tab:1`,
      name: "codex-cold",
      agent: "codex",
      display_agent: "codex",
      title: "Codex",
      agent_status: "idle",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: await resolveSession(),
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      cwd: root,
      foreground_cwd: root,
      revision: 1,
    });

    const adapter: HarnessAdapter = {
      ...codexAdapter,
      resolveTranscript: (ref, ctx) => resolveCodexTranscript(ref, { ...ctx, ...pathCtx }),
      openTranscript: (locator) => openCodexTranscript(locator, { pollMs: 25 }),
      inspectInput: async ({ pid: targetPid }) => ({ pid: targetPid, instanceId: `${targetPid}@start-1` }),
    };

    const initialAgent = await buildAgent();
    const session = new MuxHarnessSession(`codex-cold-${backend}-${trap}`, bindingOf(initialAgent, adapter), {
      adapter,
      capabilities: () => cfg.caps,
      listAgents: async () => [await buildAgent()],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: cfg.paneId,
              foreground_process_group_id: pid,
              tty: "/dev/ttys001",
              foreground_processes: [{ pid, name: "codex", argv0: "codex", argv: ["codex", "--no-daemon"] }],
            },
          };
        }
        if (method === "pane.read") {
          return {
            type: "pane_read",
            read: {
              pane_id: cfg.paneId,
              text: "\n› Ask Codex to do anything\n\n  gpt-5.4 default · /work\n  ? for shortcuts\n",
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: async (_subs, subOpts) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            if (subOpts?.signal?.aborted) resolve();
            else subOpts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        close: () => {},
      }),
      emit: (event) => events.push(event),
    });
    activeSessions.push(session);

    const openCfg: ProviderSessionConfig = {
      cwd: root,
      env: { PASEO_AGENT_ID: `paseo-cold-${backend}-${trap}` },
      mcpServers: {},
      settings: {},
      persist: true,
    };
    await session.open(openCfg, "skip");
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);

    if (trap === "trap1-late-aux") {
      await openAuxLock();
      await session.live.reconcile();
      expect(session.state.outcome).toBe("active");
      expect(session.state.connected).toBe(true);
      expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native session changed")).toBe(false);
    }

    // Turn 1 creates rollout for main thread A (and updates OSC 7577 on herdr-core).
    const rolloutA = join(dayDir, `rollout-2026-12-26T10-00-05-${idA}.jsonl`);
    await writeFile(
      rolloutA,
      `${JSON.stringify({ timestamp: "2026-12-26T10:00:05.000Z", ordinal: 0, type: "session_meta", payload: { id: idA } })}\n`,
      "utf8",
    );
    await symlink(rolloutA, join(fdDir, "12"));
    oscResume = { kind: "ref", info: { source: "hc:codex", agent: "codex", kind: "id", value: idA } };

    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.binding.sessionRef).toEqual({ kind: "id", value: idA });
    expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native session changed")).toBe(false);
  }

  it.each<ColdStartBackend>(["herdr-core", "rex", "tmux"])(
    "on %s: Trap 1 (single bare lock A -> late aux lock B -> Turn 1 rollout A) never freezes and adopts A",
    async (backend) => {
      await runColdStartScenario(backend, "trap1-late-aux");
    },
  );

  it.each<ColdStartBackend>(["herdr-core", "rex", "tmux"])(
    "on %s: Trap 2 (dual bare locks A+B at open -> Turn 1 rollout A) never freezes and adopts A",
    async (backend) => {
      await runColdStartScenario(backend, "trap2-both-at-open");
    },
  );
});
