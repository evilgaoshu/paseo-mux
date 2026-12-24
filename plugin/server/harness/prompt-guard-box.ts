import {
  BOX_SIDE_RE,
  computeSgrStateBeforeLine,
  parseAfterPromptGlyphAnsi,
  parseBoxContinuationLineAnsi,
  type NormalizedScreen,
} from "./prompt-guard-ansi.js";
import type { ParseInputBoxOptions } from "./prompt-guards.js";

// ---------------------------------------------------------------------------
// Shared structural & normalization patterns
// ---------------------------------------------------------------------------

export const TAIL_WINDOW_LINES = 120;
export const MAX_BOX_HEIGHT = 80;
export const MAX_BELOW_BOX_LINES = 20;

export const HORIZONTAL_RULE_RE = /^\s*[─━═]{8,}\s*$/;
export const BOX_TOP_RE = /^\s*[╭┌][─━═]{6,}[╮┐]\s*$/;
export const BOX_BOTTOM_RE = /^\s*[╰└][─━═]{6,}[╯┘]\s*$/;

/** A single block-cursor glyph (the terminal cursor occupies exactly one cell). */
const LEADING_BLOCK_CURSOR_RE = /^[█▏▎▍▌▋▊▉]/;
const TRAILING_BLOCK_CURSOR_RE = /[█▏▎▍▌▋▊▉]$/;
const CURSOR_ONLY_RE = /^\s*[█▏▎▍▌▋▊▉]?\s*$/;

/** Matches approval / permission / workspace-trust dialog questions (aligned with `tui-approvals.ts`). */
const APPROVAL_QUESTION_RE =
  /(?:do you want to [^?\n]+\?|would you like to [^?\n]+\?|allow [^?\n]+\?|requesting permission[^\n]*|(?:do you )?trust [^?\n]+\?|\bone you trust\s*\?)/i;
export const APPROVAL_FOOTER_RE =
  /(?:esc\s+to\s+cancel|press\s+enter\s+to\s+confirm|enter\s+(?:to\s+)?confirm|tab\s+(?:to\s+)?amend|esc\s+(?:to\s+)?skip)/i;
/**
 * Approval-only footer hints that never appear on normal composers or completion popups, even when
 * co-located on a line containing `ctrl+<key>` or `·` separators that match a harness status/footer pattern.
 * Intentionally excludes `esc to cancel`, which Antigravity also draws on live completion-popup status bars.
 */
const UNAMBIGUOUS_APPROVAL_FOOTER_RE = /(?:press\s+enter\s+to\s+confirm|tab\s+(?:to\s+)?amend|esc\s+(?:to\s+)?skip)/i;
/** Selection/question dialog navigation footers that can contain `·` separators matching status-bar patterns. */
const DIALOG_NAV_FOOTER_RE = /(?:↑\/↓|arrows?)\s+to\s+navigate|enter\s+to\s+(?:select|submit)/i;
const NUMBERED_OPTION_RE = /^\s*(?:[❯›>▶➤]\s*)?\d+[.)]\s+\S/;
const CURSOR_ON_NUMBERED_OPTION_RE = /^\s*[❯›>▶➤]\s*\d+[.)]\s+\S/;

// ---------------------------------------------------------------------------
// Line normalization & box extraction helpers
// ---------------------------------------------------------------------------

/**
 * A terminal shows at most one cursor cell, so strip at most ONE trailing block glyph: runs of
 * real `█▌` characters in user text (progress bars, drawings) must survive.
 */
export function stripLineCursors(text: string): string {
  return text.trimEnd().replace(TRAILING_BLOCK_CURSOR_RE, "").trimEnd();
}

/** Strip a single block cursor glyph at the start of the prompt text, or else at its end (never both). */
export function stripPromptLineCursors(text: string): string {
  const trimmed = text.trim();
  if (LEADING_BLOCK_CURSOR_RE.test(trimmed)) return trimmed.replace(LEADING_BLOCK_CURSOR_RE, "").trim();
  return trimmed.replace(TRAILING_BLOCK_CURSOR_RE, "").trim();
}

export function normalizeComparisonText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function looksLikeSelectionMenu(lines: readonly string[]): boolean {
  return (
    lines.some((line) => CURSOR_ON_NUMBERED_OPTION_RE.test(line)) &&
    lines.filter((line) => NUMBERED_OPTION_RE.test(line)).length >= 2
  );
}

export interface FramedBox {
  topIdx: number;
  bottomIdx: number;
  interior: string[];
  rawInterior: string[];
  /** True when framed by `╭─╮` / `│ ... │` / `╰─╯` (rather than horizontal rules `───`). */
  isBoxed: boolean;
}

export function findBottomFramedBox(screen: NormalizedScreen, promptLineRe: RegExp): FramedBox | null {
  const { lines, rawLines } = screen;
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
          const rawInterior: string[] = [];
          let valid = true;
          for (let j = topIdx + 1; j < bottomIdx; j++) {
            const match = lines[j]!.match(BOX_SIDE_RE);
            if (!match) {
              valid = false;
              break;
            }
            interior.push(match[1]!);
            rawInterior.push(rawLines[j]!);
          }
          if (valid) {
            const firstContent = interior.find((l) => !CURSOR_ONLY_RE.test(l));
            if (firstContent !== undefined && promptLineRe.test(firstContent)) {
              boxed = { topIdx, bottomIdx, interior, rawInterior, isBoxed: true };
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
      ruled = { topIdx, bottomIdx, interior, rawInterior: rawLines.slice(topIdx + 1, bottomIdx), isBoxed: false };
      break;
    }
  }

  if (boxed && ruled) {
    return boxed.bottomIdx >= ruled.bottomIdx ? boxed : ruled;
  }
  return boxed ?? ruled;
}

export interface ExtractedPrompt {
  glyph: string;
  /** Stripped plain text of all lines inside the box. */
  text: string;
  /** Subset of text rendered WITHOUT dim/muted-gray ANSI styling (equals `text` when no ANSI SGR is present). */
  nonDimText: string;
  /** True when ANSI SGR was present and all visible text in the box was dim/muted-gray (i.e. placeholder). */
  allTextDim: boolean;
  lineCount: number;
  /** Plain stripped text on the first prompt line (after the prompt glyph). */
  firstLineText: string;
  /** Plain stripped text of every line inside the box after the first prompt line. */
  subsequentLines: readonly string[];
}

export function extractPromptFromBox(
  screen: NormalizedScreen,
  box: FramedBox,
  promptLineRe: RegExp,
): ExtractedPrompt | null {
  const firstIdx = box.interior.findIndex((line) => !CURSOR_ONLY_RE.test(line));
  if (firstIdx < 0) return null;
  const firstMatch = box.interior[firstIdx]!.match(promptLineRe);
  if (!firstMatch) return null;

  const glyph = firstMatch[1]!;
  const firstText = stripPromptLineCursors(firstMatch[2]!);
  const parts: string[] = [];
  const subsequentLines: string[] = [];
  if (firstText.length > 0) parts.push(firstText);
  for (let i = firstIdx + 1; i < box.interior.length; i++) {
    const cleaned = stripLineCursors(box.interior[i]!).trim();
    subsequentLines.push(cleaned);
    if (cleaned.length > 0) parts.push(cleaned);
  }
  const plainJoined = parts.join("\n");

  if (!screen.hasAnsiSgr) {
    return {
      glyph,
      text: plainJoined,
      nonDimText: plainJoined,
      allTextDim: false,
      lineCount: parts.length,
      firstLineText: firstText,
      subsequentLines,
    };
  }

  // Carry ANSI SGR state from the top of the captured viewport through the top border and any
  // preceding empty lines inside the box (`tmux capture-pane -e` emits deltas without EOL reset).
  const sgrState = computeSgrStateBeforeLine(screen.rawLines, box.topIdx + 1 + firstIdx);
  const firstAnsi = parseAfterPromptGlyphAnsi(box.rawInterior[firstIdx]!, promptLineRe, sgrState, box.isBoxed);
  const nonDimParts: string[] = [];
  const firstNonDim = stripPromptLineCursors(firstAnsi.nonDim);
  if (firstNonDim.length > 0) nonDimParts.push(firstNonDim);
  let sawAnyDim = firstAnsi.hadDimChars;

  for (let i = firstIdx + 1; i < box.rawInterior.length; i++) {
    const parsedLine = parseBoxContinuationLineAnsi(box.rawInterior[i]!, sgrState, box.isBoxed);
    if (parsedLine.hadDimChars) sawAnyDim = true;
    const cleaned = stripLineCursors(parsedLine.nonDim).trim();
    if (cleaned.length > 0) nonDimParts.push(cleaned);
  }

  const nonDimJoined = nonDimParts.join("\n");
  return {
    glyph,
    text: plainJoined,
    nonDimText: nonDimJoined,
    allTextDim: plainJoined.length > 0 && nonDimJoined.length === 0 && sawAnyDim,
    lineCount: nonDimParts.length || parts.length,
    firstLineText: firstText,
    subsequentLines,
  };
}

/**
 * Guard against treating an interactive approval/selection dialog framed by rules or box borders
 * as an editable prompt box.
 */
export function isFramedBoxAnApprovalDialog(
  lines: readonly string[],
  box: FramedBox,
  isNormalFooter: (line: string) => boolean,
): boolean {
  const belowLines = lines.slice(box.bottomIdx + 1).filter((l) => l.trim().length > 0);
  const hasApprovalFooter = belowLines.some(
    (l) => UNAMBIGUOUS_APPROVAL_FOOTER_RE.test(l) || (APPROVAL_FOOTER_RE.test(l) && !isNormalFooter(l)),
  );
  if (hasApprovalFooter || looksLikeSelectionMenu(belowLines)) return true;
  if (
    belowLines.some((l) => APPROVAL_QUESTION_RE.test(l)) &&
    belowLines.some((l) => APPROVAL_FOOTER_RE.test(l))
  ) {
    return true;
  }

  const interiorNonEmpty = box.interior.filter((l) => l.trim().length > 0);
  if (looksLikeSelectionMenu(interiorNonEmpty)) {
    const aboveContext = lines.slice(Math.max(0, box.topIdx - 6), box.topIdx);
    if (
      interiorNonEmpty.some((l) => APPROVAL_QUESTION_RE.test(l)) ||
      aboveContext.some((l) => APPROVAL_QUESTION_RE.test(l)) ||
      belowLines.some((l) => APPROVAL_FOOTER_RE.test(l) || DIALOG_NAV_FOOTER_RE.test(l))
    ) {
      return true;
    }
    if (!belowLines.some((l) => isNormalFooter(l))) return true;
  }
  return false;
}

/**
 * Shared classification of extracted prompt text given ANSI presence & placeholder rules.
 */
export function classifyPromptText(
  prompt: ExtractedPrompt,
  hasAnsiSgr: boolean,
  isKnownStaticPlaceholder: (text: string) => boolean,
  options: ParseInputBoxOptions,
): { kind: "empty" } | { kind: "draft"; text: string } | { kind: "unknown"; boxRecognised: true } {
  if (prompt.text === "") {
    return { kind: "empty" };
  }
  if (hasAnsiSgr) {
    if (prompt.allTextDim || prompt.nonDimText === "") {
      return { kind: "empty" };
    }
    return { kind: "draft", text: prompt.nonDimText };
  }
  // Plain text without ANSI SGR attributes:
  if (prompt.lineCount === 1 && isKnownStaticPlaceholder(prompt.text)) {
    return { kind: "empty" };
  }
  if (prompt.lineCount >= 2 || options.allowUnstyledSingleLineDraft) {
    return { kind: "draft", text: prompt.text };
  }
  // Single-line unrecognised text with no ANSI color information could be a dynamic placeholder
  // (e.g. random Codex prompt, Claude post-reply gray suggestion, or Agy placeholder).
  // Return `unknown` with `boxRecognised: true` so pre-send checks never lock the user out, while
  // tmux can still run post-paste verification to catch real drafts on NO_COLOR terminals.
  return { kind: "unknown", boxRecognised: true };
}
