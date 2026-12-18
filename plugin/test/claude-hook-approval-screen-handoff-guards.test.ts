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
import {
  HANDOFF_GHOST_SUPPRESS_MAX_POLLS,
  HANDOFF_GHOST_SUPPRESS_WINDOW_MS,
} from "../server/harness/claude/hook-approval-screen-handoff.js";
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
const HOOK_CHILD_PID = 41234;
const INSTANCE_ID_1 = `${OCCUPANT_PID}@Mon Dec 13 10:00:00 2026`;
const INSTANCE_ID_2 = `${OCCUPANT_PID}@Mon Dec 13 10:05:00 2026`;
const TERMINAL_ID = "tmux:%7";
const PASEO_AGENT_ID = "agent-claude-1";

const BASH_FIXTURE = loadStaticTuiFixture("claude", "approval-bash").screen;
const BASH_FIXTURE_CMD = "touch PASEO_TUI_FIXTURE.txt";
const BASH_CUTOFF_FIXTURE = loadStaticTuiFixture("claude", "approval-bash-cutoff").screen;
const WRITE_FIXTURE = loadStaticTuiFixture("claude", "approval-write").screen;
const EDIT_FIXTURE = WRITE_FIXTURE.replace("Create file", "Edit file");

const BASH_FIXTURE_OPT2 = BASH_FIXTURE.replace(
  " ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
  "   1. Yes\n ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project",
);
const WRITE_FIXTURE_OPT2 = WRITE_FIXTURE.replace(
  " ❯ 1. Yes\n   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
  "   1. Yes\n ❯ 2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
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

function makeTarget() {
  return {
    pid: OCCUPANT_PID,
    ref: { kind: "id" as const, value: VALID_SESSION_ID },
    instanceId: INSTANCE_ID_1,
  };
}

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeCleanups.length > 0) {
    await activeCleanups.pop()!();
  }
});

interface GuardRig {
  broker: HookDecisionBroker;
  runtime: HookApprovalRuntime;
  session: MuxHarnessSession;
  agent: AgentInfo;
  events: ProviderEvent[];
  sentKeys: string[][];
  rawSendKeys: string[][];
  nativeInterruptCalls: number[];
  state: {
    nowMs: number;
    processInfo: PaneProcessInfo;
    instanceId: string;
    startTimeMs: number | null;
    hookEvents: HookEventRecord[] | null;
    screens: string[];
    cursorIdx: number;
    screenOverride: string | null;
    throwOnPaneRead: boolean;
    onGuardedSendKeys?: (keys: string[]) => Promise<void> | void;
  };
  releasePollSleep: (count?: number) => Promise<void>;
  permissions: () => ProviderPermissionRequest[];
  hookPermissions: () => ProviderPermissionRequest[];
  notices: () => Array<Extract<ProviderEvent, { type: "session.notice" }>["notice"]>;
  decisionRows: () => Array<{ id: string; data: ReturnType<typeof DecisionRowSchema.parse> }>;
  cleanup: () => Promise<void>;
}

async function createGuardRig(opts: {
  status?: AgentInfo["agent_status"];
  cwd?: string;
  screens?: string[];
  nativeInterrupt?: boolean;
} = {}): Promise<GuardRig> {
  const screens = opts.screens ?? [BASH_FIXTURE, BASH_FIXTURE_OPT2];
  const state: GuardRig["state"] = {
    nowMs: BASE_NOW,
    processInfo: makeProcessInfo(),
    instanceId: INSTANCE_ID_1,
    startTimeMs: PROCESS_START_MS,
    hookEvents: [],
    screens,
    cursorIdx: 0,
    screenOverride: null,
    throwOnPaneRead: false,
  };
  const agent = makeClaudeAgent({
    agent_status: opts.status ?? "blocked",
    cwd: opts.cwd ?? "/tmp/pmx-workspace",
  });
  const broker = new HookDecisionBroker({ now: () => state.nowMs });
  const openSessions = new OpenSessions();
  const runtime = createClaudeHookApprovalRuntime({
    broker,
    openSessions,
    hasActiveViewer: () => true,
    getWaitSeconds: () => DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
    now: () => state.nowMs,
    sleep: async () => {},
    navSettleDelaysMs: [1, 1],
    readProcessInstanceId: async () => state.instanceId,
    readProcessStartTimeMs: async () => state.startTimeMs,
    readHookEvents: async () => state.hookEvents,
    host: { home: "/tmp", env: {} },
  });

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
  const sentKeys: string[][] = [];
  const rawSendKeys: string[][] = [];
  const nativeInterruptCalls: number[] = [];
  const pollSleepWaiters: Array<() => void> = [];

  const currentScreen = () => state.screenOverride ?? state.screens[state.cursorIdx] ?? "";

  const binding = bindingOf(agent, adapter);
  const session = new MuxHarnessSession("sess-guards", binding, {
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
    request: mockBackendRequest(async (method, params = {}) => {
      if (method === "agent.get") return { type: "agent_info", agent: structuredClone(agent) };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: structuredClone(state.processInfo) };
      if (method === "pane.read") {
        if (state.throwOnPaneRead) throw new Error("pane.read transient EIO");
        return { type: "pane_read", read: { pane_id: TERMINAL_ID, text: currentScreen(), source: "visible" } };
      }
      if (method === "pane.send_keys") {
        rawSendKeys.push([...(params.keys as string[])]);
        return { type: "ok" };
      }
      if (method === "pane.interrupt") {
        nativeInterruptCalls.push(1);
        return { type: "pane_interrupted", outcome: "stopped", key: "escape" };
      }
      if (method === "pane.guarded_send_keys") {
        const keys = [...(params.keys as string[])];
        if (state.onGuardedSendKeys) await state.onGuardedSendKeys(keys);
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

  await session.open({ cwd: agent.cwd ?? "/tmp/pmx-workspace", env: { PASEO_AGENT_ID }, mcpServers: {}, settings: {}, persist: true }, "skip");
  await session.live.reconcile();
  openSessions.add(session);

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
    session,
    agent,
    events,
    sentKeys,
    rawSendKeys,
    nativeInterruptCalls,
    state,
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
    cleanup,
  };
}

describe("Claude hook->screen handoff review-finding guards (#440)", () => {
  describe("Finding 1: pre-fallback side-effect-free verification", () => {
    it("refuses with ZERO broker.fallback, keeps hook waiting and card open on live status working / dialog changed / process mismatch / cut-off", async () => {
      for (const scenario of ["not_blocked", "dialog_changed", "instance_changed", "screen_cutoff"] as const) {
        const rig = await createGuardRig({ status: "blocked" });
        const conn = new FakeHookConnection(`nonce-prefb-${scenario}`);
        await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

        await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
        const card = rig.hookPermissions()[0]!;
        const opt2 = card.actions![1]!;
        const fallbackSpy = vi.spyOn(rig.broker, "fallback");

        if (scenario === "not_blocked") rig.agent.agent_status = "working";
        if (scenario === "dialog_changed") rig.state.screenOverride = WRITE_FIXTURE;
        if (scenario === "instance_changed") rig.state.instanceId = INSTANCE_ID_2;
        if (scenario === "screen_cutoff") rig.state.screenOverride = BASH_CUTOFF_FIXTURE;

        await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });

        // Pre-fallback verification MUST fail before touching the broker or sending any keys.
        expect(fallbackSpy, scenario).not.toHaveBeenCalled();
        expect(conn.sent, scenario).toEqual([]);
        expect(rig.sentKeys, scenario).toEqual([]);
        expect(rig.broker.get(card.id)?.state, scenario).toBe("waiting");
        // Notice must honestly state before handing off (never "after handing back").
        const notSentNotice = rig.notices().filter((n) => n.id === "approval-not-sent").at(-1);
        expect(notSentNotice?.description, scenario).not.toContain("after handing back");
        // Card stays open (re-emitted, not withdrawn).
        expect(rig.decisionRows().find((r) => r.id === card.id), scenario).toBeUndefined();
        expect(rig.hookPermissions().filter((p) => p.id === card.id).length, scenario).toBeGreaterThanOrEqual(2);

        if (scenario === "not_blocked") {
          // Once status returns to blocked, the still-waiting hook can still be resolved!
          rig.agent.agent_status = "blocked";
          await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });
          expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
          expect(rig.sentKeys).toEqual([["down"], ["enter"]]);
        }

        await rig.cleanup();
      }
    });
  });

  describe("Finding 2 (SECURITY): unique 1:1 screen binding across all tools", () => {
    it("binds NEITHER card when two waiting Edit hooks target the same file path (both stay [Allow once, Deny])", async () => {
      const rig = await createGuardRig({ screens: [EDIT_FIXTURE] });
      const conn1 = new FakeHookConnection("nonce-edit-1");
      const conn2 = new FakeHookConnection("nonce-edit-2");

      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: conn1.nonce,
          toolName: "Edit",
          toolInput: { file_path: "/tmp/pmx-workspace/fixture.txt", old_string: "a", new_string: "b" },
        }),
        conn1,
      );
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: conn2.nonce,
          toolName: "Edit",
          toolInput: { file_path: "/tmp/pmx-workspace/fixture.txt", old_string: "c", new_string: "d" },
        }),
        conn2,
      );

      await rig.releasePollSleep(2);
      const snap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
        pane: rig.session.observation,
        status: "blocked",
      });
      expect(snap).not.toBe("unsupported");
      if (snap !== "unsupported") {
        const hookItems = snap.pending.filter((p) => p.kind === "tool" && p.id.startsWith(HOOK_REQUEST_ID_PREFIX));
        expect(hookItems).toHaveLength(2);
        for (const item of hookItems) {
          expect(item.kind === "tool" && item.options).toBeUndefined();
          expect(item.kind === "tool" && item.optionsNavigable).toBeUndefined();
        }
      }
      // Latest emitted card per requestId must strictly be [Allow once, Deny].
      const latestByReq = new Map<string, ProviderPermissionRequest>();
      for (const p of rig.hookPermissions()) {
        latestByReq.set(p.id.split("#")[0]!, p);
      }
      expect(latestByReq.size).toBe(2);
      for (const card of latestByReq.values()) {
        expect(card.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
      }
    });

    it("binds NEITHER card when a truncated Edit/Write and a non-truncated Edit/Write target the same file path", async () => {
      const rig = await createGuardRig({ screens: [WRITE_FIXTURE, WRITE_FIXTURE_OPT2] });
      const connTrunc = new FakeHookConnection("nonce-write-trunc");
      const connNormal = new FakeHookConnection("nonce-write-normal");

      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: connTrunc.nonce,
          toolName: "Write",
          toolInput: { file_path: "/tmp/pmx-workspace/fixture.txt", content: "x".repeat(5_000) },
        }),
        connTrunc,
      );
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: connNormal.nonce,
          toolName: "Write",
          toolInput: { file_path: "/tmp/pmx-workspace/fixture.txt", content: "hi" },
        }),
        connNormal,
      );

      const snap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
        pane: rig.session.observation,
        status: "blocked",
      });
      expect(snap).not.toBe("unsupported");
      if (snap !== "unsupported") {
        const hookItems = snap.pending.filter((p) => p.kind === "tool" && p.id.startsWith(HOOK_REQUEST_ID_PREFIX));
        expect(hookItems).toHaveLength(2);
        expect(hookItems.some((p) => p.kind === "tool" && p.truncated === true)).toBe(true);
        expect(hookItems.some((p) => p.kind === "tool" && !p.truncated)).toBe(true);
        for (const item of hookItems) {
          expect(item.kind === "tool" && item.options).toBeUndefined();
        }
      }
    });

    it("strips bound screen options via supersedes when a second identical Bash hook arrives, and refuses click-time ambiguity BEFORE broker.fallback", async () => {
      const rig = await createGuardRig({ screens: [BASH_FIXTURE, BASH_FIXTURE_OPT2] });
      const conn1 = new FakeHookConnection("nonce-bash-1");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn1.nonce }), conn1);

      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const boundCard = rig.hookPermissions()[0]!;
      expect(boundCard.actions!.length).toBeGreaterThan(2);

      // Second identical Bash hook arrives via handleRequest BEFORE poll supersedes boundCard.
      const conn2 = new FakeHookConnection("nonce-bash-2");
      const fallbackSpy = vi.spyOn(rig.broker, "fallback");
      const wakeSpy = vi.spyOn(rig.session.approvals, "wake").mockImplementationOnce(() => {});
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn2.nonce }), conn2);
      wakeSpy.mockRestore();

      // Click secondary option on boundCard -> click-time uniqueness check MUST refuse BEFORE broker.fallback with ZERO keys!
      const clickRes = await rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        boundCard.id,
        {
          type: "allow",
          option: {
            index: 2,
            label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
            scope: "persistent",
          },
        },
        undefined,
        { pane: rig.session.observation, status: "blocked" },
      );
      expect(clickRes).toMatchObject({ type: "rejected", code: "unsafe_selection", stillPending: true });
      expect(fallbackSpy).not.toHaveBeenCalled();
      expect(conn1.sent).toEqual([]);
      expect(conn2.sent).toEqual([]);
      expect(rig.sentKeys).toEqual([]);

      // Next snapshot sees both identical Bash hooks and strips screen options from BOTH cards via supersedes.
      await rig.releasePollSleep(2);
      await vi.waitFor(() => {
        const latestForFirst = rig.hookPermissions().filter((p) => p.id.startsWith(boundCard.id)).at(-1);
        expect(latestForFirst?.id).toBe(`${boundCard.id}#1`);
        expect(latestForFirst?.actions?.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
      });
      const latestByReq = new Map<string, ProviderPermissionRequest>();
      for (const p of rig.hookPermissions()) {
        latestByReq.set(p.id.split("#")[0]!, p);
      }
      expect(latestByReq.size).toBe(2);
      for (const card of latestByReq.values()) {
        expect(card.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
      }
    });

    it("refuses post-fallback handoff with ZERO keys if a second matching main-thread hook arrives during broker.fallback", async () => {
      const rig = await createGuardRig({ screens: [BASH_FIXTURE, BASH_FIXTURE_OPT2] });
      const conn1 = new FakeHookConnection("nonce-postfb-amb-1");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn1.nonce }), conn1);
      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const card = rig.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;

      const conn2 = new FakeHookConnection("nonce-postfb-amb-2");
      const origFallback = rig.broker.fallback.bind(rig.broker);
      vi.spyOn(rig.broker, "fallback").mockImplementationOnce(async (requestId, reason) => {
        const res = await origFallback(requestId, reason);
        await rig.runtime.handleRequest(makeWireRequest({ nonce: conn2.nonce }), conn2);
        return res;
      });

      await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });
      expect(conn1.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
      expect(rig.sentKeys).toEqual([]);
      expect(rig.decisionRows().find((r) => r.id === card.id)?.data.outcome).toBe("withdrawn");
    });
  });

  describe("Finding 3: Stop sends NO Esc/interrupt key while handoffInFlight > 0", () => {
    it("blocks Stop on both nativeInterrupt:false (Esc) and nativeInterrupt:true (pane.interrupt) while handoff is in flight", async () => {
      for (const nativeInterrupt of [false, true] as const) {
        const rig = await createGuardRig({ status: "blocked", nativeInterrupt });
        const conn = new FakeHookConnection(`nonce-stop-${nativeInterrupt}`);
        await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
        await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
        const card = rig.hookPermissions()[0]!;
        const opt2 = card.actions![1]!;

        // Make session turn active so Stop would otherwise send Esc / pane.interrupt.
        rig.session.state.status = "blocked";
        rig.session.state.tracker.observeStatus("blocked");
        expect(rig.session.state.tracker.isActive).toBe(true);

        let releaseHandoff!: () => void;
        const handoffStarted = new Promise<void>((resolve) => {
          rig.state.onGuardedSendKeys = async (keys) => {
            if (keys[0] === "down") {
              resolve();
              await new Promise<void>((r) => {
                releaseHandoff = r;
              });
            }
          };
        });

        const respondPromise = rig.session.approvals.respond(card.id, {
          behavior: "allow",
          selectedActionId: opt2.id,
        });
        await handoffStarted;

        // Direct adapter check must report `pending` (NEVER `none`).
        const directInt = await rig.runtime.approvalSupport.interruptPendingHookApprovals!(
          makeTarget(),
          undefined,
          { pane: rig.session.observation, status: "blocked" },
        );
        expect(directInt.type, `nativeInterrupt=${nativeInterrupt}`).toBe("pending");

        // Full Stop path through session.interrupt() MUST send ZERO Esc / pane.interrupt and emit warning notice.
        await rig.session.interrupt("stop-req-1");
        expect(rig.rawSendKeys, `nativeInterrupt=${nativeInterrupt}`).toEqual([]);
        expect(rig.nativeInterruptCalls, `nativeInterrupt=${nativeInterrupt}`).toEqual([]);
        expect(
          rig.notices().some((n) => n.id === "interrupt-pending" && n.severity === "warning" && n.title === "Interrupt was not sent"),
          `nativeInterrupt=${nativeInterrupt}`,
        ).toBe(true);

        releaseHandoff();
        await respondPromise;
        expect(rig.sentKeys, `nativeInterrupt=${nativeInterrupt}`).toEqual([["down"], ["enter"]]);
        await rig.cleanup();
      }
    });
  });

  describe("Finding 4: bounded suppressTuiAfterHandoff & failed/null reads as unknown", () => {
    it("suppresses ghost TUI card for at most HANDOFF_GHOST_SUPPRESS_MAX_POLLS polls, then resumes normal TUI card logic", async () => {
      const rig = await createGuardRig({ status: "blocked", screens: [BASH_FIXTURE, BASH_FIXTURE_OPT2] });
      const conn = new FakeHookConnection("nonce-suppress-polls");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const card = rig.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;

      await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });
      expect(rig.sentKeys).toEqual([["down"], ["enter"]]);

      // Dialog stays on screen (e.g. Enter didn't dismiss it). First MAX_POLLS polls suppress ghost card.
      for (let i = 0; i < HANDOFF_GHOST_SUPPRESS_MAX_POLLS; i++) {
        rig.state.nowMs += 200;
        const snap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
          pane: rig.session.observation,
          status: "blocked",
        });
        expect(snap).not.toBe("unsupported");
        if (snap !== "unsupported") {
          expect(snap.pending.some((p) => p.id.startsWith("tui-approval:")), `poll ${i + 1}`).toBe(false);
        }
      }

      // Poll MAX_POLLS + 1 MUST resume normal TUI screen-card logic and surface the still-visible dialog.
      rig.state.nowMs += 200;
      const resumed = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
        pane: rig.session.observation,
        status: "blocked",
      });
      expect(resumed).not.toBe("unsupported");
      if (resumed !== "unsupported") {
        expect(resumed.pending.some((p) => p.id.startsWith("tui-approval:"))).toBe(true);
      }
    });

    it("expires suppressTuiAfterHandoff once HANDOFF_GHOST_SUPPRESS_WINDOW_MS elapses even with fewer polls", async () => {
      const rig = await createGuardRig({ status: "blocked", screens: [BASH_FIXTURE, BASH_FIXTURE_OPT2] });
      const conn = new FakeHookConnection("nonce-suppress-time");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const card = rig.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;

      await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });

      // Advance clock past HANDOFF_GHOST_SUPPRESS_WINDOW_MS before polling.
      rig.state.nowMs += HANDOFF_GHOST_SUPPRESS_WINDOW_MS;
      const snap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
        pane: rig.session.observation,
        status: "blocked",
      });
      expect(snap).not.toBe("unsupported");
      if (snap !== "unsupported") {
        expect(snap.pending.some((p) => p.id.startsWith("tui-approval:"))).toBe(true);
      }
    });

    it("treats null dialog key and throwing pane.read as unknown (never suppresses tuiSupport and never extends the window)", async () => {
      for (const mode of ["null_key", "throw_read"] as const) {
        const tuiSnapshotSpy = vi.fn(async () => ({
          pending: [],
          outcomes: [],
          cursor: 0,
          lost: false,
        }));
        const agent = makeClaudeAgent({ agent_status: "blocked" });
        const broker = new HookDecisionBroker({ now: () => nowMs });
        const openSessions = new OpenSessions();
        let nowMs = BASE_NOW;
        let screenText = BASH_FIXTURE;
        let throwRead = false;

        const runtime = createClaudeHookApprovalRuntime({
          broker,
          openSessions,
          hasActiveViewer: () => true,
          getWaitSeconds: () => DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
          now: () => nowMs,
          sleep: async () => {},
          navSettleDelaysMs: [1, 1],
          readProcessInstanceId: async () => INSTANCE_ID_1,
          readProcessStartTimeMs: async () => PROCESS_START_MS,
          readHookEvents: async () => [],
          tuiSupport: { snapshotApprovals: tuiSnapshotSpy },
          host: { home: "/tmp", env: {} },
        });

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
        const session = new MuxHarnessSession(`sess-${mode}`, bindingOf(agent, adapter), {
          adapter,
          now: () => nowMs,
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
            if (method === "pane.process_info") return { type: "pane_process_info", process_info: makeProcessInfo() };
            if (method === "pane.read") {
              if (throwRead) throw new Error("pane.read failed");
              return { type: "pane_read", read: { pane_id: TERMINAL_ID, text: screenText, source: "visible" } };
            }
            if (method === "pane.guarded_send_keys") {
              const keys = params.keys as string[];
              if (keys[0] === "down") screenText = BASH_FIXTURE_OPT2;
              return { type: "ok", mode: "best-effort" };
            }
            return { type: "agent_prompted", agent: structuredClone(agent) };
          }),
          subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
          emit: () => {},
          approvalSleep: (_ms, signal) =>
            new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            }),
        });
        await session.open({ cwd: "/tmp/pmx-workspace", env: { PASEO_AGENT_ID }, mcpServers: {}, settings: {}, persist: true }, "skip");
        await session.live.reconcile();
        openSessions.add(session);
        activeCleanups.push(async () => {
          openSessions.delete(session);
          session.close();
          runtime.stop?.();
          await broker.stop("test_cleanup");
        });

        const conn = new FakeHookConnection(`nonce-unknown-${mode}`);
        await runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
        const snap1 = await runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
          pane: session.observation,
          status: "blocked",
        });
        expect(snap1).not.toBe("unsupported");
        const cardId = snap1 !== "unsupported" ? snap1.pending[0]!.id : "";

        const res = await runtime.approvalSupport.resolveApproval!(
          makeTarget(),
          cardId,
          {
            type: "allow",
            option: {
              index: 2,
              label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
              scope: "persistent",
            },
          },
          undefined,
          { pane: session.observation, status: "blocked" },
        );
        expect(res.type, mode).toBe("resolved");
        tuiSnapshotSpy.mockClear();

        // Poll 1: null dialog key or throwing pane.read -> treated as unknown, so tuiSupport.snapshotApprovals IS called!
        if (mode === "null_key") screenText = "Claude Code working spinner without dialog";
        if (mode === "throw_read") throwRead = true;
        nowMs += 200;
        await runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
          pane: session.observation,
          status: "blocked",
        });
        expect(tuiSnapshotSpy, `${mode}: unknown read must not suppress`).toHaveBeenCalledTimes(1);

        // Restore matching dialog on polls 2 & 3 -> still consumes remainingPolls without extending (only 2 polls left!).
        throwRead = false;
        screenText = BASH_FIXTURE_OPT2;
        for (let i = 0; i < HANDOFF_GHOST_SUPPRESS_MAX_POLLS - 1; i++) {
          nowMs += 200;
          await runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
            pane: session.observation,
            status: "blocked",
          });
        }
        // Polls 2 and 3 suppressed (still 1 call total).
        expect(tuiSnapshotSpy, `${mode}: remaining polls suppressed`).toHaveBeenCalledTimes(1);

        // Poll 4: budget exhausted (poll 1 did NOT extend remainingPolls!) -> tuiSupport runs again!
        nowMs += 200;
        await runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
          pane: session.observation,
          status: "blocked",
        });
        expect(tuiSnapshotSpy, `${mode}: unknown read must not extend remainingPolls`).toHaveBeenCalledTimes(2);
      }
    });

    it("clears suppression immediately when a different dialog appears on screen", async () => {
      const rig = await createGuardRig({ status: "blocked", screens: [BASH_FIXTURE, BASH_FIXTURE_OPT2] });
      const conn = new FakeHookConnection("nonce-suppress-new-dialog");
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const card = rig.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;

      await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });

      // Different dialog paints immediately -> MUST NOT be suppressed.
      rig.state.screenOverride = WRITE_FIXTURE;
      rig.state.nowMs += 100;
      const snap = await rig.runtime.approvalSupport.snapshotApprovals!(makeTarget(), null, undefined, {
        pane: rig.session.observation,
        status: "blocked",
      });
      expect(snap).not.toBe("unsupported");
      if (snap !== "unsupported") {
        expect(snap.pending.some((p) => p.id.startsWith("tui-approval:"))).toBe(true);
      }
    });
  });
});
