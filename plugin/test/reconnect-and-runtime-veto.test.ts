import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderConnection, ProviderEvent, ProviderInput, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { createHerdrProvider } from "../server/provider.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { capabilitiesFor } from "../server/session.js";
import type { AgentInfo } from "../server/herdr/schema.js";
import { herdrChatReconnectRpc, herdrOverviewRpc, type HerdrTarget } from "../shared/rpc.js";
import { FakeTranscript, makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { FakeHerdr } from "./fake-herdr.js";

const baseConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-active" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const connections: ProviderConnection[] = [];
const servers: FakeHerdr[] = [];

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
    const fake = await FakeHerdr.create();
    servers.push(fake);
    const adapter = makeFakeAdapter(new FakeTranscript());
    expect(capabilitiesFor(adapter)).toContain("session.can_stop_runtime");

    const provider = createHerdrProvider(adapter, async () => fake.socketPath, { getHerdrSession: () => "work" });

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
    const fake = await FakeHerdr.create();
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
    const provider = createHerdrProvider(adapter, async () => fake.socketPath, { getHerdrSession: () => "work" });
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
        persistence: persistenceOf(bindingOf(targetAgent, adapter, "work")),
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
      } as unknown as ProviderInput);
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

describe("herdr.chat.reconnect", () => {
  const target: HerdrTarget = {
    socketPath: "/tmp/herdr-test.sock",
    herdrSession: null,
    source: "default",
    autoStart: false,
    autoStartDisabledReason: null,
  };

  function setupRpcHarness(options: {
    liveAgents: AgentInfo[];
    paseoEntries: Array<{ agent: Record<string, unknown> }>;
    openAgentIds?: string[];
    reloadImpl?: (id: string) => Promise<void>;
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
    const paseo = {
      agents: {
        list: vi.fn(async () => ({
          entries: options.paseoEntries,
          pageInfo: { hasMore: false, nextCursor: null },
        })),
        ref: vi.fn((id: string) => ({
          reload: async () => {
            reloadCalls.push(id);
            if (options.reloadImpl) await options.reloadImpl(id);
          },
        })),
      },
    };
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, fn);
        }) as never,
      },
      {
        readTarget: async () => ({ target, piEnabled: true }),
        ensureReady: async () => ({ target, version: "0.9.5", autoStarted: false }),
        request: async (_socketPath, method) => {
          if (method === "ping") return { type: "pong", version: "0.9.5", protocol: 1 };
          if (method === "agent.list") return { type: "agent_list", agents: options.liveAgents };
          if (method === "pane.list") return { type: "pane_list", panes: [] };
          if (method === "tab.list") return { type: "tab_list", tabs: [] };
          if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
          return {};
        },
        harnesses: [adapter],
        openSessions,
        now: options.now,
        reconnectCooldownMs: options.reconnectCooldownMs,
      },
    );
    const call = <T>(name: string, input: unknown) => handlers.get(name)!(input, { paseo }) as Promise<T>;
    return { adapter, call, reloadCalls, openSessions, stop };
  }

  function makePaseoEntry(id: string, adapter: ReturnType<typeof makeFakeAdapter>, agent: AgentInfo, overrides: Record<string, unknown> = {}) {
    const persistence = persistenceOf(bindingOf(agent, adapter, null));
    return {
      agent: {
        id,
        provider: `herdr-${adapter.id}`,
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
      const bulk = await harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, {});
      expect(bulk.reconnected).toEqual(["chat-stale"]);
      expect(bulk.skipped).toEqual(expect.arrayContaining(["chat-open", "chat-dead"]));
      expect(harness.reloadCalls).toEqual(["chat-stale"]);

      // Targeted call for archived chat MUST skip (never unarchive!)
      const arch = await harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, { agentId: "chat-archived" });
      expect(arch).toEqual({ reconnected: [], skipped: ["chat-archived"] });

      // Targeted call for dead pane MUST skip
      const dead = await harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, { agentId: "chat-dead" });
      expect(dead).toEqual({ reconnected: [], skipped: ["chat-dead"] });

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
      const first = harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, { agentId: "chat-a" });
      await vi.waitFor(() => expect(harness.reloadCalls).toEqual(["chat-a"]));
      const concurrent = await harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, { agentId: "chat-a" });
      expect(concurrent).toEqual({ reconnected: [], skipped: ["chat-a"] });
      releaseA();
      expect(await first).toEqual({ reconnected: ["chat-a"], skipped: [] });

      // Cooldown: immediate retry within 20s skips chat-a
      clock += 10_000;
      const withinCooldown = await harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, { agentId: "chat-a" });
      expect(withinCooldown).toEqual({ reconnected: [], skipped: ["chat-a"] });

      // After 20s cooldown: retries chat-a; failure on chat-a is isolated so chat-b still reconnects
      blockA = false;
      failA = true;
      clock += 15_000;
      const afterCooldown = await harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, {});
      expect(afterCooldown).toEqual({ reconnected: ["chat-b"], skipped: ["chat-a"] });

      // Manual force: true bypasses the 20s cooldown AND reconnects a frozen (outcome: "readonly") session!
      failA = false;
      harness.openSessions.add({ isAborted: false, paseoAgentId: "chat-a", state: { outcome: "readonly" } } as never);
      const forced = await harness.call<{ reconnected: string[]; skipped: string[] }>(herdrChatReconnectRpc.name, {
        agentId: "chat-a",
        force: true,
      });
      expect(forced).toEqual({ reconnected: ["chat-a"], skipped: [] });
    } finally {
      harness.stop();
    }
  });

  it("triggers best-effort auto-reconnect from herdr.overview when noAutoStart is false, and skips when noAutoStart is true", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript());
    const liveStale = makeAgent({ terminal_id: "t-ov", pane_id: "p-ov", agent_session: { source: "herdr:fake", agent: FAKE_HARNESS_ID, kind: "id", value: "s-ov" } });
    const harness = setupRpcHarness({
      liveAgents: [liveStale],
      paseoEntries: [makePaseoEntry("chat-ov", adapter, liveStale)],
    });
    try {
      await harness.call(herdrOverviewRpc.name, { noAutoStart: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(harness.reloadCalls).toEqual([]);

      await harness.call(herdrOverviewRpc.name, {});
      await vi.waitFor(() => expect(harness.reloadCalls).toEqual(["chat-ov"]));
    } finally {
      harness.stop();
    }
  });
});
