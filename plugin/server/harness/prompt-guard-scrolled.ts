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
const MIN_COMPOSER_COLS = 8;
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

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Drawn two columns wide as a whole, however many code points it has (`✅`, `👩‍💻`, `❤️`). */
const EMOJI_GRAPHEME_RE = /\p{Emoji_Presentation}|\ufe0f/u;

function graphemeWidth(grapheme: string): number {
  if (grapheme.length === 1) return charDisplayWidth(grapheme);
  if (EMOJI_GRAPHEME_RE.test(grapheme)) return 2;
  let width = 0;
  for (const ch of grapheme) width += charDisplayWidth(ch);
  return width;
}

export function stringDisplayWidth(text: string): number {
  let width = 0;
  for (const { segment } of graphemes.segment(text)) width += graphemeWidth(segment);
  return width;
}

type WrapWord = { readonly space: boolean; readonly width: number; readonly cells: ReadonlyArray<readonly [string, number]> };

function splitWrapWords(line: string): WrapWord[] {
  return (line.match(/\s+|\S+/g) ?? []).map((part) => {
    const cells = Array.from(graphemes.segment(part), ({ segment }) => [segment, graphemeWidth(segment)] as const);
    return { space: /^\s/.test(part), width: cells.reduce((sum, [, w]) => sum + w, 0), cells };
  });
}

/**
 * Word-wrap `paragraphs` to `cols` columns. A word longer than a row starts on a row of its own or, with `fillRow`, on
 * the current row unless that takes an extra row (Claude Code). TUIs differ in this.
 */
function wrapRows(paragraphs: readonly WrapWord[][], cols: number, fillRow: boolean): string[] {
  const rows: string[] = [];
  for (const words of paragraphs) {
    let row = "";
    let col = 0;
    const newRow = () => {
      rows.push(row);
      row = "";
      col = 0;
    };
    for (const word of words) {
      if (!word.space && col > 0 && col + word.width > cols) {
        const breaksHere = 1 + Math.floor((word.width - (cols - col) - 1) / cols);
        const breaksOnNewRow = Math.floor((word.width - 1) / cols);
        if (word.width <= cols || !fillRow || breaksOnNewRow < breaksHere) newRow();
      }
      for (const [text, width] of word.cells) {
        if (col + width > cols) {
          newRow();
          // The space at which a row breaks is not drawn on the next one.
          if (word.space) continue;
        }
        row += text;
        col += width;
      }
    }
    rows.push(row);
  }
  return rows.map(normalizeComparisonText);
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
  // The visible rows may all be blank; that is still a draft, never an empty box.
  const hasRows = nonEmptySubsequent.length >= 1 || prompt.subsequentLines.length >= 2;
  const topScrolled = topHiddenLines !== undefined && topHiddenLines > 0 && hasRows;

  const bottomMatch = nonEmptySubsequent.at(-1)?.match(AGY_BOTTOM_SCROLL_LINE_RE);
  const bottomHiddenLines = bottomMatch ? Number.parseInt(bottomMatch[1]!, 10) : undefined;
  const bottomScrolled =
    bottomHiddenLines !== undefined &&
    bottomHiddenLines > 0 &&
    (topScrolled || prompt.firstLineText.trim().length > 0 || prompt.subsequentLines.length >= 2);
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

/** How many columns narrower than its frame a composer's text can be (prompt glyph, padding, cursor column). */
const MAX_COMPOSER_INSET = 6;

/** Claude Code draws composed characters (NFC), and tmux leaves out the skin tone of an emoji. */
const toDrawnForm = (text: string): string => text.normalize("NFC").replace(/\p{Emoji_Modifier}/gu, "");

/** Whether the last non-empty `rows` are exactly `visible`, with `hidden` rows before them. */
function endsWithVisibleRows(rows: readonly string[], visible: readonly string[], hidden: number): boolean {
  let i = rows.length;
  for (let v = visible.length - 1; v >= 0; v--) {
    do i--;
    while (i >= 0 && rows[i] === "");
    if (i < 0 || rows[i] !== visible[v]) return false;
  }
  if (hidden === i) return true;
  // Empty rows at the top of the viewport are not part of `visible`.
  return hidden < i && rows.slice(hidden, i).every((row) => row === "");
}

/**
 * Whether a scrolled composer holds exactly what was in it before the paste plus `expectedText`. Only its last rows are
 * visible, so the text is wrapped again: at some width both every visible row and the number of hidden rows must match.
 * Refused when the earlier content is unknown, when rows are hidden below, and when the TUI does not say how many rows
 * are hidden (Codex): then nothing tells our text from our text plus something typed before it.
 */
export function verifyScrolledComposerMatch(
  visibleText: string,
  expectedText: string,
  scrolled: ScrolledComposerInfo,
  options?: VerifyPastedInputOptions,
): boolean {
  const before = options?.preBoxText;
  if (before === undefined || before.includes("\n")) return false;
  if (!scrolled.topScrolled || scrolled.bottomScrolled || !scrolled.topHiddenLines) return false;

  const visible = toDrawnForm(visibleText).split("\n").map(normalizeComparisonText).filter((line) => line.length > 0);
  if (visible.length < MIN_SCROLLED_VISIBLE_LINES) return false;

  const text = toDrawnForm(expectedText.replace(/\r\n?/g, "\n"));
  for (const full of before === "" ? [text] : [`${before} ${text}`, before + text]) {
    const paragraphs = full.split("\n").map(splitWrapWords);
    for (let inset = 0; inset <= MAX_COMPOSER_INSET; inset++) {
      const cols = scrolled.ruleWidth - inset;
      if (cols < MIN_COMPOSER_COLS) break;
      for (const fillRow of [false, true]) {
        if (endsWithVisibleRows(wrapRows(paragraphs, cols, fillRow), visible, scrolled.topHiddenLines)) return true;
      }
    }
  }
  return false;
}
