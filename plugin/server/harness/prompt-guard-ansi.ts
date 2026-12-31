import { stripAnsi } from "../backend/shell-quote.js";

export const BOX_SIDE_RE = /^\s*[│┃](.*)[│┃]\s*$/;

const ANSI_SGR_PRESENT_RE = /\x1b\[[0-9;]*m/;

// ---------------------------------------------------------------------------
// ANSI SGR style tracking (distinguishes dim/gray placeholder text from real drafts)
// ---------------------------------------------------------------------------

export interface SgrState {
  dim: boolean;
  mutedGray: boolean;
  /** An explicit foreground colour is set (any but the terminal's default). */
  colored: boolean;
  /** The SGR parameters of an explicit 256-colour or truecolor foreground (`38;2;r;g;b`), else empty. */
  foreground: string;
  inverse: boolean;
  /** A background colour is set. */
  background: boolean;
}

export function initialSgrState(): SgrState {
  return { dim: false, mutedGray: false, colored: false, foreground: "", inverse: false, background: false };
}

export interface ParsedAnsiLine {
  plain: string;
  /** Visible characters rendered WITHOUT dim/faint or muted-gray placeholder styling. */
  nonDim: string;
  /** True when at least one non-whitespace character on this line had dim/muted-gray styling. */
  hadDimChars: boolean;
}

/**
 * Truecolor grey band treated as placeholder styling. The lower bound keeps black and near-black
 * foregrounds (normal text on light themes, e.g. `#000` / `#333`) from being mistaken for a dim
 * placeholder, which would hide a real draft; placeholder greys sit well above it (`#666`–`#aaa`).
 */
const MUTED_RGB_MIN = 80;
const MUTED_RGB_MAX = 170;

function isMutedRgb(r: number, g: number, b: number): boolean {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max - min <= 24 && min >= MUTED_RGB_MIN && max <= MUTED_RGB_MAX;
}

function applySgrCodes(codes: readonly number[], state: SgrState): void {
  if (codes.length === 0) {
    Object.assign(state, initialSgrState());
    return;
  }
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if ((code >= 30 && code <= 38) || (code >= 90 && code <= 97)) state.colored = true;
    if ((code >= 30 && code <= 39) || (code >= 90 && code <= 97)) state.foreground = "";
    if ((code >= 40 && code <= 48) || (code >= 100 && code <= 107)) state.background = true;
    else if (code === 49) state.background = false;
    if (code === 0) {
      Object.assign(state, initialSgrState());
    } else if (code === 7 || code === 27) {
      state.inverse = code === 7;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 22) {
      state.dim = false;
    } else if (code === 39) {
      state.mutedGray = false;
      state.colored = false;
    } else if (code === 90) {
      state.mutedGray = true;
    } else if ((code >= 30 && code <= 37) || (code >= 91 && code <= 97)) {
      state.mutedGray = false;
    } else if (code === 38) {
      const mode = codes[i + 1];
      if (mode === 5 || mode === 2) state.foreground = codes.slice(i, i + (mode === 2 ? 5 : 3)).join(";");
      if (mode === 5 && i + 2 < codes.length) {
        const n = codes[i + 2]!;
        state.mutedGray = n === 8 || (n >= 236 && n <= 250);
        i += 2;
      } else if (mode === 2 && i + 4 < codes.length) {
        state.mutedGray = isMutedRgb(codes[i + 2]!, codes[i + 3]!, codes[i + 4]!);
        i += 4;
      }
    } else if (code === 48) {
      // Skip background extended color parameters without altering foreground state.
      const mode = codes[i + 1];
      if (mode === 5) i += 2;
      else if (mode === 2) i += 4;
    }
  }
}

/**
 * Consume one escape sequence starting at `rawLine[start] === "\x1b"`, applying any SGR codes to
 * `state`, and return the index of the sequence's last character.
 * Handles CSI (`ESC [ … final`), OSC (`ESC ] … BEL|ST`, e.g. OSC 8 hyperlinks) and 2-byte ESC sequences.
 */
function consumeEscapeSequence(rawLine: string, start: number, state: SgrState): number {
  const next = rawLine[start + 1];
  if (next === "[") {
    // CSI sequence: ESC [ <params> <final byte 0x40..0x7E>
    let j = start + 2;
    while (j < rawLine.length) {
      const code = rawLine.charCodeAt(j);
      if (code >= 0x40 && code <= 0x7e) break;
      j++;
    }
    if (j < rawLine.length && rawLine[j] === "m") {
      const paramStr = rawLine.slice(start + 2, j);
      const codes =
        paramStr.length === 0
          ? [0]
          : paramStr.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));
      if (codes.every((n) => Number.isFinite(n))) {
        applySgrCodes(codes, state);
      }
    }
    return j;
  }
  if (next === "]") {
    // OSC sequence: terminated by BEL (\x07) or ST (ESC \).
    let j = start + 2;
    while (j < rawLine.length) {
      if (rawLine[j] === "\x07") break;
      if (rawLine[j] === "\x1b" && rawLine[j + 1] === "\\") {
        j++;
        break;
      }
      j++;
    }
    return j;
  }
  // Other 2-byte ESC sequence.
  return start + 1 < rawLine.length ? start + 1 : start;
}

/**
 * The single CSI/OSC walker shared by every ANSI line parser: walks `rawLine`, keeping `state` in
 * sync with SGR codes, and calls `visit` for each visible character with its index in `rawLine`.
 */
export function walkAnsiLine(
  rawLine: string,
  state: SgrState,
  visit: (ch: string, index: number) => void,
): void {
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i]!;
    if (ch === "\x1b") {
      i = consumeEscapeSequence(rawLine, i, state);
      continue;
    }
    visit(ch, i);
  }
}

/** Accumulates visible characters into plain / non-dim text according to the current SGR state. */
function createStyledTextCollector(state: SgrState): {
  push: (ch: string) => void;
  result: () => ParsedAnsiLine;
} {
  let plain = "";
  let nonDim = "";
  let hadDimChars = false;
  return {
    push(ch) {
      plain += ch;
      if (!state.dim && !state.mutedGray) {
        nonDim += ch;
      } else if (!/\s/.test(ch)) {
        hadDimChars = true;
      }
    },
    result: () => ({ plain: plain.trimEnd(), nonDim: nonDim.trimEnd(), hadDimChars }),
  };
}

/**
 * Walk a single terminal line with ANSI escape sequences, returning its stripped plain text
 * alongside the subset of characters rendered with non-dim/non-placeholder foreground styling.
 */
export function parseAnsiStyledLine(rawLine: string, state: SgrState): ParsedAnsiLine {
  const collector = createStyledTextCollector(state);
  walkAnsiLine(rawLine, state, (ch) => collector.push(ch));
  return collector.result();
}

/** Index of the last `│`/`┃` in a raw line (the right box border), or `rawLine.length` if none. */
function findRightBorderIndex(rawLine: string): number {
  for (let k = rawLine.length - 1; k >= 0; k--) {
    const ch = rawLine[k]!;
    if (ch === "│" || ch === "┃") return k;
  }
  return rawLine.length;
}

export interface NormalizedScreen {
  lines: string[];
  rawLines: string[];
  hasAnsiSgr: boolean;
}

export function normalizeScreen(screenText: string): NormalizedScreen {
  const hasAnsiSgr = ANSI_SGR_PRESENT_RE.test(screenText);
  const rawLines = screenText.replace(/\r\n?/g, "\n").split("\n");
  const lines = rawLines.map((line) => stripAnsi(line).trimEnd());
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
    rawLines.pop();
  }
  return { lines, rawLines, hasAnsiSgr };
}

/**
 * Compute the inherited ANSI SGR state at the start of `targetLineIdx` by walking all preceding
 * lines from the top of the captured viewport (`tmux capture-pane -e` emits only cell-to-cell SGR
 * deltas and does not reset attributes at line endings).
 */
export function computeSgrStateBeforeLine(rawLines: readonly string[], targetLineIdx: number): SgrState {
  const state = initialSgrState();
  const limit = Math.min(targetLineIdx, rawLines.length);
  for (let i = 0; i < limit; i++) {
    parseAnsiStyledLine(rawLines[i]!, state);
  }
  return state;
}

/**
 * Strip the leading box border (`│`/`┃`) and prompt glyph from a raw ANSI line while preserving
 * SGR state across the entire prefix (and skipping any trailing box border char) so inherited
 * dim/gray attributes from above or from the border remain accurate.
 */
export function parseAfterPromptGlyphAnsi(
  rawLine: string,
  promptLineRe: RegExp,
  state: SgrState,
  stripOuterBoxSides = false,
): ParsedAnsiLine {
  const plain = stripAnsi(rawLine).trimEnd();
  const interiorPlain = stripOuterBoxSides ? (plain.match(BOX_SIDE_RE)?.[1] ?? plain) : plain;
  const match = interiorPlain.match(promptLineRe);
  if (!match) {
    return parseAnsiStyledLine(rawLine, state);
  }
  const glyph = match[1]!;
  // If boxed, skip the right `│` border (and anything after it) so it is not counted as content.
  const rightBorderIdx = stripOuterBoxSides ? findRightBorderIndex(rawLine) : rawLine.length;
  let seenLeftBorder = !stripOuterBoxSides;
  let seenGlyph = false;
  const collector = createStyledTextCollector(state);
  walkAnsiLine(rawLine, state, (ch, i) => {
    if (i >= rightBorderIdx) return;
    if (!seenLeftBorder) {
      if (ch === "│" || ch === "┃") seenLeftBorder = true;
      return;
    }
    if (!seenGlyph) {
      if (ch === glyph) seenGlyph = true;
      return;
    }
    collector.push(ch);
  });
  return collector.result();
}

export function parseBoxContinuationLineAnsi(
  rawLine: string,
  state: SgrState,
  stripOuterBoxSides: boolean,
): ParsedAnsiLine {
  if (!stripOuterBoxSides) {
    return parseAnsiStyledLine(rawLine, state);
  }
  const rightBorderIdx = findRightBorderIndex(rawLine);
  let seenLeftBorder = false;
  const collector = createStyledTextCollector(state);
  walkAnsiLine(rawLine, state, (ch, i) => {
    if (i >= rightBorderIdx) return;
    if (!seenLeftBorder) {
      if (ch === "│" || ch === "┃") seenLeftBorder = true;
      return;
    }
    collector.push(ch);
  });
  return collector.result();
}

/**
 * For a TUI that writes the terminal's own foreground as an explicit colour: takes the colour of the padding cell after
 * the glyph on each prompt row and rewrites it, wherever it is set, to the default foreground (`39`).
 */
export function readPromptForegroundAsDefault(screen: string, promptLineRe: RegExp): string {
  const state = initialSgrState();
  const found = new Set<string>();
  for (const line of screen.split("\n")) {
    const isPrompt = promptLineRe.test(stripAnsi(line).trimEnd());
    let column = 0;
    let glyphColumn = -1;
    walkAnsiLine(line, state, (ch) => {
      if (isPrompt && glyphColumn < 0 && ch.trim() !== "") glyphColumn = column;
      // Only a blank cell is padding: an animation may draw its own coloured glyph there.
      else if (glyphColumn >= 0 && column === glyphColumn + 1 && /\s/.test(ch) && state.foreground) found.add(state.foreground);
      column++;
    });
  }
  if (found.size === 0) return screen;
  return screen.replace(/\x1b\[([0-9;]*)m/g, (_sgr, params: string) => {
    let bounded = `;${params};`;
    for (const foreground of found) bounded = bounded.replaceAll(`;${foreground};`, ";39;");
    return `\x1b[${bounded.slice(1, -1)}m`;
  });
}
