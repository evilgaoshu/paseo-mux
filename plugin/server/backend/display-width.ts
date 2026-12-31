/** Terminal column widths of screen text, shared by the backends and the harness adapters. */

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

export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Drawn two columns wide as a whole, however many code points it has (`✅`, `👩‍💻`, `❤️`). */
const EMOJI_GRAPHEME_RE = /\p{Emoji_Presentation}|\ufe0f/u;

export function graphemeWidth(grapheme: string): number {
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
