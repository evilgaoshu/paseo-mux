import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { hasAgyPanelMarker } from "../server/harness/agy/panel-markers.js";
import { hasClaudePanelMarker } from "../server/harness/claude/panel-markers.js";
import { hasCodexPanelMarker } from "../server/harness/codex/panel-markers.js";
import { submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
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
  inspectTerminalOverlay?: (() => Promise<TerminalOverlayState> | TerminalOverlayState) | null;
  detectTerminalPanelMarker?: HarnessAdapter["detectTerminalPanelMarker"] | null;
  inspectInput?: HarnessAdapter["inspectInput"];
  listCommands?: readonly HarnessCommand[];
  checkPromptInput?: HarnessAdapter["checkPromptInput"];
  imagePasteMode?: HarnessAdapter["imagePasteMode"];
  submitPrompt?: HarnessAdapter["submitPrompt"];
  tuiSupport?: Pick<HarnessAdapter, "checkPromptInput" | "submitPrompt" | "inspectTerminalOverlay" | "detectTerminalPanelMarker">;
  onPaneRead?: () => Promise<string> | string;
  inProcessResetCommand?: "/clear" | "/new";
  checkResetInput?: HarnessAdapter["checkResetInput"];
  submitInProcessReset?: HarnessAdapter["submitInProcessReset"];
  interruptPendingHookApprovals?: () => Promise<HookInterruptResult>;
  sessionRefTiming?: "immediate" | "lazy";
  initialSessionRef?: AgentInfo["agent_session"];
  capabilities?: Partial<BackendCapabilities>;
  config?: FakeConfig;
  adapterInterrupt?: HarnessAdapter["interrupt"];
  softSlashSettleMs?: number;
  softSlashWorkingConfirmMs?: number;
  workingPulseSettleMs?: number;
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
  let agent = makeAgent({
    agent_status: "idle",
    ...(opts.initialSessionRef !== undefined ? { agent_session: opts.initialSessionRef } : {}),
  });
  let proc: { pid: number; name: string; argv?: string[] } = { pid: 100, name: "fake" };
  let procStartToken = "start-1";
  let overlayState: TerminalOverlayState = "closed";
  let overlayInspectCalls = 0;
  const submissions: Array<{ text: string; delivery?: string; viaReset?: boolean; ref?: InputTarget["ref"] }> = [];
  const sentReqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const events: ProviderEvent[] = [];
  const subListeners = new Set<(event: SubscriptionEventEnvelope) => void>();
  const pushEvent = (event: SubscriptionEventEnvelope): void => {
    for (const listener of subListeners) listener(event);
  };

  const base = makeFakeAdapter(defaultTranscript, { config: opts.config });
  const adapter: HarnessAdapter = {
    ...base,
    supportsSteer: true,
    ...(opts.imagePasteMode ? { imagePasteMode: opts.imagePasteMode } : {}),
    ...(opts.sessionRefTiming ? { sessionRefTiming: opts.sessionRefTiming } : {}),
    ...(opts.inProcessResetCommand ? { inProcessResetCommand: opts.inProcessResetCommand } : {}),
    ...(opts.checkPromptInput ? { checkPromptInput: opts.checkPromptInput } : {}),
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
    ...(opts.tuiSupport
      ? opts.tuiSupport
      : {
          ...(opts.detectTerminalPanelMarker === null
            ? {}
            : { detectTerminalPanelMarker: opts.detectTerminalPanelMarker ?? (() => false) }),
          ...(opts.inspectTerminalOverlay === null
            ? {}
            : {
                inspectTerminalOverlay: async () => {
                  overlayInspectCalls++;
                  if (opts.inspectTerminalOverlay) return opts.inspectTerminalOverlay();
                  return overlayState;
                },
              }),
          submitPrompt: opts.submitPrompt
            ? async (target, text, ctx) => {
                submissions.push({ text, delivery: ctx.delivery, ref: target.ref });
                return opts.submitPrompt!(target, text, ctx);
              }
            : async (target, text, ctx): Promise<PromptDelivery> => {
                submissions.push({ text, delivery: ctx.delivery, ref: target.ref });
                return { type: "accepted" };
              },
        }),
    openTranscript: (locator) => {
      const store = transcriptsById[locator.nativeSessionKey] ?? defaultTranscript;
      return makeFakeAdapter(store).openTranscript(locator);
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
    ...(opts.softSlashWorkingConfirmMs !== undefined ? { softSlashWorkingConfirmMs: opts.softSlashWorkingConfirmMs } : {}),
    ...(opts.workingPulseSettleMs !== undefined ? { workingPulseSettleMs: opts.workingPulseSettleMs } : {}),
    ...(opts.sessionSwitchTimeoutMs !== undefined ? { sessionSwitchTimeoutMs: opts.sessionSwitchTimeoutMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    readProcessInstanceId: opts.readProcessInstanceId ?? (async (pid) => `${pid}@${procStartToken}`),
    listAgents: async () => [structuredClone(agent)],
    request: mockBackendRequest(async (method, params) => {
      sentReqs.push({ method, params });
      if (method === "pane.read" && opts.onPaneRead) {
        const text = await opts.onPaneRead();
        return { type: "pane_read", read: { pane_id: agent.pane_id, text } };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent: structuredClone(agent) };
      }
      if (method === "agent.prompt") {
        return { type: "agent_prompted", agent: structuredClone(agent) };
      }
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
    subscribe: async (_subs, subOpts) => {
      const queue: SubscriptionEventEnvelope[] = [];
      let wake: (() => void) | null = null;
      let closed = Boolean(subOpts?.signal?.aborted);
      const onEvent = (ev: SubscriptionEventEnvelope) => {
        if (closed) return;
        queue.push(ev);
        wake?.();
        wake = null;
      };
      subListeners.add(onEvent);
      const close = () => {
        if (closed) return;
        closed = true;
        subListeners.delete(onEvent);
        wake?.();
        wake = null;
      };
      subOpts?.signal?.addEventListener("abort", close, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          try {
            while (!closed) {
              while (queue.length > 0) {
                yield queue.shift()!;
              }
              if (closed) break;
              await new Promise<void>((resolve) => { wake = resolve; });
            }
          } finally {
            close();
          }
        },
        close,
      };
    },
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
    pushEvent,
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

  it("shows the work of a local command as running, also right after a turn too fast to be seen working (#693)", async () => {
    const rig = await setupRig();
    // Armed by that turn. tmux and Rex report a status once, so a swallowed `working` would not come again.
    rig.session.state.staleWorking = {
      endId: rig.session.state.snapshot?.lastTurnEndId, echoed: false, armedAtMs: Date.now(), armedStatusMs: null, suppressedCount: 0,
    };
    await rig.session.prompt(textPrompt("local-work", "/diff"));
    expect(turnsOf(rig.events)).toHaveLength(0);
    rig.setStatus("working");
    await rig.session.live.reconcile();
    expect(turnsOf(rig.events)).toMatchObject([{ state: "started" }]);
  });

  it("opens the turn of a local command after its result, not from the command's own text on screen (#693)", async () => {
    const rig = await setupRig({
      submitPrompt: async () => {
        rig.setStatus("working"); // tmux: the half-typed command changed the screen
        await rig.session.live.reconcile();
        return { type: "accepted" };
      },
    });
    await rig.session.prompt(textPrompt("local-typed", "/diff"));
    expect(turnsOf(rig.events)).toHaveLength(0);
    // The status does not change again, so no backend event follows: the session looks by itself.
    await vi.waitFor(() => expect(turnsOf(rig.events)).toMatchObject([{ state: "started" }]), { timeout: 3_000 });
    const order = rig.events.map((e) => e.type).filter((type) => type === "session.prompt_result" || type === "session.turn");
    expect(order).toEqual(["session.prompt_result", "session.turn"]);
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
    // Open overlay while still idle (passive reconcile skips overlay inspection during working)
    rig.setOverlay("open");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("open");
    rig.setStatus("working");
    rig.transcript.append({ id: "u1", kind: "user", text: "long task" });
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

  it("gives a steered command the CLI recorded as a message its Paseo message id, without ever queueing it", async () => {
    const rig = await setupRig();
    await rig.session.prompt(textPrompt("work", "run something"));
    rig.setStatus("working");
    rig.transcript.append({ id: "u-work", kind: "user", text: "run something" });
    await rig.session.live.reconcile();

    // Codex 0.178+ takes `/goal <objective>` as a message where its model catalog offers Persistent mode.
    await rig.session.prompt(textPrompt("goal-steer", "/goal ship it", "steer"));
    expect(rig.session.state.pendingSteers).toEqual([]);
    rig.transcript.append({ id: "u-goal", kind: "user", text: "/goal ship it" });
    await rig.session.live.reconcile();
    const sent = rig.events.flatMap((e) =>
      e.type === "timeline.item" && e.item.type === "user_message" && e.item.text === "/goal ship it" ? [e.item.clientMessageId] : []);
    expect(sent).toEqual(["goal-steer"]);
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

  it("Pi submitPiPrompt routes local (/session) and session (/clone) via agent.prompt after checking the editor", async () => {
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

    // Local command `/session` checks the editor first, then uses agent.prompt with expected_pid
    const localTarget = { ...target, ref: { kind: "path" as const, value: "/sessions/switched.jsonl" } };
    const reloadRes = await submitPiPrompt(localTarget, "/session", {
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
      { method: "agent.prompt", params: { target: "hc:pi-1", text: "/session", expected_pid: 4242 } },
      { method: "agent.prompt", params: { target: "hc:pi-1", text: "/clone", expected_pid: 4242 } },
    ]);
  });

  it("Part 2: markerless adapter enters unknown on unknown slash settle, blocks sends, keeps unknown on passive reconcile and on Stop without a closed re-read, and clears via Sync status", async () => {
    let fakeNow = 20_000;
    const rig = await setupRig({
      now: () => fakeNow,
      softSlashSettleMs: 1_500,
      detectTerminalPanelMarker: null,
      listCommands: [{ name: "custom-skill", description: "Run custom skill", kind: "skill" }],
    });

    // Discovered custom commands remain classified as "turn" and are never blocked by markerless unknown logic.
    await rig.session.prompt(textPrompt("skill-turn", "/custom-skill"));
    expect(rig.session.state.pending?.softSlashCommand).toBeUndefined();
    expect(rig.session.state.tracker.isActive).toBe(true);
    rig.setStatus("working");
    rig.transcript.append({ id: "u-skill", kind: "user", text: "/custom-skill" });
    await rig.session.live.reconcile();
    rig.transcript.append({ id: "a-skill", kind: "assistant", text: "skill done" });
    rig.setStatus("idle");
    await rig.session.live.reconcile();
    expect(rig.session.state.tracker.activeTurn).toBeNull();

    // Unknown slash command on markerless adapter: even when inspectTerminalOverlay returns "closed", enters "unknown".
    rig.setOverlay("closed");
    await rig.session.prompt(textPrompt("unk-markerless-1", "/mystery"));
    fakeNow += 1_600;
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("unknown");

    // Subsequent prompt is refused with the existing unknown-overlay message.
    await rig.session.prompt(textPrompt("blocked-by-unknown", "hello"));
    expect(promptResultsOf(rig.events, "blocked-by-unknown")[0]!.result).toEqual({
      type: "failed",
      error: {
        message: "A panel may still be open in the terminal (the screen could not be read); click Close panel or check the terminal before sending.",
        code: "not_written",
      },
    });

    // Passive reconcile must NOT silently clear "unknown" on a markerless adapter.
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("unknown");

    // Manual resync (Sync status) DOES clear "unknown" -> "closed".
    await rig.session.live.resync();
    expect(rig.session.state.terminalOverlay).toBe("closed");

    // Stop (Esc) clears "unknown" -> "closed" only when the post-Esc re-inspection reads "closed".
    await rig.session.prompt(textPrompt("unk-markerless-2", "/mystery2"));
    fakeNow += 1_600;
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("unknown");
    await rig.session.interrupt("stop-unknown-1");
    expect(rig.session.state.terminalOverlay).toBe("closed");

    // Markerless adapter with NO inspectTerminalOverlay at all: enters "unknown", stays "unknown" passively and
    // after Stop (the screen cannot be re-read, so it is never marked "closed"), and clears only on resync.
    const noInspectRig = await setupRig({
      now: () => fakeNow,
      softSlashSettleMs: 1_500,
      detectTerminalPanelMarker: null,
      inspectTerminalOverlay: null,
    });
    await noInspectRig.session.prompt(textPrompt("unk-no-inspect-1", "/mystery3"));
    fakeNow += 1_600;
    await noInspectRig.session.live.reconcile();
    expect(noInspectRig.session.state.terminalOverlay).toBe("unknown");
    await noInspectRig.session.live.reconcile();
    expect(noInspectRig.session.state.terminalOverlay).toBe("unknown");
    await noInspectRig.session.live.resync();
    expect(noInspectRig.session.state.terminalOverlay).toBe("closed");

    await noInspectRig.session.prompt(textPrompt("unk-no-inspect-2", "/mystery4"));
    fakeNow += 1_600;
    await noInspectRig.session.live.reconcile();
    expect(noInspectRig.session.state.terminalOverlay).toBe("unknown");
    await noInspectRig.session.interrupt("stop-unknown-no-inspect");
    expect(noInspectRig.session.state.terminalOverlay).toBe("unknown");
    await noInspectRig.session.live.resync();
    expect(noInspectRig.session.state.terminalOverlay).toBe("closed");
  });

  it("Part 3: passive reconcileTerminalOverlay skips overlay inspection while working and resumes once idle/done", async () => {
    const rig = await setupRig({ capabilities: { requireRecognisedInputBox: true } });
    expect(rig.getOverlayInspectCalls()).toBe(0);

    // While working, even with requireRecognisedInputBox: true and overlay returning "open", zero inspections occur.
    rig.setStatus("working");
    rig.setOverlay("open");
    await rig.session.live.reconcile();
    expect(rig.getOverlayInspectCalls()).toBe(0);
    expect(rig.session.state.terminalOverlay).toBe("closed");

    // Once idle, passive reconcile resumes checking and detects the open overlay.
    rig.setStatus("idle");
    await rig.session.live.reconcile();
    expect(rig.getOverlayInspectCalls()).toBe(1);
    expect(rig.session.state.terminalOverlay).toBe("open");

    // Returning to done also allows overlay reconciliation to clear it.
    rig.setStatus("done");
    rig.setOverlay("closed");
    await rig.session.live.reconcile();
    expect(rig.getOverlayInspectCalls()).toBe(2);
    expect(rig.session.state.terminalOverlay).toBe("closed");
  });

  it("Part 4a: Claude OSC 7501 ~7ms working->idle pulse opens zero phantom turns, preserves soft-slash settle in transcript and lazy-ref status mode, and still graduates sustained working", async () => {
    // 1. Idle session receiving subscription working + idle pulse at +7ms (observed.json status_ms_changed: true) emits zero turns;
    //    a genuine terminal turn persisting >= workingPulseSettleMs still opens normally.
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const idleRig = await setupRig({ workingPulseSettleMs: 100 });
    idleRig.setAgent({ agent_status: "working", status_changed_ms: 1_700_000_000_000 });
    idleRig.pushEvent({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t1", agent_status: "working" },
    });
    await vi.advanceTimersByTimeAsync(7);
    expect(turnsOf(idleRig.events)).toEqual([]);
    idleRig.setAgent({ agent_status: "idle", status_changed_ms: 1_700_000_000_007 });
    idleRig.pushEvent({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t1", agent_status: "idle" },
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(turnsOf(idleRig.events)).toEqual([]);
    expect(idleRig.session.state.tracker.activeTurn).toBeNull();

    // Sustained terminal working (>= 100ms) opens a real terminal turn after the dwell window.
    await vi.advanceTimersByTimeAsync(300);
    const realStart = Date.now();
    idleRig.setAgent({ agent_status: "working", status_changed_ms: realStart });
    idleRig.pushEvent({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t1", agent_status: "working" },
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(idleRig.session.state.tracker.activeTurn).toBeNull();
    await vi.advanceTimersByTimeAsync(60);
    expect(idleRig.session.state.tracker.activeTurn).not.toBeNull();
    vi.useRealTimers();

    // 2. Transcript mode: soft-slash /diff & /color with reconcile landing inside the +7ms working pulse then idle settles cleanly as local.
    let fakeNow = 50_000;
    const txRig = await setupRig({
      now: () => fakeNow,
      softSlashSettleMs: 1_500,
      softSlashWorkingConfirmMs: 200,
    });
    for (const [id, cmd, overlayAfter] of [
      ["pulse-diff", "/diff-panel", "open"],
      ["pulse-color", "/color", "closed"],
    ] as const) {
      txRig.setOverlay("closed");
      txRig.setAgent({ agent_status: "idle", status_changed_ms: fakeNow });
      await txRig.session.prompt(textPrompt(id, cmd));
      expect(txRig.session.state.pending?.softSlashCommand?.commandLabel).toBe(cmd);

      // Reconcile lands right inside the ~7ms working pulse (status_ms_changed: true, transcript_turn: false).
      fakeNow += 2;
      txRig.setAgent({ agent_status: "working", status_changed_ms: fakeNow });
      await txRig.session.live.reconcile();
      expect(txRig.session.state.pending?.softSlashCommand?.commandLabel).toBe(cmd);
      expect(txRig.session.state.workingSeen).toBe(false);

      // 7ms later Claude returns to idle with new status_ms.
      fakeNow += 7;
      txRig.setAgent({ agent_status: "idle", status_changed_ms: fakeNow });
      txRig.setOverlay(overlayAfter);
      await txRig.session.live.reconcile();
      expect(txRig.session.state.pending?.softSlashCommand?.commandLabel).toBe(cmd);

      // After 1.5s settle window: settles silently as local (canceled, no error), never completed, no restored-prompt notice.
      fakeNow += 1_600;
      await txRig.session.live.reconcile();
      expect(txRig.session.state.tracker.activeTurn).toBeNull();
      expect(txRig.session.state.pending).toBeNull();
      expect(turnsOf(txRig.events).at(-1)).toMatchObject({ state: "canceled" });
      expect(turnsOf(txRig.events).at(-1)?.error).toBeUndefined();
      expect(turnsOf(txRig.events).some((t) => t.state === "completed")).toBe(false);
      expect(noticesOf(txRig.events, "restored-prompt")).toEqual([]);
      expect(notificationRowsOf(txRig.events)).toContain(`Ran ${cmd} in the terminal`);
      expect(txRig.session.state.terminalOverlay).toBe(overlayAfter);

      // Clean up overlay before next iteration
      if (overlayAfter === "open") {
        txRig.setOverlay("closed");
        await txRig.session.live.reconcile();
      }
    }

    // 3. Lazy-ref status mode (Turn 1 before sessionRef resolves): +7ms pulse that even bumps completion_seq still settles as local.
    let statusNow = 80_000;
    const statusRig = await setupRig({
      now: () => statusNow,
      sessionRefTiming: "lazy",
      initialSessionRef: null,
      softSlashSettleMs: 1_500,
      softSlashWorkingConfirmMs: 200,
    });
    expect(statusRig.session.state.tracker.evidenceMode).toBe("status");
    statusRig.setAgent({ agent_status: "idle", state_change_seq: 1, completion_seq: 1, status_changed_ms: statusNow });
    await statusRig.session.prompt(textPrompt("lazy-pulse", "/color"));
    expect(statusRig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/color");

    statusNow += 2;
    statusRig.setAgent({ agent_status: "working", state_change_seq: 2, completion_seq: 1, status_changed_ms: statusNow });
    await statusRig.session.live.reconcile();
    expect(statusRig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/color");

    // Returns to idle at +7ms with bumped completion_seq: must NOT falsely complete as a turn.
    statusNow += 7;
    statusRig.setAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 3, status_changed_ms: statusNow });
    await statusRig.session.live.reconcile();
    expect(statusRig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/color");
    expect(turnsOf(statusRig.events).some((t) => t.state === "completed")).toBe(false);

    statusNow += 1_600;
    await statusRig.session.live.reconcile();
    expect(statusRig.session.state.tracker.activeTurn).toBeNull();
    expect(turnsOf(statusRig.events).at(-1)).toMatchObject({ state: "canceled" });
    expect(turnsOf(statusRig.events).some((t) => t.state === "completed")).toBe(false);
    expect(notificationRowsOf(statusRig.events)).toContain("Ran /color in the terminal");

    // 4. Sustained working >= 200ms (like /doctor) still graduates to a real turn in both transcript and status mode.
    await txRig.session.prompt(textPrompt("real-doctor", "/doctor"));
    expect(txRig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/doctor");
    fakeNow += 10;
    txRig.setAgent({ agent_status: "working", status_changed_ms: fakeNow });
    await txRig.session.live.reconcile();
    expect(txRig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/doctor");
    fakeNow += 210;
    await txRig.session.live.reconcile();
    expect(txRig.session.state.pending?.softSlashCommand).toBeUndefined();
    expect(txRig.session.state.workingSeen).toBe(true);
    expect(txRig.session.state.tracker.isActive).toBe(true);

    statusNow += 100;
    statusRig.setAgent({ agent_status: "idle", state_change_seq: 3, completion_seq: 3, status_changed_ms: statusNow });
    await statusRig.session.prompt(textPrompt("lazy-doctor", "/doctor"));
    statusNow += 10;
    statusRig.setAgent({ agent_status: "working", state_change_seq: 4, completion_seq: 3, status_changed_ms: statusNow });
    await statusRig.session.live.reconcile();
    expect(statusRig.session.state.pending?.softSlashCommand?.commandLabel).toBe("/doctor");
    statusNow += 210;
    await statusRig.session.live.reconcile();
    expect(statusRig.session.state.pending?.softSlashCommand).toBeUndefined();
    expect(statusRig.session.state.workingSeen).toBe(true);
    expect(statusRig.session.state.tracker.isActive).toBe(true);
  });

  it("Bug B: pre-send panel marker refusal sets terminalOverlay='open' and immediate Stop sends Esc to close it across claude/codex/agy and backends", async () => {
    const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
    const cases = [
      {
        harness: "claude" as const,
        label: "Claude Code",
        detectPanelMarker: hasClaudePanelMarker,
        panelFile: "claude/slash-diff-5.0s.screen.txt",
        idleFile: "claude/idle.screen.txt",
        requireRecognisedInputBox: false, // tmux-like: passive reconcile would otherwise skip overlay checks
      },
      {
        harness: "codex" as const,
        label: "Codex",
        detectPanelMarker: hasCodexPanelMarker,
        panelFile: "codex/slash-diff-1.5s.screen.txt",
        idleFile: "codex/idle.screen.txt",
        requireRecognisedInputBox: true, // herdr-core-like
      },
      {
        harness: "agy" as const,
        label: "Antigravity",
        detectPanelMarker: hasAgyPanelMarker,
        panelFile: "agy/slash-effort-1.5s.screen.txt",
        idleFile: "agy/idle-ansi.screen.txt",
        requireRecognisedInputBox: true,
      },
    ];

    for (const c of cases) {
      const panelScreen = await readFile(path.join(fixturesDir, c.panelFile), "utf8");
      const idleScreen = await readFile(path.join(fixturesDir, c.idleFile), "utf8");
      let currentScreen = idleScreen;
      const tuiSupport = createTuiPromptSupport({
        harness: c.harness,
        label: c.label,
        nativeKind: FAKE_HARNESS_ID,
        detectPanelMarker: c.detectPanelMarker,
      });

      const rig = await setupRig({
        tuiSupport,
        onPaneRead: () => currentScreen,
        capabilities: {
          ansiScreenRead: !c.requireRecognisedInputBox,
          requireRecognisedInputBox: c.requireRecognisedInputBox,
          nativeInterrupt: c.requireRecognisedInputBox,
        },
      });
      expect(rig.session.state.terminalOverlay).toBe("closed");

      // Open panel directly in terminal (no backend status event / no 30s fallback reconcile yet).
      currentScreen = panelScreen;
      await rig.session.prompt(textPrompt(`panel-${c.harness}`, "hello"));

      const res = promptResultsOf(rig.events, `panel-${c.harness}`)[0]?.result;
      expect(res, c.harness).toMatchObject({ type: "failed", error: { code: "not_written" } });
      expect(
        rig.sentReqs.some((r) => r.method === "agent.prompt" || r.method === "pane.send_text" || r.method === "pane.send_keys"),
        `${c.harness} must write zero bytes`,
      ).toBe(false);
      expect(rig.session.state.terminalOverlay, c.harness).toBe("open");
      expect(noticesOf(rig.events, "terminal-overlay").at(-1)?.notice.title, c.harness).toBe(
        "A panel is open in the terminal",
      );

      // Immediate Stop closes the panel by sending Esc (never pane.interrupt), and transitions back to "closed".
      rig.sentReqs.length = 0;
      const origRead = currentScreen;
      // Esc closes the panel before closeTerminalOverlayOnStop re-inspects the screen.
      let escSent = false;
      const wrappedSession = rig.session;
      const origRequest = wrappedSession.deps.request;
      wrappedSession.deps.request = mockBackendRequest(async (method, params, reqOpts) => {
        if (method === "pane.send_keys") {
          escSent = true;
          currentScreen = idleScreen;
        }
        return origRequest(method, params, reqOpts);
      });
      expect(origRead).toBe(panelScreen);

      await rig.session.interrupt(`stop-${c.harness}`);
      expect(escSent, `${c.harness} Stop must send Esc`).toBe(true);
      expect(rig.sentReqs.some((r) => r.method === "pane.interrupt"), c.harness).toBe(false);
      const escReq = rig.sentReqs.find((r) => r.method === "pane.send_keys");
      expect(escReq?.params, c.harness).toMatchObject({
        pane_id: "hc:t1",
        keys: ["escape"],
        check_writable: true,
        expected_pid: 100,
      });
      expect(rig.session.state.terminalOverlay, c.harness).toBe("closed");
      expect(noticesOf(rig.events, "terminal-overlay").at(-1)?.notice.dismissed, c.harness).toBe(true);
    }
  });

  it("Bug B: overlay-unrecognised refusal on requireRecognisedInputBox sets terminalOverlay='unknown' and Stop closes it", async () => {
    const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
    const idleScreen = await readFile(path.join(fixturesDir, "claude/idle.screen.txt"), "utf8");
    const unrecognisedScreen = "Custom modal without box chrome\nNo known footer marker";

    for (const mode of ["unrecognised_screen", "read_failed"] as const) {
      let screenMode: "idle" | "unrecognised" | "fail" = "idle";
      const tuiSupport = createTuiPromptSupport({
        harness: "claude",
        label: "Claude Code",
        nativeKind: FAKE_HARNESS_ID,
        detectPanelMarker: hasClaudePanelMarker,
      });
      const rig = await setupRig({
        tuiSupport,
        onPaneRead: () => {
          if (screenMode === "fail") throw new Error("pane.read failed");
          return screenMode === "unrecognised" ? unrecognisedScreen : idleScreen;
        },
        capabilities: {
          ansiScreenRead: false,
          requireRecognisedInputBox: true,
          nativeInterrupt: true,
        },
      });
      expect(rig.session.state.terminalOverlay).toBe("closed");

      screenMode = mode === "read_failed" ? "fail" : "unrecognised";
      await rig.session.prompt(textPrompt(`unk-${mode}`, "hello"));

      const res = promptResultsOf(rig.events, `unk-${mode}`)[0]?.result;
      expect(res, mode).toMatchObject({ type: "failed", error: { code: "not_written" } });
      expect(rig.session.state.terminalOverlay, mode).toBe("unknown");
      const notice = noticesOf(rig.events, "terminal-overlay").at(-1);
      expect(notice?.notice.title, mode).toBe("A panel may be open in the terminal");
      expect(notice?.notice.dismissed, mode).toBeUndefined();

      // Immediate Stop sends Esc via closeTerminalOverlayOnStop and returns to "closed" once idle screen returns.
      rig.sentReqs.length = 0;
      const origRequest = rig.session.deps.request;
      rig.session.deps.request = mockBackendRequest(async (method, params, reqOpts) => {
        if (method === "pane.send_keys") {
          screenMode = "idle";
        }
        return origRequest(method, params, reqOpts);
      });

      await rig.session.interrupt(`stop-unk-${mode}`);
      expect(rig.sentReqs.some((r) => r.method === "pane.interrupt"), mode).toBe(false);
      const escReq = rig.sentReqs.find((r) => r.method === "pane.send_keys");
      expect(escReq?.params, mode).toMatchObject({
        pane_id: "hc:t1",
        keys: ["escape"],
        check_writable: true,
        expected_pid: 100,
      });
      expect(rig.session.state.terminalOverlay, mode).toBe("closed");
      expect(noticesOf(rig.events, "terminal-overlay").at(-1)?.notice.dismissed, mode).toBe(true);
    }
  });

  it("Bug B: updates terminalOverlay strictly from machine-readable reason across checkPromptInput, local/session slash, and steer — never from message text", async () => {
    // 1. Message text mentioning "panel" without machine-readable reason must NOT flip terminalOverlay.
    const noReasonRig = await setupRig({
      submitPrompt: async () => ({
        type: "rejected",
        message: "A panel or dialog is open in the terminal; close it there, then send again.",
      }),
    });
    await noReasonRig.session.prompt(textPrompt("no-reason", "hello"));
    expect(noReasonRig.session.state.terminalOverlay).toBe("closed");

    // 2. Local slash refusal with reason="terminal_panel_open" sets "open".
    const localRig = await setupRig({
      submitPrompt: async () => ({
        type: "rejected",
        message: "refused",
        reason: "terminal_panel_open",
      }),
    });
    await localRig.session.prompt(textPrompt("local-panel", "/cost"));
    expect(localRig.session.state.terminalOverlay).toBe("open");

    // 3. Session slash checkResetInput refusal with reason="terminal_screen_unrecognised" sets "unknown".
    const resetRig = await setupRig({
      inProcessResetCommand: "/clear",
      checkResetInput: async () => ({
        type: "rejected",
        message: "unrecognised",
        reason: "terminal_screen_unrecognised",
      }),
    });
    await resetRig.session.prompt(textPrompt("reset-unk", "/clear"));
    expect(resetRig.session.state.terminalOverlay).toBe("unknown");

    // 4. Image-paste checkPromptInput refusal with reason="terminal_panel_open" sets "open".
    const imageRig = await setupRig({
      imagePasteMode: "bracketed-each",
      checkPromptInput: async () => ({
        type: "rejected",
        message: "panel open",
        reason: "terminal_panel_open",
      }),
    });
    await imageRig.session.prompt({
      clientMessageId: "img-panel",
      delivery: "auto",
      input: {
        type: "message",
        content: [
          { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", mimeType: "image/png" },
          { type: "text", text: "describe" },
        ],
      },
    });
    expect(imageRig.session.state.terminalOverlay).toBe("open");

    // 5. Mid-turn steer refusal with reason="terminal_panel_open" sets "open".
    let allowFirst = true;
    const steerRig = await setupRig({
      submitPrompt: async () => {
        if (allowFirst) {
          allowFirst = false;
          return { type: "accepted" };
        }
        return {
          type: "rejected",
          message: "panel open during steer",
          reason: "terminal_panel_open",
        };
      },
    });
    await steerRig.session.prompt(textPrompt("turn-1", "start work"));
    steerRig.setStatus("working");
    await steerRig.session.live.reconcile();
    await steerRig.session.prompt(textPrompt("steer-panel", "adjust", "steer"));
    expect(steerRig.session.state.terminalOverlay).toBe("open");
  });
});
