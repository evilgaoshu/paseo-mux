import { afterEach, describe, expect, it, vi } from "vitest";
import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "../shared/contracts.js";
import { muxChatCurrentOpenRpc, muxChatCurrentRpc, type CurrentChatOpenOutput, type CurrentChatOutput } from "../shared/current-chat.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { InputValidationFreezeError } from "../server/backend/types.js";
import { bindingOf, persistenceOf, type Binding } from "../server/binding.js";
import { BoundSessions, OpenSessions } from "../server/bound-sessions.js";
import { createResolver } from "../server/harness/resolve.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";
import { registerSocketRpcs } from "./support/socket-backend.js";

const PANE = "tmux:%0";
const OLD = "chat-old";
const READ_METHODS = new Set(["ping", "agent.list", "pane.process_info"]);

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
});

const session = (value: string, agent = FAKE_HARNESS_ID) => ({ source: `tmux:${agent}`, agent, kind: "id" as const, value });

function liveAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: PANE, pane_id: PANE, agent: FAKE_HARNESS_ID, name: "pane", cwd: "/work", foreground_cwd: "/work",
    title: null, terminal_title: null, terminal_title_stripped: null, display_agent: null, agent_status: "idle",
    screen_detection_skipped: false, state_labels: {}, tokens: {}, agent_session: session("s-new"),
    workspace_id: "tmux:w", tab_id: "tmux:@0", focused: true, launch_pending: false, interactive_ready: true,
    state_change_seq: 1, completion_seq: null, revision: 1,
    ...overrides,
  };
}

function processInfo(overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
  return {
    pane_id: PANE, shell_pid: 400, foreground_process_group_id: 501, tty: "/dev/pts/7",
    foreground_processes: [{ pid: 501, name: FAKE_HARNESS_ID }],
    ...overrides,
  };
}

/** The binding the read-only chat froze with: another session and process than the pane runs now. */
function oldBinding(adapter: HarnessAdapter): Binding {
  return {
    ...bindingOf(liveAgent({ agent_session: session("s-old") }), adapter),
    occupant: { pid: 500, tty: "/dev/pts/7", instanceId: "old-instance" },
  };
}

function openSession(agentId: string, binding: Binding, outcome: "active" | "readonly", reconcile = vi.fn(async () => {})) {
  return { isAborted: false, paseoAgentId: agentId, state: { outcome, binding, process: processInfo(), connected: true }, live: { reconcile } };
}

function chatEntry(id: string, binding: Binding, outcome: "active" | "readonly") {
  const persistence = persistenceOf(binding);
  return {
    id, provider: `mux-${FAKE_HARNESS_ID}`, title: id, cwd: binding.cwd, archivedAt: null as string | null,
    updatedAt: "2026-12-14T06:00:00.000Z", lastUserMessageAt: null,
    persistence: { sessionId: `plugin:${JSON.stringify(persistence)}`, metadata: { pluginProviderPersistence: persistence } },
    metadata: {
      [MUX_METADATA_KEY]: {
        version: MUX_METADATA_VERSION, backend: "tmux", terminalId: binding.terminalId, paneId: binding.terminalId,
        workspaceId: "tmux:w", harness: FAKE_HARNESS_ID, outcome, sessionRef: binding.sessionRef,
      },
    },
  };
}

function setup(options: { adapter?: HarnessAdapter; enabled?: boolean } = {}) {
  const adapter = options.adapter ?? makeFakeAdapter();
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const openSessions = new OpenSessions();
  const boundSessions = new BoundSessions();
  const flushHistory = vi.spyOn(boundSessions, "flushHistory");
  const frozen = openSession(OLD, oldBinding(adapter), "readonly");
  openSessions.add(frozen as never);

  // What the backend and Paseo answer; tests change it between calls, as a terminal would.
  const world = {
    agents: [liveAgent()] as AgentInfo[] | Error,
    process: processInfo() as PaneProcessInfo | Error,
    chats: [] as Array<ReturnType<typeof chatEntry>> | Error,
  };
  const answer = <T,>(value: T | Error): T => {
    if (value instanceof Error) throw value;
    return value;
  };
  const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    if (method === "ping") return { type: "pong", version: "0.9.5", protocol: 1 };
    if (method === "agent.list") return { type: "agent_list", agents: answer(world.agents) };
    if (method === "pane.process_info") return { type: "pane_process_info", process_info: answer(world.process) };
    throw new Error(`unexpected backend call ${method}`);
  });

  let created = 0;
  const create = vi.fn(async (_input: unknown) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const id = `chat-new-${++created}`;
    openSessions.add(openSession(id, bindingOf(liveAgent(), adapter), "active") as never);
    return { id };
  });
  const paseo = {
    workspaces: { open: vi.fn(async () => ({ agents: { create } })) },
    agents: {
      list: vi.fn(async () => ({
        entries: answer(world.chats).map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null },
      })),
      ref: vi.fn((id: string) => ({
        refresh: async () => {
          const agent = answer(world.chats).find((chat) => chat.id === id);
          return agent ? { agent } : null;
        },
      })),
    },
  };
  stops.push(registerSocketRpcs(
    { handle: ((contract: { name: string }, fn: never) => { handlers.set(contract.name, fn); }) as never },
    {
      socketPath: "/tmp/mux-current-chat-test.sock",
      readSettings: async () => ({ piEnabled: true, enabled: () => options.enabled ?? true }),
      connect: async () => ({ version: "0.9.5" }),
      request: mockBackendRequest(request),
      harnesses: [adapter],
      resolver: createResolver([adapter]),
      openSessions,
      boundSessions,
    },
  ));
  const check = (agentId = OLD) => handlers.get(muxChatCurrentRpc.name)!({ agentId }, { paseo }) as Promise<CurrentChatOutput>;
  const open = (agentId = OLD) => handlers.get(muxChatCurrentOpenRpc.name)!({ agentId }, { paseo }) as Promise<CurrentChatOpenOutput>;
  /** Nothing but reads ever reached the backend, so no byte reached the terminal. */
  const expectNoWrites = () => {
    expect(request.mock.calls.map(([method]) => method).filter((method) => !READ_METHODS.has(method))).toEqual([]);
  };
  return { adapter, world, openSessions, frozen, request, paseo, create, flushHistory, check, open, expectNoWrites };
}

describe("continuing from a read-only chat (#585)", () => {
  it("offers the agent now in the pane and attaches a new chat to it, leaving the old one read-only", async () => {
    const t = setup();
    const before = structuredClone(t.frozen.state);

    expect(await t.check()).toEqual({ harness: "Fake", reason: null });
    expect(t.create).not.toHaveBeenCalled();

    expect(await t.open()).toEqual({ agentId: "chat-new-1", reason: null });
    expect(t.paseo.workspaces.open).toHaveBeenCalledExactlyOnceWith("/work");
    // Only the pane is named: no pid, process instance or session of the old chat reaches the new one.
    expect(t.create).toHaveBeenCalledExactlyOnceWith({
      title: expect.any(String),
      config: { provider: `mux-${FAKE_HARNESS_ID}/native-default`, options: { [MUX_BIND_OPTION]: { terminalId: PANE, paneId: PANE } } },
    });
    expect(t.flushHistory).toHaveBeenCalledWith(PANE);
    expect(t.frozen.state).toEqual(before);
    expect(t.frozen.live.reconcile).not.toHaveBeenCalled();
    t.expectNoWrites();
  });

  it("reads the foreground process uncached", async () => {
    const t = setup();
    await t.check();
    const reads = t.request.mock.calls.filter(([method]) => method === "pane.process_info");
    expect(reads).toHaveLength(1);
    expect(reads[0]![1]).not.toHaveProperty("cached");
  });

  const refusals: Array<[string, "unavailable" | "unknown", (t: ReturnType<typeof setup>) => void]> = [
    ["the pane is closed", "unavailable", (t) => { t.world.agents = []; }],
    ["the pane runs no agent", "unavailable", (t) => { t.world.agents = [liveAgent({ agent: null, agent_session: null })]; }],
    ["no adapter knows the agent", "unavailable", (t) => { t.world.agents = [liveAgent({ agent: "stranger" })]; }],
    ["the foreground is gone", "unavailable", (t) => { t.world.process = processInfo({ foreground_process_group_id: null, foreground_processes: [] }); }],
    ["the foreground is not the agent", "unavailable", (t) => { vi.spyOn(t.adapter, "isOccupant").mockReturnValue(false); }],
    ["the id now names a pane on another TTY", "unavailable", (t) => { t.world.process = processInfo({ tty: "/dev/pts/8" }); }],
    ["the id now names a pane with another shell", "unavailable", (t) => { t.world.process = processInfo({ shell_pid: 900 }); }],
    ["a new chat would freeze on validation", "unavailable", (t) => {
      vi.spyOn(t.adapter, "inspectInput").mockRejectedValue(new InputValidationFreezeError("companion_incompatible", "Input companion unavailable", "outdated"));
    }],
    ["the session has no readable history location", "unavailable", (t) => { vi.spyOn(t.adapter, "resolveTranscript").mockResolvedValue(null); }],
    ["the backend does not answer", "unknown", (t) => { t.world.agents = new Error("timeout"); }],
    ["the pane is only known from an old snapshot", "unknown", (t) => { t.world.agents = [liveAgent({ stale: true })]; }],
    ["the session can't be read", "unknown", (t) => { t.world.agents = [liveAgent({ agent_session: null, agent_session_unreadable: true })]; }],
    ["the process can't be read", "unknown", (t) => { t.world.process = new Error("timeout"); }],
    ["the foreground is unknown", "unknown", (t) => { t.world.process = processInfo({ foreground_process_group_id: null, foreground_unknown: true }); }],
    ["another pane answers", "unknown", (t) => { t.world.process = processInfo({ pane_id: "tmux:%9" }); }],
    ["the input check times out", "unknown", (t) => { vi.spyOn(t.adapter, "inspectInput").mockRejectedValue(new Error("timeout")); }],
    ["the process changes during the check", "unknown", (t) => {
      vi.spyOn(t.adapter, "inspectInput").mockResolvedValue({ pid: 777, instanceId: "x" });
    }],
  ];
  it.each(refusals)("offers and opens nothing when %s (%s)", async (_label, reason, arrange) => {
    const t = setup();
    arrange(t);
    expect(await t.check()).toEqual({ harness: null, reason });
    expect(await t.open()).toEqual({ agentId: null, reason });
    expect(t.create).not.toHaveBeenCalled();
    t.expectNoWrites();
  });

  it("offers nothing for a disabled provider, a remote pane, or a chat that is still active", async () => {
    const disabled = setup({ enabled: false });
    expect(await disabled.check()).toEqual({ harness: null, reason: "unavailable" });

    const remote = setup();
    remote.frozen.state.binding = { ...remote.frozen.state.binding, terminalId: "hc:box/t1" };
    expect(await remote.open()).toEqual({ agentId: null, reason: "unavailable" });
    expect(remote.request).not.toHaveBeenCalled();

    const active = setup();
    active.openSessions.add(openSession(OLD, oldBinding(active.adapter), "active") as never);
    expect(await active.open()).toEqual({ agentId: null, reason: "not_readonly" });
    expect(active.create).not.toHaveBeenCalled();
  });

  it("resolves the pane again on click instead of trusting the earlier offer", async () => {
    const t = setup();
    expect((await t.check()).harness).toBe("Fake");
    t.world.agents = [];
    expect(await t.open()).toEqual({ agentId: null, reason: "unavailable" });
    expect(t.create).not.toHaveBeenCalled();
  });

  it("creates one chat for repeated clicks, at the same time or later, from any read-only chat of the pane", async () => {
    const t = setup();
    t.openSessions.add(openSession("chat-older", oldBinding(t.adapter), "readonly") as never);
    const results = await Promise.all([t.open(), t.open(), t.open("chat-older")]);
    expect(results.map((result) => result.agentId)).toEqual(["chat-new-1", "chat-new-1", "chat-new-1"]);
    expect((await t.open()).agentId).toBe("chat-new-1");
    expect(t.create).toHaveBeenCalledTimes(1);
  });

  it("can be tried again after creating the chat failed", async () => {
    const t = setup();
    t.create.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(t.open()).rejects.toThrow("provider unavailable");
    expect((await t.open()).agentId).toBe("chat-new-1");
  });

  it("opens the active chat on the pane, and creates one when that chat turns out to be outdated too", async () => {
    const current = setup();
    current.openSessions.add(openSession("chat-current", bindingOf(liveAgent(), current.adapter), "active") as never);
    expect((await current.open()).agentId).toBe("chat-current");
    expect(current.create).not.toHaveBeenCalled();

    const outdated = setup();
    const stale = openSession("chat-stale", oldBinding(outdated.adapter), "active", vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      stale.state.outcome = "readonly";
    }));
    outdated.openSessions.add(stale as never);
    expect((await outdated.open()).agentId).toBe("chat-new-1");
    expect(stale.live.reconcile).toHaveBeenCalledTimes(1);
  });

  it("opens a chat Paseo has not loaded yet only when it is on this session and process", async () => {
    const t = setup();
    const occupant = { pid: 501, tty: "/dev/pts/7", instanceId: "fake-instance" };
    const current = { ...bindingOf(liveAgent(), t.adapter), occupant };
    t.world.chats = [
      chatEntry(OLD, oldBinding(t.adapter), "active"),
      chatEntry("chat-frozen", current, "readonly"),
      chatEntry("chat-reused-pid", { ...current, occupant: { ...occupant, instanceId: "earlier-process" } }, "active"),
      chatEntry("chat-other-session", { ...current, sessionRef: { kind: "id", value: "s-other" } }, "active"),
    ];
    expect((await t.open()).agentId).toBe("chat-new-1");

    const known = setup();
    known.world.chats = [chatEntry("chat-unloaded", current, "active")];
    expect((await known.open()).agentId).toBe("chat-unloaded");
    expect(known.create).not.toHaveBeenCalled();
  });

  it("matches an unloaded chat by the session that only the process can name", async () => {
    const adapter = makeFakeAdapter();
    Object.assign(adapter, { sessionRefTiming: "lazy", readPidSessionRef: async () => ({ kind: "id", value: "s-new" }) });
    const t = setup({ adapter });
    t.world.agents = [liveAgent({ agent_session: null })];
    t.world.chats = [chatEntry("chat-unloaded", {
      ...bindingOf(liveAgent(), adapter), occupant: { pid: 501, tty: "/dev/pts/7", instanceId: "fake-instance" },
    }, "active")];
    expect((await t.open()).agentId).toBe("chat-unloaded");
  });

  it("creates nothing when the existing chats can't be listed", async () => {
    const t = setup();
    t.world.chats = new Error("list failed");
    await expect(t.open()).rejects.toThrow("list failed");
    expect(t.create).not.toHaveBeenCalled();
  });

  it("still works after a daemon restart, from the persisted binding of a chat that is not loaded", async () => {
    const t = setup();
    t.openSessions.delete(t.frozen as never);
    t.world.chats = [chatEntry(OLD, oldBinding(t.adapter), "readonly")];
    expect(await t.check()).toEqual({ harness: "Fake", reason: null });
    expect((await t.open()).agentId).toBe("chat-new-1");

    t.world.chats = [chatEntry(OLD, oldBinding(t.adapter), "active")];
    expect(await t.check()).toEqual({ harness: null, reason: "not_readonly" });
    t.world.chats = [{ ...chatEntry(OLD, oldBinding(t.adapter), "readonly"), archivedAt: "2026-12-14T07:00:00.000Z" }];
    expect(await t.check()).toEqual({ harness: null, reason: "unavailable" });
    t.world.chats = new Error("offline");
    expect(await t.check()).toEqual({ harness: null, reason: "unknown" });
  });
});
