import { stripAnsi } from "../../backend/shell-quote.js";

/** Composer rule: a full-width line of box-drawing dashes. */
const COMPOSER_RULE_RE = /^\s*[─━═]{12,}\s*$/;
/** Footer segment naming the permission mode (`⏸ manual mode on`, `⏵⏵ accept edits on`, `⏵⏵ auto mode on`, ...). */
const MODE_SEGMENT_RE = /^(?:⏸|⏵⏵)\s*(?:manual|auto|plan|accept edits|bypass permissions)\b/i;
/** Footer segment of the idle hint line (`? for shortcuts`). */
const SHORTCUTS_SEGMENT_RE = /^\?\s*for shortcuts\b/i;
/** Footer segment counting background shells: `1 shell`, `2 shells`. */
const SHELL_SEGMENT_RE = /^([1-9]\d{0,3}) shells?$/i;
/** Footer segment once an agent runs beside other work: only the total, `4 background tasks`. */
const TASK_SEGMENT_RE = /^([1-9]\d{0,3}) background tasks?$/i;
/** Footer segment with monitors, alone or after the shells: `1 monitor`, `2 shells, 1 monitor`. */
const MONITOR_SEGMENT_RE = /^(?:([1-9]\d{0,3}) shells?, )?([1-9]\d{0,3}) monitors?$/i;
/** The prompt row of the composer, directly under its top rule. */
const PROMPT_ROW_RE = /^\s*❯/;
/** How far above the footer's rule the composer's top rule may sit (a multi-line draft grows the box). */
const MAX_COMPOSER_ROWS = 12;
/** Rows below the composer: any custom `statusLine` rows, then the mode line. */
const MAX_FOOTER_LINES = 10;

/**
 * Number of background shells (`Bash` with `run_in_background`) Claude Code reports in its composer footer
 * (`⏸ manual mode on · 2 shells · ← for agents · ↓ to manage`), read from the live visible screen. A custom
 * `statusLine` is drawn between the composer and that line, so the last recognised row is the one that counts.
 *
 * - `null`: unknown. The composer box or its footer is not positively recognised (a panel, dialog, working screen,
 *   or an unreadable screen), the footer is cut off with `…` before a shell segment could be seen, or it names
 *   monitors or only a total of mixed tasks (see `parseClaudeBackgroundTaskCount`).
 * - `0`: the footer is positively recognised (mode or shortcuts segment) and has no shell segment.
 * - `n >= 1`: the footer lists exactly one `n shell(s)` segment.
 *
 * Pure. Only the integer leaves this function: the footer text is never logged or stored.
 */
export function parseClaudeBackgroundShellCount(screenText: string): number | null {
  const segments = footerModeSegments(screenText);
  const shells = segments && countOf(segments, SHELL_SEGMENT_RE);
  return segments && shells === 0 && countOf(segments, TASK_SEGMENT_RE, MONITOR_SEGMENT_RE) !== 0 ? null : shells;
}

/**
 * The footer's total when more than plain shells run (`⏸ manual mode on · 4 background tasks`, or the sum of
 * `2 shells, 1 monitor`), with the same `null` (unknown) and `0` (recognised, no such segment) as the shell count.
 * The footer leaves out agents that run alone.
 */
export function parseClaudeBackgroundTaskCount(screenText: string): number | null {
  const segments = footerModeSegments(screenText);
  return segments && countOf(segments, TASK_SEGMENT_RE, MONITOR_SEGMENT_RE);
}

/** Segments of the mode line under a recognised composer box, or `null` when there is none. */
function footerModeSegments(screenText: string): string[] | null {
  const lines = screenText.split("\n").map((line) => stripAnsi(line).trimEnd());
  let bottomRule = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (COMPOSER_RULE_RE.test(lines[i]!)) {
      bottomRule = i;
      break;
    }
  }
  if (bottomRule < 0 || !isComposerAbove(lines, bottomRule)) return null;
  const footerLines = lines.slice(bottomRule + 1).filter((line) => line.trim() !== "");
  if (footerLines.length === 0 || footerLines.length > MAX_FOOTER_LINES) return null;
  return footerLines.map(footerSegments).findLast(isModeLine) ?? null;
}

/** Sum of the numbers captured in the one segment that matches a pattern. */
function countOf(segments: readonly string[], ...patterns: readonly RegExp[]): number | null {
  const counts = segments.flatMap((segment) => {
    const match = patterns.map((pattern) => pattern.exec(segment)).find((found) => found !== null);
    return match ? [match.slice(1).reduce((sum, n) => sum + Number(n ?? 0), 0)] : [];
  });
  if (counts.length > 1) return null;
  if (counts.length === 1) return counts[0]!;
  // A footer cut off with `…` may have lost its count: unknown, not zero.
  return segments.some((segment) => segment.includes("…")) ? null : 0;
}

/** The ` · `-separated left part of a footer row, without the right-aligned effort indicator (after a wide gap). */
function footerSegments(line: string): string[] {
  return line.trim().split(/\s{2,}/)[0]!.split(" · ").map((segment) => segment.trim());
}

function isModeLine(segments: readonly string[]): boolean {
  return segments.some((segment) => MODE_SEGMENT_RE.test(segment) || SHORTCUTS_SEGMENT_RE.test(segment));
}

/** True when a `❯` prompt row sits directly under an earlier composer rule above `bottomRule` (the box, not a dialog). */
function isComposerAbove(lines: readonly string[], bottomRule: number): boolean {
  const first = Math.max(0, bottomRule - MAX_COMPOSER_ROWS);
  for (let top = bottomRule - 1; top >= first; top--) {
    if (!COMPOSER_RULE_RE.test(lines[top]!)) continue;
    return top + 1 < bottomRule && PROMPT_ROW_RE.test(lines[top + 1]!);
  }
  return false;
}
