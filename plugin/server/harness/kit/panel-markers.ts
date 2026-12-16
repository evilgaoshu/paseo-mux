import { stripAnsi } from "../../backend/shell-quote.js";

const DEFAULT_MAX_PANEL_LINES = 60;

export interface PanelMarkerDetectorOptions {
  /** If any line in the visible viewport matches an exclusion predicate, return `false`. */
  readonly exclude?: readonly ((line: string) => boolean)[];
  /** Maximum trailing non-empty lines inspected from the visible viewport (default 60). */
  readonly maxLines?: number;
}

/**
 * Strip ANSI escape sequences, normalize non-breaking spaces, drop blank lines, and return
 * the trailing `maxLines` non-empty lines of a visible terminal screen.
 */
export function visiblePanelLines(screenText: string, maxLines = DEFAULT_MAX_PANEL_LINES): string[] {
  const lines = stripAnsi(screenText)
    .split(/\r?\n/)
    .map((line) => line.replace(/\u00a0/g, " "))
    .filter((line) => line.trim().length > 0);
  return maxLines > 0 && lines.length > maxLines ? lines.slice(-maxLines) : lines;
}

/**
 * Build a pure screen-text panel marker detector from line-level matchers and optional viewport-level exclusions.
 */
export function createPanelMarkerDetector(
  matchers: readonly ((line: string) => boolean)[],
  options: PanelMarkerDetectorOptions = {},
): (screenText: string) => boolean {
  const maxLines = options.maxLines ?? DEFAULT_MAX_PANEL_LINES;
  const exclusions = options.exclude ?? [];
  return (screenText: string): boolean => {
    const lines = visiblePanelLines(screenText, maxLines);
    if (lines.length === 0) return false;
    if (exclusions.length > 0 && lines.some((line) => exclusions.some((exclude) => exclude(line)))) {
      return false;
    }
    return lines.some((line) => matchers.some((match) => match(line)));
  };
}
