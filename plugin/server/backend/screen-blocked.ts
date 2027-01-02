import { hasCodexFloatingDialog, sightCodexDialog } from "./codex-floating-dialog.js";
import { stripAnsi } from "./shell-quote.js";
import { APPROVAL_PROMPT_TITLE_RE, HORIZONTAL_RULE_RE } from "./approval-anchor.js";
import { withoutTypedDraft } from "./typed-draft.js";

/** `↑`/`↓` instead of a cursor: the first or last visible option of a list that scrolls in a short pane. */
const NUMBERED_OPTION_RE = /^(?:[❯›>▶➤→↑↓]\s*)?\d+[.)]\s+\S/;
/** Options a short pane has no room for: `+3 more options`, or `↑ 6 more lines · +2 more options` (may be clipped). */
const HIDDEN_OPTIONS_RE = /^(?:↑\s*\d+\s+more\s+lines?\s*·\s*)?\+\d+\s+more\s+opt\S*$/i;
const CURSOR_ON_NUMBERED_OPTION_RE = /^[❯›>▶➤→]\s*\d+[.)]\s+\S/;
/** A multi-select question: its options have checkboxes, and the cursor can also be on the row below them. */
const CURSOR_ON_SUBMIT_ROW_RE = /^❯\s{2,}(?:Submit|Next)$/;
const CHECKBOX_OPTION_RE = /^[↑↓]?\s*\d+\.\s+\[[ ✔xX]\]\s/;
/** A narrow pane drops `↑/↓ to navigate` first. */
const TALL_MENU_NAV_FOOTER_RE = /(?:↑\/↓\s+to\s+navigate|\benter\s+to\s+(?:select|confirm)|\bspace\s+to\s+toggle)\b.*\besc\s+to\s+cancel\b/i;
const BYPASS_CONFIRM_HEADER_RE = /\brunning in bypass permissions mode\b/i;
const BYPASS_CONFIRM_OPTION_OR_FOOTER_RE = /\b(?:no,\s*exit|yes,\s*i accept|enter to confirm)\b/i;
const CLAUDE_TRUST_CURSOR_OPTION_RE = /^❯\s*(?:\d+[.)]\s*)?(?:no,\s*exit|yes,\s*i\s+trust\b)/i;
/** Top rule for Claude's interactive panels (includes U+2594 `▔` used by Claude Code 2.1.352+ `/model`). */
const CLAUDE_PICKER_RULE_RE = /^\s*(?:[│┃║]\s*)?[─━═▔]{4,}\s*$/;
const CLAUDE_MODEL_HEADER_RE = /^select\s+model$/i;
const CLAUDE_MODEL_EFFORT_ROW_RE = /\beffort\b.*←\/→\s+to\s+adjust/i;
const CLAUDE_APPROVAL_ONLY_HINT_RE = /\b(?:tab\s+to\s+amend|enter\s+to\s+confirm)\b/i;
/** `/permissions` shares the footer of `/model`; both are panels the user opened, not requests from the agent. */
const CODEX_MODEL_HEADER_RE = /^(?:select\s+model(?:\s+and\s+effort)?|update\s+model\s+permissions)$/i;
const CODEX_EFFORT_HEADER_RE = /^(?:select\s+reasoning\s+level\s+for\s+\S.*|advanced\s+reasoning)$/i;
const CODEX_MODEL_FOOTER_RE = /^enter\s+select\s*·\s*esc\s+back$/i;
const CODEX_EFFORT_FOOTER_RE = /^enter\s+default\s*·\s*s\s+session\s*·\s*esc\s+back$/i;
const CODEX_APPROVAL_ONLY_HINT_RE =
  /\b(?:press\s+enter\s+to\s+confirm|enter\s+continue|yes,\s*proceed|no,\s*and\s+tell\s+codex)\b/i;

const SCREEN_BLOCKED_KINDS = new Set(["agy", "claude", "codex", "pi"]);
const COMPOSER_RULE_RE = /^[─━═]{8,}$/;
const COMPOSER_PROMPT_RE: Record<string, RegExp> = {
  claude: /^[❯!](?:\s|$)/,
  codex: /^[›!](?:\s|$)/,
  agy: /^[>!](?:\s|$)/,
};
const COMPOSER_FOOTER_RE =
  /\?\s*for shortcuts|(?:⏸|⏵⏵)\s*(?:manual|auto|plan|accept edits|bypass permissions|don't ask)\b|!\s*for shell mode|\bpaste again to expand\b|\btab to queue\b|\besc to interrupt\b/i;
const COMPOSER_FOOTER_EXCLUDE_RE =
  /\besc(?:ape)?\s+(?:to\s+)?(?:cancel|skip|back)\b|\benter\s+(?:to\s+)?(?:confirm|select|submit|continue)\b|\btab\s+(?:to\s+)?amend\b|↑\/↓\s*(?:to\s+)?navigate/i;
const MAX_COMPOSER_FOOTER_LINES = 6;

function bottomNonEmptyLines(text: string, count: number): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-count);
}

function collapseLower(lines: readonly string[]): string {
  return lines.join(" ").replace(/\s+/g, " ").toLowerCase();
}

/**
 * Detect Claude Code 2.1.353+'s workspace-trust dialog ("Trust this folder?").
 * Scopes to lines below the last horizontal rule in `bottom20Lines` so quoted trust dialogs
 * above a live composer cannot false-positive, and requires the full conjunction of question,
 * cursor-selected trust options, and confirmation footer (never bare `enter to confirm · esc to cancel`,
 * which Claude's interactive pickers share). Whitespace-collapsing tolerates narrow-terminal line wrapping.
 */
function isClaudeWorkspaceTrustPrompt(bottom20Lines: readonly string[]): boolean {
  let lastRuleIdx = -1;
  for (let i = bottom20Lines.length - 1; i >= 0; i--) {
    if (HORIZONTAL_RULE_RE.test(bottom20Lines[i]!)) {
      lastRuleIdx = i;
      break;
    }
  }
  const region = lastRuleIdx >= 0 ? bottom20Lines.slice(lastRuleIdx + 1) : bottom20Lines;
  if (region.length < 4) return false;
  const cursorIdx = region.findIndex((line) => CLAUDE_TRUST_CURSOR_OPTION_RE.test(line));
  if (cursorIdx < 1) return false;
  const footerStart = Math.max(cursorIdx + 1, region.length - 3);
  if (footerStart >= region.length) return false;
  const footerText = collapseLower(region.slice(footerStart));
  if (!footerText.includes("enter to confirm") || !footerText.includes("esc to cancel")) {
    return false;
  }
  const beforeCursor = collapseLower(region.slice(0, cursorIdx));
  if (!beforeCursor.includes("trust this folder?")) return false;
  const regionText = `${beforeCursor} ${collapseLower(region.slice(cursorIdx))}`;
  return regionText.includes("no, exit") && regionText.includes("yes, i trust this folder");
}

/**
 * Wording-independent fallback: a selection cursor on one of at least two numbered options is an
 * interactive menu (approval, trust, model picker…). Typing a prompt into any of them is wrong, so an
 * agent whose dialog copy changed is still treated as blocked rather than idle.
 */
export function looksLikeSelectionMenu(bottomLines: readonly string[]): boolean {
  const hasCursor =
    bottomLines.some((line) => CURSOR_ON_NUMBERED_OPTION_RE.test(line)) ||
    (bottomLines.some((line) => CURSOR_ON_SUBMIT_ROW_RE.test(line)) && bottomLines.some((line) => CHECKBOX_OPTION_RE.test(line)));
  return (
    hasCursor &&
    bottomLines.filter((line) => NUMBERED_OPTION_RE.test(line) || HIDDEN_OPTIONS_RE.test(line)).length >= 2
  );
}

function isClaudeModelPickerScreen(viewportLines: readonly string[]): boolean {
  let lastRuleIdx = -1;
  for (let i = viewportLines.length - 1; i >= 0; i--) {
    if (CLAUDE_PICKER_RULE_RE.test(viewportLines[i]!)) {
      lastRuleIdx = i;
      break;
    }
  }
  const region = lastRuleIdx >= 0 ? viewportLines.slice(lastRuleIdx + 1) : viewportLines;
  if (region.length < 4) return false;
  if (region.some((line) => APPROVAL_PROMPT_TITLE_RE.test(line) || CLAUDE_APPROVAL_ONLY_HINT_RE.test(line))) {
    return false;
  }
  const lastLineLower = region.at(-1)!.toLowerCase();
  if (!lastLineLower.includes("esc to cancel")) return false;
  const footerText = collapseLower(region.slice(-2));
  const hasModelFooter =
    footerText.includes("enter to save") &&
    footerText.includes("esc to cancel") &&
    (footerText.includes("↑/↓ to navigate") || footerText.includes("s to use this session only"));
  if (!hasModelFooter) return false;
  const body = region.slice(0, -1);
  if (!looksLikeSelectionMenu(body)) return false;
  const hasModelHeader = body.some((line) => CLAUDE_MODEL_HEADER_RE.test(line));
  const hasSessionEffortProof =
    footerText.includes("s to use this session only") && body.some((line) => CLAUDE_MODEL_EFFORT_ROW_RE.test(line));
  return hasModelHeader || hasSessionEffortProof;
}

function isCodexModelPickerScreen(viewportLines: readonly string[]): boolean {
  let lastRuleIdx = -1;
  for (let i = viewportLines.length - 1; i >= 0; i--) {
    if (HORIZONTAL_RULE_RE.test(viewportLines[i]!)) {
      lastRuleIdx = i;
      break;
    }
  }
  const region = lastRuleIdx >= 0 ? viewportLines.slice(lastRuleIdx + 1) : viewportLines;
  if (region.length < 4) return false;
  const lastLine = region.at(-1)!;
  if (!lastLine.toLowerCase().includes("esc back")) return false;
  const tail1 = lastLine;
  const tail2 = collapseLower(region.slice(-2));
  let footerKind: "model" | "effort" | null = null;
  let footerLines = 1;
  if (CODEX_MODEL_FOOTER_RE.test(tail1)) {
    footerKind = "model";
  } else if (CODEX_EFFORT_FOOTER_RE.test(tail1)) {
    footerKind = "effort";
  } else if (CODEX_MODEL_FOOTER_RE.test(tail2)) {
    footerKind = "model";
    footerLines = 2;
  } else if (CODEX_EFFORT_FOOTER_RE.test(tail2)) {
    footerKind = "effort";
    footerLines = 2;
  }
  if (footerKind === null) return false;

  const headerRe = footerKind === "model" ? CODEX_MODEL_HEADER_RE : CODEX_EFFORT_HEADER_RE;
  let headerIdx = -1;
  for (let i = region.length - footerLines - 1; i >= 0; i--) {
    if (headerRe.test(region[i]!)) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return false;
  const pickerLines = region.slice(headerIdx);
  if (pickerLines.some((line) => APPROVAL_PROMPT_TITLE_RE.test(line) || CODEX_APPROVAL_ONLY_HINT_RE.test(line))) {
    return false;
  }
  const body = pickerLines.slice(1, pickerLines.length - footerLines);
  return looksLikeSelectionMenu(body);
}

/**
 * True when `plainScreen` positively proves that the active bottom UI is an interactive `/model`
 * or reasoning-effort picker (never an approval, workspace-trust, or `AskUserQuestion` dialog).
 * Shared by `detectScreenBlockedPrompt` (avoid false `"blocked"` cards) and `tmux/detect.ts`
 * (avoid classifying Claude `/model`'s `esc to cancel` footer as `"working"`).
 */
export function isInteractiveModelPickerScreen(kind: string, plainScreen: string): boolean {
  if (kind !== "claude" && kind !== "codex") return false;
  const viewportLines = bottomNonEmptyLines(plainScreen, 36);
  if (viewportLines.length < 4) return false;
  if (kind === "claude") return isClaudeModelPickerScreen(viewportLines);
  return isCodexModelPickerScreen(viewportLines);
}

/** True when `kind` has screen-based blocked-prompt patterns supported by {@link detectScreenBlockedPrompt}. */
export function isScreenBlockedCandidateKind(kind: string): boolean {
  return SCREEN_BLOCKED_KINDS.has(kind);
}

/**
 * True when `plainScreen` ends in a live composer box (horizontal rule, prompt row, horizontal rule)
 * followed by a recognised idle or running-turn footer (never a dialog cancel/confirm/nav footer).
 * Keeps echoed numbered lists or quoted prompt text above an active composer from tripping blocked detection.
 */
function endsInActiveComposer(kind: string, plainScreen: string): boolean {
  const promptRe = COMPOSER_PROMPT_RE[kind];
  if (!promptRe) return false;
  const lines = bottomNonEmptyLines(plainScreen, 40);
  const rules = lines.flatMap((line, i) => (COMPOSER_RULE_RE.test(line) ? [i] : []));
  const [top, bottom] = rules.slice(-2);
  if (top === undefined || bottom === undefined || bottom <= top + 1) return false;
  if (!promptRe.test(lines[top + 1]!)) return false;
  const footer = lines.slice(bottom + 1);
  if (footer.length < 1 || footer.length > MAX_COMPOSER_FOOTER_LINES) return false;
  const footerText = footer.join("\n");
  if (COMPOSER_FOOTER_EXCLUDE_RE.test(footerText)) return false;
  if (footer.some((line) => APPROVAL_PROMPT_TITLE_RE.test(line))) return false;
  if (looksLikeSelectionMenu(footer)) return false;
  return COMPOSER_FOOTER_RE.test(footerText);
}

export type ScreenBlockedRule = "blocked_prompt" | "selection_menu";

/**
 * Detect whether a plain-text (ANSI-stripped) terminal screen displays a live interactive approval,
 * workspace-trust, startup confirmation, or cursor-driven selection menu for `kind`.
 * Shared by `tmux` screen classification and `herdr-core`'s unreported-status (`!term.reported`) fallback.
 */
export function detectScreenBlockedPrompt(kind: string, plainScreen: string): ScreenBlockedRule | null {
  const bottom20Lines = bottomNonEmptyLines(plainScreen, 20);
  if (bottom20Lines.length === 0) return null;
  if (endsInActiveComposer(kind, plainScreen)) return null;
  const bottom12Lines = bottom20Lines.slice(-12);
  const bottom2 = bottom12Lines.slice(-2).join("\n").toLowerCase();
  const bottom3 = bottom12Lines.slice(-3).join("\n").toLowerCase();
  const bottom8 = bottom12Lines.slice(-8).join("\n").toLowerCase();
  const bottom12 = bottom12Lines.join("\n").toLowerCase();

  if (kind === "agy") {
    if (
      (bottom3.includes("navigate") &&
        (bottom3.includes("tab amend") || bottom3.includes("esc skip") || bottom3.includes("ctrl+r review"))) ||
      (bottom8.includes("do you trust the contents of this project?") && bottom8.includes("enter confirm")) ||
      bottom8.includes("requesting permission for:")
    ) {
      return "blocked_prompt";
    }
  } else if (kind === "claude") {
    if (
      bottom8.includes("do you want to proceed?") ||
      bottom8.includes("do you want to allow") ||
      bottom8.includes("do you trust the files in this folder?") ||
      // The trust question sits above a wrapped explanation and the option list, so look further up than bottom8.
      // Never match the bare "Enter to confirm · Esc to cancel" footer: Claude's own pickers share it.
      bottom12.includes("is this a project you created or one you trust?") ||
      isClaudeWorkspaceTrustPrompt(bottom20Lines) ||
      bottom12.includes("warning: claude code running in bypass permissions mode") ||
      (bottom8.includes("allow once") && bottom8.includes("allow always")) ||
      (bottom8.includes("1. yes") && (bottom8.includes("2. yes") || bottom8.includes("2. no")) && bottom8.includes("esc to cancel"))
    ) {
      return "blocked_prompt";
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
      return "blocked_prompt";
    }
  } else if (kind === "pi") {
    if (
      bottom8.includes("do you want to allow") ||
      (bottom2.includes("[y/n]") && bottom8.includes("confirm")) ||
      // Only the trust question itself: the "↑↓ navigate  enter select" footer is pi-tui's generic SelectList hint,
      // also shown by /model, /resume, /settings and /tree.
      bottom12.includes("trust project folder?")
    ) {
      return "blocked_prompt";
    }
  }

  // Interactive `/model` and reasoning-effort pickers are non-blocking terminal panels (handled by Close panel),
  // not tool/permission approvals; only skip the generic numbered-menu fallback when positively proven.
  if (isInteractiveModelPickerScreen(kind, plainScreen)) {
    return null;
  }
  // So is a confirmation dialog floating above the composer: no card can answer it, and Close panel needs the pane idle.
  // Every write is refused over it by the panel marker and by `detectBlockedPromptBeforeEnter`.
  if (kind === "codex" && hasCodexFloatingDialog(plainScreen)) {
    return null;
  }

  if (looksLikeSelectionMenu(bottom12Lines)) {
    return "selection_menu";
  }

  // Tall numbered menus (e.g. multi-line option descriptions) can push `❯ 1.` above `bottom12Lines`,
  // which would otherwise fall through to `esc to cancel` (`working`). Restrict to lines below the
  // last horizontal rule when one is present so scrollback above a slash panel never false-positives.
  if (TALL_MENU_NAV_FOOTER_RE.test(bottom2)) {
    const viewportLines = bottomNonEmptyLines(plainScreen, 36);
    let lastRuleIdx = -1;
    for (let i = viewportLines.length - 1; i >= 0; i--) {
      if (HORIZONTAL_RULE_RE.test(viewportLines[i]!)) { lastRuleIdx = i; break; }
    }
    const menuLines = lastRuleIdx >= 0 ? viewportLines.slice(lastRuleIdx + 1) : viewportLines;
    if (looksLikeSelectionMenu(menuLines)) {
      return "selection_menu";
    }
  }

  return null;
}

/**
 * {@link detectScreenBlockedPrompt} for the screen (plain, or styled) read between typing `typedText` and pressing Enter. The user's own
 * text in the input box is not a dialog: when the screen only trips detection with that text in the box, detection
 * runs again without it. Nothing outside the box is set aside.
 */
export function detectBlockedPromptBeforeEnter(
  kind: string,
  screen: string,
  typedText: string,
): ScreenBlockedRule | null {
  // A dialog floating above the composer takes `Enter`, but is no blocked state: the composer under it looks idle.
  // What may be one and was read without the styling to tell counts too.
  if (kind === "codex" && sightCodexDialog(screen) !== "none") return "selection_menu";
  const plainScreen = stripAnsi(screen);
  const rule = detectScreenBlockedPrompt(kind, plainScreen);
  if (rule === null) return null;
  const rest = withoutTypedDraft(plainScreen, typedText, COMPOSER_PROMPT_RE[kind]);
  return rest === null ? rule : detectScreenBlockedPrompt(kind, rest);
}

const AUTH_IN_PROGRESS_SPINNER_RE =
  /^[\u2801-\u28FF◐◓◑◒✢✳✶✻✽]\s+(?:signing\s+in|logging\s+in|authenticating|verifying(?:\s+(?:account|login|session|credentials|sign[- ]?in))?|checking\s+(?:account|login|auth|credentials|session))(?:\.{0,3}|…)?\s*$/i;

/** A sign-in that is not running on its own: a browser or code step to complete, or a failure. */
const AUTH_NEEDS_USER_RE =
  /https?:\/\/|\b(?:authorization|verification|one[- ]time|device)\s+code\b|\b(?:enter|paste)\b.*\bcode\b|\bfail(?:ed|ure)?\b|\berror\b|\bretry(?:ing)?\b|\btry\s+again\b|\bexpired\b/i;

/**
 * What a screen shows while OSC 7501 reports `state: "blocked", kind: "auth"`: `"in_progress"` for an automatic
 * credential check (e.g. Antigravity's `⣷  Signing in...`), `"prompt"` for a positively recognised input menu
 * (`Select login method:`), else `"unconfirmed"` (nothing painted yet, or something else).
 */
export type AuthScreen = "in_progress" | "prompt" | "unconfirmed";

/** True for an OSC 7501 record saying the agent is blocked on signing in. */
export function isAuthBlockedReport(report: { state?: string | null; kind?: string | null } | null | undefined): boolean {
  return report?.state?.trim().toLowerCase() === "blocked" && report.kind?.trim().toLowerCase() === "auth";
}

export function classifyAuthScreen(kind: string, plainScreen: string): AuthScreen {
  if (!plainScreen) return "unconfirmed";
  if (detectScreenBlockedPrompt(kind, plainScreen) !== null) return "prompt";
  const bottom8Lines = bottomNonEmptyLines(plainScreen, 8);
  // Only a spinner that is still the last line is live: anything printed below it has superseded it.
  if (!AUTH_IN_PROGRESS_SPINNER_RE.test(bottom8Lines.at(-1) ?? "")) return "unconfirmed";
  return bottom8Lines.some((line) => AUTH_NEEDS_USER_RE.test(line)) ? "unconfirmed" : "in_progress";
}

/**
 * True when `plainScreen` displays a recognized startup confirmation that must stay terminal-only
 * (`allowScope: "none"`, remote Allow strictly refused) yet is complete and should surface its
 * Deny/terminal-guidance card immediately without waiting for the blind-card loading debounce.
 */
export function isTerminalOnlyConfirmScreen(plainScreen: string): boolean {
  const bottom12 = bottomNonEmptyLines(plainScreen, 12).join("\n");
  return BYPASS_CONFIRM_HEADER_RE.test(bottom12) && BYPASS_CONFIRM_OPTION_OR_FOOTER_RE.test(bottom12);
}
