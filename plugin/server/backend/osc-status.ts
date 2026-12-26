import type { AgentStatus, BlockedOn } from "./protocol.js";
import { detectScreenBlockedPrompt, isInteractiveModelPickerScreen } from "./screen-blocked.js";

/**
 * OSC 7501 `working` whose whole message is `1 shell still running` / `2 shells still running`: the agent has ended its
 * turn and sits at its prompt while background commands run. During a turn the message names the current work instead.
 */
const SHELLS_ONLY_MSG_RE = /^(?:1 shell|(?:[2-9]|[1-9]\d+) shells) still running$/;

/** Whether a `working` report only means "background shells are running", so the agent itself is idle. */
export function isShellsOnlyWorkingMsg(msg: string | null | undefined): boolean {
  return SHELLS_ONLY_MSG_RE.test(msg?.trim() ?? "");
}

export interface OscReport {
  state?: string | null;
  kind?: string | null;
  msg?: string | null;
}

export type OscStatusRule =
  | "osc_idle"
  | "osc_working"
  | "osc_working_shells_only"
  | "osc_blocked"
  | "osc_done"
  | "osc_error_with_kind_blocked"
  | "osc_error_unknown"
  | "osc_unknown"
  | "osc_absent";

export interface OscStatusClassification {
  status: AgentStatus;
  rule: OscStatusRule;
}

/**
 * Shared OSC 7501 state classification used by every OSC 7501 backend (`herdr-core` and Rex):
 * - `error` with a non-empty `kind` (e.g. `auth`, `permission`) maps to `blocked`.
 * - bare `error` (no `kind`) maps to `unknown` rather than blindly assuming `idle`; local panes may
 *   further inspect the visible screen via {@link classifyBareErrorScreen} to confirm an idle prompt.
 * - absent or unrecognised states always map to `unknown`.
 */
export function classifyOscStatus(report: OscReport | null | undefined): OscStatusClassification {
  const state = report?.state?.trim().toLowerCase();
  if (!state) return { status: "unknown", rule: "osc_absent" };
  switch (state) {
    case "idle":
      return { status: "idle", rule: "osc_idle" };
    case "working":
      return isShellsOnlyWorkingMsg(report?.msg)
        ? { status: "idle", rule: "osc_working_shells_only" }
        : { status: "working", rule: "osc_working" };
    case "blocked":
      return { status: "blocked", rule: "osc_blocked" };
    case "done":
      return { status: "done", rule: "osc_done" };
    case "error":
      return report?.kind?.trim()
        ? { status: "blocked", rule: "osc_error_with_kind_blocked" }
        : { status: "unknown", rule: "osc_error_unknown" };
    default:
      return { status: "unknown", rule: "osc_unknown" };
  }
}

/** True for an OSC 7501 `error` report with no `kind` (e.g. a resting post-error turn status). */
export function isBareErrorReport(report: OscReport | null | undefined): boolean {
  return report?.state?.trim().toLowerCase() === "error" && !report.kind?.trim();
}

const isBlockedReport = (report: OscReport | null | undefined): boolean =>
  report?.state?.trim().toLowerCase() === "blocked";

/** What an OSC 7501 `blocked` report waits for; `undefined` for `auth`, an unknown kind or none. */
export function blockedOnOfReport(report: OscReport | null | undefined): BlockedOn | undefined {
  if (!isBlockedReport(report)) return undefined;
  const kind = report?.kind?.trim().toLowerCase();
  if (kind === "permission") return "approval";
  return kind === "question" ? "question" : undefined;
}

/**
 * The report's message when it may name the pane. While blocked it is the question with its options, or the command
 * waiting for approval (`approve Bash: …`), which must not reach titles and the notifications built from them.
 */
export function titleMsgOfReport(report: OscReport | null | undefined): string | null {
  return isBlockedReport(report) ? null : report?.msg?.trim() || null;
}

export type BareErrorScreen = "blocked" | "working" | "idle" | "unknown";

const PLAIN_RULE_RE = /^[─━═]{8,}$/;
const TOP_OVERFLOW_RULE_RE = /^[─━═]{3,}\s*↑\s*\d+\s*more\s*[─━═]{3,}$/;
const BOTTOM_OVERFLOW_RULE_RE = /^[─━═]{3,}\s*↓\s*\d+\s*more\s*[─━═]{3,}$/;
const BORDER_RULE_RE = /^[─━═]{8,}$|^[─━═]{3,}\s*[↑↓]\s*\d+\s*more\s*[─━═]{3,}$/;
const BORDER_BRAILLE_SPINNER_RE =
  /^[─━═]{2,}\s+[\u2801-\u28FF](?:\s+[^\s\u2800-\u28FF].*?)?\s+[─━═]{3,}$|^[─━═]{1,3}[\u2801-\u28FF][─━═]{4,}$/;
const BRAILLE_SPINNER_RE = /^[\u2801-\u28FF]\s+[^\s\u2800-\u28FF]/;
const GLYPH_SPINNER_RE = /^[·✢✳✶✻✽*]\s+[A-Z][A-Za-z0-9\s-]{1,40}…(?:\s*\(|$)/;
const BULLET_INTERRUPT_RE = /^•\s+\S.*\besc to interrupt\)/i;
const ESC_CANCEL_FOOTER_RE = /(?:esc to (?:cancel|interrupt)|ctrl\+c to (?:cancel|interrupt))/i;
const PANEL_INTERIOR_FOOTER_RE =
  /(?:^|[\s·(])(?:escape|esc)(?:\/ctrl\+c)?\s+(?:to\s+)?(?:cancel|close|skip\b)|↑↓\s*navigate\b.*(?:enter|esc|ctrl\+c)|enter\s+to\s+select\b/i;
const MENU_OR_POPUP_ROW_RE = /^[→›❯>]\s|^\/[a-z0-9:_-]+\s{2,}\S/;
const TOKEN_COUNT_PAT = "\\d+(?:\\.\\d+)?[kM]?";
const CONTEXT_USAGE_STATUS_RE = new RegExp(
  `^(?:(?:↑${TOKEN_COUNT_PAT}|↓${TOKEN_COUNT_PAT}|R${TOKEN_COUNT_PAT}|W${TOKEN_COUNT_PAT}|CH\\d+(?:\\.\\d+)?%|\\$\\d+(?:\\.\\d+)?|\\([a-z]+\\))\\s+)*(?:\\d+(?:\\.\\d+)?%|\\?)\\/${TOKEN_COUNT_PAT}(?:\\s+\\(auto\\))?(?:\\s|$)`,
);
const COMPOSER_IDLE_FOOTER_RE =
  /(?:\?\s*for shortcuts|(?:⏸|⏵⏵)\s*(?:manual|auto|plan|accept edits|bypass permissions|don't ask)\b|!\s*for shell mode|paste again to expand)/i;

function hasLiveWorkingBorder(lines: readonly string[]): boolean {
  let rulesBelow = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (BORDER_BRAILLE_SPINNER_RE.test(line)) {
      return rulesBelow <= 1;
    }
    if (BORDER_RULE_RE.test(line)) {
      rulesBelow++;
      if (rulesBelow >= 2) return false;
    }
  }
  return false;
}

/**
 * Positive structural check for a two-rule editor box followed by a 2–3 line workspace/context-usage
 * status footer (rejecting active working borders, panel footers, cancel hints, and autocomplete menus).
 */
function hasBoxWithUsageFooter(rawLines: readonly string[]): boolean {
  if (rawLines.length < 5) return false;
  const bottomScanStart = Math.max(0, rawLines.length - 5);
  let bottomIdx = -1;
  for (let i = rawLines.length - 1; i >= bottomScanStart; i--) {
    const trimmed = rawLines[i]!.trim();
    if (PLAIN_RULE_RE.test(trimmed) || BOTTOM_OVERFLOW_RULE_RE.test(trimmed)) {
      bottomIdx = i;
      break;
    }
  }
  if (bottomIdx < 2) return false;
  const belowRaw = rawLines.slice(bottomIdx + 1);
  if (belowRaw.length !== 2 && belowRaw.length !== 3) return false;
  const below = belowRaw.map((line) => line.trim());
  if (below.some((line) => line.length === 0)) return false;
  if (
    below.some(
      (line) =>
        ESC_CANCEL_FOOTER_RE.test(line) ||
        BRAILLE_SPINNER_RE.test(line) ||
        PANEL_INTERIOR_FOOTER_RE.test(line),
    )
  ) {
    return false;
  }
  if (MENU_OR_POPUP_ROW_RE.test(below[0]!)) return false;
  if (!CONTEXT_USAGE_STATUS_RE.test(below[1]!)) return false;

  const minTopIdx = Math.max(0, bottomIdx - 17);
  let topIdx = -1;
  for (let i = bottomIdx - 1; i >= minTopIdx; i--) {
    const trimmed = rawLines[i]!.trim();
    if (BORDER_BRAILLE_SPINNER_RE.test(trimmed)) return false;
    if (PLAIN_RULE_RE.test(trimmed) || TOP_OVERFLOW_RULE_RE.test(trimmed)) {
      topIdx = i;
      break;
    }
  }
  if (topIdx < 0 || bottomIdx - topIdx < 2) return false;
  const interior = rawLines
    .slice(topIdx + 1, bottomIdx)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (interior.length > 0 && PANEL_INTERIOR_FOOTER_RE.test(interior.at(-1)!)) {
    return false;
  }
  return true;
}

/**
 * Positive structural check for a composer box above an idle mode/shortcut footer (rejecting active
 * cancel/interrupt footers, spinners, and interactive selector panels).
 */
function hasComposerWithIdleFooter(nonEmptyLines: readonly string[]): boolean {
  const minRuleIdx = Math.max(0, nonEmptyLines.length - 17);
  for (let i = nonEmptyLines.length - 1; i >= minRuleIdx; i--) {
    if (!PLAIN_RULE_RE.test(nonEmptyLines[i]!)) continue;
    const footerLines = nonEmptyLines.slice(i + 1);
    if (footerLines.length < 1 || footerLines.length > 16) continue;
    const footerText = footerLines.join("\n");
    if (ESC_CANCEL_FOOTER_RE.test(footerText)) return false;
    if (
      footerLines.some(
        (line) =>
          BRAILLE_SPINNER_RE.test(line) ||
          PANEL_INTERIOR_FOOTER_RE.test(line) ||
          MENU_OR_POPUP_ROW_RE.test(line),
      )
    ) {
      return false;
    }
    if (!COMPOSER_IDLE_FOOTER_RE.test(footerText)) continue;

    const above = nonEmptyLines.slice(Math.max(0, i - 16), i);
    if (above.length === 0) return false;
    let topRelIdx = -1;
    for (let j = above.length - 1; j >= 0; j--) {
      const line = above[j]!;
      if (BORDER_BRAILLE_SPINNER_RE.test(line)) return false;
      if (PLAIN_RULE_RE.test(line) || TOP_OVERFLOW_RULE_RE.test(line)) {
        topRelIdx = j;
        break;
      }
    }
    if (topRelIdx >= 0) {
      const interior = above.slice(topRelIdx + 1);
      if (interior.length > 0 && PANEL_INTERIOR_FOOTER_RE.test(interior.at(-1)!)) return false;
      return true;
    }
    return above.some((line) => /^[❯›>!]\s*/.test(line));
  }
  return false;
}

/**
 * Inspect a local plain-text (ANSI-stripped) screen while an agent reports bare OSC 7501 `state: "error"`
 * (no `kind`). Fails closed to `"unknown"` on blank, unrecognised, or panel screens so only positive
 * idle prompt chrome recovers to `"idle"`, while visible dialogs become `"blocked"` and active work
 * stays `"working"`.
 */
export function classifyBareErrorScreen(kind: string, plainScreen: string): BareErrorScreen {
  if (!plainScreen?.trim()) return "unknown";
  if (detectScreenBlockedPrompt(kind, plainScreen) !== null) return "blocked";

  const rawLines = plainScreen.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
    rawLines.pop();
  }
  const nonEmptyLines = rawLines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0) return "unknown";

  if (isInteractiveModelPickerScreen(kind, plainScreen)) return "unknown";

  const bottom20 = nonEmptyLines.slice(-20);
  const bottom12 = bottom20.slice(-12);
  const bottom2 = bottom12.slice(-2).join("\n").toLowerCase();

  if (hasLiveWorkingBorder(bottom20)) return "working";
  const isComposerEscHint =
    bottom2.includes("activated bash mode") || (bottom2.includes("navigate") && bottom2.includes("tab complete"));
  if (ESC_CANCEL_FOOTER_RE.test(bottom2) && !isComposerEscHint) return "working";
  if (bottom20.some((line) => GLYPH_SPINNER_RE.test(line) || BULLET_INTERRUPT_RE.test(line))) {
    return "working";
  }

  // Two-rule box + workspace/token-usage footer (tolerates a scrollback retry spinner above the box).
  if (hasBoxWithUsageFooter(rawLines)) {
    return "idle";
  }

  if (bottom12.some((line) => BRAILLE_SPINNER_RE.test(line))) {
    return "working";
  }

  if (hasComposerWithIdleFooter(nonEmptyLines)) {
    return "idle";
  }

  return "unknown";
}
