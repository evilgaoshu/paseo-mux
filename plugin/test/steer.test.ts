import { describe, expect, it } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import {
  emptyPendingSteersSnapshot,
  PENDING_STEER_TEXT_MAX_CHARS,
  pendingSteersSnapshotSchema,
  type PendingSteersSnapshot,
} from "../shared/pending-steers.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { PendingSteerStore } from "../server/pending-steers.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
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

  it("sets steerEditHint on Pi adapter and leaves it unset on other steer-capable adapters", () => {
    expect(piAdapter.steerEditHint).toBe("Option+Up in terminal to edit queued messages");
    expect(claudeAdapter.steerEditHint).toBeUndefined();
    expect(codexAdapter.steerEditHint).toBeUndefined();
    expect(agyAdapter.steerEditHint).toBeUndefined();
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

  it("preserves pendingSteers across a turn boundary so late transcript echoes still correlate (Fix C) and publishes real-time store updates (A1)", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    let currentAgent = makeAgent({ agent_status: "idle" });
    let nowMs = 1_700_000_000_000;
    const pendingSteers = new PendingSteerStore();
    const observedSnapshots: PendingSteersSnapshot[] = [];
    const unsubscribe = pendingSteers.subscribe("agent-steer", (snap) => observedSnapshots.push(snap));

    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      supportsSteer: true,
      steerEditHint: "Option+Up in terminal to edit queued messages",
      submitPrompt: async () => ({ type: "accepted" }),
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-steer-cross-turn", bindingOf(currentAgent, adapter), {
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
      pendingSteers,
      pendingSteerIdleExpireMs: 5_000,
      now: () => nowMs,
    });

    try {
      await session.open(baseConfig, "skip");

      // Start turn 1
      await session.prompt({
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Initial task" }] },
      });
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 2 });
      transcript.append({ id: "u1", kind: "user", text: "Initial task" });
      await session.live.reconcile();

      // Queue steer mid-turn -> immediately published to store
      nowMs += 1_000;
      await session.prompt({
        clientMessageId: "steer-boundary",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Then check docs" }] },
      });
      expect(pendingSteers.get("agent-steer")).toEqual({
        agentId: "agent-steer",
        harness: FAKE_HARNESS_ID,
        harnessLabel: adapter.label,
        items: [
          {
            id: "steer-boundary",
            text: "Then check docs",
            queuedAt: new Date(nowMs).toISOString(),
          },
        ],
        terminalEditHint: "Option+Up in terminal to edit queued messages",
      });

      // Turn 1 completes and agent reports idle BEFORE the queued steer drains into turn 2
      currentAgent = makeAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 1 });
      transcript.append({ id: "a1", kind: "assistant", text: "Done with turn 1" });
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();

      // Another idle reconcile 1s later (still inside 5s grace window): steer MUST remain queued!
      nowMs += 1_000;
      await session.live.reconcile();
      expect(session.state.pendingSteers).toHaveLength(1);
      expect(pendingSteers.get("agent-steer").items).toHaveLength(1);

      // Harness drains the queued steer into turn 2 -> transcript echoes u2
      nowMs += 500;
      transcript.append({ id: "u2", kind: "user", text: "Then check docs" });
      await session.live.reconcile();

      // Correlated cleanly to steer-boundary (no duplicate bubble) and store cleared!
      const steerRow = events.find(
        (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "Then check docs",
      );
      expect(steerRow && steerRow.type === "timeline.item" && steerRow.item.type === "user_message" ? steerRow.item.clientMessageId : null).toBe("steer-boundary");
      expect(session.state.pendingSteers).toEqual([]);
      expect(pendingSteers.get("agent-steer")).toEqual(emptyPendingSteersSnapshot("agent-steer"));
      expect(observedSnapshots.map((s) => s.items.length)).toEqual([1, 0]);
    } finally {
      unsubscribe();
      session.close();
    }
  });

  it("resets idle grace window if the agent resumes working, and auto-expires via timer once continuously idle", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    let currentAgent = makeAgent({ agent_status: "idle" });
    const pendingSteers = new PendingSteerStore();
    const observed: PendingSteersSnapshot[] = [];
    const unsubscribe = pendingSteers.subscribe("agent-steer", (snap) => observed.push(snap));

    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      supportsSteer: true,
      submitPrompt: async () => ({ type: "accepted" }),
    };

    const session = new MuxHarnessSession("s-steer-timer", bindingOf(currentAgent, adapter), {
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
      emit: () => {},
      pendingSteers,
      pendingSteerIdleExpireMs: 60,
    });

    try {
      await session.open(baseConfig, "skip");

      await session.prompt({
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Work" }] },
      });
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 2 });
      transcript.append({ id: "u1", kind: "user", text: "Work" });
      await session.live.reconcile();

      await session.prompt({
        clientMessageId: "steer-unmatched",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Edited away in terminal" }] },
      });
      expect(pendingSteers.get("agent-steer").items).toHaveLength(1);

      // Turn ends -> idle, arms 60ms expiry timer
      currentAgent = makeAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 1 });
      transcript.append({ id: "a1", kind: "assistant", text: "Finished" });
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.pendingSteers[0]?.idleSince).not.toBeNull();

      // Agent becomes working briefly -> resets idleSince to null
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 4 });
      await session.live.reconcile();
      expect(session.state.pendingSteers[0]?.idleSince).toBeNull();

      // Agent returns to idle and stays idle; without any manual reconcile, the armed timer clears the queue
      currentAgent = makeAgent({ agent_status: "idle", state_change_seq: 5, completion_seq: 2 });
      transcript.append({ id: "a2", kind: "assistant", text: "Finished again" });
      await session.live.reconcile();
      expect(pendingSteers.get("agent-steer").items).toHaveLength(1);

      await new Promise<void>((resolve) => setTimeout(resolve, 140));
      expect(session.state.pendingSteers).toEqual([]);
      expect(pendingSteers.get("agent-steer")).toEqual(emptyPendingSteersSnapshot("agent-steer"));
      expect(observed.at(-1)).toEqual(emptyPendingSteersSnapshot("agent-steer"));
    } finally {
      unsubscribe();
      session.close();
    }
  });

  it("truncates wire preview at PENDING_STEER_TEXT_MAX_CHARS while keeping full text for correlation, and clears on freeze/close", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    let currentAgent = makeAgent({ agent_status: "idle" });
    const pendingSteers = new PendingSteerStore();

    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      supportsSteer: true,
      submitPrompt: async () => ({ type: "accepted" }),
    };

    const events: ProviderEvent[] = [];
    const makeSession = (id: string) =>
      new MuxHarnessSession(id, bindingOf(currentAgent, adapter), {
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
        pendingSteers,
      });

    const longSteer = `prefix-${"x".repeat(PENDING_STEER_TEXT_MAX_CHARS + 120)}-suffix`;
    const session1 = makeSession("s-steer-long");
    try {
      await session1.open(baseConfig, "skip");
      await session1.prompt({
        clientMessageId: "turn-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Start" }] },
      });
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 2 });
      transcript.append({ id: "u1", kind: "user", text: "Start" });
      await session1.live.reconcile();

      await session1.prompt({
        clientMessageId: "steer-long",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: longSteer }] },
      });
      const wireSnap = pendingSteersSnapshotSchema.parse(pendingSteers.get("agent-steer"));
      expect(wireSnap.items[0]!.text).toHaveLength(PENDING_STEER_TEXT_MAX_CHARS);
      expect(wireSnap.items[0]!.text.endsWith("…")).toBe(true);
      expect(wireSnap.terminalEditHint).toBeNull();

      // Exact full text still correlates
      transcript.append({ id: "u2", kind: "user", text: longSteer });
      await session1.live.reconcile();
      const matched = events.find(
        (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === longSteer,
      );
      expect(matched && matched.type === "timeline.item" && matched.item.type === "user_message" ? matched.item.clientMessageId : null).toBe("steer-long");
      expect(pendingSteers.get("agent-steer").items).toEqual([]);

      // Freeze clears queued steers immediately
      await session1.prompt({
        clientMessageId: "steer-freeze",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "will freeze" }] },
      });
      expect(pendingSteers.get("agent-steer").items).toHaveLength(1);
      session1.freeze("Frozen", "Agent exited");
      expect(session1.state.pendingSteers).toEqual([]);
      expect(pendingSteers.get("agent-steer")).toEqual(emptyPendingSteersSnapshot("agent-steer"));
    } finally {
      session1.close();
    }

    // Close clears queued steers immediately
    currentAgent = makeAgent({ agent_status: "idle", state_change_seq: 1 });
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    const session2 = makeSession("s-steer-close");
    try {
      await session2.open(baseConfig, "skip");
      await session2.prompt({
        clientMessageId: "turn-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Start 2" }] },
      });
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 2 });
      transcript.append({ id: "u3", kind: "user", text: "Start 2" });
      await session2.live.reconcile();
      await session2.prompt({
        clientMessageId: "steer-close",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "will close" }] },
      });
      expect(pendingSteers.get("agent-steer").items).toHaveLength(1);
    } finally {
      session2.close();
    }
    expect(session2.state.pendingSteers).toEqual([]);
    expect(pendingSteers.get("agent-steer")).toEqual(emptyPendingSteersSnapshot("agent-steer"));
  });

  it("protects live OpenSessions from PendingSteerStore cap eviction, blocks post-close/freeze publish, and clears even if reader.close throws (#251)", async () => {
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a0", kind: "assistant", text: "Ready" }]);
    let currentAgent = makeAgent({ agent_status: "idle" });
    const openSessions = new OpenSessions();
    const pendingSteers = new PendingSteerStore({
      maxEntries: 1,
      isActive: (agentId, owner) => openSessions.hasActive(agentId, owner),
    });

    let throwOnReaderClose = false;
    const baseAdapter = makeFakeAdapter(transcript);
    const adapter: HarnessAdapter = {
      ...baseAdapter,
      supportsSteer: true,
      submitPrompt: async () => ({ type: "accepted" }),
      openTranscript: (locator) => {
        const reader = baseAdapter.openTranscript(locator);
        return {
          ...reader,
          close: () => {
            reader.close();
            if (throwOnReaderClose) throw new Error("reader close failure");
          },
        };
      },
    };

    const session = new MuxHarnessSession("s-steer-cap-live", bindingOf(currentAgent, adapter), {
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
      emit: () => {},
      pendingSteers,
    });
    openSessions.add(session);
    session.signal.addEventListener("abort", () => openSessions.delete(session), { once: true });

    try {
      await session.open(baseConfig, "skip");
      await session.prompt({
        clientMessageId: "turn-cap",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Start" }] },
      });
      currentAgent = makeAgent({ agent_status: "working", state_change_seq: 2 });
      transcript.append({ id: "u1", kind: "user", text: "Start" });
      await session.live.reconcile();

      await session.prompt({
        clientMessageId: "steer-live",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "still queued" }] },
      });
      expect(openSessions.hasActive("agent-steer", session)).toBe(true);
      expect(pendingSteers.get("agent-steer").items.map((i) => i.text)).toEqual(["still queued"]);

      // Stale inserts past maxEntries=1 must NEVER evict the active session's queued steer.
      pendingSteers.set("stale-a", {
        agentId: "stale-a",
        harness: FAKE_HARNESS_ID,
        harnessLabel: adapter.label,
        items: [{ id: "st-1", text: "stale a", queuedAt: "2026-12-12T00:00:00.000Z" }],
        terminalEditHint: null,
      });
      pendingSteers.set("stale-b", {
        agentId: "stale-b",
        harness: FAKE_HARNESS_ID,
        harnessLabel: adapter.label,
        items: [{ id: "st-2", text: "stale b", queuedAt: "2026-12-12T00:00:01.000Z" }],
        terminalEditHint: null,
      });
      expect(pendingSteers.get("agent-steer").items.map((i) => i.text)).toEqual(["still queued"]);
      expect(pendingSteers.get("stale-a")).toEqual(emptyPendingSteersSnapshot("stale-a"));

      // Even if reader.close() throws during close(), pendingSteers must still be cleared (no leak).
      throwOnReaderClose = true;
      expect(() => session.close()).toThrow("reader close failure");
      expect(openSessions.hasActive("agent-steer", session)).toBe(false);
      expect(pendingSteers.get("agent-steer")).toEqual(emptyPendingSteersSnapshot("agent-steer"));

      // A late publishPendingSteers() on a closed session must never re-insert into the store.
      session.state.pendingSteers.push({
        id: "late-1",
        clientMessageId: "late-1",
        text: "ghost steer",
        pastedImages: 0,
        previousUserIds: new Set(),
        queuedAt: "2026-12-12T00:00:02.000Z",
        idleSince: null,
      });
      session.publishPendingSteers();
      expect(pendingSteers.get("agent-steer")).toEqual(emptyPendingSteersSnapshot("agent-steer"));
    } finally {
      throwOnReaderClose = false;
      if (!session.isAborted) session.close();
      openSessions.delete(session);
    }
  });
});
