/**
 * Codex's footer, recognised by what it is made of (0.177.4, `tui/src/bottom_pane/{footer,chat_composer}.rs`): up to
 * three rows of status line, wrapped, then the rows of key hints and indicators, all indented, under the blank row
 * that closes the composer. A shaded composer has no rules, so this footer is all that shows where the screen ends.
 * Nothing is taken on trust: one row that is not proven, and none of them counts.
 */
import { initialSgrState, walkAnsiLine, type NormalizedScreen } from "./prompt-guard-ansi.js";

const ELAPSED = String.raw`(?:\d+d \d+h \d+m|\d+h(?: \d+m)?|\d+[sm])`;
const TOKENS = String.raw`\d+(?:\.\d+)?[KMBT]?`;
const GOAL =
  String.raw`Pursuing goal(?: \((?:${ELAPSED}|${TOKENS} / ${TOKENS})\))?` +
  String.raw`|Goal (?:paused|stalled|hit usage limits) \(/goal resume\)` +
  String.raw`|Goal unmet \(${TOKENS} / ${TOKENS} tokens\)|Goal abandoned` +
  String.raw`|Goal achieved(?: \((?:${ELAPSED}|${TOKENS} tokens)\))?`;

/** One key hint or indicator, as a whole. */
const HINT_RE = new RegExp(
  `^(?:${[
    String.raw`← for agents|\? for shortcuts|tab to queue(?: message)?|esc (?:twice )?to interrupt`,
    String.raw`esc (?:again|esc) to edit previous message`,
    String.raw`Plan mode(?: \(shift\+tab to cycle\))?|Shell mode|INSERT|NORMAL|REPLACE|IDE(?: context)?`,
    String.raw`⚠ \d+(?: warnings?)?|f\d+(?: to view)?|/warnings(?: to view)?`,
    String.raw`\d+% context left|${TOKENS} used|U L T R A`,
    GOAL,
  ].join("|")})$`,
);

/** A status line: the model, whatever its name, and further on a path or the context left. */
const STATUS_RE =
  /^(?:[^\s·›»]+|[^·›»]{1,60}? (?:none|minimal|low|medium|high|xhigh|max|ultra|default)(?: (?:fast|flex|standard))?) · (?:.*? · )?(?:[~/]|Context \d+% (?:left|used)|\d+% (?:context )?(?:left|used))/;

const isHintRow = (line: string): boolean =>
  line.startsWith("  ") && line.trim().split(/ {2,}| · /).every((part) => HINT_RE.test(part));

/** What the styling of one row tells: whether it is painted, and the foreground of its first, last and `·` cells. */
interface PaintedRow {
  shaded: boolean;
  first: string;
  last: string;
  dot: string;
}

function paintRows(rawLines: readonly string[]): PaintedRow[] {
  const state = initialSgrState();
  return rawLines.map((line) => {
    const row: PaintedRow = { shaded: false, first: "", last: "", dot: "" };
    let cells = 0;
    let seen = false;
    walkAnsiLine(line, state, (ch) => {
      cells++;
      row.shaded ||= state.background;
      if (ch.trim() === "") return;
      if (!seen) row.first = state.foreground;
      seen = true;
      row.last = state.foreground;
      if (ch === "·") row.dot ||= state.foreground;
    });
    // A row written without any cell keeps the colour it started in.
    if (cells === 0) row.shaded = state.background;
    return row;
  });
}

/**
 * True when every row of `status` after the first goes on with it: in a colour of its own, not the grey of the
 * separators and key hints, and the colour the row above ended in unless that one ended between two items.
 */
function carriesOn(status: readonly string[], paint: readonly PaintedRow[]): boolean {
  const separator = paint[0]!.dot;
  return status.every((_, i) => {
    if (i === 0) return true;
    const colour = paint[i]!.first;
    return colour !== "" && colour !== separator && (colour === paint[i - 1]!.last || status[i - 1]!.endsWith("·"));
  });
}

/** Index of the first row of the footer that ends the screen, or the number of rows when none is proven. */
export function codexFooterStart({ lines, rawLines, hasAnsiSgr }: NormalizedScreen): number {
  const end = lines.length;
  let start = end;
  while (start > 0 && lines[start - 1]!.trim() !== "") start--;
  if (start === 0 || start === end) return end;
  const paint = hasAnsiSgr ? paintRows(rawLines) : null;
  // A shaded composer ends in a painted blank row, and nothing of its footer is painted.
  if (paint && (!paint[start - 1]!.shaded || paint.slice(start).some((row) => row.shaded))) return end;

  let hints = end;
  while (hints > start && isHintRow(lines[hints - 1]!)) hints--;
  const status = lines.slice(start, hints);
  if (status.length === 0) return start;
  const proven =
    status.length <= 3 &&
    status.every((line) => /^ {2}\S/.test(line)) &&
    STATUS_RE.test(status.map((line) => line.trim()).join(" ")) &&
    // A wrapped row holds any text, such as the rest of a thread's name, so something else must vouch for it.
    (status.length === 1 || hints < end || (paint !== null && carriesOn(status, paint.slice(start, hints))));
  return proven ? start : end;
}
