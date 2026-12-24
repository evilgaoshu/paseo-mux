import { createSocketProvider, registerSocketRpcs } from "./support/socket-backend.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { capabilitiesFor } from "../server/session-types.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { muxChatReconnectRpc, muxOverviewRpc } from "../shared/rpc.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-active" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const connections: ProviderConnection[] = [];
const servers: FakeBackend[] = [];

afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  for (const server of servers.splice(0)) await server.close();
  vi.restoreAllMocks();
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-1",
    pane_id: "pane-1",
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
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    revision: 0,
    ...overrides,
  };
}

describe("session.can_stop_runtime", () => {
  it("advertises session.can_stop_runtime and negotiates it only when offered", async () => {
    const fake = await FakeBackend.create();
    servers.push(fake);
    const adapter = makeFakeAdapter(new FakeTranscript());
    expect(capabilitiesFor(adapter)).toContain("session.can_stop_runtime");

    const provider = createSocketProvider(adapter, async () => fake.socketPath);

    const withCap = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message", "session.can_stop_runtime"],
    });
    connections.push(withCap);
    expect(withCap.capabilities).toContain("session.can_stop_runtime");

    const withoutCap = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    connections.push(withoutCap);
    expect(withoutCap.capabilities).not.toContain("session.can_stop_runtime");
  });

  it("returns canStop: false for active tailing sessions and canStop: true for frozen/readonly or unknown sessions", async () => {
    const fake = await FakeBackend.create();
    servers.push(fake);
    const liveAgent = makeAgent({ terminal_id: "term-live", pane_id: "pane-live" });
    const deadAgent = makeAgent({
      terminal_id: "term-gone",
      pane_id: "pane-gone",
      agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-gone" },
    });
    fake.reply("agent.list", { type: "agent_list", agents: [liveAgent] });
    fake.reply("pane.process_info", {
      type: "pane_process_info",
      process_info: {
        pane_id: "pane-live",
        foreground_process_group_id: 77,
        tty: "/dev/pts/fake",
        foreground_processes: [{ pid: 77, name: "fake" }],
      },
    });
    const transcript = new FakeTranscript();
    transcript.set([{ id: "a1", kind: "assistant", text: "Hello" }]);
    const adapter = makeFakeAdapter(transcript);
    const provider = createSocketProvider(adapter, async () => fake.socketPath);
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message", "session.can_stop_runtime"],
    });
    connections.push(connection);

    const rawEvents: Array<Record<string, unknown>> = [];
    connection.onEvent((event: ProviderEvent) => rawEvents.push(event as unknown as Record<string, unknown>));

    const openAndWait = async (sessionId: string, targetAgent: AgentInfo) => {
      await connection.send({
        type: "session.open",
        requestId: `open-${sessionId}`,
        sessionId,
        history: "skip",
        config: baseConfig,
        persistence: persistenceOf(bindingOf(targetAgent, adapter)),
      });
      await vi.waitFor(() =>
        expect(rawEvents.some((e) => e.type === "session.ready" && e.requestId === `open-${sessionId}`)).toBe(true),
      );
    };

    const askCanStop = async (sessionId: string, requestId: string) => {
      await connection.send({
        type: "session.can_stop_runtime",
        requestId,
        sessionId,
      });
      await vi.waitFor(() =>
        expect(rawEvents.some((e) => e.type === "session.can_stop_runtime" && e.requestId === requestId)).toBe(true),
      );
      return rawEvents.find((e) => e.type === "session.can_stop_runtime" && e.requestId === requestId);
    };

    // 1. Active session -> canStop: false (veto 1h idle teardown)
    await openAndWait("s-active", liveAgent);
    expect(await askCanStop("s-active", "req-active")).toEqual({
      type: "session.can_stop_runtime",
      requestId: "req-active",
      sessionId: "s-active",
      canStop: false,
    });

    // 2. Readonly / frozen session (pane gone) -> canStop: true
    await openAndWait("s-frozen", deadAgent);
    expect(await askCanStop("s-frozen", "req-frozen")).toEqual({
      type: "session.can_stop_runtime",
      requestId: "req-frozen",
      sessionId: "s-frozen",
      canStop: true,
    });

    // 3. Unknown / closed session -> canStop: true
    expect(await askCanStop("s-missing", "req-missing")).toEqual({
      type: "session.can_stop_runtime",
      requestId: "req-missing",
      sessionId: "s-missing",
      canStop: true,
    });
  });
});

describe("mux.chat.reconnect", () => {

  function setupRpcHarness(options: {
    liveAgents: AgentInfo[];
    paseoEntries: Array<{ agent: Record<string, unknown> }>;
    openAgentIds?: string[];
    reloadImpl?: (id: string) => Promise<void>;
    refreshImpl?: (id: string) => Promise<unknown>;
    backendRequestImpl?: (method: string) => Promise<unknown>;
    subscribeAgentArchived?: (listener: (agentId: string) => void) => () => void;
    now?: () => number;
    reconnectCooldownMs?: number;
  }) {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const openSessions = new OpenSessions();
    for (const id of options.openAgentIds ?? []) {
      openSessions.add({ isAborted: false, paseoAgentId: id, state: { outcome: "active" } } as never);
    }
    const reloadCalls: string[] = [];
    const refreshCalls: string[] = [];
    const paseo = {
      agents: {
        list: vi.fn(async () => ({
          entries: options.paseoEntries,
          pageInfo: { hasMore: false, nextCursor: null },
        })),
        ref: vi.fn((id: string) => ({
          ...(options.refreshImpl
            ? {
                refresh: async () => {
                  refreshCalls.push(id);
                  return options.refreshImpl!(id);
                },
              }
            : {}),
          reload: async () => {
            reloadCalls.push(id);
            if (options.reloadImpl) await options.reloadImpl(id);
          },
        })),
      },
    };
    const readSettings = vi.fn(async () => ({ piEnabled: true }));
    const connect = vi.fn(async () => ({ version: "0.9.5" }));
    const backendRequest = vi.fn(async (method: string) => {
      if (options.backendRequestImpl) {
        const custom = await options.backendRequestImpl(method);
        if (custom !== undefined) return custom;
      }
      if (method === "ping") return { type: "pong", version: "0.9.5", protocol: 1 };
      if (method === "agent.list") return { type: "agent_list", agents: options.liveAgents };
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "tab.list") return { type: "tab_list", tabs: [] };
      if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
      return {};
    });
    const stop = registerSocketRpcs(
      {
        handle: ((contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, fn);
        }) as never,
      },
      {
        socketPath: "/tmp/mux-test.sock",
        readSettings,
        connect,
        request: mockBackendRequest(backendRequest),
        harnesses: [adapter],
        openSessions,
        subscribeAgentArchived: options.subscribeAgentArchived,
        now: options.now,
        reconnectCooldownMs: options.reconnectCooldownMs,
      },
    );
    const call = <T>(name: string, input: unknown) => handlers.get(name)!(input, { paseo }) as Promise<T>;
    return { adapter, call, reloadCalls, refreshCalls, openSessions, stop, spies: { readSettings, connect, backendRequest, listAgents: paseo.agents.list } };
  }

  function makePaseoEntry(id: string, adapter: ReturnType<typeof makeFakeAdapter>, agent: AgentInfo, overrides: Record<string, unknown> = {}) {
    const persistence = persistenceOf(bindingOf(agent, adapter));
    return {
      agent: {
        id,
        provider: `mux-${adapter.id}`,
        title: `Chat ${id}`,
        cwd: agent.cwd ?? "/work",
        archivedAt: null,
        updatedAt: "2026-12-06T00:00:00.000Z",
        lastUserMessageAt: null,
        persistence: {
          sessionId: `plugin:${JSON.stringify(persistence)}`,
          metadata: { pluginProviderPersistence: persistence },
        },
        ...overrides,
      },
    };
  }

  it("reconnects stale live non-archived chats and skips archived, already-open, and dead-pane chats", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const liveStale = makeAgent({ terminal_id: "t-stale", pane_id: "p-stale", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-stale" } });
    const liveOpen = makeAgent({ terminal_id: "t-open", pane_id: "p-open", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-open" } });
    const liveArchived = makeAgent({ terminal_id: "t-arch", pane_id: "p-arch", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-arch" } });
    const deadPane = makeAgent({ terminal_id: "t-dead", pane_id: "p-dead", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-dead" } });

    const harness = setupRpcHarness({
      liveAgents: [liveStale, liveOpen, liveArchived],
      openAgentIds: ["chat-open"],
      paseoEntries: [
        makePaseoEntry("chat-stale", adapter, liveStale),
        makePaseoEntry("chat-open", adapter, liveOpen),
        makePaseoEntry("chat-archived", adapter, liveArchived, { archivedAt: "2026-12-05T00:00:00.000Z" }),
        makePaseoEntry("chat-dead", adapter, deadPane),
      ],
    });
    try {
      const bulk = await harness.call<{ reconnected: string[]; skipped: string[] }>(muxChatReconnectRpc.name, {});
      expect(bulk.reconnected).toEqual(["chat-stale"]);
      expect(bulk.skipped).toEqual(expect.arrayContaining(["chat-open", "chat-dead"]));
      expect(harness.reloadCalls).toEqual(["chat-stale"]);

      // Targeted call for archived chat MUST skip (never unarchive!)
      const arch = await harness.call<{ reconnected: string[]; skipped: string[]; skipReasons?: Record<string, string> }>(muxChatReconnectRpc.name, { agentId: "chat-archived" });
      expect(arch).toEqual({ reconnected: [], skipped: ["chat-archived"], skipReasons: { "chat-archived": "pane_unavailable" } });

      // Targeted call for dead pane MUST skip
      const dead = await harness.call<{ reconnected: string[]; skipped: string[]; skipReasons?: Record<string, string> }>(muxChatReconnectRpc.name, { agentId: "chat-dead" });
      expect(dead).toEqual({ reconnected: [], skipped: ["chat-dead"], skipReasons: { "chat-dead": "pane_unavailable" } });

      expect(harness.reloadCalls).toEqual(["chat-stale"]);
    } finally {
      harness.stop();
    }
  });

  it("enforces single-flight guard, 20s cooldown, and per-agent error isolation", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const agentA = makeAgent({ terminal_id: "t-a", pane_id: "p-a", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-a" } });
    const agentB = makeAgent({ terminal_id: "t-b", pane_id: "p-b", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-b" } });

    let clock = 100_000;
    let releaseA!: () => void;
    let blockA = true;
    let failA = false;
    const harness = setupRpcHarness({
      liveAgents: [agentA, agentB],
      paseoEntries: [
        makePaseoEntry("chat-a", adapter, agentA),
        makePaseoEntry("chat-b", adapter, agentB),
      ],
      now: () => clock,
      reconnectCooldownMs: 20_000,
      reloadImpl: async (id) => {
        if (id === "chat-a" && blockA) {
          await new Promise<void>((resolve) => { releaseA = resolve; });
        }
        if (id === "chat-a" && failA) throw new Error("transient reload failure");
      },
    });
    try {
      // Single-flight: second concurrent call for chat-a skips while first is in-flight
      const first = harness.call<{ reconnected: string[]; skipped: string[]; skipReasons?: Record<string, string> }>(muxChatReconnectRpc.name, { agentId: "chat-a" });
      await vi.waitFor(() => expect(harness.reloadCalls).toEqual(["chat-a"]));
      const concurrent = await harness.call<{ reconnected: string[]; skipped: string[]; skipReasons?: Record<string, string> }>(muxChatReconnectRpc.name, { agentId: "chat-a" });
      expect(concurrent).toEqual({ reconnected: [], skipped: ["chat-a"], skipReasons: { "chat-a": "in_flight" } });
      releaseA();
      expect(await first).toEqual({ reconnected: ["chat-a"], skipped: [] });

      // Cooldown: immediate retry within 20s skips chat-a
      clock += 10_000;
      const withinCooldown = await harness.call<{ reconnected: string[]; skipped: string[]; skipReasons?: Record<string, string> }>(muxChatReconnectRpc.name, { agentId: "chat-a" });
      expect(withinCooldown).toEqual({ reconnected: [], skipped: ["chat-a"], skipReasons: { "chat-a": "cooldown" } });

      // After 20s cooldown: retries chat-a; failure on chat-a is isolated so chat-b still reconnects
      blockA = false;
      failA = true;
      clock += 15_000;
      const afterCooldown = await harness.call<{ reconnected: string[]; skipped: string[]; skipReasons?: Record<string, string> }>(muxChatReconnectRpc.name, {});
      expect(afterCooldown).toEqual({ reconnected: ["chat-b"], skipped: ["chat-a"], skipReasons: { "chat-a": "reload_failed" } });

      // Manual force: true bypasses the 20s cooldown on an unopened live chat.
      failA = false;
      const forced = await harness.call<{ reconnected: string[]; skipped: string[] }>(muxChatReconnectRpc.name, {
        agentId: "chat-a",
        force: true,
      });
      expect(forced).toEqual({ reconnected: ["chat-a"], skipped: [] });

      // A frozen (outcome: "readonly") session is permanently read-only and must not be reconnected even with force: true.
      harness.openSessions.add({ isAborted: false, paseoAgentId: "chat-a", state: { outcome: "readonly" } } as never);
      const forcedFrozen = await harness.call<{ reconnected: string[]; skipped: string[]; skipReasons?: Record<string, string> }>(muxChatReconnectRpc.name, {
        agentId: "chat-a",
        force: true,
      });
      expect(forcedFrozen).toEqual({
        reconnected: [],
        skipped: ["chat-a"],
        skipReasons: { "chat-a": "pane_unavailable" },
      });
    } finally {
      harness.stop();
    }
  });

  it("triggers best-effort auto-reconnect from mux.overview when noAutoStart is false, and skips when noAutoStart is true", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const liveStale = makeAgent({ terminal_id: "t-ov", pane_id: "p-ov", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-ov" } });
    const harness = setupRpcHarness({
      liveAgents: [liveStale],
      paseoEntries: [makePaseoEntry("chat-ov", adapter, liveStale)],
    });
    try {
      await harness.call(muxOverviewRpc.name, { noAutoStart: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(harness.reloadCalls).toEqual([]);

      await harness.call(muxOverviewRpc.name, {});
      await vi.waitFor(() => expect(harness.reloadCalls).toEqual(["chat-ov"]));
    } finally {
      harness.stop();
    }
  });

  it("early-skips single agentId without backend or Paseo list work when active, in-flight, within cooldown, or stopped, and honors force: true", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const liveActive = makeAgent({ terminal_id: "t-active", pane_id: "p-active", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-active" } });
    const liveTarget = makeAgent({ terminal_id: "t-target", pane_id: "p-target", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-target" } });

    let clock = 50_000;
    let releaseReload!: () => void;
    let blockReload = true;
    const harness = setupRpcHarness({
      liveAgents: [liveActive, liveTarget],
      openAgentIds: ["chat-active"],
      paseoEntries: [
        makePaseoEntry("chat-active", adapter, liveActive),
        makePaseoEntry("chat-target", adapter, liveTarget),
      ],
      now: () => clock,
      reconnectCooldownMs: 20_000,
      reloadImpl: async (id) => {
        if (id === "chat-target" && blockReload) {
          await new Promise<void>((resolve) => { releaseReload = resolve; });
        }
      },
    });

    const resetSpies = () => {
      harness.spies.readSettings.mockClear();
      harness.spies.connect.mockClear();
      harness.spies.backendRequest.mockClear();
      harness.spies.listAgents.mockClear();
    };
    const expectNoExpensiveWork = () => {
      expect(harness.spies.readSettings).not.toHaveBeenCalled();
      expect(harness.spies.connect).not.toHaveBeenCalled();
      expect(harness.spies.backendRequest).not.toHaveBeenCalled();
      expect(harness.spies.listAgents).not.toHaveBeenCalled();
    };

    try {
      // 1. Active session -> early skip with zero settings/backend/list calls
      resetSpies();
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-active" })).toEqual({
        reconnected: [],
        skipped: ["chat-active"],
        skipReasons: { "chat-active": "already_connected" },
      });
      expectNoExpensiveWork();

      // 2. In-flight -> concurrent targeted call early-skips without settings/backend/list calls
      const first = harness.call(muxChatReconnectRpc.name, { agentId: "chat-target" });
      await vi.waitFor(() => expect(harness.reloadCalls).toEqual(["chat-target"]));
      resetSpies();
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-target" })).toEqual({
        reconnected: [],
        skipped: ["chat-target"],
        skipReasons: { "chat-target": "in_flight" },
      });
      expectNoExpensiveWork();
      releaseReload();
      expect(await first).toEqual({ reconnected: ["chat-target"], skipped: [] });

      // 3. Within cooldown (force omitted and force: false) -> early skip without settings/backend/list calls
      blockReload = false;
      clock += 10_000;
      resetSpies();
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-target" })).toEqual({
        reconnected: [],
        skipped: ["chat-target"],
        skipReasons: { "chat-target": "cooldown" },
      });
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-target", force: false })).toEqual({
        reconnected: [],
        skipped: ["chat-target"],
        skipReasons: { "chat-target": "cooldown" },
      });
      expectNoExpensiveWork();

      // 4. force: true during cooldown -> proceeds past early skip and reconnects
      resetSpies();
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-target", force: true })).toEqual({
        reconnected: ["chat-target"],
        skipped: [],
      });
      expect(harness.spies.readSettings).toHaveBeenCalledTimes(1);
      expect(harness.spies.connect).toHaveBeenCalledTimes(1);
      expect(harness.spies.backendRequest).toHaveBeenCalled();
      expect(harness.spies.listAgents).toHaveBeenCalledTimes(1);
      expect(harness.reloadCalls).toEqual(["chat-target", "chat-target"]);

      // 5. Stopped -> early skip (even with force: true) without settings/backend/list calls
      clock += 30_000;
      harness.stop();
      resetSpies();
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-target", force: true })).toEqual({
        reconnected: [],
        skipped: ["chat-target"],
        skipReasons: { "chat-target": "stopped" },
      });
      expectNoExpensiveWork();
    } finally {
      harness.stop();
    }
  });

  it("reports backend_unavailable skip reason when backend cannot connect and keeps output schema backwards-compatible (#247, #251)", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const live = makeAgent({ terminal_id: "t-down", pane_id: "p-down" });
    const harness = setupRpcHarness({
      liveAgents: [live],
      paseoEntries: [makePaseoEntry("chat-down", adapter, live)],
    });
    harness.spies.connect.mockRejectedValueOnce(new Error("socket ENOENT"));
    try {
      const res = await harness.call(muxChatReconnectRpc.name, { agentId: "chat-down", force: true });
      expect(res).toEqual({
        reconnected: [],
        skipped: ["chat-down"],
        skipReasons: { "chat-down": "backend_unavailable" },
      });
      // New output schema parses both new responses (with skipReasons) and legacy daemon responses (without skipReasons).
      expect(muxChatReconnectRpc.output.parse(res)).toEqual(res);
      expect(muxChatReconnectRpc.output.parse({ reconnected: [], skipped: ["chat-down"] })).toEqual({
        reconnected: [],
        skipped: ["chat-down"],
      });
    } finally {
      harness.stop();
    }
  });

  it("never resurrects a chat archived mid-overview via ref.reload() TOCTOU race (#565)", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const live = makeAgent({
      terminal_id: "t-race",
      pane_id: "p-race",
      agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-race" },
    });
    let archivedAt: string | null = null;
    let releaseAgentList!: () => void;
    let enteredAgentList!: () => void;
    const agentListReached = new Promise<void>((resolve) => { enteredAgentList = resolve; });

    const harness = setupRpcHarness({
      liveAgents: [live],
      openAgentIds: ["chat-race"],
      paseoEntries: [makePaseoEntry("chat-race", adapter, live)],
      refreshImpl: async (id) => ({ agent: { id, archivedAt } }),
      backendRequestImpl: async (method) => {
        if (method === "agent.list") {
          enteredAgentList();
          await new Promise<void>((resolve) => { releaseAgentList = resolve; });
          return { type: "agent_list", agents: [live] };
        }
        return undefined;
      },
    });
    try {
      // T0: overview starts while `chat-race` is unarchived and open in `openSessions`.
      const overviewPromise = harness.call(muxOverviewRpc.name, {});
      await agentListReached;

      // T1: while overview awaits backend I/O, Paseo archives `chat-race` and closes its open session.
      archivedAt = "2026-12-23T00:00:00.000Z";
      for (const session of harness.openSessions.byAgentId("chat-race")) {
        harness.openSessions.delete(session);
      }

      // T2: overview resumes with the stale pre-archive chat list and empty `openSessions`.
      releaseAgentList();
      await overviewPromise;

      // Live `ref.refresh()` observes `archivedAt` before `ref.reload()` is ever called.
      await vi.waitFor(() => expect(harness.refreshCalls).toEqual(["chat-race"]));
      await new Promise((r) => setTimeout(r, 25));
      expect(harness.reloadCalls).toEqual([]);
    } finally {
      harness.stop();
    }
  });

  it("refuses mux.chat.reconnect on mid-flight archive, refresh failure, or concurrent reopen, and allows reconnect after intentional unarchive (#565)", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const live = makeAgent({
      terminal_id: "t-rec-race",
      pane_id: "p-rec-race",
      agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-rec-race" },
    });
    let refreshMode: "archived" | "running" | "error" | "reopen" | "live" = "archived";
    const harness = setupRpcHarness({
      liveAgents: [live],
      paseoEntries: [makePaseoEntry("chat-rec", adapter, live)],
      refreshImpl: async (id) => {
        if (refreshMode === "error") throw new Error("daemon refresh failed");
        if (refreshMode === "running") {
          return { agent: { id, archivedAt: null, status: "running", activeTurn: { id: "turn-1" } } };
        }
        if (refreshMode === "reopen") {
          harness.openSessions.add({ isAborted: false, paseoAgentId: id, state: { outcome: "active" } } as never);
          return { agent: { id, archivedAt: null } };
        }
        return { agent: { id, archivedAt: refreshMode === "archived" ? "2026-12-23T00:00:00.000Z" : null } };
      },
    });
    try {
      // 1. Archived between `muxChats` and `ref.reload()` -> skip with `pane_unavailable`, zero reloads.
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-rec" })).toEqual({
        reconnected: [],
        skipped: ["chat-rec"],
        skipReasons: { "chat-rec": "pane_unavailable" },
      });
      expect(harness.reloadCalls).toEqual([]);

      // 1b. Non-forced reconnect refuses to interrupt a running turn (`status: "running"` / `activeTurn`).
      refreshMode = "running";
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-rec" })).toEqual({
        reconnected: [],
        skipped: ["chat-rec"],
        skipReasons: { "chat-rec": "already_connected" },
      });
      expect(harness.reloadCalls).toEqual([]);

      // 2. Refresh read fails -> fail closed (`reload_failed`), zero reloads.
      refreshMode = "error";
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-rec", force: true })).toEqual({
        reconnected: [],
        skipped: ["chat-rec"],
        skipReasons: { "chat-rec": "reload_failed" },
      });
      expect(harness.reloadCalls).toEqual([]);

      // 3. Another session opens concurrently during `ref.refresh()` -> skip with `already_connected`, zero reloads.
      refreshMode = "reopen";
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-rec", force: true })).toEqual({
        reconnected: [],
        skipped: ["chat-rec"],
        skipReasons: { "chat-rec": "already_connected" },
      });
      expect(harness.reloadCalls).toEqual([]);
      for (const session of harness.openSessions.byAgentId("chat-rec")) {
        harness.openSessions.delete(session);
      }

      // 4. User intentionally unarchives `chat-rec` (`archivedAt: null`) -> reconnect succeeds cleanly.
      refreshMode = "live";
      expect(await harness.call(muxChatReconnectRpc.name, { agentId: "chat-rec", force: true })).toEqual({
        reconnected: ["chat-rec"],
        skipped: [],
      });
      expect(harness.reloadCalls).toEqual(["chat-rec"]);
    } finally {
      harness.stop();
    }
  });

  it("drops stale pre-archive owner in an in-flight overview snapshot via subscribeAgentArchived without blocking later unarchive (#565)", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const live = makeAgent({
      terminal_id: "t-arch-hook",
      pane_id: "p-arch-hook",
      agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-arch-hook" },
    });
    const archiveListeners = new Set<(agentId: string) => void>();
    let pauseFirst = true;
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstReached = new Promise<void>((resolve) => { enteredFirst = resolve; });

    const harness = setupRpcHarness({
      liveAgents: [live],
      openAgentIds: ["chat-hook"],
      paseoEntries: [makePaseoEntry("chat-hook", adapter, live)],
      refreshImpl: async (id) => ({ agent: { id, archivedAt: null } }),
      subscribeAgentArchived: (listener) => {
        archiveListeners.add(listener);
        return () => { archiveListeners.delete(listener); };
      },
      backendRequestImpl: async (method) => {
        if (method === "workspace.list") {
          return {
            type: "workspace_list",
            workspaces: [{ workspace_id: "w1", number: 1, label: "work", focused: true, agent_status: "idle" }],
          };
        }
        if (method === "tab.list") {
          return {
            type: "tab_list",
            tabs: [{ tab_id: "t1", workspace_id: "w1", number: 1, label: "main", focused: true, agent_status: "idle" }],
          };
        }
        if (method === "agent.list" && pauseFirst) {
          pauseFirst = false;
          enteredFirst();
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          return { type: "agent_list", agents: [live] };
        }
        return undefined;
      },
    });
    try {
      // Snapshot 1 starts while `chat-hook` is unarchived; `agent.archive.after` fires mid-snapshot.
      const snap1Promise = harness.call<{ workspaces: Array<{ tabs: Array<{ agents: Array<{ terminalId: string; paseoAgentId: string | null }> }> }> }>(
        muxOverviewRpc.name,
        {},
      );
      await firstReached;
      for (const session of harness.openSessions.byAgentId("chat-hook")) {
        harness.openSessions.delete(session);
      }
      for (const listener of archiveListeners) listener("chat-hook");
      releaseFirst();
      const snap1 = await snap1Promise;
      const row1 = snap1.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((a) => a.terminalId === "t-arch-hook");
      expect(row1?.paseoAgentId).toBeNull();
      expect(harness.reloadCalls).toEqual([]);

      // Snapshot 2 runs after user intentionally unarchives `chat-hook`: must NOT be blocked!
      const snap2 = await harness.call<{ workspaces: Array<{ tabs: Array<{ agents: Array<{ terminalId: string; paseoAgentId: string | null }> }> }> }>(
        muxOverviewRpc.name,
        {},
      );
      const row2 = snap2.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((a) => a.terminalId === "t-arch-hook");
      expect(row2?.paseoAgentId).toBe("chat-hook");
      await vi.waitFor(() => expect(harness.reloadCalls).toEqual(["chat-hook"]));
    } finally {
      harness.stop();
    }
  });
});
