import { memo, useCallback, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { agentLabel } from "../helpers.js";
import { deriveProject } from "../helpers-place.js";
import { agoText, stateDurationText, TICK_SPEECH_MS } from "../time.js";
import { parseTimestampMs, type FlatAgent } from "../view.js";
import * as overviewHooks from "./hooks.js";
import type { Styles, Theme, WebPressableState } from "./styles.js";

function useOptionalTick(intervalMs: number | null): number {
  const hook = "useTick" in overviewHooks ? overviewHooks.useTick : undefined;
  return typeof hook === "function" ? hook(intervalMs) : 0;
}

/**
 * Pure summary text parts for a blocked banner entry: agent label, project/cwd basename,
 * and relative elapsed time since `stateChangedAt` (never inventing a timestamp when missing).
 */
export function blockedBannerItemParts(item: FlatAgent, nowMs: number): {
  label: string;
  project: string;
  since: string | null;
  meta: string;
} {
  const label = agentLabel(item.agent);
  const project = deriveProject(item.workspace, item.agent.cwd).name;
  const since =
    item.agent.stateChangedExact === false
      ? stateDurationText(item.agent.stateChangedAt ?? null, false, nowMs)
      : agoText(item.agent.stateChangedAt ?? null, nowMs, false);
  const meta = [project, since].filter(Boolean).join(" · ");
  return { label, project, since, meta };
}

/**
 * Leaf body for the 1-blocked-agent banner: keeps relative `stateChangedAt` ticking isolated
 * from `MuxOverviewScreen` and reserves an optional `summaryRow` slot under the label.
 */
export const BlockedBannerSingleBody = memo(function BlockedBannerSingleBody({
  item,
  skewMs,
  summaryRow,
  styles,
}: {
  item: FlatAgent;
  skewMs: number;
  /** Optional extra summary line below the agent line (slot for pending decision summary). */
  summaryRow?: ReactNode;
  styles: Styles;
}) {
  useOptionalTick(parseTimestampMs(item.agent.stateChangedAt) !== null ? TICK_SPEECH_MS : null);
  const nowMs = Date.now() + skewMs;
  const { label, project, since } = blockedBannerItemParts(item, nowMs);
  const line = [label, project, since].filter(Boolean).join(" · ");
  const summaryText = item.agent.pendingDecision?.summary.trim() || null;
  const resolvedSummaryRow =
    summaryRow !== undefined ? (
      summaryRow
    ) : summaryText ? (
      <Text style={[styles.muted, styles.paneSummary]} numberOfLines={1} testID="mux-banner-summary">
        {summaryText}
      </Text>
    ) : null;
  return (
    <View style={styles.stackTight}>
      <Text style={styles.bannerText} numberOfLines={1}>{line}</Text>
      {resolvedSummaryRow}
    </View>
  );
});

/**
 * Tappable row inside the multi-blocked banner (2–3 items, or the first 3 when >3 are blocked).
 * Opens the target agent's chat directly (never sending approvals or keystrokes), keeps its
 * minute-resolution clock isolated as a memoized leaf, and reserves an optional `summaryRow` slot.
 */
export const BlockedBannerRow = memo(function BlockedBannerRow({
  item,
  skewMs,
  onPress,
  summaryRow,
  theme,
  styles,
}: {
  item: FlatAgent;
  skewMs: number;
  onPress(item: FlatAgent): void;
  /** Optional extra summary line under the title (slot for pending decision summary). */
  summaryRow?: ReactNode;
  theme: Theme;
  styles: Styles;
}) {
  useOptionalTick(parseTimestampMs(item.agent.stateChangedAt) !== null ? TICK_SPEECH_MS : null);
  const nowMs = Date.now() + skewMs;
  const { label, meta } = blockedBannerItemParts(item, nowMs);
  const summaryText = item.agent.pendingDecision?.summary.trim() || null;
  const resolvedSummaryRow =
    summaryRow !== undefined ? (
      summaryRow
    ) : summaryText ? (
      <Text style={[styles.muted, styles.paneSummary]} numberOfLines={1} testID="mux-banner-summary">
        {summaryText}
      </Text>
    ) : null;
  const accessibilityLabel = [`Open ${label}`, summaryText, meta].filter(Boolean).join(", ");
  const handlePress = useCallback(() => onPress(item), [onPress, item]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint="Opens its chat"
      onPress={handlePress}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.bannerRow,
        hovered && styles.surfaceHovered,
        focused && styles.focusedInset,
        pressed && styles.pressed,
      ]}
    >
      <View style={styles.bannerRowMain}>
        <Text style={styles.bannerRowTitle} numberOfLines={1}>{label}</Text>
        {resolvedSummaryRow}
        {meta ? (
          <Text style={styles.bannerRowMeta} numberOfLines={1}>{meta}</Text>
        ) : null}
      </View>
      <View accessibilityElementsHidden importantForAccessibility="no">
        <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
      </View>
    </Pressable>
  );
});
