import { afterEach, describe, expect, it, vi } from "vitest";
import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "../shared/contracts.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { muxCompanionRpc, muxOverviewRpc } from "../shared/rpc.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf, persistenceOf, type Binding } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { isPiOccupantInputModeCompatible } from "../server/harness/pi/input-routing.js";
import { createResolver } from "../server/harness/resolve.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { createMuxProvider } from "../server/provider.js";
import { liveChat, muxChats, reconcileChats } from "../server/rpc-chats.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { registerSocketRpcs } from "./support/socket-backend.js";

const stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
});

function makeLiveAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%0",
    pane_id: "tmux:%0",
    agent: "pi",
    name: "pi-pane",
    cwd: "/work",
    foreground_cwd: "/work",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "pi",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:pi", agent: "pi", kind: "path", value: "/work/.pi/session.jsonl" },
    workspace_id: "tmux:w",
    tab_id: "tmux:@0",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
    ...overrides,
  };
}

function makeChatEntry(
  id: string,
  adapter: HarnessAdapter,
  binding: Binding,
  opts: {
    updatedAt?: string;
    outcome?: "active" | "readonly";
    metadataTerminalId?: string;
  } = {},
) {
  const persistence = persistenceOf(binding);
  return {
    agent: {
      id,
      provider: `mux-${adapter.id}`,
      title: `Chat ${id}`,
      cwd: binding.cwd,
      archivedAt: null,
      updatedAt: opts.updatedAt ?? "2026-12-14T06:00:00.000Z",
      lastUserMessageAt: null,
      persistence: {
        sessionId: `plugin:${JSON.stringify(persistence)}`,
        metadata: { pluginProviderPersistence: persistence },
      },
      ...(opts.outcome
        ? {
            metadata: {
              [MUX_METADATA_KEY]: {
                version: MUX_METADATA_VERSION,
                backend: "tmux",
                terminalId: opts.metadataTerminalId ?? binding.terminalId,
                paneId: binding.terminalId,
                workspaceId: "tmux:w",
                harness: adapter.id,
                outcome: opts.outcome,
                sessionRef: binding.sessionRef,
              },
            },
          }
        : {}),
    },
  };
}

function setupOverviewHarness(opts: {
  harnesses: HarnessAdapter[];
  liveAgents: AgentInfo[];
  paseoEntries: Array<{ agent: Record<string, unknown> }>;
  processInfo?: PaneProcessInfo | "error";
  openSessions?: OpenSessions;
}) {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const openSessions = opts.openSessions ?? new OpenSessions();
  const paseo = {
    agents: {
      list: vi.fn(async () => ({
        entries: opts.paseoEntries,
        pageInfo: { hasMore: false, nextCursor: null },
      })),
    },
  };
  const liveAgent = opts.liveAgents[0];
  const backendRequest = vi.fn(async (method: string) => {
    if (method === "ping") return { type: "pong", version: "0.9.5", protocol: 1 };
    if (method === "workspace.list") {
      return {
        type: "workspace_list",
        workspaces: liveAgent
          ? [
              {
                workspace_id: liveAgent.workspace_id,
                number: 1,
                label: "w",
                focused: true,
                pane_count: opts.liveAgents.length,
                tab_count: 1,
                active_tab_id: liveAgent.tab_id,
                agent_status: "idle",
              },
            ]
          : [],
      };
    }
    if (method === "tab.list") {
      return {
        type: "tab_list",
        tabs: liveAgent
          ? [
              {
                tab_id: liveAgent.tab_id,
                workspace_id: liveAgent.workspace_id,
                number: 1,
                label: "t",
                focused: true,
                pane_count: opts.liveAgents.length,
                agent_status: "idle",
              },
            ]
          : [],
      };
    }
    if (method === "pane.list") return { type: "pane_list", panes: [] };
    if (method === "agent.list") return { type: "agent_list", agents: opts.liveAgents };
    if (method === "pane.process_info") {
      if (opts.processInfo === "error" || !opts.processInfo) throw new Error("pane_not_found");
      return { type: "pane_process_info", process_info: opts.processInfo };
    }
    return {};
  });
  const stop = registerSocketRpcs(
    {
      handle: ((contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, fn);
      }) as never,
    },
    {
      socketPath: "/tmp/mux-frozen-resume-test.sock",
      readSettings: async () => ({ piEnabled: true }),
      connect: async () => ({ version: "0.9.5" }),
      request: mockBackendRequest(backendRequest),
      harnesses: opts.harnesses,
      resolver: createResolver(opts.harnesses),
      openSessions,
    },
  );
  stops.push(stop);
  const call = <T>(name: string, input: unknown) => handlers.get(name)!(input, { paseo }) as Promise<T>;
  return { call, openSessions, backendRequest };
}

describe("frozen chat release and overview resume (#388)", () => {
  it("drops an open frozen session from mux.overview even when terminalId, sessionRef, PID, TTY, and metadata still match", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const agent = makeLiveAgent({
      agent: FAKE_HARNESS_ID,
      agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-1" },
    });
    const binding: Binding = {
      ...bindingOf(agent, adapter),
      occupant: { pid: 500, tty: "/dev/ttys001", instanceId: "backend:500@1000" },
    };
    const openSessions = new OpenSessions();
    openSessions.add({ isAborted: false, paseoAgentId: "chat-frozen", state: { outcome: "readonly", binding } } as never);

    const { call } = setupOverviewHarness({
      harnesses: [adapter],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-frozen", adapter, binding, { outcome: "active" })],
      processInfo: {
        pane_id: agent.pane_id,
        foreground_process_group_id: 500,
        tty: "/dev/ttys001",
        foreground_processes: [{ pid: 500, name: FAKE_HARNESS_ID }],
      },
      openSessions,
    });

    const overview = await call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    const row = overview.workspaces[0]?.tabs[0]?.agents[0];
    expect(row?.paseoAgentId).toBeNull();
    expect(row?.duplicateChatIds).toEqual([]);
  });

  it("drops persisted readonly chats (metadata.mux.outcome=readonly) and keeps a newer active chat as sole owner without duplicates", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const agent = makeLiveAgent({
      agent: FAKE_HARNESS_ID,
      agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-branch" },
    });
    const binding: Binding = {
      ...bindingOf(agent, adapter),
      occupant: { pid: 500, tty: "/dev/ttys001", instanceId: "500@1000|a" },
    };

    // Case 1: Only the frozen chat exists (e.g. after conversation_branched / input_identity_changed + daemon restart).
    const onlyFrozen = setupOverviewHarness({
      harnesses: [adapter],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-frozen", adapter, binding, { outcome: "readonly", updatedAt: "2026-12-14T06:05:00.000Z" })],
      processInfo: {
        pane_id: agent.pane_id,
        foreground_process_group_id: 500,
        tty: "/dev/ttys001",
        foreground_processes: [{ pid: 500, name: FAKE_HARNESS_ID }],
      },
    });
    const ov1 = await onlyFrozen.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(ov1.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBeNull();
    expect(ov1.workspaces[0]?.tabs[0]?.agents[0]?.duplicateChatIds).toEqual([]);

    // Case 2: Frozen chat (even with a newer timestamp!) coexists with the resumed active chat.
    const withResumed = setupOverviewHarness({
      harnesses: [adapter],
      liveAgents: [agent],
      paseoEntries: [
        makeChatEntry("chat-frozen", adapter, binding, { outcome: "readonly", updatedAt: "2026-12-14T06:10:00.000Z" }),
        makeChatEntry("chat-resumed", adapter, binding, { outcome: "active", updatedAt: "2026-12-14T06:05:00.000Z" }),
      ],
      processInfo: {
        pane_id: agent.pane_id,
        foreground_process_group_id: 500,
        tty: "/dev/ttys001",
        foreground_processes: [{ pid: 500, name: FAKE_HARNESS_ID }],
      },
    });
    const ov2 = await withResumed.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(ov2.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBe("chat-resumed");
    expect(ov2.workspaces[0]?.tabs[0]?.agents[0]?.duplicateChatIds).toEqual([]);
  });

  it("drops a native-ref chat with non-null sessionRef when the foreground PID changed (e.g. --resume same ref), while failing open when process_info is unreadable", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const agent = makeLiveAgent({
      agent: FAKE_HARNESS_ID,
      agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "same-ref" },
    });
    const binding: Binding = {
      ...bindingOf(agent, adapter),
      occupant: { pid: 500, tty: "/dev/ttys001", instanceId: "500@1000" },
    };

    const replaced = setupOverviewHarness({
      harnesses: [adapter],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-old-pid", adapter, binding, { outcome: "active" })],
      processInfo: {
        pane_id: agent.pane_id,
        foreground_process_group_id: 600,
        tty: "/dev/ttys001",
        foreground_processes: [{ pid: 600, name: FAKE_HARNESS_ID }],
      },
    });
    const ovReplaced = await replaced.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(ovReplaced.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBeNull();

    const unreadable = setupOverviewHarness({
      harnesses: [adapter],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-old-pid", adapter, binding, { outcome: "active" })],
      processInfo: "error",
    });
    const ovUnreadable = await unreadable.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(ovUnreadable.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBe("chat-old-pid");

    // When an active open session holds paneClaims, overview reconciles with uncached validation before dropping it:
    // if reconcile confirms replacement and freezes it -> paseoAgentId becomes null; if reconcile stays active (stale cache) -> stays owned!
    const openSessions = new OpenSessions();
    const replacedOpen = {
      isAborted: false,
      paseoAgentId: "chat-open-replaced",
      adapter,
      state: { outcome: "active" as "active" | "readonly", binding },
      live: {
        reconcile: vi.fn(async () => {
          replacedOpen.state.outcome = "readonly";
        }),
      },
    };
    openSessions.add(replacedOpen as never);
    const openReplaced = setupOverviewHarness({
      harnesses: [adapter],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-open-replaced", adapter, binding, { outcome: "active" })],
      processInfo: {
        pane_id: agent.pane_id,
        foreground_process_group_id: 600,
        tty: "/dev/ttys001",
        foreground_processes: [{ pid: 600, name: FAKE_HARNESS_ID }],
      },
      openSessions,
    });
    const ovOpenReplaced = await openReplaced.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(replacedOpen.live.reconcile).toHaveBeenCalledTimes(1);
    expect(ovOpenReplaced.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBeNull();

    const staleCacheSessions = new OpenSessions();
    const stillActive = {
      isAborted: false,
      paseoAgentId: "chat-open-stale-cache",
      adapter,
      state: { outcome: "active" as const, binding },
      live: { reconcile: vi.fn(async () => {}) },
    };
    staleCacheSessions.add(stillActive as never);
    const staleCache = setupOverviewHarness({
      harnesses: [adapter],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-open-stale-cache", adapter, binding, { outcome: "active" })],
      processInfo: {
        pane_id: agent.pane_id,
        foreground_process_group_id: 600,
        tty: "/dev/ttys001",
        foreground_processes: [{ pid: 600, name: FAKE_HARNESS_ID }],
      },
      openSessions: staleCacheSessions,
    });
    const ovStaleCache = await staleCache.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(stillActive.live.reconcile).toHaveBeenCalledTimes(1);
    expect(ovStaleCache.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBe("chat-open-stale-cache");
  });

  it("drops an unopened degraded Pi binding once the live pane reports companion mode, and reconciles a still-open degraded session before dropping it", async () => {
    expect(isPiOccupantInputModeCompatible("backend:500@1000", "companion")).toBe(false);
    expect(isPiOccupantInputModeCompatible("backend:500@1000", "degraded")).toBe(true);
    expect(isPiOccupantInputModeCompatible("500@1000|nonce", "companion")).toBe(true);
    expect(isPiOccupantInputModeCompatible("500@1000|nonce", "degraded")).toBe(true);

    let liveInputMode: "degraded" | "companion" = "companion";
    const stubPi: HarnessAdapter = {
      ...piAdapter,
      inputReachable: async () => liveInputMode,
    };
    const agent = makeLiveAgent({ agent: "pi" });
    const degradedBinding: Binding = {
      ...bindingOf(agent, stubPi),
      occupant: { pid: 700, tty: "/dev/ttys002", instanceId: "backend:700@1000" },
    };
    const procInfo: PaneProcessInfo = {
      pane_id: agent.pane_id,
      foreground_process_group_id: 700,
      tty: "/dev/ttys002",
      foreground_processes: [{ pid: 700, name: "pi" }],
    };

    // 1. Unopened degraded chat (e.g. daemon restarted before /reload): dropped when live inputMode is companion.
    const unopened = setupOverviewHarness({
      harnesses: [stubPi],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-degraded", stubPi, degradedBinding, { outcome: "active" })],
      processInfo: procInfo,
    });
    const ovCompanion = await unopened.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(ovCompanion.workspaces[0]?.tabs[0]?.agents[0]?.inputMode).toBe("companion");
    expect(ovCompanion.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBeNull();

    // Still degraded: kept live!
    liveInputMode = "degraded";
    const ovDegraded = await unopened.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(ovDegraded.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBe("chat-degraded");

    // 2. Open active degraded session (manual /reload before 30s fallback reconcile): overview reconciles it to freeze first.
    liveInputMode = "companion";
    const openSessions = new OpenSessions();
    const fakeOpenSession = {
      isAborted: false,
      paseoAgentId: "chat-open-degraded",
      adapter: stubPi,
      state: { outcome: "active" as "active" | "readonly", binding: degradedBinding },
      live: {
        reconcile: vi.fn(async () => {
          fakeOpenSession.state.outcome = "readonly";
        }),
      },
    };
    openSessions.add(fakeOpenSession as never);

    const openHarness = setupOverviewHarness({
      harnesses: [stubPi],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-open-degraded", stubPi, degradedBinding, { outcome: "active" })],
      processInfo: procInfo,
      openSessions,
    });
    const ovAfterReconcile = await openHarness.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(fakeOpenSession.live.reconcile).toHaveBeenCalledTimes(1);
    expect(fakeOpenSession.state.outcome).toBe("readonly");
    expect(ovAfterReconcile.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBeNull();

    // 3. If reconcile hit a transient failure and left the session active (still holding paneClaims), keep it owned!
    const stuckSessions = new OpenSessions();
    const stuckSession = {
      isAborted: false,
      paseoAgentId: "chat-stuck-active",
      adapter: stubPi,
      state: { outcome: "active" as const, binding: degradedBinding },
      live: { reconcile: vi.fn(async () => {}) },
    };
    stuckSessions.add(stuckSession as never);
    const stuckHarness = setupOverviewHarness({
      harnesses: [stubPi],
      liveAgents: [agent],
      paseoEntries: [makeChatEntry("chat-stuck-active", stubPi, degradedBinding, { outcome: "active" })],
      processInfo: procInfo,
      openSessions: stuckSessions,
    });
    const ovStuck = await stuckHarness.call<ReturnType<typeof muxOverviewRpc.output.parse>>(muxOverviewRpc.name, { noAutoStart: true });
    expect(stuckSession.live.reconcile).toHaveBeenCalledTimes(1);
    expect(ovStuck.workspaces[0]?.tabs[0]?.agents[0]?.paseoAgentId).toBe("chat-stuck-active");
  });

  it("reconciles active open sessions on target terminal when mux.companion reload succeeds", async () => {
    const agent = makeLiveAgent({ agent: "pi", agent_status: "idle" });
    const stubPi: HarnessAdapter = {
      ...piAdapter,
      companionStatus: async () => ({ state: "current", path: "/p/ext/paseo-mux-pi-input.ts" }),
      installCompanion: async () => ({ state: "current", path: "/p/ext/paseo-mux-pi-input.ts" }),
      reloadCompanion: async () => ({ status: "reloaded" }),
    };
    const openSessions = new OpenSessions();
    const reconcile = vi.fn(async () => {});
    openSessions.add({
      isAborted: false,
      paseoAgentId: "chat-pi",
      adapter: stubPi,
      state: { outcome: "active", binding: bindingOf(agent, stubPi) },
      live: { reconcile },
    } as never);

    const { call } = setupOverviewHarness({
      harnesses: [stubPi],
      liveAgents: [agent],
      paseoEntries: [],
      processInfo: {
        pane_id: agent.pane_id,
        foreground_process_group_id: 700,
        tty: "/dev/ttys002",
        foreground_processes: [{ pid: 700, name: "pi" }],
      },
      openSessions,
    });

    const result = await call<ReturnType<typeof muxCompanionRpc.output.parse>>(muxCompanionRpc.name, {
      action: "install",
      target: { terminalId: agent.terminal_id, paneId: agent.pane_id },
    });
    expect(result.reload).toEqual({ status: "reloaded" });
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("fires onSessionFreeze once when a MuxHarnessSession freezes and keeps the frozen chat read-only", async () => {
    const transcript = new FakeTranscript();
    const adapter = makeFakeAdapter(transcript);
    const agent = makeLiveAgent({
      agent: FAKE_HARNESS_ID,
      agent_session: { source: `tmux:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "s-freeze" },
    });
    const onSessionFreeze = vi.fn();
    const events: unknown[] = [];
    const session = new MuxHarnessSession(
      "sess-freeze-1",
      bindingOf(agent, adapter),
      {
        adapter,
        listAgents: async () => [agent],
        request: mockBackendRequest(async () => ({})),
        subscribe: async () => ({
          close: () => {},
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
        emit: (event) => events.push(event),
        onSessionFreeze,
      },
    );
    stops.push(() => session.close());

    session.freeze("The bound agent was replaced", "The process-local input identity changed; no input will be sent to the replacement.", {
      reason: "input_identity_changed",
    });
    // Calling freeze() a second time is a no-op (strictly one-way).
    session.freeze("Duplicate", "Ignored");

    expect(session.state.outcome).toBe("readonly");
    expect(onSessionFreeze).toHaveBeenCalledTimes(1);

    // Direct liveChat/reconcileChats verification with muxChats decoding outcome from metadata.
    const parsed = await muxChats(
      {
        agents: {
          list: async () => ({
            entries: [makeChatEntry("chat-frozen", adapter, bindingOf(agent, adapter), { outcome: "readonly" })],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
        },
      } as never,
      [adapter],
    );
    expect(parsed[0]?.outcome).toBe("readonly");
    const live = new Map([[agent.terminal_id, agent]]);
    const resolver = createResolver([adapter]);
    expect(liveChat(parsed[0]!, live, resolver)).toBeUndefined();
    expect(reconcileChats(parsed, live, resolver).size).toBe(0);
  });

  it("handleBindSessionOpen passes terminal_id to agent.list so live sessionRef is bound instead of a stale overview cache", async () => {
    const transcript = new FakeTranscript();
    const adapter = makeFakeAdapter(transcript);
    const staleAgent = makeLiveAgent({
      terminal_id: "rex:block:b1",
      pane_id: "rex:block:b1",
      agent: FAKE_HARNESS_ID,
      agent_session: { source: `rex:resume:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "stale-id" },
    });
    const liveAgent = makeLiveAgent({
      terminal_id: "rex:block:b1",
      pane_id: "rex:block:b1",
      agent: FAKE_HARNESS_ID,
      agent_session: { source: `rex:${FAKE_HARNESS_ID}-pid`, agent: FAKE_HARNESS_ID, kind: "id", value: transcript.nativeSessionKey },
    });
    const agentListParams: Array<Record<string, unknown>> = [];
    const req = mockBackendRequest(async (method, params) => {
      if (method === "agent.list") {
        const rec = (params ?? {}) as Record<string, unknown>;
        agentListParams.push(rec);
        return {
          type: "agent_list",
          agents: rec.terminal_id === "rex:block:b1" ? [liveAgent] : [staleAgent],
        };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "rex:block:b1",
            foreground_process_group_id: 700,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 700, name: FAKE_HARNESS_ID }],
          },
        };
      }
      return {};
    });
    const provider = createMuxProvider(adapter, async () => "/tmp/mux-bind-live-test.sock", {
      createClient: async () => ({
        ping: async () => ({ type: "pong", version: "0.9.5", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        request: req,
        subscribe: () => ({
          close: () => {},
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        }),
        close: () => {},
      }),
    });
    const conn = await provider.connect({ versions: [1], capabilities: ["session.persistence"] });
    stops.push(() => { void conn.close(); });
    const events: Array<{ type: string; notice?: { title?: string } }> = [];
    conn.onEvent((event) => events.push(event as { type: string; notice?: { title?: string } }));

    await conn.send({
      type: "session.open",
      requestId: "req-bind-1",
      sessionId: "sess-bind-1",
      history: "skip",
      config: {
        cwd: "/work",
        env: { PASEO_AGENT_ID: "agent-upgraded" },
        mcpServers: {},
        settings: {},
        persist: true,
        providerOptions: { [MUX_BIND_OPTION]: { terminalId: "rex:block:b1", paneId: "rex:block:b1" } },
      },
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready")).toBe(true));

    // Both handleBindSessionOpen and validateOnOpen must scope agent.list with terminal_id (never stale overview cache).
    expect(agentListParams.length).toBeGreaterThanOrEqual(2);
    expect(agentListParams.every((p) => p.terminal_id === "rex:block:b1")).toBe(true);
    expect(events.some((e) => e.type === "session.notice" && e.notice?.title === "The native session changed")).toBe(false);
  });
});
