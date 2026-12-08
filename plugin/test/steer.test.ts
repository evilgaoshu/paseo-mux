import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { bindingOf } from "../server/binding.js";
import { capabilitiesFor, MuxHarnessSession } from "../server/session.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-steer" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: FAKE_HARNESS_ID,
    name: "demo",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "hc:ws:1",
    tab_id: "hc:tab:1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
    ...overrides,
  };
}

describe("prompt.steer", () => {
  it("advertises prompt.steer on agy, claude, codex, and pi, but NOT on generic", () => {
    for (const adapter of [agyAdapter, claudeAdapter, codexAdapter, piAdapter]) {
      expect(capabilitiesFor(adapter)).toContain("prompt.steer");
    }
    expect(capabilitiesFor(genericAdapter)).not.toContain("prompt.steer");
  });

  it("delivers mid-turn steer while working, emits steer prompt_result with active turnId, correlates echo, and refuses blocked/idle/unsupported", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    let currentAgent = makeAgent({ agent_status: "idle" });
    const submissions: Array<{ text: string; delivery?: string }> = [];

    const base = makeFakeAdapter(transcript);
    const adapter: HarnessAdapter = {
      ...base,
      supportsSteer: true,
      submitPrompt: async (_target, text, ctx) => {
        submissions.push({ text, delivery: ctx.delivery });
        return { type: "accepted" };
      },
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-steer", bindingOf(currentAgent, adapter), {
      adapter,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "hc:t1", foreground_process_group_id: 77, tty: "/dev/pts/1", foreground_processes: [{ pid: 77, name: "fake" }] },
          };
        }
        return {};
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (e) => events.push(e),
    });

    try {
      await session.open(baseConfig, "skip");

      // 1. Steer while idle -> refused
      await session.prompt({
        clientMessageId: "steer-idle",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "too early" }] },
      });
      expect(events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-idle")).toMatchObject({
        result: { type: "failed" },
      });

      // 2. Start a normal turn
      await session.prompt({
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Initial task" }] },
      });
      const activeTurnId = session.state.tracker.activeTurn;
      expect(activeTurnId).toBeTruthy();

      // Transition agent to working
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 2 });
      transcript.append({ id: "u1", kind: "user", text: "Initial task" });
      await session.live.reconcile();

      const turnEventsBefore = events.filter((e) => e.type === "session.turn").length;

      // 3. Steer while working -> accepted with matching activeTurnId, NO extra session.turn
      await session.prompt({
        clientMessageId: "steer-1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Actually focus on tests" }] },
      });
      expect(submissions.at(-1)).toEqual({ text: "Actually focus on tests", delivery: "steer" });
      expect(events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-1")).toEqual({
        type: "session.prompt_result",
        sessionId: "s-steer",
        clientMessageId: "steer-1",
        result: { type: "steer", turnId: activeTurnId },
      });
      expect(events.filter((e) => e.type === "session.turn")).toHaveLength(turnEventsBefore);

      // 4. Transcript echo of steered user message correlates to steer-1 clientMessageId (zero duplicate bubble)
      transcript.append({ id: "u2", kind: "user", text: "Actually focus on tests" });
      await session.live.reconcile();
      const steerRow = events.find(
        (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "Actually focus on tests",
      );
      expect(steerRow && steerRow.type === "timeline.item" && steerRow.item.type === "user_message" ? steerRow.item.clientMessageId : null).toBe("steer-1");

      // 5. Steer while blocked (approval dialog open) -> STRICTLY REFUSED, ZERO submission
      currentAgent = makeAgent({ agent_status: "blocked", state_change_seq: 3 });
      const countBeforeBlocked = submissions.length;
      await session.prompt({
        clientMessageId: "steer-blocked",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "do not type into dialog" }] },
      });
      expect(submissions).toHaveLength(countBeforeBlocked);
      expect(events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-blocked")).toMatchObject({
        result: { type: "failed", error: { message: expect.stringContaining("approval") } },
      });
    } finally {
      session.close();
    }
  });
});
