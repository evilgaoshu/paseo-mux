import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessIdentityReadOptions } from "../server/backend/process-instance.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, AgentStatus, PaneProcessInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import type { OpenSessions } from "../server/bound-sessions.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter, TerminalOverlayState } from "../server/harness/types.js";
import type { AgentMetadataPatch, PaseoSessionApi } from "../server/host.js";
import { registerManagementRpcs } from "../server/rpc.js";
import type { ManagementContext } from "../server/rpc-context.js";
import { createReconnector, registerChatClosePanelRpc } from "../server/rpc-reconnect.js";
import { MuxHarnessSession } from "../server/session.js";
import { applyTerminalOverlayState } from "../server/slash-commands.js";
import { MUX_METADATA_KEY, type MuxAgentMetadata } from "../shared/contracts.js";
import { muxChatClosePanelRpc, muxOverviewRpc } from "../shared/rpc.js";
import { CHAT_ACCESS_REFUSAL } from "../server/rpc-support.js";
import { callerPaseo, outsideScope } from "./fake-chat-access.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/tui", import.meta.url));
const readFixture = (rel: string): string => readFileSync(join(FIXTURES_ROOT, rel), "utf8");

const BASE_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: false,
  nativeInterrupt: true,
  liveSessionRef: true,
  requireRecognisedInputBox: false,
};

const openSessionsToClose: MuxHarnessSession[] = [];

afterEach(() => {
  for (const s of openSessionsToClose.splice(0)) s.close();
});

type RpcHandler = (input: { agentId: string }, context: { paseo: unknown }) => Promise<unknown>;

function createClosePanelRpcInvoker(
  sessionsByAgent: Record<string, MuxHarnessSession[]>,
  options: { stopped?: () => boolean } = {},
) {
  const handlers = new Map<string, RpcHandler>();
  const server = {
    handle: (contract: { name: string }, handler: unknown) => {
      handlers.set(contract.name, handler as RpcHandler);
    },
  };
  const notifyOverviewDirty = vi.fn();
  const isStopped = options.stopped ?? (() => false);
  const openSessions = {
    byAgentId: vi.fn((agentId: string) => sessionsByAgent[agentId] ?? []),
  } as unknown as OpenSessions;
  const deps = { openSessions } as ManagementContext["deps"];
  const ctx = {
    deps,
    reconnects: createReconnector({ deps, now: () => 0, isStopped }),
    notifyOverviewDirty,
  } as unknown as ManagementContext;

  registerChatClosePanelRpc(server as never, ctx, { isStopped });

  const invoke = async (agentId: string, caller = callerPaseo()) => {
    const handler = handlers.get(muxChatClosePanelRpc.name);
    expect(handler).toBeTypeOf("function");
    const raw = await handler!({ agentId }, caller);
    return muxChatClosePanelRpc.output.parse(raw);
  };

  return { invoke, notifyOverviewDirty };
}

interface FixtureRigOptions {
  adapter?: HarnessAdapter;
  agentKind?: string;
  terminalId?: string;
  paneId?: string;
  processName?: string;
  initialScreen: string;
  capabilities?: Partial<BackendCapabilities>;
  onSendKeys?: () => void | Promise<void>;
  onPaneRead?: () => string | Promise<string>;
  onProcessInfo?: (callIndex: number) => PaneProcessInfo | Promise<PaneProcessInfo>;
  onProcessIdentity?: () => unknown | Promise<unknown>;
  inspectInput?: HarnessAdapter["inspectInput"];
  readProcessInstanceId?: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  closePanelSettleMs?: number;
  onSetMetadata?: (mux: MuxAgentMetadata) => void | Promise<void>;
}

async function setupFixtureRig(opts: FixtureRigOptions) {
  const transcript = new FakeTranscript();
  transcript.set([
    { id: "u0", kind: "user", text: "init" },
    { id: "a0", kind: "assistant", text: "ready" },
  ]);
  const agentKind = opts.agentKind ?? FAKE_HARNESS_ID;
  const terminalId = opts.terminalId ?? "hc:t1";
  const paneId = opts.paneId ?? terminalId;
  const procName = opts.processName ?? "fake";
  let status: AgentStatus = "idle";
  let screen = opts.initialScreen;
  let seq = 1;
  let procStartToken = "start-1";
  let processInfoCalls = 0;

  const fakeBase = makeFakeAdapter(transcript);
  const baseAdapter = opts.adapter ?? fakeBase;
  const adapter: HarnessAdapter = {
    ...baseAdapter,
    resolveTranscript: async () => ({
      path: "/tmp/close-panel-transcript.jsonl",
      nativeSessionKey: transcript.nativeSessionKey,
    }),
    openTranscript: fakeBase.openTranscript,
    inspectInput:
      opts.inspectInput ??
      (async ({ pid }) => ({ pid, instanceId: `${pid}@${procStartToken}` })),
    isOccupant: (proc) =>
      proc.foreground_processes.some((p) => p.name === procName),
  };

  const makeAgent = (): AgentInfo => ({
    terminal_id: terminalId,
    pane_id: paneId,
    agent: agentKind,
    name: `${agentKind}-1`,
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: agentKind,
    agent_status: status,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: {
      source: `herdr:${agentKind}`,
      agent: agentKind,
      kind: "id",
      value: "sess-close-panel-1",
    },
    workspace_id: "hc:ws:1",
    tab_id: "hc:tab:1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: seq,
    completion_seq: 0,
    revision: seq,
  });

  const sentReqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const metadataWrites: MuxAgentMetadata[] = [];
  const onOverlayChange = vi.fn();
  const paseo: PaseoSessionApi = {
    agents: {
      ref: () => ({
        respondToPermission: async () => {},
        setMetadata: async (patch: AgentMetadataPatch) => {
          const mux = patch[MUX_METADATA_KEY] as MuxAgentMetadata | undefined;
          if (mux) {
            await opts.onSetMetadata?.(mux);
            metadataWrites.push(mux);
          }
        },
      }),
    },
  };

  const caps: BackendCapabilities = { ...BASE_CAPS, ...(opts.capabilities ?? {}) };
  const request = mockBackendRequest(async (method, params) => {
    sentReqs.push({ method, params });
    if (method === "pane.process_info") {
      const idx = ++processInfoCalls;
      const info: PaneProcessInfo = opts.onProcessInfo
        ? await opts.onProcessInfo(idx)
        : {
            pane_id: paneId,
            foreground_process_group_id: 4242,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 4242, name: procName, argv: [procName] }],
          };
      return { type: "pane_process_info", process_info: info };
    }
    if (method === "pane.process_identity") {
      if (opts.onProcessIdentity) return opts.onProcessIdentity();
      return {
        type: "pane_process_identity",
        supported: true,
        remote: false,
        host: null,
        pid: 4242,
        instanceId: `4242@${procStartToken}`,
        tty: "/dev/pts/1",
      };
    }
    if (method === "pane.read") {
      const text = opts.onPaneRead ? await opts.onPaneRead() : screen;
      return { type: "pane_read", read: { pane_id: paneId, text } };
    }
    if (method === "pane.send_keys") {
      await opts.onSendKeys?.();
      return { type: "pane_keys_sent", pane_id: paneId };
    }
    if (method === "agent.prompt") {
      return { type: "agent_prompted", agent: makeAgent() };
    }
    if (method === "agent.get") {
      return { type: "agent_info", agent: makeAgent() };
    }
    throw new Error(`unexpected backend method: ${method}`);
  });

  const events: ProviderEvent[] = [];
  const readProcessInstanceId = vi.fn(async (pid: number, readOpts?: ProcessIdentityReadOptions) =>
    opts.readProcessInstanceId ? opts.readProcessInstanceId(pid, readOpts) : `${pid}@${procStartToken}`,
  );
  const session = new MuxHarnessSession("s-close-panel", bindingOf(makeAgent(), adapter), {
    adapter,
    capabilities: () => caps,
    listAgents: async () => [makeAgent()],
    request,
    subscribe: async (_subs, subOpts) => {
      let closed = Boolean(subOpts?.signal?.aborted);
      let wake: (() => void) | null = null;
      const close = () => {
        closed = true;
        wake?.();
        wake = null;
      };
      subOpts?.signal?.addEventListener("abort", close, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          while (!closed) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        },
        close,
      };
    },
    emit: (event) => events.push(event),
    getPaseo: () => paseo,
    onOverlayChange,
    readProcessInstanceId,
    closePanelSettleMs: opts.closePanelSettleMs ?? 0,
  });
  openSessionsToClose.push(session);

  const config: ProviderSessionConfig = {
    cwd: "/work",
    env: { PASEO_AGENT_ID: "agent-close-1" },
    mcpServers: {},
    settings: {},
    persist: true,
  };
  await session.open(config, "skip");
  await session.live.reconcile();
  await vi.waitFor(() => expect(metadataWrites.length).toBeGreaterThanOrEqual(1));

  const rpc = createClosePanelRpcInvoker({ "agent-close-1": [session] });

  return {
    session,
    events,
    sentReqs,
    metadataWrites,
    onOverlayChange,
    readProcessInstanceId,
    invokeClosePanel: (caller?: ReturnType<typeof callerPaseo>) => rpc.invoke("agent-close-1", caller),
    notifyOverviewDirty: rpc.notifyOverviewDirty,
    setScreen: (next: string) => {
      screen = next;
    },
    setStatus: (next: AgentStatus) => {
      status = next;
      seq++;
    },
    setProcStartToken: (next: string) => {
      procStartToken = next;
    },
    resetProcessInfoCalls: () => {
      processInfoCalls = 0;
    },
    clearLogs: () => {
      sentReqs.length = 0;
      events.length = 0;
    },
  };
}

const noticesOf = (events: readonly ProviderEvent[], id: string) =>
  events.flatMap((e) => (e.type === "session.notice" && e.notice.id === id ? [e] : []));

describe("mux.chat.close-panel RPC and overlay close safety", () => {
  it("closes an open panel with one guarded Esc (expected_pid) across all 4 real CLI adapters and updates notices + metadata", async () => {
    const cases: Array<{
      name: string;
      adapter: HarnessAdapter;
      agentKind: string;
      processName: string;
      panelFixture: string;
      idleFixture: string;
    }> = [
      {
        name: "claude",
        adapter: claudeAdapter,
        agentKind: "claude",
        processName: "claude",
        panelFixture: "claude/slash-diff-5.0s.screen.txt",
        idleFixture: "claude/idle.screen.txt",
      },
      {
        name: "codex",
        adapter: codexAdapter,
        agentKind: "codex",
        processName: "codex",
        panelFixture: "codex/slash-btw-1.5s.screen.txt",
        idleFixture: "codex/idle.screen.txt",
      },
      {
        name: "agy",
        adapter: agyAdapter,
        agentKind: "agy",
        processName: "agy",
        panelFixture: "agy/slash-effort-1.5s.screen.txt",
        idleFixture: "agy/idle-empty-ansi.screen.txt",
      },
      {
        name: "pi",
        adapter: piAdapter,
        agentKind: "pi",
        processName: "pi",
        panelFixture: "pi/slash-model-1.5s.screen.txt",
        idleFixture: "pi/idle.screen.txt",
      },
    ];

    for (const c of cases) {
      const panelScreen = readFixture(c.panelFixture);
      const idleScreen = readFixture(c.idleFixture);
      let currentScreen = idleScreen;
      const rig = await setupFixtureRig({
        adapter: c.adapter,
        agentKind: c.agentKind,
        processName: c.processName,
        initialScreen: idleScreen,
        onPaneRead: () => currentScreen,
        onSendKeys: () => {
          currentScreen = idleScreen;
        },
      });

      // Open panel on screen and trigger overlay state -> "open".
      currentScreen = panelScreen;
      applyTerminalOverlayState(rig.session, "open");
      await vi.waitFor(() =>
        expect(rig.metadataWrites.at(-1)?.terminalOverlay, c.name).toBe("open"),
      );
      const openNotice = noticesOf(rig.events, "terminal-overlay").at(-1);
      expect(openNotice?.notice.title, c.name).toBe("A panel is open in the terminal");
      expect(openNotice?.notice.description, c.name).toBe(
        "Click Close panel to send Esc, or close the panel in the terminal.",
      );
      rig.clearLogs();

      const res = await rig.invokeClosePanel();
      expect(res, c.name).toEqual({ result: "closed" });

      // Must send exactly ONE Esc with expected_pid, never pane.interrupt.
      const sendKeyCalls = rig.sentReqs.filter((r) => r.method === "pane.send_keys");
      expect(sendKeyCalls, c.name).toHaveLength(1);
      expect(sendKeyCalls[0]?.params, c.name).toEqual({
        pane_id: "hc:t1",
        keys: ["escape"],
        check_writable: true,
        expected_pid: 4242,
      });
      expect(rig.readProcessInstanceId, c.name).toHaveBeenCalledWith(4242, { fresh: true });
      expect(rig.sentReqs.some((r) => r.method === "pane.interrupt"), c.name).toBe(false);

      // Overlay state cleared, notices dismissed, and agent.metadata.mux mirrored back to "closed".
      expect(rig.session.state.terminalOverlay, c.name).toBe("closed");
      expect(noticesOf(rig.events, "terminal-overlay").at(-1)?.notice.dismissed, c.name).toBe(true);
      expect(noticesOf(rig.events, "terminal-overlay-close").at(-1)?.notice.dismissed, c.name).toBe(true);
      await vi.waitFor(() =>
        expect(rig.metadataWrites.at(-1)?.terminalOverlay, c.name).toBe("closed"),
      );
      expect(rig.notifyOverviewDirty, c.name).toHaveBeenCalled();
    }
  });

  it("returns still_open on a two-Esc panel (sending at most one Esc per click) and closes on the second click", async () => {
    const panelScreen = readFixture("codex/slash-btw-1.5s.screen.txt");
    const idleScreen = readFixture("codex/idle.screen.txt");
    let escCount = 0;
    let currentScreen = panelScreen;

    const rig = await setupFixtureRig({
      adapter: codexAdapter,
      agentKind: "codex",
      processName: "codex",
      initialScreen: idleScreen,
      onPaneRead: () => currentScreen,
      onSendKeys: () => {
        escCount += 1;
        if (escCount >= 2) currentScreen = idleScreen;
      },
    });
    applyTerminalOverlayState(rig.session, "open");
    rig.clearLogs();

    const first = await rig.invokeClosePanel();
    expect(first.result).toBe("still_open");
    expect(first.reason).toContain("Close panel");
    expect(first.reason).toContain("terminal");
    expect(escCount).toBe(1);
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(rig.session.state.terminalOverlay).toBe("open");

    const second = await rig.invokeClosePanel();
    expect(second).toEqual({ result: "closed" });
    expect(escCount).toBe(2);
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(2);
    expect(rig.session.state.terminalOverlay).toBe("closed");
  });

  it("returns still_open with terminal guidance when a persistent panel / external editor ignores Esc", async () => {
    const editorScreen = readFixture("claude/slash-keybindings-5.0s.screen.txt");
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
      onPaneRead: () => editorScreen,
    });
    applyTerminalOverlayState(rig.session, "open");
    rig.clearLogs();

    const res = await rig.invokeClosePanel();
    expect(res.result).toBe("still_open");
    expect(res.reason).toMatch(/still open/i);
    expect(res.reason).toMatch(/close it in the terminal/i);
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(rig.session.state.terminalOverlay).toBe("open");
  });

  it("keeps terminalOverlay as unknown (never closed) when the screen is unreadable after Esc", async () => {
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
      onPaneRead: () => {
        throw new BackendError("unavailable", "pane.read failed");
      },
    });
    applyTerminalOverlayState(rig.session, "open");
    rig.clearLogs();

    const res = await rig.invokeClosePanel();
    expect(res.result).toBe("unknown");
    expect(res.reason).toMatch(/screen could not be read/i);
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(rig.session.state.terminalOverlay).toBe("unknown");

    // Subsequent prompt must still be blocked while overlay is unknown.
    await rig.session.prompt({
      clientMessageId: "blocked-after-unreadable",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hello" }] },
    });
    const promptResult = rig.events.find(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "blocked-after-unreadable",
    );
    expect(promptResult).toMatchObject({
      type: "session.prompt_result",
      result: {
        type: "failed",
        error: {
          code: "not_written",
          message:
            "A panel may still be open in the terminal (the screen could not be read); click Close panel or check the terminal before sending.",
        },
      },
    });
  });

  it("sends no key and reads nothing for a caller who cannot open the chat", async () => {
    let screen = readFixture("claude/idle.screen.txt");
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: screen,
      onPaneRead: () => screen,
      onSendKeys: () => { screen = readFixture("claude/idle.screen.txt"); },
    });
    screen = readFixture("claude/slash-config-collapsed-80x24.screen.txt");
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("open");
    rig.clearLogs();

    const failed = () => { throw new Error("Transport not connected"); };
    for (const read of [outsideScope, () => null, failed]) {
      expect(await rig.invokeClosePanel(callerPaseo(read))).toEqual({ result: "refused", reason: CHAT_ACCESS_REFUSAL });
    }
    expect(rig.sentReqs).toEqual([]);
    expect(rig.session.state.terminalOverlay).toBe("open");

    expect(await rig.invokeClosePanel()).toEqual({ result: "closed" });
  });

  it("returns not_open and sends zero keys when terminalOverlay is closed", async () => {
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
    });
    expect(rig.session.state.terminalOverlay).toBe("closed");
    rig.clearLogs();

    const res = await rig.invokeClosePanel();
    expect(res.result).toBe("not_open");
    expect(rig.sentReqs).toEqual([]);
  });

  it("refuses with zero keys while agent is working, blocked (approval dialog), or unknown", async () => {
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
    });
    applyTerminalOverlayState(rig.session, "open");

    for (const [status, expectedPattern] of [
      ["working", /working/i],
      ["blocked", /approval/i],
      ["unknown", /idle/i],
    ] as const) {
      rig.setStatus(status);
      rig.clearLogs();
      const res = await rig.invokeClosePanel();
      expect(res.result, status).toBe("refused");
      expect(res.reason, status).toMatch(expectedPattern);
      expect(rig.sentReqs.some((r) => r.method === "pane.send_keys"), status).toBe(false);
    }

    // Also refuses when live agent_status flips to blocked right at validateAgent() time (even though cached state.status was idle).
    rig.setStatus("idle");
    await rig.session.live.reconcile();
    expect(rig.session.state.status).toBe("idle");
    applyTerminalOverlayState(rig.session, "open");
    rig.setStatus("blocked"); // cached state.status is still "idle" until validateAgent runs
    rig.clearLogs();

    const raceBlocked = await rig.invokeClosePanel();
    expect(raceBlocked.result).toBe("refused");
    expect(raceBlocked.reason).toMatch(/approval/i);
    expect(rig.sentReqs.some((r) => r.method === "pane.send_keys")).toBe(false);
  });

  it("refuses with zero keys if the foreground process turns into a bare shell, changes PID, or changes processInstanceId before write", async () => {
    // 1. Plain shell race between validateAgent() (call 1) and pre-write pane.process_info (call 2).
    let mode: "shell" | "pid" | "unknown_fg" | "instance" = "shell";
    let rig: Awaited<ReturnType<typeof setupFixtureRig>>;
    let callCount = 0;

    const createRaceRig = async (nextMode: typeof mode) => {
      mode = nextMode;
      callCount = 0;
      let inspectCalls = 0;
      return setupFixtureRig({
        adapter: claudeAdapter,
        agentKind: "claude",
        processName: "claude",
        initialScreen: readFixture("claude/idle.screen.txt"),
        onProcessInfo: () => {
          callCount += 1;
          // Initial open + reconcile + validateAgent inside closePanel see healthy occupant;
          // final pre-write pane.process_info sees the race.
          if (callCount <= 3) {
            return {
              pane_id: "hc:t1",
              foreground_process_group_id: 4242,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 4242, name: "claude", argv: ["claude"] }],
            };
          }
          if (mode === "shell") {
            return {
              pane_id: "hc:t1",
              foreground_process_group_id: 4242,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 4242, name: "zsh", argv: ["-zsh"] }],
            };
          }
          if (mode === "pid") {
            return {
              pane_id: "hc:t1",
              foreground_process_group_id: 9999,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 9999, name: "claude", argv: ["claude"] }],
            };
          }
          if (mode === "unknown_fg") {
            return {
              pane_id: "hc:t1",
              foreground_process_group_id: null,
              foreground_unknown: true,
              tty: "/dev/pts/1",
              foreground_processes: [],
            };
          }
          return {
            pane_id: "hc:t1",
            foreground_process_group_id: 4242,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 4242, name: "claude", argv: ["claude"] }],
          };
        },
        inspectInput: async ({ pid }) => {
          inspectCalls += 1;
          // Call 1 (open), Call 2 (reconcile), Call 3 (closePanel validateAgent) match; Call 4 (pre-write) sees recycled PID!
          if (mode === "instance" && inspectCalls >= 4) {
            return { pid, instanceId: `${pid}@reused-start-2` };
          }
          return { pid, instanceId: `${pid}@start-1` };
        },
      });
    };

    for (const raceMode of ["shell", "pid", "unknown_fg", "instance"] as const) {
      rig = await createRaceRig(raceMode);
      applyTerminalOverlayState(rig.session, "open");
      rig.clearLogs();
      const res = await rig.invokeClosePanel();
      expect(res.result, raceMode).toBe("refused");
      expect(rig.sentReqs.some((r) => r.method === "pane.send_keys"), raceMode).toBe(false);
    }
  });

  it("never looks up a remote pane PID in the local process table and refuses on remote identity mismatch", async () => {
    let identityCalls = 0;
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      terminalId: "hc:remote-box/t1",
      paneId: "hc:remote-box/t1",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
      capabilities: {
        processIdentity: { local: true, remote: true },
      },
      onProcessIdentity: () => {
        identityCalls += 1;
        return {
          type: "pane_process_identity",
          supported: true,
          remote: true,
          host: "remote-box",
          pid: 4242,
          // Open + reconcile + validateAgent match; final pre-write check sees replaced remote process.
          instanceId: identityCalls <= 3 ? "remote:remote-box:4242@tok-1" : "remote:remote-box:4242@tok-2",
          tty: "/dev/pts/1",
        };
      },
    });
    applyTerminalOverlayState(rig.session, "open");
    rig.clearLogs();

    const res = await rig.invokeClosePanel();
    expect(res.result).toBe("refused");
    expect(rig.sentReqs.some((r) => r.method === "pane.send_keys")).toBe(false);
    expect(rig.readProcessInstanceId).not.toHaveBeenCalled();
  });

  it("classifies definite pre-write send_keys BackendError as refused and uncertain transport error as unknown", async () => {
    let sendError: unknown = new BackendError("process_changed", "PID mismatch before write");
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
      onSendKeys: () => {
        throw sendError;
      },
    });
    applyTerminalOverlayState(rig.session, "open");

    const preWrite = await rig.invokeClosePanel();
    expect(preWrite.result).toBe("refused");
    expect(preWrite.reason).toMatch(/foreground process.*changed/i);

    sendError = new Error("socket timed out after write");
    const postWrite = await rig.invokeClosePanel();
    expect(postWrite.result).toBe("unknown");
    expect(postWrite.reason).toMatch(/could not be confirmed/i);
    expect(rig.session.state.terminalOverlay).toBe("open");
  });

  it("serializes concurrent Close panel clicks and concurrent prompt/reconcile calls without racing or deadlocking", async () => {
    const panelScreen = readFixture("claude/slash-diff-5.0s.screen.txt");
    const idleScreen = readFixture("claude/idle.screen.txt");
    let currentScreen = panelScreen;
    let releaseSendKeys!: () => void;
    let sendKeysStarted!: () => void;
    const sendStartedPromise = new Promise<void>((resolve) => {
      sendKeysStarted = resolve;
    });

    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: idleScreen,
      onPaneRead: () => currentScreen,
      onSendKeys: async () => {
        sendKeysStarted();
        await new Promise<void>((resolve) => {
          releaseSendKeys = resolve;
        });
        currentScreen = idleScreen;
      },
    });
    applyTerminalOverlayState(rig.session, "open");
    rig.clearLogs();

    // Launch two concurrent Close panel clicks + a reconcile while send_keys is paused mid-flight.
    const firstCall = rig.invokeClosePanel();
    await sendStartedPromise;

    const secondCall = rig.invokeClosePanel();
    const reconcileCall = rig.session.live.reconcile();
    // A prompt arriving mid-closePanel must be refused cleanly without writing anything.
    await rig.session.prompt({
      clientMessageId: "mid-close-prompt",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "racing prompt" }] },
    });
    expect(
      rig.events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "mid-close-prompt"),
    ).toMatchObject({
      type: "session.prompt_result",
      result: { type: "failed", error: { code: "not_written" } },
    });

    releaseSendKeys();
    const [r1, r2] = await Promise.all([firstCall, secondCall, reconcileCall]);
    expect(r1).toEqual({ result: "closed" });
    expect(r2.result).toBe("not_open");
    // Only ONE Esc sent despite two concurrent clicks.
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
  });

  it("handles stopped, disconnected, missing, and readonly sessions in registerManagementRpcs", async () => {
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
    });
    const handlers = new Map<string, RpcHandler>();
    const server = {
      handle: (contract: { name: string }, handler: unknown) => {
        handlers.set(contract.name, handler as RpcHandler);
      },
    };
    const openSessions = {
      byAgentId: (id: string) => (id === "agent-close-1" ? [rig.session] : []),
      hasActive: () => false,
      activeForTerminal: () => [],
      all: () => [rig.session],
    } as unknown as OpenSessions;

    const stop = registerManagementRpcs(server as never, {
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [claudeAdapter],
      openSessions,
    });
    const handler = handlers.get(muxChatClosePanelRpc.name)!;
    expect(handler).toBeTypeOf("function");

    // Missing session -> refused.
    const missing = muxChatClosePanelRpc.output.parse(
      await handler({ agentId: "unknown-agent" }, callerPaseo()),
    );
    expect(missing.result).toBe("refused");

    // Disconnected active session -> refused.
    applyTerminalOverlayState(rig.session, "open");
    rig.session.state.connected = false;
    const disconnected = muxChatClosePanelRpc.output.parse(
      await handler({ agentId: "agent-close-1" }, callerPaseo()),
    );
    expect(disconnected.result).toBe("refused");
    rig.session.state.connected = true;

    // Frozen/readonly session -> refused.
    rig.session.freeze("Frozen", "Test freeze");
    const readonly = muxChatClosePanelRpc.output.parse(
      await handler({ agentId: "agent-close-1" }, callerPaseo()),
    );
    expect(readonly.result).toBe("refused");

    // Plugin stopped -> refused.
    stop();
    const stopped = muxChatClosePanelRpc.output.parse(
      await handler({ agentId: "agent-close-1" }, callerPaseo()),
    );
    expect(stopped).toEqual({ result: "refused", reason: "Mux plugin is stopping." });
  });

  it("exposes optional terminalOverlay on mux.overview agents when open/unknown and omits it when closed", async () => {
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
    });
    const handlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>>();
    const server = {
      handle: (contract: { name: string }, handler: unknown) => {
        handlers.set(contract.name, handler as (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>);
      },
    };
    const openSessions = {
      byAgentId: (id: string) => (id === "agent-close-1" ? [rig.session] : []),
      hasActive: (id: string) => id === "agent-close-1",
      activeForTerminal: (tid: string) => (tid === "hc:t1" ? [rig.session] : []),
      all: () => [rig.session],
    } as unknown as OpenSessions;

    const backendAgent: AgentInfo = {
      terminal_id: "hc:t1",
      pane_id: "hc:t1",
      agent: "claude",
      name: "claude-1",
      cwd: "/work",
      foreground_cwd: "/work",
      title: "Claude",
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "claude",
      agent_status: "idle",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "sess-close-panel-1" },
      workspace_id: "hc:ws:1",
      tab_id: "hc:tab:1",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      revision: 1,
    };

    const stop = registerManagementRpcs(server as never, {
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [claudeAdapter],
      openSessions,
      backend: {
        connect: async () => ({ version: "1.0.0" }),
        request: mockBackendRequest(async (method) => {
          if (method === "workspace.list") {
            return { type: "workspace_list", workspaces: [{ workspace_id: "hc:ws:1", number: 1, label: "ws", focused: true, agent_status: "idle" }] };
          }
          if (method === "tab.list") {
            return { type: "tab_list", tabs: [{ tab_id: "hc:tab:1", workspace_id: "hc:ws:1", number: 1, label: "tab", focused: true, agent_status: "idle" }] };
          }
          if (method === "pane.list") {
            return {
              type: "pane_list",
              panes: [
                {
                  pane_id: "hc:t1",
                  terminal_id: "hc:t1",
                  workspace_id: "hc:ws:1",
                  tab_id: "hc:tab:1",
                  focused: true,
                  agent_status: "idle",
                  revision: 1,
                },
              ],
            };
          }
          if (method === "agent.list") {
            return { type: "agent_list", agents: [backendAgent] };
          }
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:t1",
                foreground_process_group_id: 4242,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 4242, name: "claude", argv: ["claude"] }],
              },
            };
          }
          return {};
        }),
        capabilities: () => BASE_CAPS,
      },
      readProcessInstanceId: async (pid) => `${pid}@start-1`,
    });

    const paseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "agent-close-1",
                provider: "mux-claude",
                cwd: "/work",
                updatedAt: "2026-01-01T00:00:00.000Z",
                archivedAt: null,
                persistence: {
                  sessionId: "s-close-panel",
                  metadata: {
                    pluginProviderPersistence: {
                      version: 1,
                      data: {
                        harness: "claude",
                        terminalId: "hc:t1",
                        agentName: "claude-1",
                        sessionRef: { kind: "id", value: "sess-close-panel-1" },
                        cwd: "/work",
                        submittedMessages: {},
                      },
                    },
                  },
                },
              },
            },
          ],
          pageInfo: { hasMore: false },
        }),
      },
    };

    try {
      const overviewHandler = handlers.get(muxOverviewRpc.name)!;
      const readAgent = async () => {
        const parsed = muxOverviewRpc.output.parse(
          await overviewHandler({ noAutoStart: true }, { paseo }),
        );
        expect(parsed.connection.status).toBe("connected");
        expect(parsed.workspaces).toHaveLength(1);
        return parsed.workspaces[0]?.tabs[0]?.agents[0];
      };
      const readOverlay = async (): Promise<TerminalOverlayState | undefined> => (await readAgent())?.terminalOverlay;

      expect(await readOverlay()).toBeUndefined();

      applyTerminalOverlayState(rig.session, "open");
      expect(await readOverlay()).toBe("open");

      applyTerminalOverlayState(rig.session, "unknown");
      expect(await readOverlay()).toBe("unknown");

      applyTerminalOverlayState(rig.session, "closed");
      expect(await readOverlay()).toBeUndefined();

      // The background shell count rides along when known and is omitted (not 0) while unknown (#543).
      rig.session.state.backgroundShellCount = null;
      expect(await readAgent()).not.toHaveProperty("backgroundShellCount");
      rig.session.state.backgroundShellCount = 2;
      expect((await readAgent())?.backgroundShellCount).toBe(2);
      rig.session.state.backgroundShellCount = 0;
      expect((await readAgent())?.backgroundShellCount).toBe(0);
      rig.session.state.backgroundShellCount = null;
      expect(await readAgent()).not.toHaveProperty("backgroundShellCount");
    } finally {
      stop();
    }
  });

  it("stays unknown (never closed) after Esc on an adapter without inspectTerminalOverlay", async () => {
    const base = makeFakeAdapter(new FakeTranscript());
    const { inspectTerminalOverlay: _omit, ...markerless } = base;
    const rig = await setupFixtureRig({
      adapter: markerless,
      agentKind: FAKE_HARNESS_ID,
      processName: "fake",
      initialScreen: "generic terminal screen",
    });
    applyTerminalOverlayState(rig.session, "unknown");
    rig.clearLogs();

    const res = await rig.invokeClosePanel();
    expect(res.result).toBe("unknown");
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(rig.session.state.terminalOverlay).toBe("unknown");
  });

  it("refuses with zero keys when fresh local processInstanceId detects a recycled PID even with a real adapter's inspectInput", async () => {
    let freshCalls = 0;
    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      initialScreen: readFixture("claude/idle.screen.txt"),
      // Use real claudeAdapter.inspectInput (resolveProcessInputIdentity) while injecting a fresh reader
      // that reports a recycled start token on the pre-write check.
      inspectInput: async (target, signal) =>
        claudeAdapter.inspectInput(
          {
            ...target,
            processIdentity: target.processIdentity ?? {
              type: "pane_process_identity",
              supported: true,
              remote: false,
              host: null,
              pid: target.pid,
              instanceId: `${target.pid}@start-1`,
              tty: target.pane?.process.tty ?? null,
            },
          },
          signal,
        ),
      readProcessInstanceId: async (pid, opts) => {
        if (opts?.fresh) {
          freshCalls += 1;
          return `${pid}@recycled-start-2`;
        }
        return `${pid}@start-1`;
      },
    });
    applyTerminalOverlayState(rig.session, "open");
    rig.clearLogs();

    const res = await rig.invokeClosePanel();
    expect(freshCalls).toBe(1);
    expect(rig.readProcessInstanceId).toHaveBeenCalledWith(4242, { fresh: true });
    expect(res.result).toBe("refused");
    expect(res.reason).toMatch(/foreground process.*changed/i);
    expect(rig.sentReqs.some((r) => r.method === "pane.send_keys")).toBe(false);
  });

  it("sends at most one Esc per Close panel click across Claude /config search -> go back -> close states (#499)", async () => {
    const searchScreen = readFixture("claude/slash-config-search-80x24.screen.txt");
    const goBackScreen = readFixture("claude/slash-config-collapsed-80x24.screen.txt");
    const closeScreen = goBackScreen.replace(
      "↓ to navigate · ↑ to switch tabs · esc to go back",
      "↑/↓ to navigate · space to toggle · / to search · esc to close",
    );
    const idleScreen = readFixture("claude/idle.screen.txt");

    // Mirrors real Claude 2.1.352 /config Esc transitions:
    // 1st Esc clears search (`esc to clear` -> `esc to go back`),
    // 2nd Esc leaves search focus (`esc to go back` -> `esc to close`),
    // 3rd Esc closes the panel (`esc to close` -> idle composer).
    const stages = [searchScreen, goBackScreen, closeScreen, idleScreen];
    let stage = 0;

    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      initialScreen: stages[0]!,
      capabilities: { ansiScreenRead: true, requireRecognisedInputBox: false },
      onPaneRead: () => stages[stage]!,
      onSendKeys: () => {
        stage = Math.min(stage + 1, stages.length - 1);
      },
    });
    applyTerminalOverlayState(rig.session, "open");
    rig.clearLogs();

    const first = await rig.invokeClosePanel();
    expect(first).toEqual({
      result: "still_open",
      reason:
        "Sent Esc, but the panel is still open. Click Close panel again if it needs another Esc, or close it in the terminal.",
    });
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(1);
    expect(rig.session.state.terminalOverlay).toBe("open");

    const second = await rig.invokeClosePanel();
    expect(second).toEqual({
      result: "still_open",
      reason:
        "Sent Esc, but the panel is still open. Click Close panel again if it needs another Esc, or close it in the terminal.",
    });
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(2);
    expect(rig.session.state.terminalOverlay).toBe("open");

    const third = await rig.invokeClosePanel();
    expect(third).toEqual({ result: "closed" });
    expect(rig.sentReqs.filter((r) => r.method === "pane.send_keys")).toHaveLength(3);
    expect(rig.session.state.terminalOverlay).toBe("closed");
  });

  it("passively detects Claude /config on tmux/Rex (requireRecognisedInputBox: false) via marker-only reconcile without false positives on unrecognised or unreadable screens (#499)", async () => {
    const idleScreen = readFixture("claude/idle.screen.txt");
    const configScreen = readFixture("claude/slash-config-collapsed-80x24.screen.txt");
    let screenMode: "idle" | "unrecognised" | "read_fail" | "config" = "idle";

    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      terminalId: "tmux:%9",
      paneId: "tmux:%9",
      initialScreen: idleScreen,
      capabilities: { ansiScreenRead: true, requireRecognisedInputBox: false },
      onPaneRead: () => {
        if (screenMode === "read_fail") {
          throw new BackendError("timeout", "pane.read timed out");
        }
        if (screenMode === "unrecognised") return "Custom screen without box chrome or markers";
        if (screenMode === "config") return configScreen;
        return idleScreen;
      },
    });
    expect(rig.session.state.terminalOverlay).toBe("closed");

    // 1. Unrecognised screen without panel markers must stay "closed" (never "open" or "unknown").
    screenMode = "unrecognised";
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("closed");

    // 2. Transient pane.read error while closed must stay "closed" (never "unknown").
    screenMode = "read_fail";
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("closed");

    // 3. Opening /config directly in the terminal passively flips to "open" so Close panel appears immediately.
    screenMode = "config";
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("open");

    // 4. Closing /config back to the idle composer clears terminalOverlay back to "closed".
    screenMode = "idle";
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("closed");
  });

  it("awaits agent.metadata.mux flush before resolving mux.chat.close-panel so client refresh never races stale open state (#532)", async () => {
    const panelScreen = readFixture("claude/slash-config-collapsed-80x24.screen.txt");
    const idleScreen = readFixture("claude/idle.screen.txt");
    let currentScreen = idleScreen;
    let releaseClosedWrite: (() => void) | null = null;
    let closedWriteStarted!: () => void;
    const closedWriteStartedPromise = new Promise<void>((resolve) => {
      closedWriteStarted = resolve;
    });
    let gateClosedWrite = false;
    let persistedOverlay: TerminalOverlayState | undefined;

    const rig = await setupFixtureRig({
      adapter: claudeAdapter,
      agentKind: "claude",
      processName: "claude",
      terminalId: "tmux:%12",
      paneId: "tmux:%12",
      initialScreen: idleScreen,
      capabilities: { ansiScreenRead: true, requireRecognisedInputBox: false },
      onPaneRead: () => currentScreen,
      onSendKeys: () => {
        currentScreen = idleScreen;
      },
      onSetMetadata: async (mux) => {
        if (gateClosedWrite && mux.terminalOverlay === "closed") {
          closedWriteStarted();
          await new Promise<void>((resolve) => {
            releaseClosedWrite = resolve;
          });
        }
        persistedOverlay = mux.terminalOverlay;
      },
    });

    // Open panel -> metadata mirrors "open".
    currentScreen = panelScreen;
    await rig.session.live.reconcile();
    await vi.waitFor(() => expect(persistedOverlay).toBe("open"));

    // Gate the "closed" setMetadata write and invoke Close panel.
    gateClosedWrite = true;
    let rpcSettled = false;
    const closePromise = rig.invokeClosePanel().then((res) => {
      rpcSettled = true;
      return res;
    });

    await closedWriteStartedPromise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    // RPC must still be waiting for setMetadata("closed") to finish!
    expect(rpcSettled).toBe(false);
    expect(persistedOverlay).toBe("open");

    // Release setMetadata("closed") -> RPC now resolves with persistedOverlay already "closed".
    releaseClosedWrite!();
    const res = await closePromise;
    expect(res).toEqual({ result: "closed" });
    expect(persistedOverlay).toBe("closed");

    // Reopening /config afterward transitions cleanly back to "open" and mirrors "open".
    gateClosedWrite = false;
    currentScreen = panelScreen;
    await rig.session.live.reconcile();
    expect(rig.session.state.terminalOverlay).toBe("open");
    await vi.waitFor(() => expect(persistedOverlay).toBe("open"));
  });
});
