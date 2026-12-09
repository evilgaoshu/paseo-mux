import { stripAnsi } from "../backend/shell-quote.js";

export type GuardedPromptHarnessId = "claude" | "codex" | "agy";

export type ParsedInputBox =
  | { kind: "empty" }
  | { kind: "draft"; text: string }
  | { kind: "bash_mode"; text: string }
  | { kind: "completion_menu"; text: string }
  | { kind: "unknown" };

export type PastedInputFailureReason =
  | "completion_menu"
  | "bash_mode"
  | "mismatch"
  | "unrecognised";

export type PastedInputCheck =
  | { ok: true }
  | { ok: false; reason: PastedInputFailureReason; detail?: string };

export type LexicalHazard =
  | { kind: "trailing_mention"; token: string }
  | { kind: "leading_bang"; token: "!" };

export type WrittenNotSubmittedReason =
  | PastedInputFailureReason
  | "screen_changed"
  | "process_changed"
  | "unavailable";

// ---------------------------------------------------------------------------
// Shared structural & normalization patterns
// ---------------------------------------------------------------------------

const TAIL_WINDOW_LINES = 40;
const MAX_BOX_HEIGHT = 20;
const MAX_BELOW_BOX_LINES = 20;

const HORIZONTAL_RULE_RE = /^\s*[─━═]{8,}\s*$/;
const BOX_TOP_RE = /^\s*[╭┌][─━═]{6,}[╮┐]\s*$/;
const BOX_BOTTOM_RE = /^\s*[╰└][─━═]{6,}[╯┘]\s*$/;
const BOX_SIDE_RE = /^\s*[│┃](.*)[│┃]\s*$/;

const LEADING_BLOCK_CURSOR_RE = /^[█▏▎▍▌▋▊▉]+/;
const TRAILING_BLOCK_CURSOR_RE = /[█▏▎▍▌▋▊▉]+$/;
const CURSOR_ONLY_RE = /^[█▏▎▍▌▋▊▉\s]*$/;

/** Matches approval / permission / workspace-trust dialog questions (aligned with `tui-approvals.ts`). */
const APPROVAL_QUESTION_RE =
  /(?:do you want to [^?\n]+\?|would you like to [^?\n]+\?|allow [^?\n]+\?|requesting permission[^\n]*|(?:do you )?trust [^?\n]+\?)/i;
const APPROVAL_FOOTER_RE =
  /(?:esc\s+to\s+cancel|press\s+enter\s+to\s+confirm|enter\s+(?:to\s+)?confirm|tab\s+(?:to\s+)?amend|esc\s+(?:to\s+)?skip)/i;
const NUMBERED_OPTION_RE = /^\s*(?:[❯›>▶➤]\s*)?\d+[.)]\s+\S/;
const CURSOR_ON_NUMBERED_OPTION_RE = /^\s*[❯›>▶➤]\s*\d+[.)]\s+\S/;

/** Explicit completion popup footer/hint markers. */
const COMPLETION_HINT_RE =
  /(?:\btab\s+to\s+(?:auto)?complete\b|\bselect\s+(?:a\s+)?(?:file|command|item)\b|↑\s*\/\s*↓|↑↓)/i;

/** Slash command completion candidate row (e.g. `  /compact   Compact conversation`, `❯ /help  Show help`). */
const SLASH_COMPLETION_ROW_RE = /^\s*(?:[❯›>▶]\s+)?\/[A-Za-z][A-Za-z0-9:_-]*(?:\s{2,}\S.*|\s*)$/;

/** Selection cursor on a completion candidate row (strictly excludes `>>` mode banners). */
const COMPLETION_CURSOR_ROW_RE = /^\s*(?:[❯›▶]\s+|>(?!>)\s+)\S/;

/** File path or `@` mention candidate token (relative path, filename with extension, dotfile, or `@mention`). */
const FILE_OR_MENTION_TOKEN_RE =
  /^(?:@[A-Za-z0-9._/-]*|\.\.?\/[^\s]+|[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]*|[A-Za-z0-9_-]+\.[A-Za-z0-9._-]+|\.[A-Za-z0-9_-]+(?:\/[A-Za-z0-9._/-]*)?|Makefile|Dockerfile|LICENSE|README)$/i;

/** A single-column or description-annotated file/mention completion row. */
function isFileOrMentionCandidateLine(line: string): boolean {
  const withoutCursor = line.replace(/^\s*(?:[❯›▶]\s+|>(?!>)\s+)/, "").trim();
  if (!withoutCursor) return false;
  // Split off optional right-aligned description/hint separated by 2+ spaces (e.g. `README.md   (tab to autocomplete)`).
  const firstCol = withoutCursor.split(/\s{2,}/)[0]!.trim();
  if (!firstCol || firstCol.includes(" ")) return false;
  return FILE_OR_MENTION_TOKEN_RE.test(firstCol);
}

/** Trailing `@mention` lexical hazard (excludes email addresses like `user@example.com`). */
const TRAILING_MENTION_RE = /(?:^|[\s([{"'])(@[A-Za-z0-9._/-]*)$/;

/** Claude Code collapsed multi-line paste badge. */
const CLAUDE_PASTED_BADGE_RE = /^\[Pasted text #\d+ \+\d+ lines?\]$/;
const CLAUDE_TRAILING_PASTED_BADGE_RE = /(?:^|\s)\[Pasted text #\d+ \+\d+ lines?\]$/;

// ---------------------------------------------------------------------------
// Per-harness prompt, placeholder, and footer patterns
// ---------------------------------------------------------------------------

const CLAUDE_PROMPT_LINE_RE = /^\s*(❯|>(?!>)|!)(.*)$/;
const CLAUDE_PLACEHOLDER_RE = /^Try\s+(?:"[^"\n]+"|“[^”\n]+”)$/;
const CLAUDE_EXPLICIT_FOOTER_RE =
  /^(?:[⏵⏸◯✓✗⚠!]\s*|>>\s*)?(?:\?\s*for\s+shortcuts\b|.*(?:accept edits|plan mode|bypass permissions|shift\+tab\s+to\s+cycle|ctrl\+[a-z]\b|esc\s+to\s+(?:exit|interrupt)|tab\s+to\s+toggle|for\s+bash\s+mode|for\s+commands|for\s+files|context\s+left|auto-compact|background\s+task|press\s+ctrl-?c|thinking\s+(?:on|off)|ultrathink|ide\s+connected))/i;
const CLAUDE_STATUS_BAR_RE =
  /^(?:\S.*(?:·|\b\d+%|\$\d+\.\d+).*|(?:~\/|\/(?:Users|home|var|tmp|opt|etc)\/)\S*(?:\s+\([^)]+\))?(?:\s+.*)?)$/i;

const CODEX_PROMPT_LINE_RE = /^\s*([›!])(.*)$/;
const CODEX_UNBORDERED_PROMPT_RE = /^(?:\s*(›)|\s?(!))(.*)$/;
const CODEX_PLACEHOLDER_RE =
  /^(?:improve documentation in @filename|explain this codebase|find and fix a bug in @filename|write tests for @filename|summarize recent commits|ask codex to do anything|implement \{feature\})\.?$/i;
const CODEX_BASH_PLACEHOLDER_RE = /^run a local shell command\.?$/i;
const CODEX_EXPLICIT_FOOTER_RE =
  /^(?:(?!\s*[›!]).)*(?:\?\s*for\s+shortcuts\b|\b\d+%\s*(?:context\s+)?left\b|\btab\s+to\s+queue\b|\bctrl\+[a-z]\b|\benter\s+to\s+steer\b|\brun\s+a\s+local\s+shell\s+command\b|\b(?:workspace-write|danger-full-access|full\s+access|read-only|on-request|auto-edit)\b|\bcontext\s+left\b|\btokens\s+used\b)/i;
const CODEX_MODEL_FOOTER_RE =
  /^\s*(?:gpt-[a-z0-9._-]+|o[134](?:-[a-z0-9._-]+)?|codex(?:-[a-z0-9._-]+)?)(?:\s*·|\s+\S|\s*$)/i;

const AGY_PROMPT_LINE_RE = /^\s*(>(?!>)|❯|›|!)(.*)$/;
const AGY_PLACEHOLDER_RE = /^(?:ask anything|type your message|type a message|send a message)(?:\.{3}|…)?$/i;
const AGY_EXPLICIT_FOOTER_RE =
  /(?:\?\s*for\s+shortcuts\b|\bshift\+tab\b|\bctrl\+[a-z]\b|\bcontext\b.*\b\d+%|\b\d+%\s*(?:context\s+)?left\b|\bauto\s*·|\bplanning\s*·|\bfast\s*·|\besc\s+to\s+(?:exit|interrupt)\b)/i;
const AGY_STATUS_BAR_RE = /^\s*(?:gemini[\s-]?[0-9a-z._-]*\b.*|\S.*(?:·|\b\d+%|\$\d+\.\d+).*)$/i;

// ---------------------------------------------------------------------------
// Line normalization & box extraction helpers
// ---------------------------------------------------------------------------

function normalizeScreenLines(screenText: string): string[] {
  const lines = stripAnsi(screenText)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }
  return lines;
}

function stripLineCursors(text: string): string {
  return text.replace(TRAILING_BLOCK_CURSOR_RE, "").trimEnd();
}

function stripPromptLineCursors(text: string): string {
  return text.trimStart().replace(LEADING_BLOCK_CURSOR_RE, "").replace(TRAILING_BLOCK_CURSOR_RE, "").trim();
}

function normalizeComparisonText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function looksLikeSelectionMenu(lines: readonly string[]): boolean {
  return (
    lines.some((line) => CURSOR_ON_NUMBERED_OPTION_RE.test(line)) &&
    lines.filter((line) => NUMBERED_OPTION_RE.test(line)).length >= 2
  );
}

interface FramedBox {
  topIdx: number;
  bottomIdx: number;
  interior: string[];
}

function findBottomFramedBox(lines: readonly string[], promptLineRe: RegExp): FramedBox | null {
  const tailStart = Math.max(0, lines.length - TAIL_WINDOW_LINES);

  let boxed: FramedBox | null = null;
  for (let bottomIdx = lines.length - 1; bottomIdx >= tailStart; bottomIdx--) {
    if (lines.length - 1 - bottomIdx > MAX_BELOW_BOX_LINES) break;
    if (!BOX_BOTTOM_RE.test(lines[bottomIdx]!)) continue;

    const minTop = Math.max(tailStart, bottomIdx - MAX_BOX_HEIGHT);
    for (let topIdx = bottomIdx - 1; topIdx >= minTop; topIdx--) {
      const line = lines[topIdx]!;
      if (BOX_TOP_RE.test(line)) {
        if (bottomIdx - topIdx >= 2) {
          const interior: string[] = [];
          let valid = true;
          for (let j = topIdx + 1; j < bottomIdx; j++) {
            const match = lines[j]!.match(BOX_SIDE_RE);
            if (!match) {
              valid = false;
              break;
            }
            interior.push(match[1]!);
          }
          if (valid) {
            const firstContent = interior.find((l) => !CURSOR_ONLY_RE.test(l));
            if (firstContent !== undefined && promptLineRe.test(firstContent)) {
              boxed = { topIdx, bottomIdx, interior };
            }
          }
        }
        break;
      }
      if (!BOX_SIDE_RE.test(line)) {
        break;
      }
    }
    if (boxed) break;
  }

  let ruled: FramedBox | null = null;
  const ruleIndices: number[] = [];
  for (let i = tailStart; i < lines.length; i++) {
    if (HORIZONTAL_RULE_RE.test(lines[i]!)) {
      ruleIndices.push(i);
    }
  }
  for (let k = ruleIndices.length - 1; k >= 1; k--) {
    const bottomIdx = ruleIndices[k]!;
    const topIdx = ruleIndices[k - 1]!;
    if (lines.length - 1 - bottomIdx > MAX_BELOW_BOX_LINES) continue;
    if (bottomIdx - topIdx < 2 || bottomIdx - topIdx > MAX_BOX_HEIGHT) continue;
    const interior = lines.slice(topIdx + 1, bottomIdx);
    const firstContent = interior.find((l) => !CURSOR_ONLY_RE.test(l));
    if (firstContent !== undefined && promptLineRe.test(firstContent)) {
      ruled = { topIdx, bottomIdx, interior };
      break;
    }
  }

  if (boxed && ruled) {
    return boxed.bottomIdx >= ruled.bottomIdx ? boxed : ruled;
  }
  return boxed ?? ruled;
}

interface ExtractedPrompt {
  glyph: string;
  text: string;
  lineCount: number;
}

function extractPromptFromLines(interior: readonly string[], promptLineRe: RegExp): ExtractedPrompt | null {
  const firstIdx = interior.findIndex((line) => !CURSOR_ONLY_RE.test(line));
  if (firstIdx < 0) return null;
  const firstMatch = interior[firstIdx]!.match(promptLineRe);
  if (!firstMatch) return null;

  const glyph = firstMatch[1]!;
  const firstText = stripPromptLineCursors(firstMatch[2]!);
  const parts: string[] = [];
  if (firstText.length > 0) {
    parts.push(firstText);
  }
  for (let i = firstIdx + 1; i < interior.length; i++) {
    const cleaned = stripLineCursors(interior[i]!).trim();
    if (cleaned.length > 0) {
      parts.push(cleaned);
    }
  }
  return {
    glyph,
    text: parts.join("\n"),
    lineCount: parts.length,
  };
}

/**
 * Guard against treating an interactive approval/selection dialog framed by rules or box borders
 * as an editable prompt box.
 */
function isFramedBoxAnApprovalDialog(
  lines: readonly string[],
  box: FramedBox,
  isNormalFooter: (line: string) => boolean,
): boolean {
  const belowLines = lines.slice(box.bottomIdx + 1).filter((l) => l.trim().length > 0);
  const hasApprovalFooter = belowLines.some((l) => APPROVAL_FOOTER_RE.test(l) && !isNormalFooter(l));
  if (hasApprovalFooter) return true;

  const interiorNonEmpty = box.interior.filter((l) => l.trim().length > 0);
  if (looksLikeSelectionMenu(interiorNonEmpty)) {
    // A user could legitimately draft a numbered list inside an input box; only reject if an approval
    // question appears inside/just above the box or no normal composer footer is present.
    const aboveContext = lines.slice(Math.max(0, box.topIdx - 6), box.topIdx);
    if (
      interiorNonEmpty.some((l) => APPROVAL_QUESTION_RE.test(l)) ||
      aboveContext.some((l) => APPROVAL_QUESTION_RE.test(l))
    ) {
      return true;
    }
    if (!belowLines.some((l) => isNormalFooter(l))) return true;
  }
  return false;
}

interface FooterMatcher {
  isExplicitFooter: (line: string) => boolean;
  isStatusBar: (line: string) => boolean;
}

/**
 * Detect whether the non-empty lines below an input box represent a completion overlay
 * rather than normal status/shortcut footer lines.
 */
function hasCompletionOverlayBelow(
  belowLines: readonly string[],
  boxText: string,
  footer: FooterMatcher,
): boolean {
  const nonEmpty = belowLines.map((l) => stripLineCursors(l)).filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return false;

  const hasAtTrigger = /(?:^|[\s([{"'])@/.test(boxText);
  const hasSlashTrigger = boxText.trimStart().startsWith("/");

  let fileCandidateCount = 0;
  for (const line of nonEmpty) {
    const trimmed = line.trim();
    if (COMPLETION_HINT_RE.test(trimmed)) return true;
    if (footer.isExplicitFooter(trimmed)) continue;
    if (COMPLETION_CURSOR_ROW_RE.test(line)) return true;
    if (footer.isStatusBar(trimmed)) continue;
    if (SLASH_COMPLETION_ROW_RE.test(line)) return true;

    if (isFileOrMentionCandidateLine(line)) {
      fileCandidateCount++;
      if (hasAtTrigger || fileCandidateCount >= 2) return true;
    }
    if (hasSlashTrigger && /^\/[A-Za-z0-9:_-]+/.test(trimmed)) return true;
  }
  return false;
}

/**
 * Detect a completion popup rendered directly above the input box (e.g. Antigravity floating popups).
 * Requires strong completion signals so normal assistant output or markdown quotes above an idle box
 * are never misclassified as an open popup.
 */
function hasCompletionOverlayAbove(
  lines: readonly string[],
  topIdx: number,
  boxText: string,
): boolean {
  const rawAbove: string[] = [];
  let cursor = topIdx - 1;
  // Walk upward across one contiguous popup block (either plain rows or a framed popup box directly above).
  let insidePopupBox = false;
  if (cursor >= 0 && BOX_BOTTOM_RE.test(lines[cursor]!)) {
    insidePopupBox = true;
    cursor--;
  }
  for (let steps = 0; cursor >= 0 && steps < 14; cursor--, steps++) {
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
  if (rawAbove.length === 0) return false;

  if (rawAbove.some((l) => COMPLETION_HINT_RE.test(l))) return true;

  const hasAtTrigger = /(?:^|[\s([{"'])@/.test(boxText);
  const hasSlashTrigger = boxText.trimStart().startsWith("/");

  let slashRows = 0;
  let fileRows = 0;
  let cursorRows = 0;
  for (const line of rawAbove) {
    if (SLASH_COMPLETION_ROW_RE.test(line)) slashRows++;
    if (isFileOrMentionCandidateLine(line)) fileRows++;
    if (COMPLETION_CURSOR_ROW_RE.test(line)) cursorRows++;
  }

  if (slashRows >= 2 || (slashRows >= 1 && (hasSlashTrigger || cursorRows >= 1 || insidePopupBox))) {
    return true;
  }
  if (fileRows >= 2 && (hasAtTrigger || cursorRows >= 1 || insidePopupBox)) {
    return true;
  }
  if (fileRows >= 1 && hasAtTrigger && (cursorRows >= 1 || insidePopupBox || rawAbove.length === fileRows)) {
    return true;
  }
  if (cursorRows >= 1 && rawAbove.length >= 2 && (fileRows >= 1 || slashRows >= 1 || insidePopupBox)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Per-harness parsers
// ---------------------------------------------------------------------------

const CLAUDE_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) => CLAUDE_EXPLICIT_FOOTER_RE.test(line.trim()),
  isStatusBar: (line) => CLAUDE_STATUS_BAR_RE.test(line.trim()),
};

function isClaudeFooterLine(line: string): boolean {
  return CLAUDE_FOOTER_MATCHER.isExplicitFooter(line) || CLAUDE_FOOTER_MATCHER.isStatusBar(line);
}

function parseClaudeInputBox(lines: readonly string[]): ParsedInputBox {
  const box = findBottomFramedBox(lines, CLAUDE_PROMPT_LINE_RE);
  if (!box) return { kind: "unknown" };
  if (isFramedBoxAnApprovalDialog(lines, box, isClaudeFooterLine)) {
    return { kind: "unknown" };
  }

  const prompt = extractPromptFromLines(box.interior, CLAUDE_PROMPT_LINE_RE);
  if (!prompt) return { kind: "unknown" };

  if (prompt.glyph === "!") {
    return { kind: "bash_mode", text: prompt.text };
  }

  const isPlaceholder = prompt.text === "" || (prompt.lineCount === 1 && CLAUDE_PLACEHOLDER_RE.test(prompt.text));
  const effectiveText = isPlaceholder ? "" : prompt.text;

  const belowLines = lines.slice(box.bottomIdx + 1);
  if (hasCompletionOverlayBelow(belowLines, effectiveText, CLAUDE_FOOTER_MATCHER)) {
    return { kind: "completion_menu", text: effectiveText };
  }

  if (isPlaceholder) {
    return { kind: "empty" };
  }
  return { kind: "draft", text: prompt.text };
}

const CODEX_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) => CODEX_EXPLICIT_FOOTER_RE.test(line.trim()),
  isStatusBar: (line) => !CODEX_PROMPT_LINE_RE.test(line) && CODEX_MODEL_FOOTER_RE.test(line.trim()),
};

function isCodexFooterLine(line: string): boolean {
  if (CODEX_PROMPT_LINE_RE.test(line)) return false;
  return CODEX_FOOTER_MATCHER.isExplicitFooter(line) || CODEX_FOOTER_MATCHER.isStatusBar(line);
}

function isCodexCandidateRow(line: string, boxText: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (COMPLETION_HINT_RE.test(trimmed)) return true;
  if (isCodexFooterLine(trimmed)) return false;
  if (SLASH_COMPLETION_ROW_RE.test(line)) return true;
  if (COMPLETION_CURSOR_ROW_RE.test(line)) return true;
  const hasAtTrigger = /(?:^|[\s([{"'])@/.test(boxText);
  if (hasAtTrigger && isFileOrMentionCandidateLine(line)) return true;
  return false;
}

function parseCodexUnborderedComposer(lines: readonly string[]): ParsedInputBox {
  const tailStart = Math.max(0, lines.length - TAIL_WINDOW_LINES);
  const bottom12 = lines.slice(Math.max(0, lines.length - 12));
  const hasApprovalFooter = bottom12.some((l) => APPROVAL_FOOTER_RE.test(l) && !isCodexFooterLine(l));
  if (hasApprovalFooter || looksLikeSelectionMenu(bottom12)) {
    return { kind: "unknown" };
  }

  // Locate the bottommost `›` or column-0/1 `!` prompt line in the tail window.
  let promptIdx = -1;
  for (let i = lines.length - 1; i >= tailStart; i--) {
    const line = lines[i]!;
    if (CODEX_UNBORDERED_PROMPT_RE.test(line)) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 0) return { kind: "unknown" };

  // If the matched line starts with `!` (e.g. a wrapped/continuation line `!isValid(x)`),
  // check if a `›` composer line sits directly above it in the same contiguous block.
  if (lines[promptIdx]!.trimStart().startsWith("!")) {
    let scan = promptIdx - 1;
    while (scan >= tailStart && promptIdx - scan <= 12) {
      const candidate = lines[scan]!;
      const trimmed = candidate.trim();
      if (trimmed === "" || isCodexFooterLine(trimmed)) break;
      if (candidate.trimStart().startsWith("›")) {
        promptIdx = scan;
        break;
      }
      scan--;
    }
  }

  // When a completion popup below the composer draws its own `›` cursor on a highlighted row,
  // walk upward across contiguous candidate rows to find the true composer `›` line above it.
  if (lines[promptIdx]!.trimStart().startsWith("›")) {
    let scan = promptIdx - 1;
    let sawNonPrompt = false;
    while (scan >= tailStart && promptIdx - scan <= 12) {
      const candidate = lines[scan]!;
      const trimmed = candidate.trim();
      if (trimmed === "") break;
      if (CODEX_UNBORDERED_PROMPT_RE.test(candidate)) {
        const lowerLine = lines[promptIdx]!;
        const upperMatch = candidate.match(CODEX_UNBORDERED_PROMPT_RE)!;
        const rawUpperText = stripPromptLineCursors(upperMatch[3]!);
        const upperText = CODEX_PLACEHOLDER_RE.test(rawUpperText) ? "" : rawUpperText;
        const lowerLooksLikeCandidate =
          SLASH_COMPLETION_ROW_RE.test(lowerLine) ||
          isFileOrMentionCandidateLine(lowerLine) ||
          COMPLETION_HINT_RE.test(lowerLine) ||
          sawNonPrompt ||
          /(?:^|[\s([{"'])@/.test(upperText) ||
          upperText.startsWith("/");
        if (lowerLooksLikeCandidate) {
          promptIdx = scan;
        }
        break;
      }
      if (SLASH_COMPLETION_ROW_RE.test(candidate) || isFileOrMentionCandidateLine(candidate)) {
        sawNonPrompt = true;
        scan--;
        continue;
      }
      break;
    }
  }

  const promptMatch = lines[promptIdx]!.match(CODEX_UNBORDERED_PROMPT_RE);
  if (!promptMatch) return { kind: "unknown" };

  const glyph = promptMatch[1] ?? promptMatch[2]!;
  const rawFirstText = stripPromptLineCursors(promptMatch[3]!);
  const isFirstLinePlaceholder = glyph === "›" && CODEX_PLACEHOLDER_RE.test(rawFirstText);
  const firstText = isFirstLinePlaceholder ? "" : rawFirstText;
  const afterLines = lines.slice(promptIdx + 1);

  // Separate trailing Codex footer lines from intermediate lines between composer and footer.
  let footerStart = afterLines.length;
  while (footerStart > 0) {
    const line = afterLines[footerStart - 1]!.trim();
    if (line === "" || isCodexFooterLine(line)) {
      footerStart--;
    } else {
      break;
    }
  }
  const hasFooter = afterLines.slice(footerStart).some((l) => isCodexFooterLine(l));
  const middleLines = afterLines.slice(0, footerStart);

  // Check whether middle lines contain a completion popup.
  // Plain multi-line filenames without an active `@`/`/` trigger, cursor, or popup hint stay draft lines.
  const middleNonEmpty = middleLines.map((l) => stripLineCursors(l)).filter((l) => l.trim().length > 0);
  let hasCompletion = false;
  let completionStartIdx = middleLines.length;

  let runningBoxText = firstText;
  for (let i = 0; i < middleLines.length; i++) {
    const line = stripLineCursors(middleLines[i]!);
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (isCodexCandidateRow(line, runningBoxText)) {
      hasCompletion = true;
      completionStartIdx = i;
      break;
    }
    runningBoxText = runningBoxText ? `${runningBoxText}\n${trimmed}` : trimmed;
  }

  // Unbordered Codex composer must be anchored by a Codex footer or an unmistakable completion popup.
  if (!hasFooter && !hasCompletion) {
    return { kind: "unknown" };
  }

  // Collect all draft lines between the composer and any popup/footer (preserving multi-paragraph drafts).
  const draftParts: string[] = [];
  if (firstText.length > 0) draftParts.push(firstText);
  for (let i = 0; i < completionStartIdx; i++) {
    const cleaned = stripLineCursors(middleLines[i]!).trim();
    if (cleaned.length > 0) {
      draftParts.push(cleaned);
    }
  }
  const joinedText = draftParts.join("\n");

  if (glyph === "!") {
    const bashText = draftParts.length === 1 && CODEX_BASH_PLACEHOLDER_RE.test(joinedText) ? "" : joinedText;
    return { kind: "bash_mode", text: bashText };
  }
  if (firstText.startsWith("!")) {
    const afterBang = firstText.slice(1).trimStart();
    const rest = draftParts.slice(1);
    const bashParts = afterBang ? [afterBang, ...rest] : rest;
    const bashText = bashParts.join("\n");
    const finalBash = bashParts.length === 1 && CODEX_BASH_PLACEHOLDER_RE.test(bashText) ? "" : bashText;
    return { kind: "bash_mode", text: finalBash };
  }

  if (hasCompletion && middleNonEmpty.length > 0) {
    return { kind: "completion_menu", text: isFirstLinePlaceholder ? "" : joinedText };
  }

  if (isFirstLinePlaceholder || joinedText === "") {
    return { kind: "empty" };
  }
  return { kind: "draft", text: joinedText };
}

function parseCodexInputBox(lines: readonly string[]): ParsedInputBox {
  const box = findBottomFramedBox(lines, CODEX_PROMPT_LINE_RE);
  if (box) {
    if (isFramedBoxAnApprovalDialog(lines, box, isCodexFooterLine)) {
      return { kind: "unknown" };
    }
    const prompt = extractPromptFromLines(box.interior, CODEX_PROMPT_LINE_RE);
    if (!prompt) return { kind: "unknown" };

    if (prompt.glyph === "!") {
      const bashText = prompt.lineCount === 1 && CODEX_BASH_PLACEHOLDER_RE.test(prompt.text) ? "" : prompt.text;
      return { kind: "bash_mode", text: bashText };
    }
    if (prompt.text.startsWith("!")) {
      const afterBang = prompt.text.slice(1).trimStart();
      const bashText = CODEX_BASH_PLACEHOLDER_RE.test(afterBang) ? "" : afterBang;
      return { kind: "bash_mode", text: bashText };
    }

    const isPlaceholder = prompt.text === "" || (prompt.lineCount === 1 && CODEX_PLACEHOLDER_RE.test(prompt.text));
    const effectiveText = isPlaceholder ? "" : prompt.text;

    const belowLines = lines.slice(box.bottomIdx + 1);
    if (hasCompletionOverlayBelow(belowLines, effectiveText, CODEX_FOOTER_MATCHER)) {
      return { kind: "completion_menu", text: effectiveText };
    }

    if (isPlaceholder) {
      return { kind: "empty" };
    }
    return { kind: "draft", text: prompt.text };
  }

  return parseCodexUnborderedComposer(lines);
}

const AGY_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) => AGY_EXPLICIT_FOOTER_RE.test(line.trim()),
  isStatusBar: (line) => AGY_STATUS_BAR_RE.test(line.trim()),
};

function isAgyFooterLine(line: string): boolean {
  return AGY_FOOTER_MATCHER.isExplicitFooter(line) || AGY_FOOTER_MATCHER.isStatusBar(line);
}

function parseAgyInputBox(lines: readonly string[]): ParsedInputBox {
  const box = findBottomFramedBox(lines, AGY_PROMPT_LINE_RE);
  if (!box) return { kind: "unknown" };
  if (isFramedBoxAnApprovalDialog(lines, box, isAgyFooterLine)) {
    return { kind: "unknown" };
  }

  const prompt = extractPromptFromLines(box.interior, AGY_PROMPT_LINE_RE);
  if (!prompt) return { kind: "unknown" };

  if (prompt.glyph === "!") {
    return { kind: "bash_mode", text: prompt.text };
  }

  const isPlaceholder = prompt.text === "" || (prompt.lineCount === 1 && AGY_PLACEHOLDER_RE.test(prompt.text));
  const effectiveText = isPlaceholder ? "" : prompt.text;

  const belowLines = lines.slice(box.bottomIdx + 1);
  if (
    hasCompletionOverlayBelow(belowLines, effectiveText, AGY_FOOTER_MATCHER) ||
    hasCompletionOverlayAbove(lines, box.topIdx, effectiveText)
  ) {
    return { kind: "completion_menu", text: effectiveText };
  }

  if (isPlaceholder) {
    return { kind: "empty" };
  }
  return { kind: "draft", text: prompt.text };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function parseInputBox(harness: GuardedPromptHarnessId, screenText: string): ParsedInputBox {
  const lines = normalizeScreenLines(screenText);
  if (lines.length === 0) return { kind: "unknown" };

  switch (harness) {
    case "claude":
      return parseClaudeInputBox(lines);
    case "codex":
      return parseCodexInputBox(lines);
    case "agy":
      return parseAgyInputBox(lines);
  }
}

/**
 * Linear O(N) segment matcher allowing each `\n` line break in `parsedText` to match either
 * zero characters (soft-wrapped CJK / long URLs) or a single space (word-boundary wrap / explicit newline),
 * while requiring exact character equality within every segment.
 */
function matchesWrappedText(parsedText: string, expectedText: string, allowLeadingAttachments: boolean): boolean {
  const segments = parsedText
    .split("\n")
    .map((segment) => normalizeComparisonText(segment))
    .filter((segment) => segment.length > 0);
  const target = normalizeComparisonText(expectedText);

  if (!allowLeadingAttachments) {
    if (segments.length === 0) return target.length === 0;
    let pos = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (i > 0 && target[pos] === " ") {
        pos++;
      }
      if (!target.startsWith(seg, pos)) {
        return false;
      }
      pos += seg.length;
    }
    return pos === target.length;
  }

  if (target.length === 0 || segments.length === 0) return false;
  let end = target.length;
  for (let i = segments.length - 1; i >= 0 && end > 0; i--) {
    const seg = segments[i]!;
    if (i < segments.length - 1 && target[end - 1] === " ") {
      end--;
    }
    if (seg.length <= end) {
      if (target.slice(end - seg.length, end) !== seg) {
        return false;
      }
      end -= seg.length;
    } else {
      const remaining = target.slice(0, end);
      if (!seg.endsWith(remaining)) {
        return false;
      }
      const prefix = seg.slice(0, seg.length - remaining.length);
      return prefix.endsWith(" ") || /[\])]$/.test(prefix);
    }
  }
  return end === 0;
}

export function verifyPastedInput(
  harness: GuardedPromptHarnessId,
  screenText: string,
  expectedText: string,
  options?: { allowLeadingAttachments?: boolean },
): PastedInputCheck {
  const parsed = parseInputBox(harness, screenText);
  switch (parsed.kind) {
    case "completion_menu":
      return { ok: false, reason: "completion_menu" };
    case "bash_mode":
      return { ok: false, reason: "bash_mode" };
    case "unknown":
      return { ok: false, reason: "unrecognised" };
    case "empty":
      return expectedText.trim() === "" ? { ok: true } : { ok: false, reason: "mismatch" };
    case "draft": {
      // Claude Code collapses large multi-line pastes into `[Pasted text #N +M lines]`.
      if (harness === "claude" && /\r|\n/.test(expectedText)) {
        const trimmedActual = parsed.text.trim();
        if (CLAUDE_PASTED_BADGE_RE.test(trimmedActual)) {
          return { ok: true };
        }
        if (options?.allowLeadingAttachments && CLAUDE_TRAILING_PASTED_BADGE_RE.test(trimmedActual)) {
          return { ok: true };
        }
      }

      return matchesWrappedText(parsed.text, expectedText, options?.allowLeadingAttachments === true)
        ? { ok: true }
        : { ok: false, reason: "mismatch" };
    }
  }
}

export function checkLexicalPromptHazard(harness: GuardedPromptHarnessId, text: string): LexicalHazard | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  if ((harness === "claude" || harness === "codex") && trimmed.startsWith("!")) {
    return { kind: "leading_bang", token: "!" };
  }

  const trimmedEnd = text.trimEnd();
  const mentionMatch = trimmedEnd.match(TRAILING_MENTION_RE);
  if (mentionMatch) {
    return { kind: "trailing_mention", token: mentionMatch[1]! };
  }

  return null;
}

export function formatDraftQuote(text: string, maxChars = 80): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 0) return "";
  if (maxChars === 1) return "…";
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

export function formatPreSendRejection(
  _harnessLabel: string,
  parsed: Exclude<ParsedInputBox, { kind: "empty" | "unknown" }>,
): string {
  const hasText = parsed.text.trim().length > 0;
  switch (parsed.kind) {
    case "draft":
      return `Terminal input already has a draft ("${formatDraftQuote(parsed.text)}"); clear or send it in the terminal before sending from Paseo.`;
    case "bash_mode":
      return hasText
        ? `Terminal input is in shell/bash mode ("${formatDraftQuote(parsed.text)}"); exit shell mode or clear it in the terminal before sending from Paseo.`
        : "Terminal input is in shell/bash mode; exit shell mode in the terminal before sending from Paseo.";
    case "completion_menu":
      return hasText
        ? `Terminal input has an open completion menu ("${formatDraftQuote(parsed.text)}"); dismiss or clear it in the terminal before sending from Paseo.`
        : "Terminal input has an open completion menu; dismiss it in the terminal before sending from Paseo.";
  }
}

export function formatLexicalRejection(harnessLabel: string, hazard: LexicalHazard): string {
  switch (hazard.kind) {
    case "trailing_mention":
      return `Prompt ends with "${hazard.token}", which can open ${harnessLabel}'s completion menu and swallow Enter; rephrase or send it directly in the terminal.`;
    case "leading_bang":
      return `Prompt starts with "!", which switches ${harnessLabel} into bash/shell mode; rephrase or send it directly in the terminal.`;
  }
}

export function formatWrittenNotSubmitted(reason: WrittenNotSubmittedReason, detail?: string): string {
  switch (reason) {
    case "completion_menu":
      return "Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal.";
    case "bash_mode":
      return "Prompt text is sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear it in the terminal.";
    case "mismatch":
      return "Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal.";
    case "unrecognised":
      return "Prompt text is sitting in the terminal input, unsent — Paseo could not verify the input box after pasting. Submit or clear it in the terminal.";
    case "screen_changed":
      return "Prompt text is sitting in the terminal input, unsent — the terminal screen changed before Enter could be sent. Submit or clear it in the terminal.";
    case "process_changed":
      return "Prompt text is sitting in the terminal input, unsent — the foreground process changed before Enter could be sent. Submit or clear it in the terminal.";
    case "unavailable": {
      const trimmedDetail = detail?.trim();
      return `Prompt text is sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter${trimmedDetail ? `: ${trimmedDetail}` : ""}. Submit or clear it in the terminal.`;
    }
  }
}
