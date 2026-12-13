import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { connectivityTargetLabel } from "../server/backend/attach.js";
import { createCompositeBackend, type PaneBackendClient } from "../server/backend/composite.js";
import { mergeSubscriptions } from "../server/backend/observer.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { listPaneTargets } from "../server/backend/targets.js";
import type { BackendSubscription, SubscriptionEventEnvelope } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { MuxHarnessSession } from "../server/session.js";
import { summarizeDisconnectReason } from "../server/session-effects.js";
import type { SessionDeps } from "../server/session-types.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

const baseConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const sessions: MuxHarnessSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
  vi.useRealTimers();
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1n",
    pane_id: "hc:t1n",
    agent: "fake",
    name: "demo",
    agent_status: "idle",
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function controlledStream() {
  const queue: SubscriptionEventEnvelope[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const push = (event: SubscriptionEventEnvelope) => {
    if (closed) return;
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  const subscription: BackendSubscription = {
    [Symbol.asyncIterator]: async function* () {
      while (!closed) {
        if (!queue.length) await new Promise<void>((resolve) => { wake = resolve; });
        if (closed) return;
        const ev = queue.shift();
        if (ev) yield ev;
      }
    },
    close() {
      closed = true;
      wake?.();
      wake = undefined;
    },
  };
  return { subscription, push };
}

async function openSession(options: {
  agent?: AgentInfo;
  overrides?: Partial<SessionDeps>;
} = {}) {
  const agent = options.agent ?? makeAgent();
  const store = new FakeTranscript();
  store.set([{ id: "u1", kind: "user", text: "hi" }, { id: "a1", kind: "assistant", text: "hello" }]);
  const adapter = makeFakeAdapter(store);
  const events: ProviderEvent[] = [];
  const stream = controlledStream();
  const session = new MuxHarnessSession("sess-conn", bindingOf(agent, adapter), {
    adapter,
    listAgents: async () => [agent],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      return { type: "ok" };
    }),
    subscribe: async () => stream.subscription,
    emit: (event) => events.push(event),
    ...options.overrides,
  });
  sessions.push(session);
  await session.open(baseConfig, "skip");
  await session.live.reconcile();
  return { session, agent, store, events, push: stream.push };
}

const connectivityNotices = (events: ProviderEvent[]) =>
  events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "connectivity" ? [e.notice] : []));

describe("connectivity notice formatting", () => {
  it("labels local/remote herdr-core, Rex, tmux, and fallback terminal ids", () => {
    expect(connectivityTargetLabel("hc:t1n")).toBe("herdr-core");
    expect(connectivityTargetLabel("hc:jpcc/t9")).toBe("herdr-core (jpcc)");
    expect(connectivityTargetLabel("rex:block:abc123")).toBe("Rex");
    expect(connectivityTargetLabel("rex:yue@100.112.26.64/block:abc123")).toBe("Rex (yue@100.112.26.64)");
    // A malformed id names no host rather than echoing whatever precedes the slash.
    expect(connectivityTargetLabel("rex:bad host/block:abc123")).toBe("Rex");
    expect(connectivityTargetLabel("tmux:%0")).toBe("tmux");
    expect(connectivityTargetLabel("terminal")).toBe("terminal backend");
  });

  it("summarizes common transport errors concisely", () => {
    expect(summarizeDisconnectReason("herdr-core request timed out after 5000 ms (terminal.list)")).toBe("Request timed out");
    expect(summarizeDisconnectReason("connect ENOENT /tmp/default.sock")).toBe("Backend socket unavailable");
    expect(summarizeDisconnectReason("connect ECONNREFUSED /tmp/default.sock")).toBe("Backend refused connection");
    expect(summarizeDisconnectReason("herdr-core subscription socket closed")).toBe("Connection closed");
    expect(summarizeDisconnectReason("event stream fell behind")).toBe("Event stream fell behind");
    expect(summarizeDisconnectReason("")).toBeNull();
  });
});

describe("session connectivity notice lifecycle", () => {
  it("suppresses transient disconnect blips that recover within the grace period", async () => {
    const { session, events, push } = await openSession({
      overrides: { connectivityNoticeDelayMs: 200, connectivityNoticeCooldownMs: 60_000 },
    });

    push({ event: "observer.disconnected", data: { reason: "herdr-core subscription socket closed" } });
    await vi.waitFor(() => expect(session.state.connected).toBe(false), { interval: 5 });
    expect(connectivityNotices(events)).toEqual([]);

    // Reconnect before the 200ms grace period elapses.
    push({ event: "observer.connected", data: undefined });
    await vi.waitFor(() => expect(session.state.connected).toBe(true), { interval: 5 });

    await new Promise((r) => setTimeout(r, 250));
    expect(connectivityNotices(events)).toEqual([]);
  });

  it("emits one contextual warning for a sustained outage, suppresses flaps in cooldown, and dismisses cleanly on reconnect", async () => {
    let failBackend = false;
    const agent = makeAgent({ terminal_id: "hc:t9", pane_id: "hc:t9" });
    const { session, store, events, push } = await openSession({
      agent,
      overrides: {
        connectivityNoticeDelayMs: 30,
        connectivityNoticeCooldownMs: 60_000,
        listAgents: async () => {
          if (failBackend) throw new Error("herdr-core request timed out after 5000 ms (terminal.list)");
          return [agent];
        },
      },
    });

    failBackend = true;
    push({ event: "observer.disconnected", data: { reason: "herdr-core request timed out after 5000 ms (terminal.list)" } });
    await vi.waitFor(() => expect(connectivityNotices(events)).toHaveLength(1), { interval: 5 });

    const first = connectivityNotices(events)[0]!;
    expect(first.title).toBe("Disconnected from herdr-core");
    expect(first.description).toBe("Request timed out. Reconnecting automatically; input is paused until restored.");
    expect(first.dismissed).toBeUndefined();

    // Additional failed reconciles do not pile up duplicate notices.
    await session.live.reconcile();
    await session.live.reconcile();
    expect(connectivityNotices(events)).toHaveLength(1);

    // Reconnect dismisses the active notice once.
    failBackend = false;
    await session.live.reconcile();
    expect(session.state.connected).toBe(true);
    expect(connectivityNotices(events)).toHaveLength(2);
    expect(connectivityNotices(events)[1]).toMatchObject({
      id: "connectivity",
      title: "Disconnected from herdr-core",
      dismissed: true,
    });

    // A quick flap with no chat activity does not stack a second warning card.
    failBackend = true;
    await session.live.reconcile();
    await new Promise((r) => setTimeout(r, 60));
    expect(connectivityNotices(events)).toHaveLength(2);

    // After recovering and receiving new timeline activity, a subsequent sustained outage notifies once.
    failBackend = false;
    store.append({ id: "u2", kind: "user", text: "still there?" });
    await session.live.reconcile();
    failBackend = true;
    await session.live.reconcile();
    await vi.waitFor(() => expect(connectivityNotices(events)).toHaveLength(3), { interval: 5 });
    expect(connectivityNotices(events)[2]!.dismissed).toBeUndefined();
  });

  it("cancels a pending grace timer when the session freezes before notice emission", async () => {
    const { session, events, push } = await openSession({
      overrides: { connectivityNoticeDelayMs: 250 },
    });
    push({ event: "observer.disconnected", data: { reason: "socket closed" } });
    await vi.waitFor(() => expect(session.state.connected).toBe(false), { interval: 5 });
    session.freeze("Fake agent unavailable", "The bound agent is no longer present.");
    await new Promise((r) => setTimeout(r, 300));
    expect(connectivityNotices(events)).toEqual([]);
  });

  it("dismisses an active connectivity notice when the session freezes", async () => {
    const { session, events, push } = await openSession({
      overrides: { connectivityNoticeDelayMs: 20 },
    });
    push({ event: "observer.disconnected", data: { reason: "socket closed" } });
    await vi.waitFor(() => expect(connectivityNotices(events)).toHaveLength(1), { interval: 5 });
    session.freeze("Fake agent unavailable", "The bound agent is no longer present.");
    expect(connectivityNotices(events)).toMatchObject([
      { id: "connectivity", title: "Disconnected from herdr-core" },
      { id: "connectivity", title: "Disconnected from herdr-core", dismissed: true },
    ]);
  });

  it("proactively fails an in-flight turn after 60s of continuous disconnect via LiveSession's timer without reconnecting", async () => {
    vi.useFakeTimers();
    const agent = makeAgent();
    let hangList = false;
    const listGate = Promise.withResolvers<void>();
    const { session, events, push } = await openSession({
      agent,
      overrides: {
        listAgents: async () => {
          if (hangList) await listGate.promise;
          return [agent];
        },
      },
    });
    const turnEvents = () => events.filter((e) => e.type === "session.turn");

    // Start an in-flight turn, then permanently lose connectivity with listAgents hung so only LiveSession's timer can fire.
    agent.agent_status = "working";
    await session.live.reconcile();
    expect(turnEvents().map((e) => e.state)).toEqual(["started"]);

    hangList = true;
    push({ event: "observer.disconnected", data: { reason: "herdr-core subscription socket closed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.connected).toBe(false);

    // At 5s: connectivity notice fires, turn remains active.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connectivityNotices(events)).toHaveLength(1);
    expect(turnEvents().map((e) => e.state)).toEqual(["started"]);

    // At 59s: still not failed.
    await vi.advanceTimersByTimeAsync(54_000);
    expect(turnEvents().map((e) => e.state)).toEqual(["started"]);

    // At 60s (and past 61s): LiveSession's connectivity timer fires and proactively fails the turn without reconnecting.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(turnEvents()).toMatchObject([
      { state: "started" },
      { state: "failed", error: { message: expect.stringContaining("could not reconcile the in-flight turn") } },
    ]);
    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.connected).toBe(false);

    // If the backend eventually recovers later, the connectivity notice is dismissed without emitting a duplicate turn failure.
    hangList = false;
    agent.agent_status = "idle";
    listGate.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(session.state.connected).toBe(true);
    expect(turnEvents()).toHaveLength(2);
    expect(connectivityNotices(events)).toMatchObject([
      { id: "connectivity", title: "Disconnected from herdr-core" },
      { id: "connectivity", title: "Disconnected from herdr-core", dismissed: true },
    ]);
  });

  it("proactively fails an in-flight turn after 60s when backend polls keep throwing and does not double-fail on later reconnect", async () => {
    vi.useFakeTimers();
    const agent = makeAgent();
    let failBackend = false;
    const { session, events } = await openSession({
      agent,
      overrides: {
        listAgents: async () => {
          if (failBackend) throw new Error("connect ECONNREFUSED /tmp/default.sock");
          return [agent];
        },
      },
    });
    const turnEvents = () => events.filter((e) => e.type === "session.turn");

    agent.agent_status = "working";
    await session.live.reconcile();
    expect(turnEvents().map((e) => e.state)).toEqual(["started"]);

    failBackend = true;
    await session.live.reconcile();
    expect(session.state.connected).toBe(false);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(connectivityNotices(events)).toHaveLength(1);
    expect(turnEvents().map((e) => e.state)).toEqual(["started"]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(turnEvents().map((e) => e.state)).toEqual(["started", "failed"]);
    expect(session.state.tracker.activeTurn).toBeNull();

    // Backend stays down longer, then recovers: still only one failure and one dismissal.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(turnEvents()).toHaveLength(2);

    failBackend = false;
    agent.agent_status = "idle";
    await session.live.reconcile();
    expect(session.state.connected).toBe(true);
    expect(turnEvents()).toHaveLength(2);
    expect(connectivityNotices(events)).toMatchObject([
      { id: "connectivity", title: "Disconnected from herdr-core" },
      { id: "connectivity", title: "Disconnected from herdr-core", dismissed: true },
    ]);
  });

  it("does not fail a turn that a reconcile starts when it reconnects after an outage longer than the give-up window", async () => {
    vi.useFakeTimers();
    const agent = makeAgent();
    let failBackend = false;
    const { session, events } = await openSession({
      agent,
      overrides: {
        listAgents: async () => {
          if (failBackend) throw new Error("connect ECONNREFUSED /tmp/default.sock");
          return [agent];
        },
      },
    });
    const turnEvents = () => events.filter((e) => e.type === "session.turn");

    failBackend = true;
    await session.live.reconcile();
    expect(session.state.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(turnEvents()).toEqual([]);

    // The backend comes back with the agent busy: the reconcile starts a fresh terminal turn, which is not stale.
    failBackend = false;
    agent.agent_status = "working";
    await session.live.reconcile();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.connected).toBe(true);
    expect(turnEvents().map((e) => e.state)).toEqual(["started"]);
    expect(session.state.tracker.isActive).toBe(true);
  });
});

describe("composite backend session scoping", () => {
  function mockBackend(handlers: {
    request?: (method: string, params?: object) => Promise<unknown>;
    subscribe?: () => BackendSubscription;
  }): PaneBackendClient {
    const req = handlers.request ?? (async () => ({ type: "ok" }));
    return {
      request: mockBackendRequest((method, params) => req(method, params)),
      ping: async () => ({ type: "pong", version: "1.0.0", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      subscribe: handlers.subscribe ?? (() => ({ [Symbol.asyncIterator]: async function* () {}, close() {} })),
    };
  }

  it("scopes pane subscriptions to the owning backend so an unrelated flapping backend never emits observer.disconnected", async () => {
    const hcStream = controlledStream();
    const rexSubscribe = vi.fn(() => {
      const s = controlledStream();
      s.push({ event: "observer.connected", data: undefined });
      s.push({ event: "observer.disconnected", data: { reason: "spawn rex ENOENT" } });
      return s.subscription;
    });
    const tmuxSubscribe = vi.fn(() => controlledStream().subscription);

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({ subscribe: () => hcStream.subscription }),
      rex: mockBackend({ subscribe: rexSubscribe }),
      tmux: mockBackend({ subscribe: tmuxSubscribe }),
    });

    const sub = composite.subscribe([
      { type: "pane.agent_status_changed", pane_id: "hc:t1n" },
      { type: "pane.updated" },
      { type: "pane.moved" },
      { type: "pane.agent_detected" },
    ]);

    expect(rexSubscribe).not.toHaveBeenCalled();
    expect(tmuxSubscribe).not.toHaveBeenCalled();

    hcStream.push({ event: "observer.connected", data: undefined });
    const iter = sub[Symbol.asyncIterator]();
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });
    sub.close();
  });

  it("routes terminal-scoped agent.list strictly to the owning backend instead of returning another backend's empty list", async () => {
    const hcRequest = vi.fn(async () => {
      throw new Error("herdr-core request timed out after 5000 ms (terminal.list)");
    });
    const tmuxRequest = vi.fn(async () => ({ type: "agent_list", agents: [] }));

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({ request: hcRequest }),
      tmux: mockBackend({ request: tmuxRequest }),
    });

    // Global listing degrades gracefully to tmux.
    const globalList = await listPaneTargets((m, p, o) => composite.request(m, p, o));
    expect(globalList).toEqual([]);
    expect(tmuxRequest).toHaveBeenCalledTimes(1);

    // Terminal-scoped validation listing must throw when herdr-core is unreachable (never falsely freeze the chat).
    await expect(
      listPaneTargets((m, p, o) => composite.request(m, p, o), { terminalId: "hc:t1n" }),
    ).rejects.toThrow(/timed out/);
    expect(tmuxRequest).toHaveBeenCalledTimes(1);
  });

  it("answers a terminal-scoped agent.list for a disabled backend with an empty list (freeze), and passes terminal_id through", async () => {
    const composite = createCompositeBackend({
      mode: "tmux",
      herdrCore: mockBackend({ request: async () => { throw new Error("must not be asked"); } }),
      tmux: mockBackend({ request: async () => ({ type: "agent_list", agents: [] }) }),
    });
    await expect(
      listPaneTargets((m, p, o) => composite.request(m, p, o), { terminalId: "hc:t1n" }),
    ).resolves.toEqual([]);

    const rexRequest = vi.fn(async (_method: string, _params?: object) => ({ type: "agent_list", agents: [] }));
    const rexOnly = createCompositeBackend({ mode: "auto", rex: mockBackend({ request: rexRequest }) });
    await listPaneTargets((m, p, o) => rexOnly.request(m, p, o), { terminalId: "rex:yue@host/block:b-1" });
    expect(rexRequest).toHaveBeenCalledWith("agent.list", { terminal_id: "rex:yue@host/block:b-1" });
  });

  it("deduplicates a terminal-scoped agent.list against higher-priority backends, as the overview does", async () => {
    const shared = makeAgent({ terminal_id: "hc:t1n", pane_id: "hc:t1n" });
    const dup = makeAgent({ terminal_id: "tmux:%1", pane_id: "tmux:%1" });
    const processOf = (paneId: string) => ({
      type: "pane_process_info",
      process_info: { pane_id: paneId, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [] },
    });
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({ request: async (method, params) =>
        method === "agent.list" ? { type: "agent_list", agents: [shared] } : processOf(String((params as { pane_id: string }).pane_id)) }),
      tmux: mockBackend({ request: async (method, params) =>
        method === "agent.list" ? { type: "agent_list", agents: [dup] } : processOf(String((params as { pane_id: string }).pane_id)) }),
    });
    const agents = await listPaneTargets((m, p, o) => composite.request(m, p, o), { terminalId: "tmux:%1" });
    expect(agents.map((a) => a.terminal_id)).toEqual(["hc:t1n"]);
  });

  it("preserves disconnect reason in mergeSubscriptions when all global streams disconnect", async () => {
    const s1 = controlledStream();
    const s2 = controlledStream();
    const merged = mergeSubscriptions([s1.subscription, s2.subscription]);
    const iter = merged[Symbol.asyncIterator]();

    s1.push({ event: "observer.connected", data: undefined });
    await expect(iter.next()).resolves.toEqual({ done: false, value: { event: "observer.connected", data: undefined } });

    s1.push({ event: "observer.disconnected", data: { reason: "socket closed" } });
    await expect(iter.next()).resolves.toEqual({
      done: false,
      value: { event: "observer.disconnected", data: { reason: "socket closed" } },
    });
    merged.close();
  });
});
