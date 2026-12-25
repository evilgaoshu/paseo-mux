/** The chip a TUI puts in its input box in place of a pasted image path. */
const IMAGE_CHIP_RE = /^\[Image #\d+\]\s*/;

/**
 * `text` without the chips of the `pastedImages` images Paseo pasted ahead of the prompt, or `text` as it is when
 * fewer chips than that lead it: then someone else wrote it.
 */
export function stripLeadingImageChips(text: string, pastedImages: number): string {
  let body = text;
  for (let i = 0; i < pastedImages; i++) {
    const chip = IMAGE_CHIP_RE.exec(body);
    if (!chip) return text;
    body = body.slice(chip[0].length);
  }
  return body;
}
