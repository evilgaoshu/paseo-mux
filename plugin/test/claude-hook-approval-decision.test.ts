import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderPermissionRequest,
} from "@getpaseo/plugin/server/provider";
import contribute from "../index.server.js";
import { summarizePendingDecision } from "../server/approvals-summary.js";
import type { HookEventRecord } from "../server/backend/hook-events.js";
import { ProcessInstanceError } from "../server/backend/process-instance.js";
import type { AgentInfo, AgentSessionRef, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { ViewerLeaseTracker } from "../server/finished-unseen-leases.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import {
  CLAUDE_HOOK_ALLOWED_TOOLS,
  CLAUDE_HOOK_INTERACTIVE_DENYLIST,
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  HOOK_TIMEOUT_WITHDRAW_NOTE,
  SUBAGENT_MAX_HOOK_WAIT_MS,
  checkClaudeHookToolEligibility,
  createClaudeHookApprovalRuntime,
  formatClaudeHookApprovalCard,
  resolveHookWaitMs,
  sanitizeDenyFeedback,
} from "../server/harness/claude/hook-approval-decision.js";
import {
  HOOK_MAX_ANCESTORS,
  HOOK_MAX_CLOCK_SKEW_MS,
  buildHookPendingApproval,
  computeHookToolInputHash,
  evaluateConfirmationTransition,
  type HookConfirmationTracker,
} from "../server/harness/claude/hook-approval-format.js";
import { sanitizeHookText } from "../server/harness/kit/hook-text-sanitize.js";
import { MAX_DIALOG_CHARS } from "../server/harness/tui-approval-detail.js";
import type {
  ApprovalSnapshot,
  HarnessAdapter,
  HookApprovalRuntime,
  PendingApproval,
  ResolveResult,
} from "../server/harness/types.js";
import { HOOK_REQUEST_ID_PREFIX, HookDecisionBroker } from "../server/hook-decision-broker.js";
import type {
  HookDecisionConnection,
  HookDecisionReply,
  HookWireRequest,
} from "../server/hook-decision-protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { DecisionRowSchema, describeDecision } from "../shared/decision.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const VALID_SESSION_ID = "550e8400-e29b-41d4-a716-446655440000";
const OTHER_SESSION_ID = "660e8400-e29b-41d4-a716-446655440001";
const BASE_NOW = 1_765_611_800_000;
const PROCESS_START_MS = BASE_NOW - 100_000;
const OCCUPANT_PID = 41200;
const HOOK_CHILD_PID = 41234;
const INSTANCE_ID_1 = `${OCCUPANT_PID}@Mon Dec 13 10:00:00 2026`;
const INSTANCE_ID_2 = `${OCCUPANT_PID}@Mon Dec 13 10:05:00 2026`;
const TERMINAL_ID = "tmux:%7";
const PASEO_AGENT_ID = "agent-claude-1";

const DIALOG_BASH_1 = loadStaticTuiFixture("claude", "approval-bash").screen;
const DIALOG_BASH_2 = loadStaticTuiFixture("claude", "approval-write").screen;

class FakeHookConnection implements HookDecisionConnection {
  readonly sent: HookDecisionReply[] = [];
  private _open = true;
  private _replied = false;
  private readonly closeListeners = new Set<() => void>();
  failNextSendWith: Error | null = null;

  constructor(readonly nonce = "nonce-1") {}

  get isOpen(): boolean {
    return this._open;
  }

  get hasReplied(): boolean {
    return this._replied;
  }

  async send(reply: HookDecisionReply): Promise<void> {
    if (this._replied) throw new Error("Already replied");
    if (!this._open) throw new Error("Socket closed");
    this._replied = true;
    this.sent.push(reply);
    if (this.failNextSendWith) {
      const err = this.failNextSendWith;
      this.failNextSendWith = null;
      this._open = false;
      throw err;
    }
    this._open = false;
  }

  onClose(listener: () => void): () => void {
    if (!this._open) {
      queueMicrotask(listener);
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  destroy(): void {
    this.simulateDisconnect();
  }

  simulateDisconnect(): void {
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

function makeClaudeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: TERMINAL_ID,
    pane_id: TERMINAL_ID,
    agent: "claude",
    name: "claude",
    agent_status: "blocked",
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
    ...overrides,
  };
}

function makeClaudeProcessInfo(overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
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
    ...overrides,
  };
}

interface RigOptions {
  status?: AgentInfo["agent_status"];
  terminalId?: string;
  paneId?: string;
  sessionRef?: AgentSessionRef | null;
  hasActiveViewer?: boolean;
  getWaitSeconds?: () => number | Promise<number>;
  env?: Readonly<Record<string, string | undefined>>;
  confirmWindowMs?: number;
  tuiSupport?: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval">;
  registerInOpenSessions?: boolean;
  nativeInterrupt?: boolean;
  initialScreen?: string;
}

interface TestRig {
  broker: HookDecisionBroker;
  runtime: HookApprovalRuntime;
  openSessions: OpenSessions;
  session: MuxHarnessSession;
  agent: AgentInfo;
  events: ProviderEvent[];
  requestCalls: Array<{ method: string; params: Record<string, unknown> | undefined }>;
  readProcessInstanceId: ReturnType<typeof vi.fn>;
  readProcessStartTimeMs: ReturnType<typeof vi.fn>;
  readHookEvents: ReturnType<typeof vi.fn>;
  hasActiveViewer: ReturnType<typeof vi.fn>;
  state: {
    nowMs: number;
    processInfo: PaneProcessInfo;
    instanceId: string;
    instanceIdError: Error | null;
    startTimeMs: number | null;
    hookEvents: HookEventRecord[] | null;
    screenText: string;
    viewerActive: boolean;
    waitSeconds: number;
  };
  releasePollSleep: (count?: number) => Promise<void>;
  permissions: () => ProviderPermissionRequest[];
  resolvedIds: () => string[];
  notices: () => Array<Extract<ProviderEvent, { type: "session.notice" }>["notice"]>;
  decisionRows: () => Array<{ id: string; data: ReturnType<typeof DecisionRowSchema.parse> }>;
  cleanup: () => Promise<void>;
}

const activeCleanups: Array<() => Promise<void> | void> = [];
const activeTmpDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
  while (activeTmpDirs.length > 0) {
    fs.rmSync(activeTmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function createRig(options: RigOptions = {}): Promise<TestRig> {
  const terminalId = options.terminalId ?? TERMINAL_ID;
  const paneId = options.paneId ?? terminalId;
  const state = {
    nowMs: BASE_NOW,
    processInfo: makeClaudeProcessInfo({ pane_id: paneId }),
    instanceId: INSTANCE_ID_1,
    instanceIdError: null as Error | null,
    startTimeMs: PROCESS_START_MS as number | null,
    hookEvents: [] as HookEventRecord[] | null,
    screenText: options.initialScreen ?? "",
    viewerActive: options.hasActiveViewer ?? true,
    waitSeconds: DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  };

  const agent = makeClaudeAgent({
    terminal_id: terminalId,
    pane_id: paneId,
    agent_status: options.status ?? "blocked",
    agent_session:
      options.sessionRef === null
        ? null
        : options.sessionRef
          ? { source: "tmux:claude", agent: "claude", kind: options.sessionRef.kind, value: options.sessionRef.value }
          : { source: "tmux:claude", agent: "claude", kind: "id", value: VALID_SESSION_ID },
  });

  const broker = new HookDecisionBroker({ now: () => state.nowMs });
  const openSessions = new OpenSessions();
  const hasActiveViewer = vi.fn(() => state.viewerActive);
  const readProcessInstanceId = vi.fn(async (_pid: number, _opts?: { fresh?: boolean }) => {
    if (state.instanceIdError) throw state.instanceIdError;
    return state.instanceId;
  });
  const readProcessStartTimeMs = vi.fn(async (_pid: number) => state.startTimeMs);
  const readHookEvents = vi.fn(async () => state.hookEvents);

  const runtime = createClaudeHookApprovalRuntime({
    broker,
    openSessions,
    hasActiveViewer,
    getWaitSeconds: options.getWaitSeconds ?? (() => state.waitSeconds),
    now: () => state.nowMs,
    readProcessInstanceId,
    readProcessStartTimeMs,
    readHookEvents,
    ...(options.confirmWindowMs !== undefined ? { confirmWindowMs: options.confirmWindowMs } : {}),
    ...(options.tuiSupport ? { tuiSupport: options.tuiSupport } : {}),
    ...(options.env ? { env: options.env } : {}),
    host: { home: "/tmp", env: options.env ?? {} },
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
    resolveTranscript: async (ref) =>
      ref
        ? { path: `/tmp/${ref.value}.jsonl`, nativeSessionKey: ref.value }
        : null,
    openTranscript: (locator) => fakeBase.openTranscript(locator),
    inspectInput: async (target) => ({ pid: target.pid, instanceId: INSTANCE_ID_1 }),
    readCatalog: undefined,
    listCommands: undefined,
  };

  const events: ProviderEvent[] = [];
  const requestCalls: TestRig["requestCalls"] = [];
  const pollSleepWaiters: Array<() => void> = [];

  const binding = bindingOf(agent, adapter);
  if (options.sessionRef === null) binding.sessionRef = null;
  else if (options.sessionRef) binding.sessionRef = options.sessionRef;

  const session = new MuxHarnessSession("sess-local", binding, {
    adapter,
    now: () => state.nowMs,
    listAgents: async () => [structuredClone(agent)],
    capabilities: () => ({
      terminalAttach: true,
      ansiScreenRead: true,
      guardedWrite: "best-effort" as const,
      nativeInterrupt: options.nativeInterrupt ?? false,
      closePane: true,
      processIdentity: { local: true, remote: false },
    }),
    request: mockBackendRequest(async (method, params) => {
      requestCalls.push({ method, params: params ? { ...params } : undefined });
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: structuredClone(state.processInfo) };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: paneId, text: state.screenText, source: "visible" } };
      }
      if (method === "pane.send_keys") {
        return { type: "pane_keys_sent", pane_id: paneId };
      }
      if (method === "pane.interrupt") {
        return { type: "pane_interrupted", pane_id: paneId, outcome: "stopped", key: "esc" };
      }
      return { type: "agent_prompted", agent: structuredClone(agent) };
    }),
    subscribe: async () => ({
      [Symbol.asyncIterator]: async function* () {},
      close() {},
    }),
    emit: (event) => {
      events.push(ProviderEventSchema.parse(event));
    },
    approvalSleep: (_ms, signal) =>
      new Promise<void>((resolve) => {
        const done = () => resolve();
        pollSleepWaiters.push(done);
        signal.addEventListener("abort", done, { once: true });
      }),
  });

  await session.open(
    { cwd: "/work", env: { PASEO_AGENT_ID }, mcpServers: {}, settings: {}, persist: true },
    "skip",
  );
  await session.live.reconcile();
  if (options.registerInOpenSessions !== false) {
    openSessions.add(session);
  }

  const cleanup = async () => {
    openSessions.delete(session);
    session.close();
    runtime.stop?.();
    await broker.stop("test_cleanup");
  };
  activeCleanups.push(cleanup);

  return {
    broker,
    runtime,
    openSessions,
    session,
    agent,
    events,
    requestCalls,
    readProcessInstanceId,
    readProcessStartTimeMs,
    readHookEvents,
    hasActiveViewer,
    state,
    releasePollSleep: async (count = 1) => {
      for (let i = 0; i < count; i++) {
        await vi.waitFor(() => expect(pollSleepWaiters.length).toBeGreaterThan(0));
        pollSleepWaiters.shift()?.();
      }
    },
    permissions: () =>
      events.flatMap((e) => (e.type === "session.permission" ? [e.request] : [])),
    resolvedIds: () =>
      events.flatMap((e) => (e.type === "session.permission_resolved" ? [e.permissionId] : [])),
    notices: () =>
      events.flatMap((e) => (e.type === "session.notice" ? [e.notice] : [])),
    decisionRows: () =>
      events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "plugin"
          ? [{ id: e.item.id, data: DecisionRowSchema.parse(e.item.data) }]
          : [],
      ),
    cleanup,
  };
}

function makeShortTmpDir(prefix = "pmx-cls-"): string {
  const dir = fs.mkdtempSync(path.join("/tmp", prefix));
  activeTmpDirs.push(dir);
  return dir;
}

async function sendLineAndReadReply(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const text = await new Promise<string>((resolve, reject) => {
    const client = net.connect({ path: socketPath });
    let buf = "";
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`Timed out reading reply from ${socketPath}`));
    }, 3_000);
    client.once("connect", () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
    });
    client.once("end", () => {
      clearTimeout(timer);
      resolve(buf);
    });
    client.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return JSON.parse(text.trim()) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 1. Identity & arrival gates
// ---------------------------------------------------------------------------

describe("1. Identity & arrival gates (fail-closed fallback, zero cards)", () => {
  it("immediately rejects remote panes (hc:box/t1, rex:host/block:1) and NEVER probes local process tables", async () => {
    const rig = await createRig();
    const initialProcCalls = rig.requestCalls.filter((c) => c.method === "pane.process_info").length;

    const connHc = new FakeHookConnection("n-hc");
    await rig.runtime.handleRequest(makeWireRequest({ pane: { hc: "hc:box/t1" } }), connHc);
    expect(connHc.sent).toEqual([{ action: "fallback", reason: "remote_pane" }]);

    const connRex = new FakeHookConnection("n-rex");
    await rig.runtime.handleRequest(makeWireRequest({ pane: { rex: "rex:host/block:1" } }), connRex);
    expect(connRex.sent).toEqual([{ action: "fallback", reason: "remote_pane" }]);

    expect(rig.readProcessInstanceId).not.toHaveBeenCalled();
    expect(rig.readProcessStartTimeMs).not.toHaveBeenCalled();
    expect(rig.requestCalls.filter((c) => c.method === "pane.process_info").length).toBe(initialProcCalls);
    expect(rig.broker.listPending()).toHaveLength(0);
    expect(rig.permissions()).toHaveLength(0);
  });

  it("rejects missing, invalid, placeholder (pending:tmux:%7), and mismatched session_id", async () => {
    const rig = await createRig();

    const connMissing = new FakeHookConnection("n-miss");
    await rig.runtime.handleRequest(makeWireRequest({ sessionId: undefined }), connMissing);
    expect(connMissing.sent).toEqual([{ action: "fallback", reason: "session_mismatch" }]);

    const connBlank = new FakeHookConnection("n-blank");
    await rig.runtime.handleRequest(makeWireRequest({ sessionId: "   " }), connBlank);
    expect(connBlank.sent).toEqual([{ action: "fallback", reason: "session_mismatch" }]);

    const connInvalid = new FakeHookConnection("n-invalid");
    await rig.runtime.handleRequest(makeWireRequest({ sessionId: "../not-a-uuid" }), connInvalid);
    expect(connInvalid.sent).toEqual([{ action: "fallback", reason: "session_mismatch" }]);

    const connMismatch = new FakeHookConnection("n-mismatch");
    await rig.runtime.handleRequest(makeWireRequest({ sessionId: OTHER_SESSION_ID }), connMismatch);
    expect(connMismatch.sent).toEqual([{ action: "fallback", reason: "session_mismatch" }]);

    // Bound chat with placeholder ref `pending:tmux:%7` must fail closed even if wire sends matching placeholder.
    rig.session.state.binding.sessionRef = { kind: "id", value: `pending:${TERMINAL_ID}` };
    const connPlaceholder = new FakeHookConnection("n-placeholder");
    await rig.runtime.handleRequest(makeWireRequest({ sessionId: `pending:${TERMINAL_ID}` }), connPlaceholder);
    expect(connPlaceholder.sent).toEqual([{ action: "fallback", reason: "session_mismatch" }]);

    expect(rig.broker.listPending()).toHaveLength(0);
    expect(rig.permissions()).toHaveLength(0);
  });

  it("rejects missing/empty ancestors, >64 ancestors, non-intersecting ancestors, and ancestors missing occupant.pid", async () => {
    const rig = await createRig();

    const connMissing = new FakeHookConnection("a1");
    await rig.runtime.handleRequest(makeWireRequest({ ancestors: undefined }), connMissing);
    expect(connMissing.sent).toEqual([{ action: "fallback", reason: "invalid_ancestors" }]);

    const connEmpty = new FakeHookConnection("a2");
    await rig.runtime.handleRequest(makeWireRequest({ ancestors: [] }), connEmpty);
    expect(connEmpty.sent).toEqual([{ action: "fallback", reason: "invalid_ancestors" }]);

    const tooMany = Array.from({ length: HOOK_MAX_ANCESTORS + 1 }, (_, i) => i + 100);
    const connTooMany = new FakeHookConnection("a3");
    await rig.runtime.handleRequest(makeWireRequest({ ancestors: tooMany }), connTooMany);
    expect(connTooMany.sent).toEqual([{ action: "fallback", reason: "invalid_ancestors" }]);

    // Non-intersecting with live pane.process_info
    const connNoIntersect = new FakeHookConnection("a4");
    await rig.runtime.handleRequest(makeWireRequest({ ancestors: [99991, 99992] }), connNoIntersect);
    expect(connNoIntersect.sent).toEqual([{ action: "fallback", reason: "ancestry_mismatch" }]);

    // Intersects live foreground child pid, but does NOT contain bound occupant.pid
    const connMissingOccupant = new FakeHookConnection("a5");
    await rig.runtime.handleRequest(makeWireRequest({ ancestors: [HOOK_CHILD_PID, 99999] }), connMissingOccupant);
    expect(connMissingOccupant.sent).toEqual([{ action: "fallback", reason: "ancestry_mismatch" }]);

    expect(rig.broker.listPending()).toHaveLength(0);
    expect(rig.permissions()).toHaveLength(0);
  });

  it("rejects foreground_unknown: true and mismatched foreground_process_group_id, and NEVER passes cached: true", async () => {
    const rig = await createRig();
    rig.requestCalls.length = 0;

    // foreground_unknown: true
    rig.state.processInfo = makeClaudeProcessInfo({ foreground_unknown: true });
    const connUnknown = new FakeHookConnection("fg1");
    await rig.runtime.handleRequest(makeWireRequest(), connUnknown);
    expect(connUnknown.sent).toEqual([{ action: "fallback", reason: "process_info_unavailable" }]);

    // foreground_process_group_id !== occupant.pid
    rig.state.processInfo = makeClaudeProcessInfo({
      foreground_unknown: false,
      foreground_process_group_id: 55555,
      foreground_processes: [{ pid: 55555, name: "claude" }],
    });
    const connChanged = new FakeHookConnection("fg2");
    await rig.runtime.handleRequest(makeWireRequest(), connChanged);
    expect(connChanged.sent).toEqual([{ action: "fallback", reason: "process_changed" }]);

    const procCalls = rig.requestCalls.filter((c) => c.method === "pane.process_info");
    expect(procCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of procCalls) {
      expect(call.params?.cached).not.toBe(true);
    }
    expect(rig.broker.listPending()).toHaveLength(0);
  });

  it("rejects processInstanceId mismatch (reused PID) and ProcessInstanceError without ever calling session.freeze()", async () => {
    const rig = await createRig();
    const freezeSpy = vi.spyOn(rig.session, "freeze");

    // Reused PID (different start time -> different instanceId)
    rig.state.instanceId = INSTANCE_ID_2;
    const connReused = new FakeHookConnection("id1");
    await rig.runtime.handleRequest(makeWireRequest(), connReused);
    expect(connReused.sent).toEqual([{ action: "fallback", reason: "identity_mismatch" }]);
    expect(rig.readProcessInstanceId).toHaveBeenCalledWith(OCCUPANT_PID, { fresh: true });
    expect(freezeSpy).not.toHaveBeenCalled();

    // Transient ProcessInstanceError -> fails closed to fallback, NEVER freezes session
    rig.state.instanceIdError = new ProcessInstanceError("probe_failed", "ps timed out");
    const connErr = new FakeHookConnection("id2");
    await rig.runtime.handleRequest(makeWireRequest(), connErr);
    expect(connErr.sent).toEqual([{ action: "fallback", reason: "identity_probe_failed" }]);
    expect(freezeSpy).not.toHaveBeenCalled();
    expect(rig.session.state.outcome).toBe("active");
    expect(rig.broker.listPending()).toHaveLength(0);
  });

  it("rejects ts <= processStartMs and clock skew > 60 s", async () => {
    const rig = await createRig();

    // ts === processStartMs
    const connEq = new FakeHookConnection("ts1");
    await rig.runtime.handleRequest(makeWireRequest({ ts: PROCESS_START_MS }), connEq);
    expect(connEq.sent).toEqual([{ action: "fallback", reason: "invalid_timestamp" }]);

    // Even when ts is within 60s of now, ts <= processStartMs fails with stale_timestamp
    rig.state.startTimeMs = BASE_NOW - 5_000;
    const connBeforeStart = new FakeHookConnection("ts2");
    await rig.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 5_000 }), connBeforeStart);
    expect(connBeforeStart.sent).toEqual([{ action: "fallback", reason: "stale_timestamp" }]);

    const connOlderThanStart = new FakeHookConnection("ts3");
    await rig.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 6_000 }), connOlderThanStart);
    expect(connOlderThanStart.sent).toEqual([{ action: "fallback", reason: "stale_timestamp" }]);

    // Future skew > 60 s
    rig.state.startTimeMs = PROCESS_START_MS;
    const connFuture = new FakeHookConnection("ts4");
    await rig.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW + HOOK_MAX_CLOCK_SKEW_MS + 1 }), connFuture);
    expect(connFuture.sent).toEqual([{ action: "fallback", reason: "invalid_timestamp" }]);

    expect(rig.broker.listPending()).toHaveLength(0);
  });

  it("rejects when there is no active session, frozen chat, disconnected chat, or approvals.enabled === 'off'", async () => {
    // 1. No active bound chat
    const rigNone = await createRig({ registerInOpenSessions: false });
    const cNone = new FakeHookConnection("s1");
    await rigNone.runtime.handleRequest(makeWireRequest(), cNone);
    expect(cNone.sent).toEqual([{ action: "fallback", reason: "no_active_session" }]);
    await rigNone.cleanup();

    // 2. Frozen chat (outcome === "readonly")
    const rigFrozen = await createRig();
    rigFrozen.session.freeze("Frozen", "Agent replaced");
    expect(rigFrozen.session.state.outcome).toBe("readonly");
    const cFrozen = new FakeHookConnection("s2");
    await rigFrozen.runtime.handleRequest(makeWireRequest(), cFrozen);
    expect(cFrozen.sent).toEqual([{ action: "fallback", reason: "no_active_session" }]);
    await rigFrozen.cleanup();

    // 3. Disconnected chat
    const rigDisc = await createRig();
    rigDisc.session.state.connected = false;
    const cDisc = new FakeHookConnection("s3");
    await rigDisc.runtime.handleRequest(makeWireRequest(), cDisc);
    expect(cDisc.sent).toEqual([{ action: "fallback", reason: "no_active_session" }]);
    await rigDisc.cleanup();

    // 4. approvals.enabled === "off"
    const rigOff = await createRig();
    rigOff.session.approvals.enabled = "off";
    const cOff = new FakeHookConnection("s4");
    await rigOff.runtime.handleRequest(makeWireRequest(), cOff);
    expect(cOff.sent).toEqual([{ action: "fallback", reason: "no_active_session" }]);
    await rigOff.cleanup();
  });

  it("immediately replies fallback/no_active_viewer when no active viewer lease exists, and fallback/disabled when waitSeconds === 0", async () => {
    const rig = await createRig({ hasActiveViewer: false });
    const cNoViewer = new FakeHookConnection("v1");
    await rig.runtime.handleRequest(makeWireRequest(), cNoViewer);
    expect(cNoViewer.sent).toEqual([{ action: "fallback", reason: "no_active_viewer" }]);
    expect(rig.hasActiveViewer).toHaveBeenCalledWith(TERMINAL_ID, PASEO_AGENT_ID);
    expect(rig.broker.listPending()).toHaveLength(0);

    // Wait disabled (getWaitSeconds() === 0)
    rig.state.viewerActive = true;
    rig.state.waitSeconds = 0;
    const cDisabled = new FakeHookConnection("v2");
    await rig.runtime.handleRequest(makeWireRequest(), cDisabled);
    expect(cDisabled.sent).toEqual([{ action: "fallback", reason: "disabled" }]);
    expect(rig.broker.listPending()).toHaveLength(0);
  });

  it("ViewerLeaseTracker & FinishedUnseenStore hasActiveViewerLease is strictly read-only (never creates, extends, or mutates leases)", () => {
    let clock = 10_000;
    const viewerLeases = new Map<string, Map<string, number>>();
    const subscriptionLeases = new Map<string, Set<string>>();
    const tracker = new ViewerLeaseTracker({
      now: () => clock,
      viewerLeaseTtlMs: 30_000,
      baselines: new Map(),
      clearTerminal: () => false,
      invalidateBaselineSignals: () => {},
      viewerLeases,
      subscriptionLeases,
    });

    // 1. Empty state: returns false and creates nothing
    expect(tracker.hasActiveViewerLease("tmux:%7", "agent-1")).toBe(false);
    expect(viewerLeases.size).toBe(0);
    expect(subscriptionLeases.size).toBe(0);

    // 2. Active TTL lease: returns true and NEVER extends expiresAt
    tracker.setViewing({ terminalId: "tmux:%7", agentId: "agent-1", viewerId: "v1", viewing: true });
    const initialTermExpiry = viewerLeases.get("terminal:tmux:%7")?.get("v1");
    const initialAgentExpiry = viewerLeases.get("agent:agent-1")?.get("v1");
    expect(initialTermExpiry).toBe(40_000);
    expect(initialAgentExpiry).toBe(40_000);

    clock = 25_000;
    expect(tracker.hasActiveViewerLease("tmux:%7", "agent-1")).toBe(true);
    expect(viewerLeases.get("terminal:tmux:%7")?.get("v1")).toBe(40_000);
    expect(viewerLeases.get("agent:agent-1")?.get("v1")).toBe(40_000);

    // 3. Expired TTL lease: returns false and does NOT delete/mutate entries in viewerLeases
    clock = 40_001;
    expect(tracker.hasActiveViewerLease("tmux:%7", "agent-1")).toBe(false);
    expect(viewerLeases.get("terminal:tmux:%7")?.get("v1")).toBe(40_000);
    expect(viewerLeases.get("agent:agent-1")?.get("v1")).toBe(40_000);

    // 4. FinishedUnseenStore delegation with both TTL and connection-bound leases
    let storeClock = 50_000;
    const store = new FinishedUnseenStore({ now: () => storeClock, viewerLeaseTtlMs: 20_000 });
    expect(store.hasActiveViewerLease("tmux:%9", "agent-9")).toBe(false);

    const handle = store.acquireViewingLease({ terminalId: "tmux:%9", agentId: "agent-9", leaseId: "sub-1" });
    expect(store.hasActiveViewerLease("tmux:%9", null)).toBe(true);
    expect(store.hasActiveViewerLease("tmux:%other", "agent-9")).toBe(true);
    handle.release();
    expect(store.hasActiveViewerLease("tmux:%9", "agent-9")).toBe(false);

    store.setViewing({ terminalId: "tmux:%9", viewerId: "v2", viewing: true });
    storeClock = 69_999;
    expect(store.hasActiveViewerLease("tmux:%9", null)).toBe(true);
    storeClock = 70_000;
    expect(store.hasActiveViewerLease("tmux:%9", null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Pre-delivery live re-verification
// ---------------------------------------------------------------------------

describe("2. Pre-delivery live re-verification", () => {
  it("re-checks live pane.process_info (never cached) + fresh processInstanceId before Allow and emits strictly { action, requestId }", async () => {
    const rig = await createRig();
    const conn = new FakeHookConnection("n-allow");
    await rig.runtime.handleRequest(makeWireRequest(), conn);

    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;
    expect(card.id.startsWith(HOOK_REQUEST_ID_PREFIX)).toBe(true);
    expect((card.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("hook");

    rig.requestCalls.length = 0;
    rig.readProcessInstanceId.mockClear();

    await rig.session.approvals.respond(card.id, { behavior: "allow" });

    // Verified live pane.process_info (never cached: true) and fresh processInstanceId
    const procCalls = rig.requestCalls.filter((c) => c.method === "pane.process_info");
    expect(procCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of procCalls) expect(call.params?.cached).not.toBe(true);
    expect(rig.readProcessInstanceId).toHaveBeenCalledWith(OCCUPANT_PID, { fresh: true });

    // Strict allow payload: ONLY { action: "allow", requestId } — never updatedPermissions/updatedInput
    expect(conn.sent).toEqual([{ action: "allow", requestId: card.id }]);
    expect(Object.keys(conn.sent[0]!).sort()).toEqual(["action", "requestId"]);
  });

  it("re-checks live identity before Deny too and omits interrupt on standard card Deny", async () => {
    const rig = await createRig();
    const conn = new FakeHookConnection("n-deny");
    await rig.runtime.handleRequest(makeWireRequest(), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;

    rig.requestCalls.length = 0;
    rig.readProcessInstanceId.mockClear();

    await rig.session.approvals.respond(card.id, { behavior: "deny", message: "Not now\u202e\x1b[31m" });

    expect(rig.readProcessInstanceId).toHaveBeenCalledWith(OCCUPANT_PID, { fresh: true });
    expect(conn.sent).toHaveLength(1);
    expect(conn.sent[0]).toEqual({
      action: "deny",
      requestId: card.id,
      message: "Not now\\u202e\\x1b[31m",
    });
    expect("interrupt" in conn.sent[0]!).toBe(false);
  });

  it("refuses with zero decision bytes written when occupant PID or processInstanceId changes while card is open", async () => {
    // Case A: foreground PID changed
    const rigPid = await createRig();
    const connPid = new FakeHookConnection("n-pid-chg");
    await rigPid.runtime.handleRequest(makeWireRequest(), connPid);
    await vi.waitFor(() => expect(rigPid.permissions()).toHaveLength(1));
    const cardPid = rigPid.permissions()[0]!;

    rigPid.state.processInfo = makeClaudeProcessInfo({
      foreground_process_group_id: 99001,
      foreground_processes: [{ pid: 99001, name: "bash" }],
    });

    const resPid = await rigPid.runtime.approvalSupport.resolveApproval!(
      { pid: OCCUPANT_PID, ref: { kind: "id", value: VALID_SESSION_ID }, instanceId: INSTANCE_ID_1 },
      cardPid.id,
      { type: "allow" },
      undefined,
      { pane: rigPid.session.observation, status: "blocked" },
    );
    expect(resPid).toMatchObject({ type: "rejected", code: "identity_mismatch" });
    expect(connPid.sent).toEqual([{ action: "fallback", reason: "process_changed" }]);
    expect(connPid.sent.some((m) => m.action === "allow" || m.action === "deny")).toBe(false);
    await rigPid.cleanup();

    // Case B: processInstanceId changed (PID reused)
    const rigInst = await createRig();
    const connInst = new FakeHookConnection("n-inst-chg");
    await rigInst.runtime.handleRequest(makeWireRequest(), connInst);
    await vi.waitFor(() => expect(rigInst.permissions()).toHaveLength(1));
    const cardInst = rigInst.permissions()[0]!;

    rigInst.state.instanceId = INSTANCE_ID_2;
    const resInst = await rigInst.runtime.approvalSupport.resolveApproval!(
      { pid: OCCUPANT_PID, ref: { kind: "id", value: VALID_SESSION_ID }, instanceId: INSTANCE_ID_1 },
      cardInst.id,
      { type: "allow" },
      undefined,
      { pane: rigInst.session.observation, status: "blocked" },
    );
    expect(resInst).toMatchObject({ type: "rejected", code: "identity_mismatch" });
    expect(connInst.sent).toEqual([{ action: "fallback", reason: "identity_mismatch" }]);
    expect(connInst.sent.some((m) => m.action === "allow" || m.action === "deny")).toBe(false);
    await rigInst.cleanup();
  });

  it("fails closed to rejected + fallback on ProcessInstanceError during pre-delivery re-check and NEVER calls session.freeze()", async () => {
    const rig = await createRig();
    const freezeSpy = vi.spyOn(rig.session, "freeze");
    const conn = new FakeHookConnection("n-probe-err");
    await rig.runtime.handleRequest(makeWireRequest(), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;

    rig.state.instanceIdError = new ProcessInstanceError("probe_failed", "ps failed");
    const res = await rig.runtime.approvalSupport.resolveApproval!(
      { pid: OCCUPANT_PID, ref: { kind: "id", value: VALID_SESSION_ID }, instanceId: INSTANCE_ID_1 },
      card.id,
      { type: "allow" },
      undefined,
      { pane: rig.session.observation, status: "blocked" },
    );
    expect(res).toMatchObject({ type: "rejected", code: "unavailable" });
    expect(conn.sent).toEqual([{ action: "fallback", reason: "identity_probe_failed" }]);
    expect(freezeSpy).not.toHaveBeenCalled();
    expect(rig.session.state.outcome).toBe("active");
  });

  it("refuses with already_resolved + cancelled (zero decision bytes) if PostToolUse or Stop arrived before delivery", async () => {
    for (const event of ["PostToolUse", "Stop"] as const) {
      const rig = await createRig();
      const conn = new FakeHookConnection(`n-pre-${event}`);
      await rig.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000 }), conn);
      await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
      const card = rig.permissions()[0]!;

      rig.state.hookEvents = [
        {
          v: 1,
          id: TERMINAL_ID,
          pid: HOOK_CHILD_PID,
          event,
          agent: "claude",
          sessionId: VALID_SESSION_ID,
          ts: BASE_NOW - 500,
          toolName: event === "PostToolUse" ? "Bash" : undefined,
          ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
          fileName: `ev-${event}.json`,
        },
      ];

      const res = await rig.runtime.approvalSupport.resolveApproval!(
        { pid: OCCUPANT_PID, ref: { kind: "id", value: VALID_SESSION_ID }, instanceId: INSTANCE_ID_1 },
        card.id,
        { type: "allow" },
        undefined,
        { pane: rig.session.observation, status: "blocked" },
      );
      expect(res).toMatchObject({ type: "rejected", code: "already_resolved" });
      expect(conn.sent).toEqual([{ action: "cancelled", reason: "resolved_in_terminal" }]);
      await rig.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Tool filtering (§7.3) & wait caps (§7.1)
// ---------------------------------------------------------------------------

describe("3. Tool filtering (§7.3) & wait caps (§7.1)", () => {
  it("immediately replies fallback/unsupported_tool for interactive denylist and mcp_skill", async () => {
    const rig = await createRig();
    for (const toolName of [
      "AskUserQuestion",
      "ExitPlanMode",
      "EnterPlanMode",
      "EnterWorktree",
      "ExitWorktree",
    ]) {
      expect(CLAUDE_HOOK_INTERACTIVE_DENYLIST.has(toolName)).toBe(true);
      const conn = new FakeHookConnection(`deny-${toolName}`);
      await rig.runtime.handleRequest(makeWireRequest({ toolName }), conn);
      expect(conn.sent).toEqual([{ action: "fallback", reason: "unsupported_tool" }]);
    }

    const connKind = new FakeHookConnection("deny-kind");
    await rig.runtime.handleRequest(makeWireRequest({ toolName: "Bash", toolKind: "mcp_skill" }), connKind);
    expect(connKind.sent).toEqual([{ action: "fallback", reason: "unsupported_tool" }]);

    const connRawKind = new FakeHookConnection("deny-raw-kind");
    await rig.runtime.handleRequest(makeWireRequest({ toolName: "Bash", raw: { tool_kind: "mcp_skill" } }), connRawKind);
    expect(connRawKind.sent).toEqual([{ action: "fallback", reason: "unsupported_tool" }]);

    expect(rig.broker.listPending()).toHaveLength(0);
  });

  it("immediately replies fallback/unsupported_tool for non-allowlisted tools", async () => {
    const rig = await createRig();
    for (const toolName of ["Read", "Glob", "Grep", "WebFetch", "WebSearch", "mcp__github__list_issues"]) {
      expect(CLAUDE_HOOK_ALLOWED_TOOLS.has(toolName)).toBe(false);
      const conn = new FakeHookConnection(`nonallow-${toolName}`);
      await rig.runtime.handleRequest(makeWireRequest({ toolName }), conn);
      expect(conn.sent).toEqual([{ action: "fallback", reason: "unsupported_tool" }]);
    }
    expect(rig.broker.listPending()).toHaveLength(0);
  });

  it("admits allowlisted tools (Bash, Edit, Write, NotebookEdit) with transport: 'hook'", async () => {
    const cases: Array<{ toolName: string; toolInput: Record<string, unknown>; expectedDetailType: string }> = [
      { toolName: "Bash", toolInput: { command: "echo hi", description: "Say hi" }, expectedDetailType: "shell" },
      { toolName: "Edit", toolInput: { file_path: "/work/a.ts", old_string: "a", new_string: "b" }, expectedDetailType: "plain_text" },
      { toolName: "Write", toolInput: { file_path: "/work/b.ts", content: "export const x = 1;" }, expectedDetailType: "plain_text" },
      { toolName: "NotebookEdit", toolInput: { notebook_path: "/work/n.ipynb", edit_mode: "replace", cell_type: "code", cell_id: "c1", new_source: "print(1)" }, expectedDetailType: "plain_text" },
    ];

    for (const tc of cases) {
      const rig = await createRig();
      const conn = new FakeHookConnection(`allow-${tc.toolName}`);
      await rig.runtime.handleRequest(makeWireRequest({ toolName: tc.toolName, toolInput: tc.toolInput }), conn);
      await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));

      const card = rig.permissions()[0]!;
      expect(card.name).toBe(tc.toolName);
      expect((card.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("hook");
      expect(card.detail?.type).toBe(tc.expectedDetailType);
      expect(card.description!.startsWith("Via hook · one-time allow only · falls back to terminal in 30s (or decide in the terminal).")).toBe(true);
      expect(conn.sent).toHaveLength(0);
      await rig.cleanup();
    }
  });

  it("populates subagent and waitMs on hook PendingApproval and renders channel prefaces for main, custom wait, subagent, and truncated cards without leaking tool_input", async () => {
    // Unit check on buildHookPendingApproval optional metadata
    const formatted = formatClaudeHookApprovalCard("Bash", { command: "echo ok" }, "sub-9", "Explore");
    expect(formatted.ok).toBe(true);
    if (formatted.ok) {
      const noOpts = buildHookPendingApproval("hook-approval:u1", BASE_NOW, formatted.card);
      expect(noOpts.transport).toBe("hook");
      expect(noOpts.subagent).toBeUndefined();
      expect(noOpts.waitMs).toBeUndefined();

      const invalidWait = buildHookPendingApproval("hook-approval:u2", BASE_NOW, formatted.card, {
        subagent: false,
        waitMs: 0,
      });
      expect(invalidWait.subagent).toBeUndefined();
      expect(invalidWait.waitMs).toBeUndefined();

      const withOpts = buildHookPendingApproval("hook-approval:u3", BASE_NOW, formatted.card, {
        subagent: true,
        waitMs: 10_000,
      });
      expect(withOpts.subagent).toBe(true);
      expect(withOpts.waitMs).toBe(10_000);
    }

    // 1. Main thread custom wait (45s) + subagent (10s cap) on the same runtime
    const rig = await createRig({ getWaitSeconds: () => 45 });
    const connMain = new FakeHookConnection("pref-main");
    await rig.runtime.handleRequest(
      makeWireRequest({ toolName: "Bash", toolInput: { command: "npm test", description: "Run unit tests" } }),
      connMain,
    );
    const connSub = new FakeHookConnection("pref-sub");
    await rig.runtime.handleRequest(
      makeWireRequest({
        agentId: "sub-explore-1",
        agentType: "Explore",
        toolName: "Bash",
        toolInput: { command: "git status" },
      }),
      connSub,
    );

    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(2));
    const cards = rig.permissions();
    const mainCard = cards.find((c) => c.title === "Claude Code: Allow Bash")!;
    const subCard = cards.find((c) => c.title === "Claude Code (subagent · Explore): Allow Bash")!;
    expect(mainCard).toBeDefined();
    expect(subCard).toBeDefined();
    expect((mainCard.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("hook");
    expect(mainCard.description).toBe(
      "Via hook · one-time allow only · falls back to terminal in 45s (or decide in the terminal).\n\nRun unit tests",
    );
    expect((subCard.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("hook");
    expect(subCard.description).toBe(
      "Via hook (subagent) · one-time allow only · falls back to terminal in 10s.",
    );
    await rig.cleanup();

    // 2. Truncated hook cards (main thread + subagent): truncation preface leads, hook line omits "one-time allow only", Allow omitted, zero tool_input leak in overviewSummarySource
    const secret = "TOP_SECRET_TOKEN_991122";
    const oversizedCmd = `echo ${secret} && ${"a".repeat(MAX_DIALOG_CHARS + 200)}`;
    const rigTrunc = await createRig({ getWaitSeconds: () => 30 });
    const connTruncMain = new FakeHookConnection("pref-trunc-main");
    await rigTrunc.runtime.handleRequest(
      makeWireRequest({ toolName: "Bash", toolInput: { command: oversizedCmd, description: `Run ${secret}` } }),
      connTruncMain,
    );
    const connTruncSub = new FakeHookConnection("pref-trunc-sub");
    await rigTrunc.runtime.handleRequest(
      makeWireRequest({
        agentId: "sub-trunc-1",
        agentType: "Worker",
        toolName: "Bash",
        toolInput: { command: oversizedCmd },
      }),
      connTruncSub,
    );

    await vi.waitFor(() => expect(rigTrunc.permissions()).toHaveLength(2));
    const truncMain = rigTrunc.permissions().find((c) => c.title === "Claude Code: Allow Bash")!;
    const truncSub = rigTrunc.permissions().find((c) => c.title === "Claude Code (subagent · Worker): Allow Bash")!;

    expect(truncMain.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
    expect(
      truncMain.description!.startsWith(
        "Truncated preview: part of this request was shortened to fit this card. Inspect and decide in the terminal (use Terminal from the chat input), or tap Deny below.\nVia hook · falls back to terminal in 30s (or decide in the terminal).",
      ),
    ).toBe(true);
    expect(truncMain.description).not.toContain("one-time allow only");

    expect(truncSub.actions).toEqual([{ id: "deny", label: "Deny", behavior: "deny", variant: "danger" }]);
    expect(
      truncSub.description!.startsWith(
        "Truncated preview: part of this request was shortened to fit this card. Inspect and decide in the terminal (use Terminal from the chat input), or tap Deny below.\nVia hook (subagent) · falls back to terminal in 10s.",
      ),
    ).toBe(true);
    expect(truncSub.description).not.toContain("one-time allow only");

    // Verify overview summary leaks zero tool_input
    const snap = await rigTrunc.runtime.approvalSupport.snapshotApprovals!(
      { pid: OCCUPANT_PID, ref: { kind: "id", value: VALID_SESSION_ID }, instanceId: INSTANCE_ID_1 },
      null,
      undefined,
      { pane: rigTrunc.session.observation, status: "blocked" },
    );
    expect(snap).not.toBe("unsupported");
    if (snap !== "unsupported") {
      expect(snap.pending).toHaveLength(2);
      for (const pending of snap.pending) {
        const overview = summarizePendingDecision(pending);
        expect(overview).not.toBeNull();
        expect(overview!.summary).not.toContain(secret);
        expect(JSON.stringify(overview)).not.toContain(secret);
      }
    }
    await rigTrunc.cleanup();
  });

  it("enforces subagent 10 s cap, main-thread wait, and PASEO_MUX_HOOK_WAIT_MS override bounds (100..120_000)", async () => {
    // Pure unit checks on resolveHookWaitMs
    expect(resolveHookWaitMs({ configuredSeconds: 0, isSubagent: false })).toBeNull();
    expect(resolveHookWaitMs({ configuredSeconds: 0, isSubagent: false, env: { PASEO_MUX_HOOK_WAIT_MS: "2000" } })).toBeNull();
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: false })).toBe(30_000);
    expect(resolveHookWaitMs({ configuredSeconds: 120, isSubagent: false })).toBe(120_000);
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: true })).toBe(SUBAGENT_MAX_HOOK_WAIT_MS);
    expect(resolveHookWaitMs({ configuredSeconds: 120, isSubagent: true })).toBe(SUBAGENT_MAX_HOOK_WAIT_MS);
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: false, env: { PASEO_MUX_HOOK_WAIT_MS: "2500" } })).toBe(2_500);
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: false, env: { PASEO_MUX_HOOK_WAIT_MS: "100" } })).toBe(100);
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: false, env: { PASEO_MUX_HOOK_WAIT_MS: "120000" } })).toBe(120_000);
    // Out-of-range env values ignored
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: false, env: { PASEO_MUX_HOOK_WAIT_MS: "99" } })).toBe(30_000);
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: false, env: { PASEO_MUX_HOOK_WAIT_MS: "120001" } })).toBe(30_000);
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: false, env: { PASEO_MUX_HOOK_WAIT_MS: "abc" } })).toBe(30_000);
    // Subagent still capped at 10 s even when PASEO_MUX_HOOK_WAIT_MS is larger
    expect(resolveHookWaitMs({ configuredSeconds: 30, isSubagent: true, env: { PASEO_MUX_HOOK_WAIT_MS: "25000" } })).toBe(SUBAGENT_MAX_HOOK_WAIT_MS);

    // End-to-end check on admitted broker entry deadlines
    const rigMain = await createRig({ getWaitSeconds: () => 120 });
    const cMain = new FakeHookConnection("w-main");
    await rigMain.runtime.handleRequest(makeWireRequest(), cMain);
    const mainEntry = rigMain.broker.listPending()[0]!;
    expect(mainEntry.expiresAt - mainEntry.admittedAt).toBe(120_000);

    const cSub = new FakeHookConnection("w-sub");
    await rigMain.runtime.handleRequest(makeWireRequest({ agentId: "sub-1", agentType: "explorer" }), cSub);
    const subEntry = rigMain.broker.listPending().find((e) => e.agentId === "sub-1")!;
    expect(subEntry.expiresAt - subEntry.admittedAt).toBe(10_000);
    await rigMain.cleanup();

    const rigEnv = await createRig({ getWaitSeconds: () => 30, env: { PASEO_MUX_HOOK_WAIT_MS: "1500" } });
    const cEnv = new FakeHookConnection("w-env");
    await rigEnv.runtime.handleRequest(makeWireRequest(), cEnv);
    const envEntry = rigEnv.broker.listPending()[0]!;
    expect(envEntry.expiresAt - envEntry.admittedAt).toBe(1_500);
    await rigEnv.cleanup();
  });
});

// ---------------------------------------------------------------------------
// 4. Sanitization, truncation & privacy isolation
// ---------------------------------------------------------------------------

describe("4. Sanitization, truncation & privacy isolation", () => {
  const POISON = "a\x00b\x1b[31mc\rd\x7fe\u009bf\u202eg\u200bh\ufeffi\ud800j";

  it("visibly escapes C0, bare CR, DEL, C1/ANSI, bidi/zero-width, and lone UTF-16 surrogates in toolName, agentType, and toolInput", () => {
    const assertEscaped = (text: string) => {
      expect(text).toContain("\\x00");
      expect(text).toContain("\\x1b");
      expect(text).toContain("\\r");
      expect(text).toContain("\\x7f");
      expect(text).toContain("\\u009b");
      expect(text).toContain("\\u202e");
      expect(text).toContain("\\u200b");
      expect(text).toContain("\\ufeff");
      expect(text).toContain("\\ud800");
      // Raw control/bidi/surrogate chars must be absent
      expect(text).not.toMatch(/[\x00\x1b\r\x7f\u009b\u202e\u200b\ufeff\ud800]/);
    };

    // toolName via sanitizeHookText (and checkClaudeHookToolEligibility rejects poisoned names)
    assertEscaped(sanitizeHookText(`Bash${POISON}`));
    expect(checkClaudeHookToolEligibility(makeWireRequest({ toolName: `Bash${POISON}` }))).toEqual({
      ok: false,
      reason: "unsupported_tool",
    });

    // Bash toolInput + agentType
    const bashCard = formatClaudeHookApprovalCard("Bash", { command: POISON, description: POISON }, "sub-1", `rev-${POISON}`);
    expect(bashCard.ok).toBe(true);
    if (bashCard.ok) {
      expect(bashCard.card.detail.type).toBe("shell");
      if (bashCard.card.detail.type === "shell") assertEscaped(bashCard.card.detail.command);
      expect(bashCard.card.reason).toBeDefined();
      assertEscaped(bashCard.card.reason!);
      // agentType is capped to 48 chars so test each escape class directly in shorter strings
      expect(bashCard.card.title).not.toMatch(/[\x00\x1b\r\x7f\u009b\u202e\u200b\ufeff\ud800]/);
    }

    const shortBidiType = formatClaudeHookApprovalCard("Bash", { command: "ls" }, "sub-1", "a\x1b\u202e\u200b\ud800b");
    expect(shortBidiType.ok).toBe(true);
    if (shortBidiType.ok) {
      expect(shortBidiType.card.title).toContain("\\x1b");
      expect(shortBidiType.card.title).toContain("\\u202e");
      expect(shortBidiType.card.title).toContain("\\u200b");
      expect(shortBidiType.card.title).toContain("\\ud800");
    }

    // Edit, Write, NotebookEdit
    const editCard = formatClaudeHookApprovalCard(
      "Edit",
      { file_path: `/tmp/${POISON}`, old_string: POISON, new_string: POISON },
      "",
      undefined,
    );
    expect(editCard.ok).toBe(true);
    if (editCard.ok && editCard.card.detail.type === "plain_text") assertEscaped(editCard.card.detail.text ?? "");

    const writeCard = formatClaudeHookApprovalCard(
      "Write",
      { file_path: "/tmp/f.txt", content: POISON },
      "",
      undefined,
    );
    expect(writeCard.ok).toBe(true);
    if (writeCard.ok && writeCard.card.detail.type === "plain_text") assertEscaped(writeCard.card.detail.text ?? "");

    const nbCard = formatClaudeHookApprovalCard(
      "NotebookEdit",
      { notebook_path: "/tmp/n.ipynb", edit_mode: "replace", new_source: POISON },
      "",
      undefined,
    );
    expect(nbCard.ok).toBe(true);
    if (nbCard.ok && nbCard.card.detail.type === "plain_text") assertEscaped(nbCard.card.detail.text ?? "");

    // Deny feedback sanitization
    assertEscaped(sanitizeDenyFeedback(POISON));
  });

  it("truncates > MAX_DIALOG_CHARS with head+tail omitted counts, sets card_truncated + allowScope: none, refuses Allow, and allows Deny", async () => {
    const longCmd = `echo START_MARKER && ${"x".repeat(MAX_DIALOG_CHARS + 500)} && echo END_MARKER`;

    // 1. Verify card formatting & direct resolveApproval refusal with zero decision bytes
    const formatted = formatClaudeHookApprovalCard("Bash", { command: longCmd }, "", undefined);
    expect(formatted.ok).toBe(true);
    if (formatted.ok) {
      expect(formatted.card.truncated).toBe(true);
      expect(formatted.card.truncationReason).toBe("card_truncated");
      expect(formatted.card.allowScope).toBe("none");
      expect(formatted.card.detail.type).toBe("shell");
      if (formatted.card.detail.type === "shell") {
        expect(formatted.card.detail.command).toContain("START_MARKER");
        expect(formatted.card.detail.command).toContain("END_MARKER");
        expect(formatted.card.detail.command).toMatch(/\[\.\.\. .*omitted\]|\[.*omitted.*\]/);
      }
    }

    const rigAllow = await createRig();
    const connAllow = new FakeHookConnection("trunc-allow");
    await rigAllow.runtime.handleRequest(makeWireRequest({ toolInput: { command: longCmd } }), connAllow);
    await vi.waitFor(() => expect(rigAllow.permissions()).toHaveLength(1));
    const cardAllow = rigAllow.permissions()[0]!;
    expect(cardAllow.actions?.map((a) => a.id)).toEqual(["deny"]);
    expect((cardAllow.metadata as { mux?: { truncated?: boolean; truncationReason?: string; allowScope?: string } }).mux).toMatchObject({
      truncated: true,
      truncationReason: "card_truncated",
      allowScope: "none",
    });

    // ApprovalController refuses allow with zero socket writes
    await rigAllow.session.approvals.respond(cardAllow.id, { behavior: "allow" });
    expect(connAllow.sent).toHaveLength(0);

    // Direct broker/adapter resolveApproval also refuses allow with code: truncated_dialog (zero allow bytes)
    const directRes = await rigAllow.runtime.approvalSupport.resolveApproval!(
      { pid: OCCUPANT_PID, ref: { kind: "id", value: VALID_SESSION_ID }, instanceId: INSTANCE_ID_1 },
      cardAllow.id,
      { type: "allow" },
      undefined,
      { pane: rigAllow.session.observation, status: "blocked" },
    );
    expect(directRes).toMatchObject({ type: "rejected", code: "truncated_dialog" });
    expect(connAllow.sent).toEqual([{ action: "fallback", reason: "truncated_dialog" }]);
    await rigAllow.cleanup();

    // 2. Deny STILL succeeds on a truncated card
    const rigDeny = await createRig();
    const connDeny = new FakeHookConnection("trunc-deny");
    await rigDeny.runtime.handleRequest(makeWireRequest({ toolInput: { command: longCmd } }), connDeny);
    await vi.waitFor(() => expect(rigDeny.permissions()).toHaveLength(1));
    const cardDeny = rigDeny.permissions()[0]!;

    await rigDeny.session.approvals.respond(cardDeny.id, { behavior: "deny", message: "Too big" });
    expect(connDeny.sent).toEqual([{ action: "deny", requestId: cardDeny.id, message: "Too big" }]);
    await rigDeny.cleanup();
  });

  it("immediately replies fallback/tool_input_truncated when wire toolInputTruncated is true", async () => {
    const rig = await createRig();
    const conn = new FakeHookConnection("wire-trunc");
    await rig.runtime.handleRequest(
      makeWireRequest({ toolInputTruncated: true, toolInputBytes: 99_999, toolInput: undefined }),
      conn,
    );
    expect(conn.sent).toEqual([{ action: "fallback", reason: "tool_input_truncated" }]);
    expect(rig.broker.listPending()).toHaveLength(0);
    expect(rig.permissions()).toHaveLength(0);
  });

  it("isolates tool_input secrets from overviewSummarySource, summarizePendingDecision, DecisionRowData, and buildDiagnostics", async () => {
    const SECRET = "TOP_SECRET_TOKEN_XYZ_987654";
    const rig = await createRig();
    const conn = new FakeHookConnection("priv-1");
    await rig.runtime.handleRequest(
      makeWireRequest({
        toolName: "Bash",
        toolInput: { command: `curl -H "Authorization: Bearer ${SECRET}"`, description: `Uses ${SECRET}` },
      }),
      conn,
    );
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));

    const pending = rig.session.approvals.currentPendingDecision();
    expect(pending).not.toBeNull();
    expect(pending?.kind).toBe("tool");
    if (pending?.kind === "tool") {
      expect(JSON.stringify(pending.overviewSummarySource)).not.toContain(SECRET);
      const summary = summarizePendingDecision(pending);
      expect(summary).not.toBeNull();
      expect(summary?.summary).toBe("Bash: Bash approval requested");
      expect(JSON.stringify(summary)).not.toContain(SECRET);
    }

    // Also verify Edit, Write, and NotebookEdit overviewSummarySource never leak paths or contents
    for (const [toolName, toolInput] of [
      ["Edit", { file_path: `/secret/${SECRET}/a.ts`, old_string: SECRET, new_string: `${SECRET}_2` }],
      ["Write", { file_path: `/secret/${SECRET}/b.ts`, content: `token=${SECRET}` }],
      ["NotebookEdit", { notebook_path: `/secret/${SECRET}/n.ipynb`, new_source: `secret="${SECRET}"` }],
    ] as const) {
      const cardRes = formatClaudeHookApprovalCard(toolName, toolInput, "", undefined);
      expect(cardRes.ok).toBe(true);
      if (cardRes.ok) {
        expect(JSON.stringify(cardRes.card.overviewSummarySource)).not.toContain(SECRET);
        const summary = summarizePendingDecision({
          id: `hook-approval:${toolName}`,
          kind: "tool",
          toolName: cardRes.card.toolName,
          title: cardRes.card.title,
          detail: cardRes.card.detail,
          overviewSummarySource: cardRes.card.overviewSummarySource,
          allowScope: cardRes.card.allowScope,
          transport: "hook",
          createdAt: new Date(BASE_NOW).toISOString(),
        });
        expect(JSON.stringify(summary)).not.toContain(SECRET);
      }
    }

    // Settle via allow -> DecisionRowData must not contain tool_input secret
    const card = rig.permissions()[0]!;
    await rig.session.approvals.respond(card.id, { behavior: "allow" });
    const rows = rig.decisionRows();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain(SECRET);

    // Diagnostics: strictly integer counters, extra/injected tool_input stripped
    const statsWithExtra = {
      ...rig.broker.stats(),
      toolInput: { command: SECRET },
      secretNote: SECRET,
    };
    const diag = buildDiagnostics({
      pluginVersion: "0.9.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0", error: null },
      companion: { state: "missing" },
      hookDecisions: statsWithExtra,
      agents: [],
    });
    expect(diag.hookDecisions).toBeDefined();
    expect(diag.hookDecisions?.allowed).toBe(1);
    expect(JSON.stringify(diag)).not.toContain(SECRET);
  });
});

// ---------------------------------------------------------------------------
// 5. Main-thread TUI dedup, wake(), timeout handoff & external cancellation
// ---------------------------------------------------------------------------

describe("5. Main-thread TUI dedup, ApprovalController.wake(), timeout handoff & external cancellation", () => {
  it("subagent hook arrival wakes ApprovalController and emits a hook card even while backend status stays 'working'", async () => {
    const rig = await createRig({ status: "working" });
    expect(rig.session.state.status).toBe("working");
    expect(rig.permissions()).toHaveLength(0);

    const conn = new FakeHookConnection("sub-wake");
    await rig.runtime.handleRequest(
      makeWireRequest({ agentId: "sub-agent-42", agentType: "code-reviewer" }),
      conn,
    );

    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;
    expect(card.title).toBe("Claude Code (subagent · code-reviewer): Allow Bash");
    expect((card.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("hook");
    expect(rig.session.state.status).toBe("working");
  });

  it("allows concurrent main-thread TUI screen card when ONLY subagent hook(s) wait, but suppresses TUI card when a main-thread hook waits", async () => {
    let showScreenCard = false;
    const screenCard: PendingApproval = {
      id: "tui-approval:1:abc",
      kind: "tool",
      toolName: "approval",
      title: "Claude Code: Do you want to proceed?",
      allowScope: "once",
      transport: "screen",
      createdAt: new Date(BASE_NOW).toISOString(),
    };
    const tuiSnapshot = vi.fn(
      async (
        _target: unknown,
        _cursor: number | null,
        _signal?: AbortSignal,
        ctx?: { status?: string },
      ): Promise<ApprovalSnapshot> => ({
        pending: showScreenCard && ctx?.status === "blocked" ? [screenCard] : [],
        outcomes: [],
        cursor: showScreenCard && ctx?.status === "blocked" ? 1 : 0,
        lost: false,
      }),
    );
    const tuiSupport: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> = {
      snapshotApprovals: tuiSnapshot,
      resolveApproval: async (): Promise<ResolveResult> => ({ type: "rejected", code: "unavailable", message: "unused" }),
    };

    const rig = await createRig({ status: "blocked", tuiSupport });
    // Admit ONLY a subagent hook while a main-thread screen dialog is visible -> BOTH cards appear
    showScreenCard = true;
    const connSub = new FakeHookConnection("sub-only");
    await rig.runtime.handleRequest(makeWireRequest({ agentId: "sub-1" }), connSub);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(2));

    const transports = rig.permissions().map((p) => (p.metadata as { mux?: { transport?: string } }).mux?.transport);
    expect(transports).toEqual(["hook", "screen"]);

    // Now admit a main-thread hook -> takes over from active TUI card via a single zero-I/O
    // status:"working" reset call, withdraws the prior screen card with "Replaced by direct hook approval",
    // and suppresses TUI snapshot calls on subsequent polls while the main-thread hook waits.
    const connMain = new FakeHookConnection("main-1");
    await rig.runtime.handleRequest(makeWireRequest(), connMain);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(3));
    const resetCall = tuiSnapshot.mock.calls.at(-1);
    expect(resetCall?.[3]?.status).toBe("working");
    const replacedRow = rig.decisionRows().find((r) => r.id === screenCard.id);
    expect(replacedRow?.data).toMatchObject({
      outcome: "withdrawn",
      source: "system",
      transport: "screen",
      note: "Replaced by direct hook approval",
    });

    const callsAfterTakeover = tuiSnapshot.mock.calls.length;
    rig.session.approvals.wake();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(tuiSnapshot.mock.calls.length).toBe(callsAfterTakeover);
  });

  it("sends ZERO terminal keys when a stale TUI screen card is clicked after hook takeover (and during the pre-poll takeover window)", async () => {
    const screenDialog = [
      "────────────────────────────────────────────────────────────────",
      " Bash command",
      "",
      "   echo hook-takeover-zero-keys",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      "────────────────────────────────────────────────────────────────",
    ].join("\n");

    const rig = await createRig({ status: "blocked", initialScreen: screenDialog });
    // 1. Real TUI screen card appears first (main-thread dialog rendered before hook connected).
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const screenCard = rig.permissions()[0]!;
    expect(screenCard.id).toMatch(/^tui-approval:/);
    expect((screenCard.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("screen");

    // 2. Main-thread hook arrives -> takes over and withdraws the prior screen card.
    const connMain = new FakeHookConnection("main-takeover");
    await rig.runtime.handleRequest(makeWireRequest({ toolInput: { command: "echo hook-takeover-zero-keys" } }), connMain);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(2));
    const hookCard = rig.permissions()[1]!;
    expect(hookCard.id.startsWith(HOOK_REQUEST_ID_PREFIX)).toBe(true);
    expect(rig.decisionRows().find((r) => r.id === screenCard.id)?.data).toMatchObject({
      outcome: "withdrawn",
      source: "system",
      transport: "screen",
      note: "Replaced by direct hook approval",
    });

    // 3. Stale click on the withdrawn screen card via ApprovalController AND direct adapter.resolveApproval sends ZERO keys.
    rig.requestCalls.length = 0;
    await rig.session.approvals.respond(screenCard.id, { behavior: "allow" });
    const directAfter = await rig.runtime.approvalSupport.resolveApproval!(
      { pid: OCCUPANT_PID, instanceId: INSTANCE_ID_1, ref: { kind: "id", value: VALID_SESSION_ID } },
      screenCard.id,
      { type: "allow" },
      undefined,
      { pane: rig.session.observation, status: "blocked" },
    );
    expect(directAfter).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(
      rig.requestCalls.filter((c) => c.method === "pane.guarded_send_keys" || c.method === "pane.send_keys" || c.method === "pane.send_text"),
    ).toEqual([]);
  });

  it("refuses TUI resolveApproval with ZERO keys even in the pre-poll window after main-thread hook admission, while subagent hooks still allow screen resolution", async () => {
    const tuiResolve = vi.fn(async (): Promise<ResolveResult> => ({
      type: "resolved",
      outcome: {
        seq: 1,
        id: "tui-approval:1:prepoll",
        kind: "tool",
        outcome: "approved",
        source: "paseo",
        transport: "screen",
        at: new Date(BASE_NOW).toISOString(),
      },
    }));
    const tuiSupport: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> = {
      snapshotApprovals: async (): Promise<ApprovalSnapshot> => ({ pending: [], outcomes: [], cursor: 0, lost: false }),
      resolveApproval: tuiResolve,
    };

    const rig = await createRig({ status: "blocked", tuiSupport });
    // Suppress ApprovalController.wake() so handleRequest admits into the broker WITHOUT running snapshotApprovals yet.
    vi.spyOn(rig.session.approvals, "wake").mockImplementation(() => {});
    const target = { pid: OCCUPANT_PID, instanceId: INSTANCE_ID_1, ref: { kind: "id" as const, value: VALID_SESSION_ID } };
    const ctx = { pane: rig.session.observation, status: "blocked" as const };

    // Admit ONLY a subagent hook -> main-thread screen resolve is still allowed.
    const connSub = new FakeHookConnection("sub-prepoll");
    await rig.runtime.handleRequest(makeWireRequest({ agentId: "sub-1" }), connSub);
    const subAllowed = await rig.runtime.approvalSupport.resolveApproval!(target, "tui-approval:1:prepoll", { type: "allow" }, undefined, ctx);
    expect(subAllowed.type).toBe("resolved");
    expect(tuiResolve).toHaveBeenCalledTimes(1);

    // Admit a main-thread hook BEFORE snapshotApprovals runs -> screen resolve is refused immediately with ZERO keys.
    const connMain = new FakeHookConnection("main-prepoll");
    await rig.runtime.handleRequest(makeWireRequest(), connMain);
    const blockedRes = await rig.runtime.approvalSupport.resolveApproval!(target, "tui-approval:2:prepoll", { type: "allow" }, undefined, ctx);
    expect(blockedRes).toMatchObject({
      type: "rejected",
      code: "not_pending",
      message: "Replaced by direct hook approval",
    });
    expect(tuiResolve).toHaveBeenCalledTimes(1);
  });

  it("timeout/fallback records explicit hook timeout withdrawal note, wakes ApprovalController, and hands off to fresh TUI screen card", async () => {
    let showScreenCard = false;
    const screenCard: PendingApproval = {
      id: "tui-approval:1:handoff",
      kind: "tool",
      toolName: "approval",
      title: "Claude Code: Do you want to proceed?",
      allowScope: "once",
      transport: "screen",
      createdAt: new Date(BASE_NOW).toISOString(),
    };
    const tuiSupport: Pick<HarnessAdapter, "snapshotApprovals" | "resolveApproval"> = {
      snapshotApprovals: async (): Promise<ApprovalSnapshot> => ({
        pending: showScreenCard ? [screenCard] : [],
        outcomes: [],
        cursor: showScreenCard ? 1 : 0,
        lost: false,
      }),
      resolveApproval: async (): Promise<ResolveResult> => ({ type: "rejected", code: "unavailable", message: "unused" }),
    };

    const rig = await createRig({
      status: "blocked",
      tuiSupport,
      env: { PASEO_MUX_HOOK_WAIT_MS: "100" },
    });

    const conn = new FakeHookConnection("n-timeout");
    await rig.runtime.handleRequest(makeWireRequest(), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const hookCard = rig.permissions()[0]!;
    expect(hookCard.id.startsWith(HOOK_REQUEST_ID_PREFIX)).toBe(true);

    // Enable fallback TUI screen dialog right as hook times out
    showScreenCard = true;

    // Wait for the 100ms real timer in broker to expire and trigger wake() -> handoff
    await vi.waitFor(() => expect(conn.sent).toEqual([{ action: "fallback", reason: "timeout" }]), { timeout: 2_000 });
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(2), { timeout: 2_000 });

    const rows = rig.decisionRows();
    const withdrawRow = rows.find((r) => r.id === hookCard.id);
    expect(withdrawRow).toBeDefined();
    expect(withdrawRow?.data).toMatchObject({
      outcome: "withdrawn",
      source: "system",
      transport: "hook",
      note: HOOK_TIMEOUT_WITHDRAW_NOTE,
    });
    expect(describeDecision(withdrawRow!.data)).toBe(HOOK_TIMEOUT_WITHDRAW_NOTE);
    expect(describeDecision(withdrawRow!.data)).not.toContain("Decided in the terminal");

    // Fresh screen card appeared on handoff
    const handedOff = rig.permissions()[1]!;
    expect(handedOff.id).toBe("tui-approval:1:handoff");
    expect((handedOff.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("screen");
  });

  it("external terminal resolution cancels waiting hook socket (action: 'cancelled') and withdraws card on PostToolUse, status leaving blocked, and screen dialog vanishing/changing", async () => {
    // 1. PostToolUse on disk
    const rigPost = await createRig({ status: "blocked" });
    const connPost = new FakeHookConnection("ext-post");
    await rigPost.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000 }), connPost);
    await vi.waitFor(() => expect(rigPost.permissions()).toHaveLength(1));
    const cardPost = rigPost.permissions()[0]!;

    rigPost.state.hookEvents = [
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "PostToolUse",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW - 200,
        toolName: "Bash",
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "post.json",
      },
    ];
    rigPost.session.approvals.wake();
    await vi.waitFor(() => expect(connPost.sent).toEqual([{ action: "cancelled", reason: "resolved_in_terminal" }]));
    await vi.waitFor(() => expect(rigPost.resolvedIds()).toContain(cardPost.id));
    await rigPost.cleanup();

    // 2. Status leaving blocked
    const rigStatus = await createRig({ status: "blocked" });
    const connStatus = new FakeHookConnection("ext-status");
    await rigStatus.runtime.handleRequest(makeWireRequest(), connStatus);
    await vi.waitFor(() => expect(rigStatus.permissions()).toHaveLength(1));
    const cardStatus = rigStatus.permissions()[0]!;

    rigStatus.agent.agent_status = "working";
    rigStatus.session.state.status = "working";
    rigStatus.session.approvals.observeStatus("working");
    await vi.waitFor(() => expect(connStatus.sent).toEqual([{ action: "cancelled", reason: "resolved_in_terminal" }]));
    await vi.waitFor(() => expect(rigStatus.resolvedIds()).toContain(cardStatus.id));
    await rigStatus.cleanup();

    // 3. Screen dialog vanishing (2 consecutive polls)
    const rigVanish = await createRig({ status: "blocked", initialScreen: "" });
    rigVanish.state.screenText = DIALOG_BASH_1;
    const connVanish = new FakeHookConnection("ext-vanish");
    await rigVanish.runtime.handleRequest(makeWireRequest(), connVanish);
    await vi.waitFor(() => expect(rigVanish.permissions()).toHaveLength(1));
    const cardVanish = rigVanish.permissions()[0]!;
    expect(cardVanish.id.startsWith(HOOK_REQUEST_ID_PREFIX)).toBe(true);

    // First poll with no dialog -> does NOT cancel yet (1 < 2)
    rigVanish.state.screenText = "Claude is running...\n$ ";
    await rigVanish.releasePollSleep(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connVanish.sent).toHaveLength(0);

    // Second poll with no dialog -> cancels
    await rigVanish.releasePollSleep(1);
    await vi.waitFor(() => expect(connVanish.sent).toEqual([{ action: "cancelled", reason: "resolved_in_terminal" }]));
    await vi.waitFor(() => expect(rigVanish.resolvedIds()).toContain(cardVanish.id));
    await rigVanish.cleanup();

    // 4. Screen dialog changing to a different prompt
    const rigChange = await createRig({ status: "blocked", initialScreen: "" });
    rigChange.state.screenText = DIALOG_BASH_1;
    const connChange = new FakeHookConnection("ext-change");
    await rigChange.runtime.handleRequest(makeWireRequest(), connChange);
    await vi.waitFor(() => expect(rigChange.permissions()).toHaveLength(1));
    const cardChange = rigChange.permissions()[0]!;
    expect(cardChange.id.startsWith(HOOK_REQUEST_ID_PREFIX)).toBe(true);

    rigChange.state.screenText = DIALOG_BASH_2;
    rigChange.session.approvals.wake();
    await vi.waitFor(() => expect(connChange.sent).toEqual([{ action: "cancelled", reason: "resolved_in_terminal" }]));
    await vi.waitFor(() => expect(rigChange.resolvedIds()).toContain(cardChange.id));
    await rigChange.cleanup();
  });
});

// ---------------------------------------------------------------------------
// 6. Stop (server/prompt-interrupt.ts + ApprovalController.interruptPendingHook)
// ---------------------------------------------------------------------------

describe("6. Stop routing through ApprovalController.interruptPendingHook() (§7.7)", () => {
  async function startActiveTurn(rig: TestRig): Promise<void> {
    rig.state.nowMs = BASE_NOW;
    rig.agent.agent_status = "blocked";
    rig.session.state.status = "blocked";
    rig.session.state.tracker.observeStatus("blocked");
    expect(rig.session.state.tracker.isActive).toBe(true);
  }

  it("pending hook interrupted (deny + interrupt: true) sends ZERO pane.send_keys and ZERO pane.interrupt calls", async () => {
    const rig = await createRig({ status: "blocked", nativeInterrupt: true });
    await startActiveTurn(rig);

    const conn = new FakeHookConnection("stop-ok");
    await rig.runtime.handleRequest(makeWireRequest(), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;

    rig.requestCalls.length = 0;
    await rig.session.interrupt("req-stop-1");

    expect(conn.sent).toEqual([
      { action: "deny", requestId: card.id, message: "Stopped by user in Paseo.", interrupt: true },
    ]);
    expect(rig.requestCalls.filter((c) => c.method === "pane.send_keys")).toHaveLength(0);
    expect(rig.requestCalls.filter((c) => c.method === "pane.interrupt")).toHaveLength(0);
    expect(rig.events.some((e) => e.type === "request.completed" && e.requestId === "req-stop-1")).toBe(true);
    expect(rig.resolvedIds()).toContain(card.id);
    const row = rig.decisionRows().find((r) => r.id === card.id);
    expect(row?.data).toMatchObject({
      outcome: "denied",
      source: "paseo",
      transport: "hook",
      confirmation: "pending",
    });
  });

  it("hook interrupt returning uncertain emits 'Interrupt could not be confirmed' and sends ZERO pane.send_keys / pane.interrupt", async () => {
    const rig = await createRig({ status: "blocked", nativeInterrupt: true });
    await startActiveTurn(rig);

    const conn = new FakeHookConnection("stop-unc");
    await rig.runtime.handleRequest(makeWireRequest(), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));

    conn.failNextSendWith = new Error("EPIPE broken pipe");
    rig.requestCalls.length = 0;
    await rig.session.interrupt("req-stop-2");

    expect(rig.requestCalls.filter((c) => c.method === "pane.send_keys")).toHaveLength(0);
    expect(rig.requestCalls.filter((c) => c.method === "pane.interrupt")).toHaveLength(0);
    expect(
      rig.notices().some((n) => n.id === "interrupt-failed" && n.severity === "error" && n.title === "Interrupt could not be confirmed"),
    ).toBe(true);
    expect(rig.events.some((e) => e.type === "request.completed" && e.requestId === "req-stop-2")).toBe(true);
  });

  it("hook interrupt rejected BEFORE writing (e.g. identity_mismatch) DOES fall through and send Esc", async () => {
    const rig = await createRig({ status: "blocked", nativeInterrupt: false });
    await startActiveTurn(rig);

    const conn = new FakeHookConnection("stop-rej");
    await rig.runtime.handleRequest(makeWireRequest(), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));

    // Cause pre-delivery identity verification to reject BEFORE any deny byte is written
    // while keeping pane.process_info valid for the Esc fallback check.
    rig.state.instanceIdError = new ProcessInstanceError("probe_failed", "ps unavailable");
    rig.requestCalls.length = 0;

    await rig.session.interrupt("req-stop-3");

    // Hook received fallback (zero deny/allow bytes), and Stop fell through to send Esc
    expect(conn.sent).toEqual([{ action: "fallback", reason: "identity_probe_failed" }]);
    const keyCalls = rig.requestCalls.filter((c) => c.method === "pane.send_keys");
    expect(keyCalls).toHaveLength(1);
    expect(keyCalls[0]?.params).toMatchObject({ keys: ["esc"], expected_pid: OCCUPANT_PID });
  });

  it("no pending hook (none) falls through and sends Esc", async () => {
    const rig = await createRig({ status: "blocked", nativeInterrupt: false });
    await startActiveTurn(rig);

    rig.requestCalls.length = 0;
    await rig.session.interrupt("req-stop-4");

    const keyCalls = rig.requestCalls.filter((c) => c.method === "pane.send_keys");
    expect(keyCalls).toHaveLength(1);
    expect(keyCalls[0]?.params).toMatchObject({ keys: ["esc"], expected_pid: OCCUPANT_PID });
  });
});

// ---------------------------------------------------------------------------
// 7. Decision confirmation state transitions (Req 5.5)
// ---------------------------------------------------------------------------

describe("7. Decision confirmation state transitions (Req 5.5)", () => {
  it("describeDecision wording matches pending, confirmed, unconfirmed, and contradicted for Allow and Deny", () => {
    const base = {
      kind: "tool" as const,
      source: "paseo" as const,
      title: "Claude Code: Allow Bash",
      agentLabel: "Claude Code",
      transport: "hook" as const,
      at: new Date(BASE_NOW).toISOString(),
    };

    const allowPending = describeDecision({ ...base, outcome: "approved", confirmation: "pending" });
    expect(allowPending).toBe("Allow sent to Claude Code via hook");
    expect(allowPending).not.toContain("Approved");

    const denyPending = describeDecision({ ...base, outcome: "denied", confirmation: "pending" });
    expect(denyPending).toBe("Deny sent to Claude Code via hook");
    expect(denyPending).not.toContain("Denied");

    expect(describeDecision({ ...base, outcome: "approved", confirmation: "confirmed" })).toBe("Approved in Paseo");
    expect(describeDecision({ ...base, outcome: "denied", confirmation: "confirmed" })).toBe("Denied in Paseo");

    expect(describeDecision({ ...base, outcome: "approved", confirmation: "unconfirmed" })).toBe(
      "Sent via hook; Claude Code did not confirm. Check the terminal",
    );
    expect(describeDecision({ ...base, outcome: "denied", confirmation: "unconfirmed" })).toBe(
      "Sent via hook; Claude Code did not confirm. Check the terminal",
    );

    expect(describeDecision({ ...base, outcome: "approved", confirmation: "contradicted" })).toBe(
      "The terminal answered first; Paseo's choice was not applied",
    );
    expect(describeDecision({ ...base, outcome: "denied", confirmation: "contradicted" })).toBe(
      "The terminal answered first; Paseo's choice was not applied",
    );
  });

  it("evaluates all Allow & Deny confirmation state transitions accurately", () => {
    const mkTracker = (action: "allow" | "deny", overrides: Partial<HookConfirmationTracker> = {}): HookConfirmationTracker => ({
      requestId: "hook-approval:1",
      action,
      outcome: action === "allow" ? "approved" : "denied",
      optionScope: action === "allow" ? "once" : "deny",
      agentId: "",
      toolName: "Bash",
      entryTs: 1_000,
      writeStartedAt: 2_000,
      deliveredAt: 2_000,
      terminalResolvedBeforeWrite: false,
      leftBlocked: false,
      ...overrides,
    });

    const mkEvent = (event: HookEventRecord["event"], ts: number, toolName?: string): HookEventRecord => ({
      v: 1,
      id: TERMINAL_ID,
      pid: HOOK_CHILD_PID,
      event,
      agent: "claude",
      sessionId: VALID_SESSION_ID,
      ts,
      ...(toolName ? { toolName } : {}),
      ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
      fileName: `${event}-${ts}.json`,
    });

    // Allow + matching PostToolUse (ts >= deliveredAt) -> confirmed
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 2_100, "Bash")] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Allow + matching PostToolUseFailure (ts >= deliveredAt) -> confirmed
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUseFailure", 2_000, "Bash")] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Allow + window expiry (no PostToolUse) -> unconfirmed
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: { readable: true, events: [] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    // Allow + resolving event before write (entryTs <= ts < deliveredAt) -> contradicted
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 1_500, "Bash")] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("contradicted");

    // Deny + pane leaves blocked + readable lifecycle + no PostToolUse after window -> confirmed
    const denyOk = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyOk, {
        status: "working",
        lifecycle: { readable: true, events: [] },
        nowMs: 5_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull(); // still pending until window elapses
    expect(
      evaluateConfirmationTransition(denyOk, {
        status: "idle",
        lifecycle: { readable: true, events: [] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Deny + matching PostToolUse -> contradicted
    expect(
      evaluateConfirmationTransition(mkTracker("deny"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 2_500, "Bash")] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("contradicted");

    // Deny + pane stays blocked -> unconfirmed (NEVER confirmed)
    expect(
      evaluateConfirmationTransition(mkTracker("deny"), {
        status: "blocked",
        lifecycle: { readable: true, events: [] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    // Deny + unreadable lifecycle events -> unconfirmed (NEVER confirmed)
    expect(
      evaluateConfirmationTransition(mkTracker("deny"), {
        status: "idle",
        lifecycle: { readable: false, events: [] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    // Allow + fast PostToolUse between writeStartedAt and deliveredAt -> confirmed (NOT contradicted)
    expect(
      evaluateConfirmationTransition(mkTracker("allow", { writeStartedAt: 1_900, deliveredAt: 2_050 }), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 1_950, "Bash")] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Deny + pane leaves blocked temporarily then returns to blocked -> unconfirmed (NEVER confirmed)
    const denyReblocked = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyReblocked, {
        status: "working",
        lifecycle: { readable: true, events: [] },
        nowMs: 5_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyReblocked, {
        status: "blocked",
        lifecycle: { readable: true, events: [] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    // Deny + status "unknown" -> unconfirmed (NEVER confirmed)
    expect(
      evaluateConfirmationTransition(mkTracker("deny"), {
        status: "unknown",
        lifecycle: { readable: true, events: [] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");
  });

  it("bounds Deny, Stop, and Allow confirmation windows at turn boundaries (Stop / StopFailure / Interrupt / UserPromptSubmit) (#375)", () => {
    const mkTracker = (action: "allow" | "deny", overrides: Partial<HookConfirmationTracker> = {}): HookConfirmationTracker => ({
      requestId: "hook-approval:turn-bound",
      action,
      outcome: action === "allow" ? "approved" : "denied",
      optionScope: action === "allow" ? "once" : "deny",
      agentId: "",
      toolName: "Bash",
      entryTs: 1_000,
      writeStartedAt: 2_000,
      deliveredAt: 2_000,
      terminalResolvedBeforeWrite: false,
      leftBlocked: false,
      ...overrides,
    });

    const mkEvent = (
      event: HookEventRecord["event"],
      ts: number,
      opts: { toolName?: string; agentId?: string } = {},
    ): HookEventRecord => ({
      v: 1,
      id: TERMINAL_ID,
      pid: HOOK_CHILD_PID,
      event,
      agent: "claude",
      sessionId: VALID_SESSION_ID,
      ts,
      ...(opts.toolName ? { toolName: opts.toolName } : {}),
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
      fileName: `${event}-${ts}-${opts.agentId ?? "main"}.json`,
    });

    // 1. Deny in turn N followed by Stop / StopFailure / Interrupt and next-turn Bash PostToolUse within 15 s -> confirmed (NOT contradicted)
    for (const boundaryEvent of ["Stop", "StopFailure", "Interrupt"] as const) {
      const tracker = mkTracker("deny");
      expect(
        evaluateConfirmationTransition(tracker, {
          status: "working",
          lifecycle: {
            readable: true,
            events: [
              mkEvent("UserPromptSubmit", 900), // turn N's own prompt
              mkEvent(boundaryEvent, 2_500),
              mkEvent("UserPromptSubmit", 3_000),
              mkEvent("PostToolUse", 3_500, { toolName: "Bash" }),
            ],
          },
          nowMs: 4_000,
          confirmWindowMs: 15_000,
        }),
      ).toBeNull();
      expect(
        evaluateConfirmationTransition(tracker, {
          status: "idle",
          lifecycle: {
            readable: true,
            events: [
              mkEvent(boundaryEvent, 2_500),
              mkEvent("UserPromptSubmit", 3_000),
              mkEvent("PostToolUse", 3_500, { toolName: "Bash" }),
            ],
          },
          nowMs: 17_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("confirmed");
    }

    // 2. Deny bounded by UserPromptSubmit alone (even when Stop is absent) including same-ms PostToolUse -> confirmed
    const denyByPrompt = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyByPrompt, {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("UserPromptSubmit", 1_000), // turn N's own prompt at exact entryTs must NOT truncate
            mkEvent("UserPromptSubmit", 3_000),
            mkEvent("PostToolUse", 3_000, { toolName: "Bash" }),
            mkEvent("PostToolUse", 3_500, { toolName: "Bash" }),
          ],
        },
        nowMs: 4_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyByPrompt, {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [mkEvent("UserPromptSubmit", 3_000), mkEvent("PostToolUse", 3_500, { toolName: "Bash" })],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 3. Same-turn PostToolUse (<= Stop ts) still contradicts Deny, even if Stop arrived on an earlier poll
    const denySameTurnLate = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denySameTurnLate, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("Stop", 2_500)] },
        nowMs: 2_600,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denySameTurnLate, {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [mkEvent("PostToolUse", 2_500, { toolName: "Bash" }), mkEvent("Stop", 2_500)],
        },
        nowMs: 2_700,
        confirmWindowMs: 15_000,
      }),
    ).toBe("contradicted");

    // 4. Allow in turn N that never ran MUST NOT be falsely confirmed by next-turn Bash PostToolUse -> unconfirmed
    for (const boundaryEvent of ["Stop", "StopFailure", "Interrupt", "UserPromptSubmit"] as const) {
      const allowTracker = mkTracker("allow");
      expect(
        evaluateConfirmationTransition(allowTracker, {
          status: "working",
          lifecycle: {
            readable: true,
            events: [
              mkEvent(boundaryEvent, 2_500),
              mkEvent("PostToolUse", 3_500, { toolName: "Bash" }),
            ],
          },
          nowMs: 4_000,
          confirmWindowMs: 15_000,
        }),
      ).toBeNull();
      expect(
        evaluateConfirmationTransition(allowTracker, {
          status: "idle",
          lifecycle: {
            readable: true,
            events: [
              mkEvent(boundaryEvent, 2_500),
              mkEvent("PostToolUse", 3_500, { toolName: "Bash" }),
            ],
          },
          nowMs: 17_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("unconfirmed");
    }

    // 5. Allow with same-turn PostToolUse (ts <= Stop ts) still confirms even when async PostToolUse lands after Stop
    const allowLateSameTurn = mkTracker("allow");
    expect(
      evaluateConfirmationTransition(allowLateSameTurn, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("Stop", 2_500)] },
        nowMs: 2_600,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(allowLateSameTurn, {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [mkEvent("PostToolUse", 2_400, { toolName: "Bash" }), mkEvent("Stop", 2_500)],
        },
        nowMs: 2_700,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 6. Latched turn boundary survives disk event eviction (>24 events in turn N+1)
    const denyEvicted = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyEvicted, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("Stop", 2_500)] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyEvicted, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 9_500, { toolName: "Bash" })] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    const allowEvicted = mkTracker("allow");
    expect(
      evaluateConfirmationTransition(allowEvicted, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("Stop", 2_500)] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(allowEvicted, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 9_500, { toolName: "Bash" })] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    // 7. Next-turn UserPromptSubmit strictly between entryTs and writeStartedAt means turn already ended before write -> contradicted
    //    (a) Turn N prompt (<= entryTs) + Turn N+1 prompt in (entryTs, writeStartedAt)
    //    (b) Two prompts in (entryTs, writeStartedAt) (Turn N delayed + Turn N+1 before write)
    for (const action of ["allow", "deny"] as const) {
      expect(
        evaluateConfirmationTransition(mkTracker(action), {
          status: "working",
          lifecycle: {
            readable: true,
            events: [mkEvent("UserPromptSubmit", 900), mkEvent("UserPromptSubmit", 1_500)],
          },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("contradicted");
      expect(
        evaluateConfirmationTransition(mkTracker(action), {
          status: "working",
          lifecycle: {
            readable: true,
            events: [mkEvent("UserPromptSubmit", 1_050), mkEvent("UserPromptSubmit", 1_500)],
          },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("contradicted");
    }

    // 8. Missing toolName on in-turn PostToolUse is ambiguous -> unconfirmed (never confirmed or contradicted),
    // including across multi-poll disk eviction, while a Turn N+1 ambiguous PostToolUse does NOT downgrade Turn N
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 2_500)] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");
    const denyAmbigEvicted = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyAmbigEvicted, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 2_200), mkEvent("Stop", 2_500)] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyAmbigEvicted, {
        status: "idle",
        lifecycle: { readable: true, events: [] }, // ambiguous PostToolUse evicted from disk
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");
    const denyNextTurnAmbig = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyNextTurnAmbig, {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 3_500)] }, // polled before Turn N Stop lands
        nowMs: 3_600,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyNextTurnAmbig, {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("Stop", 2_500), mkEvent("PostToolUse", 3_500)] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 9. Same-ms Stop + UserPromptSubmit tie-breaker chooses the tighter exclusive UserPromptSubmit boundary
    const allowTie = mkTracker("allow");
    expect(
      evaluateConfirmationTransition(allowTie, {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 2_500),
            mkEvent("UserPromptSubmit", 2_500),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash" }),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    // 10. Backward clock skew (writeStartedAt < entryTs): prior-turn Stop / PostToolUse (< entryTs) must be ignored
    const allowClockSkew = mkTracker("allow", { entryTs: 2_000, writeStartedAt: 1_500, deliveredAt: 2_000 });
    expect(
      evaluateConfirmationTransition(allowClockSkew, {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 1_800),
            mkEvent("PostToolUse", 1_900, { toolName: "Bash" }),
          ],
        },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(allowClockSkew, {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 1_800),
            mkEvent("PostToolUse", 2_100, { toolName: "Bash" }),
          ],
        },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");
  });

  it("strictly isolates main-thread and subagent confirmation events in both directions (#375)", () => {
    const mkTracker = (
      action: "allow" | "deny",
      agentId: string,
      overrides: Partial<HookConfirmationTracker> = {},
    ): HookConfirmationTracker => ({
      requestId: `hook-approval:scope-${agentId || "main"}`,
      action,
      outcome: action === "allow" ? "approved" : "denied",
      optionScope: action === "allow" ? "once" : "deny",
      agentId,
      toolName: "Bash",
      entryTs: 1_000,
      writeStartedAt: 2_000,
      deliveredAt: 2_000,
      terminalResolvedBeforeWrite: false,
      leftBlocked: false,
      ...overrides,
    });

    const mkEvent = (
      event: HookEventRecord["event"],
      ts: number,
      opts: { toolName?: string; agentId?: string } = {},
    ): HookEventRecord => ({
      v: 1,
      id: TERMINAL_ID,
      pid: HOOK_CHILD_PID,
      event,
      agent: "claude",
      sessionId: VALID_SESSION_ID,
      ts,
      ...(opts.toolName ? { toolName: opts.toolName } : {}),
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
      fileName: `${event}-${ts}-${opts.agentId ?? "main"}.json`,
    });

    // Subagent events must NOT confirm or contradict main-thread decisions, and must NOT truncate main's turn
    expect(
      evaluateConfirmationTransition(mkTracker("allow", ""), {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 1_500, { agentId: "sub-1" }),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash", agentId: "sub-1" }),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    expect(
      evaluateConfirmationTransition(mkTracker("deny", ""), {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("PostToolUse", 1_500, { toolName: "Bash", agentId: "sub-1" }),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash", agentId: "sub-1" }),
            mkEvent("Stop", 1_600, { agentId: "sub-1" }),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Subagent Stop after writeStartedAt must NOT block main-thread's own later PostToolUse from confirming
    expect(
      evaluateConfirmationTransition(mkTracker("allow", ""), {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 2_200, { agentId: "sub-1" }),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash" }),
          ],
        },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Main-thread events (including pre-write Stop!) must NOT confirm, contradict, or truncate subagent decisions
    expect(
      evaluateConfirmationTransition(mkTracker("allow", "sub-1"), {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 1_500),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash" }),
            mkEvent("PostToolUse", 2_600, { toolName: "Bash", agentId: "sub-2" }),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    expect(
      evaluateConfirmationTransition(mkTracker("deny", "sub-1"), {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 1_500),
            mkEvent("PostToolUse", 1_600, { toolName: "Bash" }),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash" }),
            mkEvent("PostToolUse", 2_600, { toolName: "Bash", agentId: "sub-2" }),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Main-thread Stop / UserPromptSubmit after writeStartedAt must NOT block a background subagent's own PostToolUse
    expect(
      evaluateConfirmationTransition(mkTracker("allow", "sub-1"), {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 2_100),
            mkEvent("UserPromptSubmit", 2_200),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash", agentId: "sub-1" }),
          ],
        },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // Same-subagent Stop DOES bound that subagent's own confirmation window
    expect(
      evaluateConfirmationTransition(mkTracker("deny", "sub-1"), {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("Stop", 2_300, { agentId: "sub-1" }),
            mkEvent("PostToolUse", 2_500, { toolName: "Bash", agentId: "sub-1" }),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");
  });

  it("end-to-end Stop (deny + interrupt: true) followed by next-turn Bash PostToolUse settles to confirmed, not contradicted (#375)", async () => {
    const rig = await createRig({ status: "blocked", confirmWindowMs: 5_000 });
    rig.session.state.tracker.observeStatus("blocked");

    const conn = new FakeHookConnection("conf-stop-next-turn");
    await rig.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000 }), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;

    await rig.session.interrupt("req-stop-next-turn");
    expect(conn.sent).toEqual([
      { action: "deny", requestId: card.id, message: "Stopped by user in Paseo.", interrupt: true },
    ]);

    // Turn N ends with Interrupt/Stop, then Turn N+1 runs Bash inside the 5 s confirmation window.
    rig.state.nowMs = BASE_NOW + 1_500;
    rig.session.state.status = "working";
    rig.state.hookEvents = [
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "Interrupt",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 300,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "interrupt.json",
      },
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "UserPromptSubmit",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 800,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "prompt-next.json",
      },
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "PostToolUse",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 1_200,
        toolName: "Bash",
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "post-next.json",
      },
    ];
    rig.session.approvals.wake();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Must still be pending (NOT prematurely marked contradicted)
    expect(rig.decisionRows().filter((r) => r.id === card.id).at(-1)?.data.confirmation).toBe("pending");

    // Once the confirmation window elapses, settles to confirmed
    rig.state.nowMs = BASE_NOW + 6_000;
    rig.session.state.status = "idle";
    rig.session.approvals.wake();

    await vi.waitFor(() => {
      const latest = rig.decisionRows().filter((r) => r.id === card.id).at(-1);
      expect(latest?.data.confirmation).toBe("confirmed");
    });
    expect(describeDecision(rig.decisionRows().filter((r) => r.id === card.id).at(-1)!.data)).toBe("Denied in Paseo");
  });

  it("end-to-end confirmation updates emit updated timeline items, persist, and NEVER write to hook connection or terminal", async () => {
    const rig = await createRig({ status: "blocked", confirmWindowMs: 5_000 });
    const conn = new FakeHookConnection("conf-e2e");
    await rig.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000 }), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;

    await rig.session.approvals.respond(card.id, { behavior: "allow" });
    expect(conn.sent).toEqual([{ action: "allow", requestId: card.id }]);

    const initialRows = rig.decisionRows().filter((r) => r.id === card.id);
    expect(initialRows).toHaveLength(1);
    expect(initialRows[0]?.data.confirmation).toBe("pending");
    expect(describeDecision(initialRows[0]!.data)).toBe("Allow sent to Claude Code via hook");

    const persistCountBefore = rig.events.filter((e) => e.type === "session.persistence").length;
    rig.requestCalls.length = 0;

    // Matching PostToolUse arrives after delivery -> confirmation transitions to confirmed
    rig.state.nowMs = BASE_NOW + 1_000;
    rig.state.hookEvents = [
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "PostToolUse",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 500,
        toolName: "Bash",
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "post-confirm.json",
      },
    ];
    rig.session.approvals.wake();

    await vi.waitFor(() => {
      const updated = rig.decisionRows().filter((r) => r.id === card.id);
      expect(updated.length).toBeGreaterThanOrEqual(2);
      expect(updated.at(-1)?.data.confirmation).toBe("confirmed");
    });

    const latestRow = rig.decisionRows().filter((r) => r.id === card.id).at(-1)!;
    expect(describeDecision(latestRow.data)).toBe("Approved in Paseo");
    expect(latestRow.data.at).toBe(initialRows[0]!.data.at);
    expect(rig.events.filter((e) => e.type === "session.persistence").length).toBeGreaterThan(persistCountBefore);

    // Zero extra writes to hook connection or terminal
    expect(conn.sent).toHaveLength(1);
    expect(rig.requestCalls.filter((c) => c.method === "pane.send_keys")).toHaveLength(0);
    expect(rig.requestCalls.filter((c) => c.method === "pane.guarded_send_keys")).toHaveLength(0);
  });

  it("end-to-end Deny confirmation settles to unconfirmed when lifecycle store is unreadable and confirmed when pane leaves blocked with readable store", async () => {
    // 1. Unreadable lifecycle store -> unconfirmed (NEVER confirmed)
    const rigUnreadable = await createRig({ status: "blocked", confirmWindowMs: 5_000 });
    const connUnr = new FakeHookConnection("conf-deny-unr");
    await rigUnreadable.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000 }), connUnr);
    await vi.waitFor(() => expect(rigUnreadable.permissions()).toHaveLength(1));
    const cardUnr = rigUnreadable.permissions()[0]!;

    await rigUnreadable.session.approvals.respond(cardUnr.id, { behavior: "deny" });
    rigUnreadable.state.hookEvents = null; // unreadable lifecycle store
    rigUnreadable.session.state.status = "idle";
    rigUnreadable.state.nowMs = BASE_NOW + 6_000;
    rigUnreadable.session.approvals.wake();

    await vi.waitFor(() => {
      const updated = rigUnreadable.decisionRows().filter((r) => r.id === cardUnr.id);
      expect(updated.at(-1)?.data.confirmation).toBe("unconfirmed");
    });
    expect(connUnr.sent).toHaveLength(1);
    expect(rigUnreadable.requestCalls.filter((c) => c.method === "pane.send_keys")).toHaveLength(0);
    await rigUnreadable.cleanup();

    // 2. Pane leaves blocked + readable store + no PostToolUse after window -> confirmed
    const rigConfirmed = await createRig({ status: "blocked", confirmWindowMs: 5_000 });
    const connOk = new FakeHookConnection("conf-deny-ok");
    await rigConfirmed.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000 }), connOk);
    await vi.waitFor(() => expect(rigConfirmed.permissions()).toHaveLength(1));
    const cardOk = rigConfirmed.permissions()[0]!;

    await rigConfirmed.session.approvals.respond(cardOk.id, { behavior: "deny" });
    rigConfirmed.state.hookEvents = [];
    rigConfirmed.session.state.status = "working";
    rigConfirmed.state.nowMs = BASE_NOW + 6_000;
    rigConfirmed.session.approvals.wake();

    await vi.waitFor(() => {
      const updated = rigConfirmed.decisionRows().filter((r) => r.id === cardOk.id);
      expect(updated.at(-1)?.data.confirmation).toBe("confirmed");
    });
    expect(describeDecision(rigConfirmed.decisionRows().filter((r) => r.id === cardOk.id).at(-1)!.data)).toBe(
      "Denied in Paseo",
    );
    expect(connOk.sent).toHaveLength(1);
    expect(rigConfirmed.requestCalls.filter((c) => c.method === "pane.send_keys")).toHaveLength(0);
    await rigConfirmed.cleanup();
  });

  it("handles Deny + PostToolUseFailure and toolInputHash correlation without false contradicted or false confirmed (#387)", () => {
    const deniedHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: "touch qa-hook-deny.txt" })!;
    const otherHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: "ls qa-hook-deny.txt" })!;
    expect(deniedHash).toMatch(/^[0-9a-f]{32}$/);
    expect(otherHash).toMatch(/^[0-9a-f]{32}$/);
    expect(deniedHash).not.toBe(otherHash);

    const mkTracker = (
      action: "allow" | "deny",
      overrides: Partial<HookConfirmationTracker> = {},
    ): HookConfirmationTracker => ({
      requestId: `hook-approval:387-${action}`,
      action,
      outcome: action === "allow" ? "approved" : "denied",
      optionScope: action === "allow" ? "once" : "deny",
      agentId: "",
      toolName: "Bash",
      toolInputHash: deniedHash,
      entryTs: 1_000,
      writeStartedAt: 2_000,
      deliveredAt: 2_000,
      terminalResolvedBeforeWrite: false,
      leftBlocked: false,
      ...overrides,
    });

    const mkEvent = (
      event: HookEventRecord["event"],
      ts: number,
      opts: { toolName?: string; toolInputHash?: string } = {},
    ): HookEventRecord => ({
      v: 1,
      id: TERMINAL_ID,
      pid: HOOK_CHILD_PID,
      event,
      agent: "claude",
      sessionId: VALID_SESSION_ID,
      ts,
      ...(opts.toolName ? { toolName: opts.toolName } : {}),
      ...(opts.toolInputHash ? { toolInputHash: opts.toolInputHash } : {}),
      ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
      fileName: `${event}-${ts}.json`,
    });

    // 1. Deny + same-turn PostToolUseFailure with DISTINCT toolInputHash (e.g. follow-up `ls qa-hook-deny.txt` exiting 1):
    //    must NEVER settle to contradicted and must settle to confirmed once window closes.
    const denyFollowupFail = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyFollowupFail, {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUseFailure", 2_400, { toolName: "Bash", toolInputHash: otherHash })] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyFollowupFail, {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("PostToolUseFailure", 2_400, { toolName: "Bash", toolInputHash: otherHash }),
            mkEvent("Stop", 2_800),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 1b. Deny + same-turn PostToolUse with DISTINCT toolInputHash (e.g. follow-up `ls` succeeding):
    //     must NEVER settle to contradicted and must settle to confirmed.
    const denyFollowupOk = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyFollowupOk, {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [
            mkEvent("PostToolUse", 2_400, { toolName: "Bash", toolInputHash: otherHash }),
            mkEvent("Stop", 2_800),
          ],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 2. Deny + post-write PostToolUseFailure with MATCHING toolInputHash (indistinguishable from raced terminal Yes + command failure)
    //    or UNHASHED legacy hook script: must NEVER settle to contradicted ("Not applied") AND must NEVER falsely settle to confirmed -> unconfirmed.
    for (const hashOpt of [deniedHash, undefined]) {
      const tracker = mkTracker("deny");
      expect(
        evaluateConfirmationTransition(tracker, {
          status: "working",
          lifecycle: {
            readable: true,
            events: [mkEvent("PostToolUseFailure", 2_400, { toolName: "Bash", ...(hashOpt ? { toolInputHash: hashOpt } : {}) })],
          },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBeNull();
      // Even if the event file is evicted before the window closes, it must still settle to unconfirmed (never confirmed).
      expect(
        evaluateConfirmationTransition(tracker, {
          status: "idle",
          lifecycle: { readable: true, events: [mkEvent("Stop", 2_800)] },
          nowMs: 17_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("unconfirmed");
    }

    // 2b. Turn N+1 PostToolUseFailure (even matching/unhashed, polled before Turn N Stop lands) must NOT downgrade Turn N Deny.
    const denyNextTurnFail = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyNextTurnFail, {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUseFailure", 3_500, { toolName: "Bash" })] },
        nowMs: 3_600,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyNextTurnFail, {
        status: "idle",
        lifecycle: {
          readable: true,
          events: [mkEvent("Stop", 2_500), mkEvent("PostToolUseFailure", 3_500, { toolName: "Bash" })],
        },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 3. Terminal answered Yes & tool executed (PostToolUse with matching hash or legacy unhashed): STILL contradicted!
    for (const hashOpt of [deniedHash, undefined]) {
      expect(
        evaluateConfirmationTransition(mkTracker("deny"), {
          status: "working",
          lifecycle: {
            readable: true,
            events: [mkEvent("PostToolUse", 2_400, { toolName: "Bash", ...(hashOpt ? { toolInputHash: hashOpt } : {}) })],
          },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("contradicted");
    }

    // 3b. Pre-write PostToolUseFailure (entryTs <= ts < writeStartedAt) with matching/unhashed input: STILL contradicted!
    //     While a pre-write PostToolUseFailure with a DISTINCT toolInputHash does NOT contradict.
    expect(
      evaluateConfirmationTransition(mkTracker("deny"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUseFailure", 1_500, { toolName: "Bash", toolInputHash: deniedHash })] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("contradicted");
    expect(
      evaluateConfirmationTransition(mkTracker("deny"), {
        status: "idle",
        lifecycle: { readable: true, events: [mkEvent("PostToolUseFailure", 1_500, { toolName: "Bash", toolInputHash: otherHash })] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 4. Allow: matching/unhashed PostToolUse or PostToolUseFailure confirms; distinct-hash event does NOT falsely confirm Allow.
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUseFailure", 2_400, { toolName: "Bash", toolInputHash: deniedHash })] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: { readable: true, events: [mkEvent("PostToolUse", 2_400, { toolName: "Bash", toolInputHash: otherHash })] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");
  });

  it("end-to-end rig: Deny + follow-up failing Bash settles to confirmed; Deny + unhashed PostToolUseFailure settles to unconfirmed, not contradicted (#387)", async () => {
    const reqCmd = { command: "touch qa-hook-deny.txt" };
    const otherHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: "ls qa-hook-deny.txt" })!;

    // Case 1: follow-up failing Bash (distinct toolInputHash) -> confirmed
    const rigFollowup = await createRig({ status: "blocked", confirmWindowMs: 5_000 });
    const conn1 = new FakeHookConnection("conf-387-followup");
    await rigFollowup.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000, toolInput: reqCmd }), conn1);
    await vi.waitFor(() => expect(rigFollowup.permissions()).toHaveLength(1));
    const card1 = rigFollowup.permissions()[0]!;

    await rigFollowup.session.approvals.respond(card1.id, { behavior: "deny" });
    rigFollowup.session.state.status = "working";
    rigFollowup.state.nowMs = BASE_NOW + 1_000;
    rigFollowup.state.hookEvents = [
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "PostToolUseFailure",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 500,
        toolName: "Bash",
        toolInputHash: otherHash,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "fail-other.json",
      },
    ];
    rigFollowup.session.approvals.wake();
    await new Promise((r) => setTimeout(r, 30));
    expect(rigFollowup.decisionRows().filter((r) => r.id === card1.id).at(-1)?.data.confirmation).toBe("pending");

    rigFollowup.session.state.status = "idle";
    rigFollowup.state.nowMs = BASE_NOW + 6_000;
    rigFollowup.session.approvals.wake();
    await vi.waitFor(() => {
      expect(rigFollowup.decisionRows().filter((r) => r.id === card1.id).at(-1)?.data.confirmation).toBe("confirmed");
    });
    await rigFollowup.cleanup();

    // Case 2: legacy unhashed PostToolUseFailure -> unconfirmed (NEVER contradicted, NEVER confirmed)
    const rigLegacy = await createRig({ status: "blocked", confirmWindowMs: 5_000 });
    const conn2 = new FakeHookConnection("conf-387-legacy");
    await rigLegacy.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000, toolInput: reqCmd }), conn2);
    await vi.waitFor(() => expect(rigLegacy.permissions()).toHaveLength(1));
    const card2 = rigLegacy.permissions()[0]!;

    await rigLegacy.session.approvals.respond(card2.id, { behavior: "deny" });
    rigLegacy.session.state.status = "idle";
    rigLegacy.state.nowMs = BASE_NOW + 1_000;
    rigLegacy.state.hookEvents = [
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "PostToolUseFailure",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 500,
        toolName: "Bash",
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "fail-legacy.json",
      },
    ];
    rigLegacy.session.approvals.wake();
    await new Promise((r) => setTimeout(r, 30));
    expect(rigLegacy.decisionRows().filter((r) => r.id === card2.id).at(-1)?.data.confirmation).toBe("pending");

    rigLegacy.state.nowMs = BASE_NOW + 6_000;
    rigLegacy.session.approvals.wake();
    await vi.waitFor(() => {
      expect(rigLegacy.decisionRows().filter((r) => r.id === card2.id).at(-1)?.data.confirmation).toBe("unconfirmed");
    });
    expect(describeDecision(rigLegacy.decisionRows().filter((r) => r.id === card2.id).at(-1)!.data)).not.toContain(
      "terminal answered first",
    );
    await rigLegacy.cleanup();
  });

  it("does not misclassify a lone delayed Turn N UserPromptSubmit between entryTs and writeStartedAt as contradicted (#427)", () => {
    const deniedHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: "touch denied-427.txt" })!;
    const otherHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: "ls denied-427.txt" })!;

    const mkTracker = (
      action: "allow" | "deny",
      overrides: Partial<HookConfirmationTracker> = {},
    ): HookConfirmationTracker => ({
      requestId: `hook-approval:427-${action}`,
      action,
      outcome: action === "allow" ? "approved" : "denied",
      optionScope: action === "allow" ? "once" : "deny",
      agentId: "",
      toolName: "Bash",
      toolInputHash: deniedHash,
      entryTs: 1_000,
      writeStartedAt: 2_000,
      deliveredAt: 2_000,
      terminalResolvedBeforeWrite: false,
      leftBlocked: false,
      ...overrides,
    });

    const mkEvent = (
      event: HookEventRecord["event"],
      ts: number,
      opts: { toolName?: string; toolInputHash?: string } = {},
    ): HookEventRecord => ({
      v: 1,
      id: TERMINAL_ID,
      pid: HOOK_CHILD_PID,
      event,
      agent: "claude",
      sessionId: VALID_SESSION_ID,
      ts,
      ...(opts.toolName ? { toolName: opts.toolName } : {}),
      ...(opts.toolInputHash ? { toolInputHash: opts.toolInputHash } : {}),
      ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
      fileName: `${event}-${ts}.json`,
    });

    const priorTurn = [mkEvent("UserPromptSubmit", 400), mkEvent("Stop", 500)];
    const delayedCurrentPrompt = mkEvent("UserPromptSubmit", 1_050);

    // 1. Prior turn [UPS(400), Stop(500)] + delayed Turn N UPS(1_050):
    //    Deny + distinct-hash PostToolUseFailure(2_200) + Stop(2_400) -> stays null, settles to confirmed (7c)
    const deny7c = mkTracker("deny");
    const events7c = [
      ...priorTurn,
      delayedCurrentPrompt,
      mkEvent("PostToolUseFailure", 2_200, { toolName: "Bash", toolInputHash: otherHash }),
      mkEvent("Stop", 2_400),
    ];
    expect(
      evaluateConfirmationTransition(deny7c, {
        status: "working",
        lifecycle: { readable: true, events: events7c },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(deny7c, {
        status: "idle",
        lifecycle: { readable: true, events: events7c },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 2. Prior turn [UPS(400), Stop(500)] + delayed Turn N UPS(1_050):
    //    Deny + same-hash PostToolUseFailure(2_200) + Stop(2_400) -> stays null, settles to unconfirmed (7d)
    const deny7d = mkTracker("deny");
    const events7d = [
      ...priorTurn,
      delayedCurrentPrompt,
      mkEvent("PostToolUseFailure", 2_200, { toolName: "Bash", toolInputHash: deniedHash }),
      mkEvent("Stop", 2_400),
    ];
    expect(
      evaluateConfirmationTransition(deny7d, {
        status: "working",
        lifecycle: { readable: true, events: events7d },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(deny7d, {
        status: "idle",
        lifecycle: { readable: true, events: events7d },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("unconfirmed");

    // 3. Prior turn [UPS(400), Stop(500)] + delayed Turn N UPS(1_050):
    //    Allow + matching PostToolUse(2_200) -> settles to confirmed
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            ...priorTurn,
            delayedCurrentPrompt,
            mkEvent("PostToolUse", 2_200, { toolName: "Bash", toolInputHash: deniedHash }),
          ],
        },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 4. Turn 1 (no prior Stop) + lone delayed UPS(1_050) -> does NOT settle to contradicted
    const denyTurn1 = mkTracker("deny");
    expect(
      evaluateConfirmationTransition(denyTurn1, {
        status: "working",
        lifecycle: { readable: true, events: [delayedCurrentPrompt] },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(denyTurn1, {
        status: "idle",
        lifecycle: { readable: true, events: [delayedCurrentPrompt, mkEvent("Stop", 2_400)] },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");
    expect(
      evaluateConfirmationTransition(mkTracker("allow"), {
        status: "working",
        lifecycle: {
          readable: true,
          events: [
            delayedCurrentPrompt,
            mkEvent("PostToolUse", 2_200, { toolName: "Bash", toolInputHash: deniedHash }),
          ],
        },
        nowMs: 3_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 5. Delayed UPS_N(1_050) + Stop_N(2_500) + UPS_{N+1}(3_000) + PostToolUse(3_500) (7b) -> settles to confirmed
    const deny7b = mkTracker("deny");
    const events7b = [
      ...priorTurn,
      delayedCurrentPrompt,
      mkEvent("Stop", 2_500),
      mkEvent("UserPromptSubmit", 3_000),
      mkEvent("PostToolUse", 3_500, { toolName: "Bash", toolInputHash: deniedHash }),
    ];
    expect(
      evaluateConfirmationTransition(deny7b, {
        status: "working",
        lifecycle: { readable: true, events: events7b },
        nowMs: 4_000,
        confirmWindowMs: 15_000,
      }),
    ).toBeNull();
    expect(
      evaluateConfirmationTransition(deny7b, {
        status: "idle",
        lifecycle: { readable: true, events: events7b },
        nowMs: 17_000,
        confirmWindowMs: 15_000,
      }),
    ).toBe("confirmed");

    // 6. Latched sawCurrentTurnPrompt survives disk eviction:
    //    Poll 1 sees UPS_N(900); Poll 2 has UPS_N evicted and sees UPS_{N+1}(1_500) -> still contradicted
    for (const action of ["allow", "deny"] as const) {
      const evictedTracker = mkTracker(action);
      expect(
        evaluateConfirmationTransition(evictedTracker, {
          status: "working",
          lifecycle: { readable: true, events: [mkEvent("UserPromptSubmit", 900)] },
          nowMs: 2_500,
          confirmWindowMs: 15_000,
        }),
      ).toBeNull();
      expect(
        evaluateConfirmationTransition(evictedTracker, {
          status: "working",
          lifecycle: { readable: true, events: [mkEvent("UserPromptSubmit", 1_500)] },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("contradicted");
    }

    // 7. Safety invariant: real "terminal answered first" still -> contradicted even with a lone delayed UPS(1_050)
    for (const action of ["allow", "deny"] as const) {
      expect(
        evaluateConfirmationTransition(mkTracker(action), {
          status: "working",
          lifecycle: {
            readable: true,
            events: [
              ...priorTurn,
              delayedCurrentPrompt,
              mkEvent("PostToolUse", 1_500, { toolName: "Bash", toolInputHash: deniedHash }),
            ],
          },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("contradicted");
      expect(
        evaluateConfirmationTransition(mkTracker(action), {
          status: "working",
          lifecycle: {
            readable: true,
            events: [...priorTurn, delayedCurrentPrompt, mkEvent("Stop", 1_500)],
          },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("contradicted");
      expect(
        evaluateConfirmationTransition(mkTracker(action, { terminalResolvedBeforeWrite: true }), {
          status: "working",
          lifecycle: { readable: true, events: [...priorTurn, delayedCurrentPrompt] },
          nowMs: 3_000,
          confirmWindowMs: 15_000,
        }),
      ).toBe("contradicted");
    }
  });

  it("end-to-end rig: Deny with delayed Turn N UserPromptSubmit between entryTs and writeStartedAt settles to confirmed, not contradicted (#427)", async () => {
    const reqCmd = { command: "touch denied-427.txt" };
    const otherHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: "ls denied-427.txt" })!;

    const rig = await createRig({ status: "blocked", confirmWindowMs: 5_000 });
    const conn = new FakeHookConnection("conf-427-delayed-ups");
    await rig.runtime.handleRequest(makeWireRequest({ ts: BASE_NOW - 1_000, toolInput: reqCmd }), conn);
    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;

    const preWriteEvents: HookEventRecord[] = [
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "UserPromptSubmit",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW - 16_000,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "ups-prior.json",
      },
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "Stop",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW - 15_000,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "stop-prior.json",
      },
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "UserPromptSubmit",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW - 950,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "ups-delayed-current.json",
      },
    ];
    rig.state.hookEvents = preWriteEvents;

    await rig.session.approvals.respond(card.id, { behavior: "deny" });
    expect(conn.sent).toHaveLength(1);
    expect(conn.sent[0]?.action).toBe("deny");

    rig.session.state.status = "working";
    rig.state.nowMs = BASE_NOW + 1_000;
    rig.state.hookEvents = [
      ...preWriteEvents,
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "PostToolUseFailure",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 500,
        toolName: "Bash",
        toolInputHash: otherHash,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "fail-other-427.json",
      },
      {
        v: 1,
        id: TERMINAL_ID,
        pid: HOOK_CHILD_PID,
        event: "Stop",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        ts: BASE_NOW + 700,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID],
        fileName: "stop-427.json",
      },
    ];
    rig.session.approvals.wake();
    await new Promise((r) => setTimeout(r, 30));
    expect(rig.decisionRows().filter((r) => r.id === card.id).at(-1)?.data.confirmation).toBe("pending");

    rig.session.state.status = "idle";
    rig.state.nowMs = BASE_NOW + 6_000;
    rig.session.approvals.wake();
    await vi.waitFor(() => {
      expect(rig.decisionRows().filter((r) => r.id === card.id).at(-1)?.data.confirmation).toBe("confirmed");
    });
    expect(describeDecision(rig.decisionRows().filter((r) => r.id === card.id).at(-1)!.data)).toBe("Denied in Paseo");
    await rig.cleanup();
  });
});

// ---------------------------------------------------------------------------
// 8. index.server.ts lifecycle wiring
// ---------------------------------------------------------------------------

describe("8. index.server.ts HookDecisionServer lifecycle wiring", () => {
  it("starts HookDecisionServer at 0600 on PASEO_MUX_HOOK_SOCKET, dispatches unknown agent with fallback/unsupported_agent, and stop() sends server_stopping & unlinks socket", async () => {
    const tmpDir = makeShortTmpDir("pmx-idx-");
    const socketPath = path.join(tmpDir, "hook", "s");
    const prevSocketEnv = process.env.PASEO_MUX_HOOK_SOCKET;
    process.env.PASEO_MUX_HOOK_SOCKET = socketPath;

    let stop: (() => void) | null = null;
    try {
      stop = contribute({
        registerProvider: vi.fn(),
        registerSettings: () => ({ subscribe: () => () => {} }),
        handle: vi.fn(),
        addHook: vi.fn(() => () => {}),
      } as unknown as PluginServerContext);

      // Wait for async hookServer.start() to bind & harden to 0600
      await vi.waitFor(() => {
        const st = fs.lstatSync(socketPath);
        expect(st.isSocket()).toBe(true);
        if (process.platform !== "win32") {
          expect(st.mode & 0o777).toBe(0o600);
        }
      });

      // Unknown agent -> immediate fallback/unsupported_agent
      const unknownReply = await sendLineAndReadReply(socketPath, {
        v: 1,
        nonce: "idx-unk-1",
        agent: "unknown-agent",
        event: "PermissionRequest",
      });
      expect(unknownReply).toEqual({
        v: 1,
        nonce: "idx-unk-1",
        action: "fallback",
        reason: "unsupported_agent",
      });

      // Open a waiting connection right before stop(), then call stop()
      const waitingSocket = net.connect({ path: socketPath });
      await new Promise<void>((resolve, reject) => {
        waitingSocket.once("connect", () => resolve());
        waitingSocket.once("error", reject);
      });
      const stoppingReplyPromise = new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => {
          waitingSocket.destroy();
          reject(new Error("Timed out waiting for server_stopping fallback"));
        }, 3_000);
        waitingSocket.on("data", (chunk) => {
          buf += chunk.toString("utf8");
        });
        waitingSocket.once("end", () => {
          clearTimeout(timer);
          resolve(buf);
        });
        waitingSocket.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      // Give server a tick to register the accepted connection in activeConnections
      await new Promise((resolve) => setTimeout(resolve, 30));

      stop();
      stop = null;

      const stoppingText = await stoppingReplyPromise;
      expect(JSON.parse(stoppingText.trim())).toEqual({
        v: 1,
        nonce: "",
        action: "fallback",
        reason: "server_stopping",
      });

      await vi.waitFor(() => {
        expect(fs.existsSync(socketPath)).toBe(false);
      });
    } finally {
      stop?.();
      if (prevSocketEnv === undefined) delete process.env.PASEO_MUX_HOOK_SOCKET;
      else process.env.PASEO_MUX_HOOK_SOCKET = prevSocketEnv;
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Non-once allow fallback & isolation on hook-backed approvals (#440)
// ---------------------------------------------------------------------------

describe("9. Non-once allow fallback & isolation on hook-backed approvals (#440)", () => {
  const makeTarget = (sessionId = VALID_SESSION_ID) => ({
    pid: OCCUPANT_PID,
    ref: { kind: "id" as const, value: sessionId },
    instanceId: INSTANCE_ID_1,
  });

  it("falls back main-thread hook on session & persistent allow without ever calling broker.resolve or emitting allow/updatedPermissions, allowing screen takeover", async () => {
    const rig = await createRig({ initialScreen: DIALOG_BASH_1 });
    const ctx = { pane: rig.session.observation, status: "blocked" as const };
    const resolveSpy = vi.spyOn(rig.broker, "resolve");

    for (const option of [
      { index: 1, label: "Yes, allow this command for this session", scope: "session" as const },
      { index: 1, label: "Yes, and always allow access to /tmp/pmx-workspace from this project", scope: "persistent" as const },
      { index: 0, label: "Yes, I trust this folder", scope: "once" as const, workspaceTrust: true },
    ]) {
      const conn = new FakeHookConnection(`nonce-${option.scope}-${option.workspaceTrust ? "trust" : "tool"}`);
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      const pending = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID });
      expect(pending).toHaveLength(1);
      const hookId = pending[0]!.requestId;

      // While hook is active, snapshotApprovals suppresses the terminal screen card.
      const beforeSnap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, ctx);
      expect(beforeSnap).not.toBe("unsupported");
      if (beforeSnap !== "unsupported") {
        expect(beforeSnap.pending.map((p) => p.id)).toEqual([hookId]);
      }

      const res = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        hookId,
        { type: "allow", option },
        undefined,
        ctx,
      );
      expect(res).toEqual({
        type: "rejected",
        code: "unsafe_selection",
        message: "Hook approvals only support one-time allow; falling back to the terminal dialog.",
      });
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
      expect(JSON.stringify(conn.sent)).not.toContain("updatedPermissions");
      expect(JSON.stringify(conn.sent)).not.toContain("updatedInput");
      expect(rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID })).toEqual([]);

      // Subsequent snapshotApprovals is no longer suppressed and surfaces the screen dialog.
      const afterSnap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, ctx);
      expect(afterSnap).not.toBe("unsupported");
      if (afterSnap !== "unsupported") {
        expect(afterSnap.pending.some((p) => p.id.startsWith("tui-approval:") && p.kind === "tool" && p.transport === "screen")).toBe(true);
      }
    }

    await rig.cleanup();
  });

  it("keeps explicit once allow and deny on hook-backed approvals working identically", async () => {
    const rig = await createRig();
    const ctx = { pane: rig.session.observation, status: "blocked" as const };

    const connAllow = new FakeHookConnection("nonce-once-opt");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connAllow.nonce }), connAllow);
    const allowId = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID })[0]!.requestId;

    const allowRes = await rig.runtime.approvalSupport.resolveApproval!(
      makeTarget(),
      allowId,
      { type: "allow", option: { index: 0, label: "Yes", scope: "once" } },
      undefined,
      ctx,
    );
    expect(allowRes.type).toBe("resolved");
    expect(connAllow.sent).toEqual([{ action: "allow", requestId: allowId }]);

    const connDeny = new FakeHookConnection("nonce-deny-normal");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connDeny.nonce }), connDeny);
    const denyId = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID })[0]!.requestId;

    const denyRes = await rig.runtime.approvalSupport.resolveApproval!(
      makeTarget(),
      denyId,
      { type: "deny", feedback: "Not now" },
      undefined,
      ctx,
    );
    expect(denyRes.type).toBe("resolved");
    expect(connDeny.sent).toEqual([{ action: "deny", requestId: denyId, message: "Not now" }]);

    await rig.cleanup();
  });

  it("falls back only the targeted subagent hook without disturbing a waiting main-thread hook", async () => {
    const rig = await createRig();
    const ctx = { pane: rig.session.observation, status: "blocked" as const };

    const connMain = new FakeHookConnection("nonce-main-keep");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connMain.nonce }), connMain);
    const mainId = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID, agentId: "" })[0]!.requestId;

    const connSub = new FakeHookConnection("nonce-sub-fb");
    await rig.runtime.handleRequest(
      makeWireRequest({ nonce: connSub.nonce, agentId: "sub-agent-1", agentType: "Explore" }),
      connSub,
    );
    const subId = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID, agentId: "sub-agent-1" })[0]!.requestId;

    const res = await rig.runtime.approvalSupport.resolveApproval!(
      makeTarget(),
      subId,
      { type: "allow", option: { index: 1, label: "Yes, and always allow access to /tmp/pmx-workspace from this project", scope: "persistent" } },
      undefined,
      ctx,
    );
    expect(res).toMatchObject({ type: "rejected", code: "unsafe_selection" });
    expect(connSub.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(connMain.sent).toEqual([]);
    expect(rig.broker.get(mainId)?.state).toBe("waiting");

    await rig.cleanup();
  });

  it("handles missing, expired, already-resolved, cross-pane, wrong-session, and send-error edge cases with zero allow bytes", async () => {
    const rig = await createRig();
    const ctx = { pane: rig.session.observation, status: "blocked" as const };
    const persistentDecision = {
      type: "allow" as const,
      option: { index: 1, label: "Yes, and always allow access to /tmp/pmx-workspace from this project", scope: "persistent" as const },
    };

    // 1. Unknown / missing ID -> not_pending
    expect(
      await rig.runtime.approvalSupport.resolveApproval!(makeTarget(), `${HOOK_REQUEST_ID_PREFIX}missing`, persistentDecision, undefined, ctx),
    ).toMatchObject({ type: "rejected", code: "not_pending" });

    // 2. Expired / disconnected hook -> not_pending
    const connGone = new FakeHookConnection("nonce-gone");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connGone.nonce }), connGone);
    const goneId = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID })[0]!.requestId;
    connGone.simulateDisconnect();
    expect(
      await rig.runtime.approvalSupport.resolveApproval!(makeTarget(), goneId, persistentDecision, undefined, ctx),
    ).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(connGone.sent).toEqual([]);

    // 3. Already resolved hook -> already_resolved
    const connDone = new FakeHookConnection("nonce-done");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connDone.nonce }), connDone);
    const doneId = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID })[0]!.requestId;
    expect((await rig.runtime.approvalSupport.resolveApproval!(makeTarget(), doneId, { type: "allow" }, undefined, ctx)).type).toBe("resolved");
    expect(
      await rig.runtime.approvalSupport.resolveApproval!(makeTarget(), doneId, persistentDecision, undefined, ctx),
    ).toMatchObject({ type: "rejected", code: "already_resolved" });
    expect(connDone.sent).toEqual([{ action: "allow", requestId: doneId }]);

    // 4. Cross-pane and wrong-session -> identity_mismatch without cancelling waiting hook
    const connOwned = new FakeHookConnection("nonce-owned");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: connOwned.nonce }), connOwned);
    const ownedId = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID })[0]!.requestId;

    const otherPaneCtx = {
      ...ctx,
      pane: { ...rig.session.observation, terminalId: "tmux:%999" },
    };
    expect(
      await rig.runtime.approvalSupport.resolveApproval!(makeTarget(), ownedId, persistentDecision, undefined, otherPaneCtx),
    ).toMatchObject({ type: "rejected", code: "identity_mismatch" });
    expect(
      await rig.runtime.approvalSupport.resolveApproval!(makeTarget(OTHER_SESSION_ID), ownedId, persistentDecision, undefined, ctx),
    ).toMatchObject({ type: "rejected", code: "identity_mismatch" });
    expect(connOwned.sent).toEqual([]);
    expect(rig.broker.get(ownedId)?.state).toBe("waiting");

    // 5. send("fallback") throws -> destroys socket, returns unsafe_selection, zero allow bytes
    connOwned.failNextSendWith = new Error("EPIPE");
    const errRes = await rig.runtime.approvalSupport.resolveApproval!(makeTarget(), ownedId, persistentDecision, undefined, ctx);
    expect(errRes).toMatchObject({ type: "rejected", code: "unsafe_selection" });
    expect(connOwned.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(connOwned.isOpen).toBe(false);
    expect(rig.broker.get(ownedId)?.state).toBe("cancelled");

    await rig.cleanup();
  });

  it("withdraws the hook card cleanly via ApprovalController without falsifying confirmation and surfaces the screen card", async () => {
    const rig = await createRig({ initialScreen: DIALOG_BASH_1 });
    const conn = new FakeHookConnection("nonce-ctrl-non-once");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

    await vi.waitFor(() => {
      expect(rig.permissions().some((p) => p.id.startsWith(HOOK_REQUEST_ID_PREFIX))).toBe(true);
    });
    const hookCard = rig.permissions().find((p) => p.id.startsWith(HOOK_REQUEST_ID_PREFIX))!;

    // Forward a non-once allow option through the real ApprovalController -> runtime.approvalSupport.resolveApproval path.
    const realResolve = rig.session.adapter.resolveApproval!;
    rig.session.adapter.resolveApproval = (target, id, decision, signal, ctx) =>
      realResolve(
        target,
        id,
        decision.type === "allow"
          ? { type: "allow", option: { index: 1, label: "Yes, and always allow access to /tmp/pmx-workspace from this project", scope: "persistent" } }
          : decision,
        signal,
        ctx,
      );

    await rig.session.approvals.respond(hookCard.id, { behavior: "allow" });

    // Hook received strictly fallback, never allow/updatedPermissions.
    expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);

    // Hook card withdrawn cleanly (never re-emitted, never stuck, no pending/confirmed confirmation).
    expect(rig.resolvedIds()).toContain(hookCard.id);
    expect(rig.permissions().filter((p) => p.id === hookCard.id)).toHaveLength(1);
    const hookRows = rig.decisionRows().filter((r) => r.id === hookCard.id);
    expect(hookRows).toHaveLength(1);
    expect(hookRows[0]!.data).toMatchObject({
      outcome: "withdrawn",
      source: "system",
      transport: "hook",
    });
    expect(hookRows[0]!.data.confirmation).toBeUndefined();
    expect(rig.notices().some((n) => n.id === "approval-not-sent" && !n.description?.includes("(unsafe_selection)"))).toBe(true);

    // Wake triggered by fallback immediately surfaces the terminal screen card.
    await vi.waitFor(() => {
      expect(rig.permissions().some((p) => p.id.startsWith("tui-approval:"))).toBe(true);
    });

    await rig.cleanup();
  });
});
