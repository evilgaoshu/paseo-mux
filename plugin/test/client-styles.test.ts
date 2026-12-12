import { findSvgIconProblem } from "@getpaseo/plugin";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ThemeColors } from "../client/ui/theme-colors.js";

const mockPlatform: {
  OS: "ios" | "android" | "web";
  select: <T>(spec: { ios?: T; android?: T; web?: T; default?: T }) => T | undefined;
} = {
  OS: "ios",
  select(spec) {
    return spec[mockPlatform.OS] ?? spec.default;
  },
};

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useMemo: <T,>(fn: () => T) => fn(),
  };
});

vi.mock("react-native", () => ({
  Platform: mockPlatform,
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ProviderIcon: undefined,
}));

const DARK_COLORS: ThemeColors = {
  surface0: "#181B1A",
  surface1: "#1E2120",
  surface2: "#272A29",
  border: "#252B2A",
  foreground: "#fafafa",
  foregroundMuted: "#A1A5A4",
  accent: "#20744A",
  accentForeground: "#ffffff",
  statusSuccess: "#6cb17b",
  statusWarning: "#c09664",
  statusDanger: "#d8847b",
};

const THEME = { colors: DARK_COLORS };

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

async function loadStyles() {
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const stylesPath = "../client/ui/styles.js";
  return (await import(stylesPath)) as {
    HIT: number;
    MAX_WIDTH: number;
    WEB_MONO_FONT_FAMILY: string;
    monoFontFamily: () => string;
    useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
  };
}

async function loadPrimitives() {
  const primitivesPath = "../client/ui/primitives.js";
  return (await import(primitivesPath)) as {
    AgentGroupBadge: (props: Record<string, unknown>) => ElementNode;
    BackendIcon: (props: Record<string, unknown>) => ElementNode;
    Badge: (props: Record<string, unknown>) => ElementNode;
    Chip: (props: Record<string, unknown>) => ElementNode;
    GroupByIcon: (props: Record<string, unknown>) => ElementNode;
    HostIcon: (props: Record<string, unknown>) => ElementNode;
    IconButton: (props: Record<string, unknown>) => ElementNode;
    SortIcon: (props: Record<string, unknown>) => ElementNode;
    StatusIcon: (props: Record<string, unknown>) => ElementNode;
  };
}

beforeEach(() => {
  mockPlatform.OS = "ios";
});

describe("client styles & primitives (Issue #21 P3)", () => {
  it("uses Menlo on iOS, monospace on Android, and Paseo's monospace stack on Web", async () => {
    const { WEB_MONO_FONT_FAMILY, monoFontFamily, useStyles } = await loadStyles();
    const expectedWebStack = 'SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';
    expect(WEB_MONO_FONT_FAMILY).toBe(expectedWebStack);

    mockPlatform.OS = "ios";
    expect(monoFontFamily()).toBe("Menlo");
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    expect(useStyles(THEME, true).mono.fontFamily).toBe("Menlo");

    mockPlatform.OS = "android";
    expect(monoFontFamily()).toBe("monospace");
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    expect(useStyles(THEME, true).mono.fontFamily).toBe("monospace");

    mockPlatform.OS = "web";
    expect(monoFontFamily()).toBe(expectedWebStack);
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    expect(useStyles(THEME, false).mono.fontFamily).toBe(expectedWebStack);
  });

  it("aligns overview content MAX_WIDTH to Paseo's 820px contentMaxWidth and bounds Loading with loadingState", async () => {
    const { MAX_WIDTH, useStyles } = await loadStyles();
    expect(MAX_WIDTH).toBe(820);

    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const wideStyles = useStyles(THEME, false);
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const compactStyles = useStyles(THEME, true);

    expect(wideStyles.overviewContent.maxWidth).toBe(820);
    expect(compactStyles.overviewContent.maxWidth).toBe(820);
    expect(wideStyles.loadingState).toMatchObject({ position: "relative", width: "100%" });
    expect(wideStyles.loadingState.minHeight).toBeGreaterThanOrEqual(120);
  });

  it("sizes compact search box and IconButton touch targets to >= 44pt", async () => {
    const { HIT, useStyles } = await loadStyles();
    const { IconButton } = await loadPrimitives();

    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const compactStyles = useStyles(THEME, true);
    expect(compactStyles.searchBox.minHeight).toBeGreaterThanOrEqual(HIT);
    expect(compactStyles.search.flex).toBe(1);
    expect(compactStyles.search.minWidth).toBe(0);
    expect(compactStyles.iconButton.width).toBeGreaterThanOrEqual(HIT);
    expect(compactStyles.iconButton.height).toBeGreaterThanOrEqual(HIT);

    const onPress = vi.fn();
    const clearButton = IconButton({
      icon: "X",
      label: "Clear search",
      onPress,
      styles: compactStyles,
    });
    expect(clearButton.type).toBe("Pressable");
    expect(clearButton.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityLabel: "Clear search",
      accessibilityState: { disabled: false },
      hitSlop: 6,
    });
    const iconWrapper = clearButton.props?.children as ElementNode;
    expect(iconWrapper.type).toBe("View");
    expect(iconWrapper.props).toMatchObject({ accessibilityElementsHidden: true, importantForAccessibility: "no" });
    expect(iconWrapper.props?.children).toMatchObject({
      type: "Icon",
      props: { name: "X", size: 16, color: compactStyles.iconText.color },
    });
    (clearButton.props!.onPress as () => void)();
    expect(onPress).toHaveBeenCalledOnce();
  });

  it("renders Chip with accessibilityRole=tab + selected state for tablists and defaults to button elsewhere", async () => {
    const { useStyles } = await loadStyles();
    const { Chip } = await loadPrimitives();
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const styles = useStyles(THEME, true);

    const tabChip = Chip({
      label: "All",
      count: 3,
      selected: true,
      accessibilityRole: "tab",
      onPress: vi.fn(),
      styles,
      theme: THEME,
    });
    expect(tabChip.type).toBe("Pressable");
    expect(tabChip.props).toMatchObject({
      accessibilityRole: "tab",
      accessibilityLabel: "All, 3",
      accessibilityState: { selected: true, disabled: false },
    });

    const unselectedTab = Chip({
      label: "Blocked",
      count: 1,
      selected: false,
      accessibilityRole: "tab",
      onPress: vi.fn(),
      styles,
      theme: THEME,
    });
    expect(unselectedTab.props).toMatchObject({
      accessibilityRole: "tab",
      accessibilityState: { selected: false, disabled: false },
    });

    const defaultChip = Chip({
      label: "Terminal",
      selected: false,
      onPress: vi.fn(),
      styles,
      theme: THEME,
    });
    expect(defaultChip.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityState: { selected: false, disabled: false },
    });
  });

  it("enforces >= 44pt touch targets on Chip, and truncates long Chip/Badge/PaneRow labels", async () => {
    const { HIT, useStyles } = await loadStyles();
    const { Badge, Chip } = await loadPrimitives();

    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const compactStyles = useStyles(THEME, true);
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const wideStyles = useStyles(THEME, false);

    // Chip: hitSlop lifts 30-32pt pill to >= 44pt effective touch height in both compact and wide layouts.
    const chip = Chip({
      label: "very-long-remote-host-name.internal.example",
      count: 12,
      selected: false,
      onPress: vi.fn(),
      styles: compactStyles,
      theme: THEME,
    });
    const hitSlop = chip.props?.hitSlop as { top: number; bottom: number; left: number; right: number };
    expect(hitSlop).toBeDefined();
    expect((compactStyles.chip.minHeight as number) + hitSlop.top + hitSlop.bottom).toBeGreaterThanOrEqual(HIT);
    expect((wideStyles.chip.minHeight as number) + hitSlop.top + hitSlop.bottom).toBeGreaterThanOrEqual(HIT);

    // Chip truncation: pill shrinks within 100%, label truncates, count never collapses.
    expect(compactStyles.chip).toMatchObject({ maxWidth: "100%", flexShrink: 1 });
    expect(compactStyles.chipOn).toMatchObject({ maxWidth: "100%", flexShrink: 1 });
    expect(compactStyles.chipText).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(compactStyles.chipTextOn).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(compactStyles.chipCount).toMatchObject({ flexShrink: 0 });
    expect(compactStyles.chipCountOn).toMatchObject({ flexShrink: 0 });

    // Badge truncation + custom style passthrough.
    expect(compactStyles.badge).toMatchObject({ flexShrink: 1, minWidth: 0, maxWidth: "100%" });
    expect(compactStyles.badgeText).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(compactStyles.badgeDot).toMatchObject({ flexShrink: 0 });
    const badge = Badge({
      label: "homelab-very-long-hostname",
      tone: "accent",
      size: "xs",
      styles: compactStyles,
      style: compactStyles.paneHostBadge,
    });
    expect(badge.props?.style).toEqual(expect.arrayContaining([compactStyles.badge, compactStyles.paneHostBadge]));

    // PaneRow line 1 priorities: title shrinks least, harness and host badge shrink more and cap width.
    expect(compactStyles.paneTitleRow).toMatchObject({ flexDirection: "row", minWidth: 0 });
    expect(compactStyles.paneTitle).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(compactStyles.paneHarness).toMatchObject({ flexShrink: 2, minWidth: 0, maxWidth: "35%" });
    expect(compactStyles.paneHostBadge).toMatchObject({ flexShrink: 2, minWidth: 0, maxWidth: "35%" });
  });

  it("renders StatusIcon with 12pt Lucide icons and BackendIcon with valid 12pt Paseo inline SVGs", async () => {
    const { BackendIcon, HostIcon, StatusIcon } = await loadPrimitives();

    expect(HostIcon({ remote: false, color: "#aaa" })).toMatchObject({
      type: "Icon",
      props: { name: "Laptop", size: 12, color: "#aaa" },
    });
    expect(HostIcon({ remote: true, color: "#09f" })).toMatchObject({
      type: "Icon",
      props: { name: "Server", size: 12, color: "#09f" },
    });

    const statusCases = [
      ["blocked", "CircleAlert", "#c09664"],
      ["finished", "CircleCheck", "#6cb17b"],
      ["working", "Play", "#20744A"],
      ["idle", "Circle", "#A1A5A4"],
      ["terminals", "Terminal", "#A1A5A4"],
    ] as const;
    for (const [filter, name, color] of statusCases) {
      const el = StatusIcon({ filter, color });
      expect(el.type).toBe("Icon");
      expect(el.props).toEqual({ name, size: 12, color });
    }

    const seenSvgs = new Set<string>();
    for (const backend of ["herdr-core", "rex", "tmux"] as const) {
      const el = BackendIcon({ backend, color: "#A1A5A4" });
      expect(el.type).toBe("Icon");
      expect(el.props?.size).toBe(12);
      expect(el.props?.color).toBe("#A1A5A4");
      expect(el.props?.name).toBeUndefined();
      const icon = el.props?.icon as { svg: string } | undefined;
      expect(typeof icon?.svg).toBe("string");
      expect(findSvgIconProblem(icon!.svg)).toBeNull();
      expect(icon!.svg).toContain('fill="currentColor"');
      seenSvgs.add(icon!.svg);
    }
    expect(seenSvgs.size).toBe(3);
  });

  it("keeps compact sheet actions single-column nowrap stretched so buttons span full width with centered labels", async () => {
    const { useStyles } = await loadStyles();

    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const compactStyles = useStyles(THEME, true);
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const wideStyles = useStyles(THEME, false);

    expect(compactStyles.actions).toMatchObject({
      flexDirection: "column",
      flexWrap: "nowrap",
      alignItems: "stretch",
    });
    expect(wideStyles.actions).toMatchObject({
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
    });

    for (const key of ["primaryText", "secondaryText", "destructiveText"] as const) {
      expect(compactStyles[key]).toMatchObject({ flexShrink: 1, textAlign: "center" });
    }
    expect(compactStyles.codeBox.paddingLeft).toBeGreaterThan(compactStyles.codeBox.padding as number);
  });

  it("enforces >= 44pt compact touch targets on sortTrigger and sortOption, and renders sort/group icons", async () => {
    const { HIT, useStyles } = await loadStyles();
    const { AgentGroupBadge, GroupByIcon, SortIcon } = await loadPrimitives();
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const compactStyles = useStyles(THEME, true);

    expect(compactStyles.sortTrigger.minHeight).toBeGreaterThanOrEqual(HIT);
    expect(compactStyles.sortTrigger.minWidth).toBeGreaterThanOrEqual(HIT);
    expect(compactStyles.sortOption.minHeight).toBeGreaterThanOrEqual(HIT);
    expect(compactStyles.paneMetaBadge).toMatchObject({ flexShrink: 2, minWidth: 0, maxWidth: "35%" });

    expect(SortIcon({ color: "#aaa" })).toMatchObject({ type: "Icon", props: { name: "ArrowUpDown", size: 14, color: "#aaa" } });
    expect(GroupByIcon({ groupBy: "project", color: "#aaa" })).toMatchObject({ type: "Icon", props: { name: "Folder", size: 14, color: "#aaa" } });
    expect(GroupByIcon({ groupBy: "activity", color: "#aaa" })).toMatchObject({ type: "Icon", props: { name: "Clock", size: 14, color: "#aaa" } });

    const terminalGroup = AgentGroupBadge({ spec: null, styles: compactStyles, theme: THEME });
    expect(terminalGroup.props?.accessibilityLabel).toBe("Terminals");
  });

  it("defines Paseo-aligned hover, focus ring, and input focus styles without inner browser focus double-ring", async () => {
    const { useStyles } = await loadStyles();
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const styles = useStyles(THEME, false);

    expect(styles.hovered).toMatchObject({ opacity: 0.92 });
    expect(styles.surfaceHovered.backgroundColor).toEqual(expect.any(String));
    expect(styles.controlHovered.backgroundColor).toEqual(expect.any(String));
    expect(styles.focused).toMatchObject({ outlineWidth: 2, outlineStyle: "solid", outlineOffset: 1 });
    expect(styles.focusedInset).toMatchObject({ outlineWidth: 2, outlineStyle: "solid", outlineOffset: -2 });
    expect(styles.searchBoxFocused).toMatchObject({ borderColor: styles.focused.outlineColor, outlineWidth: 2, outlineStyle: "solid" });
    expect(styles.search).toMatchObject({ outlineWidth: 0, outlineColor: "transparent" });
    expect(styles.inputFocused).toMatchObject({ borderColor: styles.focused.outlineColor, outlineWidth: 2, outlineStyle: "solid" });
    expect(styles.optionHovered.backgroundColor).toBe(styles.surfaceHovered.backgroundColor);
    expect(styles.optionFocused).toMatchObject({ outlineWidth: 2, outlineStyle: "solid", outlineOffset: -2 });
  });
});
