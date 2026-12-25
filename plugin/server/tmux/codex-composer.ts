/**
 * Codex's bottom composer: a box between two full-width rules, with the status line under it. A draft replaces the
 * `? for shortcuts` hint, so an idle composer holding only pasted images has no idle footer (#603).
 */

const RULE_RE = /^[─━═]{12,}$/;
/** How far above the bottom rule the top rule is searched for. */
const MAX_BOX_LINES = 12;
/** The status line, wrapped on a narrow pane, then an optional warning count. */
const MAX_STATUS_LINES = 3;
/** `⚠ 1 warning · f2 to view`, `⚠ 1 · f2` on a narrow pane. */
const WARNING_LINE_RE = /^⚠\s*\d+(?:\s+warnings?)?\s*·\s*f\d+(?:\s+to\s+view)?$/;
/** `<model> <effort> · <directory>[ · <thread>]`, Codex's default status line. */
const STATUS_LINE_RE = /^\S.*? · [~/]/;
const IMAGE_CHIPS_RE = /^›(?: *\[Image #\d+\])+$/;
/** Shown under a composer with a draft only while a turn runs: `tab to queue message · esc to interrupt`, cut short on narrow panes. */
const QUEUE_HINT_RE = /^tab to queue\b/;
const RUNNING_HINT_RE = /\btab to queue\b|\bto interrupt\b|\bto steer\b/;

interface CodexComposer {
  /** Index of the box's top rule. */
  top: number;
  /** The text in the box, wrapped rows joined. */
  body: string;
  /** Non-empty rows under the box, trimmed. */
  footer: readonly string[];
}

function findCodexComposer(lines: readonly string[]): CodexComposer | null {
  let bottom = lines.length - 1;
  while (bottom >= 0 && !RULE_RE.test(lines[bottom]!.trim())) bottom--;
  let top = bottom - 1;
  while (top >= 0 && bottom - top <= MAX_BOX_LINES && !RULE_RE.test(lines[top]!.trim())) top--;
  if (top < 0 || bottom - top > MAX_BOX_LINES || !lines[top + 1]!.startsWith("›")) return null;
  return {
    top,
    body: lines.slice(top + 1, bottom).map((line) => line.trim()).join(" ").trim(),
    footer: lines.slice(bottom + 1).map((line) => line.trim()).filter((line) => line !== ""),
  };
}

/** True when the footer under the composer offers to queue the draft, which Codex does only during a turn. */
export function hasCodexQueueHint(lines: readonly string[]): boolean {
  return findCodexComposer(lines)?.footer.some((line) => QUEUE_HINT_RE.test(line)) === true;
}

/** The tip Codex shows under a reply while the composer is empty, `  └ Tip: …`; a wrapped tip is indented further. */
const TIP_RE = /^\s*└ Tip: /;
const TIP_WRAP_RE = /^\s{4,}\S/;

/** `lines` without the tip rows, which leave the screen as soon as something is pasted into the composer. */
export function withoutCodexTip(lines: readonly string[]): readonly string[] {
  let inTip = false;
  return lines.filter((line) => {
    inTip = TIP_RE.test(line) || (inTip && TIP_WRAP_RE.test(line));
    return !inTip;
  });
}

/**
 * The top row of a composer that holds nothing but `[Image #N]` chips above a status line without any running-turn
 * hint, or `null`. This alone does not prove idleness (a turn can stream without a spinner): the caller also needs
 * the rows above it to be unchanged since an idle sample.
 */
export function findCodexImageComposerTop(lines: readonly string[]): number | null {
  const composer = findCodexComposer(lines);
  if (composer === null || !IMAGE_CHIPS_RE.test(composer.body)) return null;
  const { footer } = composer;
  const status = WARNING_LINE_RE.test(footer.at(-1) ?? "") ? footer.slice(0, -1) : footer;
  if (status.length === 0 || status.length > MAX_STATUS_LINES || !STATUS_LINE_RE.test(status.join(" "))) return null;
  return status.some((line) => RUNNING_HINT_RE.test(line)) ? null : composer.top;
}
