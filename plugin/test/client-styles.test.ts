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
    monoFontFamily: () => string;
    useStyles: (theme: typeof THEME, compact: boolean) => Record<string, Record<string, unknown>>;
  };
}

async function loadPrimitives() {
  const primitivesPath = "../client/ui/primitives.js";
  return (await import(primitivesPath)) as {
    Chip: (props: Record<string, unknown>) => ElementNode;
    IconButton: (props: Record<string, unknown>) => ElementNode;
  };
}

beforeEach(() => {
  mockPlatform.OS = "ios";
});

describe("client styles & primitives (Issue #21 P3)", () => {
  it("uses Menlo monospace font on iOS and monospace on Android and Web", async () => {
    const { monoFontFamily, useStyles } = await loadStyles();

    mockPlatform.OS = "ios";
    expect(monoFontFamily()).toBe("Menlo");
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    expect(useStyles(THEME, true).mono.fontFamily).toBe("Menlo");

    mockPlatform.OS = "android";
    expect(monoFontFamily()).toBe("monospace");
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    expect(useStyles(THEME, true).mono.fontFamily).toBe("monospace");

    mockPlatform.OS = "web";
    expect(monoFontFamily()).toBe("monospace");
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    expect(useStyles(THEME, false).mono.fontFamily).toBe("monospace");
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
      glyph: "×",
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
});
