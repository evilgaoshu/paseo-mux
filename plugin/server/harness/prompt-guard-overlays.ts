import { BOX_SIDE_RE } from "./prompt-guard-ansi.js";
import { BOX_BOTTOM_RE, BOX_TOP_RE, HORIZONTAL_RULE_RE, stripLineCursors } from "./prompt-guard-box.js";
import type { CompletionMenuKind, ParsedInputBox } from "./prompt-guards.js";

/** Explicit completion popup footer/hint markers (including real Codex `enter/tab insert · esc close · ↑/↓ select`). */
export const COMPLETION_HINT_RE =
  /(?:\btab\s+to\s+(?:auto)?complete\b|\benter\/tab\s+insert\b|\besc\s+close\b|\bselect\s+(?:a\s+)?(?:file|command|item)\b|↑\s*\/\s*↓|↑↓)/i;

/**
 * Explicit empty-state body line shown inside a completion popup when zero candidates match
 * (e.g. real Antigravity `agy 1.5.32`: `   No matches`).
 */
const EMPTY_COMPLETION_BODY_RE = /^no\s+matches\.?$/i;

/**
 * Slash command completion candidate row, including real Claude Code alias syntax
 * (e.g. `  ❯ /usage (cost)   Show session cost…`, `  /compact   Compact conversation`, `› /status  show…`).
 */
export const SLASH_COMPLETION_ROW_RE =
  /^\s*(?:[❯›>▶]\s+)?\/[A-Za-z][A-Za-z0-9:_-]*(?:\s+\([^)\n]+\))?(?:\s{2,}\S.*|\s*)$/;

/** Cursor-highlighted slash command row used to verify Enter will execute the exact typed command (not a prefix completion). */
const HIGHLIGHTED_SLASH_ROW_RE =
  /^\s*[❯›>▶]\s+(\/[A-Za-z][A-Za-z0-9:_-]*)(?:\s+\(([^)\n]+)\))?(?:\s{2,}\S.*|\s*)$/;

/**
 * Bare column-0 prompt echo of an already-submitted slash command in transcript history
 * (e.g. `❯ /model`, `› /status`, `> /model`): no leading indentation, no parenthetical aliases,
 * and no multi-space description column.
 */
const BARE_PROMPT_SLASH_HISTORY_RE = /^[❯›>]\s+\/[A-Za-z][A-Za-z0-9:_-]*\s*$/;

/**
 * Transcript command/assistant output line immediately following an executed slash command
 * (`  ⎿  ...`, `• ...`, `● ...`, `⏺ ...`). Never appears inside a completion popup below a candidate row.
 */
const TRANSCRIPT_OUTPUT_FOLLOW_RE = /^(?:\s*⎿(?:\s|$)|\s*[•●⏺]\s+)/;

/**
 * A parenthetical after a highlighted slash command is read as aliases only when it is wholly a
 * comma-separated list of command names (`(cost)`, `(reset, new)`, `(/q)`); anything else such as
 * `(current: opus)` or `(runs the tests)` is a label, not an alias, and grants nothing.
 */
const SLASH_ALIAS_TOKEN_SRC = String.raw`\/?[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*`;
const SLASH_ALIAS_LIST_RE = new RegExp(String.raw`^\s*${SLASH_ALIAS_TOKEN_SRC}(?:\s*,\s*${SLASH_ALIAS_TOKEN_SRC})*\s*$`);
/** Source/status tags Claude Code and others render in parentheses next to a command name; never aliases. */
const SLASH_LABEL_WORDS = new Set(["user", "project", "local", "mcp", "plugin", "builtin", "beta", "experimental", "deprecated", "removed"]);

/** Real Claude Code `@file` completion row rendered above the input box (`    + path/to/file.ts`). */
const CLAUDE_FILE_PLUS_ROW_RE = /^\s*(?:[❯›>▶]\s+)?\+\s+(\S.*)$/;

/** Selection cursor on a completion candidate row (strictly excludes `>>` mode banners). */
export const COMPLETION_CURSOR_ROW_RE = /^\s*(?:[❯›▶]\s+|>(?!>)\s+)\S/;
const HIGHLIGHTED_ROW_BODY_RE = /^\s*(?:[❯›▶]\s+|>(?!>)\s+)(\S.*)$/;
/** Single non-whitespace argument token (no spaces, parens, quotes, or ellipsis). */
const HIGHLIGHTED_ARG_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const TRAILING_ELLIPSIS_RE = /(?:\.{2,}|…)$/;
const NUMBERED_ROW_PREFIX_RE = /^\d+[.)]\s/;
/** Distinguish structured arg identifiers (`claude-sonnet-5-5`, `google/gemini-4`) from plain label words (`Default`). */
const STRUCTURED_ID_CHAR_RE = /[-/:0-9]/;

function isValidArgToken(token: string): boolean {
  return HIGHLIGHTED_ARG_TOKEN_RE.test(token) && !TRAILING_ELLIPSIS_RE.test(token);
}

/** File path or `@` mention candidate token (relative path, filename with extension, dotfile, or `@mention`). */
const FILE_OR_MENTION_TOKEN_RE =
  /^(?:@[A-Za-z0-9._/-]*|\.\.?\/[^\s]+|[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]*|[A-Za-z0-9_-]+\.[A-Za-z0-9._-]+|\.[A-Za-z0-9_-]+(?:\/[A-Za-z0-9._/-]*)?|Makefile|Dockerfile|LICENSE|README)$/i;

/** A single-column or description-annotated file/mention completion row. */
export function isFileOrMentionCandidateLine(line: string): boolean {
  const withoutCursor = line.replace(/^\s*(?:[❯›▶]\s+|>(?!>)\s+)/, "").trim();
  if (!withoutCursor) return false;
  // Split off optional right-aligned description/hint separated by 2+ spaces (e.g. `README.md   (tab to autocomplete)`).
  const firstCol = withoutCursor.split(/\s{2,}/)[0]!.trim();
  if (!firstCol || firstCol.includes(" ")) return false;
  return FILE_OR_MENTION_TOKEN_RE.test(firstCol);
}

/** Real Claude Code `+ foo.txt` / `+ path/to/file.md` completion row. */
function isClaudeFilePlusRow(line: string): boolean {
  const match = line.match(CLAUDE_FILE_PLUS_ROW_RE);
  if (!match) return false;
  return isFileOrMentionCandidateLine(match[1]!);
}

export interface FooterMatcher {
  isExplicitFooter: (line: string) => boolean;
  isStatusBar: (line: string) => boolean;
}

export interface DetectedOverlay {
  kind: CompletionMenuKind;
  /** Lowercased commands matched by the uniquely cursor-highlighted slash row (empty if none or ambiguous). */
  highlightedSlashCommands?: readonly string[];
  /** Lowercased exact argument token(s) matched by a uniquely cursor-highlighted slash-argument row. */
  highlightedArgTokens?: readonly string[];
}

/**
 * Extract the exact slash command(s) accepted by a uniquely cursor-highlighted slash row in a popup
 * (e.g. `❯ /usage (cost)` -> `["/usage", "/cost"]`; `› /status` -> `["/status"]`).
 * Returns `[]` if zero or multiple cursor-highlighted slash rows are visible (fail-closed).
 */
export function extractHighlightedSlashCommands(lines: readonly string[]): string[] {
  let matched: string[] | null = null;
  for (const line of lines) {
    const m = line.match(HIGHLIGHTED_SLASH_ROW_RE);
    if (!m) continue;
    if (matched !== null) {
      // Multiple cursor rows -> ambiguous highlight; fail closed.
      return [];
    }
    const cmds = [m[1]!.toLowerCase()];
    if (m[2] && SLASH_ALIAS_LIST_RE.test(m[2])) {
      for (const rawAlias of m[2].split(",")) {
        const alias = rawAlias.trim().replace(/^\//, "").toLowerCase();
        if (!SLASH_LABEL_WORDS.has(alias)) cmds.push(`/${alias}`);
      }
    }
    matched = cmds;
  }
  return matched ?? [];
}

/**
 * Extract the exact argument token(s) accepted by a uniquely cursor-highlighted slash-argument row
 * (e.g. `> Gemini 4 Neon (High)  gemini-4-neon-high` -> `["gemini-4-neon-high"]`,
 * `> high  Deeper reasoning` -> `["high"]`, `> high` -> `["high"]`).
 * Returns `[]` if zero or multiple cursor rows are visible, or the row is a `/cmd` row, `+` file row,
 * numbered option, truncated (`…`/`...`), or > 2 columns (fail-closed).
 */
export function extractHighlightedArgTokens(lines: readonly string[]): string[] {
  let matched: string[] | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || COMPLETION_HINT_RE.test(trimmed)) continue;
    const m = line.match(HIGHLIGHTED_ROW_BODY_RE);
    if (!m) continue;
    if (matched !== null) {
      return [];
    }
    const body = m[1]!.trim();
    if (body.startsWith("/") || body.startsWith("+ ") || NUMBERED_ROW_PREFIX_RE.test(body)) {
      matched = [];
      continue;
    }
    const cols = body
      .split(/\s{2,}/)
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    if (cols.length === 1) {
      matched = isValidArgToken(cols[0]!) ? [cols[0]!.toLowerCase()] : [];
    } else if (cols.length === 2) {
      const tokens: string[] = [];
      if (isValidArgToken(cols[0]!)) tokens.push(cols[0]!.toLowerCase());
      // Column 2 is accepted only when it is a structured identifier (e.g. `gemini-4-neon-high`,
      // `google/gemini-4`), never a plain alpha status/label word like `Default` or `Recommended`.
      if (isValidArgToken(cols[1]!) && STRUCTURED_ID_CHAR_RE.test(cols[1]!)) {
        const c1 = cols[1]!.toLowerCase();
        if (!tokens.includes(c1)) tokens.push(c1);
      }
      matched = tokens;
    } else {
      matched = [];
    }
  }
  return matched ?? [];
}

export function buildSlashOverlay(lines: readonly string[]): DetectedOverlay {
  const highlightedSlashCommands = extractHighlightedSlashCommands(lines);
  const highlightedArgTokens = highlightedSlashCommands.length === 0 ? extractHighlightedArgTokens(lines) : [];
  return {
    kind: "slash",
    ...(highlightedSlashCommands.length > 0 ? { highlightedSlashCommands } : {}),
    ...(highlightedArgTokens.length > 0 ? { highlightedArgTokens } : {}),
  };
}

/**
 * Detect whether the non-empty lines below an input box represent a completion overlay
 * rather than normal status/shortcut footer lines.
 */
export function detectCompletionOverlayBelow(
  belowLines: readonly string[],
  boxText: string,
  footer: FooterMatcher,
): DetectedOverlay | null {
  const nonEmpty = belowLines.map((l) => stripLineCursors(l)).filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return null;

  const hasAtTrigger = /(?:^|[\s([{"'])@/.test(boxText);
  const hasSlashTrigger = boxText.trimStart().startsWith("/");

  let slashRows = 0;
  let fileRows = 0;
  let cursorRows = 0;
  let candidateRows = 0;
  let noMatchesRows = 0;
  let otherBodyRows = 0;
  let hasHint = false;

  for (const line of nonEmpty) {
    const trimmed = line.trim();
    if (COMPLETION_HINT_RE.test(trimmed)) {
      hasHint = true;
      continue;
    }
    if (footer.isExplicitFooter(trimmed)) continue;
    if (COMPLETION_CURSOR_ROW_RE.test(line)) {
      cursorRows++;
      candidateRows++;
      if (SLASH_COMPLETION_ROW_RE.test(line)) {
        slashRows++;
      } else if (isFileOrMentionCandidateLine(line) || isClaudeFilePlusRow(line)) {
        fileRows++;
      }
      continue;
    }
    if (footer.isStatusBar(trimmed)) continue;
    if (SLASH_COMPLETION_ROW_RE.test(line)) {
      slashRows++;
      candidateRows++;
      continue;
    }
    if (isClaudeFilePlusRow(line) || isFileOrMentionCandidateLine(line)) {
      fileRows++;
      candidateRows++;
      continue;
    }
    if (hasSlashTrigger && /^\/[A-Za-z0-9:_-]+/.test(trimmed)) {
      slashRows++;
      candidateRows++;
      continue;
    }
    if (EMPTY_COMPLETION_BODY_RE.test(trimmed)) {
      noMatchesRows++;
      continue;
    }
    otherBodyRows++;
  }

  // With an EMPTY box there is no `/` or `@` trigger that could have opened a menu, so a lone `/word`,
  // cursor or hint row (e.g. a wrapped Claude footer `/effort`) is not evidence of one. Require a
  // multi-row candidate list that is highlighted, hinted, or several rows of one candidate kind.
  // Boxes with text keep the per-trigger rules below (fail-closed).
  if (
    boxText.trim() === "" &&
    !(candidateRows >= 2 && (hasHint || cursorRows >= 1 || slashRows >= 2 || fileRows >= 2))
  ) {
    return null;
  }

  // A popup whose body is exclusively `No matches` (zero candidate rows and no other body lines)
  // cannot substitute the typed text on Enter. Any candidate or unrecognised body line still fails closed.
  if (candidateRows === 0 && noMatchesRows > 0 && otherBodyRows === 0) {
    return null;
  }

  if (fileRows > 0 && (hasAtTrigger || fileRows >= 2 || cursorRows > 0 || hasHint)) {
    return { kind: "mention" };
  }
  if (slashRows > 0) {
    return buildSlashOverlay(nonEmpty);
  }
  if (cursorRows > 0 || hasHint) {
    const kind = hasAtTrigger ? "mention" : hasSlashTrigger ? "slash" : "other";
    if (kind === "slash") {
      return buildSlashOverlay(nonEmpty);
    }
    return { kind };
  }
  return null;
}

/**
 * Detect a completion popup rendered directly above the input box.
 * Real Claude Code 2.1.x (`+ foo.txt`, `❯ /usage (cost)`), real Codex 0.174.x (`› /status`,
 * `file.md ... File` + `enter/tab insert · esc close`), and Antigravity floating popups all render
 * directly above the top rule/border of the input box.
 *
 * Requires strong completion signals so normal assistant output or status banners above an idle box
 * are never misclassified as an open popup.
 */
export function detectCompletionOverlayAbove(
  lines: readonly string[],
  topIdx: number,
  boxText: string,
  footer?: FooterMatcher,
): DetectedOverlay | null {
  const rawAbove: string[] = [];
  let cursor = topIdx - 1;
  let insidePopupBox = false;
  if (cursor >= 0 && BOX_BOTTOM_RE.test(lines[cursor]!)) {
    insidePopupBox = true;
    cursor--;
  }
  for (let steps = 0; cursor >= 0 && steps < 16; cursor--, steps++) {
    const line = lines[cursor]!;
    if (insidePopupBox) {
      if (BOX_TOP_RE.test(line)) break;
      const side = line.match(BOX_SIDE_RE);
      if (!side) break;
      if (side[1]!.trim().length > 0) rawAbove.unshift(stripLineCursors(side[1]!));
      continue;
    }
    if (line.trim() === "" || HORIZONTAL_RULE_RE.test(line) || BOX_TOP_RE.test(line) || BOX_BOTTOM_RE.test(line)) {
      break;
    }
    rawAbove.unshift(stripLineCursors(line));
  }
  if (rawAbove.length === 0) return null;

  const hasAtTrigger = /(?:^|[\s([{"'])@/.test(boxText);
  const hasSlashTrigger = boxText.trimStart().startsWith("/");

  let slashRows = 0;
  let fileRows = 0;
  let plusFileRows = 0;
  let cursorRows = 0;
  let noMatchesRows = 0;
  let otherBodyRows = 0;
  let hasHint = false;

  const overlayLines: string[] = [];

  for (let i = 0; i < rawAbove.length; i++) {
    const line = rawAbove[i]!;
    const trimmed = line.trim();
    if (COMPLETION_HINT_RE.test(trimmed)) {
      hasHint = true;
      overlayLines.push(line);
      continue;
    }
    // A bare column-0 `❯ /cmd` echo is transcript history, not a menu row (Claude menu rows are indented and
    // carry a description). Skip it when `⎿`/`•` output follows, or when the box text is not a `/` command
    // (a status line can bridge it to the top rule). With a `/` trigger and no output marker it still counts.
    if (
      !insidePopupBox &&
      BARE_PROMPT_SLASH_HISTORY_RE.test(line) &&
      ((i + 1 < rawAbove.length && TRANSCRIPT_OUTPUT_FOLLOW_RE.test(rawAbove[i + 1]!)) ||
        (!hasSlashTrigger && boxText.trim() !== ""))
    ) {
      otherBodyRows++;
      continue;
    }
    overlayLines.push(line);
    if (SLASH_COMPLETION_ROW_RE.test(line)) {
      slashRows++;
      if (COMPLETION_CURSOR_ROW_RE.test(line)) cursorRows++;
      continue;
    }
    if (footer && (footer.isExplicitFooter(trimmed) || footer.isStatusBar(trimmed))) {
      continue;
    }
    let matchedCandidate = false;
    if (isClaudeFilePlusRow(line)) {
      plusFileRows++;
      fileRows++;
      matchedCandidate = true;
    } else if (isFileOrMentionCandidateLine(line)) {
      fileRows++;
      matchedCandidate = true;
    }
    if (COMPLETION_CURSOR_ROW_RE.test(line)) {
      cursorRows++;
      matchedCandidate = true;
    }
    if (matchedCandidate) continue;
    if (EMPTY_COMPLETION_BODY_RE.test(trimmed)) {
      noMatchesRows++;
      continue;
    }
    otherBodyRows++;
  }

  // Above the box is normally assistant output, so with an empty box (no trigger) require a multi-row
  // candidate list that is visibly a popup: highlighted, hinted, or framed in its own box. A plain list
  // of commands or files in the transcript, or a stray `> quote` line, is not one.
  if (
    boxText.trim() === "" &&
    !(slashRows + fileRows >= 2 && (hasHint || cursorRows >= 1 || insidePopupBox))
  ) {
    return null;
  }

  // Mirror `detectCompletionOverlayBelow`: an empty `No matches` popup with zero candidate rows and no
  // other body rows cannot substitute the typed text on Enter.
  if (slashRows === 0 && fileRows === 0 && cursorRows === 0 && noMatchesRows > 0 && otherBodyRows === 0) {
    return null;
  }

  const slashOverlay = (): DetectedOverlay => buildSlashOverlay(overlayLines);

  if (hasHint) {
    if (fileRows > 0 || hasAtTrigger) return { kind: "mention" };
    if (slashRows > 0 || hasSlashTrigger) return slashOverlay();
    return { kind: "other" };
  }
  // Real Claude `@foo` renders `    + foo.txt` rows directly above the input rule.
  if (plusFileRows >= 2 || (plusFileRows >= 1 && (hasAtTrigger || cursorRows >= 1))) {
    return { kind: "mention" };
  }
  // Real Claude Code also opens a mid-text menu (`x /keyb` -> `  ❯ /keybindings …`) once a row is highlighted
  // and Enter then accepts that row instead of submitting, so a highlighted slash row stays a menu even when
  // the box text does not start with `/`. Bare column-0 history echoes are excluded in the loop above.
  if (slashRows >= 2 || (slashRows >= 1 && (hasSlashTrigger || cursorRows >= 1 || insidePopupBox))) {
    return slashOverlay();
  }
  if (fileRows >= 2 && (hasAtTrigger || cursorRows >= 1 || insidePopupBox)) {
    return { kind: "mention" };
  }
  if (fileRows >= 1 && hasAtTrigger && (cursorRows >= 1 || insidePopupBox || rawAbove.length === fileRows)) {
    return { kind: "mention" };
  }
  if (cursorRows >= 1 && rawAbove.length >= 2 && (fileRows >= 1 || slashRows >= 1 || insidePopupBox)) {
    return fileRows >= 1 ? { kind: "mention" } : slashOverlay();
  }
  return null;
}

export function formatCompletionMenu(text: string, overlay: DetectedOverlay): ParsedInputBox {
  return {
    kind: "completion_menu",
    text,
    menuKind: overlay.kind,
    ...(overlay.highlightedSlashCommands?.length
      ? { highlightedSlashCommands: overlay.highlightedSlashCommands }
      : {}),
    ...(overlay.highlightedArgTokens?.length
      ? { highlightedArgTokens: overlay.highlightedArgTokens }
      : {}),
  };
}
