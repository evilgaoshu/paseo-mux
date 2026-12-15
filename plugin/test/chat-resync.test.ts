import { describe, expect, it, vi } from "vitest";
import { muxChatResyncRpc } from "../shared/rpc.js";
import type { OpenSessions } from "../server/bound-sessions.js";
import type { ManagementContext } from "../server/rpc-context.js";
import { createReconnector, registerChatResyncRpc } from "../server/rpc-reconnect.js";
import { registerManagementRpcs } from "../server/rpc.js";

type ResyncHandler = (
  input: { agentId: string },
  context: { paseo: unknown },
) => Promise<unknown>;

interface FakeLiveResyncResult {
  readonly status: "idle" | "busy" | "unknown" | "readonly";
  readonly reason: string;
  readonly hasPendingApproval: boolean;
  readonly activeTurn: string | null;
}

interface FakeSession {
  state: { outcome: "active" | "readonly" };
  live: {
    resync: ReturnType<typeof vi.fn<() => Promise<FakeLiveResyncResult>>>;
    clearPaseoErrorIfIdle: ReturnType<typeof vi.fn<() => boolean>>;
  };
}

function makeFakeSession(
  outcome: "active" | "readonly" = "active",
  resyncResult: FakeLiveResyncResult = {
    status: "idle",
    reason: "idle",
    hasPendingApproval: false,
    activeTurn: null,
  },
  clearResult = true,
): FakeSession {
  return {
    state: { outcome },
    live: {
      resync: vi.fn(async () => resyncResult),
      clearPaseoErrorIfIdle: vi.fn(() => clearResult),
    },
  };
}

function setupResyncRpc(options: {
  sessionsByAgent?: Record<string, FakeSession[]>;
  stopped?: () => boolean;
} = {}) {
  const handlers = new Map<string, ResyncHandler>();
  const server = {
    handle: (contract: { name: string }, handler: unknown) => {
      handlers.set(contract.name, handler as ResyncHandler);
    },
  };
  const notifyOverviewDirty = vi.fn();
  const openSessions = {
    byAgentId: vi.fn((agentId: string) => options.sessionsByAgent?.[agentId] ?? []),
  } as unknown as OpenSessions;
  const isStopped = options.stopped ?? (() => false);
  const deps = { openSessions } as ManagementContext["deps"];
  const ctx = {
    deps,
    reconnects: createReconnector({ deps, now: () => 0, isStopped }),
    notifyOverviewDirty,
  } as unknown as ManagementContext;

  registerChatResyncRpc(server as never, ctx, { isStopped });

  const invoke = async (agentId: string, paseo: unknown = {}) => {
    const handler = handlers.get(muxChatResyncRpc.name);
    expect(handler, "mux.chat.resync handler should be registered").toBeTypeOf("function");
    const raw = await handler!({ agentId }, { paseo });
    return muxChatResyncRpc.output.parse(raw);
  };

  return { invoke, notifyOverviewDirty, openSessions };
}

describe("mux.chat.resync RPC", () => {
  it("returns stopped immediately when the plugin is stopping", async () => {
    const session = makeFakeSession("active");
    const { invoke, notifyOverviewDirty } = setupResyncRpc({
      sessionsByAgent: { "agent-1": [session] },
      stopped: () => true,
    });

    const result = await invoke("agent-1");
    expect(result).toEqual({ synced: false, status: "stopped", reason: "stopped" });
    expect(session.live.resync).not.toHaveBeenCalled();
    expect(session.live.clearPaseoErrorIfIdle).not.toHaveBeenCalled();
    expect(notifyOverviewDirty).not.toHaveBeenCalled();
  });

  it("returns disconnected when no open session exists for agentId", async () => {
    const { invoke, notifyOverviewDirty } = setupResyncRpc({ sessionsByAgent: {} });

    const result = await invoke("agent-missing");
    expect(result).toEqual({ synced: false, status: "disconnected", reason: "not_connected" });
    expect(notifyOverviewDirty).not.toHaveBeenCalled();
  });

  it("returns readonly when all open sessions for agentId are readonly", async () => {
    const readonlySession = makeFakeSession("readonly");
    const { invoke, notifyOverviewDirty } = setupResyncRpc({
      sessionsByAgent: { "agent-ro": [readonlySession] },
    });

    const result = await invoke("agent-ro");
    expect(result).toEqual({ synced: false, status: "readonly", reason: "session_readonly" });
    expect(readonlySession.live.resync).not.toHaveBeenCalled();
    expect(notifyOverviewDirty).not.toHaveBeenCalled();
  });

  it("picks the active session when a readonly session also exists and returns readonly if resync freezes", async () => {
    const readonlySession = makeFakeSession("readonly");
    const activeSession = makeFakeSession("active", {
      status: "readonly",
      reason: "session_readonly",
      hasPendingApproval: false,
      activeTurn: null,
    });
    const { invoke, notifyOverviewDirty } = setupResyncRpc({
      sessionsByAgent: { "agent-mix": [readonlySession, activeSession] },
    });

    const result = await invoke("agent-mix");
    expect(result).toEqual({ synced: false, status: "readonly", reason: "session_readonly" });
    expect(readonlySession.live.resync).not.toHaveBeenCalled();
    expect(activeSession.live.resync).toHaveBeenCalledTimes(1);
    expect(activeSession.live.clearPaseoErrorIfIdle).not.toHaveBeenCalled();
    expect(notifyOverviewDirty).not.toHaveBeenCalled();
  });

  it("idle clears Paseo error status when Paseo reports error (or refresh is unavailable) and marks overview dirty", async () => {
    const session = makeFakeSession("active", {
      status: "idle",
      reason: "idle",
      hasPendingApproval: false,
      activeTurn: null,
    });
    const { invoke, notifyOverviewDirty } = setupResyncRpc({
      sessionsByAgent: { "agent-err": [session] },
    });

    const refresh = vi.fn(async () => ({ agent: { id: "agent-err", status: "error" }, project: null }));
    const result = await invoke("agent-err", { agents: { ref: () => ({ refresh }) } });
    expect(result).toEqual({ synced: true, status: "idle", reason: "idle", errorCleared: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(session.live.clearPaseoErrorIfIdle).toHaveBeenCalledTimes(1);
    expect(notifyOverviewDirty).toHaveBeenCalledTimes(1);

    // Also clears safely when paseo.agents.ref is unavailable or refresh rejects.
    const fallbackResult = await invoke("agent-err", {});
    expect(fallbackResult).toEqual({ synced: true, status: "idle", reason: "idle", errorCleared: true });
    expect(session.live.clearPaseoErrorIfIdle).toHaveBeenCalledTimes(2);

    const rejectingRefresh = vi.fn(async () => { throw new Error("offline"); });
    const catchResult = await invoke("agent-err", { agents: { ref: () => ({ refresh: rejectingRefresh }) } });
    expect(catchResult).toEqual({ synced: true, status: "idle", reason: "idle", errorCleared: true });
    expect(session.live.clearPaseoErrorIfIdle).toHaveBeenCalledTimes(3);
  });

  it("idle does NOT emit synthetic cancel when Paseo agent is already idle or when an approval/turn is active", async () => {
    const idleSession = makeFakeSession("active", {
      status: "idle",
      reason: "idle",
      hasPendingApproval: false,
      activeTurn: null,
    });
    const pendingApprovalSession = makeFakeSession("active", {
      status: "idle",
      reason: "idle",
      hasPendingApproval: true,
      activeTurn: null,
    });
    const { invoke, notifyOverviewDirty } = setupResyncRpc({
      sessionsByAgent: {
        "agent-idle": [idleSession],
        "agent-approval": [pendingApprovalSession],
      },
    });

    const idleRefresh = vi.fn(async () => ({ agent: { id: "agent-idle", status: "idle" }, project: null }));
    const res1 = await invoke("agent-idle", { agents: { ref: () => ({ refresh: idleRefresh }) } });
    expect(res1).toEqual({ synced: true, status: "idle", reason: "idle", errorCleared: false });
    expect(idleSession.live.clearPaseoErrorIfIdle).not.toHaveBeenCalled();
    expect(notifyOverviewDirty).toHaveBeenCalledTimes(1);

    const errRefresh = vi.fn(async () => ({ agent: { id: "agent-approval", status: "error" }, project: null }));
    const res2 = await invoke("agent-approval", { agents: { ref: () => ({ refresh: errRefresh }) } });
    expect(res2).toEqual({ synced: true, status: "idle", reason: "idle", errorCleared: false });
    expect(pendingApprovalSession.live.clearPaseoErrorIfIdle).not.toHaveBeenCalled();
  });

  it("busy reports synced with errorCleared: true and marks overview dirty without calling clearPaseoErrorIfIdle", async () => {
    const session = makeFakeSession("active", {
      status: "busy",
      reason: "status_working",
      hasPendingApproval: false,
      activeTurn: "term-1",
    });
    const { invoke, notifyOverviewDirty } = setupResyncRpc({
      sessionsByAgent: { "agent-busy": [session] },
    });

    const result = await invoke("agent-busy");
    expect(result).toEqual({
      synced: true,
      status: "busy",
      reason: "status_working",
      errorCleared: true,
    });
    expect(session.live.clearPaseoErrorIfIdle).not.toHaveBeenCalled();
    expect(notifyOverviewDirty).toHaveBeenCalledTimes(1);
  });

  it("unknown NEVER clears Paseo error and NEVER reports idle", async () => {
    const validationFailed = makeFakeSession("active", {
      status: "unknown",
      reason: "validation_failed",
      hasPendingApproval: false,
      activeTurn: null,
    });
    const unreadable = makeFakeSession("active", {
      status: "unknown",
      reason: "transcript_unreadable",
      hasPendingApproval: false,
      activeTurn: null,
    });
    const { invoke, notifyOverviewDirty } = setupResyncRpc({
      sessionsByAgent: {
        "agent-vf": [validationFailed],
        "agent-unr": [unreadable],
      },
    });

    const resVf = await invoke("agent-vf", {
      agents: { ref: () => ({ refresh: async () => ({ agent: { status: "error" } }) }) },
    });
    expect(resVf).toEqual({
      synced: false,
      status: "unknown",
      reason: "validation_failed",
      errorCleared: false,
    });
    expect(validationFailed.live.clearPaseoErrorIfIdle).not.toHaveBeenCalled();

    const resUnr = await invoke("agent-unr", {
      agents: { ref: () => ({ refresh: async () => ({ agent: { status: "error" } }) }) },
    });
    expect(resUnr).toEqual({
      synced: true,
      status: "unknown",
      reason: "transcript_unreadable",
      errorCleared: false,
    });
    expect(unreadable.live.clearPaseoErrorIfIdle).not.toHaveBeenCalled();
    expect(notifyOverviewDirty).not.toHaveBeenCalled();
  });

  it("is wired into registerManagementRpcs and respects plugin stop()", async () => {
    const handlers = new Map<string, ResyncHandler>();
    const server = {
      handle: (contract: { name: string }, handler: unknown) => {
        handlers.set(contract.name, handler as ResyncHandler);
      },
    };
    const session = makeFakeSession("active", {
      status: "idle",
      reason: "idle",
      hasPendingApproval: false,
      activeTurn: null,
    });
    const openSessions = {
      byAgentId: (id: string) => (id === "wired-1" ? [session] : []),
      hasActive: () => false,
      activeForTerminal: () => [],
    } as unknown as OpenSessions;

    const stop = registerManagementRpcs(server as never, {
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [],
      openSessions,
    });

    const handler = handlers.get(muxChatResyncRpc.name);
    expect(handler).toBeTypeOf("function");

    const beforeStop = muxChatResyncRpc.output.parse(await handler!({ agentId: "wired-1" }, { paseo: {} }));
    expect(beforeStop).toEqual({ synced: true, status: "idle", reason: "idle", errorCleared: true });

    stop();

    const afterStop = muxChatResyncRpc.output.parse(await handler!({ agentId: "wired-1" }, { paseo: {} }));
    expect(afterStop).toEqual({ synced: false, status: "stopped", reason: "stopped" });
  });
});
