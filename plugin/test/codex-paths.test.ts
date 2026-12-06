import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  codexHome,
  codexSessionRoots,
  findCodexRolloutFile,
  isSafeCodexSessionId,
  normalizeCodexPath,
  resolveCodexSessionFile,
} from "../server/harness/codex/paths.js";
import { openCodexTranscript, resolveCodexTranscript } from "../server/harness/codex/adapter.js";

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paseo4herdr-codex-paths-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("codex paths", () => {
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

  it("rejects symlinked rollout files for both id and path refs", async () => {
    const root = await makeTempDir();
    const id = "symlink-1234-5678-90ab-cdef01234567";
    const dayDir = join(root, "sessions", "2026", "12", "06");
    await mkdir(dayDir, { recursive: true });
    const outsideTarget = join(root, "outside.jsonl");
    await writeFile(outsideTarget, "{}\n", "utf8");
    const linkPath = join(dayDir, `rollout-2026-12-06T09-00-00-${id}.jsonl`);
    await symlink(outsideTarget, linkPath);

    expect(await findCodexRolloutFile(id, { home: root, env: { CODEX_HOME: root } })).toBeNull();
    expect(await resolveCodexSessionFile({ kind: "path", value: linkPath }, { home: root, env: { CODEX_HOME: root } })).toBeNull();
    expect(await resolveCodexSessionFile({ kind: "path", value: outsideTarget }, { home: root, env: { CODEX_HOME: root } })).toBe(outsideTarget);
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
});
