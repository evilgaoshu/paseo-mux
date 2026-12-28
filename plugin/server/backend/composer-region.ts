import { HORIZONTAL_RULE_RE } from "./approval-anchor.js";
import { stripAnsi } from "./shell-quote.js";

/** The `composer` screen hash: what stays still around an input box while the agent above it keeps drawing. */

/** A column-0 prompt echo: the rows between the last one and the box are attached to the input, not the reply. */
const PROMPT_ECHO_RE = /^❯/;
/** A row hanging off the line above it (`⎿`), e.g. a hint under the queued messages. */
const GUTTER_ROW_RE = /^\s*⎿/;
/** A taller box is a dialog or a long draft, never an idle composer. */
const MAX_COMPOSER_ROWS = 3;

/** The bottom-most pair of horizontal rules: an input box framed by rules, with only footer rows below it. */
export function locateComposerBox(plainLines: readonly string[]): { readonly topIdx: number; readonly bottomIdx: number } | null {
  const bottomIdx = plainLines.findLastIndex((line) => HORIZONTAL_RULE_RE.test(line));
  if (bottomIdx <= 0) return null;
  const topIdx = plainLines.slice(0, bottomIdx).findLastIndex((line) => HORIZONTAL_RULE_RE.test(line));
  return topIdx >= 0 && bottomIdx - topIdx - 1 <= MAX_COMPOSER_ROWS ? { topIdx, bottomIdx } : null;
}

/**
 * The input box with both rules, and every `⎿` row between the last prompt echo and the box. Spinners, streamed text and
 * the footer are left out. Without such a box or echo the whole screen is hashed, so nothing unrecognised is ignored.
 */
export function normalizeComposerScreen(screen: string): string {
  const lines = screen.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());
  const plain = lines.map(stripAnsi);
  const box = locateComposerBox(plain);
  const echoIdx = box ? plain.slice(0, box.topIdx).findLastIndex((line) => PROMPT_ECHO_RE.test(line)) : -1;
  if (!box || echoIdx < 0) return `fallback:\n${lines.join("\n")}`;
  const attached = lines.slice(echoIdx, box.topIdx).filter((_, offset) => GUTTER_ROW_RE.test(plain[echoIdx + offset]!));
  return `composer:\n${[...attached, ...lines.slice(box.topIdx, box.bottomIdx + 1)].join("\n")}`;
}
