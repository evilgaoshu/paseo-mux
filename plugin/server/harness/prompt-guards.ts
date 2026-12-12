import { findDisallowedControlChar, stripAnsi } from "../backend/shell-quote.js";

export type GuardedPromptHarnessId = "claude" | "codex" | "agy";

export type CompletionMenuKind = "slash" | "mention" | "other";

export type ParsedInputBox =
  | { kind: "empty" }
  | { kind: "draft"; text: string }
  | { kind: "bash_mode"; text: string }
  | {
      kind: "completion_menu";
      text: string;
      menuKind?: CompletionMenuKind;
      /** Lowercased commands (primary + parenthetical aliases) accepted by an explicitly cursor-highlighted slash row. */
      highlightedSlashCommands?: readonly string[];
    }
  | { kind: "unknown"; /** True when the box chrome was recognised but unstyled single-line text could be a placeholder. */ boxRecognised?: true };

export interface ParseInputBoxOptions {
  /**
   * When `false` (default, used for pre-send checks), unrecognized single-line text in an input box
   * with NO ANSI color attributes returns `unknown` instead of `draft`, so gray placeholder suggestions
   * on non-ANSI backends never lock the user out.
   * When `true` (used by post-paste `verifyPastedInput`), single-line unstyled text is returned as
   * `draft` so it can be compared verbatim against the expected pasted prompt.
   */
  allowUnstyledSingleLineDraft?: boolean;
}

export type PastedInputFailureReason =
  | "completion_menu"
  | "bash_mode"
  | "mismatch"
  | "unrecognised";

export type PastedInputCheck =
  | { ok: true }
  | { ok: false; reason: PastedInputFailureReason; detail?: string };

export interface VerifyPastedInputOptions {
  allowLeadingAttachments?: boolean;
  /** Exact attachment file paths pasted before follow-up text; strictly allowlisted in leading prefixes. */
  expectedAttachmentPaths?: readonly string[];
}

export type LexicalHazard =
  | { kind: "trailing_mention"; token: string }
  | { kind: "leading_bang"; token: "!" }
  | { kind: "control_char"; codePoint: number };

export type WrittenNotSubmittedReason =
  | PastedInputFailureReason
  | "screen_changed"
  | "process_changed"
  | "unavailable";

/** Describes what actually landed in the terminal input box before delivery stopped. */
export type WrittenNotSubmittedSubject = "text" | "images" | "images_and_text";

// ---------------------------------------------------------------------------
// Shared structural & normalization patterns
// ---------------------------------------------------------------------------

const TAIL_WINDOW_LINES = 120;
const MAX_BOX_HEIGHT = 80;
const MAX_BELOW_BOX_LINES = 20;

const HORIZONTAL_RULE_RE = /^\s*[─━═]{8,}\s*$/;
const BOX_TOP_RE = /^\s*[╭┌][─━═]{6,}[╮┐]\s*$/;
const BOX_BOTTOM_RE = /^\s*[╰└][─━═]{6,}[╯┘]\s*$/;
const BOX_SIDE_RE = /^\s*[│┃](.*)[│┃]\s*$/;

/** A single block-cursor glyph (the terminal cursor occupies exactly one cell). */
const LEADING_BLOCK_CURSOR_RE = /^[█▏▎▍▌▋▊▉]/;
const TRAILING_BLOCK_CURSOR_RE = /[█▏▎▍▌▋▊▉]$/;
const CURSOR_ONLY_RE = /^\s*[█▏▎▍▌▋▊▉]?\s*$/;

const ANSI_SGR_PRESENT_RE = /\x1b\[[0-9;]*m/;

/** Matches approval / permission / workspace-trust dialog questions (aligned with `tui-approvals.ts`). */
const APPROVAL_QUESTION_RE =
  /(?:do you want to [^?\n]+\?|would you like to [^?\n]+\?|allow [^?\n]+\?|requesting permission[^\n]*|(?:do you )?trust [^?\n]+\?)/i;
const APPROVAL_FOOTER_RE =
  /(?:esc\s+to\s+cancel|press\s+enter\s+to\s+confirm|enter\s+(?:to\s+)?confirm|tab\s+(?:to\s+)?amend|esc\s+(?:to\s+)?skip)/i;
const NUMBERED_OPTION_RE = /^\s*(?:[❯›>▶➤]\s*)?\d+[.)]\s+\S/;
const CURSOR_ON_NUMBERED_OPTION_RE = /^\s*[❯›>▶➤]\s*\d+[.)]\s+\S/;

/** Explicit completion popup footer/hint markers (including real Codex `enter/tab insert · esc close · ↑/↓ select`). */
const COMPLETION_HINT_RE =
  /(?:\btab\s+to\s+(?:auto)?complete\b|\benter\/tab\s+insert\b|\besc\s+close\b|\bselect\s+(?:a\s+)?(?:file|command|item)\b|↑\s*\/\s*↓|↑↓)/i;

/**
 * Slash command completion candidate row, including real Claude Code alias syntax
 * (e.g. `  ❯ /usage (cost)   Show session cost…`, `  /compact   Compact conversation`, `› /status  show…`).
 */
const SLASH_COMPLETION_ROW_RE =
  /^\s*(?:[❯›>▶]\s+)?\/[A-Za-z][A-Za-z0-9:_-]*(?:\s+\([^)\n]+\))?(?:\s{2,}\S.*|\s*)$/;

/** Cursor-highlighted slash command row used to verify Enter will execute the exact typed command (not a prefix completion). */
const HIGHLIGHTED_SLASH_ROW_RE =
  /^\s*[❯›>▶]\s+(\/[A-Za-z][A-Za-z0-9:_-]*)(?:\s+\(([^)\n]+)\))?(?:\s{2,}\S.*|\s*)$/;

/**
 * A parenthetical after a highlighted slash command is read as aliases only when it is wholly a
 * comma-separated list of command names (`(cost)`, `(reset, new)`, `(/q)`); anything else such as
 * `(current: opus)` or `(runs the tests)` is a label, not an alias, and grants nothing.
 */
const SLASH_ALIAS_TOKEN_SRC = String.raw`\/?[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*`;
const SLASH_ALIAS_LIST_RE = new RegExp(String.raw`^\s*${SLASH_ALIAS_TOKEN_SRC}(?:\s*,\s*${SLASH_ALIAS_TOKEN_SRC})*\s*$`);
/** Source/status tags Claude Code and others render in parentheses next to a command name; never aliases. */
const SLASH_LABEL_WORDS = new Set(["user", "project", "local", "mcp", "plugin", "builtin", "beta", "experimental", "deprecated"]);

/** Bare slash command prompt with no arguments (e.g. `/cost`, `/status`, `/compact`). */
const BARE_SLASH_COMMAND_RE = /^\/[A-Za-z][A-Za-z0-9:_-]*$/;

/** Real Claude Code `@file` completion row rendered above the input box (`    + path/to/file.ts`). */
const CLAUDE_FILE_PLUS_ROW_RE = /^\s*(?:[❯›>▶]\s+)?\+\s+(\S.*)$/;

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

/** Real Claude Code `+ foo.txt` / `+ path/to/file.md` completion row. */
function isClaudeFilePlusRow(line: string): boolean {
  const match = line.match(CLAUDE_FILE_PLUS_ROW_RE);
  if (!match) return false;
  return isFileOrMentionCandidateLine(match[1]!);
}

/**
 * Trailing `@mention` lexical hazard (excludes email addresses like `user@example.com`).
 * Unicode-aware: `@文档/设计.md` or `@café` opens the TUI's mention menu just like ASCII paths.
 */
const TRAILING_MENTION_RE = /(?:^|[\s([{"'])(@[\p{L}\p{M}\p{N}._/-]*)$/u;

/** Collapsed paste badges emitted by Claude Code (`[Pasted text #1 +12 lines]` / `[Pasted text #1]`) and Codex (`[Pasted Content 1234 chars]`). */
const CLAUDE_PASTED_BADGE_RE = /^\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;
const CLAUDE_TRAILING_PASTED_BADGE_RE = /^([\s\S]*?)\[Pasted text #\d+(?: \+(\d+) lines?)?\]$/;
const CODEX_PASTED_BADGE_RE = /^\[Pasted Content (\d+) chars?\]$/i;
const CODEX_TRAILING_PASTED_BADGE_RE = /^([\s\S]*?)\[Pasted Content (\d+) chars?\]$/i;
const LONG_PASTE_COLLAPSE_MIN_CHARS = 200;

/** Recognised TUI image attachment chip tokens allowed in leading prefixes when `allowLeadingAttachments` is true. */
const ATTACHMENT_CHIP_RE = /^(?:\[(?:Image|image|Attached image)(?:\s+#?\d+|\s*:\s*[^\]]+)?\]|<image(?:\s+\d+)?>)/;

// ---------------------------------------------------------------------------
// Per-harness prompt, placeholder, and footer patterns
// ---------------------------------------------------------------------------

const CLAUDE_PROMPT_LINE_RE = /^\s*(❯|>(?!>)|!)(.*)$/;
const CLAUDE_PLACEHOLDER_RE = /^Try\s+(?:"[^"\n]+"|“[^”\n]+”)$/;
const CLAUDE_EXPLICIT_FOOTER_RE =
  /^(?:[⏵⏸◯✓✗⚠!]\s*|>>\s*)?(?:\?\s*for\s+shortcuts\b|.*(?:accept edits|plan mode|manual mode|bypass permissions|shift\+tab\s+to\s+cycle|ctrl\+[a-z]\b|esc\s+to\s+(?:exit|interrupt)|tab\s+to\s+toggle|for\s+bash\s+mode|for\s+commands|for\s+files|context\s+left|auto-compact|background\s+task|press\s+ctrl-?c|thinking\s+(?:on|off)|ultrathink|ide\s+connected))/i;
const CLAUDE_STATUS_BAR_RE =
  /^(?:\S.*(?:·|\b\d+%|\$\d+\.\d+).*|(?:~\/|\/(?:Users|home|var|tmp|opt|etc)\/)\S*(?:\s+\([^)]+\))?(?:\s+.*)?)$/i;

const CODEX_PROMPT_LINE_RE = /^\s*([›!])(.*)$/;
const CODEX_UNBORDERED_PROMPT_RE = /^(?:\s*(›)|\s?(!))(.*)$/;
const CODEX_PLACEHOLDER_RE =
  /^(?:improve documentation in @filename|explain this codebase|find and fix a bug in @filename|write tests for @filename|summarize recent commits|ask codex to do anything|implement \{feature\})\.?$/i;
const CODEX_BASH_PLACEHOLDER_RE = /^run a local shell command\.?$/i;
/** Unicode Braille Patterns (`U+2800–U+28FF`), used by Codex's startup particle splash animation. */
const BRAILLE_CHAR_RE = /[\u2800-\u28ff]/g;

function stripBraille(text: string): string {
  return text.replace(BRAILLE_CHAR_RE, "");
}

/**
 * True when a non-ANSI Codex composer contains ONLY a known static placeholder on its first line
 * (after stripping Codex's startup Braille particle animation `U+2800–U+28FF`) and every
 * subsequent line inside the composer has ONLY Braille characters and whitespace remaining.
 *
 * Intentionally strict: any real draft text (with or without Braille) or Braille-only draft
 * without a known placeholder returns `false` so real user input is never overwritten.
 */
function isCodexPlaceholderWithOptionalBraille(
  firstLineText: string,
  subsequentLines: readonly string[],
): boolean {
  if (!CODEX_PLACEHOLDER_RE.test(stripBraille(firstLineText).trim())) {
    return false;
  }
  return subsequentLines.every((line) => stripBraille(line).trim() === "");
}
const CODEX_EXPLICIT_FOOTER_RE =
  /^(?:(?!\s*[›!]).)*(?:\?\s*for\s+shortcuts\b|\b\d+%\s*(?:context\s+)?left\b|\btab\s+to\s+queue\b|\bctrl\+[a-z]\b|\benter\s+to\s+steer\b|\brun\s+a\s+local\s+shell\s+command\b|\b(?:workspace-write|danger-full-access|full\s+access|read-only|on-request|auto-edit)\b|\bcontext\s+left\b|\btokens\s+used\b)/i;
/**
 * Codex status line that replaces the shortcuts hint once text is typed or shell mode is on (real Codex 0.172:
 * `⚠ 2 warnings · f2 to view`, `Shell mode · ⚠ 2 warnings · f2 to view`). Anchored to the whole line.
 */
const CODEX_STATUS_LINE_RE = /^\s*(?=\S)(?:shell\s+mode\s*(?:·\s*)?)?(?:⚠\s*\d+\s+warnings?\s*·\s*f\d+\s+to\s+view)?\s*$/i;
const CODEX_MODEL_FOOTER_RE =
  /^\s*(?:gpt-[a-z0-9._-]+|o[134](?:-[a-z0-9._-]+)?|codex(?:-[a-z0-9._-]+)?)(?:\s*·|\s+\S|\s*$)/i;

const AGY_PROMPT_LINE_RE = /^\s*(>(?!>)|❯|›|!)(.*)$/;
/**
 * Exact idle placeholder strings observed in real Antigravity (`agy 1.5.28`) captures across permission modes.
 * Kept strictly scoped to these observed strings so unknown unstyled text still fails closed as `unknown`.
 */
const AGY_PLACEHOLDER_RE =
  /^(?:Auto mode: edits & safe commands auto-approved|Plan mode: research & plan only|Accept-edits mode: file edits auto-approved) \(shift\+tab to cycle\)$/;
const AGY_EXPLICIT_FOOTER_RE =
  /(?:\?\s*for\s+shortcuts\b|\bshift\+tab\b|\bctrl\+[a-z]\b|\bcontext\b.*\b\d+%|\b\d+%\s*(?:context\s+)?left\b|\bauto\s*·|\bplanning\s*·|\bfast\s*·|\besc\s+to\s+(?:exit|interrupt)\b)/i;
const AGY_STATUS_BAR_RE = /^\s*(?:gemini[\s-]?[0-9a-z._-]*\b.*|\S.*(?:·|\b\d+%|\$\d+\.\d+).*)$/i;

// ---------------------------------------------------------------------------
// ANSI SGR style tracking (distinguishes dim/gray placeholder text from real drafts)
// ---------------------------------------------------------------------------

interface SgrState {
  dim: boolean;
  mutedGray: boolean;
}

interface ParsedAnsiLine {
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
    state.dim = false;
    state.mutedGray = false;
    return;
  }
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!;
    if (code === 0) {
      state.dim = false;
      state.mutedGray = false;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 22) {
      state.dim = false;
    } else if (code === 39) {
      state.mutedGray = false;
    } else if (code === 90) {
      state.mutedGray = true;
    } else if ((code >= 30 && code <= 37) || (code >= 91 && code <= 97)) {
      state.mutedGray = false;
    } else if (code === 38) {
      const mode = codes[i + 1];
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
function walkAnsiLine(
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
function parseAnsiStyledLine(rawLine: string, state: SgrState): ParsedAnsiLine {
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

interface NormalizedScreen {
  lines: string[];
  rawLines: string[];
  hasAnsiSgr: boolean;
}

function normalizeScreen(screenText: string): NormalizedScreen {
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
function computeSgrStateBeforeLine(rawLines: readonly string[], targetLineIdx: number): SgrState {
  const state: SgrState = { dim: false, mutedGray: false };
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
function parseAfterPromptGlyphAnsi(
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

function parseBoxContinuationLineAnsi(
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

// ---------------------------------------------------------------------------
// Line normalization & box extraction helpers
// ---------------------------------------------------------------------------

/**
 * A terminal shows at most one cursor cell, so strip at most ONE trailing block glyph: runs of
 * real `█▌` characters in user text (progress bars, drawings) must survive.
 */
function stripLineCursors(text: string): string {
  return text.trimEnd().replace(TRAILING_BLOCK_CURSOR_RE, "").trimEnd();
}

/** Strip a single block cursor glyph at the start of the prompt text, or else at its end (never both). */
function stripPromptLineCursors(text: string): string {
  const trimmed = text.trim();
  if (LEADING_BLOCK_CURSOR_RE.test(trimmed)) return trimmed.replace(LEADING_BLOCK_CURSOR_RE, "").trim();
  return trimmed.replace(TRAILING_BLOCK_CURSOR_RE, "").trim();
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
  rawInterior: string[];
  /** True when framed by `╭─╮` / `│ ... │` / `╰─╯` (rather than horizontal rules `───`). */
  isBoxed: boolean;
}

function findBottomFramedBox(screen: NormalizedScreen, promptLineRe: RegExp): FramedBox | null {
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

interface ExtractedPrompt {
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

function extractPromptFromBox(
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

interface DetectedOverlay {
  kind: CompletionMenuKind;
  /** Lowercased commands matched by the uniquely cursor-highlighted slash row (empty if none or ambiguous). */
  highlightedSlashCommands?: readonly string[];
}

/**
 * Extract the exact slash command(s) accepted by a uniquely cursor-highlighted slash row in a popup
 * (e.g. `❯ /usage (cost)` -> `["/usage", "/cost"]`; `› /status` -> `["/status"]`).
 * Returns `[]` if zero or multiple cursor-highlighted slash rows are visible (fail-closed).
 */
function extractHighlightedSlashCommands(lines: readonly string[]): string[] {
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
 * Detect whether the non-empty lines below an input box represent a completion overlay
 * rather than normal status/shortcut footer lines.
 */
function detectCompletionOverlayBelow(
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
    }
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

  if (fileRows > 0 && (hasAtTrigger || fileRows >= 2 || cursorRows > 0 || hasHint)) {
    return { kind: "mention" };
  }
  if (slashRows > 0) {
    const highlighted = extractHighlightedSlashCommands(nonEmpty);
    return { kind: "slash", ...(highlighted.length > 0 ? { highlightedSlashCommands: highlighted } : {}) };
  }
  if (cursorRows > 0 || hasHint) {
    const kind = hasAtTrigger ? "mention" : hasSlashTrigger ? "slash" : "other";
    const highlighted = kind === "slash" ? extractHighlightedSlashCommands(nonEmpty) : [];
    return { kind, ...(highlighted.length > 0 ? { highlightedSlashCommands: highlighted } : {}) };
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
function detectCompletionOverlayAbove(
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
  let hasHint = false;

  for (const line of rawAbove) {
    const trimmed = line.trim();
    if (COMPLETION_HINT_RE.test(trimmed)) {
      hasHint = true;
      continue;
    }
    if (SLASH_COMPLETION_ROW_RE.test(line)) {
      slashRows++;
      if (COMPLETION_CURSOR_ROW_RE.test(line)) cursorRows++;
      continue;
    }
    if (footer && (footer.isExplicitFooter(trimmed) || footer.isStatusBar(trimmed))) {
      continue;
    }
    if (isClaudeFilePlusRow(line)) {
      plusFileRows++;
      fileRows++;
    } else if (isFileOrMentionCandidateLine(line)) {
      fileRows++;
    }
    if (COMPLETION_CURSOR_ROW_RE.test(line)) cursorRows++;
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

  const slashOverlay = (): DetectedOverlay => {
    const highlighted = extractHighlightedSlashCommands(rawAbove);
    return { kind: "slash", ...(highlighted.length > 0 ? { highlightedSlashCommands: highlighted } : {}) };
  };

  if (hasHint) {
    if (fileRows > 0 || hasAtTrigger) return { kind: "mention" };
    if (slashRows > 0 || hasSlashTrigger) return slashOverlay();
    return { kind: "other" };
  }
  // Real Claude `@foo` renders `    + foo.txt` rows directly above the input rule.
  if (plusFileRows >= 2 || (plusFileRows >= 1 && (hasAtTrigger || cursorRows >= 1))) {
    return { kind: "mention" };
  }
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

/**
 * Shared classification of extracted prompt text given ANSI presence & placeholder rules.
 */
function classifyPromptText(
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

function formatCompletionMenu(text: string, overlay: DetectedOverlay): ParsedInputBox {
  return {
    kind: "completion_menu",
    text,
    menuKind: overlay.kind,
    ...(overlay.highlightedSlashCommands?.length
      ? { highlightedSlashCommands: overlay.highlightedSlashCommands }
      : {}),
  };
}

function parseClaudeInputBox(screen: NormalizedScreen, options: ParseInputBoxOptions): ParsedInputBox {
  const box = findBottomFramedBox(screen, CLAUDE_PROMPT_LINE_RE);
  if (!box) return { kind: "unknown" };
  if (isFramedBoxAnApprovalDialog(screen.lines, box, isClaudeFooterLine)) {
    return { kind: "unknown" };
  }

  const prompt = extractPromptFromBox(screen, box, CLAUDE_PROMPT_LINE_RE);
  if (!prompt) return { kind: "unknown" };

  if (prompt.glyph === "!") {
    return { kind: "bash_mode", text: prompt.nonDimText };
  }

  const classified = classifyPromptText(
    prompt,
    screen.hasAnsiSgr,
    (text) => CLAUDE_PLACEHOLDER_RE.test(text),
    options,
  );
  const effectiveText = classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? prompt.text : "";

  const belowLines = screen.lines.slice(box.bottomIdx + 1);
  const overlay =
    detectCompletionOverlayAbove(screen.lines, box.topIdx, effectiveText, CLAUDE_FOOTER_MATCHER) ??
    detectCompletionOverlayBelow(belowLines, effectiveText, CLAUDE_FOOTER_MATCHER);
  if (overlay) {
    return formatCompletionMenu(effectiveText, overlay);
  }

  return classified;
}

const CODEX_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) => CODEX_EXPLICIT_FOOTER_RE.test(line.trim()) || CODEX_STATUS_LINE_RE.test(line),
  isStatusBar: (line) => !CODEX_PROMPT_LINE_RE.test(line) && CODEX_MODEL_FOOTER_RE.test(line.trim()),
};

function isCodexFooterLine(line: string): boolean {
  if (CODEX_PROMPT_LINE_RE.test(line)) return false;
  return CODEX_FOOTER_MATCHER.isExplicitFooter(line) || CODEX_FOOTER_MATCHER.isStatusBar(line);
}

function classifyCodexCandidateRow(line: string, boxText: string): CompletionMenuKind | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (COMPLETION_HINT_RE.test(trimmed)) {
    return /(?:^|[\s([{"'])@/.test(boxText) ? "mention" : boxText.trimStart().startsWith("/") ? "slash" : "other";
  }
  if (isCodexFooterLine(trimmed)) return null;
  if (SLASH_COMPLETION_ROW_RE.test(line)) return "slash";
  if (COMPLETION_CURSOR_ROW_RE.test(line)) {
    return isFileOrMentionCandidateLine(line) ? "mention" : "other";
  }
  const hasAtTrigger = /(?:^|[\s([{"'])@/.test(boxText);
  if (hasAtTrigger && isFileOrMentionCandidateLine(line)) return "mention";
  return null;
}

function parseCodexUnborderedComposer(screen: NormalizedScreen, options: ParseInputBoxOptions): ParsedInputBox {
  const { lines, rawLines, hasAnsiSgr } = screen;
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

  // Extract ANSI non-dim text for the first prompt line, carrying SGR state from preceding lines.
  const sgrState = hasAnsiSgr ? computeSgrStateBeforeLine(rawLines, promptIdx) : { dim: false, mutedGray: false };
  const firstAnsi = hasAnsiSgr
    ? parseAfterPromptGlyphAnsi(rawLines[promptIdx]!, CODEX_PROMPT_LINE_RE, sgrState)
    : null;
  const firstNonDim = firstAnsi ? stripPromptLineCursors(firstAnsi.nonDim) : rawFirstText;
  const firstLineIsDimPlaceholder =
    hasAnsiSgr && rawFirstText.length > 0 && firstNonDim.length === 0 && (firstAnsi?.hadDimChars ?? false);
  const firstLineMatchesStaticPlaceholder =
    !hasAnsiSgr && glyph === "›" && CODEX_PLACEHOLDER_RE.test(stripBraille(rawFirstText).trim());
  const firstTextForScan = firstLineIsDimPlaceholder || firstLineMatchesStaticPlaceholder ? "" : firstNonDim;

  const afterLines = lines.slice(promptIdx + 1);
  const afterRawLines = rawLines.slice(promptIdx + 1);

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
  const middleNonEmpty = middleLines.map((l) => stripLineCursors(l)).filter((l) => l.trim().length > 0);
  let belowOverlay: CompletionMenuKind | null = null;
  let completionStartIdx = middleLines.length;

  let runningBoxText = firstTextForScan;
  for (let i = 0; i < middleLines.length; i++) {
    const line = stripLineCursors(middleLines[i]!);
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const candidateKind = classifyCodexCandidateRow(line, runningBoxText);
    if (candidateKind) {
      belowOverlay = candidateKind;
      completionStartIdx = i;
      break;
    }
    runningBoxText = runningBoxText ? `${runningBoxText}\n${trimmed}` : trimmed;
  }

  // Unbordered Codex composer must be anchored by a Codex footer or an unmistakable completion popup.
  if (!hasFooter && !belowOverlay) {
    return { kind: "unknown" };
  }

  const composerMiddleLines = middleLines.slice(0, completionStartIdx).map((l) => stripLineCursors(l));
  const firstLineIsExactStaticPlaceholder = !hasAnsiSgr && glyph === "›" && CODEX_PLACEHOLDER_RE.test(rawFirstText);
  const firstLineIsBrailleStaticPlaceholder =
    !hasAnsiSgr &&
    glyph === "›" &&
    !firstLineIsExactStaticPlaceholder &&
    isCodexPlaceholderWithOptionalBraille(rawFirstText, composerMiddleLines);
  const firstLineIsStaticPlaceholder = firstLineIsExactStaticPlaceholder || firstLineIsBrailleStaticPlaceholder;
  const isFirstLinePlaceholder = firstLineIsDimPlaceholder || firstLineIsStaticPlaceholder;
  const firstText = isFirstLinePlaceholder ? "" : firstNonDim;

  // Collect all draft lines between the composer and any popup/footer (preserving multi-paragraph drafts).
  // A verified placeholder line (with at most Braille startup-animation particles beneath it on non-ANSI
  // screens) never has continuation draft lines.
  const draftParts: string[] = [];
  const plainParts: string[] = [];
  if (!firstLineIsStaticPlaceholder && rawFirstText.length > 0) plainParts.push(rawFirstText);
  if (firstText.length > 0) draftParts.push(firstText);
  let sawAnyDim = firstAnsi?.hadDimChars ?? false;

  if (!isFirstLinePlaceholder) {
    for (let i = 0; i < completionStartIdx; i++) {
      const plainClean = stripLineCursors(middleLines[i]!).trim();
      if (plainClean.length > 0) plainParts.push(plainClean);
      if (hasAnsiSgr) {
        const parsedLine = parseAnsiStyledLine(afterRawLines[i]!, sgrState);
        if (parsedLine.hadDimChars) sawAnyDim = true;
        const nonDimClean = stripLineCursors(parsedLine.nonDim).trim();
        if (nonDimClean.length > 0) draftParts.push(nonDimClean);
      } else if (plainClean.length > 0) {
        draftParts.push(plainClean);
      }
    }
  }

  const joinedText = draftParts.join("\n");
  const joinedPlain = plainParts.join("\n");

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

  const promptSummary: ExtractedPrompt = {
    glyph,
    text: joinedPlain,
    nonDimText: joinedText,
    allTextDim: joinedPlain.length > 0 && joinedText.length === 0 && sawAnyDim,
    lineCount: draftParts.length || plainParts.length,
    firstLineText: rawFirstText,
    subsequentLines: composerMiddleLines,
  };
  const classified = classifyPromptText(
    promptSummary,
    hasAnsiSgr,
    (text) => CODEX_PLACEHOLDER_RE.test(text),
    options,
  );
  const effectiveText =
    classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? joinedPlain : "";

  // Real Codex 0.172 draws its `/` and `@` popups above the unframed composer with one blank line in between
  // (`› /model  choose …`, blank, `› /mo`). Look past that single blank line; this can only add refusals.
  const aboveTopIdx = promptIdx >= 2 && lines[promptIdx - 1]!.trim() === "" ? promptIdx - 1 : promptIdx;
  const aboveOverlay = detectCompletionOverlayAbove(lines, aboveTopIdx, effectiveText, CODEX_FOOTER_MATCHER);
  let overlay: DetectedOverlay | null = aboveOverlay;
  if (!overlay && belowOverlay && middleNonEmpty.length > 0) {
    const highlighted =
      belowOverlay === "slash" ? extractHighlightedSlashCommands(middleLines.slice(completionStartIdx)) : [];
    overlay = {
      kind: belowOverlay,
      ...(highlighted.length > 0 ? { highlightedSlashCommands: highlighted } : {}),
    };
  }
  if (overlay) {
    return formatCompletionMenu(effectiveText, overlay);
  }

  return classified;
}

function parseCodexInputBox(screen: NormalizedScreen, options: ParseInputBoxOptions): ParsedInputBox {
  const box = findBottomFramedBox(screen, CODEX_PROMPT_LINE_RE);
  if (box) {
    if (isFramedBoxAnApprovalDialog(screen.lines, box, isCodexFooterLine)) {
      return { kind: "unknown" };
    }
    const prompt = extractPromptFromBox(screen, box, CODEX_PROMPT_LINE_RE);
    if (!prompt) return { kind: "unknown" };

    if (prompt.glyph === "!") {
      const bashText =
        prompt.lineCount === 1 && CODEX_BASH_PLACEHOLDER_RE.test(prompt.nonDimText) ? "" : prompt.nonDimText;
      return { kind: "bash_mode", text: bashText };
    }
    if (prompt.nonDimText.startsWith("!")) {
      const afterBang = prompt.nonDimText.slice(1).trimStart();
      const bashText = CODEX_BASH_PLACEHOLDER_RE.test(afterBang) ? "" : afterBang;
      return { kind: "bash_mode", text: bashText };
    }

    const isStaticBraillePlaceholder =
      !screen.hasAnsiSgr &&
      prompt.glyph === "›" &&
      isCodexPlaceholderWithOptionalBraille(prompt.firstLineText, prompt.subsequentLines);
    const classified = isStaticBraillePlaceholder
      ? ({ kind: "empty" } as const)
      : classifyPromptText(
          prompt,
          screen.hasAnsiSgr,
          (text) => CODEX_PLACEHOLDER_RE.test(text),
          options,
        );
    const effectiveText =
      classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? prompt.text : "";

    const belowLines = screen.lines.slice(box.bottomIdx + 1);
    const overlay =
      detectCompletionOverlayAbove(screen.lines, box.topIdx, effectiveText, CODEX_FOOTER_MATCHER) ??
      detectCompletionOverlayBelow(belowLines, effectiveText, CODEX_FOOTER_MATCHER);
    if (overlay) {
      return formatCompletionMenu(effectiveText, overlay);
    }

    return classified;
  }

  return parseCodexUnborderedComposer(screen, options);
}

const AGY_FOOTER_MATCHER: FooterMatcher = {
  isExplicitFooter: (line) => AGY_EXPLICIT_FOOTER_RE.test(line.trim()),
  isStatusBar: (line) => AGY_STATUS_BAR_RE.test(line.trim()),
};

function isAgyFooterLine(line: string): boolean {
  return AGY_FOOTER_MATCHER.isExplicitFooter(line) || AGY_FOOTER_MATCHER.isStatusBar(line);
}

function parseAgyInputBox(screen: NormalizedScreen, options: ParseInputBoxOptions): ParsedInputBox {
  const box = findBottomFramedBox(screen, AGY_PROMPT_LINE_RE);
  if (!box) return { kind: "unknown" };
  if (isFramedBoxAnApprovalDialog(screen.lines, box, isAgyFooterLine)) {
    return { kind: "unknown" };
  }

  const prompt = extractPromptFromBox(screen, box, AGY_PROMPT_LINE_RE);
  if (!prompt) return { kind: "unknown" };

  if (prompt.glyph === "!") {
    return { kind: "bash_mode", text: prompt.nonDimText };
  }

  const classified = classifyPromptText(
    prompt,
    screen.hasAnsiSgr,
    (text) => AGY_PLACEHOLDER_RE.test(text),
    options,
  );
  const effectiveText =
    classified.kind === "draft" ? classified.text : classified.kind === "unknown" ? prompt.text : "";

  const belowLines = screen.lines.slice(box.bottomIdx + 1);
  const overlay =
    detectCompletionOverlayBelow(belowLines, effectiveText, AGY_FOOTER_MATCHER) ??
    detectCompletionOverlayAbove(screen.lines, box.topIdx, effectiveText, AGY_FOOTER_MATCHER);
  if (overlay) {
    return formatCompletionMenu(effectiveText, overlay);
  }

  return classified;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function parseInputBox(
  harness: GuardedPromptHarnessId,
  screenText: string,
  options: ParseInputBoxOptions = {},
): ParsedInputBox {
  const screen = normalizeScreen(screenText);
  if (screen.lines.length === 0) return { kind: "unknown" };

  switch (harness) {
    case "claude":
      return parseClaudeInputBox(screen, options);
    case "codex":
      return parseCodexInputBox(screen, options);
    case "agy":
      return parseAgyInputBox(screen, options);
  }
}

/**
 * Strictly validate that a leading prefix before `expectedText` (when `allowLeadingAttachments` is true)
 * consists ONLY of recognised TUI image chips (e.g. `[Image #1]`) and/or the exact attachment paths we pasted.
 * Any leftover user draft text in the prefix fails this check.
 */
function isOnlyAttachmentPrefix(
  prefix: string,
  expectedAttachmentPaths?: readonly string[],
): boolean {
  let rest = normalizeComparisonText(prefix);
  const normalizedPaths = (expectedAttachmentPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    // Match longer paths first so one path doesn't partially match another.
    .sort((a, b) => b.length - a.length);

  while (rest.length > 0) {
    // 1. Recognised TUI attachment chip (`[Image #1]`, `[image #2]`, `<image 1>`, etc.)
    const chipMatch = rest.match(ATTACHMENT_CHIP_RE);
    if (chipMatch) {
      rest = rest.slice(chipMatch[0].length).trimStart();
      continue;
    }

    // 2. Exact pasted attachment file path (optionally wrapped in single or double quotes)
    let matchedPath = false;
    for (const p of normalizedPaths) {
      const variants = [p, `'${p}'`, `"${p}"`];
      for (const variant of variants) {
        if (rest.startsWith(variant)) {
          const after = rest.slice(variant.length);
          if (after.length === 0 || /^\s/.test(after) || ATTACHMENT_CHIP_RE.test(after)) {
            rest = after.trimStart();
            matchedPath = true;
            break;
          }
        }
      }
      if (matchedPath) break;
    }
    if (matchedPath) continue;

    return false;
  }

  return true;
}

/**
 * Linear O(N) segment matcher allowing each `\n` line break in `parsedText` to match either
 * zero characters (soft-wrapped CJK / long URLs) or a single space (word-boundary wrap / explicit newline),
 * while requiring exact character equality within every segment.
 *
 * When `allowLeadingAttachments` is true, returns the unmatched leading prefix (or `null` on mismatch)
 * so the caller can strictly verify that the prefix contains ONLY image chips / pasted attachment paths.
 */
function matchWrappedSegments(
  parsedText: string,
  expectedText: string,
  allowLeadingAttachments: boolean,
): { matched: true; leadingPrefix: string } | { matched: false } {
  const segments = parsedText
    .split("\n")
    .map((segment) => normalizeComparisonText(segment))
    .filter((segment) => segment.length > 0);
  const target = normalizeComparisonText(expectedText);

  if (!allowLeadingAttachments) {
    if (segments.length === 0) {
      return target.length === 0 ? { matched: true, leadingPrefix: "" } : { matched: false };
    }
    let pos = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (i > 0 && target[pos] === " ") {
        pos++;
      }
      if (!target.startsWith(seg, pos)) {
        return { matched: false };
      }
      pos += seg.length;
    }
    return pos === target.length ? { matched: true, leadingPrefix: "" } : { matched: false };
  }

  if (target.length === 0 || segments.length === 0) return { matched: false };
  let end = target.length;
  for (let i = segments.length - 1; i >= 0 && end > 0; i--) {
    const seg = segments[i]!;
    if (i < segments.length - 1 && target[end - 1] === " ") {
      end--;
    }
    if (seg.length <= end) {
      if (target.slice(end - seg.length, end) !== seg) {
        return { matched: false };
      }
      end -= seg.length;
      if (end === 0) {
        const leadingPrefix = segments.slice(0, i).join(" ");
        return { matched: true, leadingPrefix };
      }
    } else {
      const remaining = target.slice(0, end);
      if (!seg.endsWith(remaining)) {
        return { matched: false };
      }
      const sameLinePrefix = seg.slice(0, seg.length - remaining.length);
      if (sameLinePrefix.length > 0 && !sameLinePrefix.endsWith(" ") && !/[\])>]$/.test(sameLinePrefix)) {
        return { matched: false };
      }
      const earlierLines = segments.slice(0, i).join(" ");
      const leadingPrefix = [earlierLines, sameLinePrefix.trimEnd()].filter(Boolean).join(" ");
      return { matched: true, leadingPrefix };
    }
  }
  return { matched: false };
}

function claudeBadgeMatchesExtraLines(countGroup: string | undefined, expectedExtraLines: number): boolean {
  if (countGroup === undefined) return expectedExtraLines === 0;
  const badgeExtraLines = Number.parseInt(countGroup, 10);
  return badgeExtraLines > 0 && badgeExtraLines === expectedExtraLines;
}

function matchesClaudePasteBadge(
  trimmedActual: string,
  expectedExtraLines: number,
  options?: VerifyPastedInputOptions,
): boolean {
  const exact = trimmedActual.match(CLAUDE_PASTED_BADGE_RE);
  if (exact) {
    return claudeBadgeMatchesExtraLines(exact[1], expectedExtraLines);
  }
  if (options?.allowLeadingAttachments === true) {
    const trailing = trimmedActual.match(CLAUDE_TRAILING_PASTED_BADGE_RE);
    if (trailing && isOnlyAttachmentPrefix(trailing[1]!, options.expectedAttachmentPaths)) {
      return claudeBadgeMatchesExtraLines(trailing[2], expectedExtraLines);
    }
  }
  return false;
}

function matchesCodexPasteBadge(
  trimmedActual: string,
  expectedChars: number,
  options?: VerifyPastedInputOptions,
): boolean {
  const exact = trimmedActual.match(CODEX_PASTED_BADGE_RE);
  if (exact) {
    return Number.parseInt(exact[1]!, 10) === expectedChars;
  }
  if (options?.allowLeadingAttachments === true) {
    const trailing = trimmedActual.match(CODEX_TRAILING_PASTED_BADGE_RE);
    if (trailing && isOnlyAttachmentPrefix(trailing[1]!, options.expectedAttachmentPaths)) {
      return Number.parseInt(trailing[2]!, 10) === expectedChars;
    }
  }
  return false;
}

function matchesExpectedBoxText(
  harness: GuardedPromptHarnessId,
  boxText: string,
  expectedText: string,
  options?: VerifyPastedInputOptions,
): boolean {
  const allowLeading = options?.allowLeadingAttachments === true;
  const normalizedExpected = expectedText.replace(/\r\n?/g, "\n");
  const expectedExtraLines = normalizedExpected.split("\n").length - 1;
  const expectedChars = Array.from(normalizedExpected).length;
  const isLongOrMultiline = expectedExtraLines > 0 || expectedChars >= LONG_PASTE_COLLAPSE_MIN_CHARS;
  const trimmedActual = boxText.trim();

  // Handle collapsed paste badges emitted by Claude Code (`+M lines`) and Codex (`N chars`) for
  // multi-line or long pastes, verifying the reported count matches what we actually pasted.
  if (isLongOrMultiline) {
    if (harness === "claude" && matchesClaudePasteBadge(trimmedActual, expectedExtraLines, options)) {
      return true;
    }
    if (harness === "codex" && matchesCodexPasteBadge(trimmedActual, expectedChars, options)) {
      return true;
    }
  }

  const res = matchWrappedSegments(boxText, expectedText, allowLeading);
  if (!res.matched) return false;
  if (!allowLeading) return true;
  return isOnlyAttachmentPrefix(res.leadingPrefix, options?.expectedAttachmentPaths);
}

function isBareSlashCommand(text: string): boolean {
  return BARE_SLASH_COMMAND_RE.test(text.trim());
}

export function verifyPastedInput(
  harness: GuardedPromptHarnessId,
  screenText: string,
  expectedText: string,
  options?: VerifyPastedInputOptions,
): PastedInputCheck {
  const parsed = parseInputBox(harness, screenText, { allowUnstyledSingleLineDraft: true });
  switch (parsed.kind) {
    case "completion_menu": {
      // Bare slash commands (e.g. `/cost`, `/status`, `/compact`) keep the TUI's slash menu open
      // while typed; Enter executes the highlighted row. Allow submission ONLY when the uniquely
      // cursor-highlighted slash row matches the exact command we typed (primary or explicit alias)
      // so partial prefixes like `/clea` never accidentally execute `/clear`.
      const trimmedCmd = expectedText.trim().toLowerCase();
      if (
        parsed.menuKind === "slash" &&
        isBareSlashCommand(expectedText) &&
        parsed.highlightedSlashCommands?.includes(trimmedCmd) === true &&
        matchesExpectedBoxText(harness, parsed.text, expectedText, options)
      ) {
        return { ok: true };
      }
      return { ok: false, reason: "completion_menu" };
    }
    case "bash_mode":
      return { ok: false, reason: "bash_mode" };
    case "unknown":
      return { ok: false, reason: "unrecognised" };
    case "empty":
      return expectedText.trim() === "" ? { ok: true } : { ok: false, reason: "mismatch" };
    case "draft":
      return matchesExpectedBoxText(harness, parsed.text, expectedText, options)
        ? { ok: true }
        : { ok: false, reason: "mismatch" };
  }
}

export function checkLexicalPromptHazard(_harness: GuardedPromptHarnessId, text: string): LexicalHazard | null {
  const controlChar = findDisallowedControlChar(text);
  if (controlChar !== null) {
    return { kind: "control_char", codePoint: controlChar };
  }

  const trimmed = text.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("!")) {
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
    case "control_char": {
      const hex = `0x${hazard.codePoint.toString(16).toUpperCase().padStart(2, "0")}`;
      return `Prompt contains a control character (${hex}), which cannot be safely sent to ${harnessLabel}; remove it or send it directly in the terminal.`;
    }
  }
}

export function formatWrittenNotSubmitted(
  reason: WrittenNotSubmittedReason,
  detail?: string,
  subject: WrittenNotSubmittedSubject = "text",
): string {
  const prefix =
    subject === "images"
      ? "Attached images are sitting in the terminal input, unsent"
      : subject === "images_and_text"
        ? "Attached images and prompt text are sitting in the terminal input, unsent"
        : "Prompt text is sitting in the terminal input, unsent";
  const pronoun = subject === "text" ? "it" : "them";
  const trimmedDetail = detail?.trim().replace(/\.+$/, "");

  switch (reason) {
    case "completion_menu":
      return `${prefix} — a completion menu opened after pasting. Submit or clear ${pronoun} in the terminal.`;
    case "bash_mode":
      return `${prefix} — the terminal switched to shell/bash mode after pasting. Submit or clear ${pronoun} in the terminal.`;
    case "mismatch":
      return `${prefix} — the input box did not match the pasted text. Submit or clear ${pronoun} in the terminal.`;
    case "unrecognised":
      return `${prefix} — Paseo could not verify the input box after pasting. Submit or clear ${pronoun} in the terminal.`;
    case "screen_changed":
      return subject === "images"
        ? `${prefix} — the terminal screen changed before the follow-up prompt could be sent. Submit or clear ${pronoun} in the terminal.`
        : `${prefix} — the terminal screen changed before Enter could be sent. Submit or clear ${pronoun} in the terminal.`;
    case "process_changed":
      return subject === "images"
        ? `${prefix} — the foreground process changed before the follow-up prompt could be sent. Submit or clear ${pronoun} in the terminal.`
        : `${prefix} — the foreground process changed before Enter could be sent. Submit or clear ${pronoun} in the terminal.`;
    case "unavailable":
      return subject === "images"
        ? `${prefix} — the follow-up prompt could not be sent${trimmedDetail ? `: ${trimmedDetail}` : ""}. Submit or clear ${pronoun} in the terminal.`
        : `${prefix} — Paseo could not verify the terminal before pressing Enter${trimmedDetail ? `: ${trimmedDetail}` : ""}. Submit or clear ${pronoun} in the terminal.`;
  }
}
