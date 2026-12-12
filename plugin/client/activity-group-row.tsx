import { memo, useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  summarizeActivityGroup,
  type ActivityGroupData,
  type ActivityStep,
  type ActivityStepKind,
} from "../shared/activity-group.js";
import type { StatusTone } from "./helpers.js";
import { HIT, monoFontFamily, paletteFor, toneColor, type WebPressableState } from "./ui/styles.js";

/** Matches the server's keep-first-5-and-last-N step truncation split. */
export const OMISSION_HEAD_COUNT = 5;

const HEADER_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 } as const;
const STEP_HIT_SLOP = { top: 4, bottom: 4, left: 4, right: 4 } as const;

export interface GroupIndicator {
  readonly icon: string;
  readonly tone: StatusTone;
}

export interface OmissionStepSplit {
  readonly head: readonly ActivityStep[];
  readonly omitted: number;
  readonly tail: readonly ActivityStep[];
}

/** Lucide icon name for each collapsed activity step kind. */
export function stepKindIcon(kind: ActivityStepKind): string {
  switch (kind) {
    case "thinking":
      return "LoaderCircle";
    case "command":
      return "Terminal";
    case "read":
      return "FileText";
    case "search":
      return "Search";
    case "fetch":
      return "Globe";
    case "tool":
      return "Wrench";
  }
}

/** Semantic tone for an individual step row; an error message always elevates to danger. */
export function stepStatusTone(step: Pick<ActivityStep, "status" | "error">): StatusTone {
  if (step.status === "failed" || step.error?.trim()) return "danger";
  switch (step.status) {
    case "running":
      return "accent";
    case "canceled":
      return "warning";
    case "completed":
      return "muted";
  }
}

/** Header indicator Lucide icon name and semantic tone for the collapsed/expanded activity group row. */
export function groupIndicator(status: ActivityGroupData["status"], expanded: boolean): GroupIndicator {
  switch (status) {
    case "running":
      return { icon: expanded ? "ChevronDown" : "LoaderCircle", tone: "accent" };
    case "failed":
      return { icon: expanded ? "ChevronDown" : "ChevronRight", tone: "danger" };
    case "completed":
      return { icon: expanded ? "ChevronDown" : "ChevronRight", tone: "muted" };
  }
}

/** True when a step carries secondary metadata or body content worth expanding on tap. */
export function hasExpandableDetail(step: Pick<ActivityStep, "subtitle" | "detail" | "error">): boolean {
  return Boolean(step.subtitle?.trim() || step.detail?.trim() || step.error?.trim());
}

/** Compact label for a non-zero command exit code, or null when absent/zero. */
export function formatStepExitCode(exitCode: number | null | undefined): string | null {
  if (typeof exitCode !== "number" || !Number.isFinite(exitCode) || exitCode === 0) return null;
  return `exit ${exitCode}`;
}

/** Splits steps around the server's keep-first-5 truncation boundary so the omission notice appears in place. */
export function splitStepsForOmissionNotice(
  steps: readonly ActivityStep[],
  omittedSteps?: number,
): OmissionStepSplit {
  const omitted = typeof omittedSteps === "number" && omittedSteps > 0 ? omittedSteps : 0;
  if (omitted === 0) {
    return { head: steps, omitted: 0, tail: [] };
  }
  if (steps.length <= OMISSION_HEAD_COUNT) {
    return { head: steps, omitted, tail: [] };
  }
  return {
    head: steps.slice(0, OMISSION_HEAD_COUNT),
    omitted,
    tail: steps.slice(OMISSION_HEAD_COUNT),
  };
}

/** Formats the muted inline omission notice inserted between head and tail steps. */
export function formatOmittedStepsLabel(omitted: number): string {
  return omitted === 1 ? "… 1 earlier step omitted" : `… ${omitted} earlier steps omitted`;
}

const MemoActivityGroupRow = memo(function ActivityGroupRowInner({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<ActivityGroupData>) {
  const [expanded, setExpanded] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const palette = paletteFor(theme);
  const data = item.data;
  const monoFont = useMemo(() => monoFontFamily(), []);

  const summary = useMemo(() => summarizeActivityGroup(data), [data]);
  const indicator = groupIndicator(data.status, expanded);
  const indicatorColor = toneColor(theme, indicator.tone);
  const stepSplit = useMemo(
    () => splitStepsForOmissionNotice(data.steps, data.omittedSteps),
    [data.steps, data.omittedSteps],
  );

  const hoverStyle = useMemo(() => ({ backgroundColor: palette.hoverSurface }), [palette.hoverSurface]);
  const focusRingStyle = useMemo(
    () => ({
      outlineWidth: 2,
      outlineStyle: "solid" as const,
      outlineColor: palette.borderFocus,
      outlineOffset: -1,
    }),
    [palette.borderFocus],
  );

  const toggleGroup = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  const toggleStep = useCallback((stepId: string) => {
    setExpandedSteps((prev) => ({ ...prev, [stepId]: !prev[stepId] }));
  }, []);

  const accessibilityLabel = [summary.primary, summary.secondary, summary.failedText]
    .filter(Boolean)
    .join(", ");

  const renderStep = (step: ActivityStep) => {
    const expandable = hasExpandableDetail(step);
    const stepExpanded = Boolean(expandedSteps[step.id]);
    const tone = stepStatusTone(step);
    const isDanger = tone === "danger";
    const iconColor = toneColor(theme, tone);
    const exitText = formatStepExitCode(step.exitCode);
    const isCommand = step.kind === "command";
    const labelColor = isDanger
      ? palette.statusDanger
      : step.status === "running"
        ? c.foreground
        : c.foregroundMuted;

    const headerLine = (
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, minWidth: 0 }}>
        <View
          style={{
            width: 14,
            height: 18,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
          accessibilityElementsHidden
          importantForAccessibility="no"
        >
          <Icon name={stepKindIcon(step.kind)} size={12} color={iconColor} />
        </View>
        <Text
          numberOfLines={stepExpanded ? undefined : 1}
          ellipsizeMode="tail"
          selectable={stepExpanded}
          style={{
            color: labelColor,
            fontSize: 12,
            lineHeight: 18,
            flex: 1,
            minWidth: 0,
            ...(isCommand ? { fontFamily: monoFont } : {}),
          }}
        >
          {step.label}
        </Text>
        {exitText ? (
          <Text
            style={{
              color: palette.statusDanger,
              fontSize: 11,
              fontWeight: "500",
              lineHeight: 18,
              flexShrink: 0,
            }}
          >
            {exitText}
          </Text>
        ) : null}
        {expandable ? (
          <View
            style={{
              height: 18,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              opacity: 0.7,
            }}
            accessibilityElementsHidden
            importantForAccessibility="no"
          >
            <Icon name={stepExpanded ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
          </View>
        ) : null}
      </View>
    );

    const detailBody =
      expandable && stepExpanded ? (
        <View style={{ marginLeft: 20, marginTop: 4, marginBottom: 4, gap: 4 }}>
          {step.subtitle?.trim() ? (
            <Text
              selectable
              style={{
                color: c.foregroundMuted,
                fontSize: 11,
                lineHeight: 16,
                fontFamily: monoFont,
              }}
            >
              {step.subtitle}
            </Text>
          ) : null}
          {step.error?.trim() ? (
            <Text
              selectable
              style={{
                color: palette.statusDanger,
                fontSize: 12,
                lineHeight: 17,
              }}
            >
              {step.error}
            </Text>
          ) : null}
          {step.detail?.trim() ? (
            <View
              style={{
                backgroundColor: c.surface1,
                borderColor: c.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 6,
              }}
            >
              <Text
                selectable
                style={{
                  color: c.foregroundMuted,
                  fontSize: 11,
                  lineHeight: 16,
                  fontFamily: monoFont,
                }}
              >
                {step.detail}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null;

    if (!expandable) {
      return (
        <View key={step.id} style={{ paddingVertical: 3 }}>
          {headerLine}
        </View>
      );
    }

    const stepA11yLabel = [step.label, exitText, isDanger ? "failed" : null].filter(Boolean).join(", ");

    return (
      <View key={step.id}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={stepA11yLabel}
          accessibilityHint={stepExpanded ? "Collapse step details" : "Expand step details"}
          accessibilityState={{ expanded: stepExpanded }}
          aria-expanded={stepExpanded}
          hitSlop={STEP_HIT_SLOP}
          onPress={() => toggleStep(step.id)}
          style={({ pressed, hovered, focused }: WebPressableState) => [
            {
              paddingVertical: compact ? 8 : 3,
              borderRadius: 4,
              ...(compact ? { minHeight: HIT, justifyContent: "center" as const } : {}),
            },
            hovered && !pressed && hoverStyle,
            focused && focusRingStyle,
            pressed && { opacity: 0.75 },
          ]}
        >
          {headerLine}
        </Pressable>
        {detailBody}
      </View>
    );
  };

  const hasExpandedContent = data.steps.length > 0 || stepSplit.omitted > 0;

  return (
    <View style={{ paddingVertical: 2 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={hasExpandedContent ? (expanded ? "Collapse activity steps" : "Expand activity steps") : undefined}
        accessibilityState={{ expanded, disabled: !hasExpandedContent }}
        aria-expanded={expanded}
        disabled={!hasExpandedContent}
        hitSlop={HEADER_HIT_SLOP}
        onPress={toggleGroup}
        style={({ pressed, hovered, focused }: WebPressableState) => [
          {
            minHeight: compact ? HIT : 32,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingVertical: compact ? 8 : 5,
            paddingHorizontal: 4,
            borderRadius: 6,
            minWidth: 0,
          },
          hasExpandedContent && hovered && !pressed && hoverStyle,
          hasExpandedContent && focused && focusRingStyle,
          pressed && { opacity: 0.75 },
        ]}
      >
        <View
          style={{
            width: 14,
            height: 18,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
          accessibilityElementsHidden
          importantForAccessibility="no"
        >
          <Icon name={indicator.icon} size={13} color={indicatorColor} />
        </View>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={{
            color: data.status === "running" ? c.foreground : c.foregroundMuted,
            fontSize: 13,
            fontWeight: "500",
            lineHeight: 18,
            flexShrink: 1,
            minWidth: 0,
          }}
        >
          {summary.primary}
        </Text>
        {!expanded && summary.secondary ? (
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              color: c.foregroundMuted,
              fontSize: 12,
              lineHeight: 18,
              flex: 1,
              minWidth: 0,
              opacity: 0.78,
            }}
          >
            {summary.secondary}
          </Text>
        ) : null}
        {summary.failedText ? (
          <Text
            style={{
              color: palette.statusDanger,
              fontSize: 12,
              fontWeight: "500",
              lineHeight: 18,
              flexShrink: 0,
            }}
          >
            {summary.failedText}
          </Text>
        ) : null}
      </Pressable>
      {expanded && hasExpandedContent ? (
        <View
          style={{
            marginLeft: 9,
            paddingLeft: 12,
            marginTop: 2,
            marginBottom: 4,
            borderLeftWidth: 2,
            borderLeftColor: c.border,
            gap: 2,
          }}
        >
          {stepSplit.head.map(renderStep)}
          {stepSplit.omitted > 0 ? (
            <Text
              style={{
                color: c.foregroundMuted,
                fontSize: 11,
                lineHeight: 18,
                paddingVertical: 3,
                paddingLeft: 20,
                opacity: 0.75,
              }}
            >
              {formatOmittedStepsLabel(stepSplit.omitted)}
            </Text>
          ) : null}
          {stepSplit.tail.map(renderStep)}
        </View>
      ) : null}
    </View>
  );
});

/**
 * Compact Mode A timeline row collapsing consecutive thinking, shell, and read steps into one expandable row.
 * Exported as a plain function component because Paseo's plugin loader requires `typeof Component === "function"`
 * and rejects `React.memo` exotic component objects directly.
 */
export function ActivityGroupRow(props: PluginTimelineItemProps<ActivityGroupData>) {
  return <MemoActivityGroupRow {...props} />;
}
