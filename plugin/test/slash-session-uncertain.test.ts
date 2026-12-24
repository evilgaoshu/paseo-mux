import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { classifyAgySlashInput } from "../server/harness/agy/commands.js";
import { classifyClaudeSlashInput } from "../server/harness/claude/commands.js";
import { classifyCodexSlashInput } from "../server/harness/codex/commands.js";
import { classifyPiSlashInput } from "../server/harness/pi/commands.js";
import type { HarnessAdapter, PromptDelivery, SlashCommandEffect } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-slash-uncertain" },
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
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "session-1" },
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

function textPrompt(clientMessageId: string, text: string): ProviderPrompt {
  return {
    clientMessageId,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

type PromptResultEvent = Extract<ProviderEvent, { type: "session.prompt_result" }>;
type NoticeEvent = Extract<ProviderEvent, { type: "session.notice" }>;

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

const notificationRowsOf = (events: ProviderEvent[]): string[] =>
  events.flatMap((e) =>
    e.type === "timeline.item" && e.item.type === "notification" ? [e.item.message] : [],
  );

function defaultClassifier(text: string): SlashCommandEffect | null {
  const cmd = text.trim().split(/\s+/, 1)[0]?.toLowerCase();
  if (cmd === "/clear" || cmd === "/new" || cmd === "/resume") return "session";
  return null;
}

const sessions: MuxHarnessSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

interface RigOptions {
  classifySlashInput?: HarnessAdapter["classifySlashInput"];
  inProcessResetCommand?: "/clear" | "/new";
  sessionRefTiming?: "immediate" | "lazy";
  submitInProcessReset?: () => Promise<PromptDelivery>;
  submitPrompt?: (text: string) => Promise<PromptDelivery>;
  inspectInput?: HarnessAdapter["inspectInput"];
  sessionSwitchTimeoutMs?: number;
  onListAgents?: (callIndex: number) => void;
  capabilities?: Partial<BackendCapabilities>;
  transcriptsBySessionId?: Record<string, FakeTranscript>;
}

async function setupRig(opts: RigOptions = {}) {
  const defaultTranscript = new FakeTranscript();
  defaultTranscript.set([
    { id: "u0", kind: "user", text: "init" },
    { id: "a0", kind: "assistant", text: "ready" },
  ]);
  const transcriptsById: Record<string, FakeTranscript> = {
    "session-1": defaultTranscript,
    ...opts.transcriptsBySessionId,
  };
  let agent = makeAgent();
  let proc = { pid: 100, name: "fake" };
  let procStartToken = "start-1";
  let listCalls = 0;
  let initialized = false;
  const submissions: Array<{ text: string; viaReset: boolean }> = [];
  const events: ProviderEvent[] = [];

  const base = makeFakeAdapter(defaultTranscript);
  const adapter: HarnessAdapter = {
    ...base,
    supportsSteer: true,
    sessionRefTiming: opts.sessionRefTiming ?? "lazy",
    ...(opts.inProcessResetCommand ? { inProcessResetCommand: opts.inProcessResetCommand } : {}),
    classifySlashInput: opts.classifySlashInput ?? defaultClassifier,
    inspectInput: opts.inspectInput ?? (async ({ pid }) => ({ pid, instanceId: `${pid}@${procStartToken}` })),
    ...(opts.submitInProcessReset
      ? {
          submitInProcessReset: async () => {
            submissions.push({ text: opts.inProcessResetCommand ?? "/clear", viaReset: true });
            return opts.submitInProcessReset!();
          },
        }
      : {}),
    submitPrompt: async (_target, text) => {
      submissions.push({ text, viaReset: false });
      return opts.submitPrompt ? opts.submitPrompt(text) : { type: "accepted" };
    },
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

  const session = new MuxHarnessSession("s-uncertain", bindingOf(agent, adapter), {
    adapter,
    capabilities: () => caps,
    sessionSwitchTimeoutMs: opts.sessionSwitchTimeoutMs ?? 60,
    readProcessInstanceId: async (pid) => `${pid}@${procStartToken}`,
    listAgents: async () => {
      if (initialized) {
        listCalls++;
        opts.onListAgents?.(listCalls);
      }
      return [structuredClone(agent)];
    },
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: proc.pid,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: proc.pid, name: proc.name }],
          },
        };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent: structuredClone(agent) };
      }
      return { type: "ok" };
    }),
    subscribe: async (_subs, subOpts) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise<void>((resolve) => {
          if (subOpts?.signal?.aborted) resolve();
          else subOpts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      close: () => {},
    }),
    emit: (e) => events.push(e),
  });
  sessions.push(session);
  await session.open(baseConfig, "skip");
  await session.live.reconcile();
  events.length = 0;
  listCalls = 0;
  initialized = true;

  return {
    session,
    events,
    submissions,
    getListCalls: () => listCalls,
    setAgent: (patch: Partial<AgentInfo>) => {
      agent = { ...agent, ...patch };
    },
    setSessionRef: (value: string | null, optsRef?: { unreadable?: boolean }) => {
      agent = {
        ...agent,
        agent_session: value === null
          ? null
          : { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value },
        agent_session_unreadable: optsRef?.unreadable,
      };
    },
    setProc: (next: { pid: number; name: string }) => {
      proc = next;
    },
    setProcStartToken: (token: string) => {
      procStartToken = token;
    },
  };
}

describe("session-switching slash commands with uncertain delivery (#565)", () => {
  it("rebinds and stays active on reconcile when uncertain /clear or /resume actually switches session ref, never resending", async () => {
    const t2 = new FakeTranscript();
    t2.set([]);
    const t3 = new FakeTranscript();
    t3.set([
      { id: "u-res", kind: "user", text: "prior" },
      { id: "a-res", kind: "assistant", text: "reply" },
    ]);

    const rig = await setupRig({
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 120,
      transcriptsBySessionId: { "session-2": t2, "session-3": t3 },
      onListAgents: (callIndex) => {
        // Call 1 is validateAgent() preflight; call 2 is first switch poll; call 3 switches the ref.
        if (callIndex === 3) {
          rig.setSessionRef("session-2");
        }
      },
      submitInProcessReset: async () => ({
        type: "uncertain",
        message: "The command still appeared in the input box after Enter",
      }),
      submitPrompt: async () => {
        rig.setSessionRef("session-3");
        return {
          type: "uncertain",
          message: "Backend timed out after sending Enter",
        };
      },
    });

    await rig.session.prompt(textPrompt("unc-clear", "/clear"));
    // If the session switched anyway (e.g. without the fix polling on uncertain), simulate the
    // agent completing the switch before the next reconcile so this test proves reconcile does not freeze.
    rig.setSessionRef("session-2");
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("active");
    expect(noticesOf(rig.events, "history-or-agent-unavailable")).toEqual([]);
    expect(rig.submissions).toEqual([{ text: "/clear", viaReset: true }]);
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-2" });
    expect(promptResultsOf(rig.events, "unc-clear")[0]!.result).toEqual({ type: "completed" });
    expect(notificationRowsOf(rig.events)).toContain("Ran /clear in the terminal");
    expect(noticesOf(rig.events, "session-switch-unconfirmed")).toEqual([]);

    // Duplicate clientMessageId replays completed and never resends.
    await rig.session.prompt(textPrompt("unc-clear", "/clear"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "unc-clear")).toHaveLength(2);
    expect(promptResultsOf(rig.events, "unc-clear")[1]!.result).toEqual({ type: "completed" });

    // Non-reset session command (`/resume <id>`) via submitPrompt also rebinds on uncertain.
    await rig.session.prompt(textPrompt("unc-resume", "/resume session-3"));
    expect(rig.submissions).toHaveLength(2);
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-3" });
    expect(promptResultsOf(rig.events, "unc-resume")[0]!.result).toEqual({ type: "completed" });
    await rig.session.live.reconcile();
    expect(rig.session.state.outcome).toBe("active");
  });

  it("reports delivery_uncertain with the original message when uncertain /clear does not switch sessions, and never resends", async () => {
    const originalMessage = "Text still appeared in the terminal input box after pressing Enter; check the terminal.";
    const rig = await setupRig({
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 40,
      submitInProcessReset: async () => ({ type: "uncertain", message: originalMessage }),
    });

    await rig.session.prompt(textPrompt("unc-no-switch", "/clear"));
    expect(rig.submissions).toHaveLength(1);
    expect(rig.getListCalls()).toBeGreaterThanOrEqual(2); // actually polled
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(promptResultsOf(rig.events, "unc-no-switch")[0]!.result).toEqual({
      type: "failed",
      error: { message: originalMessage, code: "delivery_uncertain" },
    });
    expect(notificationRowsOf(rig.events)).toEqual([]);
    expect(noticesOf(rig.events, "session-switch-unconfirmed")).toEqual([]);

    // Duplicate clientMessageId replays delivery_uncertain and never resends.
    await rig.session.prompt(textPrompt("unc-no-switch", "/clear"));
    expect(rig.submissions).toHaveLength(1);
    expect(promptResultsOf(rig.events, "unc-no-switch")[1]!.result).toEqual({
      type: "failed",
      error: { message: originalMessage, code: "delivery_uncertain" },
    });
  });

  it("treats lazySessionRef newRef === null after uncertain as unknown (does not wipe binding), unless a distinct readable ref later arrives", async () => {
    const originalMessage = "Submit verification could not confirm Enter";
    const rig = await setupRig({
      sessionRefTiming: "lazy",
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 50,
      submitInProcessReset: async () => {
        rig.setSessionRef(null);
        return { type: "uncertain", message: originalMessage };
      },
    });
    const readerBefore = rig.session.state.reader;
    expect(readerBefore).not.toBeNull();

    await rig.session.prompt(textPrompt("unc-lazy-null", "/clear"));
    expect(rig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(rig.session.state.reader).toBe(readerBefore);
    expect(promptResultsOf(rig.events, "unc-lazy-null")[0]!.result).toEqual({
      type: "failed",
      error: { message: originalMessage, code: "delivery_uncertain" },
    });
    expect(notificationRowsOf(rig.events)).toEqual([]);
    expect(noticesOf(rig.events, "session-switch-unconfirmed")).toEqual([]);

    // Transient null followed by a concrete distinct readable ref before timeout DOES confirm and rebind.
    const t2 = new FakeTranscript();
    t2.set([]);
    const rig2 = await setupRig({
      sessionRefTiming: "lazy",
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 120,
      transcriptsBySessionId: { "session-2": t2 },
      onListAgents: (callIndex) => {
        if (callIndex === 3) rig2.setSessionRef("session-2");
      },
      submitInProcessReset: async () => {
        rig2.setSessionRef(null);
        return { type: "uncertain", message: originalMessage };
      },
    });

    await rig2.session.prompt(textPrompt("unc-lazy-then-ref", "/clear"));
    expect(rig2.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-2" });
    expect(promptResultsOf(rig2.events, "unc-lazy-then-ref")[0]!.result).toEqual({ type: "completed" });
    await rig2.session.live.reconcile();
    expect(rig2.session.state.outcome).toBe("active");
  });

  it("treats agent_session_unreadable as unknown on both uncertain and accepted deliveries (never rebinds to fallback or null)", async () => {
    const originalMessage = "Post-Enter screen verification was inconclusive";
    // Case 1: uncertain + unreadable fallback ref -> stays on oldRef, reports delivery_uncertain.
    const rig1 = await setupRig({
      sessionRefTiming: "lazy",
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 40,
      submitInProcessReset: async () => {
        rig1.setSessionRef("stale-argv-fallback", { unreadable: true });
        return { type: "uncertain", message: originalMessage };
      },
    });
    await rig1.session.prompt(textPrompt("unc-unreadable", "/clear"));
    expect(rig1.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(promptResultsOf(rig1.events, "unc-unreadable")[0]!.result).toEqual({
      type: "failed",
      error: { message: originalMessage, code: "delivery_uncertain" },
    });

    // Case 2: accepted + unreadable null ref on lazySessionRef -> must NOT wipe binding to null.
    const rig2 = await setupRig({
      sessionRefTiming: "lazy",
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 40,
      submitInProcessReset: async () => {
        rig2.setSessionRef(null, { unreadable: true });
        return { type: "accepted" };
      },
    });
    await rig2.session.prompt(textPrompt("acc-unreadable-null", "/clear"));
    expect(rig2.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(noticesOf(rig2.events, "session-switch-unconfirmed")).toHaveLength(1);

    // Case 3: transient unreadable followed by readable new ref recovers before timeout.
    const t2 = new FakeTranscript();
    t2.set([]);
    const rig3 = await setupRig({
      sessionRefTiming: "lazy",
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 120,
      transcriptsBySessionId: { "session-2": t2 },
      onListAgents: (callIndex) => {
        if (callIndex === 3) rig3.setSessionRef("session-2", { unreadable: false });
      },
      submitInProcessReset: async () => {
        rig3.setSessionRef("stale-argv-fallback", { unreadable: true });
        return { type: "uncertain", message: originalMessage };
      },
    });
    await rig3.session.prompt(textPrompt("unc-unreadable-recovers", "/clear"));
    expect(rig3.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-2" });
    expect(promptResultsOf(rig3.events, "unc-unreadable-recovers")[0]!.result).toEqual({ type: "completed" });
  });

  it("preserves rejected and written_not_submitted behavior with zero switch polling and overlay propagation", async () => {
    const rejRig = await setupRig({
      inProcessResetCommand: "/clear",
      submitInProcessReset: async () => {
        rejRig.setSessionRef("session-2");
        return { type: "rejected", message: "Panel is open", reason: "terminal_panel_open" };
      },
    });
    await rejRig.session.prompt(textPrompt("rej-clear", "/clear"));
    expect(rejRig.getListCalls()).toBe(1); // validateAgent preflight only; zero switch poll calls
    expect(rejRig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(rejRig.session.state.terminalOverlay).toBe("open");
    expect(promptResultsOf(rejRig.events, "rej-clear")[0]!.result).toEqual({
      type: "failed",
      error: { message: "Panel is open", code: "not_written" },
    });

    const wnsRig = await setupRig({
      inProcessResetCommand: "/clear",
      submitInProcessReset: async () => {
        wnsRig.setSessionRef("session-2");
        return {
          type: "written_not_submitted",
          message: "Typed /clear but screen became unrecognised before Enter",
          reason: "terminal_screen_unrecognised",
        };
      },
    });
    await wnsRig.session.prompt(textPrompt("wns-clear", "/clear"));
    expect(wnsRig.getListCalls()).toBe(1); // validateAgent preflight only; zero switch poll calls
    expect(wnsRig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(wnsRig.session.state.terminalOverlay).toBe("unknown");
    expect(promptResultsOf(wnsRig.events, "wns-clear")[0]!.result).toEqual({
      type: "failed",
      error: {
        message: "Typed /clear but screen became unrecognised before Enter",
        code: "written_not_submitted",
      },
    });
  });

  it("enforces occupant PID/processInstanceId, generation/freeze, and abort guards on the uncertain poll path", async () => {
    const msg = "Delivery could not be confirmed";

    // 1. PID reuse (same PID, changed start time) refuses rebind and returns original delivery_uncertain.
    const pidReuseRig = await setupRig({
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 60,
      submitInProcessReset: async () => {
        pidReuseRig.setProcStartToken("reused-start-2");
        pidReuseRig.setSessionRef("session-2");
        return { type: "uncertain", message: msg };
      },
    });
    await pidReuseRig.session.prompt(textPrompt("unc-pid-reuse", "/clear"));
    expect(pidReuseRig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(promptResultsOf(pidReuseRig.events, "unc-pid-reuse")[0]!.result).toEqual({
      type: "failed",
      error: { message: msg, code: "delivery_uncertain" },
    });

    // 2. Foreground PID change refuses rebind and returns original delivery_uncertain.
    const pidChangeRig = await setupRig({
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 60,
      submitInProcessReset: async () => {
        pidChangeRig.setProc({ pid: 202, name: "fake" });
        pidChangeRig.setSessionRef("session-2");
        return { type: "uncertain", message: msg };
      },
    });
    await pidChangeRig.session.prompt(textPrompt("unc-pid-change", "/clear"));
    expect(pidChangeRig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(promptResultsOf(pidChangeRig.events, "unc-pid-change")[0]!.result).toEqual({
      type: "failed",
      error: { message: msg, code: "delivery_uncertain" },
    });

    // 3. Mid-poll freeze / generation bump stops polling and settles delivery_uncertain without rebinding.
    const freezeRig = await setupRig({
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 120,
      onListAgents: (callIndex) => {
        if (callIndex === 3) {
          freezeRig.session.freeze("Frozen mid-poll", "Session frozen during switch");
          freezeRig.setSessionRef("session-2");
        }
      },
      submitInProcessReset: async () => ({ type: "uncertain", message: msg }),
    });
    await freezeRig.session.prompt(textPrompt("unc-freeze", "/clear"));
    expect(freezeRig.session.state.outcome).toBe("readonly");
    expect(freezeRig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(promptResultsOf(freezeRig.events, "unc-freeze")[0]!.result).toMatchObject({
      type: "failed",
      error: { code: "delivery_uncertain" },
    });

    // 4. Mid-poll close() (abort) exits cleanly without rebinding or emitting post-abort events.
    const abortRig = await setupRig({
      inProcessResetCommand: "/clear",
      sessionSwitchTimeoutMs: 5_000,
      onListAgents: (callIndex) => {
        if (callIndex === 3) {
          abortRig.setSessionRef("session-2");
          abortRig.session.close();
        }
      },
      submitInProcessReset: async () => ({ type: "uncertain", message: msg }),
    });
    await abortRig.session.prompt(textPrompt("unc-abort", "/clear"));
    expect(abortRig.session.isAborted).toBe(true);
    expect(abortRig.session.state.binding.sessionRef).toEqual({ kind: "id", value: "session-1" });
    expect(promptResultsOf(abortRig.events, "unc-abort")).toEqual([]);
  });

  it("rebinds cleanly across claude, codex, agy, and pi session-switching slash commands (including Pi companion instanceId refresh)", async () => {
    const cases = [
      {
        name: "claude /clear",
        classify: classifyClaudeSlashInput,
        cmd: "/clear",
        inProcessResetCommand: "/clear" as const,
        companion: false,
      },
      {
        name: "codex /clear",
        classify: classifyCodexSlashInput,
        cmd: "/clear",
        inProcessResetCommand: "/new" as const,
        companion: false,
      },
      {
        name: "agy /clear",
        classify: classifyAgySlashInput,
        cmd: "/clear",
        inProcessResetCommand: undefined,
        companion: false,
      },
      {
        name: "agy /new",
        classify: classifyAgySlashInput,
        cmd: "/new",
        inProcessResetCommand: undefined,
        companion: false,
      },
      {
        name: "pi /new",
        classify: classifyPiSlashInput,
        cmd: "/new",
        inProcessResetCommand: "/new" as const,
        companion: true,
      },
    ];

    for (const c of cases) {
      const t2 = new FakeTranscript();
      t2.set([]);
      let companionGen = 1;
      const rig = await setupRig({
        classifySlashInput: c.classify,
        inProcessResetCommand: c.inProcessResetCommand,
        sessionSwitchTimeoutMs: 80,
        transcriptsBySessionId: { "session-2": t2 },
        ...(c.companion
          ? { inspectInput: async ({ pid }) => ({ pid, instanceId: `${pid}@start-1|gen-${companionGen}` }) }
          : {}),
        submitInProcessReset: async () => {
          companionGen = 2;
          rig.setSessionRef("session-2");
          return { type: "uncertain", message: `uncertain for ${c.name}` };
        },
        submitPrompt: async () => {
          companionGen = 2;
          rig.setSessionRef("session-2");
          return { type: "uncertain", message: `uncertain for ${c.name}` };
        },
      });

      await rig.session.prompt(textPrompt(`cmd-${c.name}`, c.cmd));
      expect(rig.session.state.outcome, c.name).toBe("active");
      expect(rig.session.state.binding.sessionRef, c.name).toEqual({ kind: "id", value: "session-2" });
      if (c.companion) {
        expect(rig.session.state.binding.occupant?.instanceId, c.name).toBe("100@start-1|gen-2");
      }
      expect(promptResultsOf(rig.events, `cmd-${c.name}`)[0]!.result, c.name).toEqual({ type: "completed" });
      await rig.session.live.reconcile();
      expect(rig.session.state.outcome, `${c.name} after reconcile`).toBe("active");
    }
  });
});
