import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import type { HarnessAdapter, PromptDelivery } from "../server/harness/types.js";
import type { LaunchResult } from "../server/launch.js";
import { MuxHarnessSession } from "../server/session.js";
import { pendingBinding, type SessionDeps } from "../server/session-types.js";
import { TmuxStateTracker } from "../server/tmux/detect.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-startup-idle" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: FAKE_HARNESS_ID,
    name: "paseo-abc123",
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
    agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "tmux:$1",
    tab_id: "tmux:@1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    revision: 1,
    ...overrides,
  };
}

function textPrompt(clientMessageId: string, text = "hello", delivery: "auto" | "steer" = "auto"): ProviderPrompt {
  return {
    clientMessageId,
    delivery,
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

type PromptResultEvent = Extract<ProviderEvent, { type: "session.prompt_result" }>;

const promptResultsOf = (events: ProviderEvent[], clientMessageId?: string): PromptResultEvent[] =>
  events.filter(
    (e): e is PromptResultEvent =>
      e.type === "session.prompt_result" &&
      (clientMessageId === undefined || e.clientMessageId === clientMessageId),
  );

const sessions: MuxHarnessSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

interface StartupRigOptions {
  mode?: "create" | "bind" | "reopen";
  lazySessionRef?: boolean;
  initialSessionRef?: AgentInfo["agent_session"];
  startupIdleTimeoutMs?: number;
  startupIdlePollMs?: number;
  startupIdleWindowMs?: number;
  startupIdleSleep?: SessionDeps["startupIdleSleep"];
  onListAgents?: (callIndex: number, current: AgentInfo) => AgentInfo[];
  onProcessInfo?: (callIndex: number, paneId: string) => {
    pane_id?: string;
    pid?: number;
    name?: string;
    foreground_unknown?: boolean;
  };
  onInspectInput?: (callIndex: number, pid: number) => { pid: number; instanceId: string };
}

async function setupRig(opts: StartupRigOptions = {}) {
  const mode = opts.mode ?? "create";
  const transcript = new FakeTranscript();
  transcript.set([]);

  let nowMs = 10_000;
  let currentAgent = makeAgent({
    agent_status: "idle",
    ...(opts.initialSessionRef !== undefined ? { agent_session: opts.initialSessionRef } : {}),
  });
  let listCalls = 0;
  let procCalls = 0;
  let inspectCalls = 0;
  const submissions: Array<{ text: string; pid: number; paneId: string; clientMessageId?: string; listCallsAtSubmit: number }> = [];
  const backendRequests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const events: ProviderEvent[] = [];

  const base = makeFakeAdapter(transcript);
  const adapter: HarnessAdapter = {
    ...base,
    ...(opts.lazySessionRef ? { sessionRefTiming: "lazy" as const } : {}),
    launch: { kind: FAKE_HARNESS_ID, args: () => [] },
    inspectInput: async (target) => {
      inspectCalls += 1;
      if (opts.onInspectInput) return opts.onInspectInput(inspectCalls, target.pid);
      return { pid: target.pid, instanceId: `fake-inst-${target.pid}` };
    },
    submitPrompt: async (target, text, ctx): Promise<PromptDelivery> => {
      submissions.push({
        text,
        pid: target.pid,
        paneId: target.paneId ?? "",
        clientMessageId: ctx.clientMessageId,
        listCallsAtSubmit: listCalls,
      });
      return { type: "accepted" };
    },
  };

  const launchResult: LaunchResult = {
    agentName: currentAgent.name ?? "paseo-abc123",
    terminalId: currentAgent.terminal_id,
    paneId: currentAgent.pane_id,
    tabId: currentAgent.tab_id,
    workspaceId: currentAgent.workspace_id,
    createdWorkspace: false,
    cwd: "/work",
    sessionRef: currentAgent.agent_session
      ? { kind: currentAgent.agent_session.kind, value: currentAgent.agent_session.value }
      : null,
  };

  const initialBinding = mode === "create" ? pendingBinding(adapter, "/work") : bindingOf(currentAgent, adapter);
  const session = new MuxHarnessSession("s-startup-idle", initialBinding, {
    adapter,
    now: () => nowMs,
    startupIdleTimeoutMs: opts.startupIdleTimeoutMs ?? 120,
    startupIdlePollMs: opts.startupIdlePollMs ?? 5,
    ...(opts.startupIdleWindowMs !== undefined ? { startupIdleWindowMs: opts.startupIdleWindowMs } : {}),
    ...(opts.startupIdleSleep ? { startupIdleSleep: opts.startupIdleSleep } : {}),
    launch: async () => launchResult,
    listAgents: async () => {
      listCalls += 1;
      return opts.onListAgents ? opts.onListAgents(listCalls, currentAgent) : [structuredClone(currentAgent)];
    },
    request: mockBackendRequest(async (method, params) => {
      backendRequests.push({ method, params });
      if (method === "pane.process_info") {
        procCalls += 1;
        const paneId = typeof params?.pane_id === "string" ? params.pane_id : currentAgent.pane_id;
        const override = opts.onProcessInfo?.(procCalls, paneId);
        const pid = override?.pid ?? 100;
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: override?.pane_id ?? paneId,
            foreground_process_group_id: override?.foreground_unknown ? null : pid,
            ...(override?.foreground_unknown ? { foreground_unknown: true } : {}),
            tty: "/dev/pts/1",
            foreground_processes: override?.foreground_unknown ? [] : [{ pid, name: override?.name ?? "fake" }],
          },
        };
      }
      if (method === "pane.send_keys") return { type: "ok" };
      throw new Error(`unexpected request: ${method}`);
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);

  if (mode === "create") {
    await session.create(baseConfig, "skip", "req-open");
  } else if (mode === "bind") {
    await session.bind(baseConfig, "req-open");
  } else {
    await session.open(baseConfig, "replay", "req-open");
  }
  await session.live.drain();

  return {
    session,
    transcript,
    events,
    submissions,
    backendRequests,
    getNow: () => nowMs,
    advanceNow: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    getAgent: () => currentAgent,
    setAgent: (patch: Partial<AgentInfo>) => {
      currentAgent = { ...currentAgent, ...patch };
    },
    getListCalls: () => listCalls,
    resetListCalls: () => {
      listCalls = 0;
    },
  };
}

describe("startup transient working re-check before first write (#546 item 8)", () => {
  it("delivers the first message once when a just-launched session transitions working -> idle on re-check", async () => {
    let promptCheckIndex = 0;
    const rig = await setupRig({
      startupIdleSleep: async () => {},
      onListAgents: (_call, current) => {
        if (current.agent_status !== "working") return [structuredClone(current)];
        promptCheckIndex += 1;
        if (promptCheckIndex === 1) {
          return [structuredClone(current)];
        }
        return [structuredClone({ ...current, agent_status: "idle", state_change_seq: 2 })];
      },
    });
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-1", "hello after launch"));

    expect(rig.submissions).toHaveLength(1);
    expect(rig.submissions[0]).toMatchObject({
      text: "hello after launch",
      pid: 100,
      paneId: "tmux:%1",
      listCallsAtSubmit: 2,
    });
    const results = promptResultsOf(rig.events, "msg-1");
    expect(results).toHaveLength(1);
    expect(results[0]?.result.type).toBe("turn");
    expect(rig.session.state.startupIdleChecked).toBe(true);
    expect(rig.session.state.hasHadTurn).toBe(true);
  });

  it("handles real tmux TmuxStateTracker screen_changed -> idle_default startup redraw on first message", async () => {
    const tracker = new TmuxStateTracker();
    const paneId = "tmux:%1";
    // Baseline capture settled during launch/open.
    tracker.observe(paneId, FAKE_HARNESS_ID, "Welcome banner\n› ", { nowMs: 10_000 });
    tracker.observe(paneId, FAKE_HARNESS_ID, "Welcome banner\n› ", { nowMs: 10_150 });

    let screenPhase = 0;
    let promptStarted = false;
    const rig = await setupRig({
      startupIdleSleep: async () => {},
      onListAgents: (_call, current) => {
        if (!promptStarted) return [structuredClone(current)];
        screenPhase += 1;
        // Sample 1: startup statusline/MCP redraw on a screen without `looksIdle` -> `screen_changed` ("working").
        // Sample 2: identical settled screen -> `idle_default` ("idle").
        const screen =
          screenPhase === 1
            ? "Welcome banner (MCP ready)\n› \nmodel · 100% left"
            : "Welcome banner (MCP ready)\n› \nmodel · 100% left";
        const obs = tracker.observe(paneId, FAKE_HARNESS_ID, screen, { nowMs: 10_300 + screenPhase * 150 });
        return [
          structuredClone({
            ...current,
            agent_status: obs.state.status,
            state_change_seq: obs.state.stateChangeSeq,
            completion_seq: obs.state.completionSeq,
          }),
        ];
      },
    });
    promptStarted = true;
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-tmux-1", "first tmux message"));

    expect(rig.submissions).toHaveLength(1);
    expect(rig.submissions[0]).toMatchObject({ text: "first tmux message", listCallsAtSubmit: 2 });
    expect(promptResultsOf(rig.events, "msg-tmux-1")[0]?.result.type).toBe("turn");
  });

  it("writes zero bytes and stays retryable with the same clientMessageId when the session stays working", async () => {
    const rig = await setupRig({
      startupIdleTimeoutMs: 25,
      startupIdlePollMs: 10,
      startupIdleSleep: async (ms) => {
        rig.advanceNow(ms);
      },
    });
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-stay-busy", "do not send while busy"));

    expect(rig.submissions).toHaveLength(0);
    const firstResult = promptResultsOf(rig.events, "msg-stay-busy");
    expect(firstResult).toHaveLength(1);
    expect(firstResult[0]?.result).toEqual({
      type: "failed",
      error: {
        message: "The active conversation has an unfinished or unknown turn; finish it in the terminal",
        code: "not_written",
      },
    });
    // Bounded polling ran (>1 check, <= 1 + ceil(25/10) = 4 checks).
    expect(rig.getListCalls()).toBeGreaterThan(1);
    expect(rig.getListCalls()).toBeLessThanOrEqual(4);

    // Once the agent actually finishes and turns idle, retrying the SAME clientMessageId succeeds once.
    rig.setAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 1 });
    rig.transcript.set([
      { id: "u0", kind: "user", text: "terminal work" },
      { id: "a0", kind: "assistant", text: "done" },
    ]);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    await rig.session.prompt(textPrompt("msg-stay-busy", "do not send while busy"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "msg-stay-busy").at(-1)?.result.type).toBe("turn");
  });

  it("never polls and writes zero bytes when the initial status is blocked", async () => {
    const rig = await setupRig({ startupIdleSleep: async () => {} });
    rig.setAgent({ agent_status: "blocked" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-blocked", "hello"));

    expect(rig.submissions).toHaveLength(0);
    expect(rig.getListCalls()).toBe(1);
    expect(rig.session.state.startupIdleChecked).toBe(false);
    expect(promptResultsOf(rig.events, "msg-blocked")[0]?.result).toEqual({
      type: "failed",
      error: {
        message: "Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.",
        code: "not_written",
      },
    });
  });

  it("aborts polling immediately with zero writes if working transitions to blocked mid-poll", async () => {
    let check = 0;
    const rig = await setupRig({
      startupIdleTimeoutMs: 1_000,
      startupIdlePollMs: 10,
      startupIdleSleep: async () => {},
      onListAgents: (_call, current) => {
        if (current.agent_status !== "working") return [structuredClone(current)];
        check += 1;
        return [structuredClone({ ...current, agent_status: check === 1 ? "working" : "blocked" })];
      },
    });
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-work-to-block", "hello"));

    expect(rig.submissions).toHaveLength(0);
    expect(rig.getListCalls()).toBe(2);
    expect(promptResultsOf(rig.events, "msg-work-to-block")[0]?.result).toEqual({
      type: "failed",
      error: {
        message: "Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.",
        code: "not_written",
      },
    });
  });

  it.each([
    "pane_id",
    "terminal_id",
    "agent_kind",
    "pid",
    "instance_id",
    "foreground_unknown",
    "session_ref",
    "lazy_session_ref_adopted",
  ] as const)("aborts immediately with zero writes when %s changes during startup re-check", async (mutation) => {
    let promptChecks = 0;
    let promptActive = false;
    const isLazy = mutation === "lazy_session_ref_adopted";
    const rig = await setupRig({
      lazySessionRef: isLazy,
      ...(isLazy ? { initialSessionRef: null } : {}),
      startupIdleTimeoutMs: 1_000,
      startupIdlePollMs: 10,
      startupIdleSleep: async () => {},
      onListAgents: (_call, current) => {
        if (!promptActive) return [structuredClone(current)];
        promptChecks += 1;
        if (promptChecks === 1) return [structuredClone({ ...current, agent_status: "working" })];
        if (mutation === "pane_id") {
          return [structuredClone({ ...current, pane_id: "tmux:%99", agent_status: "idle" })];
        }
        if (mutation === "terminal_id") {
          return [structuredClone({ ...current, terminal_id: "tmux:%99", pane_id: "tmux:%99", agent_status: "idle" })];
        }
        if (mutation === "agent_kind") {
          return [structuredClone({ ...current, agent: "other-agent", agent_status: "idle" })];
        }
        if (mutation === "session_ref") {
          return [
            structuredClone({
              ...current,
              agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-2" },
              agent_status: "idle",
            }),
          ];
        }
        if (mutation === "lazy_session_ref_adopted") {
          return [
            structuredClone({
              ...current,
              agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "lazy-adopted-1" },
              agent_status: "idle",
            }),
          ];
        }
        return [structuredClone({ ...current, agent_status: "idle" })];
      },
      onProcessInfo: (_call, paneId) => {
        if (!promptActive || promptChecks < 2) return { pane_id: paneId, pid: 100 };
        if (mutation === "pid") return { pane_id: paneId, pid: 202 };
        if (mutation === "foreground_unknown") return { pane_id: paneId, foreground_unknown: true };
        return { pane_id: paneId, pid: 100 };
      },
      onInspectInput: (_call, pid) => {
        if (promptActive && promptChecks >= 2 && mutation === "instance_id") {
          return { pid, instanceId: "fake-inst-replaced" };
        }
        return { pid, instanceId: `fake-inst-${pid}` };
      },
    });
    promptActive = true;

    await rig.session.prompt(textPrompt(`msg-${mutation}`, "do not deliver on change"));

    expect(rig.submissions).toHaveLength(0);
    const res = promptResultsOf(rig.events, `msg-${mutation}`);
    expect(res).toHaveLength(1);
    expect(res[0]?.result.type).toBe("failed");
    if (res[0]?.result.type === "failed") {
      expect(res[0].result.error.code).toBe("not_written");
    }
  });

  it.each(["bind", "reopen"] as const)("does not poll for non-launched (%s) sessions", async (mode) => {
    const rig = await setupRig({ mode, startupIdleSleep: async () => {} });
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt(`msg-${mode}`, "hello"));

    expect(rig.submissions).toHaveLength(0);
    expect(rig.getListCalls()).toBe(1);
    expect(promptResultsOf(rig.events, `msg-${mode}`)[0]?.result).toEqual({
      type: "failed",
      error: {
        message: "The active conversation has an unfinished or unknown turn; finish it in the terminal",
        code: "not_written",
      },
    });
  });

  it("does not poll after the session has already had a turn", async () => {
    const rig = await setupRig({ startupIdleSleep: async () => {} });

    // Turn 1 succeeds normally and completes.
    await rig.session.prompt(textPrompt("turn-1", "first"));
    expect(rig.submissions).toHaveLength(1);
    rig.transcript.set([
      { id: "u1", kind: "user", text: "first" },
      { id: "a1", kind: "assistant", text: "reply" },
    ]);
    rig.setAgent({ agent_status: "idle", state_change_seq: 2, completion_seq: 1 });
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(rig.session.state.hasHadTurn).toBe(true);

    // Turn 2 sees `working` -> must refuse immediately on first check without polling.
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();
    await rig.session.prompt(textPrompt("turn-2", "second"));

    expect(rig.submissions).toHaveLength(1);
    expect(rig.getListCalls()).toBe(1);
    expect(promptResultsOf(rig.events, "turn-2")[0]?.result.type).toBe("failed");
  });

  it("does not poll when the startup freshness window has expired", async () => {
    const rig = await setupRig({
      startupIdleWindowMs: 5_000,
      startupIdleSleep: async () => {},
    });
    rig.advanceNow(5_001);
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-late", "too late for startup grace"));

    expect(rig.submissions).toHaveLength(0);
    expect(rig.getListCalls()).toBe(1);
    expect(promptResultsOf(rig.events, "msg-late")[0]?.result.type).toBe("failed");
  });

  it("cancels a sleeping startup poll immediately on Stop with zero writes and zero interrupt keys", async () => {
    let sleepStarted!: () => void;
    const sleepEntered = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    let sleepAborted = false;

    const rig = await setupRig({
      startupIdleTimeoutMs: 60_000,
      startupIdlePollMs: 30_000,
      startupIdleSleep: (_ms, signal) =>
        new Promise<void>((resolve) => {
          sleepStarted();
          if (signal?.aborted) {
            sleepAborted = true;
            resolve();
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              sleepAborted = true;
              resolve();
            },
            { once: true },
          );
        }),
    });
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    const promptPromise = rig.session.prompt(textPrompt("msg-stop", "stop during startup poll"));
    await sleepEntered;

    await rig.session.interrupt("req-stop-during-poll");
    await promptPromise;

    expect(sleepAborted).toBe(true);
    expect(rig.submissions).toHaveLength(0);
    expect(rig.getListCalls()).toBe(1);
    expect(rig.backendRequests.some((r) => r.method === "pane.send_keys" || r.method === "pane.interrupt")).toBe(false);
    expect(promptResultsOf(rig.events, "msg-stop")[0]?.result).toEqual({
      type: "failed",
      error: {
        message: "Stopped before the message was sent; input was not sent",
        code: "not_written",
      },
    });
    expect(rig.events.some((e) => e.type === "request.completed" && e.requestId === "req-stop-during-poll")).toBe(true);
  });

  it("aborts with zero writes when a terminal overlay opens during the startup poll", async () => {
    const rig = await setupRig({
      startupIdleSleep: async () => {
        rig.session.state.terminalOverlay = "open";
      },
    });
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-overlay", "hello"));

    expect(rig.submissions).toHaveLength(0);
    expect(rig.getListCalls()).toBe(1);
    const res = promptResultsOf(rig.events, "msg-overlay")[0]?.result;
    expect(res?.type).toBe("failed");
    if (res?.type === "failed") {
      expect(res.error.code).toBe("not_written");
      expect(res.error.message).toContain("Close panel");
    }
  });

  it("aborts without opening a phantom terminal turn if a fast terminal turn completes mid-poll", async () => {
    const rig = await setupRig({
      startupIdleSleep: async () => {
        // Simulate a fast terminal turn that started and finished during the poll sleep:
        // the agent is already idle again, `hasHadTurn` is true, and `tracker.activeTurn` is null.
        rig.setAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 1 });
        rig.transcript.set([
          { id: "u-term", kind: "user", text: "terminal prompt" },
          { id: "a-term", kind: "assistant", text: "terminal reply" },
        ]);
        rig.session.state.hasHadTurn = true;
      },
    });
    rig.setAgent({ agent_status: "working" });
    rig.resetListCalls();

    await rig.session.prompt(textPrompt("msg-midpoll-turn", "do not send or open phantom turn"));

    expect(rig.submissions).toHaveLength(0);
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(promptResultsOf(rig.events, "msg-midpoll-turn")[0]?.result).toEqual({
      type: "failed",
      error: {
        message: "The active conversation has an unfinished or unknown turn; finish it in the terminal",
        code: "not_written",
      },
    });
  });

  it("cancels before polling when Stop arrives while initial validateAgent() is still pending", async () => {
    let promptValidateEntered!: () => void;
    const promptValidateStarted = new Promise<void>((resolve) => {
      promptValidateEntered = resolve;
    });
    let releasePromptValidate!: () => void;
    const promptValidateGate = new Promise<void>((resolve) => {
      releasePromptValidate = resolve;
    });

    let promptActive = false;
    let sleepCalls = 0;
    const transcript = new FakeTranscript();
    transcript.set([]);
    const currentAgent = makeAgent({ agent_status: "idle" });
    const submissions: string[] = [];
    const backendRequests: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const events: ProviderEvent[] = [];

    const base = makeFakeAdapter(transcript);
    const adapter: HarnessAdapter = {
      ...base,
      launch: { kind: FAKE_HARNESS_ID, args: () => [] },
      inspectInput: async (target) => ({ pid: target.pid, instanceId: `fake-inst-${target.pid}` }),
      submitPrompt: async (_target, text): Promise<PromptDelivery> => {
        submissions.push(text);
        return { type: "accepted" };
      },
    };

    const session = new MuxHarnessSession("s-stop-initial-validate", pendingBinding(adapter, "/work"), {
      adapter,
      startupIdleTimeoutMs: 5_000,
      startupIdlePollMs: 10,
      startupIdleSleep: async () => {
        sleepCalls += 1;
      },
      launch: async () => ({
        agentName: currentAgent.name ?? "paseo-abc123",
        terminalId: currentAgent.terminal_id,
        paneId: currentAgent.pane_id,
        tabId: currentAgent.tab_id,
        workspaceId: currentAgent.workspace_id,
        createdWorkspace: false,
        cwd: "/work",
        sessionRef: { kind: "id", value: "fake-session-1" },
      }),
      listAgents: async () => {
        if (!promptActive) return [structuredClone(currentAgent)];
        promptValidateEntered();
        await promptValidateGate;
        return [structuredClone({ ...currentAgent, agent_status: "working" })];
      },
      request: mockBackendRequest(async (method, params) => {
        backendRequests.push({ method, params });
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: currentAgent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        if (method === "pane.send_keys") return { type: "ok" };
        throw new Error(`unexpected request: ${method}`);
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);

    await session.create(baseConfig, "skip", "req-open");
    await session.live.drain();
    promptActive = true;

    const promptPromise = session.prompt(textPrompt("msg-stop-validate", "stop during validateAgent"));
    await promptValidateStarted;

    // Stop arrives while initial validateAgent() is still pending (before startup poll even begins).
    const stopPromise = session.interrupt("req-stop-during-validate");
    releasePromptValidate();
    await Promise.all([promptPromise, stopPromise]);

    expect(sleepCalls).toBe(0);
    expect(submissions).toHaveLength(0);
    expect(session.state.startupIdleChecked).toBe(false);
    expect(backendRequests.some((r) => r.method === "pane.send_keys" || r.method === "pane.interrupt")).toBe(false);
    expect(promptResultsOf(events, "msg-stop-validate")[0]?.result).toEqual({
      type: "failed",
      error: {
        message: "Stopped before the message was sent; input was not sent",
        code: "not_written",
      },
    });
    expect(events.some((e) => e.type === "request.completed" && e.requestId === "req-stop-during-validate")).toBe(true);
  });
});
