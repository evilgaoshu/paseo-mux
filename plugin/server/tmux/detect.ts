import { createHash } from "node:crypto";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import { hasCodexFloatingDialog } from "../backend/codex-floating-dialog.js";
import { TOP_OVERFLOW_RULE_RE } from "../backend/composer-overflow.js";
import type { AgentStatus, PaneProcessInfo } from "../backend/protocol.js";
import { detectScreenBlockedPrompt, isInteractiveModelPickerScreen, looksLikeSelectionMenu } from "../backend/screen-blocked.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger } from "../log.js";
import { isShellProcess } from "../shell.js";
import { isLaunchSettled, nextLaunchSettle, type LaunchObservation, type LaunchSettle } from "./launch-settle.js";
import type { PanelChange } from "./panel-change.js";
import {
  hasCodexImageOnlyComposer,
  hasCodexRunningFooter,
  hasOpenCompletionPopup,
  locateTmuxPanelChange,
  screenBehindPopup,
} from "./panel-popup.js";

const statusLog = createLogger("status");

export { looksLikeSelectionMenu, stripAnsi };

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
/**
 * Claude Code's welcome page scatters braille dots and stars (`⡀        ✻`), which the broad form above read as a
 * spinner (#546). For Claude a spinner is a glyph, a short gap and a word, as in `⠋ Thinking…`.
 */
const CLAUDE_BRAILLE_SPINNER_RE = /^[\u2801-\u28FF]\s{1,3}[\p{L}\p{N}]/u;
const PI_PLAIN_RULE_RE = /^[─━═]{8,}$/;
const PI_BORDER_RULE_RE = /^[─━═]{8,}$|^[─━═]{3,}\s*[↑↓]\s*\d+\s*more\s*[─━═]{3,}$/;
const PI_BORDER_BRAILLE_SPINNER_RE =
  /^[─━═]{2,}\s+[\u2801-\u28FF](?:\s+[^\s\u2800-\u28FF].*?)?\s+[─━═]{3,}$|^[─━═]{1,3}[\u2801-\u28FF][─━═]{4,}$/;
const PI_EMPTY_EDITOR_LINE_RE = /^[█▏▎▍▌▋▊▉\s]*$/;
const PI_FOOTER_EXCLUDE_RE =
  /(?:escape|esc)\/ctrl\+c\s+(?:to\s+)?(?:cancel|close|skip\b)|↑↓\s*navigate|enter\s+to\s+select/i;
const PI_AUTOCOMPLETE_OR_MENU_ROW_RE = /^[→›❯]\s|^\/[a-z0-9:_-]+\s{2,}\S/;
const PI_TOKEN_COUNT_PAT = "\\d+(?:\\.\\d+)?[kM]?";
const PI_STATUS_LINE_RE = new RegExp(
  `^(?:(?:↑${PI_TOKEN_COUNT_PAT}|↓${PI_TOKEN_COUNT_PAT}|R${PI_TOKEN_COUNT_PAT}|W${PI_TOKEN_COUNT_PAT}|CH\\d+(?:\\.\\d+)?%|\\$\\d+(?:\\.\\d+)?(?:\\s+\\(sub\\))?)\\s+)*(?:\\d+(?:\\.\\d+)?%|\\?)\\/${PI_TOKEN_COUNT_PAT}(?:\\s+\\(auto\\))?(?:\\s|$)`,
);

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
 * Recognize positive idle evidence for Pi's bottom editor + footer chrome:
 * two plain horizontal rules enclosing 1..5 strictly empty (or cursor-only) rows, immediately followed
 * by Pi's cwd line and context/usage status line (`0.0%/128k (auto)`, `↑… ↓…`, `?/1.0M`, etc.), plus an
 * optional single extension status line. Fails closed (`false`) on working/overflow borders, drafts,
 * selector panels, dialogs, truncated screens, or missing status lines.
 */
function hasPiIdlePrompt(plainScreen: string): boolean {
  const rawLines = plainScreen.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
    rawLines.pop();
  }
  if (rawLines.length < 5) return false;

  const bottomScanStart = Math.max(0, rawLines.length - 5);
  let bottomIdx = -1;
  for (let i = rawLines.length - 1; i >= bottomScanStart; i--) {
    if (PI_PLAIN_RULE_RE.test(rawLines[i]!.trim())) {
      bottomIdx = i;
      break;
    }
  }
  if (bottomIdx < 2) return false;

  const belowRaw = rawLines.slice(bottomIdx + 1);
  if (belowRaw.length !== 2 && belowRaw.length !== 3) return false;
  const below = belowRaw.map((line) => line.trim());
  if (below[0]!.length === 0 || below[1]!.length === 0) return false;
  if (below.length === 3 && below[2]!.length === 0) return false;
  if (
    below.some(
      (line) =>
        ESC_CANCEL_FOOTER_RE.test(line) ||
        BRAILLE_SPINNER_RE.test(line) ||
        PI_FOOTER_EXCLUDE_RE.test(line),
    )
  ) {
    return false;
  }
  if (PI_AUTOCOMPLETE_OR_MENU_ROW_RE.test(below[0]!)) return false;
  if (!PI_STATUS_LINE_RE.test(below[1]!)) return false;

  const minTopIdx = Math.max(0, bottomIdx - 6);
  let topIdx = -1;
  for (let i = bottomIdx - 1; i >= minTopIdx; i--) {
    const trimmed = rawLines[i]!.trim();
    if (PI_PLAIN_RULE_RE.test(trimmed)) {
      topIdx = i;
      break;
    }
    if (!PI_EMPTY_EDITOR_LINE_RE.test(trimmed)) {
      return false;
    }
  }
  return topIdx >= 0 && bottomIdx - topIdx >= 2;
}

const ESC_CANCEL_FOOTER_RE = /(?:esc to (?:cancel|interrupt)|ctrl\+c to (?:cancel|interrupt))/i;
const CODEX_WORKING_RE = /^•\s+\S.*\besc to interrupt\)/i;
const CLAUDE_SPINNER_RE = /^[·✢✳✶✻✽]\s+[A-Z][A-Za-z0-9\s-]{1,40}…(?:\s*\(|$)/;
const COMPOSER_RULE_RE = /^[─━═]{12,}$/;
const COMPOSER_IDLE_FOOTER_RE =
  /(?:\?\s*for shortcuts|(?:⏸|⏵⏵)\s*(?:manual|auto|plan|accept edits|bypass permissions|don't ask)\b|!\s*for shell mode|paste again to expand)/i;

/** Rows below the composer: a custom multi-row `statusLine`, then the mode line. */
const MAX_COMPOSER_FOOTER_LINES = 6;
/** A taller footer is accepted only with the stricter evidence of {@link isTallClaudeFooter}. */
const MAX_TALL_COMPOSER_FOOTER_LINES = 16;
/** Claude Code's mode line, the last row under a `statusLine` of any height, after an optional vim `-- INSERT --`. */
const CLAUDE_MODE_LINE_RE =
  /^(?:-- [A-Z ]+ --\s+)?(?:⏸|⏵⏵)\s*(?:manual|auto|plan|accept edits|bypass permissions|don't ask)\b[^…]*$/;
/** Any spinner row: every frame glyph (`*` off macOS) and any verb, unlike {@link CLAUDE_SPINNER_RE}. */
const CLAUDE_ANY_SPINNER_RE = /^[·✢✳✶✻✽*]\s+\S+…/;

/**
 * Extract the non-empty footer lines directly below the bottom composer horizontal rule
 * when prompt/rule composer chrome sits immediately above it.
 */
function findComposerFooterLines(bottomLines: readonly string[]): readonly string[] | null {
  for (let i = bottomLines.length - 1; i >= 0; i--) {
    if (!COMPOSER_RULE_RE.test(bottomLines[i]!)) continue;
    const footerLines = bottomLines.slice(i + 1);
    if (footerLines.length < 1) return null;
    const above = bottomLines.slice(Math.max(0, i - 8), i);
    if (!above.some((line) => /^[❯!]\s*/.test(line) || COMPOSER_RULE_RE.test(line))) return null;
    return footerLines;
  }
  return null;
}

/**
 * A `statusLine` can be taller than any fixed footer, and a startup redraw above an empty input box then read as
 * `working` (#546). Past {@link MAX_COMPOSER_FOOTER_LINES} rows, require the whole picture of an idle Claude Code: the
 * input box, the untruncated mode line as the very last row, and no spinner anywhere on the screen.
 */
function isTallClaudeFooter(lines: readonly string[], footerLines: readonly string[]): boolean {
  if (!CLAUDE_MODE_LINE_RE.test(footerLines.at(-1)!)) return false;
  let row = lines.length - footerLines.length - 2;
  while (row >= 0 && !COMPOSER_RULE_RE.test(lines[row]!) && !/^[❯!](?:\s|$)/.test(lines[row]!)) row--;
  if (row < 1 || COMPOSER_RULE_RE.test(lines[row]!) || !COMPOSER_RULE_RE.test(lines[row - 1]!)) return false;
  return !lines.some((line) => CLAUDE_ANY_SPINNER_RE.test(line));
}

/**
 * Evidence of a running turn around a scrolled input box, broad on purpose: a match only keeps `working`. A row with a
 * spinner glyph (but not the `✻ Cooked for 5s` left behind), the `●` spinner of `prefersReducedMotion` (which also
 * starts replies, so it must end at the `…` or its `(…)`), or the elapsed time of a spinner wrapped in a narrow pane.
 */
const CLAUDE_BUSY_ROW_RE =
  /^(?:[·✢✳✶✻✽*]\s+(?!\S+ for \d)\S|[●⏺]\s+\S.*…(?:\s*\(.*)?$)|\((?:\d+h )?(?:\d+m )?\d+s(?: ·|\))/;

/**
 * The footer under an input box whose first rows, `❯` included, scrolled away under a `↑ N more` rule. A repaint of
 * such a box read as `working`. Requires the whole picture of an idle Claude Code, as {@link isTallClaudeFooter} does:
 * both rules of the box, the untruncated mode line as the very last row, and no spinner or cancel hint outside it.
 */
function findScrolledComposerFooterLines(lines: readonly string[]): readonly string[] | null {
  let bottom = lines.length - 1;
  while (bottom >= 0 && !COMPOSER_RULE_RE.test(lines[bottom]!)) bottom--;
  const footerLines = lines.slice(bottom + 1);
  if (bottom < 0 || footerLines.length > MAX_TALL_COMPOSER_FOOTER_LINES) return null;
  if (!CLAUDE_MODE_LINE_RE.test(footerLines.at(-1) ?? "")) return null;
  let top = bottom - 1;
  while (top >= 0 && !COMPOSER_RULE_RE.test(lines[top]!) && !TOP_OVERFLOW_RULE_RE.test(lines[top]!)) top--;
  const topRule = lines[top] ?? "";
  // Claude Code's own wording and geometry: `↑ 7 more`, not an `N more lines` marker, as wide as the bottom rule.
  if (!TOP_OVERFLOW_RULE_RE.test(topRule) || !/ ↑ [1-9]\d* more [─━═]/.test(topRule)) return null;
  if (topRule.length !== lines[bottom]!.length) return null;
  // The box itself holds the draft, which may be a bulleted list or quote any of these.
  const outsideBox = [...lines.slice(0, top), ...footerLines];
  const busy = outsideBox.some((line) => CLAUDE_BUSY_ROW_RE.test(line) || ESC_CANCEL_FOOTER_RE.test(line));
  return busy ? null : footerLines;
}

/** Claude Code's footer under its input box, or `null` when the screen's bottom is not that. */
function findClaudeFooterLines(cleanScreen: string): readonly string[] | null {
  const lines = bottomNonEmptyLines(cleanScreen, Number.MAX_SAFE_INTEGER);
  const footerLines = findComposerFooterLines(lines);
  if (footerLines === null) return findScrolledComposerFooterLines(lines);
  if (footerLines.length > MAX_TALL_COMPOSER_FOOTER_LINES) return null;
  if (footerLines.length <= MAX_COMPOSER_FOOTER_LINES) return footerLines;
  return isTallClaudeFooter(lines, footerLines) ? footerLines : null;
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
  options: {
    changedSinceLastSample?: boolean;
    /** Where that change happened, when the caller kept the previous sample; omitted means inside the panel. */
    panelChange?: PanelChange;
    probes?: AgentProbeTable;
  } = {},
): TmuxStatusClassification {
  const clean = stripAnsi(screenText);
  const bottom2 = bottomNonEmptyLines(clean, 2).join("\n").toLowerCase();
  const bottom20Lines = bottomNonEmptyLines(clean, 20);
  const bottom12Lines = bottom20Lines.slice(-12);

  // 1. Blocked (approval / permission / trust / question dialogs)
  const blockedRule = detectScreenBlockedPrompt(kind, clean);
  if (blockedRule !== null) {
    return { status: "blocked", rule: blockedRule };
  }

  // 2. Working (active spinner or cancel/interrupt footer)
  // Antigravity also prints `esc to cancel` in idle composer modes (bash mode and open slash menus),
  // and Claude's interactive `/model` picker prints `… · enter to save · esc to cancel`.
  const isAgyComposerEscHint =
    kind === "agy" &&
    (bottom2.includes("activated bash mode") || (bottom2.includes("navigate") && bottom2.includes("tab complete")));
  const isModelPicker = isInteractiveModelPickerScreen(kind, clean);
  const composerFooterLines = kind === "claude" ? findClaudeFooterLines(clean) : null;
  if (
    (ESC_CANCEL_FOOTER_RE.test(bottom2) && !isAgyComposerEscHint && !isModelPicker) ||
    (composerFooterLines !== null && ESC_CANCEL_FOOTER_RE.test(composerFooterLines.join("\n")))
  ) {
    return { status: "working", rule: "esc_cancel_footer" };
  }
  // An open popup pushes the spinner up. Look further only then: scrollback quoting a spinner must not hold an idle pane.
  const hasPopup = hasOpenCompletionPopup(kind, clean);
  const spinnerLines = hasPopup || isAgyComposerEscHint ? bottom20Lines : bottom12Lines;
  const brailleSpinnerRe = kind === "claude" ? CLAUDE_BRAILLE_SPINNER_RE : BRAILLE_SPINNER_RE;
  if (spinnerLines.some((line) => brailleSpinnerRe.test(line))) {
    return { status: "working", rule: "braille_spinner" };
  }
  if (kind === "pi" && hasPiWorkingBorder(bottom20Lines)) {
    return { status: "working", rule: "braille_spinner" };
  }
  if (
    (kind === "codex" && (spinnerLines.some((line) => CODEX_WORKING_RE.test(line)) || hasCodexRunningFooter(clean))) ||
    (kind === "claude" && bottom20Lines.some((line) => CLAUDE_SPINNER_RE.test(line)))
  ) {
    return { status: "working", rule: "working_indicator" };
  }
  const panelChange = options.changedSinceLastSample ? (options.panelChange ?? "inside") : "inside";
  if (isModelPicker && panelChange !== "outside") {
    // Keep interactive `/model` / reasoning-effort pickers `idle_default` even across arrow-key redraws
    // (never claiming positive `idle_prompt`, and never flickering to `working` via `screen_changed`).
    return { status: "idle", rule: "idle_default" };
  }
  const looksIdle =
    !hasPopup &&
    (bottom2.includes("? for shortcuts") ||
      /^[❯›>]\s*$/.test(bottom12Lines.at(-1) ?? "") ||
      (kind === "claude" && hasComposerIdlePrompt(composerFooterLines)) ||
      (kind === "pi" && hasPiIdlePrompt(clean)));
  if (options.changedSinceLastSample) {
    // If idle footer is explicitly visible, treat a final render flush as idle rather than working.
    if (looksIdle) return { status: "idle", rule: "idle_prompt" };
    // Pasting an image replaces Codex's idle footer; nothing above its composer changed since an idle sample (#603).
    if (kind === "codex" && options.panelChange === "inside" && hasCodexImageOnlyComposer(clean)) {
      return { status: "idle", rule: "idle_prompt" };
    }
    // An open autocomplete popup hides the spinner and `esc to interrupt` during a running turn, so it only stays
    // idle when the caller proved the change stayed strictly inside the popup/composer of an already-idle pane.
    if (hasPopup && options.panelChange === "inside") {
      return { status: "idle", rule: "idle_default" };
    }
    // Positively recognised passive terminal panels (e.g. `/config`, `/status`, `/resume`, `/usage`, `/effort`,
    // Pi `/model`) redraw on search typing, scrolling, and tab switches without being an agent turn; keep them
    // `idle_default` (never positive `idle_prompt`) so Close panel is not refused as `working`. A panel also hides
    // the spinner of a running turn, so this needs a change proven to be inside the panel of an idle pane.
    const probes = options.probes ?? getDefaultAgentProbes();
    if (panelChange === "inside" && isRecognisedPanel(kind, clean, probes)) {
      return { status: "idle", rule: "idle_default" };
    }
    return { status: "working", rule: "screen_changed" };
  }

  return { status: "idle", rule: looksIdle ? "idle_prompt" : "idle_default" };
}

export function detectTmuxScreenStatus(
  kind: TmuxDetectedAgentKind | string,
  screenText: string,
  options: { changedSinceLastSample?: boolean; probes?: AgentProbeTable } = {},
): AgentStatus {
  return classifyTmuxScreenStatus(kind, screenText, options).status;
}

/** A panel the adapter knows, or a Codex dialog as far as a plain screen shows one. */
function isRecognisedPanel(kind: string, cleanScreen: string, probes: AgentProbeTable): boolean {
  if (kind === "codex" && hasCodexFloatingDialog(cleanScreen)) return true;
  return probes.detectTerminalPanelMarker?.(kind, cleanScreen) === true;
}

function isRecognisedPassivePanel(kind: string, cleanScreen: string, probes: AgentProbeTable): boolean {
  return isInteractiveModelPickerScreen(kind, cleanScreen) || isRecognisedPanel(kind, cleanScreen, probes);
}

export interface TrackedPaneState {
  agent: TmuxDetectedAgentKind | null;
  status: AgentStatus;
  /** True when the last readable idle screen positively matched a passive terminal panel (e.g. `/config`, `/model`). */
  panelOpen: boolean;
  /** Monotonic counter incremented when `panelOpen` toggles, so fast close->reopen cycles notify poll observers. */
  panelChangeSeq: number;
  screenHash: string | null;
  /** The last readable screen, kept to locate the next change; never logged or returned. */
  screen: string | null;
  /** The last idle screen before a still-open completion popup covered its bottom rows; never logged or returned. */
  screenBehindPopup: string | null;
  /** A live `pane.read` toggled `panelOpen`, so the next sample re-evaluates it even on an unchanged screen. */
  panelRecheck: boolean;
  stateChangeSeq: number;
  completionSeq: number | null;
  revision: number;
  name: string | null;
  launchPending: boolean;
  launchKind: TmuxDetectedAgentKind | null;
  /** The launched agent's process was observed at least once during this launch. */
  launchSeen: boolean;
  launchSettle: LaunchSettle | null;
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
      panelOpen: false,
      panelChangeSeq: 0,
      screenHash: null,
      screen: null,
      screenBehindPopup: null,
      panelRecheck: false,
      stateChangeSeq: 0,
      completionSeq: null,
      revision: 1,
      name,
      launchPending: false,
      launchKind: null,
      launchSeen: false,
      launchSettle: null,
    });
  }

  beginLaunch(paneId: string, name: string, kind: TmuxDetectedAgentKind): TrackedPaneState {
    const existing = this.states.get(paneId);
    const next: TrackedPaneState = {
      agent: existing?.agent ?? null,
      status: "unknown",
      panelOpen: false,
      panelChangeSeq: existing?.panelChangeSeq ?? 0,
      screenHash: existing?.screenHash ?? null,
      screen: existing?.screen ?? null,
      screenBehindPopup: null,
      panelRecheck: false,
      stateChangeSeq: (existing?.stateChangeSeq ?? 0) + 1,
      completionSeq: existing?.completionSeq ?? null,
      revision: (existing?.revision ?? 0) + 1,
      name,
      launchPending: true,
      launchKind: kind,
      launchSeen: false,
      launchSettle: null,
    };
    this.states.set(paneId, next);
    return next;
  }

  markPromptSubmitted(paneId: string): void {
    const existing = this.states.get(paneId);
    if (!existing) return;
    if (existing.status !== "working") {
      existing.status = "working";
      existing.stateChangeSeq++;
      existing.revision++;
    }
  }

  /**
   * Sync tracked passive-panel state from a live visible `pane.read` without altering `status`,
   * `stateChangeSeq`, or `completionSeq`, so fast close->reopen cycles (e.g. Close panel -> Esc ->
   * reopen `/config` within one poll interval) still emit `pane.updated` on the next poll.
   */
  observeVisiblePanel(
    paneId: string,
    screenText: string,
    probes: AgentProbeTable = getDefaultAgentProbes(),
  ): void {
    const existing = this.states.get(paneId);
    if (!existing || existing.agent === null || existing.status !== "idle") return;
    const clean = stripAnsi(screenText);
    const classified = classifyTmuxScreenStatus(existing.agent, clean, { probes });
    const nextPanelOpen =
      classified.status === "idle" && isRecognisedPassivePanel(existing.agent, clean, probes);
    if (nextPanelOpen !== existing.panelOpen) {
      existing.panelOpen = nextPanelOpen;
      existing.panelChangeSeq++;
      // A reopened panel can render identical bytes to the pre-close screen. The sample itself is kept, so the
      // next poll still sees whether the screen changed.
      existing.panelRecheck = true;
    }
  }

  observe(
    paneId: string,
    agent: TmuxDetectedAgentKind | null,
    screenText: string | null,
    options?: {
      nowMs?: number;
      /** Read only while the pane is launching; without it a pending launch stays pending. */
      launch?: LaunchObservation;
      /** Probe table supplying positively recognised panel detectors; defaults to `getDefaultAgentProbes()`. */
      probes?: AgentProbeTable;
    },
  ): {
    state: TrackedPaneState;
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

    let status: AgentStatus;
    let rule: string;
    let panelOpen: boolean;
    let behindPopup: string | null = null;
    const probes = options?.probes ?? getDefaultAgentProbes();
    const prevIdle = prev?.agent === agent && prev.status === "idle" ? prev : null;
    if (agent === null) {
      status = "unknown";
      rule = "no_agent";
      panelOpen = false;
    } else if (screenText !== null) {
      // Only a pane that was idle can change inside its panel without that being a turn.
      const panelChange = !changedSinceLastSample
        ? undefined
        : prevIdle !== null && prevIdle.screen !== null
          ? locateTmuxPanelChange(agent, prevIdle.screen, screenText, prevIdle.screenBehindPopup)
          : "outside";
      const classified = classifyTmuxScreenStatus(agent, screenText, {
        changedSinceLastSample,
        ...(panelChange ? { panelChange } : {}),
        probes,
      });
      status = classified.status;
      rule = classified.rule;
      if (status === "idle") behindPopup = screenBehindPopup(agent, prevIdle, screenText);
      if (status !== "idle") {
        panelOpen = false;
      } else if (prev?.agent === agent && prev.screenHash !== null && !changedSinceLastSample && !prev.panelRecheck) {
        panelOpen = prev.panelOpen;
      } else {
        panelOpen = isRecognisedPassivePanel(agent, stripAnsi(screenText), probes);
      }
    } else if (prev?.agent === agent) {
      // A transient `capture-pane` failure keeps `blocked`/`working` (also after `markPromptSubmitted()`), so it never
      // advances `completionSeq`.
      status = prev.status;
      rule = "screen_unreadable_preserved";
      panelOpen = prev.panelOpen;
      behindPopup = prev.screenBehindPopup;
    } else {
      status = "unknown";
      rule = "screen_unreadable_unknown";
      panelOpen = false;
    }

    const agentChanged = previousAgent !== agent;
    const statusChanged = previousStatus !== status;
    const panelChanged = prev !== undefined && prev.panelOpen !== panelOpen;
    const panelChangeSeq = (prev?.panelChangeSeq ?? 0) + (panelChanged ? 1 : 0);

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
    if (agentChanged || statusChanged || panelChanged || changedSinceLastSample || !prev) {
      revision++;
    }

    // A launch is over once the launched agent takes terminal input (or shows a dialog), or has come and gone. Seeing its
    // process is not enough: until it reads the terminal, typed text stays queued there and reaches the shell if it exits.
    let launchPending = prev?.launchPending === true;
    let launchSeen = prev?.launchSeen === true;
    let launchSettle: LaunchSettle | null = null;
    if (launchPending && prev) {
      if (agent !== null && (prev.launchKind === null || agent === prev.launchKind)) {
        launchSeen = true;
        const nowMs = options?.nowMs ?? Date.now();
        launchSettle = options?.launch ? nextLaunchSettle(prev.launchSettle, options.launch, nowMs) : prev.launchSettle;
        launchPending = status !== "blocked" && !isLaunchSettled(launchSettle, nowMs);
      } else if (agent === null && launchSeen && options?.launch?.atShell === true) {
        launchPending = false;
      }
    }
    const name = agent === null && !launchPending ? null : (prev?.name ?? null);

    const state: TrackedPaneState = {
      agent,
      status,
      panelOpen,
      panelChangeSeq,
      screenHash: screenHash ?? prev?.screenHash ?? null,
      screen: screenText ?? prev?.screen ?? null,
      screenBehindPopup: behindPopup,
      panelRecheck: screenText === null && prev?.panelRecheck === true,
      stateChangeSeq,
      completionSeq,
      revision,
      name,
      launchPending,
      launchKind: launchPending ? prev?.launchKind ?? null : null,
      launchSeen: launchPending && launchSeen,
      launchSettle: launchPending ? launchSettle : null,
    };
    this.states.set(paneId, state);

    return {
      state,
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
