/**
 * Finds the text a backend has just typed in a TUI's input box, so the screen check before Enter does not take the
 * user's own words for a dialog. It only ever answers when the box holds exactly that text: anything it cannot place
 * there leaves the screen as it is, and the caller keeps its verdict.
 */
import { APPROVAL_PROMPT_TITLE_RE } from "./approval-anchor.js";

const RULE_RE = /^[─━═]{8,}$/;
/** A rule carrying a label, e.g. `─── ↑ 7 more ───` or `── ⠹ Working ───`. */
const LABELLED_RULE_RE = /^[─━═]{2,} [^─━═]+ [─━═]{2,}$/;
/** Top rule of a box whose first lines have scrolled out of it. */
const SCROLLED_RULE_RE = /↑\s*\d+\s+more\b/;
/** `<model> · <directory>`: the status line under a box drawn without rules. */
const STATUS_LINE_RE = /^\S.*? · [~/]/;
const DIALOG_HINT_RE =
  /\benter\s+(?:to\s+)?(?:confirm|select|submit|continue)\b|\btab\s+(?:to\s+)?amend\b|\bnavigate\b|\besc(?:ape)?\s+(?:to\s+)?(?:skip|back)\b|\[y\/n\]/i;
const CURSOR_ROW_RE = /^[❯›>▶➤→]\s/;
const NUMBERED_ROW_RE = /^(?:[❯›>▶➤→]\s*)?\d+[.)]\s+\S/;
const PROMPT_GLYPH_RE = /^[❯›>](?:\s+|$)/;
const MAX_FOOTER_ROWS = 12;
const PLACEHOLDER = "…";

/** Wrapping moves line breaks and spaces around, so only the other characters are compared. */
const compact = (text: string): string => text.replace(/\s+/g, "");

/** True when the rows under the box read as status lines, with nothing a dialog would put there. */
function isStatusFooter(rows: readonly string[]): boolean {
  const filled = rows.filter((row) => row !== "");
  return (
    filled.length > 0 &&
    filled.length <= MAX_FOOTER_ROWS &&
    !filled.some(
      (row) =>
        DIALOG_HINT_RE.test(row) ||
        NUMBERED_ROW_RE.test(row) ||
        CURSOR_ROW_RE.test(row) ||
        APPROVAL_PROMPT_TITLE_RE.test(row),
    )
  );
}

/** The box's rows with the prompt glyph removed, or null when a glyph is expected and the first row has none. */
function boxText(content: readonly string[], promptRe: RegExp | undefined): string | null {
  const first = content[0];
  if (first === undefined) return null;
  if (!promptRe) {
    // Without a prompt glyph a selection list looks like text, so a cursor or a key hint rules the box out.
    if (content.some((row) => CURSOR_ROW_RE.test(row) || DIALOG_HINT_RE.test(row))) return null;
    return compact(content.join(""));
  }
  if (!promptRe.test(first)) return null;
  return compact([first.replace(PROMPT_GLYPH_RE, ""), ...content.slice(1)].join(""));
}

/** `rows` with `[start, end)` replaced by a one-row neutral draft that keeps the box's prompt glyph. */
function withPlaceholder(rows: readonly string[], start: number, end: number, promptRe: RegExp | undefined): string {
  const glyph = promptRe?.test(rows[start]!) ? `${rows[start]![0]} ` : "";
  return [...rows.slice(0, start), `${glyph}${PLACEHOLDER}`, ...rows.slice(end)].join("\n");
}

/** A box between two rules, with status lines under the lower one. */
function withoutRuledDraft(rows: readonly string[], typed: string, promptRe: RegExp | undefined): string | null {
  const bottom = rows.findLastIndex((row) => RULE_RE.test(row));
  if (bottom < 2) return null;
  const top = rows.slice(0, bottom).findLastIndex((row) => RULE_RE.test(row) || LABELLED_RULE_RE.test(row));
  if (top < 0 || !isStatusFooter(rows.slice(bottom + 1))) return null;
  const content = rows.slice(top + 1, bottom);
  if (SCROLLED_RULE_RE.test(rows[top]!)) {
    // The prompt glyph has scrolled away too: what is left in the box must be the end of the typed text.
    const visible = boxText(content, undefined);
    return visible && typed.endsWith(visible) ? withPlaceholder(rows, top + 1, bottom, promptRe) : null;
  }
  return boxText(content, promptRe) === typed ? withPlaceholder(rows, top + 1, bottom, promptRe) : null;
}

/** A box drawn without rules: the prompt row, its wrapped lines, a blank row, then the status line. */
function withoutUnruledDraft(rows: readonly string[], typed: string, promptRe: RegExp): string | null {
  const status = rows.findLastIndex((row) => STATUS_LINE_RE.test(row));
  if (status < 2 || rows[status - 1] !== "" || !isStatusFooter(rows.slice(status))) return null;
  let end = status - 1;
  while (end > 0 && rows[end - 1] === "") end -= 1;
  const start = rows.slice(0, end).findLastIndex((row) => promptRe.test(row));
  if (start < 0 || rows.slice(start).some((row) => RULE_RE.test(row))) return null;
  return boxText(rows.slice(start, end), promptRe) === typed ? withPlaceholder(rows, start, end, promptRe) : null;
}

/**
 * `plainScreen` with the input box's content replaced by a placeholder, when the box holds exactly `typedText` (or its
 * end, once the start has scrolled away); otherwise null. `promptRe` matches the row that opens the box, and is omitted
 * for a TUI whose box has no prompt glyph.
 */
export function withoutTypedDraft(plainScreen: string, typedText: string, promptRe: RegExp | undefined): string | null {
  const typed = compact(typedText);
  if (typed === "") return null;
  const rows = plainScreen.split("\n").map((row) => row.trim());
  return (
    withoutRuledDraft(rows, typed, promptRe) ?? (promptRe ? withoutUnruledDraft(rows, typed, promptRe) : null)
  );
}
