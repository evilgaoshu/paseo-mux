import { useMemo, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PaneAgentStatus } from "../../shared/rpc.js";
import { harnessBadgeSpec, statusGlyph, statusTone, type StatusTone } from "../helpers.js";
import { toneColor, type Styles, type Theme } from "./styles.js";

export function Button({ label, onPress, styles, kind = "secondary", disabled, accessibilityLabel }: {
  label: string;
  onPress(): void;
  styles: Styles;
  kind?: "primary" | "secondary" | "destructive";
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  const box = kind === "primary" ? styles.primary : kind === "destructive" ? styles.destructive : styles.secondary;
  const text = kind === "secondary" ? styles.secondaryText : styles.primaryText;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={disabled ? [box, styles.disabled] : box}
    >
      <Text style={text} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

/** A small in-row button; `hitSlop` stretches its 28pt box to a comfortable touch target. */
export function RowButton({ label, accessibilityLabel, on, warn, disabled, onPress, styles }: {
  label: string; accessibilityLabel: string; on?: boolean; warn?: boolean; disabled?: boolean; onPress(): void; styles: Styles;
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
      hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
      style={disabled ? [box, styles.disabled] : box}
    >
      <Text style={textStyle} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

/** A square, glyph-only button with a spoken label. Glyphs instead of icons: they render the same on every client. */
export function IconButton({ glyph, label, onPress, styles, disabled }: {
  glyph: string; label: string; onPress(): void; styles: Styles; disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={disabled ? [styles.iconButton, styles.disabled] : styles.iconButton}
    >
      <Text style={styles.iconText}>{glyph}</Text>
    </Pressable>
  );
}

export function Chip({ label, count, selected, tone, icon, shape = "pill", onPress, styles, theme, disabled }: {
  label: string;
  count?: number;
  selected: boolean;
  /** Colours the count of an unselected chip (e.g. warning for agents that need you). */
  tone?: StatusTone;
  icon?: ReactNode;
  shape?: "pill" | "rect";
  onPress(): void;
  styles: Styles;
  theme: Theme;
  disabled?: boolean;
}) {
  const countStyle = useMemo(
    () => (selected ? styles.chipCountOn : tone && count ? [styles.chipCount, { color: toneColor(theme, tone), fontWeight: "600" as const }] : styles.chipCount),
    [selected, tone, count, styles, theme],
  );
  const baseStyle = shape === "rect" ? (selected ? styles.hostChipOn : styles.hostChip) : (selected ? styles.chipOn : styles.chip);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled: Boolean(disabled) }}
      accessibilityLabel={count === undefined ? label : `${label}, ${count}`}
      disabled={disabled}
      onPress={onPress}
      style={disabled ? [baseStyle, styles.disabled] : baseStyle}
    >
      {icon}
      <Text style={selected ? styles.chipTextOn : styles.chipText} numberOfLines={1}>{label}</Text>
      {count !== undefined ? <Text style={countStyle}>{count}</Text> : null}
    </Pressable>
  );
}

/** A tinted call-out: the left edge carries the tone, the text says what it is. */
export function Banner({ tone, title, children, action, styles, theme }: {
  tone: StatusTone; title?: string; children?: ReactNode; action?: ReactNode; styles: Styles; theme: Theme;
}) {
  const edge = useMemo(() => [styles.banner, { borderLeftColor: toneColor(theme, tone) }], [styles, theme, tone]);
  return (
    <View accessibilityRole="alert" style={edge}>
      {title ? <Text style={styles.strong}>{title}</Text> : null}
      {typeof children === "string" ? <Text style={styles.muted} selectable>{children}</Text> : children}
      {action ? <View style={styles.wrap}>{action}</View> : null}
    </View>
  );
}

/** Status is never colour alone: a glyph here, and the word in the row's text and spoken label. */
export function StatusGlyph({ status, plain, styles, theme }: { status: PaneAgentStatus; plain: boolean; styles: Styles; theme: Theme }) {
  const style = useMemo(
    () => [styles.glyph, { color: plain ? theme.colors.foregroundMuted : toneColor(theme, statusTone(status)) }],
    [styles, theme, plain, status],
  );
  return (
    <Text style={style} accessibilityElementsHidden importantForAccessibility="no">
      {plain ? "$" : statusGlyph(status)}
    </Text>
  );
}

/** Framed host badge with a Lucide icon (`Server` for remote peers, `Laptop` for this machine). */
export function HostIcon({ remote, color, size = 12 }: { remote: boolean; color: string; size?: number }) {
  return <Icon name={remote ? "Server" : "Laptop"} size={size} color={color} />;
}

export function HostBadge({ host, remote, styles, theme }: { host: string; remote: boolean; styles: Styles; theme: Theme }) {
  const iconColor = remote ? theme.colors.accent : theme.colors.foreground;
  return (
    <View style={remote ? styles.hostBadgeRemote : styles.hostBadge}>
      <HostIcon remote={remote} color={iconColor} size={12} />
      <Text style={remote ? styles.hostBadgeTextRemote : styles.hostBadgeText} numberOfLines={1}>{host}</Text>
    </View>
  );
}

// Paseo hands plugins its UI module at runtime, so a host older than 0.19 simply has no ProviderIcon. The badge then
// draws its Lucide fallback.
const ProviderIcon: typeof PaseoUi.ProviderIcon | undefined = (PaseoUi as Partial<typeof PaseoUi>).ProviderIcon;

/**
 * Framed 24pt harness icon shown between the status glyph and the session title: Paseo's official icon for the provider,
 * drawn muted as Paseo's own lists do, or a coloured Lucide icon where the host has no provider icons.
 */
export function HarnessBadge({ agent, styles, theme }: {
  agent: { plain?: boolean; kind?: string | null; harness?: string | null; provider?: string | null };
  styles: Styles;
  theme: Theme;
}) {
  const spec = harnessBadgeSpec(agent);
  if (!spec) return null;
  const color = spec.color ?? theme.colors.foregroundMuted;
  return (
    <View style={styles.harnessBadge} accessibilityLabel={spec.label}>
      {ProviderIcon && spec.provider ? (
        <ProviderIcon provider={spec.provider} size={14} color={theme.colors.foregroundMuted} />
      ) : spec.glyph ? (
        <Text style={[styles.harnessGlyph, { color }]} accessibilityElementsHidden importantForAccessibility="no">{spec.glyph}</Text>
      ) : (
        <Icon name={spec.icon ?? "Bot"} size={14} color={color} />
      )}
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
