import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { agyAdapter, parseAgySnapshot } from "../server/harness/agy/adapter.js";
import {
  describeAgyInterruptStillWorking,
  formatAgySwarmStillWorkingHint,
  hasAgyActiveSwarmInLatestTurn,
  hasAgySwarmStatusOnScreen,
} from "../server/harness/agy/interrupt-hint.js";
import type { HarnessAdapter, TranscriptSnapshot } from "../server/harness/types.js";
import { DEFAULT_STILL_WORKING_HINT_TIMEOUT_MS } from "../server/prompt-interrupt.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeSnapshotFromAgyLines(lines: readonly string[]): TranscriptSnapshot {
  const parsed = parseAgySnapshot(lines, "agy:test");
  return { ...parsed, extendsPrevious: () => true };
}

describe("Antigravity swarm still_working detection", () => {
  it("detects active swarm status row on visible screen (with ANSI and worker rows below) and ignores normal screens", () => {
    const swarmScreen = [
      "Coordinator summary text.",
      "────────────────────────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────────────────────────",
      "\u001b[36mSwarm: Fix tests · @worker-1 posted #4 · 4 posts · alt+s board · alt+x dismiss\u001b[0m",
      "⠋ worker-1  Running unit tests",
      "⠙ verifier  Reviewing diff",
      "Gemini 4 Carbon · Auto mode",
    ].join("\n");
    expect(hasAgySwarmStatusOnScreen(swarmScreen)).toBe(true);

    const dismissOnlyScreen = [
      "> ",
      "Swarm: Audit · 2 posts · alt+x dismiss",
      "⠋ worker-1  Inspecting",
    ].join("\n");
    expect(hasAgySwarmStatusOnScreen(dismissOnlyScreen)).toBe(true);

    const normalWorkingScreen = [
      "Thinking through the implementation...",
      "⠋ Running npm test",
      "esc to cancel",
    ].join("\n");
    expect(hasAgySwarmStatusOnScreen(normalWorkingScreen)).toBe(false);

    // Mentioning `alt+s board` far above the bottom 24 lines does not trigger a false positive.
    const scrolledAwayScreen = [
      "Run alt+s board to inspect a swarm.",
      ...Array.from({ length: 30 }, (_, i) => `output line ${i + 1}`),
      "⠋ Running npm test",
    ].join("\n");
    expect(hasAgySwarmStatusOnScreen(scrolledAwayScreen)).toBe(false);
  });

  it("detects active swarm only from the latest turn in transcript and avoids false positives on later turns", () => {
    const activeSwarmAdd = makeSnapshotFromAgyLines([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "/swarm fix all tests" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ id: "c1", name: "swarm", args: { action: "add", name: "worker-1", brief: "fix" } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "added" }),
    ]);
    expect(hasAgyActiveSwarmInLatestTurn(activeSwarmAdd)).toBe(true);

    const activeSwarmWait = makeSnapshotFromAgyLines([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "/swarm fix all tests" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ id: "c1", name: "swarm_wait", args: { since: 1 } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "waiting" }),
    ]);
    expect(hasAgyActiveSwarmInLatestTurn(activeSwarmWait)).toBe(true);

    // Later non-swarm turn in the same conversation must NOT inherit the earlier swarm.
    const laterNormalTurn = makeSnapshotFromAgyLines([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "/swarm fix all tests" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ id: "c1", name: "swarm", args: { action: "add", name: "worker-1", brief: "fix" } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "added" }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "Swarm finished." }),
      JSON.stringify({ step_index: 5, type: "USER_INPUT", status: "DONE", content: "Explain the diff" }),
      JSON.stringify({
        step_index: 6,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ id: "c2", name: "read_file", args: { Path: "/work/a.ts" } }],
      }),
    ]);
    expect(hasAgyActiveSwarmInLatestTurn(laterNormalTurn)).toBe(false);

    // `swarm` kill/status or failed add does not count as active swarm workers.
    const killOnlyTurn = makeSnapshotFromAgyLines([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "kill all workers" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "c1", name: "swarm", args: { action: "kill", name: "worker-1" } },
          { id: "c2", name: "swarm", args: { action: "add", name: "worker-2", brief: "bad" } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "killed" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "c2", status: "ERROR", error: "failed" }),
    ]);
    expect(hasAgyActiveSwarmInLatestTurn(killOnlyTurn)).toBe(false);
  });

  it("checks live visible screen first (covering remote panes with null snapshot) and falls back to transcript on read failure", async () => {
    const controller = new AbortController();

    // 1. Remote pane (snapshot = null): live screen shows `alt+s board` -> returns swarm hint.
    const remoteHint = await describeAgyInterruptStillWorking({
      paneId: "hc:homelab/t3",
      keyLabel: "esc",
      snapshot: null,
      signal: controller.signal,
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") {
          return {
            type: "pane_read",
            read: { pane_id: "hc:homelab/t3", text: "Swarm: Ship feature · 3 posts · alt+s board\n⠋ worker-1 running" },
          };
        }
        return { type: "ok" };
      }),
    });
    expect(remoteHint).toBe(formatAgySwarmStillWorkingHint("esc"));

    // 2. pane.read fails, latest transcript turn spawned a swarm -> still returns swarm hint.
    const snapshot = makeSnapshotFromAgyLines([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "/swarm run" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ id: "c1", name: "swarm", args: { action: "add", name: "w1", brief: "work" } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "c1", status: "DONE", content: "ok" }),
    ]);
    const fallbackHint = await describeAgyInterruptStillWorking({
      paneId: "tmux:%1",
      keyLabel: "esc",
      snapshot,
      signal: controller.signal,
      request: mockBackendRequest(async () => {
        throw new BackendError("unavailable", "capture failed");
      }),
    });
    expect(fallbackHint).toBe(formatAgySwarmStillWorkingHint("esc"));

    // 3. Normal screen + null snapshot -> returns null (keep default warning).
    const noHint = await describeAgyInterruptStillWorking({
      paneId: "tmux:%1",
      keyLabel: "esc",
      snapshot: null,
      signal: controller.signal,
      request: mockBackendRequest(async () => ({
        type: "pane_read",
        read: { pane_id: "tmux:%1", text: "⠋ Thinking...\nesc to cancel" },
      })),
    });
    expect(noHint).toBeNull();

    // 4. Wired onto agyAdapter directly.
    expect(agyAdapter.describeInterruptStillWorking).toBe(describeAgyInterruptStillWorking);
  });
});

describe("PromptInterruptController adapter still_working hint integration", () => {
  function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
    return {
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent: "fake",
      name: "demo",
      agent_status: "idle",
      agent_session: { source: "tmux:fake", agent: "fake", kind: "id", value: "fake-session-1" },
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      focused: true,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 0,
      completion_seq: null,
      cwd: "/work",
      revision: 1,
      ...overrides,
    };
  }

  async function setupWorkingSession(opts: {
    nativeInterrupt: boolean;
    describeInterruptStillWorking?: HarnessAdapter["describeInterruptStillWorking"];
    paneReadText?: string;
    onPaneInterrupt?: () => unknown;
  }) {
    const store = new FakeTranscript();
    store.set([
      { id: "old-user", kind: "user", text: "old" },
      { id: "old-end", kind: "assistant", text: "old answer" },
    ]);
    const adapter = makeFakeAdapter(store, { turnEvidence: "transcript" });
    Object.assign(adapter, {
      interruptKeys: ["esc"],
      ...(opts.describeInterruptStillWorking
        ? { describeInterruptStillWorking: opts.describeInterruptStillWorking }
        : {}),
    });

    const current = makeAgent({ agent_status: "idle" });
    const events: ProviderEvent[] = [];
    const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const proc: PaneProcessInfo = {
      pane_id: current.pane_id,
      foreground_process_group_id: 555,
      tty: "/dev/pts/1",
      foreground_processes: [{ pid: 555, name: "fake" }],
    };

    const session = new MuxHarnessSession("s-swarm-hint", bindingOf(current, adapter), {
      adapter,
      listAgents: async () => [structuredClone(current)],
      capabilities: () => ({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: !opts.nativeInterrupt,
        nativeInterrupt: opts.nativeInterrupt,
      }),
      request: mockBackendRequest(async (method, params) => {
        requests.push({ method, params });
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: proc };
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: current.pane_id, text: opts.paneReadText ?? "" } };
        }
        if (method === "pane.interrupt" && opts.onPaneInterrupt) return opts.onPaneInterrupt();
        if (method === "agent.prompt") return { type: "agent_prompted", agent: current };
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    cleanups.push(() => session.close());

    await session.open(sessionConfig, "skip");
    await session.live.reconcile();
    await session.prompt({
      clientMessageId: "p1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "/swarm work" }] },
    });
    current.agent_status = "working";
    current.state_change_seq = 1;
    await session.live.reconcile();
    requests.length = 0;
    events.length = 0;

    return { session, events, requests };
  }

  it("uses describeInterruptStillWorking on nativeInterrupt still_working without sending extra keys", async () => {
    const { session, events, requests } = await setupWorkingSession({
      nativeInterrupt: true,
      describeInterruptStillWorking: describeAgyInterruptStillWorking,
      paneReadText: "> \nSwarm: Build · 5 posts · alt+s board · alt+x dismiss\n⠋ worker-1 running",
      onPaneInterrupt: () => ({ type: "pane_interrupted", key: "esc", outcome: "still_working" }),
    });

    await session.interrupt("stop-native-swarm");

    const notices = events.flatMap((e) =>
      e.type === "session.notice" && e.notice.id === "interrupt-pending" ? [e.notice] : [],
    );
    expect(notices).toEqual([
      {
        id: "interrupt-pending",
        severity: "warning",
        title: "Interrupt has not ended the turn",
        description: formatAgySwarmStillWorkingHint("esc"),
      },
    ]);
    expect(requests.filter((r) => r.method === "pane.interrupt")).toHaveLength(1);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(0);
    expect(requests.filter((r) => r.method === "pane.read")).toHaveLength(1);
  });

  it("uses describeInterruptStillWorking on non-native fallback still_working and never resends Esc", async () => {
    vi.useFakeTimers();
    const { session, events, requests } = await setupWorkingSession({
      nativeInterrupt: false,
      describeInterruptStillWorking: describeAgyInterruptStillWorking,
      paneReadText: "> \nSwarm: Refactor · 2 posts · alt+s board\n⠋ worker-1 working",
    });

    await session.interrupt("stop-fallback-swarm");
    await vi.advanceTimersByTimeAsync(3_100);

    const notices = events.flatMap((e) =>
      e.type === "session.notice" && e.notice.id === "interrupt-pending" ? [e.notice] : [],
    );
    expect(notices).toEqual([
      {
        id: "interrupt-pending",
        severity: "warning",
        title: "Interrupt has not ended the turn",
        description: formatAgySwarmStillWorkingHint("esc"),
      },
    ]);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
  });

  it("falls back to default description when describeInterruptStillWorking throws or times out", async () => {
    vi.useFakeTimers();

    // 1. Throwing hook falls back cleanly.
    const throwing = await setupWorkingSession({
      nativeInterrupt: true,
      describeInterruptStillWorking: async () => {
        throw new Error("boom");
      },
      onPaneInterrupt: () => ({ type: "pane_interrupted", key: "esc", outcome: "still_working" }),
    });
    await throwing.session.interrupt("stop-throw");
    expect(
      throwing.events.flatMap((e) =>
        e.type === "session.notice" && e.notice.id === "interrupt-pending" ? [e.notice.description] : [],
      ),
    ).toEqual(["Sent esc, but the agent is still working; check the attached terminal."]);

    // 2. Hanging hook times out at DEFAULT_STILL_WORKING_HINT_TIMEOUT_MS and aborts its signal.
    let hintSignalAborted = false;
    const hanging = await setupWorkingSession({
      nativeInterrupt: true,
      describeInterruptStillWorking: ({ signal }) =>
        new Promise<string | null>(() => {
          signal.addEventListener("abort", () => {
            hintSignalAborted = true;
          });
        }),
      onPaneInterrupt: () => ({ type: "pane_interrupted", key: "esc", outcome: "still_working" }),
    });
    const pending = hanging.session.interrupt("stop-timeout");
    await vi.advanceTimersByTimeAsync(DEFAULT_STILL_WORKING_HINT_TIMEOUT_MS + 50);
    await pending;

    expect(hintSignalAborted).toBe(true);
    expect(
      hanging.events.flatMap((e) =>
        e.type === "session.notice" && e.notice.id === "interrupt-pending" ? [e.notice.description] : [],
      ),
    ).toEqual(["Sent esc, but the agent is still working; check the attached terminal."]);
  });

  it("emits no stale still_working notice and still completes request if frozen while hint lookup is pending", async () => {
    let resolveHint!: (value: string | null) => void;
    let hintStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      hintStarted = resolve;
    });
    const { session, events } = await setupWorkingSession({
      nativeInterrupt: true,
      describeInterruptStillWorking: () => {
        hintStarted();
        return new Promise<string | null>((resolve) => {
          resolveHint = resolve;
        });
      },
      onPaneInterrupt: () => ({ type: "pane_interrupted", key: "esc", outcome: "still_working" }),
    });

    const pending = session.interrupt("stop-freeze-during-hint");
    await started;
    session.freeze("Agent replaced", "Replacement detected.");
    resolveHint(formatAgySwarmStillWorkingHint("esc"));
    await pending;

    expect(events.filter((e) => e.type === "request.completed")).toEqual([
      { type: "request.completed", requestId: "stop-freeze-during-hint" },
    ]);
    expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "interrupt-pending")).toEqual([]);
  });
});
