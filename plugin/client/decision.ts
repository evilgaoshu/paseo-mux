import type { DecisionRowData } from "../shared/decision.js";
import type { StatusTone } from "./helpers.js";
import { clockText, clockTextMs } from "./time.js";
import type { DerivedPalette, ThemeColors } from "./ui/theme-colors.js";

/** Pure presentation helpers for `DecisionRow` (no React, no React Native). */

export const COLLAPSED_TITLE_LINES = 4;
export const COLLAPSED_OPTION_LINES = 2;
const LONG_TITLE_CHARS = 140;
const LONG_OPTION_CHARS = 80;

export interface DecisionPresentation {
  readonly tone: StatusTone;
  readonly glyph: string;
}

export interface DecisionColors {
  readonly border: string;
  readonly glyph: string;
  readonly text: string;
}

/** Semantic tone and monochrome glyph for each decision outcome; never colour alone. */
export function decisionPresentation(outcome: DecisionRowData["outcome"]): DecisionPresentation {
  switch (outcome) {
    case "approved":
    case "answered":
      return { tone: "success", glyph: "✓" };
    case "denied":
    case "cancelled":
      return { tone: "danger", glyph: "✕" };
    case "timed_out":
    case "withdrawn":
      return { tone: "warning", glyph: "!" };
    case "chat":
      return { tone: "muted", glyph: "↩\uFE0E" };
  }
}

/** Resolves WCAG-calibrated border, glyph, and summary colors from the derived theme palette. */
export function decisionColors(colors: ThemeColors, palette: DerivedPalette, tone: StatusTone): DecisionColors {
  switch (tone) {
    case "success":
      return { border: palette.statusSuccess, glyph: palette.statusSuccess, text: palette.statusSuccess };
    case "danger":
      return { border: palette.statusDanger, glyph: palette.statusDanger, text: palette.statusDanger };
    case "warning":
      return { border: palette.statusWarning, glyph: palette.statusWarning, text: palette.statusWarning };
    case "accent":
      return { border: palette.readableAccent, glyph: palette.readableAccent, text: palette.readableAccent };
    case "muted":
      return { border: colors.border, glyph: colors.foregroundMuted, text: colors.foreground };
  }
}

/** Formats the decision time using `data.at` first, falling back to the timeline item's `timestamp`. */
export function formatDecisionTime(
  at: string | null | undefined,
  timestamp: Date | null | undefined,
  nowMs: number,
  timeZone?: string,
): string | null {
  const fromData = clockText(at ?? null, nowMs, timeZone);
  if (fromData !== null) return fromData;
  return timestamp instanceof Date ? clockTextMs(timestamp.getTime(), nowMs, timeZone) : null;
}

function isLongText(text: string, maxChars: number, maxLines: number): boolean {
  if (text.length > maxChars) return true;
  let newlines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && ++newlines >= maxLines) return true;
  }
  return false;
}

/** Heuristic for showing the expand/collapse affordance on long or multi-line approval titles. */
export function isLongDecisionTitle(title: string): boolean {
  return isLongText(title, LONG_TITLE_CHARS, COLLAPSED_TITLE_LINES);
}

/** Heuristic for showing the expand/collapse affordance on long or multi-line decision option labels. */
export function isLongDecisionOption(optionText: string | null | undefined): boolean {
  return !!optionText && isLongText(optionText, LONG_OPTION_CHARS, COLLAPSED_OPTION_LINES);
}

/** True when either the request title or the formatted option label may truncate while collapsed. */
export function isLongDecisionContent(title: string, optionText?: string | null): boolean {
  return isLongDecisionTitle(title) || isLongDecisionOption(optionText);
}
