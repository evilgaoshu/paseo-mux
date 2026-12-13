import { describe, expect, it, vi } from "vitest";
import type { ThemeColors } from "../client/ui/theme-colors.js";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useMemo: <T,>(fn: () => T) => fn(),
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (spec: Record<string, unknown>) => spec.web ?? spec.default },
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

function collectElements(node: unknown, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ElementNode;
  if ("type" in el) {
    if (predicate(el)) out.push(el);
    if (el.props && "children" in el.props) collectElements(el.props.children, predicate, out);
  }
  return out;
}

describe("Banner layout and tone icons", () => {
  it("renders a compact horizontal notice on wide screens and stacks full-width actions on compact screens", async () => {
    // Computed specifiers: keep react-native ambient types out of server tsconfig.json.
    const stylesPath = "../client/ui/styles.js";
    const primitivesPath = "../client/ui/primitives.js";
    const { useStyles } = (await import(stylesPath)) as {
      useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const { Banner, Button } = (await import(primitivesPath)) as {
      Banner: (props: Record<string, unknown>) => ElementNode;
      Button: (props: Record<string, unknown>) => ElementNode;
    };

    const compactStyles = useStyles(THEME, true);
    const wideStyles = useStyles(THEME, false);

    // Compact horizontal notice geometry: 12-16px radius, no 3px left accent bar.
    expect(wideStyles.banner).toMatchObject({
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1,
      borderRadius: 12,
    });
    expect(wideStyles.banner.borderLeftWidth).toBeUndefined();
    expect(wideStyles.bannerLead).toMatchObject({ flexDirection: "row", flex: 1, minWidth: 0 });

    expect(compactStyles.banner).toMatchObject({
      flexDirection: "column",
      borderWidth: 1,
      borderRadius: 12,
    });
    expect(compactStyles.banner.borderLeftWidth).toBeUndefined();
    // In column layout, bannerLead must not set flex: 1 (which would collapse height in Yoga).
    expect(compactStyles.bannerLead.flex).toBeUndefined();

    const action = Button({ label: "Retry", onPress: vi.fn(), styles: compactStyles });

    const compactBanner = Banner({
      tone: "danger",
      title: "Couldn't load Mux",
      children: "Connection timed out",
      action,
      styles: compactStyles,
      theme: THEME,
    });
    expect(compactBanner.props?.accessibilityRole).toBe("alert");
    expect(compactBanner.props?.style).toBe(compactStyles.banner);
    const compactActionRow = collectElements(
      compactBanner,
      (el) => el.type === "View" && el.props?.children === action,
    );
    expect(compactActionRow).toHaveLength(1);
    expect(compactActionRow[0]!.props?.style).toBe(compactStyles.actions);
    expect(compactActionRow[0]!.props?.style).toMatchObject({
      flexDirection: "column",
      flexWrap: "nowrap",
      alignItems: "stretch",
    });
    expect(compactActionRow[0]!.props?.style).not.toBe(compactStyles.wrap);

    const wideBanner = Banner({
      tone: "danger",
      title: "Couldn't load Mux",
      children: "Connection timed out",
      action,
      styles: wideStyles,
      theme: THEME,
    });
    expect(wideBanner.props?.style).toBe(wideStyles.banner);
    const wideActionRow = collectElements(
      wideBanner,
      (el) => el.type === "View" && el.props?.children === action,
    );
    expect(wideActionRow).toHaveLength(1);
    expect(wideActionRow[0]!.props?.style).toBe(wideStyles.actions);
    expect(wideActionRow[0]!.props?.style).toMatchObject({
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
    });

    const noActionBanner = Banner({
      tone: "warning",
      children: "Heads up",
      styles: compactStyles,
      theme: THEME,
    });
    expect(collectElements(noActionBanner, (el) => el.type === "View" && el.props?.style === compactStyles.actions)).toEqual([]);
  });

  it("maps every Banner tone to a leading Lucide Icon with theme-derived tint and readable contrast", async () => {
    const stylesPath = "../client/ui/styles.js";
    const primitivesPath = "../client/ui/primitives.js";
    const { toneColor, useStyles } = (await import(stylesPath)) as {
      toneColor: (theme: typeof THEME, tone: string) => string;
      useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const { Banner } = (await import(primitivesPath)) as {
      Banner: (props: Record<string, unknown>) => ElementNode;
    };

    const styles = useStyles(THEME, false);
    const cases = [
      { tone: "danger", icon: "CircleAlert", tintKey: "bannerIconDanger" },
      { tone: "warning", icon: "TriangleAlert", tintKey: "bannerIconWarning" },
      { tone: "success", icon: "CircleCheck", tintKey: "bannerIconSuccess" },
      { tone: "accent", icon: "Info", tintKey: "bannerIconAccent" },
      { tone: "muted", icon: "Info", tintKey: "bannerIconMuted" },
    ] as const;

    for (const c of cases) {
      const el = Banner({ tone: c.tone, title: "Notice title", children: "Details", styles, theme: THEME });
      const icons = collectElements(el, (node) => node.type === "Icon");
      expect(icons).toHaveLength(1);
      expect(icons[0]!.props).toEqual({
        name: c.icon,
        size: 14,
        color: toneColor(THEME, c.tone),
      });
      const iconWrappers = collectElements(
        el,
        (node) => node.type === "View" && node.props?.accessibilityElementsHidden === true,
      );
      expect(iconWrappers).toHaveLength(1);
      expect(iconWrappers[0]!.props?.style).toEqual([styles.bannerIcon, styles[c.tintKey]]);
      const titleNodes = collectElements(el, (node) => node.type === "Text" && node.props?.children === "Notice title");
      expect(titleNodes).toHaveLength(1);
      expect(titleNodes[0]!.props?.style).toBe(styles.bannerTitle);
    }
  });
});

describe("Lucide Icon primitives (StatusGlyph, IconButton, SortDirectionIcon)", () => {
  it("renders StatusGlyph with matching Lucide icons and status colors inside an accessibility-hidden container", async () => {
    const stylesPath = "../client/ui/styles.js";
    const primitivesPath = "../client/ui/primitives.js";
    const { toneColor, useStyles } = (await import(stylesPath)) as {
      toneColor: (theme: typeof THEME, tone: string) => string;
      useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const { StatusGlyph } = (await import(primitivesPath)) as {
      StatusGlyph: (props: Record<string, unknown>) => ElementNode;
    };

    const styles = useStyles(THEME, false);
    const cases = [
      { status: "working", plain: false, expectedIcon: "Play", expectedColor: toneColor(THEME, "accent") },
      { status: "blocked", plain: false, expectedIcon: "CircleAlert", expectedColor: toneColor(THEME, "warning") },
      { status: "done", plain: false, expectedIcon: "CircleCheck", expectedColor: toneColor(THEME, "success") },
      { status: "idle", plain: false, expectedIcon: "Circle", expectedColor: toneColor(THEME, "muted") },
      { status: "unknown", plain: false, expectedIcon: "CircleHelp", expectedColor: toneColor(THEME, "muted") },
      { status: "idle", plain: true, expectedIcon: "Terminal", expectedColor: DARK_COLORS.foregroundMuted },
    ] as const;

    for (const c of cases) {
      const el = StatusGlyph({ status: c.status, plain: c.plain, styles, theme: THEME });
      expect(el.type).toBe("View");
      expect(el.props).toMatchObject({
        style: styles.glyph,
        accessibilityElementsHidden: true,
        importantForAccessibility: "no",
      });
      const icons = collectElements(el, (node) => node.type === "Icon");
      expect(icons).toHaveLength(1);
      expect(icons[0]!.props).toEqual({ name: c.expectedIcon, size: 14, color: c.expectedColor });
      expect(collectElements(el, (node) => node.type === "Text")).toEqual([]);
    }
  });

  it("renders IconButton and SortDirectionIcon with Lucide icons and preserves spoken labels", async () => {
    const stylesPath = "../client/ui/styles.js";
    const primitivesPath = "../client/ui/primitives.js";
    const { useStyles } = (await import(stylesPath)) as {
      useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const { IconButton, SortDirectionIcon } = (await import(primitivesPath)) as {
      IconButton: (props: Record<string, unknown>) => ElementNode;
      SortDirectionIcon: (props: Record<string, unknown>) => ElementNode;
    };

    const styles = useStyles(THEME, true);
    const moreBtn = IconButton({ icon: "Ellipsis", label: "More for Build", onPress: vi.fn(), styles });
    expect(moreBtn.type).toBe("Pressable");
    expect(moreBtn.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityLabel: "More for Build",
    });
    const moreIcons = collectElements(moreBtn, (node) => node.type === "Icon");
    expect(moreIcons).toHaveLength(1);
    expect(moreIcons[0]!.props).toEqual({ name: "Ellipsis", size: 16, color: DARK_COLORS.foregroundMuted });

    expect(SortDirectionIcon({ dir: "asc", color: "#aaa" })).toMatchObject({
      type: "Icon",
      props: { name: "ArrowUp", size: 12, color: "#aaa" },
    });
    expect(SortDirectionIcon({ dir: "desc", color: "#aaa" })).toMatchObject({
      type: "Icon",
      props: { name: "ArrowDown", size: 12, color: "#aaa" },
    });
  });

  it("renders SearchIcon and applies desktop hover/focus styles on Button, RowButton, IconButton, and Chip (suppressing when disabled)", async () => {
    const stylesPath = "../client/ui/styles.js";
    const primitivesPath = "../client/ui/primitives.js";
    const { useStyles } = (await import(stylesPath)) as {
      useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const { Button, Chip, IconButton, RowButton, SearchIcon } = (await import(primitivesPath)) as {
      Button: (props: Record<string, unknown>) => ElementNode;
      Chip: (props: Record<string, unknown>) => ElementNode;
      IconButton: (props: Record<string, unknown>) => ElementNode;
      RowButton: (props: Record<string, unknown>) => ElementNode;
      SearchIcon: (props: Record<string, unknown>) => ElementNode;
    };

    expect(SearchIcon({ color: "#999" })).toMatchObject({
      type: "Icon",
      props: { name: "Search", size: 14, color: "#999" },
    });

    const styles = useStyles(THEME, false);
    type StyleFn = (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];

    const btn = Button({ label: "+ New", kind: "primary", onPress: vi.fn(), styles });
    const btnStyle = btn.props!.style as StyleFn;
    expect(btnStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([styles.primary, styles.hovered, styles.focused]),
    );
    expect(btnStyle({ pressed: true, hovered: false, focused: false })).toEqual(
      expect.arrayContaining([styles.primary, styles.pressed]),
    );

    const disabledBtn = Button({ label: "+ New", disabled: true, onPress: vi.fn(), styles });
    const disabledBtnStyle = disabledBtn.props!.style as StyleFn;
    expect(disabledBtnStyle({ pressed: true, hovered: true, focused: true })).not.toContain(styles.hovered);
    expect(disabledBtnStyle({ pressed: true, hovered: true, focused: true })).not.toContain(styles.focused);
    expect(disabledBtnStyle({ pressed: true, hovered: true, focused: true })).toContain(styles.disabled);

    const rowBtn = RowButton({ label: "Open chat", accessibilityLabel: "Open chat", on: true, onPress: vi.fn(), styles });
    const rowBtnStyle = rowBtn.props!.style as StyleFn;
    expect(rowBtnStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([styles.rowButtonOn, styles.hovered, styles.focused]),
    );

    const iconBtn = IconButton({ icon: "RefreshCw", label: "Refresh", onPress: vi.fn(), styles });
    const iconBtnStyle = iconBtn.props!.style as StyleFn;
    expect(iconBtnStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([styles.iconButton, styles.surfaceHovered, styles.focused]),
    );

    const unselectedChip = Chip({ label: "Idle", selected: false, onPress: vi.fn(), styles, theme: THEME });
    expect(unselectedChip.props?.accessibilityState).toEqual({ selected: false, disabled: false });
    expect(unselectedChip.props?.["aria-selected"]).toBe(false);
    const unselectedChipStyle = unselectedChip.props!.style as StyleFn;
    expect(unselectedChipStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([styles.chip, styles.controlHovered, styles.focused]),
    );

    const selectedChip = Chip({ label: "All", selected: true, accessibilityRole: "tab", onPress: vi.fn(), styles, theme: THEME });
    expect(selectedChip.props?.accessibilityRole).toBe("tab");
    expect(selectedChip.props?.accessibilityState).toEqual({ selected: true, disabled: false });
    expect(selectedChip.props?.["aria-selected"]).toBe(true);
    const selectedChipStyle = selectedChip.props!.style as StyleFn;
    expect(selectedChipStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([styles.chipOn, styles.hovered, styles.focused]),
    );
  });

  it("suppresses focus outline after pointer focus / modal dismissal on IconButton, Button, RowButton, and Chip while preserving keyboard :focus-visible", async () => {
    const stylesPath = "../client/ui/styles.js";
    const primitivesPath = "../client/ui/primitives.js";
    const focusPath = "../client/ui/focus-visible.js";
    const { useStyles } = (await import(stylesPath)) as {
      useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
    };
    const { Button, Chip, IconButton, RowButton } = (await import(primitivesPath)) as {
      Button: (props: Record<string, unknown>) => ElementNode;
      Chip: (props: Record<string, unknown>) => ElementNode;
      IconButton: (props: Record<string, unknown>) => ElementNode;
      RowButton: (props: Record<string, unknown>) => ElementNode;
    };
    const { resetInputModalityForTests } = (await import(focusPath)) as {
      resetInputModalityForTests: () => void;
    };

    const styles = useStyles(THEME, false);
    type StyleFn = (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    type FocusFn = (event: unknown) => void;
    type BlurFn = () => void;

    const onFocusChange = vi.fn();
    const controls = [
      IconButton({ icon: "Ellipsis", label: "More for bash", onPress: vi.fn(), onFocusChange, styles }),
      Button({ label: "Copy", onPress: vi.fn(), styles }),
      RowButton({ label: "Terminal", accessibilityLabel: "Terminal", onPress: vi.fn(), styles }),
      Chip({ label: "All", selected: false, onPress: vi.fn(), styles, theme: THEME }),
    ];

    try {
      for (const el of controls) {
        resetInputModalityForTests();
        const styleFn = el.props!.style as StyleFn;
        const onFocus = el.props!.onFocus as FocusFn;
        const onBlur = el.props!.onBlur as BlurFn;

        // Pointer focus (:focus-visible === false) suppresses the green outline ring.
        onFocus({ target: { matches: () => false } });
        expect(styleFn({ pressed: false, hovered: false, focused: true })).not.toContain(styles.focused);

        // Keyboard focus (:focus-visible === true) restores the accessible outline ring.
        onFocus({ target: { matches: () => true } });
        expect(styleFn({ pressed: false, hovered: false, focused: true })).toContain(styles.focused);

        onBlur();
      }
      expect(onFocusChange).toHaveBeenNthCalledWith(1, false);
      expect(onFocusChange).toHaveBeenNthCalledWith(2, true);
      expect(onFocusChange).toHaveBeenNthCalledWith(3, false);
    } finally {
      resetInputModalityForTests();
    }
  });
});
