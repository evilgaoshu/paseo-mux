import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { submitPiPrompt } from "../server/harness/pi/input-routing.js";
import type {
  HarnessAdapter,
  HarnessCommand,
  HookInterruptResult,
  InputTarget,
  PromptDelivery,
  SlashCommandEffect,
  TerminalOverlayState,
} from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeConfig, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-slash" },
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

function textPrompt(
  clientMessageId: string,
  text: string,
  delivery: "auto" | "steer" = "auto",
): ProviderPrompt {
  return {
    clientMessageId,
    delivery,
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

function commandPrompt(
  clientMessageId: string,
  name: string,
  args = "",
  delivery: "auto" | "steer" = "auto",
): ProviderPrompt {
  return {
    clientMessageId,
    delivery,
    input: { type: "command", name, arguments: args },
  };
}

type PromptResultEvent = Extract<ProviderEvent, { type: "session.prompt_result" }>;
type NoticeEvent = Extract<ProviderEvent, { type: "session.notice" }>;
type TurnEvent = Extract<ProviderEvent, { type: "session.turn" }>;

const promptResultsOf = (events: ProviderEvent[], clientMessageId?: string): PromptResultEvent[] =>
  events.filter(
    (e): e is PromptResultEvent =>
      e.type === "session.prompt_result" &&
      (clientMessageId === undefined || e.clientMessageId === clientMessageId),
  );

const noticesOf = (events: ProviderEvent[], id?: string): NoticeEvent[] =>
  events.filter(
    (e): e is NoticeEvent => e.type === "session.notice" && (id === undefined || e.notice.id === id),
  );

const turnsOf = (events: ProviderEvent[]): TurnEvent[] =>
  events.filter((e): e is TurnEvent => e.type === "session.turn");

const notificationRowsOf = (events: ProviderEvent[]): string[] =>
  events.flatMap((e) =>
    e.type === "timeline.item" && e.item.type === "notification" ? [e.item.message] : [],
  );

const sessions: MuxHarnessSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
  vi.useRealTimers();
});

interface RigOptions {
  classifySlashInput?: HarnessAdapter["classifySlashInput"];
  inspectTerminalOverlay?: () => Promise<TerminalOverlayState> | TerminalOverlayState;
  inspectInput?: HarnessAdapter["inspectInput"];
  listCommands?: readonly HarnessCommand[];
  submitPrompt?: HarnessAdapter["submitPrompt"];
  inProcessResetCommand?: "/clear" | "/new";
  checkResetInput?: HarnessAdapter["checkResetInput"];
  submitInProcessReset?: HarnessAdapter["submitInProcessReset"];
  interruptPendingHookApprovals?: () => Promise<HookInterruptResult>;
  sessionRefTiming?: "immediate" | "lazy";
  capabilities?: Partial<BackendCapabilities>;
  config?: FakeConfig;
  adapterInterrupt?: HarnessAdapter["interrupt"];
  softSlashSettleMs?: number;
  sessionSwitchTimeoutMs?: number;
  now?: () => number;
  readProcessInstanceId?: (pid: number) => Promise<string>;
  transcriptsBySessionId?: Record<string, FakeTranscript>;
}

function defaultClassifier(
  text: string,
  ctx?: { discoveredCommands?: readonly HarnessCommand[] },
): SlashCommandEffect | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const cmd = trimmed.split(/\s+/, 1)[0]!.toLowerCase();
  if (cmd === "/swarm" || cmd === "/model") return "panel";
  if (cmd === "/diff" || cmd === "/cost") return "local";
  if (cmd === "/clear" || cmd === "/new" || cmd === "/resume") return "session";
  const bare = cmd.slice(1);
  if (ctx?.discoveredCommands?.some((c) => c.name === bare)) return "turn";
  return "unknown";
}

async function setupRig(opts: RigOptions = {}) {
  const defaultTranscript = new FakeTranscript();
  defaultTranscript.set([
    { id: "u0", kind: "user", text: "init" },
    { id: "a0", kind: "assistant", text: "ready" },
  ]);
  const transcriptsById: Record<string, FakeTranscript> = {
    "fake-session-1": defaultTranscript,
    ...opts.transcriptsBySessionId,
  };
  let agent = makeAgent({ agent_status: "idle" });
  let proc: { pid: number; name: string; argv?: string[] } = { pid: 100, name: "fake" };
  let procStartToken = "start-1";
  let overlayState: TerminalOverlayState = "closed";
  let overlayInspectCalls = 0;
  const submissions: Array<{ text: string; delivery?: string; viaReset?: boolean; ref?: InputTarget["ref"] }> = [];
  const sentReqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const events: ProviderEvent[] = [];

  const base = makeFakeAdapter(defaultTranscript, { config: opts.config });
  const adapter: HarnessAdapter = {
    ...base,
    supportsSteer: true,
    ...(opts.sessionRefTiming ? { sessionRefTiming: opts.sessionRefTiming } : {}),
    ...(opts.inProcessResetCommand ? { inProcessResetCommand: opts.inProcessResetCommand } : {}),
    ...(opts.checkResetInput ? { checkResetInput: opts.checkResetInput } : {}),
    ...(opts.submitInProcessReset
      ? {
          submitInProcessReset: async (target, ctx) => {
            submissions.push({ text: opts.inProcessResetCommand ?? "/clear", delivery: ctx.delivery, viaReset: true, ref: target.ref });
            return opts.submitInProcessReset!(target, ctx);
          },
        }
      : {}),
    ...(opts.interruptPendingHookApprovals
      ? { interruptPendingHookApprovals: opts.interruptPendingHookApprovals }
      : {}),
    ...(opts.adapterInterrupt ? { interrupt: opts.adapterInterrupt } : {}),
    ...(opts.listCommands ? { listCommands: async () => opts.listCommands! } : {}),
    inspectInput: opts.inspectInput ?? (async ({ pid }) => ({ pid, instanceId: `${pid}@${procStartToken}` })),
    classifySlashInput: opts.classifySlashInput ?? defaultClassifier,
    inspectTerminalOverlay: async () => {
      overlayInspectCalls++;
      if (opts.inspectTerminalOverlay) return opts.inspectTerminalOverlay();
      return overlayState;
    },
    openTranscript: (locator) => {
      const store = transcriptsById[locator.nativeSessionKey] ?? defaultTranscript;
      return makeFakeAdapter(store).openTranscript(locator);
    },
    submitPrompt: opts.submitPrompt
      ? async (target, text, ctx) => {
          submissions.push({ text, delivery: ctx.delivery, ref: target.ref });
          return opts.submitPrompt!(target, text, ctx);
        }
      : async (target, text, ctx): Promise<PromptDelivery> => {
          submissions.push({ text, delivery: ctx.delivery, ref: target.ref });
          return { type: "accepted" };
        },
    isOccupant: (info) => info.foreground_processes.some((p) => p.name === "fake"),
  };

  const caps: BackendCapabilities = {
    closePane: true,
    processIdentity: { local: true, remote: false },
    guardedWrite: "best-effort",
    terminalAttach: true,
    ansiScreenRead: true,
    nativeInterrupt: false,
    liveSessionRef: true,
    requireRecognisedInputBox: false,
    ...opts.capabilities,
  };

  const session = new MuxHarnessSession("s-slash", bindingOf(agent, adapter), {
    adapter,
    capabilities: () => caps,
    ...(opts.softSlashSettleMs !== undefined ? { softSlashSettleMs: opts.softSlashSettleMs } : {}),
    ...(opts.sessionSwitchTimeoutMs !== undefined ? { sessionSwitchTimeoutMs: opts.sessionSwitchTimeoutMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    readProcessInstanceId: opts.readProcessInstanceId ?? (async (pid) => `${pid}@${procStartToken}`),
    listAgents: async () => [structuredClone(agent)],
    request: mockBackendRequest(async (method, params) => {
      sentReqs.push({ method, params });
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: proc.pid,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: proc.pid, name: proc.name, ...(proc.argv ? { argv: proc.argv } : {}) }],
          },
        };
      }
      return { type: "ok" };
    }),
    subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
    emit: (e) => events.push(e),
  });
  sessions.push(session);
  await session.open(baseConfig, "skip");
  await session.live.reconcile();
  events.length = 0;
  sentReqs.length = 0;
  overlayInspectCalls = 0;

  return {
    session,
    transcript: defaultTranscript,
    events,
    submissions,
    sentReqs,
    getOverlayInspectCalls: () => overlayInspectCalls,
    setOverlay: (next: TerminalOverlayState) => { overlayState = next; },
    setAgent: (patch: Partial<AgentInfo>) => { agent = { ...agent, ...patch }; },
    setStatus: (status: AgentStatus) => { agent = { ...agent, agent_status: status }; },
    setProc: (next: { pid: number; name: string; argv?: string[] }) => { proc = next; },
    setProcStartToken: (token: string) => { procStartToken = token; },
  };
}

describe("slash-command classes and terminal overlay", () => {
  it("refuses panel slash commands on both normal sends and steers with zero bytes written", async () => {
    const rig = await setupRig();

    // Normal send (message)
    await rig.session.prompt(textPrompt("panel-1", "/swarm board"));
    expect(rig.submissions).toHaveLength(0);
    expect(turnsOf(rig.events)).toHaveLength(0);
    const res1 = promptResultsOf(rig.events, "panel-1")[0]!;
    expect(res1.result).toMatchObject({
      type: "failed",
      error: { code: "not_written" },
    });
    if (res1.result.type === "failed") {
      expect(res1.result.error.message).toContain("/swarm board");
      expect(res1.result.error.message).toContain("Open in terminal");
    }

    // Normal send (command input)
    await rig.session.prompt(commandPrompt("panel-cmd", "model"));
    expect(rig.submissions).toHaveLength(0);
    const resCmd = promptResultsOf(rig.events, "panel-cmd")[0]!;
    expect(resCmd.result).toMatchObject({ type: "failed", error: { code: "not_written" } });
    if (resCmd.result.type === "failed") {
      expect(resCmd.result.error.message).toContain("Open in terminal");
    }

    // Start a real turn, then try panel command as steer
    await rig.session.prompt(textPrompt("turn-1", "do real work"));
    rig.setStatus("working");
    rig.transcript.append({ id: "u1", kind: "user", text: "do real work" });
    await rig.session.live.reconcile();
    const activeTurnId = rig.session.state.tracker.activeTurn;
    expect(activeTurnId).toBeTruthy();

    await rig.session.prompt(textPrompt("panel-steer", "/swarm board", "steer"));
    expect(rig.submissions).toHaveLength(1); // only "do real work"
    const resSteer = promptResultsOf(rig.events, "panel-steer")[0]!;
    expect(resSteer.result).toMatchObject({ type: "failed", error: { code: "not_written" } });
    if (resSteer.result.type === "failed") {
      expect(resSteer.result.error.message).toContain("Open in terminal");
    }
    expect(rig.session.state.tracker.activeTurn).toBe(activeTurnId);
  });

  it("handles local slash commands: refuses steer & busy, runs when idle without a turn, emits completed + info row, and is idempotent", async () => {
    const rig = await setupRig();

    // Idle local command -> accepted without reserving a turn
    await rig.session.prompt(textPrompt("local-1", "/diff"));
    expect(rig.submissions).toMatchObject([{ text: "/diff", delivery: "auto" }]);
    expect(turnsOf(rig.events)).toHaveLength(0);
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(rig.session.state.pending).toBeNull();
    expect(rig.session.state.pendingSteers).toEqual([]);
    expect(promptResultsOf(rig.events, "local-1")[0]!.result).toEqual({ type: "completed" });
    expect(notificationRowsOf(rig.events)).toEqual(["Ran /diff in the terminal"]);

    // Duplicate clientMessageId -> idempotent replay of completed, never re-sends
    await rig.session.prompt(textPrompt("local-1", "/diff"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "local-1")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "local-1")[1]!.result).toEqual({ type: "completed" });

    // Busy: start a real turn, then verify local is refused as both normal send and steer
    await rig.session.prompt(textPrompt("real-1", "work"));
    rig.setStatus("working");
    rig.transcript.append({ id: "u1", kind: "user", text: "work" });
    await rig.session.live.reconcile();

    await rig.session.prompt(textPrompt("local-busy", "/diff", "auto"));
    expect(promptResultsOf(rig.events, "local-busy")[0]!.result).toMatchObject({
      type: "failed",
      error: { code: "not_written" },
    });

    await rig.session.prompt(textPrompt("local-steer", "/diff", "steer"));
    expect(promptResultsOf(rig.events, "local-steer")[0]!.result).toMatchObject({
      type: "failed",
      error: { code: "not_written" },
    });
    expect(rig.submissions).toHaveLength(2); // only "/diff" (idle) + "work"
  });

  it("enters terminal_overlay open or unknown after a local command when input box disappears or screen is unreadable", async () => {
    const rig = await setupRig();
    rig.setOverlay("open");

    await rig.session.prompt(textPrompt("local-open", "/diff"));
    expect(rig.session.state.terminalOverlay).toBe("open");
    expect(noticesOf(rig.events, "terminal-overlay")).toHaveLength(1);
    expect(noticesOf(rig.events, "terminal-overlay")[0]!.notice.title).toBe("A panel is open in the terminal");

    // Reset to closed, then simulate unreadable screen after local command -> enters "unknown" (never "closed")
    rig.setOverlay("closed");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("closed");

    rig.setOverlay("unknown");
    await rig.session.prompt(textPrompt("local-unknown-screen", "/cost"));
    expect(rig.session.state.terminalOverlay).toBe("unknown");
    const lastOverlayNotice = noticesOf(rig.events, "terminal-overlay").at(-1);
    expect(lastOverlayNotice?.notice.dismissed).toBeUndefined();
  });

  it("reconciles overlay open/closed/unknown, ignores blocked approvals, and gates prompt() and configure()", async () => {
    const fakeConfig = new FakeConfig();
    const rig = await setupRig({
      capabilities: { requireRecognisedInputBox: true },
      config: fakeConfig,
    });

    // Blocked status must NOT inspect overlay or mistake an approval dialog for a panel
    rig.setOverlay("open");
    rig.setStatus("blocked");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("closed");
    expect(rig.getOverlayInspectCalls()).toBe(0);

    // Complete that blocked turn, then non-blocked reconcile on requireRecognisedInputBox detects panel opened directly in terminal
    rig.transcript.append({ id: "a-blocked", kind: "assistant", text: "approved", end: "completed" });
    rig.setStatus("idle");
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(rig.session.state.terminalOverlay).toBe("open");
    expect(noticesOf(rig.events, "terminal-overlay")).toHaveLength(1);

    // Send gate refuses normal send and configure() while open
    await rig.session.prompt(textPrompt("blocked-send", "hello"));
    expect(rig.submissions).toHaveLength(0);
    expect(promptResultsOf(rig.events, "blocked-send")[0]!.result).toMatchObject({
      type: "failed",
      error: { code: "not_written" },
    });

    await rig.session.configure("cfg-1", { model: "fake/plain" });
    expect(fakeConfig.configureCalls).toHaveLength(0);
    expect(rig.events.some((e) => e.type === "request.failed" && e.requestId === "cfg-1" && e.error.code === "not_written")).toBe(true);

    // Unreadable screen while open MUST transition to "unknown" (NEVER "closed")
    rig.setOverlay("unknown");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("unknown");

    // Still refuses sends while "unknown"
    await rig.session.prompt(textPrompt("blocked-unknown", "hello again"));
    expect(rig.submissions).toHaveLength(0);
    const unkRes = promptResultsOf(rig.events, "blocked-unknown")[0]!.result;
    expect(unkRes).toMatchObject({ type: "failed", error: { code: "not_written" } });
    if (unkRes.type === "failed") {
      expect(unkRes.error.message).toContain("could not be read");
    }

    // Screen returns closed -> transitions back to "closed", dismisses notice, sends resume
    rig.setOverlay("closed");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("closed");
    expect(noticesOf(rig.events, "terminal-overlay").at(-1)?.notice.dismissed).toBe(true);

    await rig.session.prompt(textPrompt("ok-after-close", "now it works"));
    expect(rig.submissions).toHaveLength(1);
  });

  it("Stop in overlay sends Esc as Close panel without calling interruptRequested or ending an active turn (idle and active)", async () => {
    const adapterInterrupt = vi.fn(async () => ({ type: "stopped" as const }));
    const rig = await setupRig({
      capabilities: { requireRecognisedInputBox: true, nativeInterrupt: true },
      adapterInterrupt,
    });

    // Case 1: Idle with overlay open
    rig.setOverlay("open");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("open");
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    rig.sentReqs.length = 0;
    // Simulate Esc closing the panel before re-inspection
    rig.setOverlay("closed");
    // Re-open state directly so interrupt sees overlay open, while inspectTerminalOverlay will read "closed" after Esc
    rig.session.state.terminalOverlay = "open";

    await rig.session.interrupt("stop-idle-overlay");
    expect(adapterInterrupt).not.toHaveBeenCalled();
    expect(rig.sentReqs.some((r) => r.method === "pane.interrupt")).toBe(false);
    expect(rig.sentReqs.some((r) => r.method === "pane.process_info")).toBe(true);
    const escReq = rig.sentReqs.find((r) => r.method === "pane.send_keys");
    expect(escReq?.params).toMatchObject({
      pane_id: "hc:t1",
      keys: ["escape"],
      check_writable: true,
      expected_pid: 100,
    });
    expect(noticesOf(rig.events, "terminal-overlay-close")[0]?.notice.title).toBe("Close panel");
    expect(noticesOf(rig.events, "terminal-overlay-close").at(-1)?.notice.dismissed).toBe(true);
    expect(rig.session.state.terminalOverlay).toBe("closed");
    expect(rig.events.some((e) => e.type === "request.completed" && e.requestId === "stop-idle-overlay")).toBe(true);

    // Case 2: Active turn with overlay open -> sends Esc WITHOUT calling interruptRequested() or ending the turn
    await rig.session.prompt(textPrompt("active-turn-1", "long task"));
    rig.setStatus("working");
    rig.transcript.append({ id: "u1", kind: "user", text: "long task" });
    rig.setOverlay("open");
    await rig.session.live.reconcile();
    const activeTurnId = rig.session.state.tracker.activeTurn;
    expect(activeTurnId).toBeTruthy();
    expect(rig.session.state.terminalOverlay).toBe("open");

    // Steer is also refused while overlay is open
    await rig.session.prompt(textPrompt("steer-in-overlay", "mid-turn steer", "steer"));
    expect(promptResultsOf(rig.events, "steer-in-overlay")[0]!.result).toMatchObject({
      type: "failed",
      error: { code: "not_written" },
    });

    rig.sentReqs.length = 0;
    rig.setOverlay("closed");
    await rig.session.interrupt("stop-active-overlay");

    expect(adapterInterrupt).not.toHaveBeenCalled();
    expect(rig.sentReqs.some((r) => r.method === "pane.interrupt")).toBe(false);
    expect(rig.sentReqs.some((r) => r.method === "pane.send_keys" && JSON.stringify(r.params?.keys) === '["escape"]')).toBe(true);
    expect(rig.session.state.tracker.isInterrupted).toBe(false);
    expect(rig.session.state.tracker.activeTurn).toBe(activeTurnId);
    expect(rig.session.state.terminalOverlay).toBe("closed");
  });

  it("Stop in overlay refuses to send Esc into a bare shell foreground", async () => {
    const rig = await setupRig({ capabilities: { requireRecognisedInputBox: true } });
    rig.setOverlay("open");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("open");

    rig.sentReqs.length = 0;
    // Live process_info changes to a bare shell after validateAgent (simulate race)
    const origRequest = rig.session.deps.request;
    let processCalls = 0;
    rig.session.deps.request = mockBackendRequest(async (method, params) => {
      if (method === "pane.process_info") {
        processCalls++;
        if (processCalls >= 2) {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t1",
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "zsh" }],
            },
          };
        }
      }
      return origRequest(method, params);
    });

    await rig.session.interrupt("stop-shell-race");
    expect(rig.sentReqs.some((r) => r.method === "pane.send_keys")).toBe(false);
    expect(noticesOf(rig.events, "interrupt-failed")).toHaveLength(1);
  });

  it("handles session commands (/clear, /resume): refuses steer, confirms OSC 7577 ref switch on same PID, rebinds without freezing, and handles timeout", async () => {
    const t2 = new FakeTranscript();
    t2.set([]);
    const t3 = new FakeTranscript();
    t3.set([
      { id: "u-old", kind: "user", text: "previous question" },
      { id: "a-old", kind: "assistant", text: "previous answer" },
    ]);

    let nextRefOnSubmit: string | null = "fake-session-2";
    const rig = await setupRig({
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 60,
      transcriptsBySessionId: { "fake-session-2": t2, "fake-session-3": t3 },
      submitInProcessReset: async () => {
        if (nextRefOnSubmit) {
          rig.setAgent({
            agent_session: {
              source: `herdr:${FAKE_HARNESS_ID}`,
              agent: FAKE_HARNESS_ID,
              kind: "id",
              value: nextRefOnSubmit,
            },
          });
        }
        return { type: "accepted" };
      },
      submitPrompt: async (_target, text) => {
        if (text.trim() === "/resume fake-session-3") {
          rig.setAgent({
            agent_session: {
              source: `herdr:${FAKE_HARNESS_ID}`,
              agent: FAKE_HARNESS_ID,
              kind: "id",
              value: "fake-session-3",
            },
          });
        }
        return { type: "accepted" };
      },
    });

    // 1. /clear confirmed via OSC 7577 ref change on same PID -> rebinds in place without freezing
    await rig.session.prompt(textPrompt("sess-clear", "/clear"));
    expect(rig.submissions[0]).toMatchObject({ text: "/clear", viaReset: true });
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "fake-session-2" });
    expect(promptResultsOf(rig.events, "sess-clear")[0]!.result).toEqual({ type: "completed" });
    expect(notificationRowsOf(rig.events)).toContain("Ran /clear in the terminal");
    // Reconcile after rebind stays active (does not freeze as "The native session changed")
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("active");

    // 2. /resume fake-session-3 -> delivers via submitPrompt, rebinds, seeds resumed history without starting phantom turn
    await rig.session.prompt(textPrompt("sess-resume", "/resume fake-session-3"));
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "fake-session-3" });
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(promptResultsOf(rig.events, "sess-resume")[0]!.result).toEqual({ type: "completed" });
    expect(notificationRowsOf(rig.events)).toContain("Ran /resume fake-session-3 in the terminal");

    // 3. Unconfirmed timeout -> completes with info notice, never freezes, never resends
    nextRefOnSubmit = null;
    await rig.session.prompt(textPrompt("sess-timeout", "/clear"));
    expect(rig.session.state.outcome).toBe("active");
    expect(promptResultsOf(rig.events, "sess-timeout")[0]!.result).toEqual({ type: "completed" });
    const unconfirmed = noticesOf(rig.events, "session-switch-unconfirmed")[0];
    expect(unconfirmed?.notice.description).toContain("session switch could not be confirmed automatically");

    // 4. Steer refusal on session command while working
    await rig.session.prompt(textPrompt("work-before-steer", "run something"));
    rig.setStatus("working");
    t3.append({ id: "u-new", kind: "user", text: "run something" });
    await rig.session.live.reconcile();

    await rig.session.prompt(textPrompt("sess-steer", "/clear", "steer"));
    expect(promptResultsOf(rig.events, "sess-steer")[0]!.result).toMatchObject({
      type: "failed",
      error: { code: "not_written" },
    });
  });

  it("rebinds lazy-ref session to null when OSC 7577 clears after /clear", async () => {
    const rig = await setupRig({
      sessionRefTiming: "lazy",
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 60,
      submitInProcessReset: async () => {
        rig.setAgent({ agent_session: null });
        return { type: "accepted" };
      },
    });

    await rig.session.prompt(textPrompt("lazy-clear", "/clear"));
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.binding.sessionRef).toBeNull();
    expect(rig.session.state.reader).toBeNull();
    expect(rig.session.state.tracker.evidenceMode).toBe("status");
    expect(promptResultsOf(rig.events, "lazy-clear")[0]!.result).toEqual({ type: "completed" });
    expect(notificationRowsOf(rig.events)).toContain("Ran /clear in the terminal");
  });

  it("handles unknown slash commands: omits from pendingSteers on steer, soft-settles silently as local when idle, or graduates to a real turn", async () => {
    let fakeNow = 10_000;
    const rig = await setupRig({
      now: () => fakeNow,
      softSlashSettleMs: 1_500,
    });

    // 1. Normal send of unknown slash command that stays idle -> soft reservation settles silently as local
    await rig.session.prompt(textPrompt("unk-local", "/mystery"));
    expect(rig.session.state.tracker.isActive).toBe(true);
    expect(rig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/mystery");

    // Before settle window: still active
    fakeNow += 500;
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.isActive).toBe(true);

    // After settle window: settles silently as canceled (no error), emits info row, inspects overlay
    rig.setOverlay("open");
    fakeNow += 1_100;
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(rig.session.state.pending).toBeNull();
    const settledTurn = turnsOf(rig.events).findLast((t) => t.state === "canceled");
    expect(settledTurn).toBeDefined();
    expect(settledTurn?.error).toBeUndefined();
    expect(notificationRowsOf(rig.events)).toContain("Ran /mystery in the terminal");
    expect(rig.session.state.terminalOverlay).toBe("open");

    // Close overlay before next test
    rig.setOverlay("closed");
    await rig.session.live.reconcile();

    // 2. Normal send of unknown slash command that graduates to a real turn when user_message / working appears
    await rig.session.prompt(textPrompt("unk-turn", "/custom-workflow"));
    expect(rig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/custom-workflow");
    rig.setStatus("working");
    rig.transcript.append({ id: "u-unk", kind: "user", text: "/custom-workflow" });
    await rig.session.live.reconcile();
    expect(rig.session.state.pending?.softSlashCommand).toBeUndefined();
    expect(rig.session.state.tracker.isActive).toBe(true);

    // 3. Unknown slash command as steer while working -> delivered, NOT pushed to pendingSteers
    await rig.session.prompt(textPrompt("unk-steer", "/status-check", "steer"));
    expect(promptResultsOf(rig.events, "unk-steer")[0]!.result).toMatchObject({ type: "steer" });
    expect(rig.session.state.pendingSteers).toEqual([]);

    // Complete graduated turn normally
    rig.transcript.append({ id: "a-unk", kind: "assistant", text: "workflow done" });
    rig.setStatus("idle");
    fakeNow += 5_000;
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();
    expect(turnsOf(rig.events).at(-1)?.state).toBe("completed");
  });

  it("populates state.discoveredCommands from listCommands and forwards them to classifySlashInput", async () => {
    const seenDiscovered: Array<readonly HarnessCommand[] | undefined> = [];
    const rig = await setupRig({
      listCommands: [{ name: "deploy", description: "Deploy app", kind: "skill" }],
      classifySlashInput: (text, ctx) => {
        seenDiscovered.push(ctx?.discoveredCommands);
        return defaultClassifier(text, ctx);
      },
    });

    expect(rig.session.state.discoveredCommands).toEqual([
      { name: "deploy", description: "Deploy app", kind: "skill" },
    ]);

    // `/deploy` is classified as "turn" because it is in discoveredCommands -> starts a real turn without softSlashCommand
    await rig.session.prompt(textPrompt("skill-1", "/deploy"));
    expect(seenDiscovered[0]).toEqual([{ name: "deploy", description: "Deploy app", kind: "skill" }]);
    expect(rig.session.state.tracker.isActive).toBe(true);
    expect(rig.session.state.pending?.softSlashCommand).toBeUndefined();
  });

  it("refuses /clear with not_written when checkResetInput rejects (e.g. unsent draft)", async () => {
    const rig = await setupRig({
      inProcessResetCommand: "/clear",
      checkResetInput: async () => ({ type: "rejected", message: "Unsent text in terminal input box" }),
    });

    await rig.session.prompt(textPrompt("clear-draft", "/clear"));
    expect(rig.submissions).toHaveLength(0);
    expect(promptResultsOf(rig.events, "clear-draft")[0]!.result).toEqual({
      type: "failed",
      error: { message: "Unsent text in terminal input box", code: "not_written" },
    });
  });

  it("arms a short timer so soft-reserved unknown slash commands settle automatically without manual reconcile", async () => {
    const rig = await setupRig({ softSlashSettleMs: 30 });

    await rig.session.prompt(textPrompt("unk-timer", "/auto-settle"));
    expect(rig.session.state.tracker.isActive).toBe(true);

    await vi.waitFor(() => {
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(notificationRowsOf(rig.events)).toContain("Ran /auto-settle in the terminal");
    }, { timeout: 1_000 });
  });

  it("deliverSessionSlashCommand passes ref: null to submitPrompt and rejects PID reuse with changed start time", async () => {
    const t2 = new FakeTranscript();
    t2.set([]);
    let simulatePidReuse = true;
    const rig = await setupRig({
      sessionSwitchTimeoutMs: 60,
      transcriptsBySessionId: { "fake-session-2": t2 },
      submitPrompt: async (_target, text) => {
        if (text.trim() === "/resume fake-session-2") {
          if (simulatePidReuse) rig.setProcStartToken("reused-start");
          rig.setAgent({
            agent_session: {
              source: `herdr:${FAKE_HARNESS_ID}`,
              agent: FAKE_HARNESS_ID,
              kind: "id",
              value: "fake-session-2",
            },
          });
        }
        return { type: "accepted" };
      },
    });

    // Simulate PID reuse right after submit (same PID 100, different start time) -> passes ref: null and MUST NOT rebind!
    await rig.session.prompt(textPrompt("sess-reused-pid", "/resume fake-session-2"));
    expect(rig.submissions).toHaveLength(1);
    expect(rig.submissions[0]?.ref).toBeNull();
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "fake-session-1" });
    expect(noticesOf(rig.events, "session-switch-unconfirmed")).toHaveLength(1);

    // Matching start time on a fresh rig -> passes ref: null and rebinds cleanly
    simulatePidReuse = false;
    const rig2 = await setupRig({
      sessionSwitchTimeoutMs: 60,
      transcriptsBySessionId: { "fake-session-2": t2 },
      submitPrompt: async (_target, text) => {
        if (text.trim() === "/resume fake-session-2") {
          rig2.setAgent({
            agent_session: {
              source: `herdr:${FAKE_HARNESS_ID}`,
              agent: FAKE_HARNESS_ID,
              kind: "id",
              value: "fake-session-2",
            },
          });
        }
        return { type: "accepted" };
      },
    });
    await rig2.session.prompt(textPrompt("sess-same-proc", "/resume fake-session-2"));
    expect(rig2.submissions).toHaveLength(1);
    expect(rig2.submissions[0]?.ref).toBeNull();
    expect(rig2.session.state.binding.sessionRef).toEqual({ kind: "id", value: "fake-session-2" });
  });

  it("hook approval Stop takes priority over stale terminalOverlay and sends zero raw Esc keys", async () => {
    const hookInterrupt = vi.fn(async (): Promise<HookInterruptResult> => ({
      type: "interrupted",
      outcomes: [],
    }));
    const rig = await setupRig({
      capabilities: { requireRecognisedInputBox: true },
      interruptPendingHookApprovals: hookInterrupt,
    });

    // Start an active turn, mark stale overlay open while a hook approval is pending
    await rig.session.prompt(textPrompt("hook-turn", "run bash"));
    rig.setStatus("blocked");
    rig.transcript.append({ id: "u1", kind: "user", text: "run bash" });
    await rig.session.live.reconcile();
    rig.session.state.terminalOverlay = "open";
    rig.sentReqs.length = 0;

    await rig.session.interrupt("stop-hook-vs-overlay");
    expect(hookInterrupt).toHaveBeenCalledTimes(1);
    expect(rig.sentReqs.some((r) => r.method === "pane.send_keys")).toBe(false);
    expect(rig.sentReqs.some((r) => r.method === "pane.interrupt")).toBe(false);
    expect(noticesOf(rig.events, "terminal-overlay-close")).toHaveLength(0);
    expect(rig.session.state.tracker.isInterrupted).toBe(true);
  });

  it("LiveSession.resync() clears terminalOverlay when panel closed, preserves unknown on unreadable screen, and reports session_switching during switch", async () => {
    const rig = await setupRig();
    rig.setOverlay("open");
    await rig.session.prompt(textPrompt("open-panel", "/diff"));
    expect(rig.session.state.terminalOverlay).toBe("open");

    // Screen unreadable during resync -> stays "unknown" (never clears to "closed")
    rig.setOverlay("unknown");
    const unkResync = await rig.session.live.resync();
    expect(unkResync.status).toBe("idle");
    expect(rig.session.state.terminalOverlay).toBe("unknown");

    // Panel closed in terminal -> resync() clears terminalOverlay to "closed"
    rig.setOverlay("closed");
    const closedResync = await rig.session.live.resync();
    expect(closedResync.status).toBe("idle");
    expect(rig.session.state.terminalOverlay).toBe("closed");

    // While switchingSession is true, resync() returns unknown/session_switching without freezing
    rig.session.state.switchingSession = true;
    try {
      const switchResync = await rig.session.live.resync();
      expect(switchResync).toMatchObject({ status: "unknown", reason: "session_switching" });
    } finally {
      rig.session.state.switchingSession = false;
    }
  });

  it("rebindSessionRef clears pendingSteers and refreshes occupant.instanceId (companion generation bump)", async () => {
    let companionGen = 1;
    const t2 = new FakeTranscript();
    t2.set([]);
    const rig = await setupRig({
      sessionSwitchTimeoutMs: 60,
      transcriptsBySessionId: { "fake-session-2": t2 },
      inspectInput: async ({ pid }) => ({ pid, instanceId: `${pid}@start-1|gen-${companionGen}` }),
      submitPrompt: async () => {
        companionGen = 2;
        rig.setAgent({
          agent_session: {
            source: `herdr:${FAKE_HARNESS_ID}`,
            agent: FAKE_HARNESS_ID,
            kind: "id",
            value: "fake-session-2",
          },
        });
        return { type: "accepted" };
      },
    });

    expect(rig.session.state.binding.occupant?.instanceId).toBe("100@start-1|gen-1");
    rig.session.state.pendingSteers.push({
      id: "stale-steer",
      clientMessageId: "stale-steer",
      text: "old steer",
      previousUserIds: new Set(),
      queuedAt: new Date().toISOString(),
      idleSince: null,
    });

    await rig.session.prompt(textPrompt("companion-switch", "/resume fake-session-2"));
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "fake-session-2" });
    expect(rig.session.state.binding.occupant?.instanceId).toBe("100@start-1|gen-2");
    expect(rig.session.state.pendingSteers).toEqual([]);

    // Next validateAgent/reconcile sees gen-2 and stays active (no input_identity_changed freeze)
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("active");
  });

  it("settles clientMessageId with delivery_uncertain when session freezes during session-switch polling", async () => {
    let listCalls = 0;
    const rig = await setupRig({
      sessionSwitchTimeoutMs: 100,
      submitPrompt: async () => ({ type: "accepted" }),
    });
    const origList = rig.session.deps.listAgents;
    rig.session.deps.listAgents = async (signal, terminalId) => {
      listCalls++;
      if (listCalls >= 2) {
        rig.session.freeze("Test freeze", "Frozen mid-switch");
      }
      return origList(signal, terminalId);
    };

    await rig.session.prompt(textPrompt("sess-interrupted", "/resume fake-session-2"));
    const settled = promptResultsOf(rig.events, "sess-interrupted");
    expect(settled).toHaveLength(1);
    expect(settled[0]!.result).toMatchObject({
      type: "failed",
      error: { code: "delivery_uncertain" },
    });
  });

  it("rejects local and session slash commands combined with attachments as not_written", async () => {
    const rig = await setupRig();
    await rig.session.prompt({
      clientMessageId: "slash-img-local",
      delivery: "auto",
      input: {
        type: "message",
        content: [
          { type: "text", text: "/diff" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      },
    });
    await rig.session.prompt({
      clientMessageId: "slash-img-session",
      delivery: "auto",
      input: {
        type: "message",
        content: [
          { type: "text", text: "/clear" },
          { type: "uploaded_file", id: "f1", fileName: "file.txt", mimeType: "text/plain", size: 12, path: "/work/file.txt" },
        ],
      },
    });
    expect(rig.submissions).toHaveLength(0);
    expect(promptResultsOf(rig.events, "slash-img-local")[0]!.result).toEqual({
      type: "failed",
      error: { message: "Slash commands cannot be sent with attachments.", code: "not_written" },
    });
    expect(promptResultsOf(rig.events, "slash-img-session")[0]!.result).toEqual({
      type: "failed",
      error: { message: "Slash commands cannot be sent with attachments.", code: "not_written" },
    });
  });

  it("Pi submitPiPrompt routes local (/reload) and session (/clone) via agent.prompt after checking the editor", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const emptyPiScreen = [
      "────────────────────────────────────────────────────────────────",
      "",
      "────────────────────────────────────────────────────────────────",
      "/tmp/pmx-workspace",
    ].join("\n");
    const request = mockBackendRequest(async (method, params) => {
      calls.push({ method, params });
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:pi-1", text: emptyPiScreen } };
      }
      return {
        type: "agent_prompted",
        agent: makeAgent({
          terminal_id: "hc:pi-1",
          pane_id: "hc:pi-1",
          agent: "pi",
          agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/sessions/switched.jsonl" },
        }),
      };
    });
    const target = {
      pid: 4242,
      ref: { kind: "path" as const, value: "/sessions/original.jsonl" },
      instanceId: "4242@start|companion-gen-1",
      paneId: "hc:pi-1",
      terminalId: "hc:pi-1",
      agentKind: "pi",
    };
    const controller = new AbortController();

    // Local command `/reload` checks the editor first, then uses agent.prompt with expected_pid
    const localTarget = { ...target, ref: { kind: "path" as const, value: "/sessions/switched.jsonl" } };
    const reloadRes = await submitPiPrompt(localTarget, "/reload", {
      clientMessageId: "pi-reload",
      delivery: "auto",
      request,
      signal: controller.signal,
    });
    expect(reloadRes).toEqual({ type: "accepted" });

    // Session command `/clone` checks the editor first, uses agent.prompt with expected_pid, and tolerates ref switch
    const cloneRes = await submitPiPrompt(target, "/clone", {
      clientMessageId: "pi-clone",
      delivery: "auto",
      request,
      signal: controller.signal,
    });
    expect(cloneRes).toEqual({ type: "accepted" });

    expect(calls.filter((call) => call.method === "pane.read")).toHaveLength(2);
    expect(calls.filter((call) => call.method === "agent.prompt")).toEqual([
      { method: "agent.prompt", params: { target: "hc:pi-1", text: "/reload", expected_pid: 4242 } },
      { method: "agent.prompt", params: { target: "hc:pi-1", text: "/clone", expected_pid: 4242 } },
    ]);
  });
});
