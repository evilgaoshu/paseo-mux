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
  readonly icon: string;
}

export interface DecisionColors {
  readonly border: string;
  readonly icon: string;
  readonly text: string;
}

export interface DecisionBadgeSpec {
  readonly icon: string;
  readonly label: string;
  readonly tone: StatusTone;
}

export interface DecisionBadgeColors {
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly icon: string;
  readonly text: string;
}

/**
 * Semantic tone and Lucide icon name for each decision outcome and confirmation state; never colour alone.
 * Unconfirmed / pending deliveries are never presented as `"success"` (Requirement 5.5).
 */
export function decisionPresentation(
  outcome: DecisionRowData["outcome"],
  confirmation?: DecisionRowData["confirmation"],
): DecisionPresentation {
  if (confirmation === "pending") return { tone: "muted", icon: "Clock" };
  if (confirmation === "unconfirmed") return { tone: "warning", icon: "CircleHelp" };
  if (confirmation === "contradicted") return { tone: "danger", icon: "TriangleAlert" };
  switch (outcome) {
    case "approved":
    case "answered":
      return { tone: "success", icon: "CircleCheck" };
    case "denied":
    case "cancelled":
      return { tone: "danger", icon: "CircleX" };
    case "timed_out":
    case "withdrawn":
      return { tone: "warning", icon: "CircleAlert" };
    case "chat":
      return { tone: "muted", icon: "CornerDownLeft" };
  }
}

/** Transport badge shown only for Paseo-initiated rows with an explicit delivery transport. */
export function decisionTransportBadge(
  data: Pick<DecisionRowData, "source" | "transport">,
): DecisionBadgeSpec | null {
  if (data.source !== "paseo" || !data.transport) return null;
  switch (data.transport) {
    case "hook":
      return { icon: "Zap", label: "via hook", tone: "muted" };
    case "screen":
      return { icon: "Terminal", label: "via screen", tone: "muted" };
    case "companion":
      return { icon: "Link2", label: "via companion", tone: "muted" };
  }
}

/** Confirmation-status pill badge; absent on legacy rows without lifecycle confirmation tracking. */
export function decisionConfirmationBadge(
  data: Pick<DecisionRowData, "outcome" | "confirmation">,
): DecisionBadgeSpec | null {
  if (!data.confirmation) return null;
  switch (data.confirmation) {
    case "pending":
      return { icon: "Clock", label: "Awaiting confirmation", tone: "muted" };
    case "confirmed":
      return {
        icon: "Check",
        label: "Confirmed",
        tone: data.outcome === "approved" || data.outcome === "answered" ? "success" : "muted",
      };
    case "unconfirmed":
      return { icon: "CircleHelp", label: "Unconfirmed", tone: "warning" };
    case "contradicted":
      return { icon: "TriangleAlert", label: "Not applied", tone: "danger" };
  }
}

/** Resolves Paseo-native pill surface, border, icon, and label colors for a decision metadata badge. */
export function decisionBadgeColors(
  colors: ThemeColors,
  palette: DerivedPalette,
  tone: StatusTone,
  emphasized = false,
): DecisionBadgeColors {
  switch (tone) {
    case "success":
      return {
        backgroundColor: palette.successTint,
        borderColor: "transparent",
        icon: palette.statusSuccess,
        text: palette.statusSuccess,
      };
    case "warning":
      return {
        backgroundColor: palette.warningTint,
        borderColor: "transparent",
        icon: palette.statusWarning,
        text: palette.statusWarning,
      };
    case "danger":
      return {
        backgroundColor: palette.dangerTint,
        borderColor: emphasized ? palette.statusDanger : "transparent",
        icon: palette.statusDanger,
        text: palette.statusDanger,
      };
    case "accent":
      return {
        backgroundColor: palette.accentTint,
        borderColor: "transparent",
        icon: palette.readableAccent,
        text: palette.readableAccent,
      };
    case "muted":
      return {
        backgroundColor: palette.surface3,
        borderColor: palette.pillBorder,
        icon: colors.foregroundMuted,
        text: colors.foregroundMuted,
      };
  }
}

const INLINE_TRANSPORT_PREFIXES = ["Approved in ", "Denied in ", "Answered in ", "Cancelled in "] as const;

/** Builds a clean screen-reader label combining summary, optional transport/confirmation badges, time, title, and option. */
export function buildDecisionAccessibilityLabel(params: {
  summary: string;
  transportBadge: DecisionBadgeSpec | null;
  confirmationBadge: DecisionBadgeSpec | null;
  timeText: string | null;
  title?: string;
  optionText?: string | null;
}): string {
  const { summary, transportBadge, confirmationBadge, timeText, title, optionText } = params;
  if (!transportBadge && !confirmationBadge) {
    return [summary, timeText, title, optionText].filter(Boolean).join(", ");
  }

  let lead = summary;
  let extraTransport: string | null = null;
  if (transportBadge) {
    const alreadyInSummary = summary.toLowerCase().includes(transportBadge.label.toLowerCase());
    if (!alreadyInSummary) {
      if (INLINE_TRANSPORT_PREFIXES.some((prefix) => summary.startsWith(prefix))) {
        lead = `${summary} ${transportBadge.label}`;
      } else {
        extraTransport = transportBadge.label;
      }
    }
  }

  return [lead, extraTransport, confirmationBadge?.label ?? null, timeText, title, optionText]
    .filter(Boolean)
    .join(", ");
}

/** Resolves WCAG-calibrated border, icon, and summary colors from the derived theme palette. */
export function decisionColors(colors: ThemeColors, palette: DerivedPalette, tone: StatusTone): DecisionColors {
  switch (tone) {
    case "success":
      return { border: palette.statusSuccess, icon: palette.statusSuccess, text: palette.statusSuccess };
    case "danger":
      return { border: palette.statusDanger, icon: palette.statusDanger, text: palette.statusDanger };
    case "warning":
      return { border: palette.statusWarning, icon: palette.statusWarning, text: palette.statusWarning };
    case "accent":
      return { border: palette.readableAccent, icon: palette.readableAccent, text: palette.readableAccent };
    case "muted":
      return { border: colors.border, icon: colors.foregroundMuted, text: colors.foreground };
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
