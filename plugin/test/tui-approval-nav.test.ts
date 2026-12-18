import { describe, expect, it, vi } from "vitest";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import type { AgentInfo, AgentStatus, PaneProcessIdentityResult } from "../server/backend/protocol.js";
import type { ApprovalHarnessId } from "../server/harness/approval-options.js";
import { computeOptionsKey, parseDialog } from "../server/harness/tui-approval-dialog.js";
import { explicitOptionRefusal, matchTargetOption } from "../server/harness/tui-approval-nav.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import type {
  ApprovalContext,
  ApprovalOptionTarget,
  BackendCapabilities,
  ConfigTarget,
  Decision,
  PaneObservation,
} from "../server/harness/types.js";
import { observability } from "../server/observability.js";
import { mockBackendRequest } from "./fake-backend.js";
import { loadRecordedTuiSequence, loadStaticTuiFixture } from "./support/tui-replay.js";

const CLAUDE_APPROVAL_BASH = loadStaticTuiFixture("claude", "approval-bash").screen;
const CLAUDE_APPROVAL_WRITE = loadStaticTuiFixture("claude", "approval-write").screen;
const CLAUDE_APPROVAL_BASH_CUTOFF = loadStaticTuiFixture("claude", "approval-bash-cutoff").screen;
const CLAUDE_TRUST_ALLOW_SEQ = loadRecordedTuiSequence("claude", "trust-prompt-allow");
const CODEX_APPROVAL_COMMAND = loadStaticTuiFixture("codex", "approval-command").screen;
const AGY_TRUST_NAV_DENY_SEQ = loadRecordedTuiSequence("agy", "trust-prompt-nav-deny");
const PI_TRUST_PROMPT = loadStaticTuiFixture("pi", "trust-prompt").screen;

const BASH_OPT_1_LABEL = "Yes";
const BASH_OPT_2_LABEL = "Yes, and always allow access to /tmp/pmx-workspace from this project";
const BASH_OPT_3_LABEL = "Yes, and switch to auto mode · auto mode handles these prompts for you";
const WRITE_OPT_2_LABEL =
  "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)";
const CODEX_OPT_2_LABEL = "Yes, and don't ask again for commands that start with `touch PASEO_TUI_FIXTURE.txt` (p)";

function moveClaudeBashCursor(screen: string, targetIndex: 1 | 2 | 3 | 4): string {
  const cleaned = screen
    .replace(" ❯ 1. Yes", "   1. Yes")
    .replace(" ❯ 2. Yes, and always allow", "   2. Yes, and always allow")
    .replace(" ❯ 3. Yes, and switch to auto mode", "   3. Yes, and switch to auto mode")
    .replace(" ❯ 4. No", "   4. No");
  if (targetIndex === 1) return cleaned.replace("   1. Yes", " ❯ 1. Yes");
  if (targetIndex === 2) return cleaned.replace("   2. Yes, and always allow", " ❯ 2. Yes, and always allow");
  if (targetIndex === 3) return cleaned.replace("   3. Yes, and switch to auto mode", " ❯ 3. Yes, and switch to auto mode");
  return cleaned.replace("   4. No", " ❯ 4. No");
}

function moveClaudeWriteCursor(screen: string, targetIndex: 1 | 2 | 3): string {
  const cleaned = screen
    .replace(" ❯ 1. Yes", "   1. Yes")
    .replace(" ❯ 2. Yes, and switch to accept edits", "   2. Yes, and switch to accept edits")
    .replace(" ❯ 3. No", "   3. No");
  if (targetIndex === 1) return cleaned.replace("   1. Yes", " ❯ 1. Yes");
  if (targetIndex === 2) return cleaned.replace("   2. Yes, and switch to accept edits", " ❯ 2. Yes, and switch to accept edits");
  return cleaned.replace("   3. No", " ❯ 3. No");
}

function moveCodexCommandCursor(screen: string, targetIndex: 1 | 2 | 3): string {
  const cleaned = screen
    .replace("› 1. Yes, proceed (y)", "  1. Yes, proceed (y)")
    .replace("› 2. Yes, and don't ask again", "  2. Yes, and don't ask again")
    .replace("› 3. No, and tell Codex", "  3. No, and tell Codex");
  if (targetIndex === 1) return cleaned.replace("  1. Yes, proceed (y)", "› 1. Yes, proceed (y)");
  if (targetIndex === 2) return cleaned.replace("  2. Yes, and don't ask again", "› 2. Yes, and don't ask again");
  return cleaned.replace("  3. No, and tell Codex", "› 3. No, and tell Codex");
}

function movePiTrustCursor(screen: string, targetLine: string): string {
  const cleared = screen.replace(/^ → /m, "   ");
  return cleared.replace(`   ${targetLine}`, ` → ${targetLine}`);
}

interface NavHarnessOptions {
  label?: string;
  harness?: ApprovalHarnessId;
  paneId?: string;
  terminalId?: string;
  pid?: number;
  instanceId?: string;
  capabilities?: BackendCapabilities;
  readProcessInstanceId?: (pid: number) => Promise<string>;
  remoteProcessIdentity?: () => Promise<PaneProcessIdentityResult>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onKeys?: (keys: string[], state: NavHarnessState) => void;
  onRead?: (readCount: number, state: NavHarnessState) => void;
  onBeforeGuardedSend?: (sendCount: number, keys: string[], state: NavHarnessState) => void;
  throwOnRead?: (readCount: number) => boolean;
  /** Defaults to true here: most cases exercise navigation to session/persistent targets. */
  allowNonOnceOptionTargets?: boolean;
}

interface NavHarnessState {
  screen: string;
  status: AgentStatus;
  pid: number;
  instanceId: string;
}

function makeNavHarness(initialScreen: string, opts: NavHarnessOptions = {}) {
  const label = opts.label ?? "Claude Code";
  const harness = opts.harness ?? "claude";
  const paneId = opts.paneId ?? "tmux:%1";
  const terminalId = opts.terminalId ?? paneId;
  const initialPid = opts.pid ?? 4200;
  const initialInstanceId = opts.instanceId ?? `${initialPid}@start-1`;

  const state: NavHarnessState = {
    screen: initialScreen,
    status: "blocked",
    pid: initialPid,
    instanceId: initialInstanceId,
  };

  const sentKeys: string[][] = [];
  let readCount = 0;
  let guardedSendCount = 0;
  const controller = new AbortController();

  const localInstanceReader = vi.fn(async (pid: number) => {
    if (opts.readProcessInstanceId) return opts.readProcessInstanceId(pid);
    return state.instanceId;
  });

  const makeAgent = (): AgentInfo => ({
    terminal_id: terminalId,
    pane_id: paneId,
    agent: harness,
    name: "demo",
    cwd: "/tmp/pmx-workspace",
    foreground_cwd: "/tmp/pmx-workspace",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: harness,
    agent_status: state.status,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `tmux:${harness}`, agent: harness, kind: "id", value: "s-nav" },
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
  });

  const pane: PaneObservation = {
    terminalId,
    paneId: () => paneId,
    request: mockBackendRequest(async (method, params = {}) => {
      if (method === "pane.read") {
        readCount += 1;
        if (opts.throwOnRead?.(readCount)) throw new Error("pane.read EIO");
        opts.onRead?.(readCount, state);
        return { type: "pane_read", read: { pane_id: paneId, text: state.screen } };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent: makeAgent() };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: state.pid,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: state.pid, name: harness }],
          },
        };
      }
      if (method === "pane.process_identity") {
        if (opts.remoteProcessIdentity) return opts.remoteProcessIdentity();
        return {
          type: "pane_process_identity",
          supported: false,
          remote: true,
          host: "homelab",
          pid: state.pid,
          instanceId: null,
          tty: "/dev/pts/1",
          reason: "Remote backend does not expose start-time identity",
        };
      }
      if (method === "pane.guarded_send_keys") {
        guardedSendCount += 1;
        const keys = [...(params.keys as string[])];
        opts.onBeforeGuardedSend?.(guardedSendCount, keys, state);
        if (typeof params.expected_pid === "number" && params.expected_pid !== state.pid) {
          return { type: "rejected", mode: "best-effort", code: "process_changed", message: "PID changed" };
        }
        const hashMode = isGuardedScreenHashMode(params.screen_hash_mode) ? params.screen_hash_mode : "raw";
        if (params.expected_screen_hash !== hashGuardedScreen(state.screen, hashMode)) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        sentKeys.push(keys);
        opts.onKeys?.(keys, state);
        return { type: "ok", mode: "best-effort" };
      }
      return {};
    }),
    signal: controller.signal,
  };

  const target: ConfigTarget = {
    pid: initialPid,
    ref: { kind: "id", value: "s-nav" },
    instanceId: initialInstanceId,
  };

  const support = createTuiApprovalSupport({
    label,
    harness,
    sleep: opts.sleep ?? (async () => {}),
    readProcessInstanceId: localInstanceReader,
    navSettleDelaysMs: [10, 10, 10],
    allowNonOnceOptionTargets: opts.allowNonOnceOptionTargets ?? true,
  });

  const ctx = (): ApprovalContext => ({
    pane,
    status: state.status,
    ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
  });

  const snap = async () => {
    const res = await support.snapshotApprovals!(target, null, controller.signal, ctx());
    if (res === "unsupported") throw new Error("unexpected unsupported");
    return res.pending;
  };

  const resolve = (id: string, decision: Decision) =>
    support.resolveApproval!(target, id, decision, controller.signal, ctx());

  return { state, sentKeys, controller, localInstanceReader, snap, resolve, target };
}

describe("verified multi-option TUI approval navigation (#440 PR 1)", () => {
  describe("multi-step guarded navigation across real fixtures", () => {
    it("navigates Claude Bash approval to the per-path option (#2) via single-step guarded arrows, refuses the auto-mode switch (#3) with zero keys", async () => {
      // Target persistent option #2 (1 step down)
      const opt2: ApprovalOptionTarget = { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" };
      let cursor2: 1 | 2 | 3 | 4 = 1;
      const h2 = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") {
            cursor2 = Math.min(4, cursor2 + 1) as 1 | 2 | 3 | 4;
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, cursor2);
          }
        },
      });
      const [card2] = await h2.snap();
      expect(card2?.kind).toBe("tool");
      const res2 = await h2.resolve(card2!.id, { type: "allow", option: opt2 });
      expect(res2).toMatchObject({
        type: "resolved",
        mode: "best-effort",
        outcome: { outcome: "approved", optionLabel: BASH_OPT_2_LABEL, optionScope: "persistent" },
      });
      expect(h2.sentKeys).toEqual([["down"], ["enter"]]);

      // A forced (stale or crafted) target on option #3, the auto-mode switch, is refused before any key is sent.
      const opt3: ApprovalOptionTarget = { index: 3, label: BASH_OPT_3_LABEL, scope: "persistent" };
      const h3 = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
        },
      });
      const [card3] = await h3.snap();
      const opt3Descriptor = card3?.kind === "tool" ? card3.options?.find((o) => o.index === 3) : undefined;
      expect(opt3Descriptor).toMatchObject({ label: BASH_OPT_3_LABEL, modeChange: true, readOnly: true });
      const res3 = await h3.resolve(card3!.id, { type: "allow", option: opt3 });
      expect(res3).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(res3.type === "rejected" ? res3.message : "").toContain("changes how the agent asks for approval");
      expect(h3.sentKeys).toEqual([]);

      // Upward navigation: starting on option #3 back up to option #1 ("Yes", once)
      const opt1: ApprovalOptionTarget = { index: 1, label: BASH_OPT_1_LABEL, scope: "once" };
      let cursorUp: 1 | 2 | 3 | 4 = 3;
      const hUp = makeNavHarness(moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 3), {
        onKeys: (keys, state) => {
          if (keys[0] === "up") {
            cursorUp = Math.max(1, cursorUp - 1) as 1 | 2 | 3 | 4;
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, cursorUp);
          }
        },
      });
      const [cardUp] = await hUp.snap();
      const resUp = await hUp.resolve(cardUp!.id, { type: "allow", option: opt1 });
      expect(resUp).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: BASH_OPT_1_LABEL, optionScope: "once" },
      });
      expect(hUp.sentKeys).toEqual([["up"], ["up"], ["enter"]]);
    });

    it("navigates real Codex command (persistent, delayed redraw) and Agy trust (upward); refuses Claude Write accept-edits and Pi non-workspace trust grants with zero keys", async () => {
      // 1. Claude Write -> option #2 switches to accept-edits mode: refused with zero keys even when explicitly targeted.
      const hWrite = makeNavHarness(CLAUDE_APPROVAL_WRITE, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") state.screen = moveClaudeWriteCursor(CLAUDE_APPROVAL_WRITE, 2);
        },
      });
      const [writeCard] = await hWrite.snap();
      expect(
        await hWrite.resolve(writeCard!.id, {
          type: "allow",
          option: { index: 2, label: WRITE_OPT_2_LABEL, scope: "session" },
        }),
      ).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(hWrite.sentKeys).toEqual([]);

      // 2. Codex command approval -> persistent option #2 via verified Down + Enter (never "2" or "p"), with a delayed
      // redraw that settles on the 2nd read after the arrow.
      let codexPostNavReads = 0;
      const hCodex = makeNavHarness(CODEX_APPROVAL_COMMAND, {
        label: "Codex",
        harness: "codex",
        onRead: (_n, state) => {
          if (hCodex.sentKeys.length === 1) {
            codexPostNavReads += 1;
            if (codexPostNavReads >= 2) state.screen = moveCodexCommandCursor(CODEX_APPROVAL_COMMAND, 2);
          }
        },
      });
      const [codexCard] = await hCodex.snap();
      expect(
        await hCodex.resolve(codexCard!.id, {
          type: "allow",
          option: { index: 2, label: CODEX_OPT_2_LABEL, scope: "persistent" },
        }),
      ).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: CODEX_OPT_2_LABEL, optionScope: "persistent" },
      });
      expect(hCodex.sentKeys).toEqual([["down"], ["enter"]]);

      // 3. Pi trust prompt -> option #3 "Trust (this session only)" is a trust grant other than the plain workspace
      // trust answer: refused with zero keys.
      const piOrder = ["Trust", "Trust parent folder (/tmp)", "Trust (this session only)", "Do not trust", "Do not trust (this session only)"];
      let piIdx = 0;
      const hPi = makeNavHarness(PI_TRUST_PROMPT, {
        label: "Pi",
        harness: "pi",
        onKeys: (keys, state) => {
          if (keys[0] === "down") {
            piIdx = Math.min(piOrder.length - 1, piIdx + 1);
            state.screen = movePiTrustCursor(PI_TRUST_PROMPT, piOrder[piIdx]!);
          }
        },
      });
      const [piCard] = await hPi.snap();
      expect(
        await hPi.resolve(piCard!.id, {
          type: "allow",
          option: { index: 3, label: "Trust (this session only)", scope: "session" },
        }),
      ).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(hPi.sentKeys).toEqual([]);

      // 4. Agy trust prompt starting on No, exit -> upward nav to workspaceTrust option
      const agyOnNo = AGY_TRUST_NAV_DENY_SEQ.steps[1]!.screen;
      const agyOnYes = AGY_TRUST_NAV_DENY_SEQ.steps[2]!.screen;
      const hAgy = makeNavHarness(agyOnNo, {
        label: "Antigravity",
        harness: "agy",
        onKeys: (keys, state) => {
          if (keys[0] === "up") state.screen = agyOnYes;
        },
      });
      const [agyCard] = await hAgy.snap();
      expect(
        await hAgy.resolve(agyCard!.id, {
          type: "allow",
          option: { index: 1, label: "Yes, I trust this folder", scope: "persistent", workspaceTrust: true },
        }),
      ).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });
      expect(hAgy.sentKeys).toEqual([["up"], ["enter"]]);
    });

    it("refuses an explicit option the card did not offer, with zero keys, unless non-once targets are enabled", async () => {
      const persistent: ApprovalOptionTarget = { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" };
      const h = makeNavHarness(CLAUDE_APPROVAL_BASH, { allowNonOnceOptionTargets: false });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow", option: persistent })).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(await h.resolve(card!.id, { type: "allow", option: { ...persistent, scope: "session" } })).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(
        await h.resolve(card!.id, { type: "allow", option: { index: 1, label: "Yes, I trust this folder", scope: "persistent", workspaceTrust: true } }),
      ).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(h.sentKeys).toEqual([]);

      // The card's own one-time yes is still accepted as an explicit target.
      expect(await h.resolve(card!.id, { type: "allow", option: { index: 1, label: BASH_OPT_1_LABEL, scope: "once" } })).toMatchObject({
        type: "resolved",
      });
      expect(h.sentKeys).toEqual([["enter"]]);
    });

    it("navigates multi-step to a non-once target across the read-only mode-change option (#4 -> #3 -> #2), one guarded arrow per write", async () => {
      let cursor: 1 | 2 | 3 | 4 = 4;
      const h = makeNavHarness(moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 4), {
        onKeys: (keys, state) => {
          if (keys[0] === "up") {
            cursor = Math.max(1, cursor - 1) as 1 | 2 | 3 | 4;
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, cursor);
          }
        },
      });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow", option: { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" } })).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: BASH_OPT_2_LABEL, optionScope: "persistent" },
      });
      expect(h.sentKeys).toEqual([["up"], ["up"], ["enter"]]);
    });

    it("refuses mode-changing targets at both layers: explicitOptionRefusal (label, even without a flag) and matchTargetOption (live option)", () => {
      // Layer 1: the pre-navigation check judges the target by its label, so a stale or crafted target cannot slip through.
      for (const label of [BASH_OPT_3_LABEL, WRITE_OPT_2_LABEL, "Yes, allow all commands for this session", "Always allow"]) {
        expect(explicitOptionRefusal({ index: 3, label, scope: "persistent" }, "once", true), label).toMatchObject({ reason: "mode_change_option" });
        expect(explicitOptionRefusal({ index: 3, label, scope: "session" }, "once", true), label).toMatchObject({ reason: "mode_change_option" });
      }
      expect(explicitOptionRefusal({ index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" }, "once", true)).toBeNull();
      expect(explicitOptionRefusal({ index: 2, label: CODEX_OPT_2_LABEL, scope: "persistent" }, "once", true)).toBeNull();

      // Layer 2: matching against the live dialog refuses the live mode-changing option before any key.
      const live = parseDialog(CLAUDE_APPROVAL_BASH, "Claude Code", "claude");
      const match = (target: ApprovalOptionTarget) =>
        matchTargetOption({ live, activeKey: live.key, activeOptionsKey: live.optionsKey ?? null, target });
      expect(match({ index: 3, label: BASH_OPT_3_LABEL, scope: "persistent" })).toMatchObject({
        ok: false,
        code: "unsafe_selection",
        reason: "mode_change_option",
      });
      expect(match({ index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" })).toMatchObject({ ok: true, targetIndex: 1 });
    });

    it("never auto-selects session or persistent options when decision.option is omitted", async () => {
      const h = makeNavHarness(moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2));
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow" })).toMatchObject({
        type: "rejected",
        code: "unsafe_selection",
      });
      expect(h.sentKeys).toEqual([]);
    });
  });

  describe("optionsKey stability, reissue (supersedes), and preview truncation", () => {
    it("keeps optionsKey and pending.id invariant on cursor moves, and reissues with supersedes when options change under the same dialog.key", async () => {
      const p1 = parseDialog(CLAUDE_APPROVAL_BASH, "Claude Code", "claude");
      const p2 = parseDialog(moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 3), "Claude Code", "claude");
      expect(p1.optionsKey).toBeTruthy();
      expect(p1.optionsKey).toBe(p2.optionsKey);
      expect(computeOptionsKey(p1.options)).toBe(p1.optionsKey);

      const h = makeNavHarness(CLAUDE_APPROVAL_BASH);
      const [c1] = await h.snap();
      expect(c1?.kind === "tool" && c1.optionsKey).toBe(p1.optionsKey);

      // Moving cursor alone keeps pending.id identical.
      h.state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
      const [cMoved] = await h.snap();
      expect(cMoved!.id).toBe(c1!.id);

      // Changing an option label under the exact same dialog.key MUST reissue a fresh id with supersedes.
      h.state.screen = CLAUDE_APPROVAL_BASH.replace(
        "access to /tmp/pmx-workspace from this project",
        "access to /etc from all projects",
      );
      const [cChanged] = await h.snap();
      expect(cChanged!.id).not.toBe(c1!.id);
      expect(cChanged?.kind === "tool" && cChanged.supersedes).toBe(c1!.id);
      expect(cChanged?.kind === "tool" && cChanged.optionsKey).not.toBe(p1.optionsKey);
    });

    it("does not mark the card truncated when only context plus options together exceed MAX_DIALOG_CHARS", () => {
      const longBody = Array.from({ length: 9 }, (_, i) => `  echo "${"a".repeat(85)}-${i}"`).join("\n");
      const longOption = `Yes, and always allow ${"x".repeat(260)} in this project`;
      const screen = [
        "────────────────────────────────────────",
        "Bash command",
        longBody,
        "Do you want to proceed?",
        "❯ 1. Yes",
        `  2. ${longOption}`,
        "  3. No",
        "Esc to cancel",
      ].join("\n");
      const parsed = parseDialog(screen, "Claude Code", "claude");
      // The card shows the whole context and lists the options separately: nothing is hidden, so Allow stays possible.
      expect(parsed.truncated).toBe(false);
      expect(parsed.truncationReason).toBeUndefined();
      expect(parsed.contextPreview).toContain("-8\"");
      expect(parsed.options).toHaveLength(3);
    });

    it("keeps optionsKey stable on cursor moves in an unnumbered menu with an unrecognised line, and changes it when option text changes", () => {
      const onNo = AGY_TRUST_NAV_DENY_SEQ.steps[1]!.screen.replace("> No, exit\n", "> No, exit\n  See documentation for details\n");
      const onYes = AGY_TRUST_NAV_DENY_SEQ.steps[2]!.screen.replace("  No, exit\n", "  No, exit\n  See documentation for details\n");
      expect(onNo).not.toBe(AGY_TRUST_NAV_DENY_SEQ.steps[1]!.screen);
      expect(onYes).not.toBe(AGY_TRUST_NAV_DENY_SEQ.steps[2]!.screen);
      const pNo = parseDialog(onNo, "Antigravity", "agy");
      const pYes = parseDialog(onYes, "Antigravity", "agy");
      expect(pNo.optionsNumbered).toBe(false);
      expect(pNo.options.length).toBeGreaterThan(0);
      expect(pYes.options.length).toBeGreaterThan(0);
      expect(pNo.key).toBe(pYes.key);
      expect(pNo.optionsKey).toBeTruthy();
      expect(pNo.optionsKey).toBe(pYes.optionsKey);
      const renamed = parseDialog(onYes.replace("  No, exit\n", "  No, quit\n"), "Antigravity", "agy");
      expect(renamed.optionsKey).toBeTruthy();
      expect(renamed.optionsKey).not.toBe(pYes.optionsKey);
    });

    it("does not treat a menu followed only by blank rows as cut off at the bottom edge", () => {
      // Deny listed first, the trust answer last, no footer: the menu ends well above the bottom of the read.
      const base = AGY_TRUST_NAV_DENY_SEQ.steps[1]!.screen;
      const reordered = base
        .replace("  Yes, I trust this folder\n> No, exit\n", "> No, exit\n  Yes, I trust this folder\n")
        .replace(/\n[^\n]*Navigate[^\n]*Confirm[^\n]*/, "");
      expect(reordered).not.toBe(base);
      const withBlankRows = `${reordered.replace(/\n+$/, "")}\n\n\n\n`;
      const open = parseDialog(withBlankRows, "Antigravity", "agy");
      expect(open.options.length).toBe(2);
      expect(open.optionsBottomCutOff).toBe(false);
      expect(open.optionsNavigable).toBe(true);
      // The same menu ending on the very last row of the read is still treated as possibly cut off.
      const flush = parseDialog(reordered.replace(/\n+$/, ""), "Antigravity", "agy");
      expect(flush.optionsBottomCutOff).toBe(true);
      expect(flush.optionsNavigable).toBe(false);
    });
  });

  describe("pre-write refusals (zero keys sent, returns rejected)", () => {
    it("refuses with zero keys on PID mismatch, local processInstanceId mismatch (PID reuse), unreadable instanceId, and missing instanceId", async () => {
      const opt2: ApprovalOptionTarget = { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" };

      // 1. PID mismatch
      const hPid = makeNavHarness(CLAUDE_APPROVAL_BASH);
      const [cPid] = await hPid.snap();
      hPid.state.pid = 9999;
      expect(await hPid.resolve(cPid!.id, { type: "allow", option: opt2 })).toMatchObject({
        type: "rejected",
        code: "identity_mismatch",
      });
      expect(hPid.sentKeys).toEqual([]);

      // 2. Same PID, different processInstanceId (PID reuse!)
      const hReuse = makeNavHarness(CLAUDE_APPROVAL_BASH);
      const [cReuse] = await hReuse.snap();
      hReuse.state.instanceId = "4200@reused-start-2";
      expect(await hReuse.resolve(cReuse!.id, { type: "allow", option: opt2 })).toMatchObject({
        type: "rejected",
        code: "identity_mismatch",
      });
      expect(hReuse.sentKeys).toEqual([]);

      // 3. processInstanceId probe throws
      const hErr = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        readProcessInstanceId: async () => {
          throw new Error("ps timeout");
        },
      });
      const [cErr] = await hErr.snap();
      expect(await hErr.resolve(cErr!.id, { type: "allow", option: opt2 })).toMatchObject({
        type: "rejected",
        code: "unavailable",
      });
      expect(hErr.sentKeys).toEqual([]);

      // 4. Empty target.instanceId on local pane
      const hMissing = makeNavHarness(CLAUDE_APPROVAL_BASH, { instanceId: "" });
      const [cMissing] = await hMissing.snap();
      expect(await hMissing.resolve(cMissing!.id, { type: "allow", option: opt2 })).toMatchObject({
        type: "rejected",
        code: "unavailable",
      });
      expect(hMissing.sentKeys).toEqual([]);
    });

    it("refuses with zero keys on cut-off fixture, truncated option label, non-contiguous indices, unnumbered scope:null, unknown option, and optionsKey drift", async () => {
      // 1. Real cut-off fixture
      const hCutoff = makeNavHarness(CLAUDE_APPROVAL_BASH_CUTOFF);
      const [cCutoff] = await hCutoff.snap();
      expect(
        await hCutoff.resolve(cCutoff!.id, {
          type: "allow",
          option: { index: 3, label: BASH_OPT_3_LABEL, scope: "persistent" },
        }),
      ).toMatchObject({ type: "rejected", code: "truncated_dialog" });
      expect(hCutoff.sentKeys).toEqual([]);

      // 2. Individual option label truncated by TUI (trailing ellipsis)
      const truncOptScreen = CLAUDE_APPROVAL_BASH.replace(
        BASH_OPT_2_LABEL,
        "Yes, and always allow access to /tmp/pmx-workspace…",
      );
      const hTruncOpt = makeNavHarness(truncOptScreen);
      const [cTruncOpt] = await hTruncOpt.snap();
      expect(
        await hTruncOpt.resolve(cTruncOpt!.id, {
          type: "allow",
          option: { index: 2, label: "Yes, and always allow access to /tmp/pmx-workspace…", scope: "persistent" },
        }),
      ).toMatchObject({ type: "rejected", code: "truncated_dialog" });
      expect(hTruncOpt.sentKeys).toEqual([]);

      // 3. Non-contiguous numbered indices (1, 3, 4)
      const nonContig = [
        "────────────────────────────────────────",
        "Bash command",
        "  echo hi",
        "Do you want to proceed?",
        "❯ 1. Yes",
        "  3. Yes, always allow echo",
        "  4. No",
        "Esc to cancel",
      ].join("\n");
      const hGap = makeNavHarness(nonContig);
      const [cGap] = await hGap.snap();
      expect(
        await hGap.resolve(cGap!.id, {
          type: "allow",
          option: { index: 3, label: "Yes, always allow echo", scope: "persistent" },
        }),
      ).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(hGap.sentKeys).toEqual([]);

      // 4. Unnumbered menu containing a scope: null sibling line
      const unnumberedWrap = [
        "Command",
        "────────────────────────────────────────",
        "Requesting permission for:",
        "  echo hi",
        "Run this command?",
        "> Yes, allow once",
        "  Always allow",
        "  Custom review step",
        "  No, exit",
        "  ↑/↓ Navigate · enter Confirm",
      ].join("\n");
      const hWrap = makeNavHarness(unnumberedWrap, { label: "Antigravity", harness: "agy" });
      const [cWrap] = await hWrap.snap();
      expect(
        await hWrap.resolve(cWrap!.id, {
          type: "allow",
          option: { index: 2, label: "Always allow", scope: "persistent" },
        }),
      ).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(hWrap.sentKeys).toEqual([]);

      // 5. Unknown option (wrong label / scope)
      const hUnknown = makeNavHarness(CLAUDE_APPROVAL_BASH);
      const [cUnknown] = await hUnknown.snap();
      expect(
        await hUnknown.resolve(cUnknown!.id, {
          type: "allow",
          option: { index: 2, label: "Yes, and always allow access to /tmp/elsewhere from this project", scope: "persistent" },
        }),
      ).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(hUnknown.sentKeys).toEqual([]);

      // 6. optionsKey changed between snapshot and resolve
      const hDrift = makeNavHarness(CLAUDE_APPROVAL_BASH);
      const [cDrift] = await hDrift.snap();
      hDrift.state.screen = CLAUDE_APPROVAL_BASH.replace(
        BASH_OPT_3_LABEL,
        "Yes, and switch to bypass mode forever",
      );
      expect(
        await hDrift.resolve(cDrift!.id, {
          type: "allow",
          option: { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" },
        }),
      ).toMatchObject({ type: "rejected", code: "dialog_changed" });
      expect(hDrift.sentKeys).toEqual([]);

      // 7. Card issued with optionsKey === null (no parsed options) MUST fail closed even if options later appear live
      const noOptionsScreen = CLAUDE_APPROVAL_BASH.slice(0, CLAUDE_APPROVAL_BASH.indexOf(" ❯ 1. Yes")).trimEnd();
      expect(parseDialog(noOptionsScreen, "Claude Code", "claude").optionsKey).toBeNull();
      const hNullOpts = makeNavHarness(noOptionsScreen);
      const [cNullOpts] = await hNullOpts.snap();
      expect(cNullOpts?.kind === "tool" && cNullOpts.optionsKey).toBeUndefined();
      hNullOpts.state.screen = CLAUDE_APPROVAL_BASH;
      // The card advertised no Allow at all, so the explicit target is refused before navigation is attempted.
      expect(
        await hNullOpts.resolve(cNullOpts!.id, {
          type: "allow",
          option: { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" },
        }),
      ).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(hNullOpts.sentKeys).toEqual([]);
    });
  });

  describe("post-first-write uncertain latch (zero further keys, never rejected)", () => {
    const opt2: ApprovalOptionTarget = { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" };

    it("returns uncertain with zero further keys when cursor jumps to wrong option after step 1", async () => {
      const h = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          // Asked for option #2 (or step 1 toward #3), but cursor jumped straight to #4 ("No")!
          if (keys[0] === "down") state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 4);
        },
      });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(h.sentKeys).toEqual([["down"]]);
    });

    it("returns uncertain with zero further keys when the cursor skips an option between two arrows, or the PID changes between them", async () => {
      const opt2: ApprovalOptionTarget = { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" };
      // 1. Starting on #4, the first `up` lands on #2 instead of #3: never send the second arrow.
      let jumped = false;
      const hJump = makeNavHarness(moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 4), {
        onKeys: (keys, state) => {
          if (keys[0] !== "up") return;
          state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, jumped ? 1 : 2);
          jumped = true;
        },
      });
      const [cJump] = await hJump.snap();
      expect(await hJump.resolve(cJump!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hJump.sentKeys).toEqual([["up"]]);

      // 2. The first `up` moves correctly to #3, then the foreground PID changes before the second arrow.
      const hPid = makeNavHarness(moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 4), {
        onKeys: (keys, state) => {
          if (keys[0] !== "up") return;
          state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 3);
          state.pid = 7777;
        },
      });
      const [cPid] = await hPid.snap();
      expect(await hPid.resolve(cPid!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hPid.sentKeys).toEqual([["up"]]);
    });

    it("returns uncertain with zero further keys on settle timeout after nav key sent", async () => {
      const h = makeNavHarness(CLAUDE_APPROVAL_BASH); // screen never moves after down
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(h.sentKeys).toEqual([["down"]]);
    });

    it("returns uncertain with zero further keys when screen hash changes right before final Enter (and records uncertain once, without double-counting dialog_changed)", async () => {
      observability.reset();
      const h = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
        },
        onBeforeGuardedSend: (sendCount, _keys, state) => {
          if (sendCount === 2) {
            // Mutate screen right before Enter's guarded_send_keys -> backend rejects screen_changed
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 3);
          }
        },
      });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(h.sentKeys).toEqual([["down"]]);
      const refusals = observability.snapshot()?.approvals?.screenRefusals;
      expect(refusals?.total).toBe(1);
      expect(refusals?.byCode?.uncertain).toBe(1);
      expect(refusals?.byCode?.dialog_changed).toBeUndefined();
    });

    it("returns uncertain with zero further keys when PID or processInstanceId changes after step 1", async () => {
      // 1. PID changes after step 1 before the final Enter
      const hPid = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") {
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
            state.pid = 7777;
          }
        },
      });
      const [cPid] = await hPid.snap();
      expect(await hPid.resolve(cPid!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hPid.sentKeys).toEqual([["down"]]);

      // 2. processInstanceId changes (same PID reused!) after step 1 before final Enter
      const hInst = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") {
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
            state.instanceId = "4200@reused-after-nav";
          }
        },
      });
      const [cInst] = await hInst.snap();
      expect(await hInst.resolve(cInst!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hInst.sentKeys).toEqual([["down"]]);
    });

    it("returns uncertain with zero further keys when optionsKey changes, agent leaves blocked, read throws, or signal aborts after step 1", async () => {
      // 1. optionsKey changes after step 1
      const hOpts = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") {
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2).replace(
              BASH_OPT_3_LABEL,
              "Yes, and allow everything globally",
            );
          }
        },
      });
      const [cOpts] = await hOpts.snap();
      expect(await hOpts.resolve(cOpts!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hOpts.sentKeys).toEqual([["down"]]);

      // 2. agent leaves blocked after step 1
      const hIdle = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") {
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
            state.status = "working";
          }
        },
      });
      const [cIdle] = await hIdle.snap();
      expect(await hIdle.resolve(cIdle!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hIdle.sentKeys).toEqual([["down"]]);

      // 3. pane.read throws during settle poll
      const hReadErr = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        throwOnRead: (readCount) => readCount >= 3,
      });
      const [cReadErr] = await hReadErr.snap();
      expect(await hReadErr.resolve(cReadErr!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hReadErr.sentKeys).toEqual([["down"]]);

      // 4. Signal aborts during settle sleep
      const hAbort = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        sleep: async () => {
          hAbort.controller.abort();
        },
      });
      const [cAbort] = await hAbort.snap();
      expect(await hAbort.resolve(cAbort!.id, { type: "allow", option: opt2 })).toMatchObject({ type: "uncertain" });
      expect(hAbort.sentKeys).toEqual([["down"]]);
    });

    it("fixes workspace-trust post-nav failure to return uncertain (not rejected) when Enter is rejected after Down was sent", async () => {
      const trustInitial = CLAUDE_TRUST_ALLOW_SEQ.steps[0]!.screen;
      const trustAfterDown = CLAUDE_TRUST_ALLOW_SEQ.steps[1]!.screen;
      const h = makeNavHarness(trustInitial, {
        onKeys: (keys, state) => {
          if (keys[0] === "down") state.screen = trustAfterDown;
        },
        onBeforeGuardedSend: (sendCount, _keys, state) => {
          if (sendCount === 2) state.screen = trustInitial; // flipped back before Enter!
        },
      });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow" })).toMatchObject({ type: "uncertain" });
      expect(h.sentKeys).toEqual([["down"]]);
    });
  });

  describe("remote pane process identity isolation", () => {
    const opt2: ApprovalOptionTarget = { index: 2, label: BASH_OPT_2_LABEL, scope: "persistent" };

    it("never calls local processInstanceId on a remote pane (falls back to remote pane.process_info + guarded_send_keys when remote identity is unsupported)", async () => {
      const h = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        paneId: "hc:homelab/t1",
        terminalId: "hc:homelab/t1",
        instanceId: "remote:homelab:4200@tok",
        onKeys: (keys, state) => {
          if (keys[0] === "down") state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
        },
      });
      const [card] = await h.snap();
      expect(await h.resolve(card!.id, { type: "allow", option: opt2 })).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: BASH_OPT_2_LABEL, optionScope: "persistent" },
      });
      expect(h.sentKeys).toEqual([["down"], ["enter"]]);
      expect(h.localInstanceReader).not.toHaveBeenCalled();
    });

    it("verifies remote pane.process_identity when supported: succeeds on match, rejects pre-write mismatch with 0 keys, and returns uncertain on mid-nav change", async () => {
      let remoteId = "remote:homelab:4200@tok-1";
      const remoteIdentityReader = async (): Promise<PaneProcessIdentityResult> => ({
        type: "pane_process_identity",
        supported: true,
        remote: true,
        host: "homelab",
        pid: 4200,
        instanceId: remoteId,
        tty: "/dev/pts/1",
      });

      // 1. Pre-write mismatch -> rejected identity_mismatch, 0 keys, local reader never called
      remoteId = "remote:homelab:4200@DIFFERENT";
      const hMismatch = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        paneId: "hc:homelab/t1",
        terminalId: "hc:homelab/t1",
        instanceId: "remote:homelab:4200@tok-1",
        remoteProcessIdentity: remoteIdentityReader,
      });
      const [cMismatch] = await hMismatch.snap();
      expect(await hMismatch.resolve(cMismatch!.id, { type: "allow", option: opt2 })).toMatchObject({
        type: "rejected",
        code: "identity_mismatch",
      });
      expect(hMismatch.sentKeys).toEqual([]);
      expect(hMismatch.localInstanceReader).not.toHaveBeenCalled();

      // 2. Mid-nav remote instanceId change -> uncertain, 0 further keys, local reader never called
      remoteId = "remote:homelab:4200@tok-1";
      const hMidNav = makeNavHarness(CLAUDE_APPROVAL_BASH, {
        paneId: "hc:homelab/t1",
        terminalId: "hc:homelab/t1",
        instanceId: "remote:homelab:4200@tok-1",
        remoteProcessIdentity: remoteIdentityReader,
        onKeys: (keys, state) => {
          if (keys[0] === "down") {
            state.screen = moveClaudeBashCursor(CLAUDE_APPROVAL_BASH, 2);
            remoteId = "remote:homelab:4200@reused";
          }
        },
      });
      const [cMidNav] = await hMidNav.snap();
      expect(await hMidNav.resolve(cMidNav!.id, { type: "allow", option: opt2 })).toMatchObject({
        type: "uncertain",
      });
      expect(hMidNav.sentKeys).toEqual([["down"]]);
      expect(hMidNav.localInstanceReader).not.toHaveBeenCalled();
    });
  });
});
