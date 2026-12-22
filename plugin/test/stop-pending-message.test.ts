import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import type { HarnessAdapter, InterruptResult } from "../server/harness/types.js";
import { observability } from "../server/observability.js";
import {
  AGENT_BUSY_MESSAGE,
  STOP_PENDING_BUSY_MESSAGE,
  UNFINISHED_TURN_BUSY_MESSAGE,
  classifyAdmitBusyRefusal,
  classifyPreReserveTurnBusy,
  classifyVerdictBusyRefusal,
} from "../server/prompt-busy.js";
import { MuxHarnessSession } from "../server/session.js";
import { DEFAULT_TURN_THRESHOLDS } from "../server/turns.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const line = (value: unknown) => JSON.stringify(value);
const dirs: string[] = [];
const sessions: MuxHarnessSession[] = [];

async function sandbox(): Promise<string> {
  const root = await realpath(new URL("../node_modules/", import.meta.url));
  const dir = await mkdtemp(join(root, "stop-pending-msg-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const session of sessions.splice(0)) session.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const HEADER = line({
  type: "session",
  version: 3,
  id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  timestamp: "2026-12-22T01:00:00.000Z",
  cwd: "/workspace/example",
});

function userEntry(id: string, parentId: string | null, text: string, sec: number): string {
  return line({
    type: "message",
    id,
    parentId,
    timestamp: `2026-12-22T01:00:${String(sec).padStart(2, "0")}.000Z`,
    message: { role: "user", timestamp: 1797901200000 + sec * 1000, content: text },
  });
}

function assistantEntry(
  id: string,
  parentId: string,
  opts: { text?: string; stopReason: "stop" | "aborted" | "error" },
  sec: number,
): string {
  const content: unknown[] = [];
  if (opts.text) content.push({ type: "text", text: opts.text });
  return line({
    type: "message",
    id,
    parentId,
    timestamp: `2026-12-22T01:00:${String(sec).padStart(2, "0")}.000Z`,
    message: {
      role: "assistant",
      timestamp: 1797901200000 + sec * 1000,
      api: "openai-completions",
      provider: "example",
      model: "plain-chat",
      stopReason: opts.stopReason,
      content,
    },
  });
}

const sessionConfig: ProviderSessionConfig = {
  cwd: "/workspace/example",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

function promptOf(id: string, text: string): ProviderPrompt {
  return { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } };
}

type PromptResultEvent = Extract<ProviderEvent, { type: "session.prompt_result" }>;

const promptResultsOf = (events: ProviderEvent[], clientMessageId: string): PromptResultEvent[] =>
  events.filter(
    (e): e is PromptResultEvent => e.type === "session.prompt_result" && e.clientMessageId === clientMessageId,
  );

async function setupFakePiSession(opts: {
  interrupt: () => Promise<InterruptResult>;
  transcriptIdleSettleMs?: number;
}) {
  const dir = await sandbox();
  const file = join(dir, "session.jsonl");
  await writeFile(
    file,
    [
      HEADER,
      userEntry("u1", null, "Turn 1", 1),
      assistantEntry("a1", "u1", { text: "OK", stopReason: "stop" }, 2),
    ].join("\n") + "\n",
  );

  let status: AgentStatus = "idle";
  const makeAgent = (): AgentInfo => ({
    terminal_id: "hc:pi-1",
    pane_id: "hc:pi-1",
    agent: "pi",
    name: "pi",
    agent_status: status,
    agent_session: { source: "pi", agent: "pi", kind: "path", value: file },
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/workspace/example",
    revision: 0,
  });

  const events: ProviderEvent[] = [];
  const submitted: string[] = [];

  const adapter: HarnessAdapter = {
    id: "pi",
    label: "Pi",
    settingKey: "enablePi",
    nativeKinds: ["pi"],
    muxIntegration: "pi",
    binding: "native-ref",
    turnEvidence: "transcript",
    nativeSessionKey: (ref) => ref.value,
    resolveTranscript: async () => ({ path: file, nativeSessionKey: file }),
    openTranscript: (locator) => openPiTranscript(locator),
    isOccupant: () => true,
    inspectInput: async ({ pid }) => ({ pid, instanceId: `pi-inst-${pid}` }),
    submitPrompt: async (_target, text) => {
      submitted.push(text);
      return { type: "accepted" };
    },
    interrupt: () => opts.interrupt(),
    interruptKeys: [],
    promptWhileWorking: "reject",
    blockedHint: "Pi needs attention in its terminal.",
  };

  const session = new MuxHarnessSession("pi-stop-pending", bindingOf(makeAgent(), adapter), {
    adapter,
    ...(opts.transcriptIdleSettleMs !== undefined ? { transcriptIdleSettleMs: opts.transcriptIdleSettleMs } : {}),
    listAgents: async () => [makeAgent()],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:pi-1",
            foreground_process_group_id: 4242,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 4242, name: "pi" }],
          },
        };
      }
      return { type: "ok" };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  await session.open(sessionConfig, "skip");
  await session.live.reconcile();
  return {
    session,
    file,
    events,
    submitted,
    setStatus: (next: AgentStatus) => {
      status = next;
    },
  };
}

describe("prompt refusal while Stop is still finishing (#528)", () => {
  it("explains that Stop is finishing (not generic busy) during Pi's early-abort window, keeps not_written retryable, and preserves early-abort timings", async () => {
    expect(DEFAULT_TURN_THRESHOLDS.earlyAbortMinAfterInterruptMs).toBe(1_000);
    expect(DEFAULT_TURN_THRESHOLDS.earlyAbortSettleMs).toBe(1_000);

    vi.useFakeTimers({ toFake: ["Date"] });
    const rig = await setupFakePiSession({ interrupt: async () => ({ type: "idle" }) });

    await rig.session.prompt(promptOf("p2", "Never persisted"));
    await rig.session.interrupt("stop-early-abort");

    // 2 s after Stop (Paseo's cancel window has expired, while early-abort fallback still needs ~2.1-3 s).
    vi.setSystemTime(Date.now() + 1_200);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();
    expect(rig.session.state.tracker.isInterrupted).toBe(true);

    const beforeBusy = observability.snapshot()?.delivery?.byReason?.agent_busy ?? 0;
    await rig.session.prompt(promptOf("p3", "Follow-up right after Stop"));

    expect(rig.submitted).toEqual(["Never persisted"]);
    expect(promptResultsOf(rig.events, "p3")).toEqual([
      expect.objectContaining({
        result: {
          type: "failed",
          error: { message: STOP_PENDING_BUSY_MESSAGE, code: "not_written" },
        },
      }),
    ]);
    expect(observability.snapshot()?.delivery?.byReason?.agent_busy).toBe(beforeBusy + 1);

    // Once early-abort settles, retrying with the exact same clientMessageId succeeds.
    vi.setSystemTime(Date.now() + 1_200);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    await rig.session.prompt(promptOf("p3", "Follow-up right after Stop"));
    expect(rig.submitted).toEqual(["Never persisted", "Follow-up right after Stop"]);
    expect(promptResultsOf(rig.events, "p3")[1]?.result.type).toBe("turn");
  });

  it("explains that Stop is finishing when fake Pi writes its aborted row late, then admits retry with the same clientMessageId", async () => {
    const rig = await setupFakePiSession({
      interrupt: async () => ({ type: "stopped" }),
      transcriptIdleSettleMs: 5_000,
    });

    await rig.session.prompt(promptOf("p2", "Slow tool abort"));
    await appendFile(rig.file, `${userEntry("u2", "a1", "Slow tool abort", 3)}\n`);
    rig.setStatus("working");
    await rig.session.live.reconcile();

    await rig.session.interrupt("stop-late-aborted");
    rig.setStatus("idle");
    await rig.session.live.reconcile();
    // Aborted row has not landed yet -> turn is still open with Stop pending.
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();

    await rig.session.prompt(promptOf("p3", "Next message"));
    expect(rig.submitted).toEqual(["Slow tool abort"]);
    expect(promptResultsOf(rig.events, "p3")[0]?.result).toEqual({
      type: "failed",
      error: { message: STOP_PENDING_BUSY_MESSAGE, code: "not_written" },
    });

    // Late aborted row arrives -> turn closes as canceled -> exact same clientMessageId retries cleanly.
    await appendFile(rig.file, `${assistantEntry("a2", "u2", { text: "", stopReason: "aborted" }, 4)}\n`);
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    await rig.session.prompt(promptOf("p3", "Next message"));
    expect(rig.submitted).toEqual(["Slow tool abort", "Next message"]);
    expect(promptResultsOf(rig.events, "p3")[1]?.result.type).toBe("turn");
  });

  it("explains that Stop is finishing while adapter.interrupt (e.g. Pi companion abort) is still in flight, and reverts to 'Agent is already working' if Stop is rejected", async () => {
    let releaseAbort!: (result: InterruptResult) => void;
    const rig = await setupFakePiSession({
      interrupt: () =>
        new Promise<InterruptResult>((resolve) => {
          releaseAbort = resolve;
        }),
    });

    await rig.session.prompt(promptOf("p2", "Long turn"));
    rig.setStatus("working");
    await rig.session.live.reconcile();

    // Start Stop; companion abort is still awaiting its 5 s settle window.
    const stopPromise = rig.session.interrupt("stop-inflight");
    await new Promise((r) => setTimeout(r, 10));

    await rig.session.prompt(promptOf("p3", "Sent during in-flight Stop"));
    expect(rig.submitted).toEqual(["Long turn"]);
    expect(promptResultsOf(rig.events, "p3")[0]?.result).toEqual({
      type: "failed",
      error: { message: STOP_PENDING_BUSY_MESSAGE, code: "not_written" },
    });

    // If the companion rejects Stop, Stop is no longer pending; subsequent messages get the normal busy wording.
    releaseAbort({ type: "rejected", message: "Companion refused abort" });
    await stopPromise;
    expect(rig.session.state.tracker.isInterrupted).toBe(false);

    await rig.session.prompt(promptOf("p4", "Sent after rejected Stop"));
    expect(rig.submitted).toEqual(["Long turn"]);
    expect(promptResultsOf(rig.events, "p4")[0]?.result).toEqual({
      type: "failed",
      error: { message: "Agent is already working", code: "not_written" },
    });
  });

  it("keeps 'Agent is already working' unchanged when no Stop is pending, and reports Stop-in-progress on fallback keystroke Stop", async () => {
    const transcript = new FakeTranscript();
    transcript.set([
      { id: "u0", kind: "user", text: "init" },
      { id: "a0", kind: "assistant", text: "ready" },
    ]);
    let status: AgentStatus = "idle";
    const agent = (): AgentInfo => ({
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent: FAKE_HARNESS_ID,
      name: "demo",
      cwd: "/workspace/example",
      foreground_cwd: "/workspace/example",
      title: null,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "fake",
      agent_status: status,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-s1" },
      workspace_id: "tmux:ws:1",
      tab_id: "tmux:tab:1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      revision: 1,
    });

    const events: ProviderEvent[] = [];
    const submitted: string[] = [];
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      submitPrompt: async (_target, text) => {
        submitted.push(text);
        return { type: "accepted" };
      },
    };

    const session = new MuxHarnessSession("tmux-stop-pending", bindingOf(agent(), adapter), {
      adapter,
      listAgents: async () => [agent()],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%1",
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    await session.open(sessionConfig, "skip");
    await session.live.reconcile();

    // Start a turn with NO Stop pending -> normal busy wording stays unchanged.
    await session.prompt(promptOf("m1", "First task"));
    status = "working";
    await session.live.reconcile();

    await session.prompt(promptOf("m2", "While normally working"));
    expect(promptResultsOf(events, "m2")[0]?.result).toEqual({
      type: "failed",
      error: { message: "Agent is already working", code: "not_written" },
    });

    // Request Stop via fallback pane.send_keys -> Stop is now pending -> clear Stop-in-progress wording.
    await session.interrupt("stop-tmux");
    await session.prompt(promptOf("m3", "Right after Stop"));
    expect(submitted).toEqual(["First task"]);
    expect(promptResultsOf(events, "m3")[0]?.result).toEqual({
      type: "failed",
      error: { message: STOP_PENDING_BUSY_MESSAGE, code: "not_written" },
    });
  });

  it("explains that Stop is finishing while herdr-core native pane.interrupt is in flight", async () => {
    const transcript = new FakeTranscript();
    transcript.set([
      { id: "u0", kind: "user", text: "init" },
      { id: "a0", kind: "assistant", text: "ready" },
    ]);
    let status: AgentStatus = "idle";
    let releaseNativeInterrupt!: () => void;
    const nativeInterruptGate = new Promise<void>((resolve) => {
      releaseNativeInterrupt = resolve;
    });

    const agent = (): AgentInfo => ({
      terminal_id: "hc:t-1",
      pane_id: "hc:t-1",
      agent: FAKE_HARNESS_ID,
      name: "demo",
      cwd: "/workspace/example",
      foreground_cwd: "/workspace/example",
      title: null,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "fake",
      agent_status: status,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-hc-1" },
      workspace_id: "hc:ws:1",
      tab_id: "hc:tab:1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      revision: 1,
    });

    const events: ProviderEvent[] = [];
    const submitted: string[] = [];
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(transcript),
      submitPrompt: async (_target, text) => {
        submitted.push(text);
        return { type: "accepted" };
      },
    };

    const session = new MuxHarnessSession("hc-stop-pending", bindingOf(agent(), adapter), {
      adapter,
      capabilities: () => ({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: true,
        liveSessionRef: true,
        requireRecognisedInputBox: false,
      }),
      listAgents: async () => [agent()],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t-1",
              foreground_process_group_id: 200,
              tty: "/dev/pts/2",
              foreground_processes: [{ pid: 200, name: "fake" }],
            },
          };
        }
        if (method === "pane.interrupt") {
          await nativeInterruptGate;
          return { type: "pane_interrupted", outcome: "stopped", key: "esc" };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    await session.open(sessionConfig, "skip");
    await session.live.reconcile();

    await session.prompt(promptOf("hc-1", "Task 1"));
    status = "working";
    await session.live.reconcile();

    // Native herdr-core pane.interrupt watches for up to 3 s (> Paseo's 2 s cancel window).
    const stopPromise = session.interrupt("stop-hc");
    await new Promise((r) => setTimeout(r, 10));

    await session.prompt(promptOf("hc-2", "Sent while pane.interrupt awaits"));
    expect(submitted).toEqual(["Task 1"]);
    expect(promptResultsOf(events, "hc-2")[0]?.result).toEqual({
      type: "failed",
      error: { message: STOP_PENDING_BUSY_MESSAGE, code: "not_written" },
    });

    releaseNativeInterrupt();
    await stopPromise;
    expect(session.state.tracker.isInterrupted).toBe(true);
  });
});

describe("prompt-busy neutral refusal classifier (#528)", () => {
  it("distinguishes pending Stop from normal busy and admitting states", () => {
    expect(classifyAdmitBusyRefusal({ admitting: false, activeTurn: null, stopPending: false })).toBeNull();
    expect(classifyAdmitBusyRefusal({ admitting: true, activeTurn: null, stopPending: false })).toEqual({
      message: AGENT_BUSY_MESSAGE,
      reason: "agent_busy",
    });
    expect(classifyAdmitBusyRefusal({ admitting: false, activeTurn: "t1", stopPending: false })).toEqual({
      message: AGENT_BUSY_MESSAGE,
      reason: "agent_busy",
    });
    expect(classifyAdmitBusyRefusal({ admitting: false, activeTurn: "t1", stopPending: true })).toEqual({
      message: STOP_PENDING_BUSY_MESSAGE,
      reason: "agent_busy",
    });
  });

  it("maps live busy verdicts and pre-reserve checks while preserving approval and unreadable precedence", () => {
    expect(
      classifyVerdictBusyRefusal({
        verdict: { kind: "idle", reason: "idle", backendBusy: false, transcriptBusy: false, disagreed: false },
        stopPending: false,
        snapshot: null,
        adapterLabel: "Fake",
      }),
    ).toBeNull();

    expect(
      classifyVerdictBusyRefusal({
        verdict: { kind: "busy", reason: "turn", backendBusy: false, transcriptBusy: false, disagreed: false },
        stopPending: true,
        snapshot: null,
        adapterLabel: "Fake",
      }),
    ).toEqual({ message: STOP_PENDING_BUSY_MESSAGE, reason: "agent_busy" });

    expect(
      classifyVerdictBusyRefusal({
        verdict: { kind: "busy", reason: "turn", backendBusy: true, transcriptBusy: false, disagreed: false },
        stopPending: false,
        snapshot: null,
        adapterLabel: "Fake",
      }),
    ).toEqual({ message: UNFINISHED_TURN_BUSY_MESSAGE, reason: "agent_busy" });

    expect(
      classifyVerdictBusyRefusal({
        verdict: { kind: "busy", reason: "status_blocked", backendBusy: true, transcriptBusy: false, disagreed: false },
        stopPending: true,
        snapshot: null,
        adapterLabel: "Fake",
      }),
    ).toEqual({
      message: "Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.",
      reason: "agent_blocked",
    });

    expect(classifyPreReserveTurnBusy(null, false)).toBeNull();
    expect(classifyPreReserveTurnBusy("t1", false)).toEqual({
      message: UNFINISHED_TURN_BUSY_MESSAGE,
      reason: "agent_busy",
    });
    expect(classifyPreReserveTurnBusy("t1", true)).toEqual({
      message: STOP_PENDING_BUSY_MESSAGE,
      reason: "agent_busy",
    });
  });
});
