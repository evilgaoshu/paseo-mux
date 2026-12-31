/**
 * Codex draws its confirmation dialogs (`Replace goal?`, `Resume paused goal?`, `Archive this session?`, …) over the
 * screen and leaves the composer under them as it was. Pasted text is ignored there, and `Enter` picks the highlighted
 * row, so such a screen must never count as an input box that is ready.
 */
import { graphemes, graphemeWidth, stringDisplayWidth } from "./display-width.js";

/** The dialog column of Codex's `view_stack.rs` (0.177.4): `cols - 4` wide, at most 72, centred. */
const MAX_DIALOG_WIDTH = 72;
const DIALOG_MARGIN = 4;
const MIN_SCREEN_WIDTH = 12;
const MAX_ROWS_TO_FOOTER = 40;

const CURSOR_ROW_RE = /^› \S/;
/**
 * Key hints two columns into the dialog, `enter select · esc back`. Only `back` and `close` dismiss a dialog the user
 * opened: a request from the agent says `esc to cancel`, and `enter continue` is the workspace-trust prompt.
 */
const FOOTER_RE = /^ {2}(?:\S+ +(?!continue\b)\S+(?: +\S+)? *· *){0,3}esc +(?:back|close)\b/i;

const RULE_RE = /^─{8,}$/;
/** A full-width line, also one the dialog is painted over: `──   enter select · esc back   ──`. */
const FRAME_LINE_RE = /^──.*──$/;
const COMPOSER_PROMPT_RE = /^[›!](?: |$)/;

/** The part of `line` between two terminal columns; a wide character cut by the left edge reads as a space. */
function columns(line: string, from: number, to: number): string {
  let column = 0;
  let out = "";
  for (const { segment } of graphemes.segment(line)) {
    const next = column + graphemeWidth(segment);
    if (column >= to) break;
    if (column >= from) out += segment;
    else if (next > from) out += " ".repeat(next - from);
    column = next;
  }
  return out.trimEnd();
}

/** The rows inside an intact composer box, where a draft may quote a whole dialog. */
function composerRows(lines: readonly string[]): { readonly from: number; readonly to: number } {
  const rules = lines.flatMap((line, i) => (RULE_RE.test(line) ? [i] : []));
  const [top, bottom] = rules.slice(-2);
  if (top === undefined || bottom === undefined || !COMPOSER_PROMPT_RE.test(lines[top + 1]!)) return { from: 0, to: 0 };
  return { from: top + 1, to: bottom };
}

/**
 * True when a plain-text (ANSI-stripped) Codex screen shows a cursor row and, below it, a dialog's key hints, both in
 * the column a centred dialog of this screen's width is drawn in. A quoted copy of a dialog in the conversation is
 * indented by the message it is part of, so it lands elsewhere (except in panes under 78 columns, when its own indent
 * was stripped).
 */
export function hasCodexFloatingDialog(plainScreen: string): boolean {
  const lines = plainScreen.split(/\r?\n/).map((line) => line.replace(/\u00a0/g, " ").trimEnd());
  const composer = composerRows(lines);
  const widths = lines.map(stringDisplayWidth);
  const candidates = new Set([Math.max(0, ...widths), ...widths.filter((_, i) => FRAME_LINE_RE.test(lines[i]!))]);

  for (const screenWidth of candidates) {
    if (screenWidth < MIN_SCREEN_WIDTH) continue;
    const width = Math.min(screenWidth - DIALOG_MARGIN, MAX_DIALOG_WIDTH);
    const left = Math.floor((screenWidth - width) / 2);
    const rows = lines.map((line, i) => (i >= composer.from && i < composer.to ? "" : columns(line, left, left + width)));
    let cursorRow = -Infinity;
    for (const [i, row] of rows.entries()) {
      if (CURSOR_ROW_RE.test(row)) cursorRow = i;
      // A narrow pane wraps the hints onto a second row.
      else if (i - cursorRow <= MAX_ROWS_TO_FOOTER && FOOTER_RE.test(`${row} ${rows[i + 1]?.trim() ?? ""}`)) return true;
    }
  }
  return false;
}
