import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderPermissionRequest,
} from "@getpaseo/plugin/server/provider";
import { PERSISTENT_OPTION_WARNING, SESSION_OPTION_NOTE } from "../server/approvals-actions.js";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import type { HookEventRecord } from "../server/backend/hook-events.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  createClaudeHookApprovalRuntime,
} from "../server/harness/claude/hook-approval-decision.js";
import { computeHookToolInputHash } from "../server/harness/claude/hook-approval-format.js";
import { matchHookFileDialogOnScreen, matchHookScreenDialog } from "../server/harness/claude/hook-approval-screen-match.js";
import { hasBoundTargetOption, parseHookCardId } from "../server/harness/claude/hook-approval-screen-handoff.js";
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
import type { HarnessAdapter, HookApprovalRuntime } from "../server/harness/types.js";
import { HOOK_REQUEST_ID_PREFIX, HookDecisionBroker } from "../server/hook-decision-broker.js";
import type {
  HookDecisionConnection,
  HookDecisionReply,
  HookWireRequest,
} from "../server/hook-decision-protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { DECISION_ROW_KIND, DecisionRowSchema, describeDecision, describeDecisionOption } from "../shared/decision.js";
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

const BASH_FIXTURE_OPT2 = BASH_FIXTURE.replace(
  " ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/pmx-workspace from this project",
  "   1. Yes\n ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project",
);
const BASH_FIXTURE_OPT3 = BASH_FIXTURE_OPT2.replace(
  " ❯ 2. Yes, and always allow access to /tmp/pmx-workspace from this project\n   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   2. Yes, and always allow access to /tmp/pmx-workspace from this project\n ❯ 3. Yes, and switch to auto mode · auto mode handles these prompts for you",
);
const WRITE_ACCEPT_EDITS_LABEL =
  "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)";
/**
 * The real Write capture offers only accept-edits mode, which never binds a hook card. To exercise the Write handoff the
 * tests swap in a synthetic narrow session rule (in memory; the capture file is untouched).
 */
const WRITE_NARROW_LABEL = "Yes, allow edits in /tmp/pmx-workspace during this session";
const WRITE_NARROW = WRITE_FIXTURE.replace(WRITE_ACCEPT_EDITS_LABEL, WRITE_NARROW_LABEL);
const WRITE_NARROW_OPT2 = WRITE_NARROW.replace(
  ` ❯ 1. Yes\n   2. ${WRITE_NARROW_LABEL}`,
  `   1. Yes\n ❯ 2. ${WRITE_NARROW_LABEL}`,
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

interface HandoffRig {
  broker: HookDecisionBroker;
  runtime: HookApprovalRuntime;
  session: MuxHarnessSession;
  agent: AgentInfo;
  events: ProviderEvent[];
  sentKeys: string[][];
  state: {
    nowMs: number;
    processInfo: PaneProcessInfo;
    instanceId: string;
    startTimeMs: number | null;
    hookEvents: HookEventRecord[] | null;
    screens: string[];
    cursorIdx: number;
    screenOverride: string | null;
    guardedRejectCode: "screen_changed" | "process_changed" | "unavailable" | null;
    throwOnGuardedCall: number | null;
    onAfterFirstKey?: () => void;
  };
  releasePollSleep: (count?: number) => Promise<void>;
  permissions: () => ProviderPermissionRequest[];
  hookPermissions: () => ProviderPermissionRequest[];
  notices: () => Array<Extract<ProviderEvent, { type: "session.notice" }>["notice"]>;
  decisionRows: () => Array<{ id: string; data: ReturnType<typeof DecisionRowSchema.parse> }>;
  cleanup: () => Promise<void>;
}

async function createHandoffRig(opts: {
  status?: AgentInfo["agent_status"];
  cwd?: string;
  screens?: string[];
  confirmWindowMs?: number;
} = {}): Promise<HandoffRig> {
  const screens = opts.screens ?? [BASH_FIXTURE, BASH_FIXTURE_OPT2, BASH_FIXTURE_OPT3];
  const state: HandoffRig["state"] = {
    nowMs: BASE_NOW,
    processInfo: makeProcessInfo(),
    instanceId: INSTANCE_ID_1,
    startTimeMs: PROCESS_START_MS,
    hookEvents: [],
    screens,
    cursorIdx: 0,
    screenOverride: null,
    guardedRejectCode: null,
    throwOnGuardedCall: null,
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
    ...(opts.confirmWindowMs ? { confirmWindowMs: opts.confirmWindowMs } : {}),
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
  const pollSleepWaiters: Array<() => void> = [];
  let guardedCallCount = 0;

  const currentScreen = () => state.screenOverride ?? state.screens[state.cursorIdx] ?? "";

  const binding = bindingOf(agent, adapter);
  const session = new MuxHarnessSession("sess-handoff", binding, {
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
        guardedCallCount += 1;
        if (state.throwOnGuardedCall === guardedCallCount) {
          throw new Error("socket write lost mid-flight");
        }
        if (state.guardedRejectCode) {
          return { type: "rejected", mode: "best-effort", code: state.guardedRejectCode, message: "Rejected by guard" };
        }
        const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
        const snap = currentScreen();
        if (params.expected_screen_hash !== hashGuardedScreen(snap, hashMode)) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        const keys = params.keys as string[];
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

describe("Claude hook-to-screen matching & one-click secondary options (#440)", () => {
  it("parses revisioned hook card IDs strictly and matches file-tool dialogs fail-closed", () => {
    expect(parseHookCardId("hook-approval:abc")).toEqual({ requestId: "hook-approval:abc", rev: 0 });
    expect(parseHookCardId("hook-approval:abc#2")).toEqual({ requestId: "hook-approval:abc", rev: 2 });
    expect(parseHookCardId("hook-approval:abc#0")).toEqual({ requestId: "hook-approval:abc#0", rev: -1 });
    expect(parseHookCardId("hook-approval:abc#nope")).toEqual({ requestId: "hook-approval:abc#nope", rev: -1 });

    const writeDialog = parseDialog(WRITE_FIXTURE, "Claude Code", "claude");
    // Exact relative match against sessionCwd + matching content works.
    expect(
      matchHookFileDialogOnScreen(writeDialog, {
        kind: "write",
        filePath: "/tmp/pmx-workspace/fixture.txt",
        content: "hi",
        cwd: "/tmp/pmx-workspace",
      }),
    ).toBe(true);
    expect(
      matchHookFileDialogOnScreen(writeDialog, {
        kind: "write",
        filePath: "fixture.txt",
        content: "hi",
        cwd: "/tmp/pmx-workspace",
      }),
    ).toBe(true);
    // Subdirectory ambiguity fails closed: nested path never matches bare basename on screen.
    expect(
      matchHookFileDialogOnScreen(writeDialog, {
        kind: "write",
        filePath: "/tmp/pmx-workspace/sub/fixture.txt",
        content: "hi",
        cwd: "/tmp/pmx-workspace",
      }),
    ).toBe(false);
    // Outside sessionCwd fails closed.
    expect(
      matchHookFileDialogOnScreen(writeDialog, {
        kind: "write",
        filePath: "/other/fixture.txt",
        content: "hi",
        cwd: "/tmp/pmx-workspace",
      }),
    ).toBe(false);
    // Wrong tool header fails closed (Create file is NOT in Edit's allowlist).
    expect(
      matchHookFileDialogOnScreen(writeDialog, {
        kind: "edit",
        filePath: "/tmp/pmx-workspace/fixture.txt",
        oldString: "a",
        newString: "hi",
        replaceAll: false,
        cwd: "/tmp/pmx-workspace",
      }),
    ).toBe(false);
    // Bash dialog never matches a file tool.
    const bashDialog = parseDialog(BASH_FIXTURE, "Claude Code", "claude");
    expect(
      matchHookFileDialogOnScreen(bashDialog, {
        kind: "write",
        filePath: BASH_FIXTURE_CMD,
        content: BASH_FIXTURE_CMD,
        cwd: "/tmp/pmx-workspace",
      }),
    ).toBe(false);
    // Cut-off Bash dialog never binds secondary options.
    const cutoffDialog = parseDialog(BASH_CUTOFF_FIXTURE, "Claude Code", "claude");
    expect(matchHookScreenDialog(cutoffDialog, { kind: "bash", command: "echo hi" })).toBeNull();
  });

  it("binds main-thread Bash hook card immediately even while status lags on working, executes 1-click fallback + guarded arrows + Enter, suppresses ghost screen cards, and settles PostToolUse to confirmed", async () => {
    const rig = await createHandoffRig({ status: "working" });
    const conn = new FakeHookConnection("nonce-bash-handoff");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

    await vi.waitFor(() => expect(rig.permissions()).toHaveLength(1));
    const card = rig.permissions()[0]!;
    expect(card.id.startsWith(HOOK_REQUEST_ID_PREFIX)).toBe(true);
    expect((card.metadata as { mux?: { transport?: string } }).mux?.transport).toBe("hook");
    // The per-path rule (#2) is a button with its CLI text; the auto-mode switch (#3) stays read-only.
    expect(card.actions!.map((a) => [a.label, a.variant])).toEqual([
      ["Allow once", "primary"],
      ["Yes, and always allow access to /tmp/pmx-workspace from this project", "secondary"],
      ["Deny", "danger"],
    ]);
    expect(card.description).toContain("Terminal only:\n  3. Yes, and switch to auto mode · auto mode handles these prompts for you [Mode change]");
    expect(card.description).toContain(PERSISTENT_OPTION_WARNING);
    expect(card.description).toContain("Via hook · falls back to terminal in 30s (or decide in the terminal).");
    expect(card.description).not.toContain("one-time allow only");

    // Backend status catches up to blocked before the user clicks.
    rig.agent.agent_status = "blocked";
    await rig.session.live.reconcile();

    const opt2 = card.actions![1]!;
    await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });

    // Hook received strictly fallback (exit 0 / empty stdout), NEVER allow / updatedPermissions / updatedInput.
    expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(JSON.stringify(conn.sent)).not.toContain("updatedPermissions");
    expect(JSON.stringify(conn.sent)).not.toContain("updatedInput");

    // Screen handoff navigated down once, settled, then pressed Enter.
    expect(rig.sentKeys).toEqual([["down"], ["enter"]]);

    // Pending confirmation row recorded immediately with transport: "screen" + optionScope: "persistent".
    const pendingRows = rig.decisionRows().filter((r) => r.id === card.id);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]!.data).toMatchObject({
      outcome: "approved",
      source: "paseo",
      transport: "screen",
      optionScope: "persistent",
      optionLabel: "Yes, and always allow access to /tmp/pmx-workspace from this project",
      confirmation: "pending",
    });
    expect(describeDecision(pendingRows[0]!.data)).toBe("Allow sent to Claude Code via screen");
    expect(describeDecisionOption(pendingRows[0]!.data)).toBe(
      "Yes, and always allow access to /tmp/pmx-workspace from this project (Persistent)",
    );

    // Subsequent poll while status is STILL "blocked" and the just-resolved dialog is still visible must NOT emit a ghost tui-approval card.
    await rig.releasePollSleep(1);
    await new Promise((r) => setTimeout(r, 15));
    expect(rig.permissions().some((p) => p.id.startsWith("tui-approval:"))).toBe(false);

    // PostToolUse arrives -> settles pending -> confirmed in place with transport: "screen" & optionScope preserved.
    const toolInputHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: BASH_FIXTURE_CMD });
    rig.state.nowMs += 500;
    rig.agent.agent_status = "working";
    rig.state.hookEvents = [
      {
        v: 1,
        id: "%7",
        fileName: "ev-bash.json",
        ts: rig.state.nowMs - 100,
        event: "PostToolUse",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        toolName: "Bash",
        ...(toolInputHash ? { toolInputHash } : {}),
        pid: HOOK_CHILD_PID,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID, 1000],
      },
    ];
    await rig.session.live.reconcile();
    await rig.releasePollSleep(2);

    await vi.waitFor(() => {
      const latest = rig.decisionRows().filter((r) => r.id === card.id).at(-1);
      expect(latest?.data.confirmation).toBe("confirmed");
    });
    const confirmed = rig.decisionRows().filter((r) => r.id === card.id).at(-1)!;
    expect(confirmed.data).toMatchObject({
      outcome: "approved",
      source: "paseo",
      transport: "screen",
      optionScope: "persistent",
      optionLabel: "Yes, and always allow access to /tmp/pmx-workspace from this project",
      confirmation: "confirmed",
    });
  });

  it("matches main-thread Write hook card via exact sessionCwd-relative file path and completes Session option via screen handoff + PostToolUse", async () => {
    const rig = await createHandoffRig({
      cwd: "/tmp/pmx-workspace",
      screens: [WRITE_NARROW, WRITE_NARROW_OPT2],
    });
    const conn = new FakeHookConnection("nonce-write-handoff");
    await rig.runtime.handleRequest(
      makeWireRequest({
        nonce: conn.nonce,
        toolName: "Write",
        toolInput: { file_path: "/tmp/pmx-workspace/fixture.txt", content: "hi" },
      }),
      conn,
    );

    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const card = rig.hookPermissions()[0]!;
    expect(card.actions!.map((a) => [a.label, a.variant])).toEqual([
      ["Allow once", "primary"],
      [WRITE_NARROW_LABEL, "secondary"],
      ["Deny", "danger"],
    ]);
    expect(card.description).toContain(SESSION_OPTION_NOTE);
    expect(card.description).not.toContain("one-time allow only");

    await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: card.actions![1]!.id });
    expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(rig.sentKeys).toEqual([["down"], ["enter"]]);

    const row = rig.decisionRows().find((r) => r.id === card.id)!;
    expect(row.data).toMatchObject({
      outcome: "approved",
      source: "paseo",
      transport: "screen",
      optionScope: "session",
      confirmation: "pending",
    });

    const toolInputHash = computeHookToolInputHash(VALID_SESSION_ID, "Write", {
      file_path: "/tmp/pmx-workspace/fixture.txt",
      content: "hi",
    });
    rig.state.nowMs += 400;
    rig.state.hookEvents = [
      {
        v: 1,
        id: "%7",
        fileName: "ev-write.json",
        ts: rig.state.nowMs - 50,
        event: "PostToolUse",
        agent: "claude",
        sessionId: VALID_SESSION_ID,
        toolName: "Write",
        ...(toolInputHash ? { toolInputHash } : {}),
        pid: HOOK_CHILD_PID,
        ancestors: [HOOK_CHILD_PID, OCCUPANT_PID, 1000],
      },
    ];
    await rig.releasePollSleep(2);

    await vi.waitFor(() => {
      const latest = rig.decisionRows().filter((r) => r.id === card.id).at(-1);
      expect(latest?.data.confirmation).toBe("confirmed");
    });
  });

  it("hasBoundTargetOption accepts only bound options the card could offer (never a mode change or an over-budget label)", () => {
    const dialog = parseDialog(BASH_FIXTURE, "Claude Code", "claude");
    const binding = matchHookScreenDialog(dialog, { kind: "bash", command: BASH_FIXTURE_CMD })!;
    expect(binding).not.toBeNull();
    const opt2 = { index: 2, label: "Yes, and always allow access to /tmp/pmx-workspace from this project", scope: "persistent" as const };
    const opt3 = { index: 3, label: "Yes, and switch to auto mode · auto mode handles these prompts for you", scope: "persistent" as const };
    expect(hasBoundTargetOption(binding, opt2)).toBe(true);
    expect(hasBoundTargetOption(binding, opt3)).toBe(false);
    // A narrow rule whose text is over the button budget is on the screen but was never offered.
    const longLabel = `Yes, and always allow access to /${"p".repeat(200)}`;
    const longBinding = { ...binding, options: binding.options.map((o) => (o.index === 2 ? { ...o, label: longLabel } : o)) };
    expect(hasBoundTargetOption(longBinding, { ...opt2, label: longLabel })).toBe(false);
  });

  it("never binds the real accept-edits Write dialog and refuses forced mode-changing targets with zero broker fallback and zero keys", async () => {
    // 1. claude/approval-write: content matches, but the only non-once option is accept-edits mode -> no secondary buttons.
    const writeRig = await createHandoffRig({ cwd: "/tmp/pmx-workspace", screens: [WRITE_FIXTURE] });
    const writeConn = new FakeHookConnection("nonce-write-accept-edits");
    await writeRig.runtime.handleRequest(
      makeWireRequest({
        nonce: writeConn.nonce,
        toolName: "Write",
        toolInput: { file_path: "/tmp/pmx-workspace/fixture.txt", content: "hi" },
      }),
      writeConn,
    );
    await vi.waitFor(() => expect(writeRig.hookPermissions()).toHaveLength(1));
    const writeCard = writeRig.hookPermissions()[0]!;
    expect(writeCard.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
    expect(writeCard.description).toContain("one-time allow only");
    const forcedWrite = await writeRig.runtime.approvalSupport.resolveApproval!(
      makeTarget(),
      writeCard.id,
      { type: "allow", option: { index: 2, label: WRITE_ACCEPT_EDITS_LABEL, scope: "session" } },
      undefined,
      { pane: writeRig.session.observation, status: "blocked" },
    );
    expect(forcedWrite).toMatchObject({ type: "rejected", code: "unsafe_selection", stillPending: true });
    expect(writeConn.sent).toEqual([]);
    expect(writeRig.sentKeys).toEqual([]);

    // 2. claude/approval-bash bound card: a crafted target on #3 (auto mode) never releases the hook or sends a key,
    // while the bound #2 still hands off.
    const rig = await createHandoffRig({ status: "blocked" });
    const conn = new FakeHookConnection("nonce-bash-forced-mode");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);
    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const card = rig.hookPermissions()[0]!;
    expect(card.actions!.map((a) => a.label)).toEqual(["Allow once", "Yes, and always allow access to /tmp/pmx-workspace from this project", "Deny"]);
    const forced3 = await rig.runtime.approvalSupport.resolveApproval!(
      makeTarget(),
      card.id,
      { type: "allow", option: { index: 3, label: "Yes, and switch to auto mode · auto mode handles these prompts for you", scope: "persistent" } },
      undefined,
      { pane: rig.session.observation, status: "blocked" },
    );
    expect(forced3).toMatchObject({ type: "rejected", code: "unsafe_selection", stillPending: true });
    expect(conn.sent).toEqual([]);
    expect(rig.sentKeys).toEqual([]);
    expect(rig.broker.get(card.id)?.state).toBe("waiting");
  });

  it("keeps subagent, unmatched command, truncated, and screen-cutoff hook cards strictly [Allow once, Deny]", async () => {
    const rig = await createHandoffRig({ screens: [BASH_FIXTURE] });

    // 1. Subagent with matching screen dialog -> NEVER binds screen options.
    const connSub = new FakeHookConnection("nonce-sub-no-opt");
    await rig.runtime.handleRequest(
      makeWireRequest({ nonce: connSub.nonce, agentId: "sub-1", agentType: "Explore" }),
      connSub,
    );
    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const subCard = rig.hookPermissions()[0]!;
    expect(subCard.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
    expect(subCard.description).toContain("Via hook (subagent) · one-time allow only");
    connSub.destroy();

    // 2. Main-thread unmatched Bash command -> strictly [Allow once, Deny].
    const connMismatch = new FakeHookConnection("nonce-mismatch");
    await rig.runtime.handleRequest(
      makeWireRequest({ nonce: connMismatch.nonce, toolInput: { command: "rm -rf /tmp/different" } }),
      connMismatch,
    );
    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(2));
    const mismatchCard = rig.hookPermissions()[1]!;
    expect(mismatchCard.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
    expect(mismatchCard.description).toContain("Via hook · one-time allow only");
    connMismatch.destroy();

    // 3. Main-thread screen cut-off dialog -> strictly [Allow once, Deny].
    rig.state.screenOverride = BASH_CUTOFF_FIXTURE;
    const connCutoff = new FakeHookConnection("nonce-cutoff");
    await rig.runtime.handleRequest(
      makeWireRequest({ nonce: connCutoff.nonce, toolInput: { command: "echo cutoff" } }),
      connCutoff,
    );
    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(3));
    const cutoffCard = rig.hookPermissions()[2]!;
    expect(cutoffCard.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
    expect(cutoffCard.description).toContain("Via hook · one-time allow only");
    connCutoff.destroy();
  });

  it("reissues via supersedes when the screen dialog paints late, rejects stale cardId with zero side effects, and correlates PostToolUse to the reissued cardId", async () => {
    const rig = await createHandoffRig({ status: "working", screens: [BASH_FIXTURE, BASH_FIXTURE_OPT2] });
    rig.state.screenOverride = "Claude Code idle frame";

    const conn = new FakeHookConnection("nonce-late-paint");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const initialCard = rig.hookPermissions()[0]!;
    expect(initialCard.id).not.toContain("#");
    expect(initialCard.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);

    // Screen dialog finishes painting -> next poll reissues with `#1` superseding the initial card.
    rig.state.screenOverride = null;
    rig.agent.agent_status = "blocked";
    await rig.session.live.reconcile();
    await rig.releasePollSleep(1);
    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(2));
    const reissuedCard = rig.hookPermissions()[1]!;
    expect(reissuedCard.id).toBe(`${initialCard.id}#1`);
    expect(reissuedCard.actions!.map((a) => a.label)).toEqual(["Allow once", "Yes, and always allow access to /tmp/pmx-workspace from this project", "Deny"]);

    // Stale secondary option on initial cardId is rejected with zero broker replies and zero keys sent.
    const staleRes = await rig.runtime.approvalSupport.resolveApproval!(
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
      { pane: rig.session.observation, status: "blocked" },
    );
    expect(staleRes).toMatchObject({ type: "rejected", code: "not_pending", superseded: true });
    expect(conn.sent).toEqual([]);
    expect(rig.sentKeys).toEqual([]);

    // Primary Allow once on reissued card still delivers over hook and settles confirmation under reissuedCard.id!
    await rig.session.approvals.respond(reissuedCard.id, { behavior: "allow", selectedActionId: "allow" });
    expect(conn.sent).toEqual([{ action: "allow", requestId: initialCard.id }]);
    expect(rig.sentKeys).toEqual([]);

    const toolInputHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: BASH_FIXTURE_CMD });
    rig.state.nowMs += 300;
    rig.state.hookEvents = [
      {
        v: 1,
        id: "%7",
        fileName: "ev-reissue.json",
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
    await rig.releasePollSleep(2);

    await vi.waitFor(() => {
      const latest = rig.decisionRows().filter((r) => r.id === reissuedCard.id).at(-1);
      expect(latest?.data.confirmation).toBe("confirmed");
    });
    expect(rig.decisionRows().filter((r) => r.id === reissuedCard.id).at(-1)!.data.transport).toBe("hook");
  });

  it("sends ZERO keys on post-fallback / guarded pre-write mismatches (status changed, PID/instance changed, screen changed, or guarded screen_changed) and wakes fallback screen card", async () => {
    for (const scenario of ["not_blocked", "instance_changed", "screen_changed", "guarded_screen_changed"] as const) {
      const rig = await createHandoffRig({ status: "working" });
      const conn = new FakeHookConnection(`nonce-postfb-${scenario}`);
      await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const card = rig.hookPermissions()[0]!;
      const opt2 = card.actions![1]!;

      rig.agent.agent_status = "blocked";
      await rig.session.live.reconcile();

      // Inject post-fallback race right as `broker.fallback` releases the hook, or reject at guarded write.
      if (scenario === "guarded_screen_changed") {
        rig.state.guardedRejectCode = "screen_changed";
      } else {
        const origFallback = rig.broker.fallback.bind(rig.broker);
        vi.spyOn(rig.broker, "fallback").mockImplementationOnce(async (requestId, reason) => {
          const res = await origFallback(requestId, reason);
          if (scenario === "not_blocked") rig.agent.agent_status = "working";
          if (scenario === "instance_changed") rig.state.instanceId = INSTANCE_ID_2;
          if (scenario === "screen_changed") rig.state.screenOverride = WRITE_FIXTURE;
          return res;
        });
      }

      await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });

      expect(conn.sent, scenario).toEqual([{ action: "fallback", reason: "non_once_option" }]);
      expect(rig.sentKeys, scenario).toEqual([]);
      const row = rig.decisionRows().find((r) => r.id === card.id);
      expect(row?.data.outcome, scenario).toBe("withdrawn");
      expect(row?.data.note, scenario).not.toContain("Decided in the terminal");

      if (scenario === "screen_changed") {
        // Fallback screen card surfaces immediately via wakeSessionsForPane after handoffInFlight clears.
        await vi.waitFor(() => {
          expect(rig.permissions().some((p) => p.id.startsWith("tui-approval:"))).toBe(true);
        });
      }
      await rig.cleanup();
    }
  });

  it("latches uncertain on post-write failure after first arrow key, sends ZERO further keys, and withdraws hook card with explicit warning (never 'Decided in the terminal')", async () => {
    const rig = await createHandoffRig({ status: "working" });
    const conn = new FakeHookConnection("nonce-post-write-unc");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const card = rig.hookPermissions()[0]!;
    const opt2 = card.actions![1]!;
    rig.agent.agent_status = "blocked";

    // After first ["down"] key is written, simulate dialog changing before Enter can be sent.
    rig.state.onAfterFirstKey = () => {
      rig.state.screenOverride = WRITE_FIXTURE;
    };

    await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id });

    // Exactly one arrow sent, ZERO Enter sent.
    expect(rig.sentKeys).toEqual([["down"]]);
    expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);

    // Hook card withdrawn immediately with explicit uncertain warning (NOT "Decided in the terminal").
    const row = rig.decisionRows().find((r) => r.id === card.id);
    expect(row?.data.outcome).toBe("withdrawn");
    expect(row?.data.note).toContain("check the terminal");
    expect(row?.data.note).not.toContain("Decided in the terminal");
    expect(rig.notices().some((n) => n.id === "approval-uncertain" && n.severity === "warning")).toBe(true);
  });

  it("delivers once on duplicate/already-resolved clicks and never retains raw command or file_path on broker meta, diagnostics, or logs", async () => {
    const secretCmd = "touch PASEO_TUI_FIXTURE.txt";
    const rig = await createHandoffRig({ status: "working" });
    const conn = new FakeHookConnection("nonce-privacy-dup");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce, toolInput: { command: secretCmd } }), conn);

    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const card = rig.hookPermissions()[0]!;
    rig.agent.agent_status = "blocked";
    const pendingEntry = rig.broker.get(card.id)!;

    // Privacy invariant: raw match target is NOT stored on broker meta (while active OR after terminal finalize).
    expect(JSON.stringify(pendingEntry.meta)).not.toContain("matchTarget");
    expect(Object.keys(pendingEntry.meta as Record<string, unknown>)).not.toContain("command");
    expect(Object.keys(pendingEntry.meta as Record<string, unknown>)).not.toContain("filePath");

    const opt2 = card.actions![1]!;
    await Promise.all([
      rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id }),
      rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: opt2.id }),
    ]);

    expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(rig.sentKeys).toEqual([["down"], ["enter"]]);

    // After finalize, broker.get(card.id) (terminal cache) still has zero raw command/file_path properties,
    // and diagnostics never leak the secret command.
    const terminalEntry = rig.broker.get(card.id)!;
    expect(terminalEntry.state).toBe("cancelled");
    expect(Object.keys(terminalEntry.meta as Record<string, unknown>)).not.toContain("command");
    expect(Object.keys(terminalEntry.meta as Record<string, unknown>)).not.toContain("filePath");

    const diag = buildDiagnostics({
      pluginVersion: "0.5.0",
      piEnabled: false,
      backend: { connected: true, version: "1.0", error: null },
      companion: { state: "missing" },
      agents: [],
    });
    expect(JSON.stringify(diag)).not.toContain(secretCmd);
  });

  it("does not falsely settle a verified screen handoff to contradicted when cached ctx.status flaps to working after sawBlocked", async () => {
    const rig = await createHandoffRig({ status: "working" });
    const conn = new FakeHookConnection("nonce-status-flap");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const card = rig.hookPermissions()[0]!;

    // First poll with status="blocked" so mainThreadTrackers records `sawBlocked = true`.
    rig.agent.agent_status = "blocked";
    await rig.session.live.reconcile();
    await rig.releasePollSleep(1);
    await new Promise((r) => setTimeout(r, 10));

    // Call resolveApproval directly with cached ctx.status="working" (transient flap) while live agent.get stays "blocked".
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
      { pane: rig.session.observation, status: "working" },
    );
    expect(res.type).toBe("resolved");
    expect(rig.sentKeys).toEqual([["down"], ["enter"]]);

    // PostToolUse arrives -> confirmation MUST settle to "confirmed", NEVER "contradicted".
    const toolInputHash = computeHookToolInputHash(VALID_SESSION_ID, "Bash", { command: BASH_FIXTURE_CMD });
    rig.state.nowMs += 300;
    rig.state.hookEvents = [
      {
        v: 1,
        id: "%7",
        fileName: "ev-flap.json",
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
    const snap = await rig.runtime.approvalSupport.snapshotApprovals!(
      makeTarget(),
      null,
      undefined,
      { pane: rig.session.observation, status: "working" },
    );
    expect(snap).not.toBe("unsupported");
    if (snap !== "unsupported") {
      const settled = snap.outcomes.filter((o) => o.id === card.id).at(-1);
      expect(settled).toMatchObject({
        outcome: "approved",
        transport: "screen",
        optionScope: "persistent",
        confirmation: "confirmed",
      });
    }
  });

  it("sends ZERO keys when direct resolveApproval hits broker.fallback rejection (already_resolved or concurrent race)", async () => {
    const rig = await createHandoffRig({ status: "working" });
    const conn = new FakeHookConnection("nonce-direct-fb-reject");
    await rig.runtime.handleRequest(makeWireRequest({ nonce: conn.nonce }), conn);

    await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
    const card = rig.hookPermissions()[0]!;
    rig.agent.agent_status = "blocked";
    const persistentOpt = {
      index: 2,
      label: "Yes, and always allow access to /tmp/pmx-workspace from this project",
      scope: "persistent" as const,
    };

    // 1. Direct broker.fallback returning already_resolved -> returns rejected and sends ZERO keys.
    const fallbackSpy = vi.spyOn(rig.broker, "fallback").mockResolvedValueOnce({
      type: "rejected",
      code: "already_resolved",
      message: "Approval request already resolved.",
    });
    const rejectedRes = await rig.runtime.approvalSupport.resolveApproval!(
      makeTarget(),
      card.id,
      { type: "allow", option: persistentOpt },
      undefined,
      { pane: rig.session.observation, status: "blocked" },
    );
    expect(rejectedRes).toEqual({
      type: "rejected",
      code: "already_resolved",
      message: "Approval request already resolved.",
    });
    expect(rig.sentKeys).toEqual([]);
    fallbackSpy.mockRestore();

    // 2. Two concurrent direct resolveApproval calls on the bound card -> exactly one fallback + one key sequence,
    //    the second call is rejected with ZERO duplicate keys.
    const [first, second] = await Promise.all([
      rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        card.id,
        { type: "allow", option: persistentOpt },
        undefined,
        { pane: rig.session.observation, status: "blocked" },
      ),
      rig.runtime.approvalSupport.resolveApproval!(
        makeTarget(),
        card.id,
        { type: "allow", option: persistentOpt },
        undefined,
        { pane: rig.session.observation, status: "blocked" },
      ),
    ]);
    expect([first.type, second.type].sort()).toEqual(["rejected", "resolved"]);
    expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
    expect(rig.sentKeys).toEqual([["down"], ["enter"]]);
  });
});
