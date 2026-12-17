import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { TURN_STATE_UNKNOWN_NOTICE_ID } from "../server/busy-verdict.js";
import { codexAdapter, openCodexTranscript } from "../server/harness/codex/adapter.js";
import { createCodexIncrementalParser, parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import type { HarnessAdapter, PromptDelivery } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

let dir: string;
const sessions: MuxHarnessSession[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "codex-early-stop-test-"));
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await rm(dir, { recursive: true, force: true });
});

function assertBatchIncrementalParity(lines: readonly string[], namespace: string, expectedSessionId?: string) {
  const parser = createCodexIncrementalParser({
    namespace,
    ...(expectedSessionId ? { expectedSessionId } : {}),
  });
  const state = parser.createState({ path: "/tmp/codex-parity.jsonl" });
  for (let i = 0; i < lines.length; i++) {
    parser.fold(state, [lines[i]!], i, { path: "/tmp/codex-parity.jsonl" });
    expect(parser.toSnapshot(state, { path: "/tmp/codex-parity.jsonl" })).toEqual(
      parseCodexSnapshot(lines.slice(0, i + 1), {
        namespace,
        ...(expectedSessionId ? { expectedSessionId } : {}),
      }),
    );
  }
}

describe("Codex pending-tool cleanup & early-stop transcript state (#395)", () => {
  it("clears pendingTools on event_msg:error so a subsequent completed turn does not stay stuck working", () => {
    const lines = [
      line({ timestamp: "2026-12-14T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-err-tool" } }),
      // Turn 1: tool call starts, then turn fails with event_msg:error before any output is logged.
      line({ timestamp: "2026-12-14T10:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-14T10:00:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "Run build" }] },
      }),
      line({
        timestamp: "2026-12-14T10:00:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: '{"cmd":"npm test"}' },
      }),
      line({
        timestamp: "2026-12-14T10:00:03.000Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "error", turn_id: "t1", message: "Stream disconnected" },
      }),
      // Turn 2: normal completed turn.
      line({ timestamp: "2026-12-14T10:01:00.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
      line({
        timestamp: "2026-12-14T10:01:00.100Z",
        ordinal: 6,
        type: "response_item",
        payload: { type: "message", id: "u2", role: "user", content: [{ type: "input_text", text: "Reply OK" }] },
      }),
      line({
        timestamp: "2026-12-14T10:01:01.000Z",
        ordinal: 7,
        type: "response_item",
        payload: { type: "message", id: "a2", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "OK" }] },
      }),
      line({ timestamp: "2026-12-14T10:01:01.100Z", ordinal: 8, type: "event_msg", payload: { type: "task_complete", turn_id: "t2" } }),
    ];

    const afterTurn1 = parseCodexSnapshot(lines.slice(0, 5), { namespace: "codex:s-err-tool" });
    expect(afterTurn1.turnState).toBe("idle");
    expect(afterTurn1.lastTurnEnd).toBe("error");
    expect(afterTurn1.items.find((i) => i.type === "tool_call")).toMatchObject({ status: "canceled", error: null });

    const afterTurn2 = parseCodexSnapshot(lines, { namespace: "codex:s-err-tool" });
    expect(afterTurn2.turnState).toBe("idle");
    expect(afterTurn2.lastTurnEnd).toBe("completed");
    expect(afterTurn2.lastTurnEndId).toBe("t2");

    assertBatchIncrementalParity(lines, "codex:s-err-tool", "s-err-tool");
  });

  it("clears pendingTools on event_msg:task_complete (both with and without error)", () => {
    const lines = [
      line({ timestamp: "2026-12-14T10:05:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-tc-tool" } }),
      // Turn 1: custom_tool_call without output, ended by task_complete with error
      line({ timestamp: "2026-12-14T10:05:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-14T10:05:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "ct1", name: "apply_patch", input: "*** Update File: a.ts\n@@\n-1\n+2" },
      }),
      line({
        timestamp: "2026-12-14T10:05:02.000Z",
        ordinal: 3,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t1", error: { message: "Tool execution failed" } },
      }),
      // Turn 2: clean completion must be idle (not poisoned by Turn 1)
      line({ timestamp: "2026-12-14T10:06:00.000Z", ordinal: 4, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
      line({
        timestamp: "2026-12-14T10:06:00.500Z",
        ordinal: 5,
        type: "response_item",
        payload: { type: "message", id: "a2", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "Done" }] },
      }),
      line({ timestamp: "2026-12-14T10:06:01.000Z", ordinal: 6, type: "event_msg", payload: { type: "task_complete", turn_id: "t2" } }),
      // Turn 3: unmatched function_call ended by clean task_complete must also settle idle immediately
      line({ timestamp: "2026-12-14T10:07:00.000Z", ordinal: 7, type: "event_msg", payload: { type: "task_started", turn_id: "t3" } }),
      line({
        timestamp: "2026-12-14T10:07:00.500Z",
        ordinal: 8,
        type: "response_item",
        payload: { type: "function_call", call_id: "fc3", name: "shell", arguments: '{"command":["echo","hi"]}' },
      }),
      line({ timestamp: "2026-12-14T10:07:01.000Z", ordinal: 9, type: "event_msg", payload: { type: "task_complete", turn_id: "t3" } }),
    ];

    const afterTurn1 = parseCodexSnapshot(lines.slice(0, 4), { namespace: "codex:s-tc-tool" });
    expect(afterTurn1.turnState).toBe("idle");
    expect(afterTurn1.lastTurnEnd).toBe("error");
    expect(afterTurn1.items.find((i) => i.type === "tool_call")).toMatchObject({ status: "canceled", error: null });

    const afterTurn2 = parseCodexSnapshot(lines.slice(0, 7), { namespace: "codex:s-tc-tool" });
    expect(afterTurn2.turnState).toBe("idle");
    expect(afterTurn2.lastTurnEnd).toBe("completed");
    expect(afterTurn2.lastTurnEndId).toBe("t2");

    const afterTurn3 = parseCodexSnapshot(lines, { namespace: "codex:s-tc-tool" });
    expect(afterTurn3.turnState).toBe("idle");
    expect(afterTurn3.lastTurnEnd).toBe("completed");
    expect(afterTurn3.lastTurnEndId).toBe("t3");
    const tools = afterTurn3.items.filter((i) => i.type === "tool_call");
    expect(tools).toHaveLength(2);
    expect(tools[1]).toMatchObject({ status: "canceled", error: null });

    assertBatchIncrementalParity(lines, "codex:s-tc-tool", "s-tc-tool");
  });

  it("updates local_shell_call in place on completion/failure and clears pendingTools", () => {
    const lines = [
      line({ timestamp: "2026-12-14T10:10:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-lsc" } }),
      line({ timestamp: "2026-12-14T10:10:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-14T10:10:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "local_shell_call", id: "ls-1", status: "in_progress", action: { command: ["echo", "ok"] } },
      }),
      line({
        timestamp: "2026-12-14T10:10:01.500Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "local_shell_call", id: "ls-1", status: "completed", action: { command: ["echo", "ok"] } },
      }),
      line({
        timestamp: "2026-12-14T10:10:02.000Z",
        ordinal: 4,
        type: "response_item",
        payload: { type: "local_shell_call", id: "ls-2", status: "in_progress", action: { command: ["false"] } },
      }),
      line({
        timestamp: "2026-12-14T10:10:02.500Z",
        ordinal: 5,
        type: "response_item",
        payload: { type: "local_shell_call", id: "ls-2", status: "failed", action: { command: ["false"] } },
      }),
      line({ timestamp: "2026-12-14T10:10:03.000Z", ordinal: 6, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const midRun = parseCodexSnapshot(lines.slice(0, 3), { namespace: "codex:s-lsc" });
    expect(midRun.turnState).toBe("working");
    expect(midRun.items).toHaveLength(1);
    expect(midRun.items[0]).toMatchObject({ type: "tool_call", status: "running" });

    const done = parseCodexSnapshot(lines, { namespace: "codex:s-lsc" });
    expect(done.turnState).toBe("idle");
    expect(done.lastTurnEnd).toBe("completed");
    expect(done.items).toHaveLength(2);
    expect(done.items[0]).toMatchObject({
      type: "tool_call",
      id: 'codex:s-lsc:[2,"shell","ls-1"]',
      status: "completed",
      error: null,
    });
    expect(done.items[1]).toMatchObject({
      type: "tool_call",
      id: 'codex:s-lsc:[4,"shell","ls-2"]',
      status: "failed",
      error: "Command failed.",
    });

    assertBatchIncrementalParity(lines, "codex:s-lsc", "s-lsc");
  });

  it("keeps turnState working while a tool call is genuinely still pending with no terminal event", () => {
    const lines = [
      line({ timestamp: "2026-12-14T10:15:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-open" } }),
      line({
        timestamp: "2026-12-14T10:15:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: { type: "function_call", call_id: "c1", name: "shell", arguments: '{"command":["sleep","30"]}' },
      }),
      // Legacy assistant commentary without task_complete must NOT prematurely flip to idle while c1 is pending.
      line({
        timestamp: "2026-12-14T10:15:01.500Z",
        ordinal: 2,
        type: "event_msg",
        payload: { type: "agent_message", message: "Running command..." },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:s-open" });
    expect(snap.turnState).toBe("working");
    expect(snap.items[0]).toMatchObject({ type: "tool_call", status: "running" });
    assertBatchIncrementalParity(lines, "codex:s-open", "s-open");
  });

  it("handles real Codex 0.178 early-stop & mid-tool-call abort shapes with append-only chainIds (zero false freeze)", async () => {
    const file = join(dir, "rollout-real-abort.jsonl");
    const turn1 = [
      line({ timestamp: "2026-12-14T12:07:26.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-real-codex" } }),
      line({ timestamp: "2026-12-14T12:07:27.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-14T12:07:27.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "Reply OK" }] },
      }),
      line({
        timestamp: "2026-12-14T12:07:28.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "message", id: "a1", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "OK" }] },
      }),
      line({ timestamp: "2026-12-14T12:07:28.100Z", ordinal: 4, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
      line({ timestamp: "2026-12-14T12:07:28.200Z", ordinal: 5, type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-5.4" } } }),
    ];
    // Turn 2: aborted mid-tool-call with synthetic aborted output + developer <turn_aborted> + event_msg:turn_aborted
    const turn2Abort = [
      line({ timestamp: "2026-12-14T12:08:00.000Z", ordinal: 6, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
      line({ timestamp: "2026-12-14T12:08:00.050Z", ordinal: 7, type: "turn_context", payload: { turn_id: "t2", model: "gpt-5.4" } }),
      line({
        timestamp: "2026-12-14T12:08:00.100Z",
        ordinal: 8,
        type: "response_item",
        payload: { type: "message", id: "u2", role: "user", content: [{ type: "input_text", text: "Run long command" }] },
      }),
      line({
        timestamp: "2026-12-14T12:08:00.200Z",
        ordinal: 9,
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "call_abort", name: "shell_command", input: '{"command":"sleep 60"}' },
      }),
      line({
        timestamp: "2026-12-14T12:08:01.600Z",
        ordinal: 10,
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "call_abort", output: "aborted by user after 1.4s" },
      }),
      line({
        timestamp: "2026-12-14T12:08:01.650Z",
        ordinal: 11,
        type: "response_item",
        payload: { type: "message", id: "dev-abort", role: "developer", content: [{ type: "input_text", text: "<turn_aborted>\nThe previous turn was interrupted on purpose.\n</turn_aborted>" }] },
      }),
      line({ timestamp: "2026-12-14T12:08:01.700Z", ordinal: 12, type: "event_msg", payload: { type: "turn_aborted", turn_id: "t2", reason: "interrupted" } }),
      line({ timestamp: "2026-12-14T12:08:01.750Z", ordinal: 13, type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-5.4" } } }),
    ];
    // Turn 3: follow-up after abort
    const turn3 = [
      line({ timestamp: "2026-12-14T12:08:10.000Z", ordinal: 14, type: "event_msg", payload: { type: "task_started", turn_id: "t3" } }),
      line({
        timestamp: "2026-12-14T12:08:10.100Z",
        ordinal: 15,
        type: "response_item",
        payload: { type: "message", id: "u3", role: "user", content: [{ type: "input_text", text: "Reply OK2" }] },
      }),
      line({
        timestamp: "2026-12-14T12:08:11.000Z",
        ordinal: 16,
        type: "response_item",
        payload: { type: "message", id: "a3", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "OK2" }] },
      }),
      line({ timestamp: "2026-12-14T12:08:11.100Z", ordinal: 17, type: "event_msg", payload: { type: "task_complete", turn_id: "t3" } }),
    ];

    await writeFile(file, `${turn1.join("\n")}\n`);
    const reader = openCodexTranscript({ path: file, nativeSessionKey: "s-real-codex", sessionId: "s-real-codex" }, { pollMs: 50 });
    try {
      const s1 = await reader.snapshot();
      expect(s1.turnState).toBe("idle");
      expect(s1.lastTurnEnd).toBe("completed");

      await appendFile(file, `${turn2Abort.join("\n")}\n`);
      const s2 = await reader.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(true);
      expect(s2.turnState).toBe("idle");
      expect(s2.lastTurnEnd).toBe("aborted");
      expect(s2.lastTurnEndId).toBe("t2");

      await appendFile(file, `${turn3.join("\n")}\n`);
      const s3 = await reader.snapshot();
      expect(s3.extendsPrevious(s2)).toBe(true);
      expect(s3.turnState).toBe("idle");
      expect(s3.lastTurnEnd).toBe("completed");
      expect(s3.lastTurnEndId).toBe("t3");
    } finally {
      reader.close();
    }

    assertBatchIncrementalParity([...turn1, ...turn2Abort, ...turn3], "codex:s-real-codex", "s-real-codex");
  });
});

describe("MuxHarnessSession + Codex end-to-end recovery (#395)", () => {
  const baseConfig: ProviderSessionConfig = {
    cwd: "/repo",
    env: {},
    mcpServers: {},
    settings: {},
    persist: true,
  };

  function makeCodexAgent(sessionId: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
    return {
      terminal_id: "tmux:%codex",
      pane_id: "tmux:%codex",
      agent: "codex",
      name: "codex",
      cwd: "/repo",
      foreground_cwd: "/repo",
      title: null,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "Codex",
      agent_status: "idle",
      status_changed_ms: null,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: "tmux:codex", agent: "codex", kind: "id", value: sessionId },
      workspace_id: "tmux:w1",
      tab_id: "tmux:t1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      revision: 1,
      ...overrides,
    };
  }

  const promptOf = (id: string, text: string): ProviderPrompt => ({
    clientMessageId: id,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  });

  async function setupCodexSession(initialLines: readonly string[], options: { transcriptIdleSettleMs?: number } = {}) {
    const sessionId = "01a272bb-e57e-75f0-b7b9-d8ec63dceb67";
    const file = join(dir, `rollout-2026-12-14T12-00-00-${sessionId}.jsonl`);
    await writeFile(file, `${initialLines.join("\n")}\n`);

    let agent = makeCodexAgent(sessionId);
    const events: ProviderEvent[] = [];
    const submitted: string[] = [];
    const sentKeys: string[][] = [];

    const adapter: HarnessAdapter = {
      ...codexAdapter,
      resolveTranscript: async () => ({ path: file, nativeSessionKey: sessionId, sessionId }),
      openTranscript: (locator) => openCodexTranscript(locator, { pollMs: 25 }),
      inspectInput: async ({ pid }) => ({ pid, instanceId: `${pid}:fixed` }),
      submitPrompt: async (_target, text): Promise<PromptDelivery> => {
        submitted.push(text);
        return { type: "accepted" };
      },
    };

    const session = new MuxHarnessSession("sess-codex-e2e", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              shell_pid: 100,
              foreground_process_group_id: 200,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 200, name: "codex", argv0: "codex", argv: ["codex"] }],
            },
          };
        }
        if (method === "pane.send_keys") {
          sentKeys.push((params as { keys: string[] }).keys);
          return { type: "ok" };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
      ...(options.transcriptIdleSettleMs !== undefined ? { transcriptIdleSettleMs: options.transcriptIdleSettleMs } : {}),
    });
    sessions.push(session);
    await session.open(baseConfig, "skip");
    await session.live.reconcile();

    return {
      session,
      file,
      events,
      submitted,
      sentKeys,
      setStatus(status: AgentInfo["agent_status"]) {
        agent = { ...agent, agent_status: status, state_change_seq: agent.state_change_seq + 1 };
      },
    };
  }

  it("does not lock Paseo with agent_busy on Turn 3 after a mid-tool-call error on Turn 1 and clean Turn 2", async () => {
    const initial = [
      line({ timestamp: "2026-12-14T12:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "01a272bb-e57e-75f0-b7b9-d8ec63dceb67" } }),
      // Turn 1: tool call interrupted by task_complete error
      line({ timestamp: "2026-12-14T12:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-14T12:00:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "Run script" }] },
      }),
      line({
        timestamp: "2026-12-14T12:00:01.200Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "function_call", call_id: "c1", name: "shell_command", arguments: '{"command":"sleep 60"}' },
      }),
      line({
        timestamp: "2026-12-14T12:00:02.000Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t1", error: { message: "Upstream error" } },
      }),
    ];

    const { session, file, events, submitted, setStatus } = await setupCodexSession(initial);
    expect(session.state.outcome).toBe("active");

    // Turn 2: send from Paseo and complete cleanly
    await session.prompt(promptOf("p2", "Reply OK"));
    expect(submitted).toEqual(["Reply OK"]);

    setStatus("working");
    await session.live.reconcile();

    await appendFile(
      file,
      `${[
        line({ timestamp: "2026-12-14T12:01:00.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
        line({
          timestamp: "2026-12-14T12:01:00.100Z",
          ordinal: 6,
          type: "response_item",
          payload: { type: "message", id: "u2", role: "user", content: [{ type: "input_text", text: "Reply OK" }] },
        }),
        line({
          timestamp: "2026-12-14T12:01:01.000Z",
          ordinal: 7,
          type: "response_item",
          payload: { type: "message", id: "a2", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "OK" }] },
        }),
        line({ timestamp: "2026-12-14T12:01:01.100Z", ordinal: 8, type: "event_msg", payload: { type: "task_complete", turn_id: "t2" } }),
      ].join("\n")}\n`,
    );
    setStatus("idle");
    await session.live.reconcile();

    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.snapshot?.turnState).toBe("idle");
    expect(events.some((e) => e.type === "session.notice" && e.notice.id === TURN_STATE_UNKNOWN_NOTICE_ID && !e.notice.dismissed)).toBe(false);

    // Turn 3 must be admitted immediately (never rejected with agent_busy).
    await session.prompt(promptOf("p3", "Reply OK2"));
    expect(submitted).toEqual(["Reply OK", "Reply OK2"]);
    expect(events.filter((e) => e.type === "session.prompt_result").map((e) => `${e.clientMessageId}:${e.result.type}`)).toEqual([
      "p2:turn",
      "p3:turn",
    ]);
  });

  it("cancels an early-stopped Codex turn without turn_aborted via settledWorkingHead and admits follow-up without freezing", async () => {
    const initial = [
      line({ timestamp: "2026-12-14T12:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "01a272bb-e57e-75f0-b7b9-d8ec63dceb67" } }),
      line({ timestamp: "2026-12-14T12:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-14T12:00:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "OK" }] },
      }),
      line({
        timestamp: "2026-12-14T12:00:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "message", id: "a1", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "OK" }] },
      }),
      line({ timestamp: "2026-12-14T12:00:02.100Z", ordinal: 4, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const { session, file, events, submitted, sentKeys, setStatus } = await setupCodexSession(initial, {
      transcriptIdleSettleMs: 40,
    });

    // Turn 2: user message lands, Stop pressed, backend goes idle without turn_aborted
    await session.prompt(promptOf("p2", "Write essay"));
    await appendFile(
      file,
      `${[
        line({ timestamp: "2026-12-14T12:01:00.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
        line({
          timestamp: "2026-12-14T12:01:00.100Z",
          ordinal: 6,
          type: "response_item",
          payload: { type: "message", id: "u2", role: "user", content: [{ type: "input_text", text: "Write essay" }] },
        }),
      ].join("\n")}\n`,
    );
    await session.live.reconcile();
    await session.interrupt("stop-2");
    expect(sentKeys).toEqual([["esc"]]);

    setStatus("idle");
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 60));
    await session.live.reconcile();

    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.settledWorkingHead).toBe(session.state.snapshot?.chainHead);
    expect(events.filter((e) => e.type === "session.turn").map((e) => e.state)).toEqual(["started", "canceled"]);

    // Turn 3 from Paseo must be admitted and never falsely freeze on append-only rollout continuation
    await session.prompt(promptOf("p3", "Reply OK2"));
    expect(submitted).toEqual(["Write essay", "Reply OK2"]);
    await appendFile(
      file,
      `${[
        line({ timestamp: "2026-12-14T12:02:00.000Z", ordinal: 7, type: "event_msg", payload: { type: "task_started", turn_id: "t3" } }),
        line({
          timestamp: "2026-12-14T12:02:00.100Z",
          ordinal: 8,
          type: "response_item",
          payload: { type: "message", id: "u3", role: "user", content: [{ type: "input_text", text: "Reply OK2" }] },
        }),
        line({
          timestamp: "2026-12-14T12:02:01.000Z",
          ordinal: 9,
          type: "response_item",
          payload: { type: "message", id: "a3", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "OK2" }] },
        }),
        line({ timestamp: "2026-12-14T12:02:01.100Z", ordinal: 10, type: "event_msg", payload: { type: "task_complete", turn_id: "t3" } }),
      ].join("\n")}\n`,
    );
    setStatus("idle");
    await session.live.reconcile();

    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.settledWorkingHead).toBeNull();
    expect(events.filter((e) => e.type === "session.turn").map((e) => e.state)).toEqual([
      "started",
      "canceled",
      "started",
      "completed",
    ]);
  });

  it("omits restored-prompt notice and emits a single cancel confirmation on mid-tool Stop without turn_aborted (#442)", async () => {
    const sessionId = "01a272bb-e57e-75f0-b7b9-d8ec63dceb67";
    const initial = [
      line({ timestamp: "2026-12-14T12:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: sessionId } }),
      line({ timestamp: "2026-12-14T12:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-14T12:00:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "OK" }] },
      }),
      line({
        timestamp: "2026-12-14T12:00:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "message", id: "a1", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "OK" }] },
      }),
      line({ timestamp: "2026-12-14T12:00:02.100Z", ordinal: 4, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const { session, file, events, setStatus } = await setupCodexSession(initial, {
      transcriptIdleSettleMs: 30,
    });

    await session.prompt(promptOf("p2", "Run long command"));
    await appendFile(
      file,
      `${[
        line({ timestamp: "2026-12-14T12:01:00.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
        line({
          timestamp: "2026-12-14T12:01:00.100Z",
          ordinal: 6,
          type: "response_item",
          payload: { type: "message", id: "u2", role: "user", content: [{ type: "input_text", text: "Run long command" }] },
        }),
        line({
          timestamp: "2026-12-14T12:01:00.200Z",
          ordinal: 7,
          type: "response_item",
          payload: { type: "function_call", call_id: "c2", name: "shell_command", arguments: '{"command":"sleep 60"}' },
        }),
      ].join("\n")}\n`,
    );
    setStatus("working");
    await session.live.reconcile();

    await session.interrupt("stop-mid-codex");
    setStatus("idle");
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 60));
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 10));

    expect(session.state.tracker.activeTurn).toBeNull();
    expect(events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "restored-prompt")).toEqual([]);
    expect(
      events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "notification" ? [e.item] : [],
      ),
    ).toEqual([
      {
        type: "notification",
        id: `codex:${sessionId}:[6,"user","u2"]:interrupted`,
        level: "info",
        message: "Stopped Codex — turn interrupted.",
      },
    ]);
  });
});
