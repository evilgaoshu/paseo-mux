import { useMemo } from "react";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { StatusTone } from "../helpers.js";

export type Theme = PluginScreenProps["theme"];
export type Navigation = PluginScreenProps["navigation"];

/** Spacing scale and radii. Everything on the screen uses these, so density changes in one place. */
export const SPACE = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;
const RADIUS = { sm: 6, md: 10, pill: 999 } as const;
/** Smallest comfortable touch target. */
export const HIT = 44;
/** Wide layouts center a readable column instead of stretching rows across the window. */
const MAX_WIDTH = 880;

export function toneColor(theme: Theme, tone: StatusTone): string {
  const c = theme.colors;
  switch (tone) {
    case "success": return c.statusSuccess;
    case "warning": return c.statusWarning;
    case "danger": return c.statusDanger;
    case "accent": return c.accent;
    case "muted": return c.foregroundMuted;
  }
}

export function useStyles(theme: Theme, compact: boolean) {
  return useMemo(() => {
    const c = theme.colors;
    const gutter = compact ? SPACE.md : SPACE.xl;
    const pill = {
      borderRadius: RADIUS.pill,
      borderWidth: 1,
      paddingHorizontal: SPACE.md,
      minHeight: 32,
      justifyContent: "center" as const,
      alignItems: "center" as const,
      flexDirection: "row" as const,
      gap: 6,
    };
    const button = {
      borderRadius: RADIUS.sm,
      paddingHorizontal: SPACE.lg,
      minHeight: compact ? HIT : 36,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      flexDirection: "row" as const,
      gap: 6,
    };
    return {
      screen: { flex: 1, backgroundColor: c.surface0 },
      content: { padding: gutter, paddingBottom: SPACE.xl * 2, gap: SPACE.lg, width: "100%" as const, maxWidth: MAX_WIDTH, alignSelf: "center" as const },

      // Text
      h1: { color: c.foreground, fontSize: 22, fontWeight: "700" as const },
      h2: { color: c.foreground, fontSize: 15, fontWeight: "600" as const },
      text: { color: c.foreground, fontSize: 14 },
      strong: { color: c.foreground, fontSize: 14, fontWeight: "600" as const },
      muted: { color: c.foregroundMuted, fontSize: 13 },
      small: { color: c.foregroundMuted, fontSize: 12 },
      mono: { color: c.foreground, fontSize: 12, fontFamily: "monospace" },
      danger: { color: c.statusDanger, fontSize: 13 },
      warning: { color: c.statusWarning, fontSize: 13 },

      // Layout
      row: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm },
      wrap: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, flexWrap: "wrap" as const },
      grow: { flex: 1, minWidth: 0 },
      stack: { gap: SPACE.sm },
      stackTight: { gap: 2 },

      // Header
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm },
      backendsLink: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, minHeight: 28, alignSelf: "flex-start" as const },
      search: {
        backgroundColor: c.surface1,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: RADIUS.md,
        paddingHorizontal: SPACE.md,
        minHeight: compact ? HIT : 38,
        color: c.foreground,
        fontSize: 14,
      },

      // Chips
      filterRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, flexWrap: "wrap" as const },
      filterLabel: { color: c.foregroundMuted, fontSize: 12, width: 56, flexShrink: 0 },
      chip: { ...pill, backgroundColor: c.surface1, borderColor: c.border },
      chipOn: { ...pill, backgroundColor: c.accent, borderColor: c.accent },
      hostChip: { ...pill, borderRadius: RADIUS.sm, paddingHorizontal: SPACE.sm, minHeight: 30, backgroundColor: c.surface1, borderColor: c.border },
      hostChipOn: { ...pill, borderRadius: RADIUS.sm, paddingHorizontal: SPACE.sm, minHeight: 30, backgroundColor: c.accent, borderColor: c.accent },
      chipText: { color: c.foreground, fontSize: 13 },
      chipTextOn: { color: c.accentForeground, fontSize: 13, fontWeight: "600" as const },
      chipCount: { color: c.foregroundMuted, fontSize: 12 },
      chipCountOn: { color: c.accentForeground, fontSize: 12, opacity: 0.85 },

      // Buttons
      primary: { ...button, backgroundColor: c.accent },
      primaryText: { color: c.accentForeground, fontSize: 14, fontWeight: "600" as const },
      secondary: { ...button, backgroundColor: c.surface2, borderColor: c.border, borderWidth: 1 },
      secondaryText: { color: c.foreground, fontSize: 14 },
      // Small buttons inside a pane row; `rowButtonOn` marks the one a tap on the row also does.
      rowButton: { paddingHorizontal: SPACE.sm, minHeight: 28, borderRadius: RADIUS.sm, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: c.surface2, borderColor: c.border, borderWidth: 1 },
      rowButtonOn: { paddingHorizontal: SPACE.sm, minHeight: 28, borderRadius: RADIUS.sm, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: c.surface2, borderColor: c.accent, borderWidth: 1 },
      rowButtonWarn: { paddingHorizontal: SPACE.sm, minHeight: 28, borderRadius: RADIUS.sm, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: c.surface2, borderColor: c.statusWarning, borderWidth: 1 },
      rowButtonText: { color: c.foreground, fontSize: 12 },
      rowButtonTextOn: { color: c.accent, fontSize: 12, fontWeight: "600" as const },
      rowButtonTextWarn: { color: c.statusWarning, fontSize: 12, fontWeight: "600" as const },
      destructive: { ...button, backgroundColor: c.statusDanger },
      disabled: { opacity: 0.5 },
      iconButton: { width: HIT, height: HIT, alignItems: "center" as const, justifyContent: "center" as const, borderRadius: RADIUS.sm },
      iconText: { color: c.foregroundMuted, fontSize: 18, lineHeight: 20 },

      // Banners
      banner: {
        backgroundColor: c.surface1,
        borderColor: c.border,
        borderWidth: 1,
        borderLeftWidth: 4,
        borderRadius: RADIUS.sm,
        padding: SPACE.md,
        gap: SPACE.xs,
      },

      // Sections and rows
      section: { gap: SPACE.sm },
      sectionHeader: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, minHeight: 32 },
      headerTitleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, flex: 1, minWidth: 0 },
      hostBadge: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: SPACE.sm,
        minHeight: 24,
        borderRadius: RADIUS.sm,
        borderWidth: 1,
        backgroundColor: c.surface1,
        borderColor: c.border,
        flexShrink: 0,
      },
      hostBadgeRemote: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: SPACE.sm,
        minHeight: 24,
        borderRadius: RADIUS.sm,
        borderWidth: 1,
        backgroundColor: c.surface1,
        borderColor: c.accent,
        flexShrink: 0,
      },
      hostBadgeText: { color: c.foreground, fontSize: 12, fontWeight: "600" as const },
      hostBadgeTextRemote: { color: c.accent, fontSize: 12, fontWeight: "600" as const },
      hostSlash: { color: c.foregroundMuted, fontSize: 12, flexShrink: 0 },
      card: { backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: RADIUS.md, overflow: "hidden" as const },
      paneRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.md, paddingLeft: SPACE.md, paddingRight: SPACE.xs, minHeight: 56 },
      paneRowDivider: { borderTopColor: c.border, borderTopWidth: 1 },
      paneMain: { flex: 1, minWidth: 0, paddingVertical: SPACE.sm, gap: 2 },
      glyph: { width: 18, textAlign: "center" as const, fontSize: 14, fontWeight: "700" as const },
      harnessBadge: {
        width: 24,
        height: 24,
        borderRadius: RADIUS.sm,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface0,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexShrink: 0,
      },
      harnessGlyph: { fontSize: 14, fontWeight: "700" as const, lineHeight: 16 },
      meta: { color: c.foregroundMuted, fontSize: 12, flexShrink: 0 },
      badge: { color: c.foregroundMuted, fontSize: 11, borderColor: c.border, borderWidth: 1, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1, flexShrink: 0 },
      // Remote is a fact, not a problem: accent, like the sheet's banner, rather than a warning colour.
      remoteBadge: { color: c.accent, fontSize: 11, borderColor: c.accent, borderWidth: 1, borderRadius: 4, paddingHorizontal: 4, flexShrink: 0 },
      rowNote: { paddingHorizontal: SPACE.md, paddingBottom: SPACE.sm, gap: SPACE.xs },
      footnote: { paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm, borderTopColor: c.border, borderTopWidth: 1 },
      empty: { padding: SPACE.lg, alignItems: "center" as const, gap: SPACE.sm },

      // Sheets
      sheetSection: { gap: SPACE.sm },
      label: { color: c.foregroundMuted, fontSize: 12, fontWeight: "600" as const, letterSpacing: 0.4 },
      actions: { flexDirection: compact ? ("column" as const) : ("row" as const), flexWrap: "wrap" as const, gap: SPACE.sm, alignItems: compact ? ("stretch" as const) : ("center" as const) },
      detail: { flexDirection: "row" as const, gap: SPACE.md, alignItems: "flex-start" as const },
      detailLabel: { color: c.foregroundMuted, fontSize: 13, width: compact ? 96 : 120, flexShrink: 0 },
      detailValue: { color: c.foreground, fontSize: 13, flex: 1, minWidth: 0 },
      codeBox: { backgroundColor: c.surface2, borderColor: c.border, borderWidth: 1, borderRadius: RADIUS.sm, padding: SPACE.sm, flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm },

      // Form fields (FolderField's shape included)
      input: {
        backgroundColor: c.surface2,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: RADIUS.sm,
        paddingHorizontal: SPACE.md,
        minHeight: compact ? HIT : 38,
        color: c.foreground,
        fontSize: 14,
        alignSelf: "stretch" as const,
      },
      list: { backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: RADIUS.sm, marginTop: SPACE.xs, maxHeight: compact ? 220 : 280, overflow: "hidden" as const },
      option: { paddingHorizontal: SPACE.md, paddingVertical: compact ? SPACE.md : SPACE.sm, borderTopColor: c.border, borderTopWidth: 1 },
      optionLine: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const, gap: SPACE.sm },
    };
  }, [theme, compact]);
}
export type Styles = ReturnType<typeof useStyles>;
