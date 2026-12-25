import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { describeDecision, describeDecisionOption, type DecisionRowData } from "../shared/decision.js";
import {
  COLLAPSED_TITLE_LINES,
  buildDecisionAccessibilityLabel,
  decisionBadgeColors,
  decisionColors,
  decisionConfirmationBadge,
  decisionHeadline,
  decisionInlineMeta,
  decisionPresentation,
  decisionScopeBadge,
  decisionSourceSummary,
  decisionTransportBadge,
  formatDecisionTime,
  hasDecisionDetails,
  parseDecisionTarget,
  type DecisionBadgeSpec,
} from "./decision.js";
import { HIT, paletteFor, type WebPressableState } from "./ui/styles.js";

const MemoDecisionRow = memo(function DecisionRow({ item, theme, timestamp }: PluginTimelineItemProps<DecisionRowData>) {
  const [expanded, setExpanded] = useState(false);
  const c = theme.colors;
  const data = item.data;
  const palette = paletteFor(theme);
  const presentation = decisionPresentation(data.outcome, data.confirmation);
  const colors = decisionColors(c, palette, presentation.tone);
  const summary = describeDecision(data);
  const headline = decisionHeadline(data);
  const optionText = describeDecisionOption(data);
  const transportBadge = decisionTransportBadge(data);
  const confirmationBadge = decisionConfirmationBadge(data);
  const scopeBadge = decisionScopeBadge(data);
  const parsedTarget = parseDecisionTarget(data);
  const inlineMeta = decisionInlineMeta(data, parsedTarget.agent, headline);
  const sourceSummary = decisionSourceSummary(data);
  const isContradicted = data.confirmation === "contradicted";
  const secondaryTextColor = isContradicted ? c.foreground : c.foregroundMuted;
  const targetTextColor = isContradicted ? c.foreground : c.foreground;
  const timeText = useMemo(() => formatDecisionTime(data.at, timestamp, Date.now()), [data.at, timestamp]);
  const hasDetails = hasDecisionDetails(data, parsedTarget.target);
  const isTextSelectable = !hasDetails || expanded;
  const accessibilityLabel = buildDecisionAccessibilityLabel({
    summary,
    transportBadge,
    confirmationBadge,
    timeText,
    title: data.title,
    optionText,
  });
  const containerStyle = {
    minHeight: HIT,
    justifyContent: "center" as const,
    paddingVertical: 5,
    paddingHorizontal: 12,
    gap: 4,
    borderLeftWidth: 3,
    borderLeftColor: colors.border,
    ...(isContradicted ? { backgroundColor: palette.dangerTint, borderRadius: 6 } : {}),
  };

  const renderBadge = (spec: DecisionBadgeSpec, emphasized = false) => {
    const badgeColors = decisionBadgeColors(c, palette, spec.tone, emphasized);
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          borderRadius: 9999,
          borderWidth: spec.icon || emphasized ? 1 : 0,
          borderColor: badgeColors.borderColor,
          backgroundColor: badgeColors.backgroundColor,
          paddingHorizontal: 7,
          paddingVertical: 1,
          maxWidth: "100%",
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {spec.icon ? (
          <View
            style={{ alignItems: "center", justifyContent: "center", flexShrink: 0 }}
            accessibilityElementsHidden
            importantForAccessibility="no"
          >
            <Icon name={spec.icon} size={11} color={badgeColors.icon} />
          </View>
        ) : null}
        <Text
          style={{
            color: badgeColors.text,
            fontSize: 11,
            fontWeight: "500",
            lineHeight: 15,
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {spec.label}
        </Text>
      </View>
    );
  };

  const showSecondRow = Boolean(parsedTarget.target) || hasDetails;
  const ruleText = data.optionLabel?.trim() || null;
  const noteText = data.note && data.outcome !== "withdrawn" ? data.note : null;

  const content = (
    <>
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
            <View
              style={{ height: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
              accessibilityElementsHidden
              importantForAccessibility="no"
            >
              <Icon name={presentation.icon} size={14} color={colors.icon} />
            </View>
            <Text
              style={{
                color: colors.text,
                fontSize: 13,
                fontWeight: isContradicted ? "600" : "500",
                lineHeight: 18,
                flexShrink: 1,
                minWidth: 0,
              }}
            >
              {headline}
            </Text>
          </View>
          {scopeBadge ? renderBadge(scopeBadge) : null}
          {confirmationBadge ? renderBadge(confirmationBadge, isContradicted) : null}
          {inlineMeta ? (
            <Text
              style={{
                color: secondaryTextColor,
                fontSize: 11.5,
                lineHeight: 18,
                flexShrink: 1,
                minWidth: 0,
              }}
            >
              {inlineMeta}
            </Text>
          ) : null}
        </View>
        {timeText ? (
          <Text style={{ color: secondaryTextColor, fontSize: 11, lineHeight: 18, flexShrink: 0 }}>
            {timeText}
          </Text>
        ) : null}
      </View>
      {showSecondRow ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "baseline",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 20,
          }}
        >
          {parsedTarget.target ? (
            <Text
              numberOfLines={!hasDetails || expanded ? undefined : COLLAPSED_TITLE_LINES}
              selectable={isTextSelectable}
              style={{
                color: parsedTarget.isCommandLike ? targetTextColor : secondaryTextColor,
                fontSize: 12,
                lineHeight: 17,
                flex: 1,
                flexShrink: 1,
                minWidth: 0,
                ...(parsedTarget.isCommandLike ? { fontFamily: "monospace" } : {}),
              }}
            >
              {parsedTarget.isCommandLike ? `$ ${parsedTarget.target}` : parsedTarget.target}
            </Text>
          ) : (
            <View style={{ flex: 1 }} />
          )}
          {hasDetails ? (
            <Text style={{ color: secondaryTextColor, fontSize: 11, fontWeight: "500", lineHeight: 17, flexShrink: 0 }}>
              {expanded ? "Hide ▾" : "Details ▸"}
            </Text>
          ) : null}
        </View>
      ) : null}
      {noteText ? (
        <Text
          selectable={isTextSelectable}
          style={{ color: secondaryTextColor, fontSize: 12, lineHeight: 17, paddingLeft: 20 }}
        >
          {noteText}
        </Text>
      ) : null}
      {hasDetails && expanded && (ruleText || sourceSummary) ? (
        <View
          style={{
            marginLeft: 20,
            marginTop: 2,
            paddingVertical: 6,
            paddingHorizontal: 10,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: isContradicted ? palette.statusDanger : c.border,
            backgroundColor: isContradicted ? "transparent" : c.surface1,
            gap: 3,
          }}
        >
          {ruleText ? (
            <Text selectable style={{ color: secondaryTextColor, fontSize: 11.5, lineHeight: 16 }}>
              {`Rule: ${ruleText}`}
            </Text>
          ) : null}
          {sourceSummary ? (
            <Text selectable style={{ color: secondaryTextColor, fontSize: 11.5, lineHeight: 16 }}>
              {`Source: ${sourceSummary}`}
            </Text>
          ) : null}
        </View>
      ) : null}
    </>
  );

  if (!hasDetails) {
    return (
      <View accessibilityLabel={accessibilityLabel} style={containerStyle}>
        {content}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={expanded ? "Collapse approval details" : "Expand full approval details"}
      accessibilityState={{ expanded }}
      aria-expanded={expanded}
      onPress={() => setExpanded((prev) => !prev)}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        containerStyle,
        pressed && { opacity: 0.8 },
        hovered && !pressed && (isContradicted ? { opacity: 0.92 } : { backgroundColor: palette.hoverSurface }),
        focused && {
          outlineWidth: 2,
          outlineStyle: "solid" as const,
          outlineColor: palette.borderFocus,
          outlineOffset: -2,
        },
      ]}
    >
      {content}
    </Pressable>
  );
});

/**
 * Timeline row for a decided approval or question: compact 2-line event layout with inline scope/source metadata
 * and an expandable details drawer for full CLI rules and notes.
 * Exported as a plain function component because Paseo's plugin loader requires `typeof Component === "function"`
 * and rejects `React.memo` exotic component objects directly.
 */
export function DecisionRow(props: PluginTimelineItemProps<DecisionRowData>) {
  return <MemoDecisionRow {...props} />;
}
