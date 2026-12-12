import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import type { DecisionRowData } from "../shared/decision.js";
import {
  COLLAPSED_OPTION_LINES,
  COLLAPSED_TITLE_LINES,
  decisionColors,
  decisionPresentation,
  formatDecisionTime,
  isLongDecisionContent,
  isLongDecisionOption,
  isLongDecisionTitle,
} from "../client/decision.js";
import { contrastRatio, derivePalette, type ThemeColors } from "../client/ui/theme-colors.js";

// Controllable hook state so we can render DecisionRow and exercise tap-to-expand without a DOM.
let stateSlots: unknown[] = [];
let stateCursor = 0;

function resetHooks(): void {
  stateSlots = [];
  stateCursor = 0;
}

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        stateSlots[idx] = typeof next === "function" ? (next as (prev: T) => T)(stateSlots[idx] as T) : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useMemo: <T,>(fn: () => T) => fn(),
  };
});

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
}));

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

function textContent(el: ElementNode): string {
  const children = el.props?.children;
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.filter((c) => typeof c === "string" || typeof c === "number").join("");
  return "";
}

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

const LIGHT_COLORS: ThemeColors = {
  surface0: "#ffffff",
  surface1: "#fafafa",
  surface2: "#f4f4f5",
  border: "#e4e4e7",
  foreground: "#1a1a1e",
  foregroundMuted: "#71717a",
  accent: "#20744A",
  accentForeground: "#ffffff",
  statusSuccess: "#3e704a",
  statusWarning: "#7b5d39",
  statusDanger: "#9d433b",
};

const darkTheme = { colors: DARK_COLORS } as unknown as PluginTheme;
const lightTheme = { colors: LIGHT_COLORS } as unknown as PluginTheme;

const NOW = Date.parse("2026-11-12T15:00:00.000Z");

describe("decision presentation helpers", () => {
  it("maps every outcome to a semantic tone and Lucide icon name", () => {
    expect(decisionPresentation("approved")).toEqual({ tone: "success", icon: "CircleCheck" });
    expect(decisionPresentation("answered")).toEqual({ tone: "success", icon: "CircleCheck" });
    expect(decisionPresentation("denied")).toEqual({ tone: "danger", icon: "CircleX" });
    expect(decisionPresentation("cancelled")).toEqual({ tone: "danger", icon: "CircleX" });
    expect(decisionPresentation("timed_out")).toEqual({ tone: "warning", icon: "CircleAlert" });
    expect(decisionPresentation("withdrawn")).toEqual({ tone: "warning", icon: "CircleAlert" });
    expect(decisionPresentation("chat")).toEqual({ tone: "muted", icon: "CornerDownLeft" });
  });

  it("derives distinct, WCAG AA readable semantic colors for light and dark themes", () => {
    for (const colors of [DARK_COLORS, LIGHT_COLORS]) {
      const palette = derivePalette(colors);
      const approved = decisionColors(colors, palette, "success");
      const denied = decisionColors(colors, palette, "danger");
      const warn = decisionColors(colors, palette, "warning");
      const muted = decisionColors(colors, palette, "muted");

      expect(approved.border).toBe(palette.statusSuccess);
      expect(denied.border).toBe(palette.statusDanger);
      expect(warn.border).toBe(palette.statusWarning);
      expect(muted.border).toBe(colors.border);
      expect(muted.text).toBe(colors.foreground);

      expect(new Set([approved.border, denied.border, warn.border, muted.border]).size).toBe(4);
      for (const tone of [approved, denied, warn]) {
        expect(contrastRatio(tone.text, colors.surface0)!).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("formats decision time from data.at, falls back to item timestamp, and never throws on hostile dates", () => {
    expect(formatDecisionTime("2026-11-12T13:10:00.000Z", new Date(NOW), NOW, "UTC")).toBe("13:10");
    expect(formatDecisionTime("2026-11-11T13:10:00.000Z", new Date(NOW), NOW, "UTC")).toBe("11 Nov 13:10");
    expect(formatDecisionTime("not-a-date", new Date("2026-11-12T09:05:00.000Z"), NOW, "UTC")).toBe("09:05");
    expect(formatDecisionTime("", null, NOW, "UTC")).toBeNull();
    expect(() => formatDecisionTime("+275760-09-13T00:00:00.000Z", new Date(Number.NaN), NOW, "UTC")).not.toThrow();
    expect(formatDecisionTime("+275760-09-14T00:00:00.000Z", new Date(Number.NaN), NOW, "UTC")).toBeNull();
  });

  it("detects long or multi-line titles beyond the collapsed line limit", () => {
    expect(isLongDecisionTitle("Allow tool: bash")).toBe(false);
    expect(isLongDecisionTitle("a\nb\nc\nd")).toBe(false);
    expect(isLongDecisionTitle("a\nb\nc\nd\ne")).toBe(true);
    expect(isLongDecisionTitle("x".repeat(141))).toBe(true);
  });

  it("detects long or multi-line decision options and combined decision content", () => {
    expect(isLongDecisionOption(null)).toBe(false);
    expect(isLongDecisionOption("Yes (Allow once)")).toBe(false);
    expect(isLongDecisionOption("line1\nline2")).toBe(false);
    expect(isLongDecisionOption("line1\nline2\nline3")).toBe(true);
    expect(isLongDecisionOption("x".repeat(81))).toBe(true);
    expect(isLongDecisionContent("Short title", "Short option")).toBe(false);
    expect(isLongDecisionContent("Short title", "x".repeat(81))).toBe(true);
    expect(isLongDecisionContent("x".repeat(141), "Short option")).toBe(true);
  });
});

describe("DecisionRow component", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetHooks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function renderDecisionRow(
    data: DecisionRowData,
    opts: { theme?: PluginTheme; timestamp?: Date } = {},
  ): Promise<ElementNode> {
    stateCursor = 0;
    const modPath = "../client/decision-row.js";
    const { DecisionRow } = (await import(modPath)) as {
      DecisionRow: (props: Record<string, unknown>) => {
        type: { $$typeof?: symbol; type: (props: Record<string, unknown>) => ElementNode };
        props: Record<string, unknown>;
      };
    };
    const wrapped = DecisionRow({
      agentId: "agent-1",
      item: { type: "plugin", kind: "mux-decision", version: 1, data },
      theme: opts.theme ?? darkTheme,
      timestamp: opts.timestamp ?? new Date(NOW),
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "ios" },
    });
    return wrapped.type.type(wrapped.props);
  }

  it("exports DecisionRow as a plain function wrapping a React.memo child and enforces a >= 44pt minimum touch target", async () => {
    const modPath = "../client/decision-row.js";
    const { DecisionRow } = (await import(modPath)) as {
      DecisionRow: (props: Record<string, unknown>) => { type: { $$typeof?: symbol } };
    };
    // Paseo's client loader checks `typeof Component === "function"` and rejects React.memo objects directly.
    expect(typeof DecisionRow).toBe("function");

    const wrapped = DecisionRow({
      agentId: "agent-1",
      item: {
        type: "plugin",
        kind: "mux-decision",
        version: 1,
        data: { kind: "tool", outcome: "approved", source: "paseo", title: "", at: "2026-11-12T13:10:00.000Z" },
      },
      theme: darkTheme,
      timestamp: new Date(NOW),
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "ios" },
    });
    expect(wrapped.type.$$typeof).toBe(Symbol.for("react.memo"));

    const singleLine = await renderDecisionRow({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "",
      at: "2026-11-12T13:10:00.000Z",
    });
    // Short/empty content renders as a non-button View with the same 44pt minimum height.
    expect(singleLine.type).toBe("View");
    expect(singleLine.props?.style).toMatchObject({ minHeight: 44, justifyContent: "center" });
    expect(singleLine.props?.accessibilityRole).toBeUndefined();
    expect(singleLine.props?.accessibilityHint).toBeUndefined();
    expect(singleLine.props?.accessibilityState).toBeUndefined();

    resetHooks();
    const longLine = await renderDecisionRow({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "x".repeat(141),
      at: "2026-11-12T13:10:00.000Z",
    });
    expect(longLine.type).toBe("Pressable");
    const longStyles = (longLine.props!.style as (s: { pressed: boolean }) => Array<Record<string, unknown>>)({ pressed: false });
    expect(longStyles[0]).toMatchObject({ minHeight: 44, justifyContent: "center" });
  });

  it("applies semantic palette colors, Lucide outcome icon, and formatted data.at time per outcome", async () => {
    const palette = derivePalette(DARK_COLORS);
    const base = { kind: "tool" as const, source: "paseo" as const, title: "Allow tool: bash", at: "2026-11-12T13:10:00.000Z" };

    const approvedTree = await renderDecisionRow({ ...base, outcome: "approved" });
    expect(approvedTree.type).toBe("View");
    expect(approvedTree.props?.style).toMatchObject({ borderLeftColor: palette.statusSuccess, borderLeftWidth: 3 });
    const approvedIcons = collectElements(approvedTree, (el) => el.type === "Icon");
    expect(approvedIcons).toHaveLength(1);
    expect(approvedIcons[0]!.props).toEqual({ name: "CircleCheck", size: 14, color: palette.statusSuccess });
    const approvedIconWrappers = collectElements(
      approvedTree,
      (el) => el.type === "View" && collectElements(el.props?.children, (c) => c.type === "Icon").length === 1 && el.props?.accessibilityElementsHidden === true,
    );
    expect(approvedIconWrappers).toHaveLength(1);
    expect(approvedIconWrappers[0]!.props).toMatchObject({
      accessibilityElementsHidden: true,
      importantForAccessibility: "no",
    });
    const approvedTexts = collectElements(approvedTree, (el) => el.type === "Text");
    expect(approvedTexts.map(textContent)).toContain("Approved in Paseo");
    const approvedTitle = approvedTexts.find((el) => textContent(el) === "Allow tool: bash")!;
    expect(approvedTitle).toBeDefined();
    // Short content is unclamped and directly selectable without requiring an expand tap.
    expect(approvedTitle.props?.numberOfLines).toBeUndefined();
    expect(approvedTitle.props?.selectable).toBe(true);
    // A formatted clock time (HH:mm or date + HH:mm depending on local TZ) is rendered.
    const timeText = formatDecisionTime(base.at, new Date(NOW), NOW)!;
    expect(approvedTexts.map(textContent)).toContain(timeText);
    // Short title omits "Show more".
    expect(approvedTexts.map(textContent)).not.toContain("Show more");

    resetHooks();
    const deniedTree = await renderDecisionRow({ ...base, outcome: "denied" });
    expect(deniedTree.type).toBe("View");
    expect(deniedTree.props?.style).toMatchObject({ borderLeftColor: palette.statusDanger });
    expect(collectElements(deniedTree, (el) => el.type === "Icon")[0]!.props).toEqual({
      name: "CircleX",
      size: 14,
      color: palette.statusDanger,
    });

    resetHooks();
    const withdrawnTree = await renderDecisionRow({
      ...base,
      outcome: "withdrawn",
      source: "system",
      note: "Card withdrawn: dialog changed",
    });
    expect(withdrawnTree.type).toBe("View");
    expect(withdrawnTree.props?.style).toMatchObject({ borderLeftColor: palette.statusWarning });
    expect(collectElements(withdrawnTree, (el) => el.type === "Icon")[0]!.props).toEqual({
      name: "CircleAlert",
      size: 14,
      color: palette.statusWarning,
    });
    const withdrawnTexts = collectElements(withdrawnTree, (el) => el.type === "Text").map(textContent);
    // Withdrawn note is already shown in the summary; must not be duplicated below.
    expect(withdrawnTexts.filter((t) => t === "Card withdrawn: dialog changed")).toHaveLength(1);

    resetHooks();
    const chatTree = await renderDecisionRow({ ...base, kind: "question", outcome: "chat" }, { theme: lightTheme });
    expect(chatTree.type).toBe("View");
    expect(chatTree.props?.style).toMatchObject({ borderLeftColor: LIGHT_COLORS.border });
    expect(collectElements(chatTree, (el) => el.type === "Icon")[0]!.props).toEqual({
      name: "CornerDownLeft",
      size: 14,
      color: LIGHT_COLORS.foregroundMuted,
    });
  });

  it("relaxes numberOfLines to 4 when collapsed and toggles full selectable content on press", async () => {
    const longTitle = "Run command:\nline 2\nline 3\nline 4\nline 5\nline 6";
    const data: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "terminal",
      title: longTitle,
      at: "2026-11-12T13:10:00.000Z",
    };

    const collapsed = await renderDecisionRow(data);
    expect(collapsed.type).toBe("Pressable");
    expect(collapsed.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityState: { expanded: false },
      "aria-expanded": false,
    });
    const collapsedTexts = collectElements(collapsed, (el) => el.type === "Text");
    const collapsedTitle = collapsedTexts.find((el) => textContent(el) === longTitle)!;
    expect(collapsedTitle.props?.numberOfLines).toBe(COLLAPSED_TITLE_LINES);
    expect(collapsedTitle.props?.selectable).toBe(false);
    expect(collapsedTexts.map(textContent)).toContain("Show more");

    // Tap the row to expand.
    (collapsed.props!.onPress as () => void)();
    const expanded = await renderDecisionRow(data);
    expect(expanded.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityState: { expanded: true },
      "aria-expanded": true,
    });
    const expandedTexts = collectElements(expanded, (el) => el.type === "Text");
    const expandedTitle = expandedTexts.find((el) => textContent(el) === longTitle)!;
    expect(expandedTitle.props?.numberOfLines).toBeUndefined();
    expect(expandedTitle.props?.selectable).toBe(true);
    expect(expandedTexts.map(textContent)).toContain("Show less");

    // Tap again to collapse.
    (expanded.props!.onPress as () => void)();
    const collapsedAgain = await renderDecisionRow(data);
    const collapsedAgainTitle = collectElements(collapsedAgain, (el) => el.type === "Text").find((el) => textContent(el) === longTitle)!;
    expect(collapsedAgainTitle.props?.numberOfLines).toBe(COLLAPSED_TITLE_LINES);
  });

  it("falls back to item timestamp when data.at is invalid and renders non-withdrawn notes", async () => {
    const fallbackTs = new Date("2026-11-12T09:05:00.000Z");
    const data: DecisionRowData = {
      kind: "tool",
      outcome: "timed_out",
      source: "system",
      title: "Allow tool: edit",
      agentLabel: "Claude Code",
      note: "Auto-selected default",
      at: "invalid-iso",
    };
    const tree = await renderDecisionRow(data, { timestamp: fallbackTs });
    const textNodes = collectElements(tree, (el) => el.type === "Text");
    const texts = textNodes.map(textContent);
    expect(texts).toContain(formatDecisionTime(null, fallbackTs, NOW)!);
    const noteNode = textNodes.find((el) => textContent(el) === "Auto-selected default")!;
    expect(noteNode).toBeDefined();
    expect(noteNode.props?.selectable).toBe(true);
  });

  it("renders optionLabel and optionScope cleanly, keeps short rows non-interactive & directly selectable, and includes them in accessibilityLabel", async () => {
    const base: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Claude Code: Do you want to proceed?",
      at: "2026-11-12T13:10:00.000Z",
    };

    const withoutOption = await renderDecisionRow(base);
    expect(withoutOption.type).toBe("View");
    expect(withoutOption.props?.accessibilityRole).toBeUndefined();
    expect(withoutOption.props?.accessibilityHint).toBeUndefined();
    expect(withoutOption.props?.accessibilityState).toBeUndefined();
    const withoutTexts = collectElements(withoutOption, (el) => el.type === "Text").map(textContent);
    expect(withoutTexts).not.toContain("Show more");
    expect(String(withoutOption.props?.accessibilityLabel)).not.toContain("Allow once");

    resetHooks();
    const withBoth = await renderDecisionRow({
      ...base,
      optionLabel: "Yes, proceed (y)",
      optionScope: "once",
    });
    expect(withBoth.type).toBe("View");
    expect(withBoth.props?.accessibilityRole).toBeUndefined();
    expect(withBoth.props?.accessibilityHint).toBeUndefined();
    expect(withBoth.props?.accessibilityState).toBeUndefined();
    const withBothTexts = collectElements(withBoth, (el) => el.type === "Text");
    const optionNode = withBothTexts.find((el) => textContent(el) === "Yes, proceed (y) (Allow once)");
    expect(optionNode).toBeDefined();
    expect(optionNode!.props?.numberOfLines).toBeUndefined();
    expect(optionNode!.props?.selectable).toBe(true);
    expect(withBothTexts.map(textContent)).not.toContain("Show more");
    expect(String(withBoth.props?.accessibilityLabel)).toContain("Yes, proceed (y) (Allow once)");
    // Exactly one extra Text node compared to absent optionLabel/optionScope.
    expect(withBothTexts.length).toBe(withoutTexts.length + 1);

    resetHooks();
    const scopeOnly = await renderDecisionRow({
      ...base,
      outcome: "denied",
      optionScope: "deny",
    });
    expect(collectElements(scopeOnly, (el) => el.type === "Text").map(textContent)).toContain("Deny");
    expect(String(scopeOnly.props?.accessibilityLabel)).toContain("Deny");
  });

  it("collapses long option labels to COLLAPSED_OPTION_LINES and toggles full selectable content on press", async () => {
    const longOption = "Yes, and don't ask again for `npm run build --workspace=packages/core --verbose --strict` in this repo";
    const expectedOptionText = `${longOption} (Persistent)`;
    const data: DecisionRowData = {
      kind: "tool",
      outcome: "approved",
      source: "terminal",
      title: "Codex: Would you like to run the following command?",
      optionLabel: longOption,
      optionScope: "persistent",
      at: "2026-11-12T13:10:00.000Z",
    };

    const collapsed = await renderDecisionRow(data);
    const collapsedTexts = collectElements(collapsed, (el) => el.type === "Text");
    const collapsedOption = collapsedTexts.find((el) => textContent(el) === expectedOptionText)!;
    expect(collapsedOption).toBeDefined();
    expect(collapsedOption.props?.numberOfLines).toBe(COLLAPSED_OPTION_LINES);
    expect(collapsedOption.props?.selectable).toBe(false);
    expect(collapsedTexts.map(textContent)).toContain("Show more");
    expect(String(collapsed.props?.accessibilityLabel)).toContain(expectedOptionText);

    (collapsed.props!.onPress as () => void)();
    const expanded = await renderDecisionRow(data);
    const expandedTexts = collectElements(expanded, (el) => el.type === "Text");
    const expandedOption = expandedTexts.find((el) => textContent(el) === expectedOptionText)!;
    expect(expandedOption.props?.numberOfLines).toBeUndefined();
    expect(expandedOption.props?.selectable).toBe(true);
    expect(expandedTexts.map(textContent)).toContain("Show less");

    (expanded.props!.onPress as () => void)();
    const collapsedAgain = await renderDecisionRow(data);
    const collapsedAgainOption = collectElements(collapsedAgain, (el) => el.type === "Text").find(
      (el) => textContent(el) === expectedOptionText,
    )!;
    expect(collapsedAgainOption.props?.numberOfLines).toBe(COLLAPSED_OPTION_LINES);
  });

  it("applies desktop hover highlight and keyboard focus ring alongside pressed feedback on expandable rows", async () => {
    const darkPalette = derivePalette(DARK_COLORS);
    const row = await renderDecisionRow({
      kind: "tool",
      outcome: "approved",
      source: "paseo",
      title: "Run command:\nline 2\nline 3\nline 4\nline 5",
      at: "2026-11-12T13:10:00.000Z",
    });
    expect(row.type).toBe("Pressable");
    expect(row.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityHint: "Expand full approval details",
      accessibilityState: { expanded: false },
    });
    const styleFn = row.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    const flatten = (entries: unknown[]) =>
      Object.assign({}, ...entries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object"));

    const idle = flatten(styleFn({ pressed: false, hovered: false, focused: false }));
    expect(idle.backgroundColor).toBeUndefined();
    expect(idle.outlineWidth).toBeUndefined();

    const hovered = flatten(styleFn({ pressed: false, hovered: true, focused: false }));
    expect(hovered).toMatchObject({ backgroundColor: darkPalette.hoverSurface });

    const focused = flatten(styleFn({ pressed: false, hovered: false, focused: true }));
    expect(focused).toMatchObject({
      outlineWidth: 2,
      outlineStyle: "solid",
      outlineColor: darkPalette.borderFocus,
      outlineOffset: -2,
    });

    const pressed = flatten(styleFn({ pressed: true, hovered: true, focused: false }));
    expect(pressed).toMatchObject({ opacity: 0.8 });
    expect(pressed.backgroundColor).toBeUndefined();
  });
});
