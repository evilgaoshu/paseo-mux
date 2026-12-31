import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter, createClaudeIncrementalParser, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import type { TranscriptSnapshot } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const j = (obj: Record<string, unknown>) => JSON.stringify(obj);

async function makeTempSession(sessionId: string, initialLines: readonly string[], cwd = "/work/repo") {
  const root = await mkdtemp(join(tmpdir(), "pmx-claude-tn-"));
  tempDirs.push(root);
  const configDir = join(root, "claude-config");
  const projectDir = join(configDir, "projects", encodeClaudeCwd(cwd));
  await mkdir(projectDir, { recursive: true });
  const sessionPath = join(projectDir, `${sessionId}.jsonl`);
  await writeFile(sessionPath, `${initialLines.join("\n")}\n`);
  return { root, configDir, sessionPath, cwd };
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

async function openLiveClaudeSession(params: { sessionId: string; cwd: string; configDir: string }) {
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = params.configDir;
  const agent = makeClaudeAgent(params.sessionId, params.cwd);
  const events: ProviderEvent[] = [];
  const terminalWrites: string[] = [];
  const session = new MuxHarnessSession("claude-tn-main", bindingOf(agent, claudeAdapter), {
    adapter: claudeAdapter,
    host: { home: params.configDir, env: { CLAUDE_CONFIG_DIR: params.configDir } },
    listAgents: async () => [agent],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.send_text" || method === "pane.send_keys" || method === "pane.guarded_send_keys" || method === "agent.prompt") {
        terminalWrites.push(method);
        return { type: "ok" };
      }
      if (method === "pane.read") {
        return { type: "pane_content", content: "❯ \n", screen_hash: "h1" };
      }
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: "tmux:%1",
          foreground_process_group_id: process.pid,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: process.pid, name: "claude", argv: ["claude"] }],
        },
      };
    }),
    readProcessInstanceId: async () => `pid:${process.pid}:1000`,
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (ev) => events.push(ev),
  });
  try {
    await session.open(makeSessionConfig(params.cwd), "replay");
    return { session, events, terminalWrites, agent };
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  }
}

describe("Claude <task-notification> background task turn lifecycle (P1-1)", () => {
  it("Scenario A: emits started and completed when <task-notification> and Claude reply land while backend stays idle (single-poll and two-poll)", async () => {
    const sid = "sess-tn-a";
    const env = await makeTempSession(sid, [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Launch bg task" } }),
      j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Launched." }], stop_reason: "end_turn" } }),
      j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a1" }),
    ]);

    const { session, events } = await openLiveClaudeSession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir });
    try {
      const beforeCount = events.length;

      // Single-poll short turn: <task-notification> + reply + turn_duration arrive together while backend stays idle.
      await appendFile(
        env.sessionPath,
        `${[
          j({ type: "user", uuid: "tn1", parentUuid: "td1", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system", message: { role: "user", content: "<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>" } }),
          j({ type: "assistant", uuid: "a2", parentUuid: "tn1", isSidechain: false, message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Background task 1 finished." }], stop_reason: "end_turn" } }),
          j({ type: "system", subtype: "turn_duration", uuid: "td2", parentUuid: "a2" }),
        ].join("\n")}\n`,
      );
      await session.live.readTranscript();

      const afterFirst = events.slice(beforeCount);
      const turns1 = afterFirst
        .filter((e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn")
        .map((e) => e.state);
      expect(turns1).toEqual(["started", "completed"]);
      expect(afterFirst.some((e) => e.type === "timeline.item" && e.item.type === "user_message")).toBe(false);
      expect(afterFirst.some((e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "Background task 1 finished.")).toBe(true);

      // Two-poll turn: poll 1 sees only <task-notification> (stays started); poll 2 sees reply (completes).
      const beforeTwo = events.length;
      await appendFile(
        env.sessionPath,
        `${j({ type: "user", uuid: "tn2", parentUuid: "td2", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system", message: { role: "user", content: "<task-notification><task-id>bg2</task-id><status>completed</status></task-notification>" } })}\n`,
      );
      await session.live.readTranscript();
      const midTurns = events.slice(beforeTwo)
        .filter((e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn")
        .map((e) => e.state);
      expect(midTurns).toEqual(["started"]);

      await appendFile(
        env.sessionPath,
        `${[
          j({ type: "assistant", uuid: "a3", parentUuid: "tn2", isSidechain: false, message: { id: "m3", role: "assistant", content: [{ type: "text", text: "Background task 2 finished." }], stop_reason: "end_turn" } }),
          j({ type: "system", subtype: "turn_duration", uuid: "td3", parentUuid: "a3" }),
        ].join("\n")}\n`,
      );
      await session.live.readTranscript();
      const allTwoTurns = events.slice(beforeTwo)
        .filter((e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn")
        .map((e) => e.state);
      expect(allTwoTurns).toEqual(["started", "completed"]);
    } finally {
      session.close();
    }
  });

  it("does not open or hold a turn for a <task-notification> that is only recorded (queueTranscriptOnly)", async () => {
    const sid = "sess-tn-recorded";
    const recorded = (uuid: string, parentUuid: string) =>
      j({ type: "user", uuid, parentUuid, isSidechain: false, origin: { kind: "task-notification" }, promptSource: "system", queueTranscriptOnly: true, message: { role: "user", content: "<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>" } });
    const env = await makeTempSession(sid, [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Launch bg task" } }),
      j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Launched." }], stop_reason: "end_turn" } }),
      j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a1" }),
    ]);
    const { session, events, agent } = await openLiveClaudeSession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir });
    const turnsSince = (from: number) => events.slice(from).flatMap((e) => (e.type === "session.turn" ? [e.state] : []));
    try {
      // Idle: the recorded row alone starts nothing.
      const beforeIdle = events.length;
      await appendFile(env.sessionPath, `${recorded("tn1", "td1")}\n`);
      await session.live.reconcile();
      expect(turnsSince(beforeIdle)).toEqual([]);
      expect(session.state.snapshot?.turnState).toBe("idle");

      // A running turn ends although the recorded row lands right behind its end.
      const beforeTurn = events.length;
      agent.agent_status = "working";
      await session.live.reconcile();
      expect(turnsSince(beforeTurn)).toEqual(["started"]);
      await appendFile(
        env.sessionPath,
        `${[
          j({ type: "assistant", uuid: "a2", parentUuid: "tn1", isSidechain: false, message: { id: "m2", role: "assistant", content: [{ type: "text", text: "The sub-agent is done." }], stop_reason: "end_turn" } }),
          j({ type: "system", subtype: "turn_duration", uuid: "td2", parentUuid: "a2" }),
          recorded("tn2", "td2"),
          j({ type: "system", subtype: "away_summary", uuid: "aw1", parentUuid: "tn2", content: "Recap" }),
        ].join("\n")}\n`,
      );
      agent.agent_status = "idle";
      await session.live.reconcile();
      expect(turnsSince(beforeTurn)).toEqual(["started", "completed"]);
      expect(events.some((e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.text.includes("task-notification"))).toBe(false);
    } finally {
      session.close();
    }

    // During a turn it does not end the turn either.
    const midTurn = parseClaudeSnapshot(
      [j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Go on" } }), recorded("tn1", "u1")],
      "claude:recorded",
    );
    expect(midTurn.turnState).toBe("working");
  });

  it("Scenario B: rejects Paseo prompt with not_written and zero terminal writes when <task-notification> arrives while backend is still idle", async () => {
    const sid = "sess-tn-b";
    const env = await makeTempSession(sid, [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Start" } }),
      j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Waiting" }], stop_reason: "end_turn" } }),
      j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a1" }),
    ]);

    const { session, events, terminalWrites } = await openLiveClaudeSession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir });
    try {
      // Sub-case B1: reconcile reads <task-notification> first -> prompt rejected immediately with "Agent is already working" / not_written.
      await appendFile(
        env.sessionPath,
        `${j({ type: "user", uuid: "tn1", parentUuid: "td1", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system", message: { role: "user", content: "<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>" } })}\n`,
      );
      await session.live.readTranscript();

      const beforeB1 = events.length;
      await session.prompt({
        clientMessageId: "msg-b1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello while task-notif active" }] },
      });
      const resB1 = events.slice(beforeB1).find((e): e is Extract<ProviderEvent, { type: "session.prompt_result" }> => e.type === "session.prompt_result");
      expect(resB1?.result.type).toBe("failed");
      if (resB1?.result.type === "failed") {
        expect(resB1.result.error.code).toBe("not_written");
        expect(resB1.result.error.message).toBe("Agent is already working");
      }
      expect(terminalWrites).toEqual([]);

      // Complete turn 1, then test Sub-case B2: prompt races BEFORE reconcile sees tn2 -> readTranscript() inside prompt catches it.
      await appendFile(
        env.sessionPath,
        `${[
          j({ type: "assistant", uuid: "a2", parentUuid: "tn1", isSidechain: false, message: { id: "m2", role: "assistant", content: [{ type: "text", text: "Done 1" }], stop_reason: "end_turn" } }),
          j({ type: "system", subtype: "turn_duration", uuid: "td2", parentUuid: "a2" }),
        ].join("\n")}\n`,
      );
      await session.live.readTranscript();

      await appendFile(
        env.sessionPath,
        `${j({ type: "user", uuid: "tn2", parentUuid: "td2", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system", message: { role: "user", content: "<task-notification><task-id>bg2</task-id><status>completed</status></task-notification>" } })}\n`,
      );
      // Do NOT call readTranscript() before prompt()!
      const beforeB2 = events.length;
      await session.prompt({
        clientMessageId: "msg-b2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Race prompt" }] },
      });
      const resB2 = events.slice(beforeB2).find((e): e is Extract<ProviderEvent, { type: "session.prompt_result" }> => e.type === "session.prompt_result");
      expect(resB2?.result.type).toBe("failed");
      if (resB2?.result.type === "failed") {
        expect(resB2.result.error.code).toBe("not_written");
      }
      expect(terminalWrites).toEqual([]);
    } finally {
      session.close();
    }
  });

  it("never correlates <task-notification> with pending Paseo prompts, handles mid-turn attachment notifications, and blocks false tail replacement", async () => {
    const sid = "sess-tn-pending";
    const env = await makeTempSession(sid, [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Init" } }),
      j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Ready" }], stop_reason: "end_turn" } }),
      j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a1" }),
    ]);

    const { session } = await openLiveClaudeSession({ sessionId: sid, cwd: env.cwd, configDir: env.configDir });
    try {
      // Simulate an unmatched Paseo prompt in state.pending + uncorrelatedPrompts + pendingSteers.
      const baselineUserIds = new Set(session.state.snapshot?.items.filter((i) => i.type === "user_message").map((i) => i.id) ?? []);
      const baselineChainHead = session.state.snapshot?.chainHead ?? null;
      const now = Date.now();
      session.state.pending = {
        clientMessageId: "paseo-msg-1",
        text: "My real prompt",
        previousUserIds: baselineUserIds,
        baselineChainHead,
        baselineTurnState: "idle",
      };
      session.state.uncorrelatedPrompts.push({
        clientMessageId: "paseo-old-1",
        text: "Old prompt",
        previousUserIds: baselineUserIds,
        idleSince: null,
      });
      session.state.pendingSteers.push({
        id: "steer-1",
        clientMessageId: "steer-1",
        text: "Steer text",
        previousUserIds: baselineUserIds,
        queuedAt: new Date(now).toISOString(),
        idleSince: null,
      });

      await appendFile(
        env.sessionPath,
        `${j({ type: "user", uuid: "tn1", parentUuid: "td1", isSidechain: false, origin: { kind: "task-notification" }, turnOrigin: "task_notification", promptSource: "system", message: { role: "user", content: "<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>" } })}\n`,
      );
      await session.live.readTranscript();

      // NONE of the Paseo prompt queues may be consumed by <task-notification>.
      expect(session.state.pending?.clientMessageId).toBe("paseo-msg-1");
      expect(session.state.uncorrelatedPrompts.map((p) => p.clientMessageId)).toEqual(["paseo-old-1"]);
      expect(session.state.pendingSteers.map((s) => s.id)).toEqual(["steer-1"]);
    } finally {
      session.close();
    }

    // Mid-turn attachment queued_command <task-notification>: no user_message, turnState working, lastSystemTurnStartId set, and Esc cancels cleanly.
    const attLines = [
      j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Start" } }),
      j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Done" }], stop_reason: "end_turn" } }),
      j({ type: "system", subtype: "turn_duration", uuid: "td1", parentUuid: "a1" }),
      j({ type: "attachment", uuid: "att-tn", parentUuid: "td1", isSidechain: false, attachment: { type: "queued_command", commandMode: "prompt", prompt: "<task-notification><task-id>bg9</task-id><status>completed</status></task-notification>" } }),
    ];
    const attSnap = parseClaudeSnapshot(attLines, "claude:att-tn");
    expect(attSnap.turnState).toBe("working");
    expect(attSnap.lastTurnEnd).toBeUndefined();
    expect(attSnap.lastSystemTurnStartId).toBe("att-tn");
    expect(attSnap.items.filter((i) => i.type === "user_message").map((i) => i.text)).toEqual(["Start"]);

    // Interrupt right after attachment <task-notification> is classified as esc interrupt (not leaked as user_message).
    const attInterrupted = parseClaudeSnapshot(
      [
        ...attLines,
        j({ type: "user", uuid: "int1", parentUuid: "att-tn", isSidechain: false, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
      ],
      "claude:att-tn",
    );
    expect(attInterrupted.turnState).toBe("idle");
    expect(attInterrupted.lastTurnEnd).toBe("aborted");
    expect(attInterrupted.items.filter((i) => i.type === "user_message").map((i) => i.text)).toEqual(["Start"]);

    // Branch replacement guard: a <task-notification> attachment after an unanswered prompt prevents silent tail replacement.
    const parser = createClaudeIncrementalParser("claude:tn-branch");
    const st = parser.createState({ path: "/tmp/tn-branch.jsonl" });
    parser.fold(
      st,
      [
        j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Prompt 1" } }),
        j({ type: "attachment", uuid: "att-tn", parentUuid: "u1", isSidechain: false, attachment: { type: "queued_command", prompt: "<task-notification><status>completed</status></task-notification>" } }),
      ],
      0,
      { path: "/tmp/tn-branch.jsonl" },
    );
    const snapBefore = parser.toSnapshot(st, { path: "/tmp/tn-branch.jsonl" });
    parser.fold(
      st,
      [j({ type: "user", uuid: "u2", parentUuid: null, isSidechain: false, message: { role: "user", content: "Prompt 2" } })],
      2,
      { path: "/tmp/tn-branch.jsonl" },
    );
    const snapAfter = parser.toSnapshot(st, { path: "/tmp/tn-branch.jsonl" });
    expect(snapAfter.extendsPrevious!(snapBefore as TranscriptSnapshot)).toBe(false);
  });
});
