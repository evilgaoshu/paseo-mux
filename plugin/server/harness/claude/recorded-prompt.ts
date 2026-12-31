import { stripLeadingImageChips } from "../kit/image-chips.js";

/**
 * Claude Code's wrapper around a long paste, as the whole text. Its closing tag repeats the id, and both tags stand on
 * their own line. Greedy and anchored at both ends, so tags inside the paste (with any id) stay part of it.
 */
const PASTE_WRAPPER_RE = /^<pasted_content id="([^"<>\s]+)">\n([\s\S]*)\n<\/pasted_content id="\1">$/;

/**
 * The backslash Claude Code 2.1.358 adds to a paste tag that was part of the pasted text (`<\pasted_content`,
 * `<\/pasted_content`). Earlier versions record such a tag as it was.
 */
const ESCAPED_PASTE_TAG_RE = /<\\(?=\/?pasted_content)/g;

/**
 * The prompt inside a recorded Claude Code user message: without the chips of the `pastedImages` images Paseo pasted
 * ahead of it, and without one paste wrapper. Paseo delivers a prompt as one paste into an empty input box, so anything
 * else (other text around the wrapper, a different number of chips, unpaired tags) was written by someone and is kept.
 *
 * Two readings when the wrapped text holds an escaped tag: the record cannot tell whether the CLI added the backslash or
 * the sent text already had it, so both the text as recorded and the text without it are returned.
 */
export function unwrapClaudePrompt(recorded: string, { pastedImages }: { pastedImages: number }): string | string[] {
  const body = stripLeadingImageChips(recorded.trim(), pastedImages);
  const pasted = PASTE_WRAPPER_RE.exec(body)?.[2];
  if (pasted === undefined) return body;
  const unescaped = pasted.replace(ESCAPED_PASTE_TAG_RE, "<");
  return unescaped === pasted ? pasted : [pasted, unescaped];
}

/**
 * What Claude Code records, as the whole message, when `/name args` runs a custom command or a skill. The arguments are
 * matched greedily to the closing tag that ends the message, so tags inside them stay part of them.
 */
const COMMAND_RECORD_RE =
  /^<command-message>([^<>\s]+)<\/command-message>\n<command-name>\/\1<\/command-name>(?:\n<command-args>([\s\S]*)<\/command-args>)?$/;

/** The command in such a record, as `/name args`, or null when `recorded` is anything else. */
export function parseClaudeCommandRecord(recorded: string): { name: string; text: string } | null {
  const match = COMMAND_RECORD_RE.exec(recorded.trim());
  if (!match) return null;
  const name = match[1]!;
  const args = match[2]?.trim();
  return { name, text: args ? `/${name} ${args}` : `/${name}` };
}
