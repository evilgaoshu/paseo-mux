import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { HookEventRecord } from "../server/backend/hook-events.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  createClaudeHookApprovalRuntime,
} from "../server/harness/claude/hook-approval-decision.js";
import type { HarnessAdapter, HookApprovalRuntime } from "../server/harness/types.js";
import { HookDecisionBroker } from "../server/hook-decision-broker.js";
import type {
  HookDecisionConnection,
  HookDecisionReply,
  HookWireRequest,
} from "../server/hook-decision-protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const VALID_SESSION_ID = "550e8400-e29b-41d4-a716-446655440000";
const OTHER_SESSION_ID = "660e8400-e29b-41d4-a716-446655440001";
const BASE_NOW = 1_765_611_800_000;
const PROCESS_START_MS = BASE_NOW - 100_000;
const OCCUPANT_PID = 41200;
const HOOK_CHILD_PID = 41234;
const INSTANCE_ID = `${OCCUPANT_PID}@Mon Dec 13 10:00:00 2026`;
const TERMINAL_ID = "tmux:%7";
const PASEO_AGENT_ID = "agent-claude-1";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeHookConnection implements HookDecisionConnection {
  readonly sent: HookDecisionReply[] = [];
  private _open = true;
  private _replied = false;
  private readonly closeListeners = new Set<() => void>();
  sendGate: Promise<void> | null = null;
  onSendStart: (() => void) | null = null;

  constructor(readonly nonce = "nonce-1") {}

  get isOpen(): boolean { return this._open; }
  get hasReplied(): boolean { return this._replied; }

  async send(reply: HookDecisionReply): Promise<void> {
    if (this._replied) throw new Error("Already replied");
    if (!this._open) throw new Error("Socket closed");
    this._replied = true;
    this.sent.push(reply);
    this.onSendStart?.();
    if (this.sendGate) await this.sendGate;
    this._open = false;
  }

  onClose(listener: () => void): () => void {
    if (!this._open) {
      queueMicrotask(listener);
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  destroy(): void {
    if (!this._open) return;
    this._open = false;
    for (const listener of [...this.closeListeners]) listener();
    this.closeListeners.clear();
  }
}

function makeWireRequest(overrides: Partial<HookWireRequest> = {}): HookWireRequest {
  return {
    v: 1,
    nonce: "nonce-1",
    agent: "claude",
    event: "PermissionRequest",
    pane: { tmux: "%7" },
    sessionId: VALID_SESSION_ID,
    ts: BASE_NOW - 1_000,
    pid: HOOK_CHILD_PID,
    ancestors: [HOOK_CHILD_PID, OCCUPANT_PID, 1000],
    toolName: "Bash",
    toolInput: { command: "npm test" },
    raw: {},
    ...overrides,
  };
}

function makeAgent(status: AgentInfo["agent_status"] = "blocked"): AgentInfo {
  return {
    terminal_id: TERMINAL_ID,
    pane_id: TERMINAL_ID,
    agent: "claude",
    name: "claude",
    agent_status: status,
    agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: VALID_SESSION_ID },
    workspace_id: "tmux:$1",
    tab_id: "tmux:@1",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/work",
    revision: 1,
  };
}

function makeProcInfo(): PaneProcessInfo {
  return {
    pane_id: TERMINAL_ID,
    shell_pid: 1000,
    foreground_process_group_id: OCCUPANT_PID,
    foreground_unknown: false,
    tty: "/dev/ttys001",
    foreground_processes: [
      { pid: OCCUPANT_PID, name: "claude", argv: ["claude"] },
      { pid: HOOK_CHILD_PID, name: "python3", argv: ["python3", "hook.py"] },
    ],
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

interface LifecycleRigOptions {
  confirmWindowMs?: number;
  viewerLeaseTtlMs?: number;
  viewerRecheckIntervalMs?: number;
  useViewerStore?: boolean;
  nativeInterrupt?: boolean;
}

async function createRig(opts: LifecycleRigOptions = {}) {
  const state = {
    nowMs: BASE_NOW,
    hookEvents: [] as HookEventRecord[] | null,
    instanceIdGate: null as Promise<void> | null,
    onInstanceIdRead: null as (() => void) | null,
  };
  const agent = makeAgent("blocked");
  const broker = new HookDecisionBroker({ now: () => state.nowMs });
  const openSessions = new OpenSessions();
  const unseen = new FinishedUnseenStore({
    now: () => state.nowMs,
    ...(opts.viewerLeaseTtlMs !== undefined ? { viewerLeaseTtlMs: opts.viewerLeaseTtlMs } : {}),
  });

  const runtime: HookApprovalRuntime = createClaudeHookApprovalRuntime({
    broker,
    openSessions,
    hasActiveViewer: opts.useViewerStore
      ? (tid, aid) => unseen.hasActiveViewerLease(tid, aid)
      : () => true,
    ...(opts.useViewerStore
      ? { onViewerLeaseChange: (listener) => unseen.onViewerLeaseChange(listener) }
      : {}),
    getWaitSeconds: () => DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
    now: () => state.nowMs,
    readProcessInstanceId: async () => {
      state.onInstanceIdRead?.();
      if (state.instanceIdGate) await state.instanceIdGate;
      return INSTANCE_ID;
    },
    readProcessStartTimeMs: async () => PROCESS_START_MS,
    readHookEvents: async () => state.hookEvents,
    ...(opts.confirmWindowMs !== undefined ? { confirmWindowMs: opts.confirmWindowMs } : {}),
    ...(opts.viewerRecheckIntervalMs !== undefined ? { viewerRecheckIntervalMs: opts.viewerRecheckIntervalMs } : {}),
    host: { home: "/tmp", env: {} },
  });

  const store = new FakeTranscript();
  store.set([
    { id: "u1", kind: "user", text: "run tests" },
    { id: "a1", kind: "assistant", text: "running..." },
  ]);
  const fakeBase = makeFakeAdapter(store);
  const adapter: HarnessAdapter = {
    ...claudeAdapter,
    ...runtime.approvalSupport,
    resolveTranscript: async (ref) => (ref ? { path: `/tmp/${ref.value}.jsonl`, nativeSessionKey: ref.value } : null),
    openTranscript: (locator) => fakeBase.openTranscript(locator),
    inspectInput: async (target) => ({ pid: target.pid, instanceId: INSTANCE_ID }),
    readCatalog: undefined,
    listCommands: undefined,
  };

  const events: ProviderEvent[] = [];
  const requestCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const session = new MuxHarnessSession("sess-1", bindingOf(agent, adapter), {
    adapter,
    now: () => state.nowMs,
    listAgents: async () => [structuredClone(agent)],
    capabilities: () => ({
      terminalAttach: true,
      ansiScreenRead: true,
      guardedWrite: "best-effort" as const,
      nativeInterrupt: opts.nativeInterrupt ?? false,
      closePane: true,
      processIdentity: { local: true, remote: false },
    }),
    request: mockBackendRequest(async (method, params) => {
      requestCalls.push({ method, params: params ? { ...params } : undefined });
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: makeProcInfo() };
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: TERMINAL_ID, text: "", source: "visible" } };
      if (method === "pane.send_keys") return { type: "pane_keys_sent", pane_id: TERMINAL_ID };
      if (method === "pane.interrupt") return { type: "pane_interrupted", pane_id: TERMINAL_ID, outcome: "stopped", key: "esc" };
      return { type: "agent_prompted", agent: structuredClone(agent) };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => { events.push(ProviderEventSchema.parse(event)); },
    approvalSleep: (_ms, signal) => new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); }),
  });

  await session.open({ cwd: "/work", env: { PASEO_AGENT_ID }, mcpServers: {}, settings: {}, persist: true }, "skip");
  await session.live.reconcile();
  openSessions.add(session);

  const startBlockedTurn = () => {
    agent.agent_status = "blocked";
    session.state.status = "blocked";
    session.state.tracker.observeStatus("blocked");
  };

  const cleanup = async () => {
    openSessions.delete(session);
    session.close();
    runtime.stop?.();
    await broker.stop("test_cleanup");
  };
  cleanups.push(cleanup);

  return {
    store,
    state,
    agent,
    broker,
    unseen,
    runtime,
    session,
    events,
    requestCalls,
    startBlockedTurn,
    notices: () => events.flatMap((e) => (e.type === "session.notice" ? [e.notice] : [])),
    keyCalls: () => requestCalls.filter((c) => c.method === "pane.send_keys" || c.method === "pane.interrupt"),
  };
}

describe("Claude hook Stop concurrency & confirmation-window invariants", () => {
  it("returns pending and sends zero terminal keys when Stop runs while a hook is in verifying or delivering", async () => {
    // 1. Hook in `verifying`
    const rigVerify = await createRig();
    rigVerify.startBlockedTurn();
    const connVerify = new FakeHookConnection("n-verify");
    await rigVerify.runtime.handleRequest(makeWireRequest({ nonce: connVerify.nonce }), connVerify);
    const reqIdVerify = rigVerify.broker.listPending({ paneId: TERMINAL_ID })[0]!.requestId;

    const verifyStarted = deferred();
    const verifyGate = deferred();
    rigVerify.state.onInstanceIdRead = () => verifyStarted.resolve();
    rigVerify.state.instanceIdGate = verifyGate.promise;

    const target = { pid: OCCUPANT_PID, instanceId: INSTANCE_ID, ref: { kind: "id" as const, value: VALID_SESSION_ID } };
    const ctx = { pane: rigVerify.session.observation, status: "blocked" as const };
    const allowPromise = rigVerify.runtime.approvalSupport.resolveApproval!(target, reqIdVerify, { type: "allow" }, undefined, ctx);
    await verifyStarted.promise;
    expect(rigVerify.broker.get(reqIdVerify)?.state).toBe("verifying");

    rigVerify.requestCalls.length = 0;
    const directRes = await rigVerify.runtime.approvalSupport.interruptPendingHookApprovals!(target, undefined, ctx);
    expect(directRes.type).toBe("pending");
    await rigVerify.session.interrupt("stop-while-verifying");
    expect(rigVerify.keyCalls()).toEqual([]);
    expect(rigVerify.notices().some((n) => n.id === "interrupt-pending" && n.title === "Interrupt was not sent")).toBe(true);

    verifyGate.resolve();
    expect((await allowPromise).type).toBe("resolved");
    expect(connVerify.sent).toEqual([{ action: "allow", requestId: reqIdVerify }]);

    // 2. Hook in `delivering`
    const rigDeliver = await createRig();
    rigDeliver.startBlockedTurn();
    const connDeliver = new FakeHookConnection("n-deliver");
    await rigDeliver.runtime.handleRequest(makeWireRequest({ nonce: connDeliver.nonce }), connDeliver);
    const reqIdDeliver = rigDeliver.broker.listPending({ paneId: TERMINAL_ID })[0]!.requestId;

    const sendStarted = deferred();
    const sendGate = deferred();
    connDeliver.onSendStart = () => sendStarted.resolve();
    connDeliver.sendGate = sendGate.promise;

    const denyPromise = rigDeliver.runtime.approvalSupport.resolveApproval!(
      target,
      reqIdDeliver,
      { type: "deny" },
      undefined,
      { pane: rigDeliver.session.observation, status: "blocked" },
    );
    await sendStarted.promise;
    expect(rigDeliver.broker.get(reqIdDeliver)?.state).toBe("delivering");

    rigDeliver.requestCalls.length = 0;
    await rigDeliver.session.interrupt("stop-while-delivering");
    expect(rigDeliver.keyCalls()).toEqual([]);
    expect(rigDeliver.notices().some((n) => n.id === "interrupt-pending" && n.title === "Interrupt was not sent")).toBe(true);

    sendGate.resolve();
    expect((await denyPromise).type).toBe("resolved");
  });

  it.each([false, true])(
    "handles two Stops racing on the same waiting hook with one deny+interrupt write and zero terminal keys (nativeInterrupt=%s)",
    async (nativeInterrupt) => {
      const rig = await createRig({ nativeInterrupt });
      rig.startBlockedTurn();
      const conn = new FakeHookConnection(`n-race-${String(nativeInterrupt)}`);
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      const reqId = rig.broker.listPending({ paneId: TERMINAL_ID })[0]!.requestId;

      // Hold Stop #1 in `verifying` while Stop #2 races through PromptInterruptController.
      const verifyStarted = deferred();
      const verifyGate = deferred();
      rig.state.onInstanceIdRead = () => {
        rig.state.onInstanceIdRead = null;
        verifyStarted.resolve();
      };
      rig.state.instanceIdGate = verifyGate.promise;

      rig.requestCalls.length = 0;
      const stop1 = rig.session.interrupt("stop-race-1");
      await verifyStarted.promise;
      expect(rig.broker.get(reqId)?.state).toBe("verifying");

      const stop2 = rig.session.interrupt("stop-race-2");
      await stop2;
      expect(rig.keyCalls()).toEqual([]);
      expect(rig.notices().some((n) => n.id === "interrupt-pending" && n.title === "Interrupt was not sent")).toBe(true);

      // Also verify post-loop re-check when a racing caller sees `waiting` then hits `already_resolved` on `broker.resolve`.
      const origListPending = rig.broker.listPending.bind(rig.broker);
      const fakeWaitingEntry = { ...rig.broker.get(reqId)!, state: "waiting" as const };
      vi.spyOn(rig.broker, "listPending")
        .mockReturnValueOnce([fakeWaitingEntry])
        .mockImplementation(origListPending);
      const target = { pid: OCCUPANT_PID, instanceId: INSTANCE_ID, ref: { kind: "id" as const, value: VALID_SESSION_ID } };
      const raceResult = await rig.runtime.approvalSupport.interruptPendingHookApprovals!(
        target,
        undefined,
        { pane: rig.session.observation, status: "blocked" },
      );
      expect(raceResult.type).toBe("pending");

      verifyGate.resolve();
      await stop1;

      expect(conn.sent).toEqual([
        { action: "deny", requestId: reqId, message: "Stopped by user in Paseo.", interrupt: true },
      ]);
      expect(rig.keyCalls()).toEqual([]);
    },
  );

  it("suppresses repeat Stop for the same turn after a hook interrupt write, unblocks after the window, and allows Stop on a new turn", async () => {
    const rig = await createRig({ confirmWindowMs: 15_000 });
    rig.startBlockedTurn();
    const conn = new FakeHookConnection("n-confirm");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
    const reqId = rig.broker.listPending({ paneId: TERMINAL_ID })[0]!.requestId;

    rig.requestCalls.length = 0;
    await rig.session.interrupt("stop-1");
    expect(conn.sent).toEqual([
      { action: "deny", requestId: reqId, message: "Stopped by user in Paseo.", interrupt: true },
    ]);
    expect(rig.keyCalls()).toEqual([]);

    // Stop #2 on the same active turn within the suppression window -> pending warning, ZERO keys.
    rig.state.nowMs = BASE_NOW + 5_000;
    await rig.session.interrupt("stop-2-same-turn");
    expect(rig.keyCalls()).toEqual([]);
    expect(rig.notices().some((n) => n.id === "interrupt-pending" && n.title === "Interrupt was not sent")).toBe(true);

    // Different session on same pane is NOT blocked by the prior session's pending confirmation.
    const otherTarget = { pid: OCCUPANT_PID, instanceId: INSTANCE_ID, ref: { kind: "id" as const, value: OTHER_SESSION_ID } };
    const otherRes = await rig.runtime.approvalSupport.interruptPendingHookApprovals!(
      otherTarget,
      undefined,
      { pane: rig.session.observation, status: "blocked" },
    );
    expect(otherRes).toEqual({ type: "none" });

    // Once the bounded window elapses, Stop on the same turn works normally again and falls through to Esc.
    rig.state.nowMs = BASE_NOW + 15_000;
    await rig.session.interrupt("stop-3-after-window");
    expect(rig.keyCalls().filter((c) => c.method === "pane.send_keys")).toHaveLength(1);

    // A NEW turn started shortly after the previous turn stopped MUST NOT be blocked by the prior turn's latch.
    const rigNewTurn = await createRig({ confirmWindowMs: 15_000 });
    rigNewTurn.startBlockedTurn();
    const connTurn1 = new FakeHookConnection("n-turn1");
    await rigNewTurn.runtime.handleRequest(makeWireRequest({ nonce: connTurn1.nonce }), connTurn1);
    await rigNewTurn.session.interrupt("stop-turn-1");
    const firstTurnId = rigNewTurn.session.state.tracker.activeTurn;
    expect(firstTurnId).not.toBeNull();
    expect(rigNewTurn.keyCalls()).toEqual([]);

    // Turn 1 ends (aborted), then Turn 2 begins 4 s after Stop #1 (still well inside the 15 s window).
    rigNewTurn.state.nowMs += 2_000;
    rigNewTurn.agent.agent_status = "idle";
    rigNewTurn.agent.state_change_seq = 2;
    rigNewTurn.store.append({ id: "a2", kind: "assistant", text: "[interrupted]", end: "aborted" });
    rigNewTurn.store.notify();
    await rigNewTurn.session.live.reconcile();
    expect(rigNewTurn.session.state.tracker.activeTurn).toBeNull();

    rigNewTurn.state.nowMs += 2_000;
    rigNewTurn.agent.agent_status = "working";
    rigNewTurn.agent.state_change_seq = 3;
    rigNewTurn.store.append({ id: "u2", kind: "user", text: "second long task" });
    rigNewTurn.store.notify();
    await rigNewTurn.session.live.reconcile();
    const secondTurnId = rigNewTurn.session.state.tracker.activeTurn;
    expect(secondTurnId).not.toBeNull();
    expect(secondTurnId).not.toBe(firstTurnId);

    rigNewTurn.requestCalls.length = 0;
    await rigNewTurn.session.interrupt("stop-turn-2");
    expect(rigNewTurn.keyCalls().filter((c) => c.method === "pane.send_keys")).toHaveLength(1);
  });

  it("suppresses repeat Stop for the same turn after an uncertain hook interrupt write, then unblocks after the window", async () => {
    const rig = await createRig({ confirmWindowMs: 15_000 });
    rig.startBlockedTurn();
    const conn = new FakeHookConnection("n-uncertain");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

    // Fail the socket write after it starts so the hook interrupt outcome is `uncertain`.
    const writeErr = Promise.reject(new Error("EPIPE"));
    writeErr.catch(() => {});
    conn.sendGate = writeErr;

    rig.requestCalls.length = 0;
    await rig.session.interrupt("stop-uncertain-1");
    expect(rig.keyCalls()).toEqual([]);
    expect(rig.notices().some((n) => n.id === "interrupt-failed" && n.title === "Interrupt could not be confirmed")).toBe(true);

    // Repeat Stop on the same turn within the suppression window sends ZERO terminal keys.
    rig.state.nowMs = BASE_NOW + 1_000;
    await rig.session.interrupt("stop-uncertain-2");
    expect(rig.keyCalls()).toEqual([]);
    expect(rig.notices().some((n) => n.id === "interrupt-pending" && n.title === "Interrupt was not sent")).toBe(true);

    // Once the bounded window expires, Stop is no longer suppressed.
    rig.state.nowMs = BASE_NOW + 15_000;
    await rig.session.interrupt("stop-uncertain-after-window");
    expect(rig.keyCalls().filter((c) => c.method === "pane.send_keys")).toHaveLength(1);
  });
});

describe("Claude hook disconnect & viewer-lease lifecycle cancellation", () => {
  it("immediately cancels waiting hooks with fallback (session_disconnected) when live session disconnects", async () => {
    const rig = await createRig();
    const conn = new FakeHookConnection("n-disc");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
    expect(rig.broker.stats().active).toBe(1);

    rig.session.live.noteDisconnected("backend observer closed", "observer_disconnected");

    expect(conn.sent).toEqual([{ action: "fallback", reason: "session_disconnected" }]);
    expect(rig.broker.stats().active).toBe(0);
  });

  it("cancels waiting hooks immediately when the last subscription or setViewing lease closes, but keeps waiting while another viewer remains", async () => {
    const rig = await createRig({ useViewerStore: true });

    // 1. Two subscription leases -> releasing 1 keeps waiting, releasing 2nd cancels immediately.
    const lease1 = rig.unseen.acquireViewingLease({ terminalId: TERMINAL_ID, agentId: PASEO_AGENT_ID, leaseId: "sub-1" });
    const lease2 = rig.unseen.acquireViewingLease({ terminalId: TERMINAL_ID, agentId: PASEO_AGENT_ID, leaseId: "sub-2" });
    const connSub = new FakeHookConnection("n-sub");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connSub.nonce }), connSub);
    expect(rig.broker.stats().active).toBe(1);

    lease1.release();
    expect(connSub.sent).toEqual([]);
    expect(rig.broker.stats().active).toBe(1);

    lease2.release();
    expect(connSub.sent).toEqual([{ action: "fallback", reason: "no_active_viewer" }]);
    expect(rig.broker.stats().active).toBe(0);

    // 2. Two setViewing TTL leases -> setting viewing: false for 1 keeps waiting, for 2nd cancels immediately.
    rig.unseen.setViewing({ terminalId: TERMINAL_ID, agentId: PASEO_AGENT_ID, viewerId: "tab-1", viewing: true });
    rig.unseen.setViewing({ terminalId: TERMINAL_ID, agentId: PASEO_AGENT_ID, viewerId: "tab-2", viewing: true });
    const connTtl = new FakeHookConnection("n-ttl");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connTtl.nonce }), connTtl);
    expect(rig.broker.stats().active).toBe(1);

    rig.unseen.setViewing({ terminalId: TERMINAL_ID, agentId: PASEO_AGENT_ID, viewerId: "tab-1", viewing: false });
    expect(connTtl.sent).toEqual([]);
    expect(rig.broker.stats().active).toBe(1);

    rig.unseen.setViewing({ terminalId: TERMINAL_ID, agentId: PASEO_AGENT_ID, viewerId: "tab-2", viewing: false });
    expect(connTtl.sent).toEqual([{ action: "fallback", reason: "no_active_viewer" }]);
    expect(rig.broker.stats().active).toBe(0);
  });

  it("cancels waiting hook on TTL viewer lease expiry via periodic recheck well before waitMs", async () => {
    vi.useFakeTimers();
    const rig = await createRig({
      useViewerStore: true,
      viewerLeaseTtlMs: 2_000,
      viewerRecheckIntervalMs: 200,
    });

    rig.unseen.setViewing({ terminalId: TERMINAL_ID, agentId: PASEO_AGENT_ID, viewerId: "tab-1", viewing: true });
    const conn = new FakeHookConnection("n-expire");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
    expect(rig.broker.stats().active).toBe(1);

    // Still within 2s viewer lease TTL: stays waiting across recheck ticks.
    rig.state.nowMs += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(conn.sent).toEqual([]);
    expect(rig.broker.stats().active).toBe(1);

    // Advance past 2s viewer lease TTL (still well before 30s hook waitMs).
    rig.state.nowMs += 1_200;
    await vi.advanceTimersByTimeAsync(250);
    expect(conn.sent).toEqual([{ action: "fallback", reason: "no_active_viewer" }]);
    expect(rig.broker.stats().active).toBe(0);
  });
});
