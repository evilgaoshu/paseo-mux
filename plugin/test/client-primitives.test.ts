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
