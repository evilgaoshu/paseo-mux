import { DASHED_DIVIDER_RE } from "../backend/approval-anchor.js";
import type { ApprovalHarnessId } from "./approval-options.js";

/** Box-body prefix (`│`, `┃`, `║`): lines inside a framed body or command box are never normalized. */
const BOX_LINE_PREFIX_RE = /^\s*[│┃║]/;

/**
 * Maximum number of wrapped terminal lines Claude Code's unattended auto-block countdown notice
 * (~103 chars) can span right above the approval question on a narrow pane.
 */
const MAX_CLAUDE_COUNTDOWN_WRAP_LINES = 4;

/**
 * Exact Claude Code unattended auto-block countdown notice rendered above `Do you want to proceed?`:
 * `⚠ Claude Code will automatically block this request in <time>, to avoid holding up an unattended session`
 *
 * Matches ONLY the full verbatim sentence so ONLY the ticking time token is replaced with
 * `<countdown>` — never dropping lines and never matching altered text or commands.
 */
const CLAUDE_COUNTDOWN_NOTICE_RE =
  /^(⚠\uFE0F?\s+)?(Claude Code will automatically block this request in )(?:\d+:\d{2}(?::\d{2})?|\d+[mM](?:\s+\d+[sS])?|\d+[sS])(, to avoid holding up an unattended session)$/;

/**
 * Return the upper dialog lines to include in `dialog.key`, stripping dashed dividers (`╌╌╌`) and
 * normalizing ONLY the time value in Claude Code's post-divider unattended-session countdown notice.
 *
 * Isolation guarantees:
 * - Only active for the `claude` harness.
 * - Requires at least one dashed divider (`╌╌╌`) in `upperRawLines`, and inspects ONLY lines
 *   strictly after the last dashed divider (so headers, commands, heredocs, diffs, and file content
 *   inside or above the dashed block are never normalized even if they contain the exact notice text).
 * - Rejects lines beginning with box-drawing vertical bars (`│`/`┃`/`║`).
 * - Never drops lines; replaces only the time token with `<countdown>` (and rejoins soft-wrapped
 *   lines of the exact matched notice sentence so width-induced wrap shifts as digits shrink, e.g.
 *   `10:00` → `9:59`, do not churn `dialog.key`).
 */
export function normalizeUpperDialogLinesForKey(
  harness: ApprovalHarnessId | null,
  upperRawLines: readonly string[],
): string[] {
  const withoutDashed = upperRawLines.filter((line) => !DASHED_DIVIDER_RE.test(line));
  if (harness !== "claude") return withoutDashed;

  let lastDashedIdx = -1;
  for (let i = upperRawLines.length - 1; i >= 0; i--) {
    if (DASHED_DIVIDER_RE.test(upperRawLines[i]!)) {
      lastDashedIdx = i;
      break;
    }
  }
  if (lastDashedIdx < 0) return withoutDashed;

  const tail = upperRawLines.slice(lastDashedIdx + 1);
  if (tail.length === 0) return withoutDashed;

  for (let end = tail.length; end >= 1; end--) {
    const minStart = Math.max(0, end - MAX_CLAUDE_COUNTDOWN_WRAP_LINES);
    for (let start = end - 1; start >= minStart; start--) {
      if (BOX_LINE_PREFIX_RE.test(tail[start]!)) break;
      const joined = tail
        .slice(start, end)
        .map((line) => line.trim())
        .join(" ")
        .replace(/\s+/g, " ");
      const match = joined.match(CLAUDE_COUNTDOWN_NOTICE_RE);
      if (!match) continue;
      const normalizedNotice = `${match[1] ?? ""}${match[2]}<countdown>${match[3]}`;
      const beforeLastDashed = upperRawLines
        .slice(0, lastDashedIdx)
        .filter((line) => !DASHED_DIVIDER_RE.test(line));
      return [...beforeLastDashed, ...tail.slice(0, start), normalizedNotice, ...tail.slice(end)];
    }
  }

  return withoutDashed;
}
