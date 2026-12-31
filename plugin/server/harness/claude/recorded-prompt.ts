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

/**
 * What Claude Code 2.1.353 records when `/goal <condition>` is run: unlike a custom command, the name comes first, the
 * same shape as a local command. Greedy to the closing tag that ends the message, like `COMMAND_RECORD_RE`.
 */
const GOAL_RECORD_RE =
  /^<command-name>\/goal<\/command-name>\n\s*<command-message>goal<\/command-message>\n\s*<command-args>([\s\S]*)<\/command-args>$/;

type Fields = Record<string, unknown>;

/**
 * `/goal <condition>` when `value` records a command that set that goal, else undefined. The proof is the record before
 * it: its parent is the `goal_status` attachment that sets this very condition. Without it (hooks turned off, `clear`, a
 * refused condition) the command started nothing. A person who types or pastes the tags leaves a `promptSource`.
 */
export function claudeGoalPrompt(value: Fields, previous: Fields | undefined): string | undefined {
  if (value.type !== "user" || value.promptSource !== undefined || value.isMeta === true) return undefined;
  if (!previous || previous.uuid !== value.parentUuid) return undefined;
  const set = previous.attachment as Fields | undefined;
  if (set?.type !== "goal_status" || set.sentinel !== true || set.met !== false) return undefined;
  const content = (value.message as Fields | undefined)?.content;
  const args = typeof content === "string" ? GOAL_RECORD_RE.exec(content.trim())?.[1]?.trim() : undefined;
  return args && typeof set.condition === "string" && set.condition.trim() === args ? `/goal ${args}` : undefined;
}
