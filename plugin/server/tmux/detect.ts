import { createHash } from "node:crypto";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import type { HookDerivedStatus } from "../backend/hook-events.js";
import {
  resolveHookFirstStatus,
  resolveHookFirstStatusWithOutcome,
  type HookStaleStatusSettleTracker,
  type HookStatusReadResult,
  type HookStatusResolutionOutcome,
} from "../backend/hook-status.js";
import type { AgentStatus, PaneProcessInfo } from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger } from "../log.js";
import { isShellProcess } from "../shell.js";

const statusLog = createLogger("status");

export { stripAnsi };

export type TmuxDetectedAgentKind = string;

/**
 * Detect which supported coding agent is currently the foreground occupant of a tmux pane.
 * Delegates to the injected `AgentProbeTable` (defaulting to the registered harness probes)
 * so tmux discovery and adapter validation never disagree without reverse-importing `harness/*`.
 *
 * Strict by default (returns `null` when `proc.foreground_unknown` is true, so write paths refuse safely).
 * Pass `{ allowCommandHint: true }` ONLY for overview/discovery when OS process inspection failed transiently
 * and `proc.foreground_command_hint` (`pane_current_command`) is the sole non-shell signal available.
 */
export function detectTmuxAgentKind(
  proc: PaneProcessInfo,
  probes: AgentProbeTable = getDefaultAgentProbes(),
  options: { allowCommandHint?: boolean } = {},
): TmuxDetectedAgentKind | null {
  const direct = probes.detectFromProcess(proc);
  if (direct !== null) return direct;
  if (!options.allowCommandHint || !proc.foreground_unknown) return null;
  const hint = proc.foreground_command_hint?.trim();
  if (!hint || isShellProcess({ name: hint })) return null;
  const hintProc: PaneProcessInfo = {
    pane_id: proc.pane_id,
    shell_pid: null,
    foreground_process_group_id: 1,
    tty: proc.tty ?? null,
    foreground_processes: [
      {
        pid: 1,
        name: hint,
        argv0: hint,
        argv: [hint],
        cmdline: hint,
        cwd: null,
      },
    ],
  };
  return probes.detectFromProcess(hintProc) ?? probes.mapAppHint(hint);
}

function bottomNonEmptyLines(text: string, count: number): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-count);
}

const BRAILLE_SPINNER_RE = /^[\u2801-\u28FF]\s+[^\s\u2800-\u28FF]/;
const PI_BORDER_RULE_RE = /^[─━═]{8,}$|^[─━═]{3,}\s*[↑↓]\s*\d+\s*more\s*[─━═]{3,}$/;
const PI_BORDER_BRAILLE_SPINNER_RE =
  /^[─━═]{2,}\s+[\u2801-\u28FF](?:\s+[^\s\u2800-\u28FF].*?)?\s+[─━═]{3,}$|^[─━═]{1,3}[\u2801-\u28FF][─━═]{4,}$/;
const NUMBERED_OPTION_RE = /^(?:[❯›>▶➤→]\s*)?\d+[.)]\s+\S/;
const CURSOR_ON_NUMBERED_OPTION_RE = /^[❯›>▶➤→]\s*\d+[.)]\s+\S/;

/**
 * Pi 1.10.0 embeds its working spinner into the editor's top horizontal border (`── ⠼ Working ────…`).
 * Only treat it as live when at most one horizontal border rule sits beneath it (the editor's bottom
 * border), so a quoted working border in scrollback above an idle two-border editor stays `idle`.
 */
function hasPiWorkingBorder(lines: readonly string[]): boolean {
  let rulesBelow = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (PI_BORDER_BRAILLE_SPINNER_RE.test(line)) {
      return rulesBelow <= 1;
    }
    if (PI_BORDER_RULE_RE.test(line)) {
      rulesBelow++;
      if (rulesBelow >= 2) return false;
    }
  }
  return false;
}

/**
 * Wording-independent fallback: a selection cursor on one of at least two numbered options is an
 * interactive menu (approval, trust, model picker…). Typing a prompt into any of them is wrong, so an
 * agent whose dialog copy changed is still treated as blocked rather than idle.
 */
export function looksLikeSelectionMenu(bottomLines: readonly string[]): boolean {
  return (
    bottomLines.some((line) => CURSOR_ON_NUMBERED_OPTION_RE.test(line)) &&
    bottomLines.filter((line) => NUMBERED_OPTION_RE.test(line)).length >= 2
  );
}
const ESC_CANCEL_FOOTER_RE = /(?:esc to (?:cancel|interrupt)|ctrl\+c to (?:cancel|interrupt))/i;
const CODEX_WORKING_RE = /^•\s+\S.*\besc to interrupt\)/i;
const CLAUDE_SPINNER_RE = /^[·✢✳✶✻✽]\s+[A-Z][A-Za-z0-9\s-]{1,40}…(?:\s*\(|$)/;
const COMPOSER_RULE_RE = /^[─━═]{12,}$/;
const COMPOSER_IDLE_FOOTER_RE =
  /(?:\?\s*for shortcuts|(?:⏸|⏵⏵)\s*(?:manual|auto|plan|accept edits|bypass permissions)\b|!\s*for shell mode|paste again to expand)/i;

/**
 * Extract the 1..3 non-empty footer lines directly below the bottom composer horizontal rule
 * when prompt/rule composer chrome sits immediately above it.
 */
function findComposerFooterLines(bottomLines: readonly string[]): readonly string[] | null {
  for (let i = bottomLines.length - 1; i >= 0; i--) {
    if (!COMPOSER_RULE_RE.test(bottomLines[i]!)) continue;
    const footerLines = bottomLines.slice(i + 1);
    if (footerLines.length < 1 || footerLines.length > 3) return null;
    const above = bottomLines.slice(Math.max(0, i - 8), i);
    if (!above.some((line) => /^[❯!]\s*/.test(line) || COMPOSER_RULE_RE.test(line))) return null;
    return footerLines;
  }
  return null;
}

/**
 * Recognize positive idle composer footer chrome below the bottom horizontal rule (e.g. mode
 * toggles, shell-mode hint, paste-badge hint, or `? for shortcuts`), rejecting any cancel/interrupt footer.
 */
function hasComposerIdlePrompt(footerLines: readonly string[] | null): boolean {
  if (!footerLines || footerLines.length === 0) return false;
  const footerText = footerLines.join("\n");
  if (ESC_CANCEL_FOOTER_RE.test(footerText)) return false;
  return COMPOSER_IDLE_FOOTER_RE.test(footerText);
}

export interface TmuxStatusClassification {
  status: AgentStatus;
  rule:
    | "blocked_prompt"
    | "selection_menu"
    | "esc_cancel_footer"
    | "braille_spinner"
    | "working_indicator"
    | "screen_changed"
    | "idle_prompt"
    | "idle_default";
}

/**
 * Lightweight screen-state classifier over `tmux capture-pane -p` output, returning both the
 * classified `AgentStatus` and the static rule ID that matched (never raw screen lines).
 * Mirrors the backend's conservative blocked-first priority:
 * 1. Explicit visible permission/question/trust prompts, or any cursor-driven numbered menu -> `"blocked"`
 * 2. Active spinner / cancel footer / live output change -> `"working"`
 * 3. Idle prompt chrome or quiet settled screen -> `"idle"`
 */
export function classifyTmuxScreenStatus(
  kind: TmuxDetectedAgentKind | string,
  screenText: string,
  options: { changedSinceLastSample?: boolean } = {},
): TmuxStatusClassification {
  const clean = stripAnsi(screenText);
  const bottom2 = bottomNonEmptyLines(clean, 2).join("\n").toLowerCase();
  const bottom8 = bottomNonEmptyLines(clean, 8).join("\n").toLowerCase();
  const bottom20Lines = bottomNonEmptyLines(clean, 20);
  const bottom12Lines = bottom20Lines.slice(-12);
  const bottom12 = bottom12Lines.join("\n").toLowerCase();

  // 1. Blocked (approval / permission / trust / question dialogs)
  if (kind === "agy") {
    if (
      (bottom2.includes("navigate") && (bottom2.includes("tab amend") || bottom2.includes("esc skip"))) ||
      (bottom8.includes("do you trust the contents of this project?") && bottom8.includes("enter confirm")) ||
      bottom8.includes("requesting permission for:")
    ) {
      return { status: "blocked", rule: "blocked_prompt" };
    }
  } else if (kind === "claude") {
    if (
      bottom8.includes("do you want to proceed?") ||
      bottom8.includes("do you want to allow") ||
      bottom8.includes("do you trust the files in this folder?") ||
      // The trust question sits above a wrapped explanation and the option list, so look further up than bottom8.
      // Never match the bare "Enter to confirm · Esc to cancel" footer: Claude's own pickers share it.
      bottom12.includes("is this a project you created or one you trust?") ||
      bottom12.includes("warning: claude code running in bypass permissions mode") ||
      (bottom8.includes("allow once") && bottom8.includes("allow always")) ||
      (bottom8.includes("1. yes") && (bottom8.includes("2. yes") || bottom8.includes("2. no")) && bottom8.includes("esc to cancel"))
    ) {
      return { status: "blocked", rule: "blocked_prompt" };
    }
  } else if (kind === "codex") {
    if (
      bottom8.includes("would you like to run the following command?") ||
      bottom8.includes("approve this command") ||
      bottom8.includes("allow command") ||
      (bottom8.includes("trust this folder?") && bottom2.includes("enter continue")) ||
      (bottom8.includes("yes, proceed") && bottom8.includes("no, and tell codex")) ||
      (bottom8.includes("press enter to confirm") && bottom8.includes("esc to cancel"))
    ) {
      return { status: "blocked", rule: "blocked_prompt" };
    }
  } else if (kind === "pi") {
    if (
      bottom8.includes("do you want to allow") ||
      (bottom2.includes("[y/n]") && bottom8.includes("confirm")) ||
      // Only the trust question itself: the "↑↓ navigate  enter select" footer is pi-tui's generic SelectList hint,
      // also shown by /model, /resume, /settings and /tree.
      bottom12.includes("trust project folder?")
    ) {
      return { status: "blocked", rule: "blocked_prompt" };
    }
  }

  if (looksLikeSelectionMenu(bottom12Lines)) {
    return { status: "blocked", rule: "selection_menu" };
  }

  // 2. Working (active spinner or cancel/interrupt footer)
  // Antigravity also prints `esc to cancel` in idle composer modes (bash mode and open slash menus).
  const isAgyComposerEscHint =
    kind === "agy" &&
    (bottom2.includes("activated bash mode") || (bottom2.includes("navigate") && bottom2.includes("tab complete")));
  const composerFooterLines = kind === "claude" ? findComposerFooterLines(bottom12Lines) : null;
  if (
    (ESC_CANCEL_FOOTER_RE.test(bottom2) && !isAgyComposerEscHint) ||
    (composerFooterLines !== null && ESC_CANCEL_FOOTER_RE.test(composerFooterLines.join("\n")))
  ) {
    return { status: "working", rule: "esc_cancel_footer" };
  }
  if (bottom12Lines.some((line) => BRAILLE_SPINNER_RE.test(line))) {
    return { status: "working", rule: "braille_spinner" };
  }
  if (kind === "pi" && hasPiWorkingBorder(bottom20Lines)) {
    return { status: "working", rule: "braille_spinner" };
  }
  if (
    (kind === "codex" && bottom12Lines.some((line) => CODEX_WORKING_RE.test(line))) ||
    (kind === "claude" && bottom20Lines.some((line) => CLAUDE_SPINNER_RE.test(line)))
  ) {
    return { status: "working", rule: "working_indicator" };
  }
  const looksIdle =
    bottom2.includes("? for shortcuts") ||
    /^[❯›>]\s*$/.test(bottom12Lines.at(-1) ?? "") ||
    (kind === "claude" && hasComposerIdlePrompt(composerFooterLines));
  if (options.changedSinceLastSample) {
    // If idle footer is explicitly visible, treat a final render flush as idle rather than working.
    if (!looksIdle) return { status: "working", rule: "screen_changed" };
    return { status: "idle", rule: "idle_prompt" };
  }

  return { status: "idle", rule: looksIdle ? "idle_prompt" : "idle_default" };
}

export function detectTmuxScreenStatus(
  kind: TmuxDetectedAgentKind | string,
  screenText: string,
  options: { changedSinceLastSample?: boolean } = {},
): AgentStatus {
  return classifyTmuxScreenStatus(kind, screenText, options).status;
}

export interface TrackedPaneState {
  agent: TmuxDetectedAgentKind | null;
  status: AgentStatus;
  /** Pure screen-detected status (independent of hook-first overrides), used as fallback on transient `capture-pane` failure. */
  screenStatus: AgentStatus;
  screenHash: string | null;
  stateChangeSeq: number;
  completionSeq: number | null;
  revision: number;
  name: string | null;
  launchPending: boolean;
  launchKind: TmuxDetectedAgentKind | null;
}

/**
 * Maintains monotonic per-pane counters (`state_change_seq`, `completion_seq`, `revision`)
 * across tmux polls so `TurnTracker` and `LiveSession` see the exact counter semantics the backend provides.
 */
export class TmuxStateTracker {
  private readonly states = new Map<string, TrackedPaneState>();

  get(paneId: string): TrackedPaneState | undefined {
    return this.states.get(paneId);
  }

  setName(paneId: string, name: string | null): void {
    const existing = this.states.get(paneId);
    if (existing) {
      if (existing.name !== name) {
        existing.name = name;
        existing.revision++;
      }
      return;
    }
    this.states.set(paneId, {
      agent: null,
      status: "unknown",
      screenStatus: "unknown",
      screenHash: null,
      stateChangeSeq: 0,
      completionSeq: null,
      revision: 1,
      name,
      launchPending: false,
      launchKind: null,
    });
  }

  beginLaunch(paneId: string, name: string, kind: TmuxDetectedAgentKind): TrackedPaneState {
    const existing = this.states.get(paneId);
    const next: TrackedPaneState = {
      agent: existing?.agent ?? null,
      status: "unknown",
      screenStatus: "unknown",
      screenHash: existing?.screenHash ?? null,
      stateChangeSeq: (existing?.stateChangeSeq ?? 0) + 1,
      completionSeq: existing?.completionSeq ?? null,
      revision: (existing?.revision ?? 0) + 1,
      name,
      launchPending: true,
      launchKind: kind,
    };
    this.states.set(paneId, next);
    return next;
  }

  markPromptSubmitted(paneId: string): void {
    const existing = this.states.get(paneId);
    if (!existing) return;
    existing.screenStatus = "working";
    if (existing.status !== "working") {
      existing.status = "working";
      existing.stateChangeSeq++;
      existing.revision++;
    }
  }

  observe(
    paneId: string,
    agent: TmuxDetectedAgentKind | null,
    screenText: string | null,
    options?: {
      hookStatus?: HookDerivedStatus;
      hookStatusResult?: HookStatusReadResult;
      hookStaleSettle?: HookStaleStatusSettleTracker;
      nowMs?: number;
    },
  ): {
    state: TrackedPaneState;
    screenStatus: AgentStatus;
    hookOutcome?: HookStatusResolutionOutcome;
    agentChanged: boolean;
    statusChanged: boolean;
    previousAgent: TmuxDetectedAgentKind | null;
    previousStatus: AgentStatus;
  } {
    const prev = this.states.get(paneId);
    const previousAgent = prev?.agent ?? null;
    const previousStatus: AgentStatus = prev?.status ?? "unknown";
    const screenHash =
      screenText !== null ? createHash("sha256").update(screenText).digest("hex").slice(0, 16) : null;
    const changedSinceLastSample =
      prev !== undefined && prev.screenHash !== null && screenHash !== null && prev.screenHash !== screenHash;

    let screenStatus: AgentStatus;
    let screenRule: string;
    if (agent === null) {
      screenStatus = "unknown";
      screenRule = "no_agent";
    } else if (screenText !== null) {
      const classified = classifyTmuxScreenStatus(agent, screenText, { changedSinceLastSample });
      screenStatus = classified.status;
      screenRule = classified.rule;
    } else if (prev?.agent === agent) {
      screenStatus = prev.screenStatus;
      screenRule = "screen_unreadable_preserved";
    } else {
      screenStatus = "unknown";
      screenRule = "screen_unreadable_unknown";
    }

    // When `capture-pane` fails (`screenText === null`), preserve `prev.status` whenever no validated hook status
    // is available so a double read failure (capture-pane + hook error/timeout) or a transient capture-pane failure
    // after `markPromptSubmitted()` never downgrades `blocked`/`working` to a stale `prev.screenStatus` or advances
    // `completionSeq`. When validated hook data IS present, resolve against `prev.screenStatus` so a prior
    // hook-`blocked` does not latch after the hook clears while a genuine screen-`blocked` remains protected.
    const fallbackStatus: AgentStatus =
      agent !== null && screenText === null && prev?.agent === agent ? prev.status : screenStatus;

    let hookOutcome: HookStatusResolutionOutcome | undefined;
    let status: AgentStatus;
    let rule: string = screenRule;
    if (agent !== null && options?.hookStatusResult) {
      const hookHasStatus =
        options.hookStatusResult.hook.hasData && options.hookStatusResult.hook.status !== "unknown";
      const baseStatus = hookHasStatus ? screenStatus : fallbackStatus;
      const fallbackPositiveIdle =
        screenText !== null && !changedSinceLastSample && screenStatus === "idle" && screenRule === "idle_prompt";
      hookOutcome = resolveHookFirstStatusWithOutcome(
        baseStatus,
        options.hookStatusResult,
        options.hookStaleSettle
          ? {
              settleTracker: options.hookStaleSettle,
              paneId,
              fallbackPositiveIdle,
              nowMs: options.nowMs,
            }
          : undefined,
      );
      status = hookOutcome.status;
      if (hookOutcome.source === "hook" && status !== baseStatus) {
        rule = "hook_first";
      }
    } else if (agent !== null && options?.hookStatus) {
      options.hookStaleSettle?.delete(paneId);
      const hookHasStatus = options.hookStatus.hasData && options.hookStatus.status !== "unknown";
      const baseStatus = hookHasStatus ? screenStatus : fallbackStatus;
      status = resolveHookFirstStatus(baseStatus, options.hookStatus);
      if (hookHasStatus && status !== baseStatus) {
        rule = "hook_first";
      }
    } else {
      options?.hookStaleSettle?.delete(paneId);
      status = fallbackStatus;
    }

    const agentChanged = previousAgent !== agent;
    const statusChanged = previousStatus !== status;

    let stateChangeSeq = prev?.stateChangeSeq ?? 0;
    let completionSeq = prev?.completionSeq ?? null;
    let revision = prev?.revision ?? 0;

    if (statusChanged) {
      stateChangeSeq++;
      if ((previousStatus === "working" || previousStatus === "blocked") && status === "idle") {
        completionSeq = stateChangeSeq;
      }
      statusLog.debug(
        "tmux_status_classified",
        { paneId, prevStatus: previousStatus, status, rule },
        { key: `tmux:${paneId}` },
      );
    }
    if (agentChanged || statusChanged || changedSinceLastSample || !prev) {
      revision++;
    }

    const launchPending =
      prev?.launchPending === true && (agent === null || (prev.launchKind !== null && agent !== prev.launchKind));
    const name = agent === null && !launchPending ? null : (prev?.name ?? null);

    const state: TrackedPaneState = {
      agent,
      status,
      screenStatus,
      screenHash: screenHash ?? prev?.screenHash ?? null,
      stateChangeSeq,
      completionSeq,
      revision,
      name,
      launchPending,
      launchKind: launchPending ? prev?.launchKind ?? null : null,
    };
    this.states.set(paneId, state);

    return {
      state,
      screenStatus,
      ...(hookOutcome ? { hookOutcome } : {}),
      agentChanged,
      statusChanged,
      previousAgent,
      previousStatus,
    };
  }

  prune(livePaneIds: ReadonlySet<string>): void {
    for (const id of [...this.states.keys()]) {
      if (!livePaneIds.has(id)) this.states.delete(id);
    }
  }
}
