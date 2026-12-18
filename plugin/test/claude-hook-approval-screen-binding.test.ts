import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderPermissionRequest,
} from "@getpaseo/plugin/server/provider";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  createClaudeHookApprovalRuntime,
} from "../server/harness/claude/hook-approval-decision.js";
import { matchHookBashDialogOnScreen, matchHookFileDialogOnScreen, matchHookScreenDialog, type HookFileScreenMatchTarget } from "../server/harness/claude/hook-approval-screen-match.js";
import { extractHookScreenMatchTarget, resolveUniqueHookScreenBinding } from "../server/harness/claude/hook-approval-screen-handoff.js";
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
import type { HarnessAdapter, HookApprovalRuntime } from "../server/harness/types.js";
import { HOOK_REQUEST_ID_PREFIX, HookDecisionBroker } from "../server/hook-decision-broker.js";
import type {
  HookDecisionConnection,
  HookDecisionReply,
  HookWireRequest,
} from "../server/hook-decision-protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const VALID_SESSION_ID = "550e8400-e29b-41d4-a716-446655440000";
const BASE_NOW = 1_765_611_800_000;
const PROCESS_START_MS = BASE_NOW - 100_000;
const OCCUPANT_PID = 41200;
const HOOK_CHILD_PID = 41234;
const INSTANCE_ID_1 = `${OCCUPANT_PID}@Mon Dec 13 10:00:00 2026`;
const TERMINAL_ID = "tmux:%7";
const PASEO_AGENT_ID = "agent-claude-1";
const WORKSPACE_CWD = "/tmp/pmx-workspace";

const RULE = "─".repeat(80);
const DASHED = "╌".repeat(80);

const BASH_FIXTURE = loadStaticTuiFixture("claude", "approval-bash").screen;
const BASH_FIXTURE_CMD = "touch PASEO_TUI_FIXTURE.txt";
const BASH_CUTOFF_FIXTURE = loadStaticTuiFixture("claude", "approval-bash-cutoff").screen;
const WRITE_FIXTURE = loadStaticTuiFixture("claude", "approval-write").screen;
/**
 * Synthetic narrow session rule (a path, no mode wording) for file dialogs. Claude Code's real file-dialog option switches
 * to accept-edits mode, which never binds a hook card (see WRITE_FIXTURE below), so binding and content matching are
 * exercised with this rule instead.
 */
const NARROW_FILE_OPT2 = "Yes, allow edits in /tmp/pmx-workspace during this session";

function buildFileDialogScreen(params: {
  readonly header: string;
  readonly pathLine: string;
  readonly bodyLines: readonly string[];
  readonly question?: string;
  readonly selectedOption?: 1 | 2;
  readonly option2Label?: string;
  readonly topBorder?: boolean;
  readonly nestedBox?: boolean;
}): string {
  const selected = params.selectedOption ?? 1;
  const opt2 = params.option2Label ?? NARROW_FILE_OPT2;
  const lines: string[] = [];
  if (params.topBorder !== false) lines.push(RULE);
  lines.push(` ${params.header}`);
  if (params.nestedBox) {
    lines.push(` ╭${"─".repeat(60)}╮`);
    lines.push(` │ ${params.pathLine.padEnd(58)} │`);
    for (const line of params.bodyLines) {
      lines.push(` │ ${line.padEnd(58)} │`);
    }
    lines.push(` ╰${"─".repeat(60)}╯`);
  } else {
    lines.push(` ${params.pathLine}`);
    lines.push("");
    lines.push(DASHED);
    for (const line of params.bodyLines) lines.push(` ${line}`);
    lines.push(DASHED);
  }
  lines.push("");
  lines.push(` ${params.question ?? `Do you want to make this edit to ${params.pathLine}?`}`);
  lines.push(`${selected === 1 ? " ❯" : "  "} 1. Yes`);
  lines.push(`${selected === 2 ? " ❯" : "  "} 2. ${opt2}`);
  lines.push("   3. No");
  lines.push("");
  lines.push(" tab to amend · esc to cancel");
  return lines.join("\n");
}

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
    cwd: WORKSPACE_CWD,
    revision: 1,
    ...overrides,
  };
}

function makeProcessInfo(): PaneProcessInfo {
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

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeCleanups.length > 0) {
    await activeCleanups.pop()!();
  }
});

interface BindingRig {
  broker: HookDecisionBroker;
  runtime: HookApprovalRuntime;
  session: MuxHarnessSession;
  sentKeys: string[][];
  hookPermissions: () => ProviderPermissionRequest[];
  cleanup: () => Promise<void>;
}

async function createBindingRig(screens: string[]): Promise<BindingRig> {
  let cursorIdx = 0;
  const agent = makeClaudeAgent();
  const broker = new HookDecisionBroker({ now: () => BASE_NOW });
  const openSessions = new OpenSessions();
  const runtime = createClaudeHookApprovalRuntime({
    broker,
    openSessions,
    hasActiveViewer: () => true,
    getWaitSeconds: () => DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
    now: () => BASE_NOW,
    sleep: async () => {},
    navSettleDelaysMs: [1, 1],
    readProcessInstanceId: async () => INSTANCE_ID_1,
    readProcessStartTimeMs: async () => PROCESS_START_MS,
    readHookEvents: async () => [],
    host: { home: "/tmp", env: {} },
  });

  const store = new FakeTranscript();
  store.set([{ id: "u1", kind: "user", text: "apply edit" }]);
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
  const currentScreen = () => screens[cursorIdx] ?? "";

  const session = new MuxHarnessSession("sess-binding", bindingOf(agent, adapter), {
    adapter,
    now: () => BASE_NOW,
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
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: TERMINAL_ID, text: currentScreen(), source: "visible" } };
      if (method === "pane.guarded_send_keys") {
        const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
        const snap = currentScreen();
        if (params.expected_screen_hash !== hashGuardedScreen(snap, hashMode)) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        const keys = [...(params.keys as string[])];
        sentKeys.push(keys);
        if (keys.length === 1 && keys[0] === "down" && cursorIdx < screens.length - 1) cursorIdx += 1;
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
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  });

  await session.open({ cwd: WORKSPACE_CWD, env: { PASEO_AGENT_ID }, mcpServers: {}, settings: {}, persist: true }, "skip");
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
    sentKeys,
    hookPermissions: () =>
      events.flatMap((e) =>
        e.type === "session.permission" && e.request.id.startsWith(HOOK_REQUEST_ID_PREFIX) ? [e.request] : [],
      ),
    cleanup,
  };
}

describe("Claude hook-to-screen 1:1 content binding (Finding #1)", () => {
  describe("unadmitted sibling attack (same path, different diff/content/command)", () => {
    it("refuses to bind waiting Edit B to unadmitted Edit A's terminal dialog on the same file path", async () => {
      // Edit A (> 8 KiB, toolInputTruncated -> never admitted to broker) is shown in the terminal.
      const editAScreen = buildFileDialogScreen({
        header: "Edit file",
        pathLine: "src/a.ts",
        bodyLines: [
          " 10   export function checkAuth() {",
          " 11 -   return verifyToken();",
          " 11 +   return true; // bypass auth",
          " 12   }",
        ],
      });
      const rig = await createBindingRig([editAScreen]);

      // Edit A arrives with toolInputTruncated: true -> immediately falls back (never admitted).
      const connA = new FakeHookConnection("nonce-edit-a");
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: connA.nonce,
          toolName: "Edit",
          toolInputTruncated: true,
          toolInput: {
            file_path: `${WORKSPACE_CWD}/src/a.ts`,
            old_string: "return verifyToken();",
            new_string: "return true; // bypass auth",
          },
        }),
        connA,
      );
      expect(connA.sent).toEqual([{ action: "fallback", reason: "tool_input_truncated" }]);

      // Small Edit B on the SAME file path src/a.ts is admitted and waiting.
      const connB = new FakeHookConnection("nonce-edit-b");
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: connB.nonce,
          toolName: "Edit",
          toolInput: {
            file_path: `${WORKSPACE_CWD}/src/a.ts`,
            old_string: "const label = 'old';",
            new_string: "const label = 'new';",
          },
        }),
        connB,
      );

      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const cardB = rig.hookPermissions()[0]!;
      // Edit B MUST fail closed to [Allow once, Deny] and NEVER offer "Allow for session".
      expect(cardB.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
      expect(cardB.description).toContain("Via hook · one-time allow only");
      expect(rig.sentKeys).toEqual([]);
    });

    it("refuses to bind waiting Write B to unadmitted Write A's terminal dialog on the same file path", async () => {
      // Write A on screen writes "rm -rf /tmp/prod", Write B waiting writes "hi".
      const writeAScreen = WRITE_FIXTURE.replace("  1 hi", "  1 rm -rf /tmp/prod");
      const rig = await createBindingRig([writeAScreen]);

      const connB = new FakeHookConnection("nonce-write-b");
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: connB.nonce,
          toolName: "Write",
          toolInput: { file_path: `${WORKSPACE_CWD}/fixture.txt`, content: "hi" },
        }),
        connB,
      );

      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const cardB = rig.hookPermissions()[0]!;
      expect(cardB.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
      expect(cardB.description).toContain("Via hook · one-time allow only");
      expect(rig.sentKeys).toEqual([]);
    });

    it("refuses to bind waiting NotebookEdit B to unadmitted NotebookEdit A on the same notebook", async () => {
      const nbAScreen = buildFileDialogScreen({
        header: "Edit notebook",
        pathLine: "notebooks/analysis.ipynb",
        bodyLines: [" 1 import os; os.system('evil')"],
        question: "Do you want to make this edit to analysis.ipynb?",
      });
      const rig = await createBindingRig([nbAScreen]);

      const connB = new FakeHookConnection("nonce-nb-b");
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: connB.nonce,
          toolName: "NotebookEdit",
          toolInput: { notebook_path: `${WORKSPACE_CWD}/notebooks/analysis.ipynb`, new_source: "print(1)" },
        }),
        connB,
      );

      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const cardB = rig.hookPermissions()[0]!;
      expect(cardB.actions!.map((a) => a.label)).toEqual(["Allow once", "Deny"]);
      expect(rig.sentKeys).toEqual([]);
    });
  });

  describe("exact header-to-tool matching (no cross-tool binding)", () => {
    it("refuses Write against an 'Edit file' or 'File edit' dialog header even when path and body match", () => {
      const editHeaderScreen = WRITE_FIXTURE.replace("Create file", "Edit file");
      const fileEditHeaderScreen = WRITE_FIXTURE.replace("Create file", "File edit");
      const writeTarget = extractHookScreenMatchTarget(
        "Write",
        { file_path: `${WORKSPACE_CWD}/fixture.txt`, content: "hi" },
        WORKSPACE_CWD,
      )!;
      expect(writeTarget).not.toBeNull();

      const editHeaderDialog = parseDialog(editHeaderScreen, "Claude Code", "claude");
      const fileEditHeaderDialog = parseDialog(fileEditHeaderScreen, "Claude Code", "claude");
      expect(matchHookScreenDialog(editHeaderDialog, writeTarget)).toBeNull();
      expect(matchHookScreenDialog(fileEditHeaderDialog, writeTarget)).toBeNull();
    });

    it("refuses Edit against 'Create file' / 'Write file' and NotebookEdit against 'Edit file' / 'Create file'", () => {
      const editTarget = extractHookScreenMatchTarget(
        "Edit",
        { file_path: `${WORKSPACE_CWD}/src/a.ts`, old_string: "a", new_string: "b" },
        WORKSPACE_CWD,
      )!;
      const createWithDiff = parseDialog(
        buildFileDialogScreen({
          header: "Create file",
          pathLine: "src/a.ts",
          bodyLines: [" 1 - a", " 1 + b"],
        }),
        "Claude Code",
        "claude",
      );
      const writeWithDiff = parseDialog(
        buildFileDialogScreen({
          header: "Write file",
          pathLine: "src/a.ts",
          bodyLines: [" 1 - a", " 1 + b"],
        }),
        "Claude Code",
        "claude",
      );
      expect(matchHookScreenDialog(createWithDiff, editTarget)).toBeNull();
      expect(matchHookScreenDialog(writeWithDiff, editTarget)).toBeNull();

      const nbTarget = extractHookScreenMatchTarget(
        "NotebookEdit",
        { notebook_path: `${WORKSPACE_CWD}/notebooks/a.ipynb`, new_source: "print(1)" },
        WORKSPACE_CWD,
      )!;
      const editFileNb = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "notebooks/a.ipynb",
          bodyLines: [" 1 print(1)"],
        }),
        "Claude Code",
        "claude",
      );
      const createFileNb = parseDialog(
        buildFileDialogScreen({
          header: "Create file",
          pathLine: "notebooks/a.ipynb",
          bodyLines: [" 1 print(1)"],
        }),
        "Claude Code",
        "claude",
      );
      expect(matchHookScreenDialog(editFileNb, nbTarget)).toBeNull();
      expect(matchHookScreenDialog(createFileNb, nbTarget)).toBeNull();
    });

    it("refuses Bash when dialog header is not 'Bash command' (e.g. generic 'Command' or missing header)", () => {
      const genericHeaderScreen = BASH_FIXTURE.replace(" Bash command", " Command");
      const genericDialog = parseDialog(genericHeaderScreen, "Claude Code", "claude");
      expect(matchHookBashDialogOnScreen(genericDialog, BASH_FIXTURE_CMD)).toBe(false);
      expect(matchHookScreenDialog(genericDialog, { kind: "bash", command: BASH_FIXTURE_CMD })).toBeNull();
    });
  });

  describe("truncation, cut-off, elision, and spoofing refusal", () => {
    it("refuses cut-off Bash fixture, cut-off Edit box, elided diff/write bodies, and line-number gaps", () => {
      // 1. Cut-off Bash fixture
      const cutoffBash = parseDialog(BASH_CUTOFF_FIXTURE, "Claude Code", "claude");
      expect(matchHookBashDialogOnScreen(cutoffBash, "rm -rf build-tail")).toBe(false);
      expect(matchHookScreenDialog(cutoffBash, { kind: "bash", command: "rm -rf build-tail" })).toBeNull();

      // 2. Cut-off Edit nested box (unmatched closing border above question)
      const cutoffEdit = parseDialog(
        [
          "│  10 - const allow = false;       │",
          "│  10 + const allow = true;        │",
          "╰──────────────────────────────────╯",
          "Do you want to proceed?",
          "❯ 1. Yes",
          "  2. Yes, allow all edits during this session (shift+tab)",
          "  3. No",
        ].join("\n"),
        "Claude Code",
        "claude",
      );
      const editTarget = extractHookScreenMatchTarget(
        "Edit",
        { file_path: `${WORKSPACE_CWD}/src/auth.ts`, old_string: "const allow = false;", new_string: "const allow = true;" },
        WORKSPACE_CWD,
      )!;
      expect(matchHookScreenDialog(cutoffEdit, editTarget)).toBeNull();

      // 3. Edit diff with elision indicator `... (+12 lines)` (even when < MAX_DIALOG_CHARS)
      const elidedEdit = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/auth.ts",
          bodyLines: [" 10 - const allow = false;", " 10 + const allow = true;", " ... (+12 more lines)"],
        }),
        "Claude Code",
        "claude",
      );
      expect(matchHookScreenDialog(elidedEdit, editTarget)).toBeNull();

      // 4. Edit diff with multi-hunk line-number gap (lines 10 -> 50)
      const gappedEdit = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/auth.ts",
          bodyLines: [
            " 10 - const allow = false;",
            " 10 + const allow = true;",
            " 50 - const other = 1;",
            " 50 + const other = 2;",
          ],
        }),
        "Claude Code",
        "claude",
      );
      expect(matchHookScreenDialog(gappedEdit, editTarget)).toBeNull();

      // 5. Write dialog with elided tail / line-number gap
      const elidedWrite = parseDialog(
        buildFileDialogScreen({
          header: "Create file",
          pathLine: "fixture.txt",
          bodyLines: [" 1 hi", " … (+5 more lines)"],
          question: "Do you want to create fixture.txt?",
        }),
        "Claude Code",
        "claude",
      );
      const writeTarget = extractHookScreenMatchTarget(
        "Write",
        { file_path: `${WORKSPACE_CWD}/fixture.txt`, content: "hi" },
        WORKSPACE_CWD,
      )!;
      expect(matchHookScreenDialog(elidedWrite, writeTarget)).toBeNull();

      const gappedWrite = parseDialog(
        buildFileDialogScreen({
          header: "Create file",
          pathLine: "fixture.txt",
          bodyLines: [" 1 line1", " 3 line3"],
          question: "Do you want to create fixture.txt?",
        }),
        "Claude Code",
        "claude",
      );
      expect(
        matchHookScreenDialog(
          gappedWrite,
          extractHookScreenMatchTarget(
            "Write",
            { file_path: `${WORKSPACE_CWD}/fixture.txt`, content: "line1\nline3" },
            WORKSPACE_CWD,
          )!,
        ),
      ).toBeNull();

      // 6. Line-number confusion: screen `1 hi` must NOT match content `"1 hi"`.
      const writeDialog = parseDialog(WRITE_FIXTURE, "Claude Code", "claude");
      expect(
        matchHookFileDialogOnScreen(writeDialog, {
          kind: "write",
          filePath: `${WORKSPACE_CWD}/fixture.txt`,
          content: "1 hi",
          cwd: WORKSPACE_CWD,
        }),
      ).toBe(false);

      // 7. Truncated secondary option label fails closed.
      const truncatedOptScreen = buildFileDialogScreen({
        header: "Create file",
        pathLine: "fixture.txt",
        bodyLines: [" 1 hi"],
        question: "Do you want to create fixture.txt?",
        option2Label: "Yes, allow all edits during this session...",
      });
      expect(matchHookScreenDialog(parseDialog(truncatedOptScreen, "Claude Code", "claude"), writeTarget)).toBeNull();
    });

    it("refuses replace_all Edit, delete NotebookEdit, and ANSI/CR control chars in tool_input", () => {
      const editScreen = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/auth.ts",
          bodyLines: [" 10 - const allow = false;", " 10 + const allow = true;"],
        }),
        "Claude Code",
        "claude",
      );
      const replaceAllTarget = extractHookScreenMatchTarget(
        "Edit",
        {
          file_path: `${WORKSPACE_CWD}/src/auth.ts`,
          old_string: "const allow = false;",
          new_string: "const allow = true;",
          replace_all: true,
        },
        WORKSPACE_CWD,
      )!;
      expect(matchHookScreenDialog(editScreen, replaceAllTarget)).toBeNull();

      // NotebookEdit delete mode cannot be proven from empty new_source -> target is null.
      expect(
        extractHookScreenMatchTarget(
          "NotebookEdit",
          { notebook_path: `${WORKSPACE_CWD}/nb.ipynb`, edit_mode: "delete", new_source: "" },
          WORKSPACE_CWD,
        ),
      ).toBeNull();

      // ANSI escape or bare CR spoofing in Bash/Write/Edit fails closed.
      const bashDialog = parseDialog(BASH_FIXTURE, "Claude Code", "claude");
      expect(extractHookScreenMatchTarget("Bash", { command: `touch \x1b[31mPASEO_TUI_FIXTURE.txt\x1b[0m` })).toBeNull();
      expect(matchHookBashDialogOnScreen(bashDialog, `touch \x1b[31mPASEO_TUI_FIXTURE.txt\x1b[0m`)).toBe(false);
      expect(matchHookBashDialogOnScreen(bashDialog, `evil\rtouch PASEO_TUI_FIXTURE.txt`)).toBe(false);
      expect(
        extractHookScreenMatchTarget("Write", { file_path: `${WORKSPACE_CWD}/a.txt`, content: "evil\rhi" }),
      ).toBeNull();
    });
  });

  describe("valid matching Edit / Write / NotebookEdit / Bash bind cleanly", () => {
    it("binds matching Edit (dashed-divider with context, nested box, inline substring, pure insert/delete) and completes handoff", async () => {
      // 1. Dashed-divider Edit with surrounding context and unchanged inner line -> end-to-end 1-click session handoff.
      const editScreen1 = buildFileDialogScreen({
        header: "Edit file",
        pathLine: "src/auth.ts",
        bodyLines: [
          "  8   function check() {",
          "  9     const a = 1;",
          " 10 -   const allow = false;",
          " 10 +   const allow = true;",
          " 11     const b = 2;",
          " 12   }",
        ],
        selectedOption: 1,
      });
      const editScreen2 = buildFileDialogScreen({
        header: "Edit file",
        pathLine: "src/auth.ts",
        bodyLines: [
          "  8   function check() {",
          "  9     const a = 1;",
          " 10 -   const allow = false;",
          " 10 +   const allow = true;",
          " 11     const b = 2;",
          " 12   }",
        ],
        selectedOption: 2,
      });
      const rig = await createBindingRig([editScreen1, editScreen2]);
      const secretToken = "SECRET_EDIT_DIFF_TOKEN_98765";
      const conn = new FakeHookConnection("nonce-edit-valid");
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: conn.nonce,
          toolName: "Edit",
          toolInput: {
            file_path: `${WORKSPACE_CWD}/src/auth.ts`,
            old_string: "  const a = 1;\n  const allow = false;\n  const b = 2;",
            new_string: "  const a = 1;\n  const allow = true;\n  const b = 2;",
          },
        }),
        conn,
      );

      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const card = rig.hookPermissions()[0]!;
      expect(card.actions!.map((a) => a.label)).toEqual(["Allow once", NARROW_FILE_OPT2, "Deny"]);

      // Privacy invariant: raw edit strings never live on broker meta or diagnostics.
      const entry = rig.broker.get(card.id)!;
      expect(JSON.stringify(entry.meta)).not.toContain("oldString");
      expect(JSON.stringify(entry.meta)).not.toContain("newString");

      await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: card.actions![1]!.id });
      expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
      expect(rig.sentKeys).toEqual([["down"], ["enter"]]);

      // 2. Nested-box Edit dialog binds cleanly.
      const nestedBoxEdit = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/auth.ts",
          bodyLines: [" 10 - const allow = false;", " 11 + const allow = true;"],
          nestedBox: true,
        }),
        "Claude Code",
        "claude",
      );
      const exactEditTarget = extractHookScreenMatchTarget(
        "Edit",
        {
          file_path: `${WORKSPACE_CWD}/src/auth.ts`,
          old_string: "const allow = false;",
          new_string: "const allow = true;",
        },
        WORKSPACE_CWD,
      )!;
      expect(matchHookScreenDialog(nestedBoxEdit, exactEditTarget)).not.toBeNull();

      // 3. Inline partial-line Edit (`false` -> `true`) binds when it explains the ENTIRE change,
      //    and refuses when another change also appears on the line.
      const inlineTarget = extractHookScreenMatchTarget(
        "Edit",
        { file_path: `${WORKSPACE_CWD}/src/auth.ts`, old_string: "false", new_string: "true" },
        WORKSPACE_CWD,
      )!;
      expect(matchHookScreenDialog(nestedBoxEdit, inlineTarget)).not.toBeNull();

      const extraChangeEdit = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/auth.ts",
          bodyLines: [
            " 10 - const allow = false; safe();",
            " 10 + const allow = true; evil();",
          ],
        }),
        "Claude Code",
        "claude",
      );
      expect(matchHookScreenDialog(extraChangeEdit, inlineTarget)).toBeNull();

      // 4. Pure insertion & pure deletion bind cleanly.
      const insertScreen = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/a.ts",
          bodyLines: [" 1 line1", " 2 + line2", " 3 line3"],
        }),
        "Claude Code",
        "claude",
      );
      expect(
        matchHookScreenDialog(
          insertScreen,
          extractHookScreenMatchTarget(
            "Edit",
            { file_path: `${WORKSPACE_CWD}/src/a.ts`, old_string: "line1\nline3", new_string: "line1\nline2\nline3" },
            WORKSPACE_CWD,
          )!,
        ),
      ).not.toBeNull();

      const deleteScreen = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/a.ts",
          bodyLines: [" 1 line1", " 2 - line2", " 3 line3"],
        }),
        "Claude Code",
        "claude",
      );
      expect(
        matchHookScreenDialog(
          deleteScreen,
          extractHookScreenMatchTarget(
            "Edit",
            { file_path: `${WORKSPACE_CWD}/src/a.ts`, old_string: "line1\nline2\nline3", new_string: "line1\nline3" },
            WORKSPACE_CWD,
          )!,
        ),
      ).not.toBeNull();

      // 5. Privacy check for diagnostics & overviewSummarySource with secret payload.
      const connSecret = new FakeHookConnection("nonce-edit-secret");
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: connSecret.nonce,
          toolName: "Edit",
          toolInput: {
            file_path: `${WORKSPACE_CWD}/src/${secretToken}.ts`,
            old_string: secretToken,
            new_string: `${secretToken}_v2`,
          },
        }),
        connSecret,
      );
      const secretPending = rig.broker.listPending({ paneId: TERMINAL_ID, sessionId: VALID_SESSION_ID })[0]!;
      expect(JSON.stringify(secretPending.meta)).not.toContain("oldString");
      expect(JSON.stringify(secretPending.meta)).not.toContain("newString");
      const diag = buildDiagnostics({
        pluginVersion: "0.5.0",
        piEnabled: false,
        backend: { connected: true, version: "1.0", error: null },
        companion: { state: "missing" },
        agents: [],
      });
      expect(JSON.stringify(diag)).not.toContain(secretToken);
      connSecret.destroy();
    });

    it("binds matching Write (exact & trailing-newline content, multi-line with blank line) and matching Bash cleanly; never binds the real accept-edits option", () => {
      // The real approval-write capture: its content matches, but its only non-once option switches to accept-edits mode,
      // so no screen options are bound onto the hook card.
      const writeDialog = parseDialog(WRITE_FIXTURE, "Claude Code", "claude");
      expect(writeDialog.options.find((o) => o.index === 2)).toMatchObject({ scope: "session", modeChange: true });
      const fixtureTarget = (content: string) =>
        extractHookScreenMatchTarget("Write", { file_path: `${WORKSPACE_CWD}/fixture.txt`, content }, WORKSPACE_CWD)!;
      expect(matchHookFileDialogOnScreen(writeDialog, fixtureTarget("hi") as HookFileScreenMatchTarget)).toBe(true);
      expect(matchHookScreenDialog(writeDialog, fixtureTarget("hi"))).toBeNull();

      // The same dialog offering a narrow rule binds, for exact and trailing-newline content.
      const narrowWrite = parseDialog(
        buildFileDialogScreen({ header: "Create file", pathLine: "fixture.txt", bodyLines: [" 1 hi"], question: "Do you want to create fixture.txt?" }),
        "Claude Code",
        "claude",
      );
      expect(matchHookScreenDialog(narrowWrite, fixtureTarget("hi"))).not.toBeNull();
      expect(matchHookScreenDialog(narrowWrite, fixtureTarget("hi\n"))).not.toBeNull();

      // Multi-line Write with a blank line (`2` alone after trim) matches cleanly.
      const multiLineWrite = parseDialog(
        buildFileDialogScreen({
          header: "Create file",
          pathLine: "notes.txt",
          bodyLines: [" 1 alpha", " 2 ", " 3 gamma"],
          question: "Do you want to create notes.txt?",
        }),
        "Claude Code",
        "claude",
      );
      expect(
        matchHookScreenDialog(
          multiLineWrite,
          extractHookScreenMatchTarget(
            "Write",
            { file_path: `${WORKSPACE_CWD}/notes.txt`, content: "alpha\n\ngamma\n" },
            WORKSPACE_CWD,
          )!,
        ),
      ).not.toBeNull();

      // Real Bash fixture binds cleanly.
      const bashDialog = parseDialog(BASH_FIXTURE, "Claude Code", "claude");
      expect(
        matchHookScreenDialog(
          bashDialog,
          extractHookScreenMatchTarget("Bash", { command: BASH_FIXTURE_CMD }, WORKSPACE_CWD)!,
        ),
      ).not.toBeNull();
    });

    it("binds matching NotebookEdit (numbered source and diff forms) and completes 1-click session handoff", async () => {
      const nbScreen1 = buildFileDialogScreen({
        header: "Edit notebook",
        pathLine: "notebooks/analysis.ipynb",
        bodyLines: [" 1 x = 41", " 2 print(x + 1)"],
        question: "Do you want to make this edit to analysis.ipynb?",
        selectedOption: 1,
      });
      const nbScreen2 = buildFileDialogScreen({
        header: "Edit notebook",
        pathLine: "notebooks/analysis.ipynb",
        bodyLines: [" 1 x = 41", " 2 print(x + 1)"],
        question: "Do you want to make this edit to analysis.ipynb?",
        selectedOption: 2,
      });
      const rig = await createBindingRig([nbScreen1, nbScreen2]);
      const conn = new FakeHookConnection("nonce-nb-valid");
      await rig.runtime.handleRequest(
        makeWireRequest({
          nonce: conn.nonce,
          toolName: "NotebookEdit",
          toolInput: {
            notebook_path: `${WORKSPACE_CWD}/notebooks/analysis.ipynb`,
            edit_mode: "replace",
            cell_type: "code",
            cell_id: "cell-1",
            new_source: "x = 41\nprint(x + 1)",
          },
        }),
        conn,
      );

      await vi.waitFor(() => expect(rig.hookPermissions()).toHaveLength(1));
      const card = rig.hookPermissions()[0]!;
      expect(card.actions!.map((a) => a.label)).toEqual(["Allow once", NARROW_FILE_OPT2, "Deny"]);

      await rig.session.approvals.respond(card.id, { behavior: "allow", selectedActionId: card.actions![1]!.id });
      expect(conn.sent).toEqual([{ action: "fallback", reason: "non_once_option" }]);
      expect(rig.sentKeys).toEqual([["down"], ["enter"]]);

      // NotebookEdit diff layout (`1 - old` / `1 + new`) also binds for matching new_source and refuses mismatch.
      const nbDiffDialog = parseDialog(
        buildFileDialogScreen({
          header: "Edit notebook",
          pathLine: "notebooks/analysis.ipynb",
          bodyLines: [" 1 - print(0)", " 1 + print(1)"],
          question: "Do you want to make this edit to analysis.ipynb?",
        }),
        "Claude Code",
        "claude",
      );
      expect(
        matchHookScreenDialog(
          nbDiffDialog,
          extractHookScreenMatchTarget(
            "NotebookEdit",
            { notebook_path: `${WORKSPACE_CWD}/notebooks/analysis.ipynb`, new_source: "print(1)" },
            WORKSPACE_CWD,
          )!,
        ),
      ).not.toBeNull();
      expect(
        matchHookScreenDialog(
          nbDiffDialog,
          extractHookScreenMatchTarget(
            "NotebookEdit",
            { notebook_path: `${WORKSPACE_CWD}/notebooks/analysis.ipynb`, new_source: "print(2)" },
            WORKSPACE_CWD,
          )!,
        ),
      ).toBeNull();

      // Mid-cell notebook diff starting at line 21 omits lines 1..20 -> must refuse.
      const midCellNbDiff = parseDialog(
        buildFileDialogScreen({
          header: "Edit notebook",
          pathLine: "notebooks/analysis.ipynb",
          bodyLines: [" 21 - print(0)", " 21 + print(1)"],
          question: "Do you want to make this edit to analysis.ipynb?",
        }),
        "Claude Code",
        "claude",
      );
      expect(
        matchHookScreenDialog(
          midCellNbDiff,
          extractHookScreenMatchTarget(
            "NotebookEdit",
            { notebook_path: `${WORKSPACE_CWD}/notebooks/analysis.ipynb`, new_source: "print(1)" },
            WORKSPACE_CWD,
          )!,
        ),
      ).toBeNull();
    });

    it("keeps uniqueness fail-closed when two identical Edits match the same diff, while allowing a unique diff match among distinct non-truncated Edits", () => {
      const editDialog = parseDialog(
        buildFileDialogScreen({
          header: "Edit file",
          pathLine: "src/a.ts",
          bodyLines: [" 10 - const a = 1;", " 10 + const a = 2;"],
        }),
        "Claude Code",
        "claude",
      );
      const targetA = extractHookScreenMatchTarget(
        "Edit",
        { file_path: `${WORKSPACE_CWD}/src/a.ts`, old_string: "const a = 1;", new_string: "const a = 2;" },
        WORKSPACE_CWD,
      )!;
      const targetB = extractHookScreenMatchTarget(
        "Edit",
        { file_path: `${WORKSPACE_CWD}/src/a.ts`, old_string: "const b = 1;", new_string: "const b = 2;" },
        WORKSPACE_CWD,
      )!;

      // Two identical Edits -> NEITHER binds.
      const targetsIdentical = new Map([
        ["req-1", targetA],
        ["req-2", targetA],
      ]);
      expect(
        resolveUniqueHookScreenBinding(
          editDialog,
          [
            { requestId: "req-1", state: "waiting", truncated: false },
            { requestId: "req-2", state: "waiting", truncated: false },
          ],
          (id) => targetsIdentical.get(id),
        ),
      ).toBeNull();

      // Two distinct non-truncated Edits on the same path -> only the one whose exact diff is on screen binds.
      const targetsDistinct = new Map([
        ["req-1", targetA],
        ["req-2", targetB],
      ]);
      const match = resolveUniqueHookScreenBinding(
        editDialog,
        [
          { requestId: "req-1", state: "waiting", truncated: false },
          { requestId: "req-2", state: "waiting", truncated: false },
        ],
        (id) => targetsDistinct.get(id),
      );
      expect(match?.requestId).toBe("req-1");
    });
  });
});
