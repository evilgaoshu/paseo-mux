import { useMemo } from "react";
import { Platform, type PressableStateCallbackType } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { StatusTone } from "../helpers.js";
import { derivePalette, type DerivedPalette } from "./theme-colors.js";

export type Theme = PluginScreenProps["theme"];
export type Navigation = PluginScreenProps["navigation"];
/** React Native Web extends `PressableStateCallbackType` with desktop `hovered` and keyboard `focused` flags. */
export type WebPressableState = PressableStateCallbackType & {
  readonly hovered?: boolean;
  readonly focused?: boolean;
};

/** Spacing scale and radii aligned with Paseo's native geometry (full-pill buttons, chips, and badges). */
export const SPACE = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 } as const;
const RADIUS = { sm: 6, md: 8, lg: 12, pill: 9999 } as const;
/** Smallest comfortable touch target. */
export const HIT = 44;
/** How many whole `+ New` workspace rows show before the list scrolls. */
export const NEW_SHEET_VISIBLE_ROWS = 4;
/** Wide layouts center a readable column aligned with Paseo's `contentMaxWidth`. */
export const MAX_WIDTH = 820;

/** Web monospace font stack aligned with Paseo's native theme. */
export const WEB_MONO_FONT_FAMILY =
  'SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

const paletteCache = new WeakMap<Theme["colors"], DerivedPalette>();

export function monoFontFamily(): string {
  if (typeof Platform?.select === "function") {
    return Platform.select({ ios: "Menlo", web: WEB_MONO_FONT_FAMILY, default: "monospace" }) ?? "monospace";
  }
  if (Platform?.OS === "ios") return "Menlo";
  if (Platform?.OS === "web") return WEB_MONO_FONT_FAMILY;
  return "monospace";
}

export function paletteFor(theme: Theme): DerivedPalette {
  const cached = paletteCache.get(theme.colors);
  if (cached) return cached;
  const derived = derivePalette(theme.colors);
  paletteCache.set(theme.colors, derived);
  return derived;
}

export function toneColor(theme: Theme, tone: StatusTone): string {
  const p = paletteFor(theme);
  switch (tone) {
    case "success": return p.statusSuccess;
    case "warning": return p.statusWarning;
    case "danger": return p.statusDanger;
    case "accent": return p.readableAccent;
    case "muted": return theme.colors.foregroundMuted;
  }
}

export function useStyles(theme: Theme, compact: boolean) {
  return useMemo(() => {
    const c = theme.colors;
    const p = paletteFor(theme);
    const gutter = compact ? SPACE.md : SPACE.xl;
    const pill = {
      borderRadius: RADIUS.pill,
      borderWidth: 1,
      paddingHorizontal: SPACE.md,
      minHeight: compact ? HIT : 30,
      maxWidth: "100%" as const,
      flexShrink: 1,
      justifyContent: "center" as const,
      alignItems: "center" as const,
      flexDirection: "row" as const,
      gap: 6,
    };
    const button = {
      borderRadius: RADIUS.pill,
      borderWidth: 1,
      paddingHorizontal: compact ? 20 : SPACE.lg,
      minHeight: compact ? HIT : 32,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      flexDirection: "row" as const,
      gap: 6,
    };
    const rowButtonBase = {
      paddingHorizontal: SPACE.md,
      minHeight: compact ? 32 : 28,
      borderRadius: RADIUS.pill,
      borderWidth: 1,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      flexDirection: "row" as const,
      gap: 5,
    };
    const iconSize = compact ? HIT : 32;
    const newSheetRowHeight = compact ? 56 : 52;
    const cardInnerRadius = RADIUS.lg - 1;
    return {
      screen: { flex: 1, backgroundColor: c.surface0 },
      // The overview list. A virtualized list spaces its cells with a separator, not `gap`: gap would also pad the spacers standing in for
      // unrendered cells and throw off their measured offsets.
      overviewList: { flex: 1 },
      overviewContent: { padding: gutter, paddingBottom: SPACE.xl * 2, width: "100%" as const, maxWidth: MAX_WIDTH, alignSelf: "center" as const },
      overviewHeader: { gap: SPACE.lg, marginBottom: SPACE.lg },

      // Text
      h1: { color: c.foreground, fontSize: 22, fontWeight: "700" as const },
      h2: { color: c.foreground, fontSize: 15, fontWeight: "600" as const },
      text: { color: c.foreground, fontSize: 14 },
      strong: { color: c.foreground, fontSize: 14, fontWeight: "600" as const },
      muted: { color: c.foregroundMuted, fontSize: 13 },
      small: { color: c.foregroundMuted, fontSize: 12 },
      mono: { color: c.foreground, fontSize: 12, fontFamily: monoFontFamily() },
      danger: { color: p.statusDanger, fontSize: 13 },
      warning: { color: p.statusWarning, fontSize: 13 },

      // Layout
      row: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm },
      wrap: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, flexWrap: "wrap" as const },
      grow: { flex: 1, minWidth: 0 },
      stack: { gap: SPACE.sm },
      stackTight: { gap: 4 },

      // Header
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm },
      backendsLink: { alignSelf: "flex-start" as const, justifyContent: "center" as const, minHeight: compact ? HIT : 28, borderRadius: RADIUS.pill },
      backendsStatusGroup: { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 6, maxWidth: "100%" as const },
      searchRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm },
      searchBox: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        backgroundColor: c.surface1,
        borderColor: p.borderControl,
        borderWidth: 1,
        borderRadius: RADIUS.md,
        minHeight: compact ? HIT : 38,
      },
      searchBoxFocused: {
        borderColor: p.borderFocus,
        outlineColor: p.borderFocus,
        outlineWidth: 2,
        outlineStyle: "solid" as const,
        outlineOffset: 0,
      },
      searchIcon: {
        paddingLeft: SPACE.md,
        flexShrink: 0,
      },
      search: {
        flex: 1,
        minWidth: 0,
        paddingLeft: SPACE.sm,
        paddingRight: SPACE.md,
        minHeight: compact ? HIT : 38,
        color: c.foreground,
        fontSize: 14,
        outlineWidth: 0,
        outlineColor: "transparent",
      },
      sortTrigger: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        backgroundColor: c.surface1,
        borderColor: p.borderControl,
        borderWidth: 1,
        borderRadius: RADIUS.md,
        paddingHorizontal: compact ? SPACE.sm + 2 : SPACE.md,
        minHeight: compact ? HIT : 38,
        minWidth: compact ? HIT : 38,
        flexShrink: 0,
      },
      sortTriggerText: { color: c.foreground, fontSize: 13, fontWeight: "500" as const },
      sortTriggerDir: { flexShrink: 0 },
      filterTriggerActive: { backgroundColor: p.accentTint, borderColor: p.readableAccent },
      filterTriggerTextActive: { color: p.readableAccent, fontSize: 13, fontWeight: "600" as const },

      // Filter chips (unified full-pill geometry across Status, Host, Backend, and sheet pickers)
      filterRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, flexWrap: "wrap" as const },
      filterRowSingle: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, flexWrap: "nowrap" as const },
      filterLabel: { color: c.foregroundMuted, fontSize: 12, width: 56, flexShrink: 0 },
      chip: { ...pill, backgroundColor: c.surface1, borderColor: p.borderControl },
      chipOn: { ...pill, backgroundColor: p.accentTint, borderColor: "transparent" },
      chipText: { color: c.foregroundMuted, fontSize: 13, fontWeight: "400" as const, flexShrink: 1, minWidth: 0 },
      chipTextOn: { color: p.readableAccent, fontSize: 13, fontWeight: "600" as const, flexShrink: 1, minWidth: 0 },
      chipCount: { color: c.foregroundMuted, fontSize: 12, flexShrink: 0 },
      chipCountOn: { color: p.readableAccent, fontSize: 12, fontWeight: "400" as const, flexShrink: 0 },

      // Buttons (Paseo native full-pill buttons)
      primary: { ...button, backgroundColor: c.accent, borderColor: c.accent },
      primaryText: { color: c.accentForeground, fontSize: 14, fontWeight: "500" as const, flexShrink: 1, textAlign: "center" as const },
      secondary: { ...button, backgroundColor: p.surface3, borderColor: p.pillBorder },
      secondaryText: { color: c.foreground, fontSize: 14, fontWeight: "500" as const, flexShrink: 1, textAlign: "center" as const },
      outline: { ...button, backgroundColor: "transparent", borderColor: p.borderControl },
      destructive: { ...button, backgroundColor: c.statusDanger, borderColor: c.statusDanger },
      destructiveText: { color: p.dangerForeground, fontSize: 14, fontWeight: "500" as const, flexShrink: 1, textAlign: "center" as const },

      // Small pill buttons inside a pane row; `rowButtonOn` uses Paseo's low-saturation accent tint.
      rowButton: { ...rowButtonBase, backgroundColor: p.surface3, borderColor: p.pillBorder },
      rowButtonOn: { ...rowButtonBase, backgroundColor: p.accentTint, borderColor: "transparent" },
      rowButtonWarn: { ...rowButtonBase, backgroundColor: p.warningTint, borderColor: "transparent" },
      rowButtonText: { color: c.foreground, fontSize: 12, fontWeight: "500" as const },
      rowButtonTextOn: { color: p.readableAccent, fontSize: 12, fontWeight: "600" as const },
      rowButtonTextWarn: { color: p.statusWarning, fontSize: 12, fontWeight: "600" as const },

      pressed: { opacity: 0.85 },
      hovered: { opacity: 0.92 },
      surfaceHovered: { backgroundColor: p.hoverSurface },
      controlHovered: { backgroundColor: p.hoverControl },
      focused: {
        outlineColor: p.borderFocus,
        outlineWidth: 2,
        outlineStyle: "solid" as const,
        outlineOffset: 1,
      },
      focusedInset: {
        outlineColor: p.borderFocus,
        outlineWidth: 2,
        outlineStyle: "solid" as const,
        outlineOffset: -2,
      },
      disabled: { opacity: 0.5 },
      iconButton: {
        width: iconSize,
        height: iconSize,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        borderRadius: RADIUS.pill,
      },
      iconButtonPressed: { backgroundColor: c.surface2, opacity: 0.85 },
      iconButtonDimmed: { opacity: 0 },
      iconText: { color: c.foregroundMuted },

      // Badges (Paseo native StatusBadge pill family)
      badge: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        borderRadius: RADIUS.pill,
        borderWidth: 1,
        paddingHorizontal: SPACE.sm,
        paddingVertical: 3,
        flexShrink: 1,
        minWidth: 0,
        maxWidth: "100%" as const,
      },
      badgeXs: {
        gap: 4,
        paddingHorizontal: 7,
        paddingVertical: 2,
      },
      badgeMuted: { backgroundColor: p.surface3, borderColor: p.pillBorder },
      badgeAccent: { backgroundColor: p.accentTint, borderColor: "transparent" },
      badgeSuccess: { backgroundColor: p.successTint, borderColor: "transparent" },
      badgeWarning: { backgroundColor: p.warningTint, borderColor: "transparent" },
      badgeDanger: { backgroundColor: p.dangerTint, borderColor: "transparent" },
      badgeDot: { width: 6, height: 6, borderRadius: RADIUS.pill, flexShrink: 0 },
      badgeChevron: { flexShrink: 0, opacity: 0.75 },
      badgeDotMuted: { backgroundColor: c.foregroundMuted },
      badgeDotAccent: { backgroundColor: p.readableAccent },
      badgeDotSuccess: { backgroundColor: p.statusSuccess },
      badgeDotWarning: { backgroundColor: p.statusWarning },
      badgeDotDanger: { backgroundColor: p.statusDanger },
      badgeText: { fontSize: 12, fontWeight: "500" as const, flexShrink: 1, minWidth: 0 },
      badgeTextXs: { fontSize: 11, fontWeight: "500" as const },
      badgeTextMuted: { color: c.foregroundMuted },
      badgeTextAccent: { color: p.readableAccent },
      badgeTextSuccess: { color: p.statusSuccess },
      badgeTextWarning: { color: p.statusWarning },
      badgeTextDanger: { color: p.statusDanger },

      // Bounded relative host for Paseo's `<Loading />` (which fills its container via `absoluteFillObject`).
      loadingState: { position: "relative" as const, minHeight: 160, width: "100%" as const },

      // Banners (compact horizontal notice on wide screens; stacked full-width actions on compact screens)
      banner: compact
        ? {
            flexDirection: "column" as const,
            gap: SPACE.sm,
            backgroundColor: c.surface1,
            borderColor: c.border,
            borderWidth: 1,
            borderRadius: RADIUS.lg,
            padding: SPACE.md,
          }
        : {
            flexDirection: "row" as const,
            alignItems: "center" as const,
            gap: SPACE.md,
            backgroundColor: c.surface1,
            borderColor: c.border,
            borderWidth: 1,
            borderRadius: RADIUS.lg,
            paddingHorizontal: SPACE.md,
            paddingVertical: SPACE.sm + 2,
          },
      bannerLead: {
        flexDirection: "row" as const,
        alignItems: "flex-start" as const,
        gap: SPACE.sm + 2,
        minWidth: 0,
        ...(compact ? {} : { flex: 1 }),
      },
      bannerLeadCentered: {
        alignItems: "center" as const,
      },
      bannerIcon: {
        width: 24,
        height: 24,
        borderRadius: RADIUS.pill,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexShrink: 0,
      },
      bannerIconMuted: { backgroundColor: p.surface3 },
      bannerIconAccent: { backgroundColor: p.accentTint },
      bannerIconSuccess: { backgroundColor: p.successTint },
      bannerIconWarning: { backgroundColor: p.warningTint },
      bannerIconDanger: { backgroundColor: p.dangerTint },
      bannerBody: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      bannerTitle: {
        color: c.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      bannerText: {
        color: c.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      bannerList: {
        marginTop: SPACE.xs,
        gap: 2,
      },
      bannerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: SPACE.sm,
        minHeight: compact ? HIT : 36,
        paddingVertical: SPACE.xs,
        paddingHorizontal: SPACE.sm,
        borderRadius: RADIUS.md,
        backgroundColor: c.surface0,
        borderColor: c.border,
        borderWidth: 1,
      },
      bannerRowMain: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      bannerRowTitle: {
        color: c.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
        minWidth: 0,
      },
      bannerRowMeta: {
        color: c.foregroundMuted,
        fontSize: 12,
        flexShrink: 1,
        minWidth: 0,
      },
      noticeRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: SPACE.md,
        backgroundColor: c.surface1,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: RADIUS.md,
        paddingHorizontal: SPACE.md,
        paddingVertical: SPACE.sm,
      },
      noticeRowBody: {
        flex: 1,
        minWidth: 0,
        gap: 2,
      },
      noticeRowTitle: {
        color: c.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      noticeRowText: {
        color: c.foregroundMuted,
        fontSize: 12,
        lineHeight: 16,
      },
      checkboxRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: SPACE.sm,
        minHeight: compact ? HIT : 32,
        paddingVertical: SPACE.xs,
      },
      checkboxBox: {
        width: 18,
        height: 18,
        borderRadius: 4,
        borderWidth: 1.5,
        borderColor: p.borderControl,
        backgroundColor: "transparent",
        alignItems: "center" as const,
        justifyContent: "center" as const,
        flexShrink: 0,
      },
      checkboxBoxChecked: {
        backgroundColor: c.accent,
        borderColor: c.accent,
      },
      checkboxMark: {
        color: c.accentForeground,
      },

      // Sections and rows
      section: { gap: SPACE.sm },
      sectionHeader: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, minHeight: 32 },
      sectionToggle: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: SPACE.sm,
        flex: 1,
        minWidth: 0,
        minHeight: compact ? HIT : 32,
        borderRadius: RADIUS.md,
      },
      headerTitleRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6, flex: 1, minWidth: 0 },
      headerTitleLead: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, flexShrink: 1, minWidth: 0, maxWidth: "100%" as const },
      headerTitleText: { flexShrink: 1, minWidth: 0 },
      headerBadges: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: 6, flexShrink: 1, minWidth: 0, maxWidth: "100%" as const },
      hostSlash: { color: c.foregroundMuted, fontSize: 12, flexShrink: 0 },
      card: { backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: RADIUS.lg, overflow: "hidden" as const },
      paneRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.md, paddingLeft: SPACE.md, paddingRight: SPACE.xs, minHeight: 56 },
      paneRowDivider: { borderTopColor: c.border, borderTopWidth: 1 },
      paneMain: { flex: 1, minWidth: 0, paddingVertical: SPACE.sm, gap: 2 },
      paneTitleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, minWidth: 0 },
      paneTitle: { color: c.foreground, fontSize: 14, fontWeight: "600" as const, flexShrink: 1, minWidth: 0 },
      paneSummary: { fontSize: 12, lineHeight: 16, minWidth: 0, flexShrink: 1 },
      paneHarness: { color: c.foregroundMuted, fontSize: 12, flexShrink: 2, minWidth: 0, maxWidth: (compact ? "35%" : "30%") as "35%" | "30%" },
      paneHostBadge: { flexShrink: 2, minWidth: 0, maxWidth: (compact ? "35%" : "30%") as "35%" | "30%" },
      paneMetaBadge: { flexShrink: 2, minWidth: 0, maxWidth: (compact ? "35%" : "30%") as "35%" | "30%" },
      paneMeta: { flexDirection: "row" as const, alignItems: "center" as const, minWidth: 0 },
      paneMetaLead: { flexShrink: 1, minWidth: 0 },
      paneMetaTail: { flexShrink: 0 },
      // A pane name is user-set (up to 200 chars): keep it whole when short, but never let it push the tail off the line.
      paneMetaPin: { flexShrink: 0, maxWidth: "50%" as const },
      unseenDot: { width: 8, height: 8, borderRadius: RADIUS.pill, backgroundColor: p.statusSuccess, flexShrink: 0 },
      leadingBadgeWrap: { position: "relative" as const, flexShrink: 0 },
      cornerDot: {
        position: "absolute" as const,
        bottom: -2,
        right: -2,
        width: 9,
        height: 9,
        borderRadius: RADIUS.pill,
        borderWidth: 1.5,
        borderColor: c.surface1,
      },
      cornerDotAccent: { backgroundColor: p.readableAccent },
      cornerDotSuccess: { backgroundColor: p.statusSuccess },
      cornerDotWarning: { backgroundColor: p.statusWarning },
      cornerDotDanger: { backgroundColor: p.statusDanger },
      cornerDotMuted: { backgroundColor: c.foregroundMuted },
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
      rowNote: { paddingHorizontal: SPACE.md, paddingBottom: SPACE.sm, gap: SPACE.xs },
      footnote: { paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm, borderTopColor: c.border, borderTopWidth: 1 },
      empty: { padding: SPACE.lg, alignItems: "center" as const, gap: SPACE.sm },

      // Sheets
      sheetSection: { gap: SPACE.sm },
      sheetMetaRow: { flexDirection: "row" as const, alignItems: "center" as const, flexWrap: "wrap" as const, gap: 6 },
      remoteCard: {
        backgroundColor: c.surface1,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: RADIUS.lg,
        padding: SPACE.md,
        gap: SPACE.md,
      },
      remoteCardHeader: { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: SPACE.sm + 2 },
      remoteCardBody: { flex: 1, minWidth: 0, gap: 4 },
      sortOption: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: SPACE.md,
        paddingHorizontal: SPACE.md,
        paddingVertical: compact ? SPACE.md : SPACE.sm + 2,
        minHeight: compact ? HIT : 40,
        borderTopColor: c.border,
        borderTopWidth: 1,
      },
      sortOptionSelected: { backgroundColor: p.accentTint },
      sortOptionCheck: { flexShrink: 0 },

      // `+ New`: a body that scrolls above a pinned footer.
      newSheetBody: { flex: 1, minHeight: 0 },
      newSheetBodyContent: { paddingHorizontal: compact ? SPACE.lg : SPACE.xl, paddingVertical: compact ? SPACE.lg : 20, gap: 20 },
      // Rows of one nominal height (never clipping their text) and a viewport of whole rows: a row cut in half at the scroll edge reads as a rendering fault.
      newSheetRow: { minHeight: newSheetRowHeight, paddingVertical: 6 },
      newSheetListCard: { maxHeight: newSheetRowHeight * NEW_SHEET_VISIBLE_ROWS },
      newSheetOptionRow: { minHeight: compact ? 48 : HIT, paddingVertical: 6 },
      // The end rows follow the card's corners, or its `overflow: hidden` cuts their focus ring square.
      newSheetCardTop: { borderTopLeftRadius: cardInnerRadius, borderTopRightRadius: cardInnerRadius },
      newSheetCardBottom: { borderBottomLeftRadius: cardInnerRadius, borderBottomRightRadius: cardInnerRadius },
      newSheetCardPad: { padding: SPACE.sm, gap: SPACE.sm },
      newSheetCheck: { width: 16, flexShrink: 0, alignItems: "center" as const },
      newSheetPath: { color: c.foregroundMuted, fontSize: 12, fontFamily: monoFontFamily() },
      newSheetMeta: { color: c.foregroundMuted, fontSize: 12, flexShrink: 1, maxWidth: "40%" as const },
      newSheetValue: { color: c.foregroundMuted, fontSize: 14, flex: 1, minWidth: 0, textAlign: "right" as const },
      newSheetValueSet: { color: p.readableAccent, fontSize: 14, fontWeight: "600" as const, flex: 1, minWidth: 0, textAlign: "right" as const },
      newSheetInlineInput: {
        flex: 1,
        minWidth: 0,
        minHeight: 32,
        padding: 0,
        borderWidth: 0,
        backgroundColor: "transparent",
        color: c.foreground,
        fontSize: 14,
        textAlign: "right" as const,
        outlineWidth: 0,
        outlineColor: "transparent",
      },
      newSheetPanel: { paddingHorizontal: SPACE.md, paddingTop: SPACE.xs, paddingBottom: SPACE.md, gap: SPACE.md },
      newSheetNote: { color: c.foregroundMuted, fontSize: 12, paddingHorizontal: SPACE.md, paddingBottom: SPACE.sm },
      newSheetNoteWarn: { color: p.statusWarning, fontSize: 13, paddingHorizontal: SPACE.md, paddingBottom: SPACE.sm },
      newSheetSublist: { borderTopColor: c.border, borderTopWidth: 1, backgroundColor: c.surface0 },
      newSheetFooter: { borderTopColor: c.border, borderTopWidth: 1, paddingHorizontal: compact ? SPACE.lg : SPACE.xl, paddingVertical: SPACE.md, gap: SPACE.sm },
      newSheetFooterRow: compact
        ? { flexDirection: "column" as const, alignItems: "stretch" as const, gap: SPACE.sm }
        : { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.lg },
      newSheetSummary: compact ? {} : { flex: 1, minWidth: 0 },
      newSheetSummaryText: { color: c.foregroundMuted, fontSize: 13, textAlign: compact ? ("center" as const) : ("left" as const) },
      newSheetSummaryWarn: { color: p.statusWarning, fontSize: 13, textAlign: compact ? ("center" as const) : ("left" as const) },
      newSheetError: { maxHeight: 96, flexGrow: 0 },
      codeInline: { fontFamily: monoFontFamily(), backgroundColor: p.surface3, color: c.foreground, fontSize: 11 },
      label: { color: c.foregroundMuted, fontSize: 12, fontWeight: "600" as const, letterSpacing: 0.4 },
      // In compact column mode, `flexWrap: "wrap"` triggers Yoga's multi-line column path where `alignContent`
      // defaults to `flex-start`, shrinking stretched buttons to a left-aligned column and mis-centering labels.
      actions: compact
        ? { flexDirection: "column" as const, flexWrap: "nowrap" as const, gap: SPACE.sm, alignItems: "stretch" as const }
        : { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: SPACE.sm, alignItems: "center" as const },
      detailCard: {
        backgroundColor: c.surface1,
        borderColor: c.border,
        borderWidth: 1,
        borderRadius: RADIUS.lg,
        overflow: "hidden" as const,
      },
      detail: {
        flexDirection: "row" as const,
        justifyContent: "space-between" as const,
        gap: SPACE.md,
        alignItems: "baseline" as const,
        paddingHorizontal: SPACE.md,
        paddingVertical: SPACE.sm + 1,
      },
      detailDivider: { borderTopColor: c.border, borderTopWidth: 1 },
      detailLabel: { color: c.foregroundMuted, fontSize: 13, width: compact ? 96 : 112, flexShrink: 0 },
      detailValue: { color: c.foreground, fontSize: 13, flex: 1, minWidth: 0, textAlign: "right" as const },
      detailValueMono: { color: c.foreground, fontSize: 12, fontFamily: monoFontFamily(), flex: 1, minWidth: 0, textAlign: "right" as const },
      detailValueNote: { color: c.foregroundMuted, fontSize: 12 },
      codeBox: { backgroundColor: c.surface2, borderColor: c.border, borderWidth: 1, borderRadius: RADIUS.md, padding: SPACE.sm, paddingLeft: SPACE.md, flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm },

      // Form fields (FolderField's shape included)
      input: {
        backgroundColor: c.surface2,
        borderColor: p.borderControl,
        borderWidth: 1,
        borderRadius: RADIUS.md,
        paddingHorizontal: SPACE.md,
        minHeight: compact ? HIT : 38,
        color: c.foreground,
        fontSize: 14,
        alignSelf: "stretch" as const,
      },
      inputFocused: {
        borderColor: p.borderFocus,
        outlineColor: p.borderFocus,
        outlineWidth: 2,
        outlineStyle: "solid" as const,
        outlineOffset: 0,
      },
      list: { backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: RADIUS.md, marginTop: SPACE.xs, maxHeight: compact ? 220 : 280 },
      option: {
        paddingHorizontal: SPACE.md,
        paddingVertical: compact ? SPACE.md : SPACE.sm,
        ...(compact ? { minHeight: HIT, justifyContent: "center" as const } : {}),
        borderTopColor: c.border,
        borderTopWidth: 1,
      },
      optionHovered: { backgroundColor: p.hoverSurface },
      optionFocused: {
        backgroundColor: p.hoverSurface,
        outlineColor: p.borderFocus,
        outlineWidth: 2,
        outlineStyle: "solid" as const,
        outlineOffset: -2,
      },
      optionLine: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const, gap: SPACE.sm },
    };
  }, [theme, compact]);
}
export type Styles = ReturnType<typeof useStyles>;
