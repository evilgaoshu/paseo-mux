import { stripAnsi } from "../backend/shell-quote.js";
import { locatePanelChange, type PanelChange } from "./panel-change.js";

const COMPOSER_RULE_RE = /^[─━═]{12,}$/;
const MAX_COMPOSER_FOOTER_LINES = 6;
const MAX_COMPOSER_BODY_LINES = 12;
const MAX_POPUP_SCAN_LINES = 18;

/** Codex `/status` panel header (`  >_ Session status   v0.179.0`), tab bar, and footer. */
const CODEX_STATUS_HEADER_RE = /^\s*>_\s+Session status(?:\s+v\d+\.\d+\.\d+.*)?$/;
const CODEX_STATUS_TABS_RE = /^\s*Overview\s+Configuration\s+Session\s*$/;
const CODEX_STATUS_FOOTER_RE = /^\s*←\/→\s+tabs\s*·.*\besc\s+close\b/i;

/** Claude Code composer slash/mention triggers (NBSP normalized to space). */
const CLAUDE_SLASH_TRIGGER_RE = /^\s*❯\s+\//;
const CLAUDE_MENTION_TRIGGER_RE = /^\s*❯\s+.*(?:^|[\s([{"'])@/;

/** Indented Claude slash autocomplete candidate rows rendered directly above the top composer rule. */
const CLAUDE_HIGHLIGHTED_SLASH_ROW_RE =
  /^\s+❯\s+\/[A-Za-z][A-Za-z0-9:_-]*(?:\s+\([^)\n]+\))?(?:\s{2,}\S.*|\s*)$/;
const CLAUDE_SLASH_ROW_RE =
  /^\s{2,}(?:❯\s+)?\/[A-Za-z][A-Za-z0-9:_-]*(?:\s+\([^)\n]+\))?(?:\s{2,}\S.*|\s*)$/;
/** Indented Claude slash argument hint rows (e.g. `  default   Use the default model…`). */
const CLAUDE_ARG_HINT_ROW_RE = /^\s{2,}[A-Za-z0-9][A-Za-z0-9._:/-]*\s{2,}\S/;
/** Indented Claude `@file` mention rows (e.g. `    + src/app.ts`). */
const CLAUDE_MENTION_ROW_RE = /^\s+(?:❯\s+)?\+\s+\S/;
/** Deeply indented wrapped description continuation line inside a narrow autocomplete popup. */
const POPUP_WRAP_CONTINUATION_RE = /^\s{4,}\S/;
/** Right-aligned Claude effort status line rendered above the composer when no autocomplete popup is open. */
const CLAUDE_EFFORT_STATUS_LINE_RE = /^\s+[○◔◐◑◕●◉]\s+\S.*·\s*\/effort\b/i;

function isPopupWrapContinuation(line: string): boolean {
  return POPUP_WRAP_CONTINUATION_RE.test(line) && !CLAUDE_EFFORT_STATUS_LINE_RE.test(line);
}

/** Codex slash autocomplete candidate rows rendered directly above the composer. */
const CODEX_HIGHLIGHTED_SLASH_ROW_RE =
  /^\s*›\s+\/[A-Za-z][A-Za-z0-9:_-]*(?:\s+\([^)\n]+\))?(?:\s{2,}\S.*|\s*)$/;
const CODEX_SLASH_ROW_RE =
  /^\s*(?:›\s+)?\/[A-Za-z][A-Za-z0-9:_-]*(?:\s+\([^)\n]+\))?(?:\s{2,}\S.*|\s*)$/;
const CODEX_SLASH_COMPOSER_RE = /^\s*›\s+\//;

function normalizedLines(screen: string): string[] {
  return stripAnsi(screen)
    .replace(/\u00a0/g, " ")
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => line.trimEnd());
}

function trimTrailingBlankLines(lines: readonly string[]): readonly string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  return lines.slice(0, end);
}

function wasAboveVisible(before: readonly string[], above: readonly string[]): PanelChange {
  const trimmed = trimTrailingBlankLines(above);
  if (!trimmed.some((line) => line !== "")) return "unknown";
  const visible = before.some((_, start) => trimmed.every((line, offset) => before[start + offset] === line));
  return visible ? "inside" : "outside";
}

/**
 * Positive recognition for Codex's ruleless `/status` panel (`>_ Session status`, `Overview Configuration Session`,
 * `←/→ tabs · … esc close`). Returns the header line index so rows strictly above it can be compared against the
 * previous sample, or `null` when `lines` does not positively match the panel.
 */
function findCodexStatusPanelTop(lines: readonly string[]): number | null {
  let footerIdx = lines.length - 1;
  while (footerIdx >= 0 && lines[footerIdx] === "") footerIdx--;
  if (footerIdx < 2 || !CODEX_STATUS_FOOTER_RE.test(lines[footerIdx]!)) return null;

  let headerIdx = -1;
  for (let i = footerIdx - 1; i >= 0; i--) {
    if (CODEX_STATUS_HEADER_RE.test(lines[i]!)) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return null;

  const tabScanEnd = Math.min(footerIdx, headerIdx + 5);
  for (let i = headerIdx + 1; i < tabScanEnd; i++) {
    if (CODEX_STATUS_TABS_RE.test(lines[i]!)) {
      return headerIdx;
    }
  }
  return null;
}

/**
 * Positive recognition for Claude Code's open slash/mention completion popup above its bordered composer.
 * Returns the top line index of the popup block, or `null` when no completion popup is open.
 */
function findClaudeCompletionPopupTop(lines: readonly string[]): number | null {
  let footerNonEmpty = 0;
  let bottomRuleIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "") continue;
    if (COMPOSER_RULE_RE.test(trimmed)) {
      if (footerNonEmpty >= 1 && footerNonEmpty <= MAX_COMPOSER_FOOTER_LINES) {
        bottomRuleIdx = i;
      }
      break;
    }
    footerNonEmpty++;
    if (footerNonEmpty > MAX_COMPOSER_FOOTER_LINES) return null;
  }
  if (bottomRuleIdx < 2) return null;

  let topRuleIdx = -1;
  const minTopRule = Math.max(0, bottomRuleIdx - MAX_COMPOSER_BODY_LINES);
  for (let i = bottomRuleIdx - 1; i >= minTopRule; i--) {
    if (COMPOSER_RULE_RE.test(lines[i]!.trim())) {
      topRuleIdx = i;
      break;
    }
  }
  if (topRuleIdx < 1) return null;

  const body = lines.slice(topRuleIdx + 1, bottomRuleIdx);
  const hasSlash = body.some((line) => CLAUDE_SLASH_TRIGGER_RE.test(line));
  const hasMention = body.some((line) => CLAUDE_MENTION_TRIGGER_RE.test(line));
  if (!hasSlash && !hasMention) return null;

  const floor = Math.max(0, topRuleIdx - MAX_POPUP_SCAN_LINES);
  if (hasSlash) {
    let hasHighlightedSlash = false;
    let topSlashIdx = -1;
    let argHintCount = 0;
    let topArgHintIdx = -1;
    for (let i = topRuleIdx - 1; i >= floor; i--) {
      const line = lines[i]!;
      if (line.trim() === "") break;
      if (CLAUDE_HIGHLIGHTED_SLASH_ROW_RE.test(line)) {
        hasHighlightedSlash = true;
        topSlashIdx = i;
      } else if (CLAUDE_SLASH_ROW_RE.test(line)) {
        topSlashIdx = i;
      } else if (CLAUDE_ARG_HINT_ROW_RE.test(line)) {
        argHintCount++;
        topArgHintIdx = i;
      } else if (!isPopupWrapContinuation(line)) {
        break;
      }
    }
    if (hasHighlightedSlash && topSlashIdx >= 0) return topSlashIdx;
    if (argHintCount >= 2 && topArgHintIdx >= 0) return topArgHintIdx;
  }

  if (hasMention) {
    let topMentionIdx = -1;
    for (let i = topRuleIdx - 1; i >= floor; i--) {
      const line = lines[i]!;
      if (!CLAUDE_MENTION_ROW_RE.test(line)) break;
      topMentionIdx = i;
    }
    if (topMentionIdx >= 0) return topMentionIdx;
  }

  return null;
}

/**
 * Positive recognition for Codex's open slash completion popup directly above its composer.
 * Returns the top line index of the popup block, or `null` when no slash popup is open.
 */
function findCodexCompletionPopupTop(lines: readonly string[]): number | null {
  let nonEmptySeen = 0;
  let composerIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    nonEmptySeen++;
    if (CODEX_SLASH_COMPOSER_RE.test(line)) {
      composerIdx = i;
      break;
    }
    if (nonEmptySeen >= 5) return null;
  }
  if (composerIdx < 1) return null;

  let scanStart = composerIdx - 1;
  if (scanStart >= 0 && COMPOSER_RULE_RE.test(lines[scanStart]!.trim())) {
    scanStart--;
  } else if (scanStart >= 0 && lines[scanStart]!.trim() === "") {
    // Older unbordered Codex composers leave one blank line between the popup and `› /`.
    scanStart--;
  }

  let hasHighlightedSlash = false;
  let topSlashIdx = -1;
  const floor = Math.max(0, scanStart - MAX_POPUP_SCAN_LINES);
  for (let i = scanStart; i >= floor; i--) {
    const line = lines[i]!;
    if (line.trim() === "") break;
    if (CODEX_HIGHLIGHTED_SLASH_ROW_RE.test(line)) {
      hasHighlightedSlash = true;
      topSlashIdx = i;
    } else if (CODEX_SLASH_ROW_RE.test(line)) {
      topSlashIdx = i;
    } else if (!POPUP_WRAP_CONTINUATION_RE.test(line)) {
      break;
    }
  }
  return hasHighlightedSlash && topSlashIdx >= 0 ? topSlashIdx : null;
}

function findCompletionPopupTop(kind: string, lines: readonly string[]): number | null {
  if (kind === "claude") return findClaudeCompletionPopupTop(lines);
  if (kind === "codex") return findCodexCompletionPopupTop(lines);
  return null;
}

/**
 * True when `plainScreen` positively shows an open composer autocomplete popup (e.g. Claude/Codex `/`
 * or Claude `@` popup) that can hide the spinner and `esc to interrupt` during a running turn.
 */
export function hasOpenCompletionPopup(kind: string, plainScreen: string): boolean {
  if (kind !== "claude" && kind !== "codex") return false;
  return findCompletionPopupTop(kind, normalizedLines(plainScreen)) !== null;
}

/**
 * Locate whether a screen change stayed inside a recognised panel or completion popup on an idle pane.
 * Extends {@link locatePanelChange} with positive recognition for:
 * - Codex's ruleless `/status` panel (`>_ Session status` + tab bar + `←/→ tabs · … esc close`),
 *   checked before generic rule matching so stray scrollback rules cannot mask streaming above `/status`.
 * - Open Claude/Codex completion popups so typing `/` on an idle pane stays `idle` without hiding
 *   outside streaming.
 */
export function locateTmuxPanelChange(kind: string, previous: string, current: string): PanelChange {
  const before = normalizedLines(previous);
  const lines = normalizedLines(current);

  if (kind === "codex") {
    const statusTop = findCodexStatusPanelTop(lines);
    if (statusTop !== null) {
      return wasAboveVisible(before, lines.slice(0, statusTop));
    }
  }

  const popupTop = findCompletionPopupTop(kind, lines);
  if (popupTop !== null) {
    return wasAboveVisible(before, lines.slice(0, popupTop));
  }

  return locatePanelChange(previous, current);
}
