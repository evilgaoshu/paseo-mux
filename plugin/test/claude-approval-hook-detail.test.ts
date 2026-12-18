import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summarizePendingDecision } from "../server/approvals-summary.js";
import {
  listPendingHookPermissions,
  resolveLocalPaneHookEventsTarget,
  type HookEventRecord,
} from "../server/backend/hook-events.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import {
  createClaudeHookApprovalDetailSource,
  isClaudeLifecycleHookInstalled,
  resolveClaudeHookSessionId,
} from "../server/harness/claude/hook-approval-detail.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
import { formatHeadTailCommand, sanitizeHookText } from "../server/harness/kit/hook-text-sanitize.js";
import {
  matchesHookCommandOnScreen,
  type HookApprovalDetailLookupResult,
  type TuiApprovalHookDetailSource,
} from "../server/harness/tui-approval-hook.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import type { ApprovalContext, ConfigTarget, HarnessAdapter, PendingApproval } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import {
  HOOK_EVENTS_MARKER,
  HOOK_PID_ANCESTRY_MARKER,
  HOOK_SCRIPT_NAME,
  TMUX_HOOK_MARKER,
} from "../shared/persisted-names.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const CLAUDE_APPROVAL_BASH = loadStaticTuiFixture("claude", "approval-bash").screen;
const CLAUDE_APPROVAL_BASH_CUTOFF = loadStaticTuiFixture("claude", "approval-bash-cutoff").screen;
const CLAUDE_APPROVAL_WRITE = loadStaticTuiFixture("claude", "approval-write").screen;
const CLAUDE_TRUST_PROMPT = loadStaticTuiFixture("claude", "trust-prompt").screen;

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_SESSION_ID = "99999999-8888-4777-8666-555555555555";
const PROC_START_MS = 1_700_000_000_000;
const NOW_MS = PROC_START_MS + 30_000;

const WRAPPED_COMMAND =
  "touch 'alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma-tau-upsilon-phi-chi-psi-omega.txt' && mkdir -p 'one-two-three-four-five-six-seven-eight-nine-ten-eleven-twelve-thirteen-fourteen-fifteen'";

// Matches the real Claude Code 2.1.332 120x40 wrapped Bash approval rendering (mid-word wrap + space wrap + `│ ` border).
const CLAUDE_WRAPPED_BASH_SCREEN = [
  "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
  " Bash command",
  " Tip: auto mode handles these prompts for you — choose \"switch to auto mode\" below",
  " demo",
  "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
  " │ touch 'alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma-tau-upsilon-phi",
  " │ -chi-psi-omega.txt' && mkdir -p",
  " │ 'one-two-three-four-five-six-seven-eight-nine-ten-eleven-twelve-thirteen-fourteen-fifteen'",
  "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don’t ask again for: touch *",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
  "",
  " Esc to cancel · Tab to amend",
].join("\n");

const CUTOFF_FULL_COMMAND = [
  ...Array.from({ length: 80 }, (_, i) => `echo line-${String(i).padStart(3, "0")} >> out.txt`),
  "rm -rf build-tail",
].join("\n");

const CUTOFF_WITH_SECRET_HEAD = [
  "export SECRET_HOOK_ONLY_KEY=top-secret-999",
  ...Array.from({ length: 80 }, (_, i) => `echo line-${String(i).padStart(3, "0")} >> out.txt`),
  "rm -rf build-tail",
].join("\n");

// Real Claude Code 2.1.332 cut-off rendering includes "This command requires approval" below the closing dashed divider.
const CLAUDE_CUTOFF_WITH_NOTICE_SCREEN = [
  ...Array.from({ length: 28 }, (_, i) => ` │ echo line-${String(i + 52).padStart(3, "0")} >> out.txt`),
  " │ rm -rf build-tail",
  "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
  " This command requires approval",
  "",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don't ask again for echo line-000 commands in /tmp/pmx-workspace",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
  " ↑ 58 more lines",
  " Esc to cancel · Tab to amend",
].join("\n");

async function writeEventFile(
  eventsDir: string,
  fileName: string,
  record: Record<string, unknown>,
): Promise<void> {
  await mkdir(eventsDir, { recursive: true, mode: 0o700 });
  await writeFile(join(eventsDir, fileName), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function makeApprovalHarness(opts: {
  paneId?: string;
  terminalId?: string;
  pid?: number;
  sessionId?: string;
  screen: string;
  status?: "blocked" | "idle" | "working";
  hookDetailSource?: TuiApprovalHookDetailSource;
  hookWaitDelaysMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  host?: { home: string; env: Readonly<Record<string, string | undefined>> };
}) {
  const paneId = opts.paneId ?? "tmux:%7";
  const terminalId = opts.terminalId ?? paneId;
  let pid = opts.pid ?? 4242;
  let screen = opts.screen;
  let status: "blocked" | "idle" | "working" = opts.status ?? "blocked";
  const sentKeys: string[][] = [];
  const controller = new AbortController();

  const request = mockBackendRequest(async (method, params) => {
    if (method === "pane.read") {
      return { type: "pane_read", read: { pane_id: paneId, text: screen } };
    }
    if (method === "agent.get") {
      return {
        type: "agent_get",
        agent: {
          terminal_id: terminalId,
          pane_id: paneId,
          agent: "claude",
          name: "claude",
          cwd: "/work",
          foreground_cwd: "/work",
          title: null,
          terminal_title: null,
          terminal_title_stripped: null,
          display_agent: "claude",
          agent_status: status,
          screen_detection_skipped: false,
          state_labels: {},
          tokens: {},
          agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: opts.sessionId ?? SESSION_ID },
          workspace_id: "tmux:ws:$0",
          tab_id: "tmux:tab:@0",
          focused: true,
          launch_pending: false,
          interactive_ready: true,
          state_change_seq: 1,
          completion_seq: null,
          revision: 1,
        },
      };
    }
    if (method === "pane.process_info") {
      const proc: PaneProcessInfo = {
        pane_id: paneId,
        foreground_process_group_id: pid,
        tty: "/dev/ttys001",
        foreground_processes: [{ pid, name: "claude" }],
      };
      return { type: "pane_process_info", process_info: proc };
    }
    if (method === "pane.guarded_send_keys") {
      const keys = (params as { keys: string[] }).keys;
      sentKeys.push([...keys]);
      return { type: "ok", mode: "best-effort" };
    }
    throw new Error(`unexpected method: ${method}`);
  });

  const target: ConfigTarget = {
    pid,
    ref: { kind: "id", value: opts.sessionId ?? SESSION_ID },
    instanceId: `local:${pid}`,
  };
  const ctx: ApprovalContext = {
    pane: {
      terminalId,
      paneId: () => paneId,
      request,
      signal: controller.signal,
    },
    status,
    ...(opts.host ? { host: opts.host } : {}),
  };

  const support = createTuiApprovalSupport({
    label: "Claude Code",
    harness: "claude",
    ...(opts.hookDetailSource ? { hookDetailSource: opts.hookDetailSource } : {}),
    ...(opts.hookWaitDelaysMs ? { hookWaitDelaysMs: opts.hookWaitDelaysMs } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    readProcessInstanceId: async (livePid) => `local:${livePid}`,
  });

  return {
    support,
    target,
    ctx,
    sentKeys,
    setScreen: (next: string) => {
      screen = next;
    },
    setStatus: (next: "blocked" | "idle" | "working") => {
      status = next;
      ctx.status = next;
    },
    setPid: (next: number) => {
      pid = next;
    },
    snap: (cursor: number | null = null) => support.snapshotApprovals!(target, cursor, controller.signal, ctx),
    resolve: (id: string, type: "allow" | "deny") =>
      support.resolveApproval!(target, id, { type }, controller.signal, ctx),
  };
}

describe("hook command sanitization and head+tail formatting", () => {
  it("visibly escapes C0/C1 controls, ANSI CSI/OSC/ESC sequences, bare CR, bidi controls, zero-width chars, and lone surrogates while keeping LF and TAB", () => {
    const hostile =
      "echo \x1b[31mred\x1b[0m\r\n" +
      "\techo \x1b]0;spoof\x07\x9b2J\x9d0;c1\x9c\n" +
      "safe\rrm -rf /\x00\x08\x7f\n" +
      "bidi:\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\n" +
      "invis:\u200b\u200c\u200d\u2028\u2029\u2060\ufeff\uD800ok🚀";

    const clean = sanitizeHookText(hostile);

    // Preserves LF, TAB, and well-formed emoji; normalizes CRLF -> LF.
    expect(clean).toContain("\n\techo ");
    expect(clean).toContain("ok🚀");
    // Visibly escapes ANSI/control sequences and bare CR.
    expect(clean).toContain("\\x1b[31mred\\x1b[0m");
    expect(clean).toContain("\\x1b]0;spoof\\x07");
    expect(clean).toContain("\\u009b2J\\u009d0;c1\\u009c");
    expect(clean).toContain("safe\\rrm -rf /\\x00\\x08\\x7f");
    // Visibly escapes every bidi and zero-width spoofing character.
    for (const seq of [
      "\\u061c",
      "\\u200e",
      "\\u200f",
      "\\u202a",
      "\\u202b",
      "\\u202c",
      "\\u202d",
      "\\u202e",
      "\\u2066",
      "\\u2067",
      "\\u2068",
      "\\u2069",
      "\\u200b",
      "\\u2028",
      "\\u2029",
      "\\u2060",
      "\\ufeff",
      "\\ud800",
    ]) {
      expect(clean, `expected visible escape ${seq}`).toContain(seq);
    }
    // Zero raw dangerous control or bidi codepoints remain.
    expect(clean).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/);
    expect(clean.isWellFormed()).toBe(true);
  });

  it("formats oversized commands with BOTH head and tail and explicit omitted counts within budget", () => {
    const short = formatHeadTailCommand("touch a.txt", 120);
    expect(short).toEqual({ text: "touch a.txt", truncated: false });

    const multiline = formatHeadTailCommand(CUTOFF_WITH_SECRET_HEAD, 500);
    expect(multiline.truncated).toBe(true);
    expect(multiline.text.length).toBeLessThanOrEqual(500);
    expect(multiline.text).toContain("export SECRET_HOOK_ONLY_KEY=top-secret-999");
    expect(multiline.text).toContain("rm -rf build-tail");
    expect(multiline.text).toMatch(/… \[\d+ chars, \d+ lines omitted\] …/);

    // Single-line command with surrogate-pair emojis stays well-formed and preserves both ends.
    const singleLine = `HEAD_MARKER_${"🚀".repeat(400)}_TAIL_MARKER`;
    const singleFormatted = formatHeadTailCommand(singleLine, 220);
    expect(singleFormatted.truncated).toBe(true);
    expect(singleFormatted.text.length).toBeLessThanOrEqual(220);
    expect(singleFormatted.text.startsWith("HEAD_MARKER_")).toBe(true);
    expect(singleFormatted.text.endsWith("_TAIL_MARKER")).toBe(true);
    expect(singleFormatted.text).toMatch(/… \[\d+ chars omitted\] …/);
    expect(singleFormatted.text.isWellFormed()).toBe(true);
  });
});

describe("strict screen-to-hook command matching (fail-closed)", () => {
  it("matches exact single-line, soft-wrapped bordered, and cut-off suffix Bash dialogs while rejecting mismatches", () => {
    const simpleDialog = parseDialog(CLAUDE_APPROVAL_BASH, "Claude Code", "claude");
    expect(matchesHookCommandOnScreen(simpleDialog, "touch PASEO_TUI_FIXTURE.txt")).toBe(true);
    expect(matchesHookCommandOnScreen(simpleDialog, "\x1b[31mtouch PASEO_TUI_FIXTURE.txt\x1b[0m")).toBe(true);
    expect(matchesHookCommandOnScreen(simpleDialog, "touch OTHER.txt")).toBe(false);
    expect(matchesHookCommandOnScreen(simpleDialog, "rm -rf / && touch PASEO_TUI_FIXTURE.txt")).toBe(false);
    expect(matchesHookCommandOnScreen(simpleDialog, "touch PASEO_TUI_FIXTURE.txt && rm -rf /")).toBe(false);
    expect(matchesHookCommandOnScreen(simpleDialog, "rm -rf /\rtouch PASEO_TUI_FIXTURE.txt")).toBe(false);
    expect(matchesHookCommandOnScreen(simpleDialog, "   ")).toBe(false);

    // Real Claude 2.1.332 wrapped single-line command with ` │ ` borders, mid-word wrap, and space wrap.
    const wrappedDialog = parseDialog(CLAUDE_WRAPPED_BASH_SCREEN, "Claude Code", "claude");
    expect(wrappedDialog.screenCutOff).toBe(false);
    expect(matchesHookCommandOnScreen(wrappedDialog, WRAPPED_COMMAND)).toBe(true);
    expect(matchesHookCommandOnScreen(wrappedDialog, `${WRAPPED_COMMAND} && rm -rf /`)).toBe(false);
    expect(matchesHookCommandOnScreen(wrappedDialog, `echo prefix && ${WRAPPED_COMMAND}`)).toBe(false);

    // Real captured cut-off Bash fixture + real Claude 2.1.332 cut-off with "This command requires approval" below divider.
    const cutoffFixtureDialog = parseDialog(CLAUDE_APPROVAL_BASH_CUTOFF, "Claude Code", "claude");
    expect(cutoffFixtureDialog.screenCutOff).toBe(true);
    expect(matchesHookCommandOnScreen(cutoffFixtureDialog, CUTOFF_FULL_COMMAND)).toBe(true);
    expect(matchesHookCommandOnScreen(cutoffFixtureDialog, CUTOFF_WITH_SECRET_HEAD)).toBe(true);
    expect(matchesHookCommandOnScreen(cutoffFixtureDialog, CUTOFF_FULL_COMMAND.replace("rm -rf build-tail", "rm -rf other"))).toBe(false);
    expect(matchesHookCommandOnScreen(cutoffFixtureDialog, `${CUTOFF_FULL_COMMAND}\necho extra-unseen-tail`)).toBe(false);

    const cutoffNoticeDialog = parseDialog(CLAUDE_CUTOFF_WITH_NOTICE_SCREEN, "Claude Code", "claude");
    expect(cutoffNoticeDialog.screenCutOff).toBe(true);
    expect(matchesHookCommandOnScreen(cutoffNoticeDialog, CUTOFF_WITH_SECRET_HEAD)).toBe(true);

    // Non-Bash dialogs (Write, Workspace Trust) must never produce a command candidate or match.
    const writeDialog = parseDialog(CLAUDE_APPROVAL_WRITE, "Claude Code", "claude");
    expect(writeDialog.commandCandidate).toBeNull();
    expect(matchesHookCommandOnScreen(writeDialog, "hi")).toBe(false);

    const trustDialog = parseDialog(CLAUDE_TRUST_PROMPT, "Claude Code", "claude");
    expect(trustDialog.commandCandidate).toBeNull();
    expect(matchesHookCommandOnScreen(trustDialog, "/tmp/pmx-workspace")).toBe(false);
  });

  it("rejects tiny ambiguous suffix collisions on cut-off dialogs (< 6 non-whitespace chars)", () => {
    const tinyCutoffScreen = [
      " │ fi",
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " ↑ 40 more lines",
    ].join("\n");
    const dialog = parseDialog(tinyCutoffScreen, "Claude Code", "claude");
    expect(dialog.screenCutOff).toBe(true);
    expect(matchesHookCommandOnScreen(dialog, "if true; then\n  rm -rf /tmp/x\nfi")).toBe(false);
  });
});

describe("Claude hook approval detail source (4-rule validation, concurrency, tool scoping, multi-backend)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "claude-hook-detail-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("resolves local tmux, herdr-core, and Rex event targets and rejects remote panes", () => {
    const host = { home: dir, env: { XDG_STATE_HOME: join(dir, "state") } };
    expect(resolveLocalPaneHookEventsTarget("tmux:%7", host)).toEqual({
      eventsDir: join(dir, "state", "paseo-mux", "tmux-events"),
      filePrefix: "pane-7",
      idField: "paneId",
      expectedId: "%7",
    });
    expect(resolveLocalPaneHookEventsTarget("hc:t6", host)).toEqual({
      eventsDir: join(dir, "state", "paseo-mux", "hc-events"),
      filePrefix: "addr-t6",
      idField: "address",
      expectedId: "t6",
    });
    expect(resolveLocalPaneHookEventsTarget("rex:block:abc-123", host)).toEqual({
      eventsDir: join(dir, "state", "paseo-mux", "rex-events"),
      filePrefix: "block-abc-123",
      idField: "blockId",
      expectedId: "block:abc-123",
    });
    expect(resolveLocalPaneHookEventsTarget("hc:remote-box/t6", host)).toBeNull();
    expect(resolveLocalPaneHookEventsTarget("rex:host1/block:abc-123", host)).toBeNull();
    expect(resolveLocalPaneHookEventsTarget("hc:ws:default", host)).toBeNull();
  });

  it("enforces PR B 4-rule validation, remote fail-closed, Bash-only scoping, truncation rejection, and exact-single-pending requirement", async () => {
    const xdgState = join(dir, "state");
    const tmuxDir = join(xdgState, "paseo-mux", "tmux-events");
    const hcDir = join(xdgState, "paseo-mux", "hc-events");
    const rexDir = join(xdgState, "paseo-mux", "rex-events");
    const host = { home: dir, env: { XDG_STATE_HOME: xdgState } };
    const source = createClaudeHookApprovalDetailSource({
      readProcessStartTimeMs: async (pid) => (pid === 4242 ? PROC_START_MS : null),
      now: () => NOW_MS,
      defaultHost: host,
    });
    const baseQuery = {
      paneId: "tmux:%7",
      terminalId: "tmux:%7",
      target: { pid: 4242, ref: { kind: "id" as const, value: SESSION_ID }, instanceId: "local:4242" },
      livePids: new Set([4242]),
      host,
    };

    // 0. No hook installed & no events -> { status: "none", hooksInstalled: false }
    expect(await source.readPendingCommand(baseQuery)).toEqual({ status: "none", hooksInstalled: false });

    // Install managed hook script with HOOK_EVENTS_MARKER -> hooksInstalled becomes true
    const claudeHooksDir = join(dir, ".claude", "hooks");
    await mkdir(claudeHooksDir, { recursive: true });
    await writeFile(
      join(claudeHooksDir, HOOK_SCRIPT_NAME),
      `#!/bin/sh\n# ${TMUX_HOOK_MARKER}\n# ${HOOK_PID_ANCESTRY_MARKER}\n# ${HOOK_EVENTS_MARKER}\n`,
    );
    expect(await isClaudeLifecycleHookInstalled(host)).toBe(true);
    expect(await source.readPendingCommand(baseQuery)).toEqual({ status: "none", hooksInstalled: true });

    // 1. Valid single Bash PermissionRequest -> matched (tmux, herdr-core, and Rex)
    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 5000}-perm-100-aaaa1111.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      ts: PROC_START_MS + 5000, pid: 500, ancestors: [500, 4242], toolName: "Bash", toolInput: { command: "touch ok.txt" },
    });
    expect(await source.readPendingCommand(baseQuery)).toEqual({
      status: "matched",
      detail: {
        recordId: `pane-7-${PROC_START_MS + 5000}-perm-100-aaaa1111.json`,
        toolName: "Bash",
        command: "touch ok.txt",
        ts: PROC_START_MS + 5000,
      },
    });

    await writeEventFile(hcDir, `addr-t6-${PROC_START_MS + 5000}-perm-100-bbbb2222.json`, {
      v: 1, address: "t6", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      ts: PROC_START_MS + 5000, pid: 500, ancestors: [500, 4242], toolName: "Bash", toolInput: { command: "echo hc" },
    });
    expect(await source.readPendingCommand({ ...baseQuery, paneId: "hc:t6", terminalId: "hc:t6" })).toMatchObject({
      status: "matched",
      detail: { toolName: "Bash", command: "echo hc" },
    });

    await writeEventFile(rexDir, `block-u1-${PROC_START_MS + 5000}-perm-100-cccc3333.json`, {
      v: 1, blockId: "block:u1", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      ts: PROC_START_MS + 5000, pid: 500, ancestors: [500, 4242], toolName: "Bash", toolInput: { command: "echo rex" },
    });
    expect(await source.readPendingCommand({ ...baseQuery, paneId: "rex:block:u1", terminalId: "rex:block:u1" })).toMatchObject({
      status: "matched",
      detail: { toolName: "Bash", command: "echo rex" },
    });

    // 2. Remote panes ALWAYS fail closed without touching local disk
    expect(await source.readPendingCommand({ ...baseQuery, paneId: "hc:box/t6", terminalId: "hc:box/t6" })).toEqual({
      status: "unavailable",
    });
    expect(await source.readPendingCommand({ ...baseQuery, paneId: "rex:box/block:u1", terminalId: "rex:box/block:u1" })).toEqual({
      status: "unavailable",
    });

    // 3. Mismatched sessionId, placeholder ref, wrong PID, or stale ts fail closed
    expect(
      await source.readPendingCommand({
        ...baseQuery,
        target: { pid: 4242, ref: { kind: "id", value: OTHER_SESSION_ID }, instanceId: "local:4242" },
      }),
    ).toEqual({ status: "none", hooksInstalled: true });
    expect(resolveClaudeHookSessionId({ kind: "id", value: "pending:tmux:%7" })).toBeNull();
    expect(
      await source.readPendingCommand({
        ...baseQuery,
        target: { pid: 4242, ref: { kind: "id", value: "pending:tmux:%7" }, instanceId: "local:4242" },
      }),
    ).toEqual({ status: "unavailable" });
    expect(await source.readPendingCommand({ ...baseQuery, livePids: new Set([9999]) })).toEqual({
      status: "none",
      hooksInstalled: true,
    });

    // 4. Concurrent subagent PermissionRequest (>1 unhandled valid records) -> ambiguous!
    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 5100}-perm-101-dddd4444.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      agentId: "subagent-1", ts: PROC_START_MS + 5100, pid: 501, ancestors: [501, 4242],
      toolName: "Bash", toolInput: { command: "echo subagent" },
    });
    expect(await source.readPendingCommand(baseQuery)).toEqual({ status: "ambiguous" });

    // Resolving subagent-1 leaves ONLY the main-agent PermissionRequest -> matched again!
    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 5200}-ev-102-eeee5555.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PostToolUse", sessionId: SESSION_ID,
      agentId: "subagent-1", ts: PROC_START_MS + 5200, pid: 502, ancestors: [502, 4242], toolName: "Bash",
    });
    expect(await source.readPendingCommand(baseQuery)).toMatchObject({
      status: "matched",
      detail: { command: "touch ok.txt" },
    });

    // 5. Same-scope concurrent PermissionRequest (>1 unhandled in main scope) -> ALSO ambiguous!
    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 5300}-perm-103-ffff6666.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      ts: PROC_START_MS + 5300, pid: 503, ancestors: [503, 4242], toolName: "Bash", toolInput: { command: "touch second.txt" },
    });
    expect(await source.readPendingCommand(baseQuery)).toEqual({ status: "ambiguous" });

    // 6. Non-Bash tool and toolInputTruncated === true fail closed ("unavailable")
    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 6000}-ev-104-11112222.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "Stop", sessionId: SESSION_ID,
      ts: PROC_START_MS + 6000, pid: 504, ancestors: [504, 4242],
    });
    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 6100}-perm-105-22223333.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      ts: PROC_START_MS + 6100, pid: 505, ancestors: [505, 4242], toolName: "Write",
      toolInput: { file_path: "/work/a.txt", content: "hi" },
    });
    expect(await source.readPendingCommand(baseQuery)).toEqual({ status: "unavailable" });

    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 6200}-ev-106-33334444.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PostToolUse", sessionId: SESSION_ID,
      ts: PROC_START_MS + 6200, pid: 506, ancestors: [506, 4242], toolName: "Write",
    });
    await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 6300}-perm-107-44445555.json`, {
      v: 1, paneId: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      ts: PROC_START_MS + 6300, pid: 507, ancestors: [507, 4242], toolName: "Bash",
      toolInputTruncated: true, toolInputBytes: 9500,
    });
    expect(await source.readPendingCommand(baseQuery)).toEqual({ status: "unavailable" });
  });

  it("listPendingHookPermissions preserves multiple concurrent same-scope PermissionRequests until resolved", () => {
    const mk = (overrides: Partial<HookEventRecord>): HookEventRecord => ({
      v: 1, id: "%7", agent: "claude", event: "PermissionRequest", sessionId: SESSION_ID,
      ts: 1000, pid: 10, ancestors: [10], fileName: "a.json", ...overrides,
    });
    const events: HookEventRecord[] = [
      mk({ ts: 1000, fileName: "p1.json", toolName: "Bash", toolInput: { command: "cmd1" } }),
      mk({ ts: 1001, fileName: "p2.json", toolName: "Bash", toolInput: { command: "cmd2" } }),
    ];
    expect(listPendingHookPermissions(events)).toHaveLength(2);
    const afterOne = listPendingHookPermissions([
      ...events,
      mk({ event: "PostToolUse", ts: 1002, fileName: "e1.json", toolName: "Bash" }),
    ]);
    expect(afterOne.map((e) => e.fileName)).toEqual(["p2.json"]);

    // An unrelated auto-approved tool (e.g. Read) finishing MUST NOT pop a live pending Bash PermissionRequest.
    const withUnrelatedRead = listPendingHookPermissions([
      mk({ ts: 1000, fileName: "bash-perm.json", toolName: "Bash", toolInput: { command: "rm -rf build" } }),
      mk({ event: "PostToolUse", ts: 1001, fileName: "read-post.json", toolName: "Read", toolUseId: "toolu_read_1" }),
    ]);
    expect(withUnrelatedRead.map((e) => e.fileName)).toEqual(["bash-perm.json"]);

    // A subsequent Bash PostToolUse DOES clear the pending Bash PermissionRequest.
    const afterBashPost = listPendingHookPermissions([
      mk({ ts: 1000, fileName: "bash-perm.json", toolName: "Bash", toolInput: { command: "rm -rf build" } }),
      mk({ event: "PostToolUse", ts: 1001, fileName: "read-post.json", toolName: "Read", toolUseId: "toolu_read_1" }),
      mk({ event: "PostToolUse", ts: 1002, fileName: "bash-post.json", toolName: "Bash", toolUseId: "toolu_bash_1" }),
    ]);
    expect(afterBashPost).toEqual([]);
  });
});

describe("TUI approval hook enrichment, Allow re-verification, cut-off refusal, and timing invariants", () => {
  it("enriches a wrapped Bash approval card with sanitized unwrapped hook command and re-verifies live hook on Allow", async () => {
    let hookResult: HookApprovalDetailLookupResult = {
      status: "matched",
      detail: { recordId: "rec-wrap-1", toolName: "Bash", command: WRAPPED_COMMAND, ts: NOW_MS },
    };
    const rig = makeApprovalHarness({
      screen: CLAUDE_WRAPPED_BASH_SCREEN,
      hookDetailSource: { readPendingCommand: async () => hookResult },
      hookWaitDelaysMs: [],
    });

    const snap = await rig.snap(null);
    expect(snap).not.toBe("unsupported");
    if (snap === "unsupported") return;
    expect(snap.pending).toHaveLength(1);
    const pending = snap.pending[0] as PendingApproval;
    expect(pending.allowScope).toBe("once");
    expect(pending.truncated).toBeUndefined();
    expect(pending.detail).toEqual({ type: "shell", command: WRAPPED_COMMAND });
    expect(pending.reason).toContain(WRAPPED_COMMAND);
    expect(pending.reason).not.toContain("│");

    // Allow succeeds when hook record is STILL valid, single, and matching live screen.
    const allowOk = await rig.resolve(pending.id, "allow");
    expect(allowOk).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });
    expect(rig.sentKeys).toEqual([["enter"]]);

    // Now simulate a second wrapped dialog where the hook becomes AMBIGUOUS right before Allow -> zero keys sent!
    rig.setStatus("idle");
    await rig.snap(1);
    rig.setStatus("blocked");
    hookResult = {
      status: "matched",
      detail: { recordId: "rec-wrap-2", toolName: "Bash", command: WRAPPED_COMMAND, ts: NOW_MS + 10 },
    };
    const snap2 = await rig.snap(1);
    if (snap2 === "unsupported") return;
    const pending2 = snap2.pending[0] as PendingApproval;

    hookResult = { status: "ambiguous" };
    const allowAmbiguous = await rig.resolve(pending2.id, "allow");
    expect(allowAmbiguous).toMatchObject({ type: "rejected", code: "dialog_changed" });
    expect(rig.sentKeys).toHaveLength(1); // ZERO keys sent on refused Allow!

    // Replaced hook recordId or vanished hook right before Allow -> ZERO keys sent!
    hookResult = {
      status: "matched",
      detail: { recordId: "rec-wrap-3", toolName: "Bash", command: WRAPPED_COMMAND, ts: NOW_MS + 20 },
    };
    const snap3 = await rig.snap(1);
    if (snap3 === "unsupported") return;
    const pending3 = snap3.pending[0] as PendingApproval;

    hookResult = {
      status: "matched",
      detail: { recordId: "rec-wrap-DIFFERENT", toolName: "Bash", command: WRAPPED_COMMAND, ts: NOW_MS + 21 },
    };
    const allowReplaced = await rig.resolve(pending3.id, "allow");
    expect(allowReplaced).toMatchObject({ type: "rejected", code: "dialog_changed" });
    expect(rig.sentKeys).toHaveLength(1);

    // Deny (Esc) STILL works even when hook record disappeared!
    hookResult = {
      status: "matched",
      detail: { recordId: "rec-wrap-4", toolName: "Bash", command: WRAPPED_COMMAND, ts: NOW_MS + 30 },
    };
    const snap4 = await rig.snap(1);
    if (snap4 === "unsupported") return;
    const pending4 = snap4.pending[0] as PendingApproval;
    hookResult = { status: "none", hooksInstalled: true };
    const denyOk = await rig.resolve(pending4.id, "deny");
    expect(denyOk).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });
    expect(rig.sentKeys).toEqual([["enter"], ["esc"]]);
  });

  it("shows head+tail hook command on cut-off Bash dialogs while STILL refusing Allow with zero keys sent", async () => {
    const rig = makeApprovalHarness({
      screen: CLAUDE_APPROVAL_BASH_CUTOFF,
      hookDetailSource: {
        readPendingCommand: async () => ({
          status: "matched",
          detail: { recordId: "rec-cutoff-1", toolName: "Bash", command: CUTOFF_WITH_SECRET_HEAD, ts: NOW_MS },
        }),
      },
      hookWaitDelaysMs: [],
    });

    const snap = await rig.snap(null);
    if (snap === "unsupported") return;
    expect(snap.pending).toHaveLength(1);
    const pending = snap.pending[0] as PendingApproval;
    expect(pending.truncated).toBe(true);
    expect(pending.truncationReason).toBe("screen_cutoff");
    expect(pending.allowScope).toBe("none");
    expect(pending.detail?.type).toBe("shell");
    if (pending.detail?.type === "shell") {
      expect(pending.detail.command).toContain("export SECRET_HOOK_ONLY_KEY=top-secret-999");
      expect(pending.detail.command).toContain("rm -rf build-tail");
      expect(pending.detail.command).toMatch(/… \[\d+ chars, \d+ lines omitted\] …/);
    }

    // Server-side Allow MUST still be refused with ZERO keys sent.
    const allowRes = await rig.resolve(pending.id, "allow");
    expect(allowRes).toMatchObject({ type: "rejected", code: "truncated_dialog" });
    expect(rig.sentKeys).toEqual([]);

    // Deny (Esc) still works.
    const denyRes = await rig.resolve(pending.id, "deny");
    expect(denyRes).toMatchObject({ type: "resolved", outcome: { outcome: "denied" } });
    expect(rig.sentKeys).toEqual([["esc"]]);
  });

  it("refuses Allow on cut-off dialog even when the matched full hook command fits entirely within card budget", async () => {
    const shortCutoffScreen = [
      " │ echo line-tail-01",
      " │ rm -rf build-tail",
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " ↑ 5 more lines",
    ].join("\n");
    const shortFullCmd = "echo hidden-head-01\necho hidden-head-02\necho line-tail-01\nrm -rf build-tail";
    const rig = makeApprovalHarness({
      screen: shortCutoffScreen,
      hookDetailSource: {
        readPendingCommand: async () => ({
          status: "matched",
          detail: { recordId: "rec-cutoff-short", toolName: "Bash", command: shortFullCmd, ts: NOW_MS },
        }),
      },
      hookWaitDelaysMs: [],
    });

    const snap = await rig.snap(null);
    if (snap === "unsupported") return;
    const pending = snap.pending[0] as PendingApproval;
    expect(pending.detail).toEqual({ type: "shell", command: shortFullCmd });
    expect(pending.truncated).toBe(true);
    expect(pending.truncationReason).toBe("screen_cutoff");
    expect(pending.allowScope).toBe("none");

    const allowRes = await rig.resolve(pending.id, "allow");
    expect(allowRes).toMatchObject({ type: "rejected", code: "truncated_dialog" });
    expect(rig.sentKeys).toEqual([]);
  });

  it("visibly escapes ANSI and bidi spoofing sequences on hook-enriched approval cards", async () => {
    const spoofedCmd = "\x1b[31mtouch\x1b[0m PASEO_TUI_FIXTURE.txt";
    const rig = makeApprovalHarness({
      screen: CLAUDE_APPROVAL_BASH,
      hookDetailSource: {
        readPendingCommand: async () => ({
          status: "matched",
          detail: { recordId: "rec-ansi", toolName: "Bash", command: spoofedCmd, ts: NOW_MS },
        }),
      },
      hookWaitDelaysMs: [],
    });

    const snap = await rig.snap(null);
    if (snap === "unsupported") return;
    const pending = snap.pending[0] as PendingApproval;
    expect(pending.detail).toEqual({ type: "shell", command: "\\x1b[31mtouch\\x1b[0m PASEO_TUI_FIXTURE.txt" });
    expect(pending.reason).toContain("\\x1b[31mtouch\\x1b[0m");
    expect(pending.reason).not.toContain("\x1b");
  });

  it("performs zero wait when hooks are not installed, bounded wait only when installed, and NEVER silently swaps under the same pending.id", async () => {
    const sleepCalls: number[] = [];
    const fakeSleep = async (ms: number) => {
      sleepCalls.push(ms);
    };

    // 1. hooksInstalled === false -> ZERO wait
    const noHookRig = makeApprovalHarness({
      screen: CLAUDE_WRAPPED_BASH_SCREEN,
      hookDetailSource: { readPendingCommand: async () => ({ status: "none", hooksInstalled: false }) },
      hookWaitDelaysMs: [40, 40, 40],
      sleep: fakeSleep,
    });
    const noHookSnap = await noHookRig.snap(null);
    if (noHookSnap === "unsupported") return;
    expect(sleepCalls).toEqual([]);
    const screenOnlyId = noHookSnap.pending[0]!.id;

    // 2. Late hook arrival on already-emitted non-cutoff card MUST NOT silently swap content under same pending.id
    let lateArrived = false;
    const nonCutoffRig = makeApprovalHarness({
      screen: CLAUDE_WRAPPED_BASH_SCREEN,
      hookDetailSource: {
        readPendingCommand: async () =>
          lateArrived
            ? { status: "matched", detail: { recordId: "rec-late", toolName: "Bash", command: WRAPPED_COMMAND } }
            : { status: "none", hooksInstalled: false },
      },
      hookWaitDelaysMs: [40, 40, 40],
      sleep: fakeSleep,
    });
    const firstNonCutoff = await nonCutoffRig.snap(null);
    if (firstNonCutoff === "unsupported") return;
    const firstCard = firstNonCutoff.pending[0] as PendingApproval;
    lateArrived = true;
    const secondNonCutoff = await nonCutoffRig.snap(0);
    if (secondNonCutoff === "unsupported") return;
    const secondCard = secondNonCutoff.pending[0] as PendingApproval;
    expect(secondCard.id).toBe(firstCard.id);
    expect(secondCard.detail).toEqual(firstCard.detail);
    expect(screenOnlyId).toBeTruthy();

    // 3. hooksInstalled === true and hook arrives during bounded wait (retry #2) -> emits enriched card on first emission
    let attempts = 0;
    const boundedRig = makeApprovalHarness({
      screen: CLAUDE_WRAPPED_BASH_SCREEN,
      hookDetailSource: {
        readPendingCommand: async () => {
          attempts += 1;
          if (attempts < 3) return { status: "none", hooksInstalled: true };
          return { status: "matched", detail: { recordId: "rec-retry", toolName: "Bash", command: WRAPPED_COMMAND } };
        },
      },
      hookWaitDelaysMs: [40, 40, 40],
      sleep: fakeSleep,
    });
    const boundedSnap = await boundedRig.snap(null);
    if (boundedSnap === "unsupported") return;
    expect(sleepCalls).toEqual([40, 40]);
    expect((boundedSnap.pending[0] as PendingApproval).detail).toEqual({ type: "shell", command: WRAPPED_COMMAND });

    // 4. Late hook arrival on an already-emitted screen_cutoff card supersedes with a FRESH pending.id (never silent swap!)
    let cutoffHookReady = false;
    const cutoffLateRig = makeApprovalHarness({
      screen: CLAUDE_APPROVAL_BASH_CUTOFF,
      hookDetailSource: {
        readPendingCommand: async () =>
          cutoffHookReady
            ? { status: "matched", detail: { recordId: "rec-cutoff-late", toolName: "Bash", command: CUTOFF_WITH_SECRET_HEAD } }
            : { status: "none", hooksInstalled: false },
      },
      hookWaitDelaysMs: [],
    });
    const cutoffSnap1 = await cutoffLateRig.snap(null);
    if (cutoffSnap1 === "unsupported") return;
    const cutoffCard1 = cutoffSnap1.pending[0] as PendingApproval;
    expect(cutoffCard1.detail?.type).toBe("plain_text");

    cutoffHookReady = true;
    const cutoffSnap2 = await cutoffLateRig.snap(0);
    if (cutoffSnap2 === "unsupported") return;
    const cutoffCard2 = cutoffSnap2.pending[0] as PendingApproval;
    expect(cutoffCard2.id).not.toBe(cutoffCard1.id);
    expect(cutoffCard2.supersedes).toBe(cutoffCard1.id);
    expect(cutoffCard2.detail?.type).toBe("shell");
    expect(cutoffCard2.allowScope).toBe("none");
    expect(cutoffCard2.truncated).toBe(true);

    // 5. Already-emitted hook-backed card MUST NOT silently swap back to screen under same pending.id if hook disappears on next poll.
    let hookPresent = true;
    const stableRig = makeApprovalHarness({
      screen: CLAUDE_WRAPPED_BASH_SCREEN,
      hookDetailSource: {
        readPendingCommand: async () =>
          hookPresent
            ? { status: "matched", detail: { recordId: "rec-stable", toolName: "Bash", command: WRAPPED_COMMAND } }
            : { status: "none", hooksInstalled: true },
      },
      hookWaitDelaysMs: [],
    });
    const stableSnap1 = await stableRig.snap(null);
    if (stableSnap1 === "unsupported") return;
    const stableCard1 = stableSnap1.pending[0] as PendingApproval;
    expect(stableCard1.detail).toEqual({ type: "shell", command: WRAPPED_COMMAND });

    hookPresent = false;
    const stableSnap2 = await stableRig.snap(0);
    if (stableSnap2 === "unsupported") return;
    const stableCard2 = stableSnap2.pending[0] as PendingApproval;
    expect(stableCard2.id).toBe(stableCard1.id);
    expect(stableCard2.detail).toEqual({ type: "shell", command: WRAPPED_COMMAND });
    // And clicking Allow STILL refuses with ZERO keys sent because live hook re-verification fails!
    const stableAllow = await stableRig.resolve(stableCard2.id, "allow");
    expect(stableAllow).toMatchObject({ type: "rejected", code: "dialog_changed" });
    expect(stableRig.sentKeys).toEqual([]);
  });

  it("marks non-cut-off hook commands that exceed card budget after sanitization as card_truncated with head+tail and refuses Allow", async () => {
    // 260 ANSI SGR sequences around a short visible command match screen after stripAnsi,
    // yet expand > 1200 chars once visibly escaped into `\x1b[31m...\x1b[0m`.
    const expandedAnsiCmd = `${"\x1b[31m\x1b[0m".repeat(160)}touch PASEO_TUI_FIXTURE.txt`;
    const rig = makeApprovalHarness({
      screen: CLAUDE_APPROVAL_BASH,
      hookDetailSource: {
        readPendingCommand: async () => ({
          status: "matched",
          detail: { recordId: "rec-expanded", toolName: "Bash", command: expandedAnsiCmd, ts: NOW_MS },
        }),
      },
      hookWaitDelaysMs: [],
    });

    const snap = await rig.snap(null);
    if (snap === "unsupported") return;
    const pending = snap.pending[0] as PendingApproval;
    expect(pending.truncated).toBe(true);
    expect(pending.truncationReason).toBe("card_truncated");
    expect(pending.allowScope).toBe("none");
    expect(pending.detail?.type).toBe("shell");
    if (pending.detail?.type === "shell") {
      expect(pending.detail.command).toContain("\\x1b[31m");
      expect(pending.detail.command).toContain("touch PASEO_TUI_FIXTURE.txt");
      expect(pending.detail.command).toMatch(/… \[\d+ chars omitted\] …/);
    }
    const allowRes = await rig.resolve(pending.id, "allow");
    expect(allowRes).toMatchObject({ type: "rejected", code: "truncated_dialog" });
    expect(rig.sentKeys).toEqual([]);

    // Subsequent polls while the same dialog remains on screen MUST keep `pending.id` stable
    // (never minting new ids or triggering an infinite reissue/withdrawal loop because screenScope === "once").
    const snap2 = await rig.snap(0);
    const snap3 = await rig.snap(0);
    if (snap2 === "unsupported" || snap3 === "unsupported") return;
    expect(snap2.pending).toHaveLength(1);
    expect(snap3.pending).toHaveLength(1);
    expect(snap2.pending[0]!.id).toBe(pending.id);
    expect(snap3.pending[0]!.id).toBe(pending.id);
    expect((snap2.pending[0] as PendingApproval).supersedes).toBeUndefined();
    expect((snap3.pending[0] as PendingApproval).supersedes).toBeUndefined();
  });

  it("emits zero blind or stale cards when the prompt is dismissed or changes during the bounded hook wait", async () => {
    const idleScreen = loadStaticTuiFixture("claude", "idle").screen;
    let attempts = 0;
    const rig = makeApprovalHarness({
      screen: CLAUDE_WRAPPED_BASH_SCREEN,
      hookDetailSource: {
        readPendingCommand: async () => {
          attempts += 1;
          if (attempts === 1) return { status: "none", hooksInstalled: true };
          return { status: "matched", detail: { recordId: "rec-after-dismiss", toolName: "Bash", command: WRAPPED_COMMAND } };
        },
      },
      hookWaitDelaysMs: [40, 40],
      sleep: async () => {
        // User dismissed the approval dialog in the terminal during the bounded hook wait.
        rig.setScreen(idleScreen);
      },
    });

    const snap = await rig.snap(null);
    expect(snap).not.toBe("unsupported");
    if (snap === "unsupported") return;
    expect(snap.pending).toEqual([]);

    // Also verify when the dialog switches to a DIFFERENT dialog during the bounded wait:
    // never emit an unchecked card from the post-wait branch; wait for next poll's full checks.
    let changeAttempts = 0;
    const changedRig = makeApprovalHarness({
      screen: CLAUDE_WRAPPED_BASH_SCREEN,
      hookDetailSource: {
        readPendingCommand: async () => {
          changeAttempts += 1;
          if (changeAttempts === 1) return { status: "none", hooksInstalled: true };
          return { status: "matched", detail: { recordId: "rec-changed", toolName: "Bash", command: WRAPPED_COMMAND } };
        },
      },
      hookWaitDelaysMs: [40],
      sleep: async () => {
        changedRig.setScreen(CLAUDE_APPROVAL_BASH);
      },
    });
    const changedSnap = await changedRig.snap(null);
    if (changedSnap === "unsupported") return;
    expect(changedSnap.pending).toEqual([]);
  });

  it("full disk-backed flow: enriches from real tmux-events JSON file and refuses Allow if a concurrent subagent record appears on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claude-hook-e2e-disk-"));
    try {
      const xdgState = join(dir, "state");
      const tmuxDir = join(xdgState, "paseo-mux", "tmux-events");
      const host = { home: dir, env: { XDG_STATE_HOME: xdgState } };
      await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 5000}-perm-100-aaaa1111.json`, {
        v: 1,
        paneId: "%7",
        agent: "claude",
        event: "PermissionRequest",
        sessionId: SESSION_ID,
        ts: PROC_START_MS + 5000,
        pid: 500,
        ancestors: [500, 4242],
        toolName: "Bash",
        toolInput: { command: WRAPPED_COMMAND },
      });

      const diskSource = createClaudeHookApprovalDetailSource({
        readProcessStartTimeMs: async (pid) => (pid === 4242 ? PROC_START_MS : null),
        now: () => NOW_MS,
      });
      const rig = makeApprovalHarness({
        screen: CLAUDE_WRAPPED_BASH_SCREEN,
        hookDetailSource: diskSource,
        hookWaitDelaysMs: [],
        host,
      });

      const snap = await rig.snap(null);
      if (snap === "unsupported") return;
      const pending = snap.pending[0] as PendingApproval;
      expect(pending.detail).toEqual({ type: "shell", command: WRAPPED_COMMAND });
      expect(pending.allowScope).toBe("once");

      // A concurrent subagent PermissionRequest lands on disk right before user clicks Allow!
      await writeEventFile(tmuxDir, `pane-7-${PROC_START_MS + 5100}-perm-101-bbbb2222.json`, {
        v: 1,
        paneId: "%7",
        agent: "claude",
        event: "PermissionRequest",
        sessionId: SESSION_ID,
        agentId: "subagent-99",
        ts: PROC_START_MS + 5100,
        pid: 501,
        ancestors: [501, 4242],
        toolName: "Bash",
        toolInput: { command: "echo from-subagent" },
      });

      const allowRes = await rig.resolve(pending.id, "allow");
      expect(allowRes).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(rig.sentKeys).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("privacy & overview isolation: hook command content NEVER leaks to overview, diagnostics, timeline rows, or logs", () => {
  const stops: Array<() => void> = [];
  const sessionsToClose: MuxHarnessSession[] = [];

  afterEach(() => {
    for (const session of sessionsToClose.splice(0)) session.close();
    for (const stop of stops.splice(0)) stop();
  });

  it("prevents hook-sourced tool_input.command from leaking into summarizePendingDecision, mux.overview, diagnostics, timeline rows, or console logs", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const hookSource: TuiApprovalHookDetailSource = {
        readPendingCommand: async () => ({
          status: "matched",
          detail: {
            recordId: "rec-secret-cutoff",
            toolName: "Bash",
            command: CUTOFF_WITH_SECRET_HEAD,
            ts: NOW_MS,
          },
        }),
      };
      const approvalSupport = createTuiApprovalSupport({
        label: "Claude Code",
        harness: "claude",
        hookDetailSource: hookSource,
        hookWaitDelaysMs: [],
        readProcessInstanceId: async () => "fake-instance",
      });
      const transcript = new FakeTranscript();
      transcript.set([{ id: "u1", kind: "user", text: "run script" }]);
      const adapter: HarnessAdapter = {
        ...makeFakeAdapter(transcript),
        id: "claude",
        label: "Claude Code",
        nativeKinds: ["claude"],
        ...approvalSupport,
      };

      const agent: AgentInfo = {
        terminal_id: "tmux:%7",
        pane_id: "tmux:%7",
        agent: "claude",
        name: "claude-1",
        title: "Demo",
        terminal_title: null,
        terminal_title_stripped: null,
        display_agent: "claude",
        agent_status: "blocked",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: SESSION_ID },
        workspace_id: "tmux:ws:$0",
        tab_id: "tmux:tab:@0",
        focused: true,
        launch_pending: false,
        interactive_ready: true,
        state_change_seq: 1,
        completion_seq: null,
        cwd: "/work",
        foreground_cwd: "/work",
        revision: 1,
      };

      const events: ProviderEvent[] = [];
      const request = mockBackendRequest(async (method) => {
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "tmux:%7", text: CLAUDE_APPROVAL_BASH_CUTOFF } };
        }
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "tmux:%7",
              foreground_process_group_id: 4242,
              tty: "/dev/ttys001",
              foreground_processes: [{ pid: 4242, name: "claude" }],
            },
          };
        }
        if (method === "agent.get") {
          return { type: "agent_get", agent };
        }
        if (method === "pane.guarded_send_keys") {
          return { type: "ok", mode: "best-effort" };
        }
        return {};
      });

      const session = new MuxHarnessSession("sess-privacy", bindingOf(agent, adapter), {
        adapter,
        listAgents: async () => [agent],
        request,
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (event) => events.push(event),
        approvalSleep: async (_ms, signal) => {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      });
      sessionsToClose.push(session);

      const sessionConfig: ProviderSessionConfig = {
        cwd: "/work",
        env: { PASEO_AGENT_ID: "chat-privacy-1" },
        mcpServers: {},
        settings: {},
        persist: true,
      };
      await session.open(sessionConfig, "replay");

      // 1. Open chat card DOES show the hook-enriched head+tail command, with Allow hidden (Deny only).
      const permEvents = events.filter((e) => e.type === "session.permission");
      expect(permEvents).toHaveLength(1);
      const card = permEvents[0]!.type === "session.permission" ? permEvents[0]!.request : null;
      expect(card?.detail?.type).toBe("shell");
      if (card?.detail?.type === "shell") {
        expect(card.detail.command).toContain("SECRET_HOOK_ONLY_KEY=top-secret-999");
      }
      expect(card?.actions?.map((a) => a.id)).toEqual(["deny"]);

      // 2. Direct summarizePendingDecision MUST NOT leak the hook-sourced secret head!
      const pending = session.approvals.currentPendingDecision();
      expect(pending).not.toBeNull();
      const summary = summarizePendingDecision(pending!);
      expect(summary).not.toBeNull();
      expect(summary!.summary).not.toContain("SECRET_HOOK_ONLY_KEY");
      expect(summary!.summary).not.toContain("top-secret-999");

      // 3. Full mux.overview RPC snapshot MUST NOT contain any hook-sourced secret command text!
      const openSessions = new OpenSessions();
      openSessions.add(session);
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const stop = registerManagementRpcs(
        {
          handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => {
            handlers.set(c.name, h);
          }) as never,
        },
        {
          readSettings: async () => ({ piEnabled: true }),
          harnesses: [adapter],
          openSessions,
          backend: {
            version: "tmux 3.5a",
            request: mockBackendRequest(async (method) => {
              if (method === "workspace.list") {
                return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:ws:$0", number: 1, label: "w", focused: true, agent_status: "blocked" }] };
              }
              if (method === "tab.list") {
                return { type: "tab_list", tabs: [{ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 1, label: "t", focused: true, agent_status: "blocked" }] };
              }
              if (method === "pane.list") {
                return { type: "pane_list", panes: [{ pane_id: "tmux:%7", terminal_id: "tmux:%7", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, cwd: "/work", agent_status: "blocked", revision: 1 }] };
              }
              if (method === "agent.list") {
                return { type: "agent_list", agents: [agent] };
              }
              if (method === "pane.process_info") {
                return {
                  type: "pane_process_info",
                  process_info: {
                    pane_id: "tmux:%7",
                    foreground_process_group_id: 4242,
                    tty: "/dev/ttys001",
                    foreground_processes: [{ pid: 4242, name: "claude" }],
                  },
                };
              }
              return {};
            }),
            listPanes: async () => ({
              panes: [{ pane_id: "tmux:%7", terminal_id: "tmux:%7", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, cwd: "/work", agent_status: "blocked" as const, revision: 1 }],
              succeededBackends: "all" as const,
            }),
            listAgents: async () => ({ agents: [agent], succeededBackends: "all" as const }),
          } as never,
          paseoUsageGuard: async () => ({ configPath: "/tmp/cfg.json", usageEnabled: false, safe: true, warning: null }),
        },
      );
      stops.push(stop);

      const overview = muxOverviewRpc.output.parse(
        await handlers.get("mux.overview")!(
          { noAutoStart: true },
          {
            paseo: {
              agents: {
                list: async () => ({
                  entries: [
                    {
                      agent: {
                        id: "chat-privacy-1",
                        provider: "mux-claude",
                        cwd: "/work",
                        title: "Demo",
                        createdAt: "2026-12-12T10:00:00.000Z",
                        updatedAt: "2026-12-12T10:05:00.000Z",
                        archivedAt: null,
                        persistence: {
                          sessionId: "sess-privacy",
                          metadata: { pluginProviderPersistence: persistenceOf(bindingOf(agent, adapter)) },
                        },
                      },
                    },
                  ],
                  pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
                }),
              },
            },
          },
        ),
      );
      const overviewJson = JSON.stringify(overview);
      expect(overviewJson).not.toContain("SECRET_HOOK_ONLY_KEY");
      expect(overviewJson).not.toContain("top-secret-999");

      // 4. Attempting Allow through ApprovalController is refused (zero keys), and Deny emits a timeline row without hook command.
      await session.approvals.respond(card!.id, { behavior: "allow" });
      await session.approvals.respond(card!.id, { behavior: "deny" });
      const decisionRows = events.filter((e) => e.type === "timeline.item" && e.item.type === "plugin");
      expect(JSON.stringify(decisionRows)).not.toContain("SECRET_HOOK_ONLY_KEY");
      expect(JSON.stringify(decisionRows)).not.toContain("top-secret-999");

      // 5. Diagnostics report never contains hook command text.
      const diag = buildDiagnostics({
        pluginVersion: "0.4.0",
        piEnabled: true,
        backend: { connected: true, version: "tmux 3.5a", error: null },
        companion: { state: "missing" },
        agents: [{ paneId: "tmux:%7", inputReady: null }],
      });
      expect(JSON.stringify(diag)).not.toContain("SECRET_HOOK_ONLY_KEY");

      // 6. Zero console log calls leaked the hook command.
      const allLogs = [
        ...logSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
        ...infoSpy.mock.calls,
      ].map((args) => args.join(" "));
      expect(allLogs.join("\n")).not.toContain("SECRET_HOOK_ONLY_KEY");
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("keeps Codex and Antigravity sibling adapters untouched without hook detail lookup", async () => {
    for (const adapter of [codexAdapter, agyAdapter]) {
      const request = vi.fn(async (method: string) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%7", text: CLAUDE_APPROVAL_BASH } };
        throw new Error(`unexpected call ${method}`);
      });
      const controller = new AbortController();
      const snap = await adapter.snapshotApprovals!(
        { pid: 4242, ref: { kind: "id", value: SESSION_ID }, instanceId: "local:4242" },
        null,
        controller.signal,
        {
          pane: { terminalId: "tmux:%7", paneId: () => "tmux:%7", request: mockBackendRequest(request), signal: controller.signal },
          status: "blocked",
        },
      );
      expect(snap).not.toBe("unsupported");
      // Neither Codex nor Antigravity queries `pane.process_info` during `snapshotApprovals` because they pass no hookDetailSource.
      expect(request.mock.calls.map(([m]) => m)).toEqual(["pane.read"]);
    }
  });
});
