import { HORIZONTAL_RULE_RE } from "./approval-anchor.js";

const NUMBERED_OPTION_RE = /^(?:[❯›>▶➤→]\s*)?\d+[.)]\s+\S/;
const CURSOR_ON_NUMBERED_OPTION_RE = /^[❯›>▶➤→]\s*\d+[.)]\s+\S/;
const TALL_MENU_NAV_FOOTER_RE = /↑\/↓\s+to\s+navigate\b.*\besc\s+to\s+cancel\b/i;
const BYPASS_CONFIRM_HEADER_RE = /\brunning in bypass permissions mode\b/i;
const BYPASS_CONFIRM_OPTION_OR_FOOTER_RE = /\b(?:no,\s*exit|yes,\s*i accept|enter to confirm)\b/i;
const CLAUDE_TRUST_CURSOR_OPTION_RE = /^❯\s*(?:\d+[.)]\s*)?(?:no,\s*exit|yes,\s*i\s+trust\b)/i;

const SCREEN_BLOCKED_KINDS = new Set(["agy", "claude", "codex", "pi"]);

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
  return (
    bottomLines.some((line) => CURSOR_ON_NUMBERED_OPTION_RE.test(line)) &&
    bottomLines.filter((line) => NUMBERED_OPTION_RE.test(line)).length >= 2
  );
}

/** True when `kind` has screen-based blocked-prompt patterns supported by {@link detectScreenBlockedPrompt}. */
export function isScreenBlockedCandidateKind(kind: string): boolean {
  return SCREEN_BLOCKED_KINDS.has(kind);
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
  const bottom12Lines = bottom20Lines.slice(-12);
  const bottom2 = bottom12Lines.slice(-2).join("\n").toLowerCase();
  const bottom8 = bottom12Lines.slice(-8).join("\n").toLowerCase();
  const bottom12 = bottom12Lines.join("\n").toLowerCase();

  if (kind === "agy") {
    if (
      (bottom2.includes("navigate") && (bottom2.includes("tab amend") || bottom2.includes("esc skip"))) ||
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
 * True when `plainScreen` displays a recognized startup confirmation that must stay terminal-only
 * (`allowScope: "none"`, remote Allow strictly refused) yet is complete and should surface its
 * Deny/terminal-guidance card immediately without waiting for the blind-card loading debounce.
 */
export function isTerminalOnlyConfirmScreen(plainScreen: string): boolean {
  const bottom12 = bottomNonEmptyLines(plainScreen, 12).join("\n");
  return BYPASS_CONFIRM_HEADER_RE.test(bottom12) && BYPASS_CONFIRM_OPTION_OR_FOOTER_RE.test(bottom12);
}
