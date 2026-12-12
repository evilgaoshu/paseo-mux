/** The chip Claude Code puts in the input box in place of a pasted image path. */
const IMAGE_CHIP_RE = /^\[Image #\d+\]\s*/;

/**
 * Claude Code's wrapper around a long paste, as the whole text. Its closing tag repeats the id, and both tags stand on
 * their own line. Greedy and anchored at both ends, so tags inside the paste (with any id) stay part of it.
 */
const PASTE_WRAPPER_RE = /^<pasted_content id="([^"<>\s]+)">\n([\s\S]*)\n<\/pasted_content id="\1">$/;

/**
 * The prompt inside a recorded Claude Code user message: without the chips of the `pastedImages` images Paseo pasted
 * ahead of it, and without one paste wrapper. Paseo delivers a prompt as one paste into an empty input box, so anything
 * else (other text around the wrapper, a different number of chips, unpaired tags) was written by someone and is kept.
 */
export function unwrapClaudePrompt(recorded: string, { pastedImages }: { pastedImages: number }): string {
  const text = recorded.trim();
  let body = text;
  for (let i = 0; i < pastedImages; i++) {
    const chip = IMAGE_CHIP_RE.exec(body);
    if (!chip) {
      body = text;
      break;
    }
    body = body.slice(chip[0].length);
  }
  return PASTE_WRAPPER_RE.exec(body)?.[2] ?? body;
}
