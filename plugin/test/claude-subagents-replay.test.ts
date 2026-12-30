import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_SUMMARY } from "../server/activity.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { foldClaudeTranscriptLines } from "../server/harness/claude/activity.js";
import { claudeAdapter, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { MAX_CLAUDE_SUBAGENT_CANDIDATES, MAX_CLAUDE_SUBAGENT_META_BYTES } from "../server/harness/claude/subagents.js";
import type { TranscriptSnapshot } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempClaudeEnv(sessionId: string, cwd = "/work/repo") {
  const root = await mkdtemp(join(tmpdir(), "pmx-claude-sub-"));
  tempDirs.push(root);
  const configDir = join(root, "claude-config");
  const projectDir = join(configDir, "projects", encodeClaudeCwd(cwd));
  const sessionPath = join(projectDir, `${sessionId}.jsonl`);
  const subagentsDir = join(projectDir, sessionId, "subagents");
  await mkdir(subagentsDir, { recursive: true });
  return { root, configDir, projectDir, sessionPath, subagentsDir, cwd };
}

function j(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function makeClaudeAgent(sessionId: string, cwd: string): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    name: "claude",
    agent: "claude",
    title: "Claude",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "claude",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: sessionId },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "tmux:%1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 1,
    cwd,
    foreground_cwd: cwd,
    revision: 1,
  };
}

function makeSessionConfig(cwd: string): ProviderSessionConfig {
  return { cwd, env: {}, mcpServers: {}, settings: {}, persist: true };
}

async function openClaudeReplaySession(params: {
  sessionId: string;
  cwd: string;
  configDir: string;
  alive: boolean;
}) {
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = params.configDir;
  const agent = makeClaudeAgent(params.sessionId, params.cwd);
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("claude-main", bindingOf(agent, claudeAdapter), {
    adapter: claudeAdapter,
    host: { home: params.configDir, env: { CLAUDE_CONFIG_DIR: params.configDir } },
    listAgents: async () => (params.alive ? [agent] : []),
    request: mockBackendRequest(async () => ({
      type: "pane_process_info",
      process_info: {
        pane_id: "tmux:%1",
        foreground_process_group_id: process.pid,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: process.pid, name: "claude", argv: ["claude"] }],
      },
    })),
    readProcessInstanceId: async () => `pid:${process.pid}:1000`,
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (ev) => events.push(ev),
  });
  try {
    await session.open(makeSessionConfig(params.cwd), "replay");
    return { session, events };
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  }
}

describe("Claude sub-agent historical replay", () => {
  it("replays parallel Agent + legacy Task sub-agents with meta.json toolUseId linkage and ignores non-subagent files", async () => {
    const sid = "sess-parallel-1";
    const env = await makeTempClaudeEnv(sid);

    const parentLines = [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Read A, B and C" } }),
      j({
        type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, timestamp: "2026-12-19T10:00:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu-a", name: "Agent", input: { subagent_type: "Explore", description: "Read fileA", prompt: "Read fileA.txt" } }], stop_reason: "tool_use" },
      }),
      j({
        type: "assistant", uuid: "a2", parentUuid: "a1", isSidechain: false, timestamp: "2026-12-19T10:00:01.100Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu-b", name: "Task", input: { subagent_type: "Explore", description: "Read fileB", prompt: "Read fileB.txt" } }], stop_reason: "tool_use" },
      }),
      j({
        type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false, timestamp: "2026-12-19T10:00:01.200Z",
        toolUseResult: { isAsync: true, status: "async_launched", agentId: "aa1111" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-a", content: "Async agent launched" }] },
      }),
      j({
        type: "user", uuid: "r2", parentUuid: "a2", isSidechain: false, timestamp: "2026-12-19T10:00:01.300Z",
        toolUseResult: { status: "completed", agentId: "ab2222" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-b", content: "fileB contents" }] },
      }),
      j({
        type: "assistant", uuid: "a3", parentUuid: "r2", isSidechain: false, timestamp: "2026-12-19T10:00:02.000Z",
        message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Waiting on A." }], stop_reason: "end_turn" },
      }),
      j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a3", pendingBackgroundAgentCount: 1, timestamp: "2026-12-19T10:00:02.100Z" }),
      j({ type: "queue-operation", operation: "enqueue", content: "<task-notification><task-id>aa1111</task-id><tool-use-id>toolu-a</tool-use-id><status>completed</status></task-notification>" }),
      j({
        type: "user", uuid: "tn1", parentUuid: "td1", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system",
        timestamp: "2026-12-19T10:00:05.000Z",
        message: { role: "user", content: "<task-notification>\n<task-id>aa1111</task-id>\n<tool-use-id>toolu-a</tool-use-id>\n<status>completed</status>\n</task-notification>" },
      }),
      j({
        type: "assistant", uuid: "a4", parentUuid: "tn1", isSidechain: false, timestamp: "2026-12-19T10:00:06.000Z",
        message: { id: "m3", role: "assistant", content: [{ type: "text", text: "All done." }], stop_reason: "end_turn" },
      }),
      j({ type: "system", subtype: "turn_duration", uuid: "td2", parentUuid: "a4", timestamp: "2026-12-19T10:00:06.100Z" }),
    ];
    await writeFile(env.sessionPath, `${parentLines.join("\n")}\n`);

    // Child A (meta + jsonl with isSidechain: true)
    await writeFile(
      join(env.subagentsDir, "agent-aa1111.meta.json"),
      j({ agentType: "Explore", description: "Read fileA", toolUseId: "toolu-a", spawnDepth: 1, requestShape: "background", finished: true }),
    );
    await writeFile(
      join(env.subagentsDir, "agent-aa1111.jsonl"),
      `${[
        j({ type: "user", uuid: "ca-u1", parentUuid: null, isSidechain: true, sessionId: sid, agentId: "aa1111", timestamp: "2026-12-19T10:00:01.300Z", message: { role: "user", content: "Read fileA.txt" } }),
        j({ type: "assistant", uuid: "ca-a1", parentUuid: "ca-u1", isSidechain: true, sessionId: sid, agentId: "aa1111", timestamp: "2026-12-19T10:00:04.000Z", message: { id: "cm1", role: "assistant", content: [{ type: "text", text: "fileA=hello" }], stop_reason: "end_turn" } }),
      ].join("\n")}\n`,
    );

    // Child B (legacy Task, meta + jsonl)
    await writeFile(
      join(env.subagentsDir, "agent-ab2222.meta.json"),
      j({ agentType: "Explore", description: "Read fileB", toolUseId: "toolu-b", spawnDepth: 1, finished: true }),
    );
    await writeFile(
      join(env.subagentsDir, "agent-ab2222.jsonl"),
      `${[
        j({ type: "user", uuid: "cb-u1", parentUuid: null, isSidechain: true, sessionId: sid, agentId: "ab2222", message: { role: "user", content: "Read fileB.txt" } }),
        j({ type: "assistant", uuid: "cb-a1", parentUuid: "cb-u1", isSidechain: true, sessionId: sid, agentId: "ab2222", message: { id: "cm2", role: "assistant", content: [{ type: "text", text: "fileB=world" }], stop_reason: "end_turn" } }),
      ].join("\n")}\n`,
    );

    // Non-subagent / transient / orphan files that MUST be ignored
    await writeFile(join(env.subagentsDir, "agent-aa1111.meta.json.tmp.deadbeef"), "{not-valid");
    await writeFile(join(env.subagentsDir, "skill.forked-skill.json"), "{}");
    await writeFile(join(env.subagentsDir, "agent-orphan99.jsonl"), `${j({ type: "user", uuid: "o1", parentUuid: null, isSidechain: true, message: { role: "user", content: "orphan" } })}\n`);
    await writeFile(join(env.subagentsDir, "agent-wrongmeta.meta.json"), j({ toolUseId: "toolu-nonexistent" }));
    await writeFile(join(env.subagentsDir, "agent-wrongmeta.jsonl"), `${j({ type: "user", uuid: "w1", parentUuid: null, isSidechain: true, message: { role: "user", content: "wrong" } })}\n`);

    const { session, events } = await openClaudeReplaySession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir, alive: true });
    try {
      const childOpens = events.filter(
        (e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId !== "claude-main",
      );
      expect(childOpens.map((e) => e.sessionId)).toEqual(["toolu-a", "toolu-b"]);
      expect(childOpens[0]?.capabilities).toEqual([]);
      expect(childOpens[1]?.capabilities).toEqual([]);

      // Child A & B items parsed despite `isSidechain: true`!
      const childATexts = events.flatMap((e) => (e.type === "timeline.item" && e.sessionId === "toolu-a" && e.item.type === "assistant_message" ? [e.item.text] : []));
      const childBTexts = events.flatMap((e) => (e.type === "timeline.item" && e.sessionId === "toolu-b" && e.item.type === "assistant_message" ? [e.item.text] : []));
      expect(childATexts).toEqual(["fileA=hello"]);
      expect(childBTexts).toEqual(["fileB=world"]);

      // Both finished children emitted terminal completed turns.
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "toolu-a", state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "toolu-b", state: "completed" }));

      // Parent timeline has NO raw `<task-notification>` user_message row!
      const parentUserTexts = events.flatMap((e) => (e.type === "timeline.item" && e.sessionId === "claude-main" && e.item.type === "user_message" ? [e.item.text] : []));
      expect(parentUserTexts).toEqual(["Read A, B and C"]);

      // Parent `sub_agent` items have `childSessionId` attached.
      const parentSubAgents = events.flatMap((e) =>
        e.type === "timeline.item" && e.sessionId === "claude-main" && e.item.type === "tool_call" && e.item.detail.type === "sub_agent"
          ? [[e.item.callId, e.item.detail.childSessionId] as const]
          : [],
      );
      expect(parentSubAgents).toEqual([
        ["toolu-a", "toolu-a"],
        ["toolu-b", "toolu-b"],
      ]);

      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      session.close();
    }
  });

  it("replays nested depth-2 sub-agents via parentAgentId + depth-1 toolUseId", async () => {
    const sid = "sess-nested-1";
    const env = await makeTempClaudeEnv(sid);

    await writeFile(
      env.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Nested test" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
          message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu-d1", name: "Agent", input: { subagent_type: "general-purpose", description: "Spawn depth 2" } }], stop_reason: "tool_use" },
        }),
        j({
          type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false,
          toolUseResult: { isAsync: true, status: "async_launched", agentId: "adepth1" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-d1", content: "launched" }] },
        }),
        // Root may see a grandchild queue-operation; must NOT pollute root spawns.
        j({ type: "queue-operation", operation: "enqueue", content: "<task-notification><task-id>adepth2</task-id><tool-use-id>toolu-d2</tool-use-id><status>completed</status></task-notification>" }),
      ].join("\n")}\n`,
    );

    // Depth-1 child spawns Depth-2
    await writeFile(
      join(env.subagentsDir, "agent-adepth1.meta.json"),
      j({ agentType: "general-purpose", description: "Spawn depth 2", toolUseId: "toolu-d1", spawnDepth: 1, finished: true }),
    );
    await writeFile(
      join(env.subagentsDir, "agent-adepth1.jsonl"),
      `${[
        j({ type: "user", uuid: "d1-u1", parentUuid: null, isSidechain: true, agentId: "adepth1", message: { role: "user", content: "delegate" } }),
        j({
          type: "assistant", uuid: "d1-a1", parentUuid: "d1-u1", isSidechain: true, agentId: "adepth1",
          message: { id: "d1m1", role: "assistant", content: [{ type: "tool_use", id: "toolu-d2", name: "Agent", input: { subagent_type: "Explore", description: "Read fileC" } }], stop_reason: "tool_use" },
        }),
        j({
          type: "user", uuid: "d1-r1", parentUuid: "d1-a1", isSidechain: true, agentId: "adepth1",
          toolUseResult: { isAsync: true, status: "async_launched", agentId: "adepth2" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-d2", content: "launched" }] },
        }),
        j({
          type: "attachment", uuid: "d1-att", parentUuid: "d1-r1", isSidechain: true, agentId: "adepth1",
          attachment: { type: "queued_command", commandMode: "prompt", prompt: "<task-notification><task-id>adepth2</task-id><tool-use-id>toolu-d2</tool-use-id><status>completed</status></task-notification>" },
        }),
        j({
          type: "assistant", uuid: "d1-a2", parentUuid: "d1-att", isSidechain: true, agentId: "adepth1",
          message: { id: "d1m2", role: "assistant", content: [{ type: "text", text: "depth1 done" }], stop_reason: "end_turn" },
        }),
      ].join("\n")}\n`,
    );

    // Depth-2 child in same flat subagents/ dir
    await writeFile(
      join(env.subagentsDir, "agent-adepth2.meta.json"),
      j({ agentType: "Explore", description: "Read fileC", toolUseId: "toolu-d2", parentAgentId: "adepth1", spawnDepth: 2, finished: true }),
    );
    await writeFile(
      join(env.subagentsDir, "agent-adepth2.jsonl"),
      `${[
        j({ type: "user", uuid: "d2-u1", parentUuid: null, isSidechain: true, agentId: "adepth2", message: { role: "user", content: "read C" } }),
        j({ type: "assistant", uuid: "d2-a1", parentUuid: "d2-u1", isSidechain: true, agentId: "adepth2", message: { id: "d2m1", role: "assistant", content: [{ type: "text", text: "fileC=42" }], stop_reason: "end_turn" } }),
      ].join("\n")}\n`,
    );

    const { session, events } = await openClaudeReplaySession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir, alive: true });
    try {
      const opened = events.filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened");
      const d1 = opened.find((e) => e.sessionId === "toolu-d1");
      const d2 = opened.find((e) => e.sessionId === "toolu-d2");
      expect(d1?.parentSessionId).toBe("claude-main");
      expect(d1?.capabilities).toEqual(["session.subsession"]);
      expect(d2?.parentSessionId).toBe("toolu-d1");
      expect(d2?.toolCallId).toBe("toolu-d2");
      expect(d2?.capabilities).toEqual([]);

      // Depth-1's queued_command `<task-notification>` did NOT leak as a user_message inside depth-1!
      const d1Users = events.flatMap((e) => (e.type === "timeline.item" && e.sessionId === "toolu-d1" && e.item.type === "user_message" ? [e.item.text] : []));
      expect(d1Users).toEqual(["delegate"]);

      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "toolu-d1", state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "toolu-d2", state: "completed" }));
    } finally {
      session.close();
    }
  });

  it("handles failed, foreground Stopped, async still-running, corrupt/missing meta, and half-line JSON cleanly", async () => {
    const sid = "sess-states-1";
    const env = await makeTempClaudeEnv(sid);

    await writeFile(
      env.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "run all" } }),
        // 1. Failed via task-notification
        j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-fail", name: "Agent", input: { description: "fail me" } }], stop_reason: "tool_use" } }),
        j({ type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false, toolUseResult: { isAsync: true, status: "async_launched", agentId: "afail" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-fail", content: "launched" }] } }),
        // 2. Foreground Stopped (`stopped_during_run` + child `[Request interrupted by user]`)
        j({ type: "assistant", uuid: "a2", parentUuid: "r1", isSidechain: false, message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tu-stop", name: "Agent", input: { description: "stop me" } }], stop_reason: "tool_use" } }),
        j({ type: "user", uuid: "r2", parentUuid: "a2", isSidechain: false, toolUseResult: "User rejected tool use", toolCallEnded: "stopped_during_run", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-stop", is_error: true, content: "stopped" }] } }),
        // 3. Async still-running (NO finished: true, NO task-notification, half-line JSON in child!)
        j({ type: "assistant", uuid: "a3", parentUuid: "r2", isSidechain: false, message: { id: "m3", role: "assistant", content: [{ type: "tool_use", id: "tu-async", name: "Agent", input: { description: "still running" } }], stop_reason: "tool_use" } }),
        j({ type: "user", uuid: "r3", parentUuid: "a3", isSidechain: false, toolUseResult: { isAsync: true, status: "async_launched", agentId: "aasync" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-async", content: "Async agent launched" }] } }),
        // 4. Spawn whose meta.json is corrupt/missing AND parent has NO tool_result yet -> must NOT link by guesswork!
        j({ type: "assistant", uuid: "a4", parentUuid: "r3", isSidechain: false, message: { id: "m4", role: "assistant", content: [{ type: "tool_use", id: "tu-late", name: "Agent", input: { description: "late meta" } }], stop_reason: "tool_use" } }),
        // Notification failing tu-fail
        j({ type: "user", uuid: "tn1", parentUuid: "a4", isSidechain: false, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification><task-id>afail</task-id><tool-use-id>tu-fail</tool-use-id><status>failed</status></task-notification>" } }),
      ].join("\n")}\n`,
    );

    // Child 1 (failed, missing meta -> linked via toolUseResult.agentId!)
    await writeFile(join(env.subagentsDir, "agent-afail.jsonl"), `${j({ type: "user", uuid: "f1", parentUuid: null, isSidechain: true, message: { role: "user", content: "fail task" } })}\n`);
    // Child 2 (foreground stopped, meta has no finished)
    await writeFile(join(env.subagentsDir, "agent-astop.meta.json"), j({ toolUseId: "tu-stop", requestShape: "foreground" }));
    await writeFile(
      join(env.subagentsDir, "agent-astop.jsonl"),
      `${[
        j({ type: "user", uuid: "s1", parentUuid: null, isSidechain: true, message: { role: "user", content: "stop task" } }),
        j({ type: "user", uuid: "s2", parentUuid: "s1", isSidechain: true, rowSource: "harness", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
      ].join("\n")}\n`,
    );
    // Child 3 (async still running, corrupt meta falls back to toolUseResult.agentId, contains half-line JSON + trailing partial line)
    await writeFile(join(env.subagentsDir, "agent-aasync.meta.json"), "{corrupt json");
    await writeFile(
      join(env.subagentsDir, "agent-aasync.jsonl"),
      `${j({ type: "user", uuid: "as1", parentUuid: null, isSidechain: true, message: { role: "user", content: "async task" } })}\n{"type":"assistant","truncated\n{"partial_no_newline":true`,
    );
    // Child 4 (late/missing meta AND no toolUseResult.agentId -> must be omitted, never guessed!)
    await writeFile(join(env.subagentsDir, "agent-alate.jsonl"), `${j({ type: "user", uuid: "l1", parentUuid: null, isSidechain: true, message: { role: "user", content: "late task" } })}\n`);

    const { session, events } = await openClaudeReplaySession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir, alive: true });
    try {
      const openedIds = events
        .filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId !== "claude-main")
        .map((e) => e.sessionId);
      expect(openedIds).toEqual(["tu-fail", "tu-stop", "tu-async"]);
      expect(openedIds).not.toContain("tu-late");

      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-fail", state: "failed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-stop", state: "canceled" }));
      // async_launched MUST NOT be marked completed!
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "tu-async", state: "started" }));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === "tu-async" && e.state === "completed")).toBe(false);
      // Valid first line before half-line JSON was parsed cleanly, and tu-stop bound the exact right child file.
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === "tu-async" && e.item.type === "user_message" && e.item.text === "async task")).toBe(true);
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === "tu-stop" && e.item.type === "user_message" && e.item.text === "stop task")).toBe(true);
    } finally {
      session.close();
    }
  });

  it("rejects symlinked subagents dir, symlinked child jsonl/meta escapes, directory masquerading as jsonl, and oversized meta", async () => {
    const sid = "sess-sec-1";
    const env = await makeTempClaudeEnv(sid);
    const outsideFile = join(env.root, "secret.jsonl");
    await writeFile(outsideFile, `${j({ type: "user", uuid: "x1", parentUuid: null, isSidechain: true, message: { role: "user", content: "SECRET" } })}\n`);
    const outsideMeta = join(env.root, "secret.meta.json");
    await writeFile(outsideMeta, j({ toolUseId: "tu-meta-sym" }));

    await writeFile(
      env.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "sec" } }),
        j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-jsonl-sym", name: "Agent", input: { description: "sym jsonl" } }], stop_reason: "tool_use" } }),
        j({ type: "assistant", uuid: "a2", parentUuid: "a1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-meta-sym", name: "Agent", input: { description: "sym meta" } }], stop_reason: "tool_use" } }),
        j({ type: "assistant", uuid: "a3", parentUuid: "a2", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-dir", name: "Agent", input: { description: "dir jsonl" } }], stop_reason: "tool_use" } }),
        j({ type: "assistant", uuid: "a4", parentUuid: "a3", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-bigmeta", name: "Agent", input: { description: "big meta" } }], stop_reason: "tool_use" } }),
      ].join("\n")}\n`,
    );

    // 1. Symlinked jsonl escape
    await writeFile(join(env.subagentsDir, "agent-asym1.meta.json"), j({ toolUseId: "tu-jsonl-sym" }));
    await symlink(outsideFile, join(env.subagentsDir, "agent-asym1.jsonl"));
    // 2. Symlinked meta escape
    await symlink(outsideMeta, join(env.subagentsDir, "agent-asym2.meta.json"));
    await writeFile(join(env.subagentsDir, "agent-asym2.jsonl"), `${j({ type: "user", uuid: "s", parentUuid: null, isSidechain: true, message: { role: "user", content: "ok" } })}\n`);
    // 3. Directory named agent-adir.jsonl
    await writeFile(join(env.subagentsDir, "agent-adir.meta.json"), j({ toolUseId: "tu-dir" }));
    await mkdir(join(env.subagentsDir, "agent-adir.jsonl"));
    // 4. Oversized meta.json (> 64 KiB)
    await writeFile(join(env.subagentsDir, "agent-abig.meta.json"), `${j({ toolUseId: "tu-bigmeta", pad: "x".repeat(MAX_CLAUDE_SUBAGENT_META_BYTES + 128) })}`);
    await writeFile(join(env.subagentsDir, "agent-abig.jsonl"), `${j({ type: "user", uuid: "b", parentUuid: null, isSidechain: true, message: { role: "user", content: "ok" } })}\n`);

    const locator = await claudeAdapter.resolveTranscript({ kind: "id", value: sid }, { cwd: env.cwd, home: env.configDir, env: { CLAUDE_CONFIG_DIR: env.configDir } });
    expect(locator).not.toBeNull();
    const reader = claudeAdapter.openTranscript(locator!);
    const parentSnap = await reader.snapshot();
    reader.close();

    const discovered = await claudeAdapter.subagents!.discover({
      parentLocator: locator!,
      parentSnapshot: parentSnap,
      parentCanonicalId: null,
      parentAgentId: null,
      cwd: env.cwd,
      host: { home: env.configDir, env: { CLAUDE_CONFIG_DIR: env.configDir } },
    });
    expect(discovered).toEqual([]);

    // 5. Symlinked subagents/ directory pointing outside session dir
    const sid2 = "sess-sec-dir";
    const env2 = await makeTempClaudeEnv(sid2);
    await rm(env2.subagentsDir, { recursive: true, force: true });
    const outsideDir = join(env2.root, "outside-subagents");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "agent-ae1.meta.json"), j({ toolUseId: "tu-escape" }));
    await writeFile(join(outsideDir, "agent-ae1.jsonl"), `${j({ type: "user", uuid: "e1", parentUuid: null, isSidechain: true, message: { role: "user", content: "SECRET" } })}\n`);
    await symlink(outsideDir, env2.subagentsDir);
    await writeFile(
      env2.sessionPath,
      `${j({ type: "assistant", uuid: "a1", parentUuid: null, isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-escape", name: "Agent", input: { description: "escape" } }], stop_reason: "tool_use" } })}\n`,
    );
    const loc2 = await claudeAdapter.resolveTranscript({ kind: "id", value: sid2 }, { cwd: env2.cwd, home: env2.configDir, env: { CLAUDE_CONFIG_DIR: env2.configDir } });
    const r2 = claudeAdapter.openTranscript(loc2!);
    const snap2 = await r2.snapshot();
    r2.close();
    const disc2 = await claudeAdapter.subagents!.discover({
      parentLocator: loc2!,
      parentSnapshot: snap2,
      parentCanonicalId: null,
      parentAgentId: null,
      cwd: env2.cwd,
      host: { home: env2.configDir, env: { CLAUDE_CONFIG_DIR: env2.configDir } },
    });
    expect(disc2).toEqual([]);
  });

  it("never leaks sidechain or queue-operation into parent turn state, and transitions to working (without user bubble) on <task-notification>", () => {
    const baseLines = [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Start" } }),
      j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "Started" }], stop_reason: "end_turn" } }),
      j({ type: "assistant", uuid: "side1", parentUuid: "a1", isSidechain: true, message: { id: "ms1", role: "assistant", model: "evil-sidechain-model", content: [{ type: "text", text: "sidechain leak" }], stop_reason: "tool_use" } }),
      j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a1", pendingBackgroundAgentCount: 2 }),
      j({ type: "queue-operation", operation: "enqueue", content: "<task-notification><status>completed</status></task-notification>" }),
      j({ type: "queue-operation", operation: "dequeue" }),
    ];

    // queue-operation and sidechain alone MUST stay idle with completed turn end.
    const beforeNotif = parseClaudeSnapshot(baseLines, "claude:pollute");
    expect(beforeNotif.turnState).toBe("idle");
    expect(beforeNotif.lastTurnEnd).toBe("completed");
    expect(beforeNotif.lastSystemTurnStartId).toBeUndefined();
    expect(beforeNotif.model).toBe("claude-sonnet-4-5");
    expect(beforeNotif.items.filter((i) => i.type === "user_message").map((i) => i.text)).toEqual(["Start"]);
    expect(beforeNotif.items.some((i) => i.type === "assistant_message" && i.text.includes("sidechain leak"))).toBe(false);

    // Once the user <task-notification> entry lands, no user_message bubble is emitted,
    // but parent turnState transitions to working and clears lastTurnEnd.
    const afterNotif = parseClaudeSnapshot(
      [
        ...baseLines,
        j({ type: "user", uuid: "tn1", parentUuid: "td1", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system", message: { role: "user", content: "<task-notification><task-id>a1</task-id><tool-use-id>tu1</tool-use-id><status>completed</status></task-notification>" } }),
      ],
      "claude:pollute",
    );
    expect(afterNotif.turnState).toBe("working");
    expect(afterNotif.lastTurnEnd).toBeUndefined();
    expect(afterNotif.lastTurnEndId).toBeUndefined();
    expect(afterNotif.lastSystemTurnStartId).toBe("tn1");
    expect(afterNotif.items.filter((i) => i.type === "user_message").map((i) => i.text)).toEqual(["Start"]);
  });

  it("ignores human prompts quoting <task-notification> and parses multiple blocks in one task-notification", () => {
    const snap = parseClaudeSnapshot(
      [
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Launch three" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
          message: {
            id: "m1", role: "assistant", stop_reason: "tool_use",
            content: [
              { type: "tool_use", id: "tu-spoof", name: "Agent", input: { description: "still running" } },
              { type: "tool_use", id: "tu-m1", name: "Agent", input: { description: "batch 1" } },
              { type: "tool_use", id: "tu-m2", name: "Agent", input: { description: "batch 2" } },
            ],
          },
        }),
        j({
          type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false,
          toolUseResult: { isAsync: true, status: "async_launched", agentId: "aspoof" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-spoof", content: "launched" }] },
        }),
        j({
          type: "user", uuid: "r2", parentUuid: "r1", isSidechain: false,
          toolUseResult: { isAsync: true, status: "async_launched", agentId: "am1" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-m1", content: "launched" }] },
        }),
        j({
          type: "user", uuid: "r3", parentUuid: "r2", isSidechain: false,
          toolUseResult: { isAsync: true, status: "async_launched", agentId: "am2" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-m2", content: "launched" }] },
        }),
        // Human prompt explicitly quoting `<task-notification>` at start (origin.kind === "human") and mid-text.
        j({
          type: "user", uuid: "u2", parentUuid: "r3", isSidechain: false, origin: { kind: "human" },
          message: { role: "user", content: "<task-notification><tool-use-id>tu-spoof</tool-use-id><status>completed</status></task-notification>" },
        }),
        j({
          type: "user", uuid: "u3", parentUuid: "u2", isSidechain: false,
          message: { role: "user", content: "Please explain <task-notification><tool-use-id>tu-spoof</tool-use-id><status>failed</status></task-notification>" },
        }),
        // Genuine system task-notification carrying TWO blocks in one message.
        j({
          type: "user", uuid: "tn-multi", parentUuid: "u3", isSidechain: false, origin: { kind: "task-notification" },
          message: {
            role: "user",
            content:
              "<task-notification><task-id>am1</task-id><tool-use-id>tu-m1</tool-use-id><status>completed</status></task-notification>\n" +
              "<task-notification><task-id>am2</task-id><tool-use-id>tu-m2</tool-use-id><status>failed</status></task-notification>",
          },
        }),
      ],
      "claude:spoof",
    );
    const byId = new Map((snap.subagentSpawns ?? []).map((s) => [s.toolCallId, s]));
    expect(byId.get("tu-spoof")?.parentOutcome).toBeNull();
    expect(byId.get("tu-m1")?.parentOutcome).toBe("completed");
    expect(byId.get("tu-m2")?.parentOutcome).toBe("failed");
    expect(snap.items.some((i) => i.type === "user_message" && i.text.includes("Please explain"))).toBe(true);
    // The human prompt that STARTS with the tag keeps its row and never counts as a system turn start.
    expect(snap.items.some((i) => i.type === "user_message" && i.text.startsWith("<task-notification><tool-use-id>tu-spoof"))).toBe(true);
    expect(snap.lastSystemTurnStartId).toBe("tn-multi");

    const at = "2026-12-19T10:00:00.000Z";
    const typed = { type: "user", timestamp: at, message: { role: "user", content: "<task-notification> what is this?" } };
    expect(foldClaudeTranscriptLines(EMPTY_SUMMARY, [j({ ...typed, origin: { kind: "human" } })]).lastUserAt).toBe(at);
    expect(foldClaudeTranscriptLines(EMPTY_SUMMARY, [j(typed)]).lastUserAt).toBeNull();
  });

  it("settles a spawn from a queued <task-notification> recorded as content blocks", () => {
    const notice = "<task-notification><tool-use-id>tu-q</tool-use-id><status>completed</status></task-notification>";
    const snap = parseClaudeSnapshot(
      [
        j({ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "Launch" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1",
          message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-q", name: "Agent", input: { run_in_background: true } }] },
        }),
        j({
          type: "attachment", uuid: "att-tn", parentUuid: "a1",
          attachment: { type: "queued_command", commandMode: "task-notification", prompt: [{ type: "text", text: notice }] },
        }),
      ],
      "claude:queued-notif",
    );
    expect(snap.subagentSpawns?.map((s) => [s.toolCallId, s.parentOutcome])).toEqual([["tu-q", "completed"]]);
    expect(snap.items.filter((i) => i.type === "user_message")).toHaveLength(1);
  });

  it("settles every spawn when <task-notification> results exceed 16 KiB", () => {
    const ids = ["tu-long", "tu-next"];
    const block = (id: string) =>
      `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<result>${"r".repeat(20_000)}</result>\n</task-notification>`;
    const snap = parseClaudeSnapshot(
      [
        j({ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "Launch" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1",
          message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: ids.map((id) => ({ type: "tool_use", id, name: "Agent", input: { run_in_background: true } })) },
        }),
        j({ type: "user", uuid: "tn", parentUuid: "a1", origin: { kind: "task-notification" }, message: { role: "user", content: ids.map(block).join("\n") } }),
      ],
      "claude:long-notif",
    );
    expect(snap.subagentSpawns?.map((s) => [s.toolCallId, s.parentOutcome])).toEqual(ids.map((id) => [id, "completed"]));
  });

  it("discovers the most recent linked agents and a still-unlinked one regardless of directory order", async () => {
    const env = await makeTempClaudeEnv("sess-many");
    await writeFile(env.sessionPath, "{}\n");
    const total = MAX_CLAUDE_SUBAGENT_CANDIDATES + 144;
    // Scrambled names so that directory order (sorted or hashed) never matches spawn order.
    const agentId = (i: number) => `a${createHash("sha256").update(String(i)).digest("hex").slice(0, 16)}`;
    await Promise.all(
      Array.from({ length: total }, async (_, i) => {
        await writeFile(join(env.subagentsDir, `agent-${agentId(i)}.meta.json`), j({ toolUseId: `tu-${i}` }));
        await writeFile(join(env.subagentsDir, `agent-${agentId(i)}.jsonl`), "{}\n");
      }),
    );
    const subagentSpawns = Array.from({ length: total }, (_, i) => ({
      toolCallId: `tu-${i}`, timelineItemId: `item-${i}`, parentOutcome: null,
      // The newest spawn is a running foreground agent: no result yet, so only meta.json links it.
      ...(i === total - 1 ? {} : { linkedChildId: agentId(i) }),
    }));
    const found = await claudeAdapter.subagents!.discover({
      parentLocator: { path: env.sessionPath, nativeSessionKey: "sess-many" },
      parentSnapshot: { ...parseClaudeSnapshot([], "claude:many"), subagentSpawns } as unknown as TranscriptSnapshot,
      parentCanonicalId: null, parentAgentId: null, cwd: env.cwd,
      host: { home: env.configDir, env: { CLAUDE_CONFIG_DIR: env.configDir } },
    });
    expect(found.map((d) => d.toolCallId)).toEqual(subagentSpawns.slice(-(MAX_CLAUDE_SUBAGENT_CANDIDATES + 1)).map((s) => s.toolCallId));
  });

  it("renders ExitPlanMode (inline and confined planFilePath fallback) inside a subagent transcript and cancels both ExitPlanMode and subagent spawns on interrupt", async () => {
    const sid = "sess-subagent-plan-1";
    const env = await makeTempClaudeEnv(sid);
    const plansDir = join(env.configDir, "plans");
    await mkdir(plansDir, { recursive: true });
    const fallbackPlanFile = join(plansDir, "sub-plan.md");
    await writeFile(fallbackPlanFile, "# Subagent Fallback Plan\n\n- Verify merge\n", "utf8");

    await writeFile(
      env.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Plan inside subagent" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
          message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu-plan-sub", name: "Agent", input: { subagent_type: "Plan", description: "Draft plan" } }], stop_reason: "tool_use" },
        }),
        j({
          type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false,
          toolUseResult: { status: "completed", agentId: "aplan1" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-plan-sub", content: "Plan finished" }] },
        }),
        j({
          type: "assistant", uuid: "a2", parentUuid: "r1", isSidechain: false,
          message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" },
        }),
        j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a2" }),
      ].join("\n")}\n`,
    );

    await writeFile(
      join(env.subagentsDir, "agent-aplan1.meta.json"),
      j({ agentType: "Plan", description: "Draft plan", toolUseId: "toolu-plan-sub", spawnDepth: 1 }),
    );
    await writeFile(
      join(env.subagentsDir, "agent-aplan1.jsonl"),
      `${[
        j({ type: "user", uuid: "sp-u1", parentUuid: null, isSidechain: true, sessionId: sid, agentId: "aplan1", message: { role: "user", content: "Draft a plan" } }),
        j({
          type: "assistant", uuid: "sp-a1", parentUuid: "sp-u1", isSidechain: true, sessionId: sid, agentId: "aplan1",
          message: {
            id: "spm1", role: "assistant", stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tu-sub-plan-inline", name: "ExitPlanMode", input: { plan: "# Subagent Inline Plan\n\n1. Step one" } }],
          },
        }),
        j({
          type: "user", uuid: "sp-r1", parentUuid: "sp-a1", isSidechain: true, sessionId: sid, agentId: "aplan1",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-sub-plan-inline", content: "Approved" }] },
        }),
        j({
          type: "assistant", uuid: "sp-a2", parentUuid: "sp-r1", isSidechain: true, sessionId: sid, agentId: "aplan1",
          message: {
            id: "spm2", role: "assistant", stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tu-sub-plan-file", name: "ExitPlanMode", input: { planFilePath: fallbackPlanFile } }],
          },
        }),
        j({
          type: "user", uuid: "sp-r2", parentUuid: "sp-a2", isSidechain: true, sessionId: sid, agentId: "aplan1",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-sub-plan-file", is_error: true, content: "Rejected" }] },
        }),
        // Still running: an ended sub-agent replays only its start and outcome, not the plan rows asserted below.
      ].join("\n")}\n`,
    );

    const { session, events } = await openClaudeReplaySession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir, alive: true });
    try {
      const childPlanItems = events.flatMap((e) =>
        e.type === "timeline.item" && e.sessionId === "toolu-plan-sub" && e.item.type === "tool_call" && e.item.detail.type === "plan"
          ? [e.item]
          : [],
      );
      expect(childPlanItems).toEqual([
        {
          type: "tool_call",
          id: `claude:${sid}:sub:aplan1:["sp-a1","tool",0]`,
          callId: "tu-sub-plan-inline",
          name: "plan",
          detail: { type: "plan", text: "# Subagent Inline Plan\n\n1. Step one" },
          metadata: { approved: true },
          status: "completed",
          error: null,
        },
        {
          type: "tool_call",
          id: `claude:${sid}:sub:aplan1:["sp-a2","tool",0]`,
          callId: "tu-sub-plan-file",
          name: "plan",
          detail: { type: "plan", text: "# Subagent Fallback Plan\n\n- Verify merge" },
          metadata: { approved: false },
          status: "completed",
          error: null,
        },
      ]);
      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      session.close();
    }

    // Interrupt in a turn with BOTH pending ExitPlanMode and pending foreground Agent spawn cancels both.
    const interruptedSnap = parseClaudeSnapshot(
      [
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Plan and delegate" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
          message: {
            id: "m1", role: "assistant", stop_reason: "tool_use",
            content: [
              { type: "tool_use", id: "tu-int-plan", name: "ExitPlanMode", input: { plan: "# Interrupted Plan" } },
              { type: "tool_use", id: "tu-int-sub", name: "Agent", input: { subagent_type: "Explore", description: "Interrupted child" } },
            ],
          },
        }),
        j({
          type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false, rowSource: "harness",
          message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
        }),
      ],
      "claude:int-both",
    );
    const planItem = interruptedSnap.items.find((i) => i.type === "tool_call" && i.callId === "tu-int-plan");
    const subItem = interruptedSnap.items.find((i) => i.type === "tool_call" && i.callId === "tu-int-sub");
    expect(planItem).toMatchObject({ name: "plan", status: "canceled", detail: { type: "plan", text: "# Interrupted Plan" } });
    expect(subItem).toMatchObject({ name: "Agent", status: "canceled" });
    expect(interruptedSnap.subagentSpawns).toEqual([
      expect.objectContaining({ toolCallId: "tu-int-sub", parentOutcome: "canceled" }),
    ]);
  });

  it("renders full SubagentHandback report as assistant_message only in subagent transcripts and fails closed on errors, interrupts, malformed input, and main-thread calls", async () => {
    const sid = "sess-handback-1";
    const env = await makeTempClaudeEnv(sid);
    const fullReport = `# Detailed Analysis\n\n${"Finding paragraph with exact verification details. ".repeat(110)}END_MARKER_5500`;
    expect(fullReport.length).toBeGreaterThan(5000);

    await writeFile(
      env.sessionPath,
      `${[
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Analyze repo" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
          message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu-hb", name: "Agent", input: { subagent_type: "Explore", description: "Full report" } }], stop_reason: "tool_use" },
        }),
        j({
          type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false,
          toolUseResult: { status: "completed", agentId: "ahb1" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-hb", content: fullReport }] },
        }),
        j({
          type: "assistant", uuid: "a2", parentUuid: "r1", isSidechain: false,
          message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Summary done." }], stop_reason: "end_turn" },
        }),
        j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a2" }),
      ].join("\n")}\n`,
    );

    await writeFile(
      join(env.subagentsDir, "agent-ahb1.meta.json"),
      j({ agentType: "Explore", description: "Full report", toolUseId: "toolu-hb", spawnDepth: 1, finished: true }),
    );
    await writeFile(
      join(env.subagentsDir, "agent-ahb1.jsonl"),
      `${[
        j({ type: "user", uuid: "hb-u1", parentUuid: null, isSidechain: true, sessionId: sid, agentId: "ahb1", timestamp: "2026-12-19T10:00:01.000Z", message: { role: "user", content: "Analyze" } }),
        j({
          type: "assistant", uuid: "hb-a1", parentUuid: "hb-u1", isSidechain: true, sessionId: sid, agentId: "ahb1", timestamp: "2026-12-19T10:00:02.000Z",
          message: { id: "hbm1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-hb-ok", name: "SubagentHandback", input: { message: fullReport } }] },
        }),
        j({
          type: "user", uuid: "hb-r1", parentUuid: "hb-a1", isSidechain: true, sessionId: sid, agentId: "ahb1", timestamp: "2026-12-19T10:00:02.100Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-hb-ok", content: "Your report is noted. It goes out unless you are told that it was not sent." }] },
        }),
        // Refused duplicate SubagentHandback (is_error: true) -> failed tool_call, NO assistant_message.
        j({
          type: "assistant", uuid: "hb-a2", parentUuid: "hb-r1", isSidechain: true, sessionId: sid, agentId: "ahb1", timestamp: "2026-12-19T10:00:03.000Z",
          message: { id: "hbm2", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-hb-dup", name: "SubagentHandback", input: { message: "Duplicate should never appear as assistant message" } }] },
        }),
        j({
          type: "user", uuid: "hb-r2", parentUuid: "hb-a2", isSidechain: true, sessionId: sid, agentId: "ahb1", timestamp: "2026-12-19T10:00:03.100Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-hb-dup", is_error: true, content: "Not sent: this script has already reported." }] },
        }),
        // Malformed empty message -> normal tool_call fallback.
        j({
          type: "assistant", uuid: "hb-a3", parentUuid: "hb-r2", isSidechain: true, sessionId: sid, agentId: "ahb1",
          message: { id: "hbm3", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-hb-empty", name: "SubagentHandback", input: { message: "   " } }] },
        }),
        j({
          type: "user", uuid: "hb-r3", parentUuid: "hb-a3", isSidechain: true, sessionId: sid, agentId: "ahb1",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-hb-empty", content: "Ignored" }] },
        }),
      ].join("\n")}\n`,
    );

    const { session, events } = await openClaudeReplaySession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir, alive: true });
    try {
      const childItems = events.flatMap((e) => (e.type === "timeline.item" && e.sessionId === "toolu-hb" ? [e.item] : []));
      const childAssistants = childItems.filter((i): i is Extract<typeof i, { type: "assistant_message" }> => i.type === "assistant_message");
      expect(childAssistants).toEqual([
        { type: "assistant_message", id: `claude:${sid}:sub:ahb1:["hb-a1","assistant",0]`, text: fullReport },
      ]);
      // No tool_call for the successful handback; failed tool_call for the refused duplicate; normal tool_call for blank message.
      const childToolCalls = childItems.filter((i): i is Extract<typeof i, { type: "tool_call" }> => i.type === "tool_call");
      expect(childToolCalls.map((t) => [t.callId, t.status, t.error])).toEqual([
        ["tu-hb-dup", "failed", "Not sent: this script has already reported."],
        ["tu-hb-empty", "completed", null],
      ]);
      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      session.close();
    }

    // Pending SubagentHandback (before tool_result) emits nothing yet; turn interrupt drops it with NO assistant_message.
    const pendingLines = [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "Work" } }),
      j({
        type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: true,
        message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-hb-pend", name: "SubagentHandback", input: { message: "Not confirmed yet" } }] },
      }),
    ];
    const pendingSnap = parseClaudeSnapshot(pendingLines, "claude:hb-pend", undefined, { includeSidechain: true });
    expect(pendingSnap.items.some((i) => i.type === "assistant_message")).toBe(false);
    expect(pendingSnap.items.some((i) => i.type === "tool_call")).toBe(false);

    const interruptedBeforeResult = parseClaudeSnapshot(
      [
        ...pendingLines,
        j({ type: "user", uuid: "r1", parentUuid: "a1", isSidechain: true, rowSource: "harness", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
      ],
      "claude:hb-int",
      undefined,
      { includeSidechain: true },
    );
    expect(interruptedBeforeResult.items.some((i) => i.type === "assistant_message")).toBe(false);

    const interruptedToolResult = parseClaudeSnapshot(
      [
        ...pendingLines,
        j({ type: "user", uuid: "r1", parentUuid: "a1", isSidechain: true, toolUseResult: { interrupted: true }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-hb-pend", is_error: true, content: "interrupted" }] } }),
      ],
      "claude:hb-int-res",
      undefined,
      { includeSidechain: true },
    );
    expect(interruptedToolResult.items.some((i) => i.type === "assistant_message")).toBe(false);
    expect(interruptedToolResult.items.find((i) => i.type === "tool_call")).toMatchObject({ callId: "tu-hb-pend", status: "canceled", error: null });

    // Main-thread transcript MUST NEVER convert SubagentHandback to assistant_message.
    const mainThreadSnap = parseClaudeSnapshot(
      [
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Main" } }),
        j({
          type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false,
          message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu-hb-main", name: "SubagentHandback", input: { message: "Main thread tool call" } }] },
        }),
        j({
          type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false,
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-hb-main", content: "OK" }] },
        }),
      ],
      "claude:hb-main",
    );
    expect(mainThreadSnap.items.some((i) => i.type === "assistant_message")).toBe(false);
    expect(mainThreadSnap.items.find((i) => i.type === "tool_call")).toMatchObject({ callId: "tu-hb-main", name: "SubagentHandback", status: "completed" });
  });
});
