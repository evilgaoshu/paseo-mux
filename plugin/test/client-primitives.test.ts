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

describe("Banner action layout", () => {
  it("uses styles.actions so compact banners stack action buttons vertically full-width and wide banners lay them out in a row", async () => {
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

    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const compactStyles = useStyles(THEME, true);
    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
    const wideStyles = useStyles(THEME, false);

    const action = Button({ label: "Retry", onPress: vi.fn(), styles: compactStyles });

    const compactBanner = Banner({
      tone: "danger",
      title: "Couldn't load Mux",
      children: "Connection timed out",
      action,
      styles: compactStyles,
      theme: THEME,
    });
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

    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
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

    // biome-ignore lint/correctness/useHookAtTopLevel: useStyles is invoked directly in unit test outside React.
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
});
