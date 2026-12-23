import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import type { HarnessAdapter, InterruptResult, PromptDelivery } from "../server/harness/types.js";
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

/** A session over the fake harness with one idle pane: fallback keystroke Stop, or native `pane.interrupt`. */
async function setupFakeSession(
  opts: {
    nativeInterrupt?: () => Promise<unknown>;
    submitPrompt?: (text: string) => Promise<PromptDelivery>;
  } = {},
) {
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
    agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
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
      return opts.submitPrompt ? opts.submitPrompt(text) : { type: "accepted" };
    },
  };
  const { nativeInterrupt } = opts;

  const session = new MuxHarnessSession("stop-pending", bindingOf(agent(), adapter), {
    adapter,
    interruptConfirmMs: 100,
    interruptPollMs: 20,
    ...(nativeInterrupt
      ? {
          capabilities: () => ({
            closePane: true,
            processIdentity: { local: true, remote: false },
            guardedWrite: "best-effort" as const,
            terminalAttach: true,
            ansiScreenRead: false,
            nativeInterrupt: true,
            liveSessionRef: true,
            requireRecognisedInputBox: false,
          }),
        }
      : {}),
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
      if (method === "pane.interrupt" && nativeInterrupt) return nativeInterrupt();
      return { type: "ok" };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  await session.open(sessionConfig, "skip");
  await session.live.reconcile();

  const setStatus = async (next: AgentStatus) => {
    status = next;
    await session.live.reconcile();
  };
  let probes = 0;
  /** Send one message, assert it is refused with `not_written` + `agent_busy`, and return the refusal text. */
  const refusal = async (): Promise<string | undefined> => {
    const id = `probe-${++probes}`;
    const beforeBusy = observability.snapshot()?.delivery?.byReason?.agent_busy ?? 0;
    const beforeNotWritten = observability.snapshot()?.delivery?.notWritten ?? 0;
    await session.prompt(promptOf(id, "Probe"));
    const result = promptResultsOf(events, id)[0]?.result;
    if (result?.type !== "failed") return undefined;
    expect(result.error.code).toBe("not_written");
    expect(observability.snapshot()?.delivery?.byReason?.agent_busy).toBe(beforeBusy + 1);
    expect(observability.snapshot()?.delivery?.notWritten).toBe(beforeNotWritten + 1);
    return result.error.message;
  };
  const stopWarnings = () =>
    events.filter((e) => e.type === "session.notice" && e.notice.title === "Interrupt has not ended the turn").length;
  /** Start a turn from Paseo and let the backend report it as working. */
  const startTurn = async (id: string, text: string) => {
    await session.prompt(promptOf(id, text));
    await setStatus("working");
  };
  return { session, transcript, events, submitted, setStatus, refusal, stopWarnings, startTurn };
}

/** A `pane.interrupt` whose replies the test releases one at a time. */
function gatedInterrupt() {
  const pending: Array<(reply: unknown) => void> = [];
  return {
    nativeInterrupt: () => new Promise<unknown>((resolve) => pending.push(resolve)),
    async reply(outcome: "stopped" | "still_working"): Promise<void> {
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      pending.shift()?.({ type: "pane_interrupted", outcome, key: "esc" });
    },
  };
}

const STOP_TEXT = "Stop is still finishing for the current turn; nothing was sent. Try again in a moment.";
const BUSY_TEXT = "Agent is already working";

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
    const rig = await setupFakeSession();
    await rig.startTurn("m1", "First task");
    expect(await rig.refusal()).toBe(BUSY_TEXT);

    await rig.session.interrupt("stop-tmux");
    expect(await rig.refusal()).toBe(STOP_TEXT);
    expect(rig.submitted).toEqual(["First task"]);
  });

  it("explains that Stop is finishing while herdr-core native pane.interrupt is in flight", async () => {
    const gate = gatedInterrupt();
    const rig = await setupFakeSession({ nativeInterrupt: gate.nativeInterrupt });
    await rig.startTurn("m1", "Task 1");

    // Native herdr-core pane.interrupt watches for up to 3 s (> Paseo's 2 s cancel window).
    const stop = rig.session.interrupt("stop-hc");
    expect(await rig.refusal()).toBe(STOP_TEXT);
    expect(rig.submitted).toEqual(["Task 1"]);

    await gate.reply("stopped");
    await stop;
    expect(rig.session.state.tracker.isInterrupted).toBe(true);
  });

  it("goes back to the busy text once the fallback Stop's confirm window expires, and keeps the id retryable", async () => {
    const rig = await setupFakeSession();
    await rig.startTurn("m1", "First task");

    await rig.session.interrupt("stop-ignored");
    expect(await rig.refusal()).toBe(STOP_TEXT);

    await vi.waitFor(() => expect(rig.stopWarnings()).toBe(1));
    expect(await rig.refusal()).toBe(BUSY_TEXT);
    await rig.session.prompt(promptOf("m2", "Next message"));
    expect(promptResultsOf(rig.events, "m2")[0]?.result).toEqual({
      type: "failed",
      error: { message: BUSY_TEXT, code: "not_written" },
    });

    rig.transcript.append({ id: "u1", kind: "user", text: "First task" });
    rig.transcript.append({ id: "a1", kind: "assistant", text: "done", end: "completed" });
    await rig.setStatus("idle");
    await rig.session.prompt(promptOf("m2", "Next message"));
    expect(rig.submitted).toEqual(["First task", "Next message"]);
    expect(promptResultsOf(rig.events, "m2")[1]?.result.type).toBe("turn");
  });

  it("goes back to the busy text after native pane.interrupt reports still_working, and a second Stop is pending again", async () => {
    const gate = gatedInterrupt();
    const rig = await setupFakeSession({ nativeInterrupt: gate.nativeInterrupt });
    await rig.startTurn("m1", "Task 1");

    const first = rig.session.interrupt("stop-1");
    expect(await rig.refusal()).toBe(STOP_TEXT);
    await gate.reply("still_working");
    await first;
    expect(rig.stopWarnings()).toBe(1);
    expect(await rig.refusal()).toBe(BUSY_TEXT);

    const second = rig.session.interrupt("stop-2");
    expect(await rig.refusal()).toBe(STOP_TEXT);
    await gate.reply("still_working");
    await second;
    expect(await rig.refusal()).toBe(BUSY_TEXT);
    expect(rig.submitted).toEqual(["Task 1"]);
  });

  it("reports a second fallback Stop as pending until its own confirm window expires", async () => {
    const rig = await setupFakeSession();
    await rig.startTurn("m1", "Task 1");

    await rig.session.interrupt("stop-1");
    await vi.waitFor(() => expect(rig.stopWarnings()).toBe(1));
    expect(await rig.refusal()).toBe(BUSY_TEXT);

    // The second interrupt() has returned, so only the tracker still knows about it.
    await rig.session.interrupt("stop-2");
    expect(await rig.refusal()).toBe(STOP_TEXT);
    await vi.waitFor(() => expect(rig.stopWarnings()).toBe(2));
    expect(await rig.refusal()).toBe(BUSY_TEXT);
  });

  it("does not carry any Stop state from a failed Stop into the next turn", async () => {
    const rig = await setupFakeSession();
    await rig.startTurn("m1", "First task");
    await rig.session.interrupt("stop-1");
    await vi.waitFor(() => expect(rig.stopWarnings()).toBe(1));
    expect(await rig.refusal()).toBe(BUSY_TEXT);

    rig.transcript.append({ id: "u1", kind: "user", text: "First task" });
    rig.transcript.append({ id: "a1", kind: "assistant", text: "done", end: "completed" });
    await rig.setStatus("idle");
    await rig.startTurn("m2", "Second task");
    expect(rig.session.state.tracker.isInterrupted).toBe(false);
    expect(await rig.refusal()).toBe(BUSY_TEXT);

    await rig.session.interrupt("stop-2");
    expect(await rig.refusal()).toBe(STOP_TEXT);
    expect(rig.submitted).toEqual(["First task", "Second task"]);
  });

  it("explains that Stop is finishing when Stop is pressed while a reserved prompt is still being delivered", async () => {
    let enteredSubmit!: () => void;
    const submitStarted = new Promise<void>((resolve) => {
      enteredSubmit = resolve;
    });
    let resolveSubmit!: (outcome: PromptDelivery) => void;
    const submitGate = new Promise<PromptDelivery>((resolve) => {
      resolveSubmit = resolve;
    });
    const rig = await setupFakeSession({
      submitPrompt: async () => {
        enteredSubmit();
        return submitGate;
      },
    });

    const delivery = rig.session.prompt(promptOf("m1", "In-flight prompt"));
    await submitStarted;
    expect(rig.session.state.admitting).toBe(true);
    expect(rig.session.state.tracker.activeTurn).not.toBeNull();
    // Before Stop is pressed, another prompt still gets the normal busy refusal.
    expect(await rig.refusal()).toBe(BUSY_TEXT);

    // Stop pressed while submitPrompt is still in flight -> follow-up prompt sees STOP_TEXT.
    const stop = rig.session.interrupt("stop-during-delivery");
    expect(await rig.refusal()).toBe(STOP_TEXT);
    expect(rig.submitted).toEqual(["In-flight prompt"]);

    // Once delivery accepts, Stop proceeds to interrupt the turn with no flicker back to generic busy.
    resolveSubmit({ type: "accepted" });
    await delivery;
    expect(await rig.refusal()).toBe(STOP_TEXT);
    await stop;
    expect(rig.session.state.tracker.isInterrupted).toBe(true);
    expect(await rig.refusal()).toBe(STOP_TEXT);
  });

  it("does not leak Stop-pending state when an in-flight prompt is rejected while Stop is waiting", async () => {
    let enteredSubmit!: () => void;
    const submitStarted = new Promise<void>((resolve) => {
      enteredSubmit = resolve;
    });
    let resolveSubmit!: (outcome: PromptDelivery) => void;
    const submitGate = new Promise<PromptDelivery>((resolve) => {
      resolveSubmit = resolve;
    });
    let calls = 0;
    const rig = await setupFakeSession({
      submitPrompt: async () => {
        calls += 1;
        if (calls === 1) {
          enteredSubmit();
          return submitGate;
        }
        return { type: "accepted" };
      },
    });

    const first = rig.session.prompt(promptOf("m1", "Rejected prompt"));
    await submitStarted;
    const stop = rig.session.interrupt("stop-during-rejected-delivery");
    expect(await rig.refusal()).toBe(STOP_TEXT);

    resolveSubmit({ type: "rejected", message: "Input box was dirty" });
    await first;
    await stop;
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    // Next turn has no pending Stop and must report the normal busy message.
    await rig.startTurn("m2", "Clean follow-up");
    expect(rig.session.state.tracker.isInterrupted).toBe(false);
    expect(await rig.refusal()).toBe(BUSY_TEXT);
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
