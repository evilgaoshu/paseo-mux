import { stripAnsi } from "../../backend/shell-quote.js";

const DEFAULT_MAX_PANEL_LINES = 60;
const DEFAULT_FOOTER_LINES = 4;
const MAX_LINES_BELOW_BOTTOM_RULE = 3;
const MAX_FLOATING_BOX_LINES = 40;
const MAX_PROMPT_TAIL_LINES = 6;

/**
 * Horizontal separator or composer border line (plain rule `─`/`━`/`═`, upper-eighth top border `▔`,
 * split-pane rule ending in `│`, rounded box top/bottom border, overflow rule `─── ↑ N more ───`,
 * or busy-status rule).
 */
const HORIZONTAL_RULE_RE =
  /^\s*(?:[─━═]{8,}|▔{8,}|╭[─━═]{8,}╮|╰[─━═]{8,}╯|[─━═]{3,}\s*[↑↓]\s*\d+\s*more\s*[─━═]{3,}|[─━═]{2,}\s+\S+\s+Working\s+[─━═]{8,})\s*$|^\s*[─━═]{20,}│/;

/** Bottom border of a floating rounded box (`╰────...────╯`). */
const FLOATING_BOX_BOTTOM_RE = /^\s*╰[─━═]{8,}╯\s*$/;
/** Top border of a floating rounded box (`╭────...────╮`, including optional close glyph). */
const FLOATING_BOX_TOP_RE = /^\s*╭[─━═]{8,}[^╮\n]*╮\s*$/;
/** Interior wall line of a floating rounded box (`│ ... │`). */
const FLOATING_BOX_BODY_RE = /^\s*│.*│\s*$/;
/** Prompt glyph at the start of an unbordered composer or picker row (`❯`, `›`, `>`). */
const PROMPT_GLYPH_LINE_RE = /^\s*(?:│\s*)?[❯›>](?:\s|$)/;

export interface PanelMarkerDetectorOptions {
  /**
   * If any line in the active panel/dialog exclusion region matches an exclusion predicate, return `false`.
   * Stops at an intact top horizontal rule so historical transcript above a real panel does not suppress it,
   * while failing closed across the visible dialog body when no top border is visible.
   */
  readonly exclude?: readonly ((line: string) => boolean)[];
  /** Optional screen-level exclusion predicate evaluated only after a line marker matches (e.g. active approval dialog). */
  readonly excludeScreen?: (plainScreen: string) => boolean;
  /** Maximum trailing non-empty lines inspected from the visible viewport (default 60). */
  readonly maxLines?: number;
  /**
   * When `true`, lines strictly inside an intact bottom composer box (between its top and bottom
   * horizontal rules) are omitted from panel-marker matching so user drafts quoting panel footers
   * cannot trigger false positives. Defaults to `false` so TUIs whose panels render inside the same
   * horizontal rules as the editor stay detected.
   */
  readonly excludeComposerInterior?: boolean;
  /**
   * When `true`, also scan a floating rounded box (`╭───╮ ... │ ... │ ... ╰───╯`) sitting
   * immediately above an intact bottom composer's top rule (or standalone at the bottom).
   */
  readonly allowFloatingBoxAboveComposer?: boolean;
  /**
   * Number of trailing non-empty lines scanned when no horizontal rule or bottom prompt glyph
   * anchors the composer region (default 4).
   */
  readonly footerLines?: number;
  /**
   * When `false`, do not slice at a trailing prompt glyph (`❯`, `›`, `>`) below a single top
   * horizontal rule, keeping the full top-ruled panel region even when a menu selection cursor
   * sits near the bottom of a short viewport. Defaults to `true` so unbordered composers beneath
   * a transcript rule still drop transcript lines above the prompt.
   */
  readonly hasUnborderedComposer?: boolean;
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

function collectFloatingBoxEndingAt(lines: readonly string[], bottomIdx: number): string[] {
  if (bottomIdx < 0 || !FLOATING_BOX_BOTTOM_RE.test(lines[bottomIdx]!)) {
    return [];
  }
  const collected: string[] = [lines[bottomIdx]!];
  const floor = Math.max(0, bottomIdx - MAX_FLOATING_BOX_LINES);
  for (let i = bottomIdx - 1; i >= floor; i--) {
    const line = lines[i]!;
    if (FLOATING_BOX_TOP_RE.test(line)) {
      collected.push(line);
      break;
    }
    if (!FLOATING_BOX_BODY_RE.test(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.reverse();
}

function findBottomHorizontalRules(lines: readonly string[]): { lastRuleIdx: number; prevRuleIdx: number } {
  let lastRuleIdx = -1;
  let prevRuleIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (HORIZONTAL_RULE_RE.test(lines[i]!)) {
      if (lastRuleIdx === -1) {
        lastRuleIdx = i;
      } else {
        prevRuleIdx = i;
        break;
      }
    }
  }
  return { lastRuleIdx, prevRuleIdx };
}

/**
 * Restrict panel-marker matching to the composer / bottom-panel region so transcript prose above
 * the composer quoting phrases like `esc to close` cannot trigger false panel refusals.
 */
export function selectPanelMarkerLines(
  lines: readonly string[],
  options: Pick<
    PanelMarkerDetectorOptions,
    "excludeComposerInterior" | "allowFloatingBoxAboveComposer" | "footerLines" | "hasUnborderedComposer"
  > = {},
): string[] {
  if (lines.length === 0) return [];
  const excludeInterior = options.excludeComposerInterior === true;
  const allowFloatingAbove = options.allowFloatingBoxAboveComposer === true;
  const hasUnborderedComposer = options.hasUnborderedComposer !== false;
  const footerLines = options.footerLines ?? DEFAULT_FOOTER_LINES;
  const { lastRuleIdx, prevRuleIdx } = findBottomHorizontalRules(lines);

  if (lastRuleIdx !== -1) {
    const linesBelowLastRule = lines.length - 1 - lastRuleIdx;
    if (linesBelowLastRule <= MAX_LINES_BELOW_BOTTOM_RULE) {
      if (prevRuleIdx !== -1) {
        // Intact bottom rule pair (composer or bordered selector panel): drop transcript strictly above `prevRuleIdx`.
        const floatingAbove = allowFloatingAbove ? collectFloatingBoxEndingAt(lines, prevRuleIdx - 1) : [];
        if (excludeInterior) {
          return [
            ...floatingAbove,
            lines[prevRuleIdx]!,
            lines[lastRuleIdx]!,
            ...lines.slice(lastRuleIdx + 1),
          ];
        }
        return [...floatingAbove, ...lines.slice(prevRuleIdx)];
      }
      // Single horizontal rule near the bottom (standalone floating box, compact single-rule panel,
      // or a tall bordered selector whose top rule scrolled off-screen).
      if (allowFloatingAbove && FLOATING_BOX_BOTTOM_RE.test(lines[lastRuleIdx]!)) {
        return [...collectFloatingBoxEndingAt(lines, lastRuleIdx), ...lines.slice(lastRuleIdx + 1)];
      }
      if (excludeInterior) {
        return lines.slice(lastRuleIdx);
      }
      return lines.slice(Math.max(0, lastRuleIdx - footerLines));
    }

    // Content extends well below the last horizontal rule (below-composer panel, single-top-rule
    // panel replacing the composer, or an unbordered composer sitting beneath a stray rule in the
    // transcript). When the harness can render an unbordered composer, drop lines above a trailing
    // prompt glyph; bordered-composer harnesses keep the full panel from `lastRuleIdx` downward.
    if (hasUnborderedComposer) {
      const promptFloor = Math.max(lastRuleIdx + 1, lines.length - MAX_PROMPT_TAIL_LINES);
      for (let i = lines.length - 1; i >= promptFloor; i--) {
        if (PROMPT_GLYPH_LINE_RE.test(lines[i]!)) {
          return lines.slice(i + 1);
        }
      }
    }
    return lines.slice(lastRuleIdx);
  }

  // No horizontal rule in the viewport: if an unbordered composer or picker prompt glyph sits near
  // the bottom, scan only the lines below it so transcript lines above the prompt cannot match.
  const promptFloor = Math.max(0, lines.length - MAX_PROMPT_TAIL_LINES);
  for (let i = lines.length - 1; i >= promptFloor; i--) {
    if (PROMPT_GLYPH_LINE_RE.test(lines[i]!)) {
      return lines.slice(i + 1);
    }
  }

  // Fallback when neither a horizontal rule nor a prompt glyph anchors the bottom: scan trailing footer lines.
  return lines.length > footerLines ? lines.slice(-footerLines) : [...lines];
}

/**
 * Select the visible viewport lines scanned by `options.exclude`.
 *
 * When an intact bottom horizontal-rule pair bounds the active panel (`prevRuleIdx`..`lastRuleIdx`),
 * stop at `prevRuleIdx` (plus any attached floating box) so historical transcript prose strictly above
 * the panel's top border cannot suppress a real panel. When no top rule bounds the panel (a tall
 * dialog whose top border scrolled off-screen, or an unframed screen), or when content extends below a
 * single top rule, fail closed by keeping the whole visible dialog body rather than slicing to the
 * narrow matcher footer window.
 */
export function selectPanelExclusionLines(
  lines: readonly string[],
  options: Pick<PanelMarkerDetectorOptions, "allowFloatingBoxAboveComposer"> = {},
): readonly string[] {
  if (lines.length === 0) return [];
  const allowFloatingAbove = options.allowFloatingBoxAboveComposer === true;
  const { lastRuleIdx, prevRuleIdx } = findBottomHorizontalRules(lines);

  if (lastRuleIdx !== -1) {
    const linesBelowLastRule = lines.length - 1 - lastRuleIdx;
    if (linesBelowLastRule <= MAX_LINES_BELOW_BOTTOM_RULE) {
      if (prevRuleIdx !== -1) {
        const floatingAbove = allowFloatingAbove ? collectFloatingBoxEndingAt(lines, prevRuleIdx - 1) : [];
        return [...floatingAbove, ...lines.slice(prevRuleIdx)];
      }
      return lines;
    }
    return lines.slice(lastRuleIdx);
  }

  return lines;
}

/**
 * Build a pure screen-text panel marker detector from line-level matchers and optional panel/screen exclusions.
 */
export function createPanelMarkerDetector(
  matchers: readonly ((line: string) => boolean)[],
  options: PanelMarkerDetectorOptions = {},
): (screenText: string) => boolean {
  const maxLines = options.maxLines ?? DEFAULT_MAX_PANEL_LINES;
  const exclusions = options.exclude ?? [];
  const excludeScreen = options.excludeScreen;
  return (screenText: string): boolean => {
    const plain = stripAnsi(screenText);
    const lines = visiblePanelLines(plain, maxLines);
    if (lines.length === 0) return false;
    const region = selectPanelMarkerLines(lines, options);
    if (!region.some((line) => matchers.some((match) => match(line)))) {
      return false;
    }
    if (exclusions.length > 0) {
      const exclusionRegion = selectPanelExclusionLines(lines, options);
      if (exclusionRegion.some((line) => exclusions.some((exclude) => exclude(line)))) {
        return false;
      }
    }
    if (excludeScreen?.(plain)) {
      return false;
    }
    return true;
  };
}
