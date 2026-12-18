import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderPermissionRequest,
} from "@getpaseo/plugin/server/provider";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import type { HookEventRecord } from "../server/backend/hook-events.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  createClaudeHookApprovalRuntime,
} from "../server/harness/claude/hook-approval-decision.js";
import { computeHookToolInputHash } from "../server/harness/claude/hook-approval-format.js";
import type { HarnessAdapter, HookApprovalRuntime } from "../server/harness/types.js";
import { HOOK_REQUEST_ID_PREFIX, HookDecisionBroker } from "../server/hook-decision-broker.js";
import type {
  HookDecisionConnection,
  HookDecisionReply,
  HookWireRequest,
} from "../server/hook-decision-protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { DECISION_ROW_KIND, DecisionRowSchema } from "../shared/decision.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const VALID_SESSION_ID = "550e8400-e29b-41d4-a716-446655440000";
const BASE_NOW = 1_765_611_800_000;
const PROCESS_START_MS = BASE_NOW - 100_000;
const OCCUPANT_PID = 41200;
const OTHER_PID = 55555;
const HOOK_CHILD_PID = 41234;
const INSTANCE_ID_1 = `${OCCUPANT_PID}@Mon Dec 13 10:00:00 2026`;
const TERMINAL_ID = "tmux:%7";
const PASEO_AGENT_ID = "agent-claude-1";

const BASH_FIXTURE = loadStaticTuiFixture("claude", "approval-bash").screen;
const BASH_FIXTURE_CMD = "touch PASEO_TUI_FIXTURE.txt";
const WRITE_FIXTURE = loadStaticTuiFixture("claude", "approval-write").screen;

const BASH_FIXTURE_OPT2 = BASH_FIXTURE.replace(
  " ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
  "   1. Yes\n ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project",
);
const BASH_ONCE_ONLY_FIXTURE = BASH_FIXTURE.replace(
  [
    "   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
    "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
    "   4. No",
  ].join("\n"),
  "   2. No",
);

class FakeHookConnection implements HookDecisionConnection {
  readonly sent: HookDecisionReply[] = [];
  private _open = true;
  private _replied = false;
  private readonly closeListeners = new Set<() => void>();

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
    toolInput: { command: BASH_FIXTURE_CMD },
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
    cwd: "/tmp/pmx-workspace",
    revision: 1,
    ...overrides,
  };
}

function makeProcessInfo(overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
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

function makeTarget(pid = OCCUPANT_PID, instanceId = INSTANCE_ID_1) {
  return {
    pid,
    ref: { kind: "id" as const, value: VALID_SESSION_ID },
    instanceId,
  };
}

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeCleanups.length > 0) {
    await activeCleanups.pop()!();
  }
});

interface SessionHandle {
  readonly session: MuxHarnessSession;
  readonly events: ProviderEvent[];
  readonly releasePollSleep: (count?: number) => Promise<void>;
  readonly permissions: () => ProviderPermissionRequest[];
  readonly hookPermissions: () => ProviderPermissionRequest[];
  readonly notices: () => Array<Extract<ProviderEvent, { type: "session.notice" }>["notice"]>;
  readonly decisionRows: () => Array<{ id: string; data: ReturnType<typeof DecisionRowSchema.parse> }>;
}

interface ReviewRig {
  broker: HookDecisionBroker;
  runtime: HookApprovalRuntime;
  openSessions: OpenSessions;
  primary: SessionHandle;
  agent: AgentInfo;
  sentKeys: string[][];
  state: {
    nowMs: number;
    processInfo: PaneProcessInfo;
    instanceIdByPid: Map<number, string>;
    startTimeMs: number | null;
    hookEvents: HookEventRecord[] | null;
    screens: string[];
    cursorIdx: number;
    screenOverride: string | null;
    onAfterFirstKey?: () => void;
    onReadProcessInstanceId?: (pid: number) => Promise<string | undefined> | string | undefined;
  };
  addPeerSession: (sessionId?: string, paseoAgentId?: string) => Promise<SessionHandle>;
  cleanup: () => Promise<void>;
}

async function createReviewRig(opts: {
  status?: AgentInfo["agent_status"];
  screens?: string[];
} = {}): Promise<ReviewRig> {
  const screens = opts.screens ?? [BASH_FIXTURE, BASH_FIXTURE_OPT2];
  const state: ReviewRig["state"] = {
    nowMs: BASE_NOW,
    processInfo: makeProcessInfo(),
    instanceIdByPid: new Map([[OCCUPANT_PID, INSTANCE_ID_1]]),
    startTimeMs: PROCESS_START_MS,
    hookEvents: [],
    screens,
    cursorIdx: 0,
    screenOverride: null,
  };
  const agent = makeClaudeAgent({ agent_status: opts.status ?? "blocked" });
  const broker = new HookDecisionBroker({ now: () => state.nowMs });
  const openSessions = new OpenSessions();
  const sentKeys: string[][] = [];

  const runtime = createClaudeHookApprovalRuntime({
    broker,
    openSessions,
    hasActiveViewer: () => true,
    getWaitSeconds: () => DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
    now: () => state.nowMs,
    sleep: async () => {},
    navSettleDelaysMs: [1, 1],
    readProcessInstanceId: async (pid) => {
      const override = await state.onReadProcessInstanceId?.(pid);
      if (typeof override === "string") return override;
      return state.instanceIdByPid.get(pid) ?? `${pid}@unknown`;
    },
    readProcessStartTimeMs: async () => state.startTimeMs,
    readHookEvents: async () => state.hookEvents,
    host: { home: "/tmp", env: {} },
  });

  const currentScreen = () => state.screenOverride ?? state.screens[state.cursorIdx] ?? "";
  const createdSessions: MuxHarnessSession[] = [];

  const makeSessionHandle = async (sessId: string, paseoAgentId: string): Promise<SessionHandle> => {
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "run command" }]);
    const fakeBase = makeFakeAdapter(store);
    const adapter: HarnessAdapter = {
      ...claudeAdapter,
      ...runtime.approvalSupport,
      resolveTranscript: async (ref) => (ref ? { path: `/tmp/${ref.value}.jsonl`, nativeSessionKey: ref.value } : null),
      openTranscript: (locator) => fakeBase.openTranscript(locator),
      inspectInput: async (target) => ({ pid: target.pid, instanceId: INSTANCE_ID_1 }),
      readCatalog: undefined,
      listCommands: undefined,
    };

    const events: ProviderEvent[] = [];
    const pollSleepWaiters: Array<() => void> = [];

    const session = new MuxHarnessSession(sessId, bindingOf(agent, adapter), {
      adapter,
      now: () => state.nowMs,
      listAgents: async () => [structuredClone(agent)],
      capabilities: () => ({
        terminalAttach: true,
        ansiScreenRead: true,
        guardedWrite: "best-effort" as const,
        nativeInterrupt: false,
        closePane: true,
        processIdentity: { local: true, remote: false },
      }),
      request: mockBackendRequest(async (method, params = {}) => {
        if (method === "agent.get") return { type: "agent_info", agent: structuredClone(agent) };
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: structuredClone(state.processInfo) };
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: TERMINAL_ID, text: currentScreen(), source: "visible" } };
        if (method === "pane.guarded_send_keys") {
          const keys = [...(params.keys as string[])];
          const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
          const snap = currentScreen();
          if (params.expected_screen_hash !== hashGuardedScreen(snap, hashMode)) {
            return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
          }
          sentKeys.push(keys);
          if (keys.length === 1 && keys[0] === "down" && state.cursorIdx < state.screens.length - 1) {
            state.cursorIdx += 1;
          } else if (keys.length === 1 && keys[0] === "up" && state.cursorIdx > 0) {
            state.cursorIdx -= 1;
          }
          if (sentKeys.length === 1 && state.onAfterFirstKey) {
            state.onAfterFirstKey();
          }
          return { type: "ok", mode: "best-effort" };
        }
        return { type: "agent_prompted", agent: structuredClone(agent) };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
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

    await session.open({ cwd: agent.cwd ?? "/tmp/pmx-workspace", env: { PASEO_AGENT_ID: paseoAgentId }, mcpServers: {}, settings: {}, persist: true }, "skip");
    await session.live.reconcile();
    openSessions.add(session);
    createdSessions.push(session);

    return {
      session,
      events,
      releasePollSleep: async (count = 1) => {
        for (let i = 0; i < count; i++) {
          const next = pollSleepWaiters.shift();
          if (next) next();
        }
        await Promise.resolve();
        await Promise.resolve();
      },
      permissions: () => events.flatMap((e) => (e.type === "session.permission" ? [e.request] : [])),
      hookPermissions: () =>
        events.flatMap((e) =>
          e.type === "session.permission" && e.request.id.startsWith(HOOK_REQUEST_ID_PREFIX) ? [e.request] : [],
        ),
      notices: () => events.flatMap((e) => (e.type === "session.notice" ? [e.notice] : [])),
      decisionRows: () =>
        events.flatMap((e) =>
          e.type === "timeline.item" && e.item.type === "plugin" && e.item.kind === DECISION_ROW_KIND
            ? [{ id: e.item.id, data: DecisionRowSchema.parse(e.item.data) }]
            : [],
        ),
    };
  };

  const primary = await makeSessionHandle("sess-primary", PASEO_AGENT_ID);

  const cleanup = async () => {
    for (const s of createdSessions) {
      openSessions.delete(s);
      s.close();
    }
    runtime.stop?.();
    await broker.stop("test_cleanup");
  };
  activeCleanups.push(cleanup);

  return {
    broker,
    runtime,
    openSessions,
    primary,
    agent,
    sentKeys,
    state,
    addPeerSession: (sessId = "sess-peer", paseoAgentId = "agent-claude-2") => makeSessionHandle(sessId, paseoAgentId),
    cleanup,
  };
}

describe("PR #454 review fixes: hook->screen handoff (#2, #3, #4, #6)", () => {
  describe("Finding #2 (SECURITY): per-request identity & lifecycle verification in handoff Phase A & Phase B", () => {
    it("refuses Phase A handoff with ZERO fallback and ZERO keys when entry ancestors no longer include live foreground", async () => {
      const rig = await createReviewRig();
      const conn = new FakeHookConnection("nonce-f2-ancestors");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const card = rig.primary.hookPermissions()[0]!;
      expect(card.actions!.length).toBeGreaterThan(2);

      // Foreground process replaced by OTHER_PID (not in entry.ancestors [HOOK_CHILD_PID, OCCUPANT_PID, 1000]),
      // even when live process_info & target agree on OTHER_PID and instanceId stays INSTANCE_ID_1 so
      // `verifyHookScreenHandoffPreconditions` alone would pass without per-request ancestor verification.
      rig.state.instanceIdByPid.set(OTHER_PID, INSTANCE_ID_1);
      rig.state.processInfo = makeProcessInfo({
        foreground_process_group_id: OTHER_PID,
        foreground_processes: [{ pid: OTHER_PID, name: "claude", argv: ["claude"] }],
      });
      const fallbackSpy = vi.spyOn(rig.broker, "fallback");

      const res = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(OTHER_PID, INSTANCE_ID_1),
        card.id,
        {
          type: "allow",
          option: {
            index: 2,
            label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
            scope: "persistent",
          },
        },
        undefined,
        { pane: rig.primary.session.observation, status: "blocked" },
      );

      // Must fail closed before touching broker.fallback or sending any keys.
      expect(res).toMatchObject({ type: "rejected", code: "identity_mismatch", stillPending: true });
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(conn.sent).toEqual([]);
      expect(rig.sentKeys).toEqual([]);
      expect(rig.broker.get(card.id)?.state).toBe("waiting");
    });

    it("refuses Phase A handoff with ZERO fallback and ZERO keys when process start time makes entry.ts stale", async () => {
      const rig = await createReviewRig();
      const conn = new FakeHookConnection("nonce-f2-stale-ts");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const card = rig.primary.hookPermissions()[0]!;

      // Process start time is now >= entry.ts (PID recycled / stale entry timestamp).
      rig.state.startTimeMs = BASE_NOW;
      const fallbackSpy = vi.spyOn(rig.broker, "fallback");

      const res = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        card.id,
        {
          type: "allow",
          option: {
            index: 2,
            label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
            scope: "persistent",
          },
        },
        undefined,
        { pane: rig.primary.session.observation, status: "blocked" },
      );

      expect(res).toMatchObject({ type: "rejected", code: "identity_mismatch", stillPending: true });
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(conn.sent).toEqual([]);
      expect(rig.sentKeys).toEqual([]);
      expect(rig.broker.get(card.id)?.state).toBe("waiting");
    });

    it("refuses Phase A handoff with ZERO fallback and ZERO keys when PostToolUse for toolInputHash is already seen", async () => {
      const rig = await createReviewRig();
      const conn = new FakeHookConnection("nonce-f2-posttool");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const card = rig.primary.hookPermissions()[0]!;
      const toolInputHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: BASH_FIXTURE_CMD });

      rig.state.hookEvents = [
        {
          v: 1,
          id: "%7",
          fileName: "ev-posttool.json",
          ts: BASE_NOW - 500,
          event: "PostToolUse",
          agent: "claude",
          sessionId: VALID_SESSION_ID,
          toolName: "Bash",
          ...(toolInputHash ? { toolInputHash } : {}),
          pid: HOOK_CHILD_PID,
          ancestors: [HOOK_CHILD_PID, OCCUPANT_PID, 1000],
        },
      ];
      const fallbackSpy = vi.spyOn(rig.broker, "fallback");

      const res = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        card.id,
        {
          type: "allow",
          option: {
            index: 2,
            label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
            scope: "persistent",
          },
        },
        undefined,
        { pane: rig.primary.session.observation, status: "blocked" },
      );

      expect(res).toMatchObject({ type: "rejected", code: "already_resolved" });
      expect("stillPending" in res && res.stillPending).toBeFalsy();
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(conn.sent).toEqual([]);
      expect(rig.sentKeys).toEqual([]);
      expect(rig.broker.get(card.id)?.state).toBe("waiting");
    });

    it("refuses Phase B post-fallback with ZERO keys if PostToolUse arrives during broker.fallback", async () => {
      const rig = await createReviewRig();
      const conn = new FakeHookConnection("nonce-f2-phaseb-posttool");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const card = rig.primary.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;
      const toolInputHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: BASH_FIXTURE_CMD });

      const origFallback = rig.broker.fallback.bind(rig.broker);
      vi.spyOn(rig.broker, "fallback").mockImplementationOnce(async (requestId, reason) => {
        const res = await origFallback(requestId, reason);
        rig.state.hookEvents = [
          {
            v: 1,
            id: "%7",
            fileName: "ev-posttool-phaseb.json",
            ts: BASE_NOW - 100,
            event: "PostToolUse",
            agent: "claude",
            sessionId: VALID_SESSION_ID,
            toolName: "Bash",
            ...(toolInputHash ? { toolInputHash } : {}),
            pid: HOOK_CHILD_PID,
            ancestors: [HOOK_CHILD_PID, OCCUPANT_PID, 1000],
          },
        ];
        return res;
      });

      await rig.primary.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });

      expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
      expect(rig.sentKeys).toEqual([]);
      const row = rig.primary.decisionRows().find((r) => r.id === card.id);
      expect(row?.data.outcome).toBe("withdrawn");
    });
  });

  describe("Finding #3: in-flight verifying/delivering card stays under its stable cardId", () => {
    it("does NOT reissue a bound card under #<rev> when another waiting hook triggers a screen read while verifying", async () => {
      const rig = await createReviewRig();
      const conn1 = new FakeHookConnection("nonce-f3-1");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn1.nonce }), conn1);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const boundCard = rig.primary.hookPermissions()[0]!;
      expect(boundCard.id).not.toContain("#");
      expect(boundCard.actions!.length).toBeGreaterThan(2);

      // Pause resolveApproval inside verifyBeforeDelivery so conn1 stays in `verifying`.
      let releaseVerify!: () => void;
      let verifyEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        verifyEntered = resolve;
      });
      rig.state.onReadProcessInstanceId = async (pid) => {
        verifyEntered();
        await new Promise<void>((resolve) => {
          releaseVerify = resolve;
        });
        return rig.state.instanceIdByPid.get(pid) ?? INSTANCE_ID_1;
      };

      const resolvePromise = rig.primary.session.approvals.respond(boundCard.id, {
        behavior: "allow",
        selectedActionId: "allow",
      });
      await enteredPromise;
      expect(rig.broker.get(boundCard.id)?.state).toBe("verifying");

      // Stop pausing subsequent instanceId checks so a second waiting hook can be admitted & trigger screen read.
      rig.state.onReadProcessInstanceId = undefined;
      const conn2 = new FakeHookConnection("nonce-f3-2");
      await rig.runtime.handleRequest(
        makeWireRequest({ nonce: conn2.nonce, toolInput: { command: "echo second-hook" } }),
        conn2,
      );

      // Poll while hook 1 is still in `verifying` and hook 2 (`waiting`) triggers `parsedScreenDialog`.
      const midSnap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
        pane: rig.primary.session.observation,
        status: "blocked",
      });
      expect(midSnap).not.toBe("unsupported");
      if (midSnap !== "unsupported") {
        const hook1Pending = midSnap.pending.find((p) => p.id.startsWith(boundCard.id));
        expect(hook1Pending?.id).toBe(boundCard.id);
        expect(hook1Pending?.kind === "tool" ? hook1Pending.supersedes : undefined).toBeUndefined();
      }
      // No `#1` duplicate card emitted for hook 1!
      expect(rig.primary.hookPermissions().some((p) => p.id === `${boundCard.id}#1`)).toBe(false);

      // Finish resolving hook 1 -> settles cleanly with zero "Decided in the terminal" phantom card.
      releaseVerify();
      await resolvePromise;
      await rig.primary.releasePollSleep(1);
      expect(conn1.sent).toEqual([{ action: "allow", requestId: boundCard.id }]);
      expect(rig.primary.decisionRows().some((r) => r.id === `${boundCard.id}#1`)).toBe(false);
      expect(
        rig.primary.decisionRows().some((r) => r.data.note?.includes("Decided in the terminal")),
      ).toBe(false);
    });
  });

  describe("Finding #4: failed non-once handoffs push real withdrawn outcomes to sibling sessions on the same pane", () => {
    it("pushes the real withdrawn reason to a second ApprovalController on post-fallback pre-write refusal", async () => {
      const rig = await createReviewRig();
      const peer = await rig.addPeerSession();

      const conn = new FakeHookConnection("nonce-f4-prewrite");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      peer.session.approvals.wake();

      await vi.waitFor(() => {
        expect(rig.primary.hookPermissions()).toHaveLength(1);
        expect(peer.hookPermissions()).toHaveLength(1);
      });
      const card = rig.primary.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;

      // Inject screen dialog change right during broker.fallback so Phase B refuses pre-write with zero keys.
      const origFallback = rig.broker.fallback.bind(rig.broker);
      vi.spyOn(rig.broker, "fallback").mockImplementationOnce(async (requestId, reason) => {
        const res = await origFallback(requestId, reason);
        rig.state.screenOverride = WRITE_FIXTURE;
        return res;
      });

      await rig.primary.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });
      expect(rig.sentKeys).toEqual([]);

      await vi.waitFor(() => {
        expect(peer.decisionRows().some((r) => r.id === card.id)).toBe(true);
      });
      const peerRow = peer.decisionRows().find((r) => r.id === card.id)!;
      expect(peerRow.data.outcome).toBe("withdrawn");
      expect(peerRow.data.transport).toBe("hook");
      expect(peerRow.data.note).toContain("after handing back to the terminal");
      expect(peerRow.data.note).not.toContain("Decided in the terminal; details were not retained");
    });

    it("pushes the real uncertain withdrawn reason to a second ApprovalController on post-write uncertain handoff", async () => {
      const rig = await createReviewRig();
      const peer = await rig.addPeerSession();

      const conn = new FakeHookConnection("nonce-f4-uncertain");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      peer.session.approvals.wake();

      await vi.waitFor(() => {
        expect(rig.primary.hookPermissions()).toHaveLength(1);
        expect(peer.hookPermissions()).toHaveLength(1);
      });
      const card = rig.primary.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;

      rig.state.onAfterFirstKey = () => {
        rig.state.screenOverride = WRITE_FIXTURE;
      };

      await rig.primary.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });
      expect(rig.sentKeys).toEqual([["down"]]);
      expect(rig.primary.notices().some((n) => n.id === "approval-uncertain" && n.severity === "warning")).toBe(true);

      await vi.waitFor(() => {
        expect(peer.decisionRows().some((r) => r.id === card.id)).toBe(true);
      });
      const peerRow = peer.decisionRows().find((r) => r.id === card.id)!;
      expect(peerRow.data.outcome).toBe("withdrawn");
      expect(peerRow.data.transport).toBe("hook");
      expect(peerRow.data.note).toContain("check the terminal");
      expect(peerRow.data.note).not.toContain("Decided in the terminal; details were not retained");
    });

    it("pushes the real withdrawn reason to a second ApprovalController on !canHandoffToScreen non-once fallback", async () => {
      const rig = await createReviewRig();
      rig.state.screenOverride = "Claude Code idle frame";
      const peer = await rig.addPeerSession();

      const conn = new FakeHookConnection("nonce-f4-cannot-handoff");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      peer.session.approvals.wake();

      await vi.waitFor(() => {
        expect(rig.primary.hookPermissions()).toHaveLength(1);
        expect(peer.hookPermissions()).toHaveLength(1);
      });
      const card = rig.primary.hookPermissions()[0]!;

      // Directly call resolveApproval with a non-once option on an unbound card (!canHandoffToScreen).
      const res = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        card.id,
        { type: "allow", option: { index: 2, label: "Yes, and always allow access to /tmp/pmx-workspace from this project", scope: "persistent" } },
        undefined,
        { pane: rig.primary.session.observation, status: "blocked" },
      );
      expect(res).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);

      await vi.waitFor(() => {
        expect(peer.decisionRows().some((r) => r.id === card.id)).toBe(true);
      });
      const peerRow = peer.decisionRows().find((r) => r.id === card.id)!;
      expect(peerRow.data.outcome).toBe("withdrawn");
      expect(peerRow.data.transport).toBe("hook");
      expect(peerRow.data.note).toContain("Hook approvals only support one-time allow");
      expect(peerRow.data.note).not.toContain("Decided in the terminal; details were not retained");
    });
  });

  describe("Finding #6: Allow once & Deny on pre-binding id still deliver after binding appears; secondary option rev stays strict", () => {
    it("delivers Allow once on the pre-binding id after #1 binding appears and settles #1 cleanly on a peer session", async () => {
      const rig = await createReviewRig({ status: "working" });
      rig.state.screenOverride = "Claude Code idle frame";
      const peer = await rig.addPeerSession();

      const conn = new FakeHookConnection("nonce-f6-allow");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const initialCard = rig.primary.hookPermissions()[0]!;
      expect(initialCard.id).not.toContain("#");

      // Screen dialog paints late -> peer session polls and gets reissued `#1` with secondary options.
      rig.state.screenOverride = null;
      rig.agent.agent_status = "blocked";
      peer.session.approvals.wake();
      await vi.waitFor(() => {
        expect(peer.hookPermissions().some((p) => p.id === `${initialCard.id}#1`)).toBe(true);
      });

      // Clicking a stale secondary option on `initialCard.id` MUST still be rejected as superseded with zero side effects.
      const staleSecondary = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        initialCard.id,
        {
          type: "allow",
          option: {
            index: 2,
            label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
            scope: "persistent",
          },
        },
        undefined,
        { pane: rig.primary.session.observation, status: "blocked" },
      );
      expect(staleSecondary).toMatchObject({ type: "rejected", code: "not_pending", superseded: true });
      expect(conn.sent).toEqual([]);
      expect(rig.sentKeys).toEqual([]);

      // Bogus future revision `#99` is rejected even for Allow once.
      const futureRev = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        `${initialCard.id}#99`,
        { type: "allow" },
        undefined,
        { pane: rig.primary.session.observation, status: "blocked" },
      );
      expect(futureRev).toMatchObject({ type: "rejected", code: "not_pending", superseded: true });
      expect(conn.sent).toEqual([]);

      // Primary Allow once on the pre-binding `initialCard.id` MUST deliver over the hook!
      await rig.primary.session.approvals.respond(initialCard.id, { behavior: "allow", selectedActionId: "allow" });
      expect(conn.sent).toEqual([{ action: "allow", requestId: initialCard.id }]);
      expect(rig.sentKeys).toEqual([]);

      // Primary settled under `initialCard.id`, and peer's `#1` card also settled as `approved` (NOT "Decided in the terminal").
      expect(rig.primary.decisionRows().find((r) => r.id === initialCard.id)?.data).toMatchObject({
        outcome: "approved",
        source: "paseo",
        transport: "hook",
        confirmation: "pending",
      });
      await vi.waitFor(() => {
        expect(peer.decisionRows().some((r) => r.id === `${initialCard.id}#1`)).toBe(true);
      });
      const peerRow = peer.decisionRows().find((r) => r.id === `${initialCard.id}#1`)!;
      expect(peerRow.data).toMatchObject({
        outcome: "approved",
        source: "paseo",
        transport: "hook",
        confirmation: "pending",
      });
      expect(peerRow.data.note ?? "").not.toContain("Decided in the terminal");

      // PostToolUse confirms BOTH `initialCard.id` and `${initialCard.id}#1`!
      const toolInputHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: BASH_FIXTURE_CMD });
      rig.state.nowMs += 300;
      rig.state.hookEvents = [
        {
          v: 1,
          id: "%7",
          fileName: "ev-f6-confirm.json",
          ts: rig.state.nowMs - 50,
          event: "PostToolUse",
          agent: "claude",
          sessionId: VALID_SESSION_ID,
          toolName: "Bash",
          ...(toolInputHash ? { toolInputHash } : {}),
          pid: HOOK_CHILD_PID,
          ancestors: [HOOK_CHILD_PID, OCCUPANT_PID, 1000],
        },
      ];
      await rig.primary.releasePollSleep(2);
      peer.session.approvals.wake();
      await vi.waitFor(() => {
        expect(rig.primary.decisionRows().filter((r) => r.id === initialCard.id).at(-1)?.data.confirmation).toBe("confirmed");
        expect(peer.decisionRows().filter((r) => r.id === `${initialCard.id}#1`).at(-1)?.data.confirmation).toBe("confirmed");
      });
    });

    it("delivers Deny on the pre-binding id after #1 binding appears and settles #1 cleanly on a peer session", async () => {
      const rig = await createReviewRig({ status: "working" });
      rig.state.screenOverride = "Claude Code idle frame";
      const peer = await rig.addPeerSession();

      const conn = new FakeHookConnection("nonce-f6-deny");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const initialCard = rig.primary.hookPermissions()[0]!;

      rig.state.screenOverride = null;
      rig.agent.agent_status = "blocked";
      peer.session.approvals.wake();
      await vi.waitFor(() => {
        expect(peer.hookPermissions().some((p) => p.id === `${initialCard.id}#1`)).toBe(true);
      });

      await rig.primary.session.approvals.respond(initialCard.id, {
        behavior: "deny",
        selectedActionId: "deny",
        message: "Do not touch fixture",
      });

      expect(conn.sent).toEqual([{ action: "deny", requestId: initialCard.id, message: "Do not touch fixture" }]);
      expect(rig.sentKeys).toEqual([]);
      expect(rig.primary.decisionRows().find((r) => r.id === initialCard.id)?.data).toMatchObject({
        outcome: "denied",
        source: "paseo",
        transport: "hook",
      });
      await vi.waitFor(() => {
        expect(peer.decisionRows().find((r) => r.id === `${initialCard.id}#1`)?.data).toMatchObject({
          outcome: "denied",
          source: "paseo",
          transport: "hook",
        });
      });
    });

    it("never reissues a card when a late-painted screen dialog only offers [Allow once, Deny] (no secondary options)", async () => {
      const rig = await createReviewRig({ status: "working", screens: [BASH_ONCE_ONLY_FIXTURE] });
      rig.state.screenOverride = "Claude Code idle frame";

      const conn = new FakeHookConnection("nonce-f6-once-only");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.primary.hookPermissions()).toHaveLength(1));
      const initialCard = rig.primary.hookPermissions()[0]!;
      expect(initialCard.id).not.toContain("#");
      expect(initialCard.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);

      // Screen dialog paints with ONLY Yes / No -> no secondary options exist, so cardId MUST NOT reissue.
      rig.state.screenOverride = null;
      rig.agent.agent_status = "blocked";
      await rig.primary.session.live.reconcile();
      await rig.primary.releasePollSleep(2);

      const snap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
        pane: rig.primary.session.observation,
        status: "blocked",
      });
      expect(snap).not.toBe("unsupported");
      if (snap !== "unsupported") {
        expect(snap.pending.map((p) => p.id)).toEqual([initialCard.id]);
        expect(snap.pending[0]?.kind === "tool" ? snap.pending[0].supersedes : undefined).toBeUndefined();
      }
      expect(rig.primary.hookPermissions()).toHaveLength(1);
    });
  });
});
