import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { describeDecision, describeDecisionOption, type DecisionRowData } from "../shared/decision.js";
import {
  COLLAPSED_OPTION_LINES,
  COLLAPSED_TITLE_LINES,
  decisionColors,
  decisionPresentation,
  formatDecisionTime,
  isLongDecisionContent,
} from "./decision.js";
import { HIT, paletteFor, type WebPressableState } from "./ui/styles.js";

const MemoDecisionRow = memo(function DecisionRow({ item, theme, timestamp }: PluginTimelineItemProps<DecisionRowData>) {
  const [expanded, setExpanded] = useState(false);
  const c = theme.colors;
  const data = item.data;
  const palette = paletteFor(theme);
  const presentation = decisionPresentation(data.outcome);
  const colors = decisionColors(c, palette, presentation.tone);
  const summary = describeDecision(data);
  const optionText = describeDecisionOption(data);
  const timeText = useMemo(() => formatDecisionTime(data.at, timestamp, Date.now()), [data.at, timestamp]);
  const mayTruncate = isLongDecisionContent(data.title, optionText);
  const isTextSelectable = !mayTruncate || expanded;
  const accessibilityLabel = [summary, timeText, data.title, optionText].filter(Boolean).join(", ");
  const containerStyle = {
    minHeight: HIT,
    justifyContent: "center" as const,
    paddingVertical: 6,
    paddingHorizontal: 12,
    gap: 3,
    borderLeftWidth: 3,
    borderLeftColor: colors.border,
  };

  const content = (
    <>
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, flex: 1, minWidth: 0 }}>
          <View
            style={{ height: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
            accessibilityElementsHidden
            importantForAccessibility="no"
          >
            <Icon name={presentation.icon} size={14} color={colors.icon} />
          </View>
          <Text style={{ color: colors.text, fontSize: 13, fontWeight: "500", lineHeight: 18, flex: 1, flexShrink: 1 }}>
            {summary}
          </Text>
        </View>
        {timeText ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 11, lineHeight: 18, flexShrink: 0 }}>
            {timeText}
          </Text>
        ) : null}
      </View>
      {data.title ? (
        <Text
          numberOfLines={!mayTruncate || expanded ? undefined : COLLAPSED_TITLE_LINES}
          selectable={isTextSelectable}
          style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}
        >
          {data.title}
        </Text>
      ) : null}
      {optionText ? (
        <Text
          numberOfLines={!mayTruncate || expanded ? undefined : COLLAPSED_OPTION_LINES}
          selectable={isTextSelectable}
          style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}
        >
          {optionText}
        </Text>
      ) : null}
      {data.note && data.outcome !== "withdrawn" ? (
        <Text
          selectable={isTextSelectable}
          style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}
        >
          {data.note}
        </Text>
      ) : null}
      {mayTruncate ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
          {expanded ? "Show less" : "Show more"}
        </Text>
      ) : null}
    </>
  );

  if (!mayTruncate) {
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
        hovered && !pressed && { backgroundColor: palette.hoverSurface },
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
 * Timeline row for a decided approval or question: outcome tone/icon, decision time, and expandable request title.
 * Exported as a plain function component because Paseo's plugin loader requires `typeof Component === "function"`
 * and rejects `React.memo` exotic component objects directly.
 */
export function DecisionRow(props: PluginTimelineItemProps<DecisionRowData>) {
  return <MemoDecisionRow {...props} />;
}
