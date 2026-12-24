import { computeSgrStateBeforeLine, parseAnsiStyledLine, type NormalizedScreen } from "./prompt-guard-ansi.js";
import {
  HORIZONTAL_RULE_RE,
  MAX_BELOW_BOX_LINES,
  MAX_BOX_HEIGHT,
  TAIL_WINDOW_LINES,
  normalizeComparisonText,
  stripLineCursors,
  stripPromptLineCursors,
  type ExtractedPrompt,
  type FramedBox,
} from "./prompt-guard-box.js";
import type { ScrolledComposerInfo, VerifyPastedInputOptions } from "./prompt-guards.js";

/**
 * Private overflow-rule patterns for scrolled TUI composers (opt-in for composer parsing only;
 * intentionally kept out of `HORIZONTAL_RULE_RE` and `approval-anchor.ts`).
 */
const TOP_OVERFLOW_RULE_RE = /^(\s*)[─━═]{2,}\s*↑\s*(\d+)\s+more(?:\s+lines?)?\s*[─━═]{2,}\s*$/;
const BOTTOM_OVERFLOW_RULE_RE = /^(\s*)[─━═]{2,}\s*↓\s*(\d+)\s+more(?:\s+lines?)?\s*[─━═]{2,}\s*$/;
const CURSOR_ONLY_RE = /^\s*[█▏▎▍▌▋▊▉]?\s*$/;
/** Pinned `!` bash-mode prompt on row 1 of a top-scrolled Claude composer (col 0/1, never 2-space continuation). */
const PINNED_BASH_PROMPT_RE = /^ ?!(?:[\s\u00a0]|$)(.*)$/;
const AGY_TOP_SCROLL_LINE_RE = /^↑\s*(\d+)\s+more\s+lines?$/;
const AGY_BOTTOM_SCROLL_LINE_RE = /^↓\s*(\d+)\s+more\s+lines?$/;

const MIN_SCROLLED_VISIBLE_LINES = 3;
const DEFAULT_ATTACHMENT_EXTRA_ROWS = 4;
const COMBINING_OR_ZERO_WIDTH_RE = /\p{Mn}|\p{Me}|\p{Cf}/u;

const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], [0x2329, 0x232a], [0x2e80, 0x303e], [0x3040, 0x33ff], [0x3400, 0x4dbf],
  [0x4e00, 0xa4cf], [0xa960, 0xa97c], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f], [0xff01, 0xff60], [0xffe0, 0xffe6], [0x1b000, 0x1b0ff], [0x1f004, 0x1f0cf],
  [0x1f200, 0x1f251], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f900, 0x1faff], [0x20000, 0x3fffd],
];

export function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || COMBINING_OR_ZERO_WIDTH_RE.test(ch)) return 0;
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp >= lo && cp <= hi) return 2;
  }
  return 1;
}

export function stringDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charDisplayWidth(ch);
  return width;
}

function estimateCharWrapRows(text: string, maxCols: number): number {
  const width = Math.max(8, maxCols);
  let rows = 0;
  for (const para of text.split("\n")) {
    rows += Math.max(1, Math.ceil(stringDisplayWidth(para) / width));
  }
  return rows;
}

function wrapLongToken(token: string, maxCols: number): { rows: number; col: number } {
  let rows = 0;
  let col = 0;
  for (const ch of token) {
    const w = charDisplayWidth(ch);
    if (w === 0) continue;
    if (col > 0 && col + w > maxCols) {
      rows += 1;
      col = w;
    } else {
      col += w;
    }
  }
  return { rows, col };
}

function estimateWordWrapRows(text: string, minCols: number): number {
  const width = Math.max(8, minCols);
  let totalRows = 0;
  for (const para of text.split("\n")) {
    if (para.length === 0) {
      totalRows += 1;
      continue;
    }
    let rows = 1;
    let col = 0;
    for (const part of para.match(/\S+|\s+/g) ?? []) {
      const pw = stringDisplayWidth(part);
      if (/^\s+$/.test(part)) {
        const total = col + pw;
        if (total <= width) {
          col = total;
        } else {
          rows += Math.ceil(total / width) - 1;
          col = pw === 1 ? 0 : total % width || width;
        }
        continue;
      }
      if (col > 0 && col + pw <= width) {
        col += pw;
      } else if (pw <= width) {
        if (col > 0) rows += 1;
        col = pw;
      } else {
        if (col > 0) rows += 1;
        const wrapped = wrapLongToken(part, width);
        rows += wrapped.rows;
        col = wrapped.col;
      }
    }
    totalRows += rows;
  }
  return totalRows;
}

function estimateAttachmentExtraRows(expectedAttachmentPaths: readonly string[] | undefined, minCols: number): number {
  if (!expectedAttachmentPaths?.length) return DEFAULT_ATTACHMENT_EXTRA_ROWS;
  let rows = 0;
  for (const rawPath of expectedAttachmentPaths) {
    const trimmed = rawPath.trim();
    if (trimmed) rows += estimateWordWrapRows(`"${trimmed}"`, minCols) + 1;
  }
  return Math.max(DEFAULT_ATTACHMENT_EXTRA_ROWS, rows);
}

interface RuleCandidate {
  readonly idx: number;
  readonly kind: "plain" | "top_overflow" | "bottom_overflow";
  readonly hiddenLines?: number;
  readonly indent: number;
  readonly width: number;
}

export interface ScrolledFramedBox {
  readonly box: FramedBox;
  readonly scrolled: ScrolledComposerInfo;
}

export function findScrolledRuledBox(screen: NormalizedScreen, promptLineRe: RegExp): ScrolledFramedBox | null {
  const { lines, rawLines } = screen;
  const tailStart = Math.max(0, lines.length - TAIL_WINDOW_LINES);
  const candidates: RuleCandidate[] = [];

  for (let i = tailStart; i < lines.length; i++) {
    const line = lines[i]!;
    const topMatch = line.match(TOP_OVERFLOW_RULE_RE);
    if (topMatch) {
      const hiddenLines = Number.parseInt(topMatch[2]!, 10);
      if (hiddenLines > 0) {
        candidates.push({ idx: i, kind: "top_overflow", hiddenLines, indent: topMatch[1]!.length, width: stringDisplayWidth(line.trim()) });
      }
      continue;
    }
    const bottomMatch = line.match(BOTTOM_OVERFLOW_RULE_RE);
    if (bottomMatch) {
      const hiddenLines = Number.parseInt(bottomMatch[2]!, 10);
      if (hiddenLines > 0) {
        candidates.push({ idx: i, kind: "bottom_overflow", hiddenLines, indent: bottomMatch[1]!.length, width: stringDisplayWidth(line.trim()) });
      }
      continue;
    }
    if (HORIZONTAL_RULE_RE.test(line)) {
      candidates.push({ idx: i, kind: "plain", indent: line.length - line.trimStart().length, width: stringDisplayWidth(line.trim()) });
    }
  }

  for (let k = candidates.length - 1; k >= 1; k--) {
    const bottom = candidates[k]!;
    const top = candidates[k - 1]!;
    if (lines.length - 1 - bottom.idx > MAX_BELOW_BOX_LINES) continue;
    if (bottom.idx - top.idx < 2 || bottom.idx - top.idx > MAX_BOX_HEIGHT) continue;
    if (top.kind === "bottom_overflow" || bottom.kind === "top_overflow") continue;
    if (top.kind === "plain" && bottom.kind === "plain") continue;
    if (top.indent !== bottom.indent || Math.abs(top.width - bottom.width) > 2) continue;

    const interior = lines.slice(top.idx + 1, bottom.idx);
    const firstContent = interior.find((l) => !CURSOR_ONLY_RE.test(l));
    if (top.kind === "plain" && (firstContent === undefined || !promptLineRe.test(firstContent))) continue;

    return {
      box: { topIdx: top.idx, bottomIdx: bottom.idx, interior, rawInterior: rawLines.slice(top.idx + 1, bottom.idx), isBoxed: false },
      scrolled: {
        topScrolled: top.kind === "top_overflow",
        ...(top.hiddenLines !== undefined ? { topHiddenLines: top.hiddenLines } : {}),
        bottomScrolled: bottom.kind === "bottom_overflow",
        ...(bottom.hiddenLines !== undefined ? { bottomHiddenLines: bottom.hiddenLines } : {}),
        ruleWidth: Math.max(top.width, bottom.width),
      },
    };
  }
  return null;
}

/** Extract body text from a top-scrolled Claude composer (`❯` scrolled off top, or `!` pinned at col 0/1). */
export function extractScrolledBoxBody(
  screen: NormalizedScreen,
  box: FramedBox,
): { readonly isBashMode: boolean; readonly text: string } | null {
  const firstIdx = box.interior.findIndex((line) => !CURSOR_ONLY_RE.test(line));
  if (firstIdx < 0) return { isBashMode: false, text: "" };

  const firstPlain = box.interior[firstIdx]!;
  const bashMatch = firstPlain.match(PINNED_BASH_PROMPT_RE);
  const isBashMode = bashMatch !== null;

  const plainParts: string[] = [];
  const firstBody = isBashMode ? stripPromptLineCursors(bashMatch[1]!) : stripLineCursors(firstPlain).trim();
  if (firstBody.length > 0) plainParts.push(firstBody);
  for (let i = firstIdx + 1; i < box.interior.length; i++) {
    const cleaned = stripLineCursors(box.interior[i]!).trim();
    if (cleaned.length > 0) plainParts.push(cleaned);
  }
  const plainText = plainParts.join("\n");
  if (!screen.hasAnsiSgr) return { isBashMode, text: plainText };

  const sgrState = computeSgrStateBeforeLine(screen.rawLines, box.topIdx + 1 + firstIdx);
  const nonDimParts: string[] = [];
  for (let i = firstIdx; i < box.rawInterior.length; i++) {
    let body = parseAnsiStyledLine(box.rawInterior[i]!, sgrState).nonDim;
    if (i === firstIdx && isBashMode) {
      const m = body.match(PINNED_BASH_PROMPT_RE);
      body = m ? stripPromptLineCursors(m[1]!) : stripLineCursors(body).trim();
    } else {
      body = stripLineCursors(body).trim();
    }
    if (body.length > 0) nonDimParts.push(body);
  }
  const nonDimText = nonDimParts.join("\n");
  return { isBashMode, text: nonDimText.length > 0 ? nonDimText : plainText };
}

/**
 * Detect Codex's right-edge scrollbar (`↑` on row 1, `↓` on last row) pinned to `ruleWidth`
 * (within 1 col) after whitespace, so literal user `↑`/`↓` inside prompt text is never stripped.
 */
export function detectCodexScrollbar(
  screen: NormalizedScreen,
  box: FramedBox,
  draftText: string,
): { readonly scrolled: ScrolledComposerInfo; readonly text: string } | null {
  if (box.isBoxed || box.interior.length < MIN_SCROLLED_VISIBLE_LINES) return null;
  const ruleWidth = Math.max(
    stringDisplayWidth(screen.lines[box.topIdx]?.trim() ?? ""),
    stringDisplayWidth(screen.lines[box.bottomIdx]?.trim() ?? ""),
  );
  if (ruleWidth < 8) return null;

  const firstInterior = box.interior[0]!;
  const lastInterior = box.interior[box.interior.length - 1]!;
  const firstWidth = stringDisplayWidth(firstInterior);
  const lastWidth = stringDisplayWidth(lastInterior);

  const topScrolled = /\s+↑$/.test(firstInterior) && firstWidth >= ruleWidth - 1 && firstWidth <= ruleWidth;
  const bottomScrolled = /\s+↓$/.test(lastInterior) && lastWidth >= ruleWidth - 1 && lastWidth <= ruleWidth;
  if (!topScrolled && !bottomScrolled) return null;

  const textLines = draftText.split("\n");
  if (topScrolled && textLines.length > 0 && (!screen.hasAnsiSgr || /\s{2,}↑$/.test(textLines[0]!))) {
    textLines[0] = textLines[0]!.replace(/\s+↑$/, "").trimEnd();
  }
  if (bottomScrolled && textLines.length > 0 && (!screen.hasAnsiSgr || /\s{2,}↓$/.test(textLines[textLines.length - 1]!))) {
    textLines[textLines.length - 1] = textLines[textLines.length - 1]!.replace(/\s+↓$/, "").trimEnd();
  }
  return { scrolled: { topScrolled, bottomScrolled, ruleWidth }, text: textLines.filter((l) => l.length > 0).join("\n") };
}

/** Detect Antigravity (`agy`) scrolled composer indicators (`> ↑ N more lines` / `↓ M more lines`). */
export function detectAgyScrolledComposer(
  screen: NormalizedScreen,
  box: FramedBox,
  prompt: ExtractedPrompt,
): { readonly scrolled: ScrolledComposerInfo; readonly text: string } | null {
  const nonEmptySubsequent = prompt.subsequentLines.filter((l) => l.length > 0);
  const topMatch = prompt.firstLineText.trim().match(AGY_TOP_SCROLL_LINE_RE);
  const topHiddenLines = topMatch ? Number.parseInt(topMatch[1]!, 10) : undefined;
  const topScrolled = topHiddenLines !== undefined && topHiddenLines > 0 && nonEmptySubsequent.length >= 1;

  const bottomMatch = nonEmptySubsequent.at(-1)?.match(AGY_BOTTOM_SCROLL_LINE_RE);
  const bottomHiddenLines = bottomMatch ? Number.parseInt(bottomMatch[1]!, 10) : undefined;
  const bottomScrolled =
    bottomHiddenLines !== undefined &&
    bottomHiddenLines > 0 &&
    (topScrolled ? nonEmptySubsequent.length >= 2 : prompt.firstLineText.trim().length > 0 || nonEmptySubsequent.length >= 2);
  if (!topScrolled && !bottomScrolled) return null;

  const ruleWidth = Math.max(
    stringDisplayWidth(screen.lines[box.topIdx]?.trim() ?? ""),
    stringDisplayWidth(screen.lines[box.bottomIdx]?.trim() ?? ""),
  );
  if (ruleWidth < 8) return null;

  const bodyLines: string[] = [];
  if (!topScrolled && prompt.firstLineText.trim().length > 0) bodyLines.push(prompt.firstLineText.trim());
  const endSub = bottomScrolled ? nonEmptySubsequent.length - 1 : nonEmptySubsequent.length;
  for (let i = 0; i < endSub; i++) bodyLines.push(nonEmptySubsequent[i]!);
  if (bodyLines.length === 0) return null;

  return {
    scrolled: {
      topScrolled,
      ...(topScrolled && topHiddenLines !== undefined ? { topHiddenLines } : {}),
      bottomScrolled,
      ...(bottomScrolled && bottomHiddenLines !== undefined ? { bottomHiddenLines } : {}),
      ruleWidth,
    },
    text: bodyLines.join("\n"),
  };
}

/** Match visible scrolled lines as a strict O(N) wrapped-segment suffix of `expectedText`, returning `hiddenPrefix`. */
function matchScrolledTailSuffix(visibleLines: readonly string[], expectedText: string): string | null {
  const rawExpected = expectedText.replace(/\r\n?/g, "\n");
  let pos = rawExpected.length;
  while (pos > 0 && /\s/.test(rawExpected[pos - 1]!)) pos--;
  if (pos === 0) return null;

  for (let i = visibleLines.length - 1; i >= 0; i--) {
    const seg = normalizeComparisonText(visibleLines[i]!);
    if (seg.length === 0) return null;
    if (i < visibleLines.length - 1) {
      while (pos > 0 && /\s/.test(rawExpected[pos - 1]!)) pos--;
    }
    let segIdx = seg.length;
    while (segIdx > 0) {
      if (pos <= 0) return null;
      const targetChar = seg[segIdx - 1]!;
      if (targetChar === " ") {
        if (!/[ \t]/.test(rawExpected[pos - 1]!)) return null;
        while (pos > 0 && /[ \t]/.test(rawExpected[pos - 1]!)) pos--;
      } else {
        if (rawExpected[pos - 1] !== targetChar) return null;
        pos--;
      }
      segIdx--;
    }
  }

  // Strip the single wrap separator (one `\n`, or one horizontal space/tab) before the first visible line.
  if (pos > 0 && (rawExpected[pos - 1] === "\n" || rawExpected[pos - 1] === " " || rawExpected[pos - 1] === "\t")) {
    pos--;
  }
  return rawExpected.slice(0, pos);
}

/**
 * Verify a scrolled composer's visible tail against `expectedText` (fail-closed on any violation):
 * 1. Positive pre-paste empty-box proof (`options?.preBoxVerifiedEmpty === true`).
 * 2. Bottom-anchored only (`topScrolled === true && bottomScrolled === false`).
 * 3. Visible viewport sanity (`>= 3` visible lines).
 * 4. Strict exact wrapped-segment suffix match leaving a non-empty `hiddenPrefix`.
 * 5. Display-width-aware hidden-row bounds whenever `topHiddenLines` is reported.
 */
export function verifyScrolledComposerMatch(
  visibleText: string,
  expectedText: string,
  scrolled: ScrolledComposerInfo,
  options?: VerifyPastedInputOptions,
): boolean {
  if (options?.preBoxVerifiedEmpty !== true) return false;
  if (!scrolled.topScrolled || scrolled.bottomScrolled) return false;

  const visibleLines = visibleText.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  if (visibleLines.length < MIN_SCROLLED_VISIBLE_LINES) return false;

  const hiddenPrefix = matchScrolledTailSuffix(visibleLines, expectedText);
  if (hiddenPrefix === null || hiddenPrefix.trim().length === 0) return false;

  if (scrolled.topHiddenLines !== undefined) {
    if (!Number.isInteger(scrolled.topHiddenLines) || scrolled.topHiddenLines <= 0) return false;
    const minContentWidth = Math.max(8, scrolled.ruleWidth - 6);
    const minRows = estimateCharWrapRows(hiddenPrefix, Math.max(8, scrolled.ruleWidth));
    const wordWrapMax = estimateWordWrapRows(hiddenPrefix, minContentWidth);
    const attachmentExtra =
      options.allowLeadingAttachments === true
        ? estimateAttachmentExtraRows(options.expectedAttachmentPaths, minContentWidth)
        : 0;
    const maxRows = wordWrapMax + Math.max(2, Math.ceil(wordWrapMax * 0.05)) + attachmentExtra;
    if (scrolled.topHiddenLines < minRows || scrolled.topHiddenLines > maxRows) return false;
  }

  return true;
}
