import { useMemo, type ReactNode } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { PluginSvgIcon } from "@getpaseo/plugin";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { BackendKind } from "../../shared/rpc.js";
import { harnessBadgeSpec, statusFilterIconName, terminalProgramIcon, type HarnessBadgeSpec, type StatusFilterId, type StatusTone } from "../helpers.js";
import { backendIconSvg } from "../helpers-backend.js";
import type { OverviewGroupBy, SortDirection, StatusSectionBucket } from "../view.js";
import { toneColor, type Styles, type Theme, type WebPressableState } from "./styles.js";
import { isFocusOutlineSuppressed, recordBlurEvent, recordFocusEvent } from "./focus-visible.js";

export function Button({ label, onPress, styles, kind = "secondary", disabled, accessibilityLabel }: {
  label: string;
  onPress(): void;
  styles: Styles;
  kind?: "primary" | "secondary" | "outline" | "destructive";
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  const box =
    kind === "primary"
      ? styles.primary
      : kind === "destructive"
        ? styles.destructive
        : kind === "outline"
          ? styles.outline
          : styles.secondary;
  const text =
    kind === "primary"
      ? styles.primaryText
      : kind === "destructive"
        ? styles.destructiveText
        : styles.secondaryText;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      onFocus={recordFocusEvent}
      onBlur={recordBlurEvent}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        box,
        hovered && !disabled && styles.hovered,
        focused && !disabled && !isFocusOutlineSuppressed() && styles.focused,
        pressed && !disabled && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={text} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

/** A small in-row pill button; `hitSlop` stretches its compact box to a comfortable touch target. */
export function RowButton({ label, accessibilityLabel, icon, on, warn, disabled, onPress, styles }: {
  label: string; accessibilityLabel: string; icon?: ReactNode; on?: boolean; warn?: boolean; disabled?: boolean; onPress(): void; styles: Styles;
}) {
  const box = warn ? styles.rowButtonWarn : on ? styles.rowButtonOn : styles.rowButton;
  const textStyle = warn ? styles.rowButtonTextWarn : on ? styles.rowButtonTextOn : styles.rowButtonText;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      onFocus={recordFocusEvent}
      onBlur={recordBlurEvent}
      hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        box,
        hovered && !disabled && styles.hovered,
        focused && !disabled && !isFocusOutlineSuppressed() && styles.focused,
        pressed && !disabled && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      {icon ? <View accessibilityElementsHidden importantForAccessibility="no">{icon}</View> : null}
      <Text style={textStyle} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

/** A circular, icon-only ghost button with a spoken label. */
export function IconButton({ icon, label, onPress, styles, color, size = 16, disabled, dimmed = false, onFocusChange }: {
  icon: string;
  label: string;
  onPress(): void;
  styles: Styles;
  color?: string;
  size?: number;
  disabled?: boolean;
  dimmed?: boolean;
  onFocusChange?(focused: boolean): void;
}) {
  const iconColor = color ?? styles.iconText?.color;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      onFocus={(event: unknown) => {
        const pointerOnly = recordFocusEvent(event);
        onFocusChange?.(!pointerOnly);
      }}
      onBlur={() => {
        recordBlurEvent();
        onFocusChange?.(false);
      }}
      hitSlop={6}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        styles.iconButton,
        dimmed && !hovered && !focused && !pressed && !disabled && styles.iconButtonDimmed,
        hovered && !disabled && styles.surfaceHovered,
        focused && !disabled && !isFocusOutlineSuppressed() && styles.focused,
        pressed && !disabled && styles.iconButtonPressed,
        disabled && styles.disabled,
      ]}
    >
      <View accessibilityElementsHidden importantForAccessibility="no">
        <Icon name={icon} size={size} color={iconColor} />
      </View>
    </Pressable>
  );
}

export function Chip({ label, count, selected, tone, icon, onPress, styles, theme, disabled, accessibilityRole = "button" }: {
  label: string;
  count?: number;
  selected: boolean;
  /** Colours the count of an unselected chip (e.g. warning for agents that need you). */
  tone?: StatusTone;
  icon?: ReactNode;
  onPress(): void;
  styles: Styles;
  theme: Theme;
  disabled?: boolean;
  accessibilityRole?: "button" | "tab";
}) {
  const countStyle = useMemo(
    () => (selected ? styles.chipCountOn : tone && count ? [styles.chipCount, { color: toneColor(theme, tone), fontWeight: "600" as const }] : styles.chipCount),
    [selected, tone, count, styles, theme],
  );
  const baseStyle = selected ? styles.chipOn : styles.chip;
  return (
    <Pressable
      accessibilityRole={accessibilityRole}
      accessibilityState={{ selected, disabled: Boolean(disabled) }}
      aria-selected={selected}
      accessibilityLabel={count === undefined ? label : `${label}, ${count}`}
      disabled={disabled}
      onPress={onPress}
      onFocus={recordFocusEvent}
      onBlur={recordBlurEvent}
      hitSlop={{ top: 7, bottom: 7, left: 2, right: 2 }}
      style={({ pressed, hovered, focused }: WebPressableState) => [
        baseStyle,
        hovered && !disabled && (selected ? styles.hovered : styles.controlHovered),
        focused && !disabled && !isFocusOutlineSuppressed() && styles.focused,
        pressed && !disabled && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      {icon}
      <Text style={selected ? styles.chipTextOn : styles.chipText} numberOfLines={1}>{label}</Text>
      {count !== undefined ? <Text style={countStyle}>{count}</Text> : null}
    </Pressable>
  );
}

/** Paseo-native pill badge for status, host, and metadata tags. */
export function Badge({ label, tone = "muted", size = "sm", dot, wrap, icon, chevron, styles, style }: {
  label: string;
  tone?: StatusTone;
  size?: "sm" | "xs";
  dot?: boolean;
  /** Let a long label wrap onto more lines instead of ending in an ellipsis (a status that must be read in full). */
  wrap?: boolean;
  icon?: ReactNode;
  /** Show a subtle trailing chevron to indicate the badge opens a sheet or menu. */
  chevron?: boolean;
  styles: Styles;
  style?: StyleProp<ViewStyle>;
}) {
  const toneBox =
    tone === "success"
      ? styles.badgeSuccess
      : tone === "warning"
        ? styles.badgeWarning
        : tone === "danger"
          ? styles.badgeDanger
          : tone === "accent"
            ? styles.badgeAccent
            : styles.badgeMuted;
  const toneText =
    tone === "success"
      ? styles.badgeTextSuccess
      : tone === "warning"
        ? styles.badgeTextWarning
        : tone === "danger"
          ? styles.badgeTextDanger
          : tone === "accent"
            ? styles.badgeTextAccent
            : styles.badgeTextMuted;
  const toneDot =
    tone === "success"
      ? styles.badgeDotSuccess
      : tone === "warning"
        ? styles.badgeDotWarning
        : tone === "danger"
          ? styles.badgeDotDanger
          : tone === "accent"
            ? styles.badgeDotAccent
            : styles.badgeDotMuted;
  return (
    <View style={[styles.badge, size === "xs" && styles.badgeXs, toneBox, style]}>
      {dot ? <View style={[styles.badgeDot, toneDot]} /> : null}
      {icon}
      <Text style={[styles.badgeText, size === "xs" && styles.badgeTextXs, toneText]} numberOfLines={wrap ? undefined : 1}>{label}</Text>
      {chevron ? (
        <View style={styles.badgeChevron} accessibilityElementsHidden importantForAccessibility="no">
          <Icon name="ChevronDown" size={12} color={toneText?.color} />
        </View>
      ) : null}
    </View>
  );
}

const BANNER_TONE_ICONS: Record<StatusTone, string> = {
  danger: "CircleAlert",
  warning: "TriangleAlert",
  success: "CircleCheck",
  accent: "Info",
  muted: "Info",
};

/** Compact Paseo-style notice: leading tone icon, title + body, and inline (wide) or stacked (compact) actions. */
export function Banner({ tone, title, children, action, styles, theme }: {
  tone: StatusTone; title?: string; children?: ReactNode; action?: ReactNode; styles: Styles; theme: Theme;
}) {
  const iconColor = toneColor(theme, tone);
  const iconTone =
    tone === "success"
      ? styles.bannerIconSuccess
      : tone === "warning"
        ? styles.bannerIconWarning
        : tone === "danger"
          ? styles.bannerIconDanger
          : tone === "accent"
            ? styles.bannerIconAccent
            : styles.bannerIconMuted;
  return (
    <View accessibilityRole="alert" style={styles.banner}>
      <View style={title ? styles.bannerLead : [styles.bannerLead, styles.bannerLeadCentered]}>
        <View style={[styles.bannerIcon, iconTone]} accessibilityElementsHidden importantForAccessibility="no">
          <Icon name={BANNER_TONE_ICONS[tone]} size={14} color={iconColor} />
        </View>
        <View style={styles.bannerBody}>
          {title ? <Text style={styles.bannerTitle}>{title}</Text> : null}
          {typeof children === "string" ? <Text style={styles.bannerText} selectable>{children}</Text> : children}
        </View>
      </View>
      {action ? <View style={styles.actions}>{action}</View> : null}
    </View>
  );
}

/** Framed host badge with a Lucide icon (`Server` for remote peers, `Laptop` for this machine). */
export function HostIcon({ remote, color, size = 12 }: { remote: boolean; color: string; size?: number }) {
  return <Icon name={remote ? "Server" : "Laptop"} size={size} color={color} />;
}

/** Lucide icon for a Status filter chip (`CircleAlert`, `CircleCheck`, `Play`, `Circle`, `Terminal`). */
export function StatusIcon({ filter, color, size = 12 }: { filter: StatusFilterId; color: string; size?: number }) {
  return <Icon name={statusFilterIconName(filter)} size={size} color={color} />;
}

const BACKEND_ICONS: Record<BackendKind, PluginSvgIcon> = {
  "herdr-core": { svg: backendIconSvg("herdr-core") },
  rex: { svg: backendIconSvg("rex") },
  tmux: { svg: backendIconSvg("tmux") },
};

/** Monochrome brand SVG icon for a Backend filter chip (`herdr-core`, `rex`, `tmux`). */
export function BackendIcon({ backend, color, size = 12 }: { backend: BackendKind; color: string; size?: number }) {
  return <Icon icon={BACKEND_ICONS[backend]} size={size} color={color} />;
}

const GROUP_BY_ICONS: Record<OverviewGroupBy, string> = {
  status: "CircleAlert",
  project: "Folder",
  host: "Server",
  agent: "Bot",
  backend: "Layers",
  activity: "Clock",
};

const STATUS_SECTION_ICONS: Record<StatusSectionBucket, string> = {
  blocked: "CircleAlert",
  finished: "CircleCheck",
  working: "Play",
  idle: "Circle",
  unknown: "CircleHelp",
  terminals: "Terminal",
};

/** Lucide icon for a status-grouped section header (never colour alone). */
export function StatusSectionIcon({ bucket, color, size = 14 }: { bucket: StatusSectionBucket; color: string; size?: number }) {
  return <Icon name={STATUS_SECTION_ICONS[bucket]} size={size} color={color} />;
}

/** Lucide icon for a dynamic overview grouping dimension. */
export function GroupByIcon({ groupBy, color, size = 14 }: { groupBy: OverviewGroupBy; color: string; size?: number }) {
  return <Icon name={GROUP_BY_ICONS[groupBy]} size={size} color={color} />;
}

/** Lucide icon for the compact sort/group trigger next to the search box. */
export function SortIcon({ color, size = 14 }: { color: string; size?: number }) {
  return <Icon name="ArrowUpDown" size={size} color={color} />;
}

/** Lucide directional arrow for the overview sort trigger (`ArrowUp` for asc, `ArrowDown` for desc). */
export function SortDirectionIcon({ dir, color, size = 12 }: { dir: SortDirection; color: string; size?: number }) {
  return <Icon name={dir === "asc" ? "ArrowUp" : "ArrowDown"} size={size} color={color} />;
}

/** Lucide magnifying glass icon for the overview search input. */
export function SearchIcon({ color, size = 14 }: { color: string; size?: number }) {
  return <Icon name="Search" size={size} color={color} />;
}

export function HostBadge({ host, remote, styles, theme }: { host: string; remote: boolean; styles: Styles; theme: Theme }) {
  const iconColor = remote ? toneColor(theme, "accent") : theme.colors.foregroundMuted;
  return (
    <Badge
      label={host}
      tone={remote ? "accent" : "muted"}
      icon={<HostIcon remote={remote} color={iconColor} size={12} />}
      styles={styles}
    />
  );
}

// Paseo hands plugins its UI module at runtime, so a host older than 0.19 simply has no ProviderIcon. The badge then
// draws its Lucide fallback.
const ProviderIcon: typeof PaseoUi.ProviderIcon | undefined = (PaseoUi as Partial<typeof PaseoUi>).ProviderIcon;

function renderHarnessBadgeSpec(spec: HarnessBadgeSpec, styles: Styles, theme: Theme) {
  const color = spec.color;
  return (
    <View style={styles.harnessBadge} accessibilityLabel={spec.label}>
      {ProviderIcon ? (
        <ProviderIcon provider={spec.provider} size={14} color={theme.colors.foregroundMuted} />
      ) : spec.glyph ? (
        <Text style={[styles.harnessGlyph, { color }]} accessibilityElementsHidden importantForAccessibility="no">{spec.glyph}</Text>
      ) : (
        <Icon name={spec.icon ?? "Bot"} size={14} color={color} />
      )}
    </View>
  );
}

/**
 * Framed 24pt harness icon shown between the status glyph and the session title: Paseo's official icon for the provider,
 * drawn muted as Paseo's own lists do, or a coloured Lucide icon where the host has no provider icons. A terminal row
 * shows the terminal glyph, or its program's icon when Paseo has one.
 */
export function HarnessBadge({ agent, styles, theme }: {
  agent: { plain?: boolean; kind?: string | null; harness?: string | null; provider?: string | null; isShell?: boolean; program?: string | null };
  styles: Styles;
  theme: Theme;
}) {
  const spec = harnessBadgeSpec(agent);
  if (spec) return renderHarnessBadgeSpec(spec, styles, theme);
  const program = terminalProgramIcon(agent);
  return (
    <View style={styles.harnessBadge} accessibilityElementsHidden importantForAccessibility="no">
      {ProviderIcon && program ? (
        <ProviderIcon provider={program} size={14} color={theme.colors.foregroundMuted} />
      ) : (
        <Icon name="Terminal" size={14} color={theme.colors.foregroundMuted} />
      )}
    </View>
  );
}

/** Framed 24pt icon for an `agent` group section header (harness icon, or a terminal glyph for plain `Terminals`). */
export function AgentGroupBadge({ spec, styles, theme }: {
  spec: HarnessBadgeSpec | null;
  styles: Styles;
  theme: Theme;
}) {
  if (spec) return renderHarnessBadgeSpec(spec, styles, theme);
  return (
    <View style={styles.harnessBadge} accessibilityLabel="Terminals">
      <Icon name="Terminal" size={14} color={theme.colors.foregroundMuted} />
    </View>
  );
}

export function SheetSection({ label, children, styles }: { label?: string; children: ReactNode; styles: Styles }) {
  return (
    <View style={styles.sheetSection}>
      {label ? <Text style={styles.label} accessibilityRole="header">{label.toUpperCase()}</Text> : null}
      {children}
    </View>
  );
}

export function ErrorText({ error, styles }: { error: string | null | undefined; styles: Styles }) {
  return error ? <Text accessibilityRole="alert" style={styles.danger} selectable>{error}</Text> : null;
}
