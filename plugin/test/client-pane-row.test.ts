import { beforeEach, describe, expect, it, vi } from "vitest";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";
import { agentLabel } from "../client/helpers.js";
import { rowTexts } from "../client/row.js";
import type { ThemeColors } from "../client/ui/theme-colors.js";
import type { FlatAgent } from "../client/view.js";

type TestTheme = { colors: ThemeColors };
type TestStyles = Record<string, Record<string, unknown>> & { paneMeta: Record<string, unknown>; pressed: { opacity: number } };
type TestNavigation = { openAgent: ReturnType<typeof vi.fn>; openWorkspace: ReturnType<typeof vi.fn> };

let mockOpenAgentState: {
  link: { isPending: boolean; error: unknown };
  open: ReturnType<typeof vi.fn>;
};
let mockOpenTerminalState: {
  isPending: boolean;
  error: unknown;
  mutate: ReturnType<typeof vi.fn>;
};
let mockImportMutationState: {
  isPending: boolean;
  error: unknown;
  mutate: ReturnType<typeof vi.fn>;
};

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
  };
});

// Preserve all React Native layout and Pressable props verbatim on rendered elements.
vi.mock("react-native", () => ({
  Platform: {
    OS: "android",
    select: <T,>(spec: { android?: T; default?: T }) => spec.android ?? spec.default,
  },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ workspaces: { open: vi.fn() } }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => mockImportMutationState,
}));

vi.mock("../client/ui/hooks.js", () => ({
  useOpenAgent: () => mockOpenAgentState,
  useOpenTerminal: () => mockOpenTerminalState,
}));

const Badge = () => null;
const Button = () => null;
const ErrorText = () => null;
const HarnessBadge = () => null;
const IconButton = () => null;
const RowButton = () => null;
const StatusGlyph = () => null;

vi.mock("../client/ui/primitives.js", () => ({
  Badge,
  Button,
  ErrorText,
  HarnessBadge,
  IconButton,
  RowButton,
  StatusGlyph,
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

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style || typeof style !== "object") return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return { ...(style as Record<string, unknown>) };
}

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textContent((node as ElementNode).props?.children);
  }
  return "";
}

const THEME: TestTheme = {
  colors: {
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
  },
};

const NOW = Date.parse("2026-11-12T12:00:00Z");

function makeItem(extra: Partial<OverviewAgent> = {}, tabPanes = 1): FlatAgent {
  return {
    agent: overviewAgentSchema.parse({
      terminalId: "hc:t1",
      paneId: "hc:p1",
      name: null,
      title: "Fix mobile layout",
      kind: "pi",
      harness: "Pi",
      provider: "mux-pi",
      status: "blocked",
      cwd: "/work/repo",
      paseoAgentId: null,
      attachCommand: "hc attach t1",
      attach: { command: "hc", args: ["attach", "t1"] },
      inputReady: true,
      canRestart: true,
      paneNumber: 2,
      ...extra,
    }),
    workspace: { id: "hc:ws:1", number: 1, label: "workspace-with-long-name", cwd: "/work/repo" },
    tab: { id: "hc:tab:1", number: 1, label: "very-long-tab-name" },
    tabPanes,
  };
}

const NAVIGATION: TestNavigation = {
  openAgent: vi.fn(),
  openWorkspace: vi.fn(),
};

async function loadStylesModule() {
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const stylesPath = "../client/ui/styles.js";
  return (await import(stylesPath)) as {
    toneColor: (theme: TestTheme, tone: string) => string;
    useStyles: (theme: TestTheme, compact: boolean) => TestStyles;
  };
}

async function renderPaneRow(opts: {
  item?: FlatAgent;
  place?: string;
  pin?: string;
  times?: string;
  alert?: boolean;
  speech?: string;
  compact?: boolean;
  navigation?: TestNavigation;
} = {}) {
  const item = opts.item ?? makeItem();
  const compact = opts.compact ?? true;
  const { toneColor, useStyles } = await loadStylesModule();
  // biome-ignore lint/correctness/useHookAtTopLevel: the test renders PaneRow by calling it as a plain function, outside React.
  const styles = useStyles(THEME, compact);
  const computed = rowTexts(item, agentLabel(item.agent), NOW, { compact, grouped: true });
  // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves pane-row.tsx at runtime.
  const modPath = "../client/ui/pane-row.js";
  const { PaneRow } = (await import(modPath)) as {
    PaneRow: { type: (props: Record<string, unknown>) => unknown };
  };
  const tree = PaneRow.type({
    item,
    place: opts.place ?? computed.place,
    pin: opts.pin ?? computed.pin,
    times: opts.times ?? computed.times,
    alert: opts.alert ?? computed.alert,
    speech: opts.speech ?? computed.speech,
    first: true,
    compact,
    theme: THEME,
    styles,
    navigation: "navigation" in opts ? opts.navigation : NAVIGATION,
    onChanged: vi.fn(),
    onMore: vi.fn(),
  });
  return { tree, styles, toneColor };
}

function findMetaRow(tree: unknown, styles: TestStyles): ElementNode | undefined {
  return collectElements(tree, (el) => el.type === "View" && el.props?.style === styles.paneMeta)[0];
}

beforeEach(() => {
  mockOpenAgentState = {
    link: { isPending: false, error: null },
    open: vi.fn(),
  };
  mockOpenTerminalState = {
    isPending: false,
    error: null,
    mutate: vi.fn(),
  };
  mockImportMutationState = {
    isPending: false,
    error: null,
    mutate: vi.fn(),
  };
});

describe("PaneRow line 2 truncation protection", () => {
  it("renders place as a truncatable lead node and pin + cache alert tail as independent flexShrink: 0 Text nodes", async () => {
    const cooling = makeItem({
      status: "blocked",
      cache: {
        provider: "anthropic",
        anchorAt: new Date(NOW - 255 * 1000).toISOString(),
        ttlSec: 300,
        ttlKnown: false,
      },
    }, 2);

    const { tree, styles, toneColor } = await renderPaneRow({ item: cooling, compact: true });
    const metaRow = findMetaRow(tree, styles);
    expect(metaRow).toBeDefined();
    expect(flattenStyle(metaRow!.props?.style)).toMatchObject({
      flexDirection: "row",
      alignItems: "center",
      minWidth: 0,
    });

    const texts = collectElements(metaRow, (el) => el.type === "Text");
    const contents = texts.map((el) => textContent(el));
    expect(contents).toEqual(["Blocked · very-long-tab-name", " · ", "pane 2", " · ", "cache 45s⚠ est."]);

    const lead = texts[0]!;
    expect(lead.props?.numberOfLines).toBe(1);
    expect(flattenStyle(lead.props?.style)).toMatchObject({
      flexShrink: 1,
      minWidth: 0,
      color: THEME.colors.foregroundMuted,
    });

    for (const sep of [texts[1]!, texts[3]!]) {
      expect(sep.props?.numberOfLines).toBe(1);
      expect(flattenStyle(sep.props?.style)).toMatchObject({
        flexShrink: 0,
        color: THEME.colors.foregroundMuted,
      });
    }

    const pinNode = texts[2]!;
    expect(pinNode.props?.numberOfLines).toBe(1);
    expect(flattenStyle(pinNode.props?.style)).toMatchObject({
      flexShrink: 0,
      // A user-set pane name can be 200 chars; it is capped so it cannot push the tail off the line.
      maxWidth: "50%",
      color: THEME.colors.foregroundMuted,
    });

    const tailNode = texts[4]!;
    expect(tailNode.props?.numberOfLines).toBe(1);
    expect(flattenStyle(tailNode.props?.style)).toMatchObject({
      flexShrink: 0,
      color: toneColor(THEME, "warning"),
    });
  });

  it("renders Opening chat… and Opening terminal… as independent flexShrink: 0 Text nodes without warning tint", async () => {
    mockOpenAgentState.link.isPending = true;
    const chatRender = await renderPaneRow({
      place: "Blocked · very-long-tab-name",
      pin: "",
      times: "cache 45s⚠ est.",
      alert: true,
      compact: true,
    });
    const chatMeta = findMetaRow(chatRender.tree, chatRender.styles);
    expect(chatMeta).toBeDefined();
    const chatTexts = collectElements(chatMeta, (el) => el.type === "Text");
    expect(chatTexts.map((el) => textContent(el))).toEqual(["Blocked · very-long-tab-name", " · ", "Opening chat…"]);
    expect(flattenStyle(chatTexts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(flattenStyle(chatTexts[2]!.props?.style)).toMatchObject({
      flexShrink: 0,
      color: THEME.colors.foregroundMuted,
    });

    mockOpenAgentState.link.isPending = false;
    mockOpenTerminalState.isPending = true;
    const termRender = await renderPaneRow({
      place: "Idle · one",
      pin: "logs",
      times: "active 2m",
      alert: false,
      compact: true,
    });
    const termMeta = findMetaRow(termRender.tree, termRender.styles);
    const termTexts = collectElements(termMeta, (el) => el.type === "Text");
    expect(termTexts.map((el) => textContent(el))).toEqual(["Idle · one", " · ", "logs", " · ", "Opening terminal…"]);
    expect(flattenStyle(termTexts[4]!.props?.style)).toMatchObject({
      flexShrink: 0,
      color: THEME.colors.foregroundMuted,
    });
  });

  it("omits leading separators when place is empty and omits the metadata row when all parts are empty", async () => {
    const pinOnly = await renderPaneRow({ place: "", pin: "logs", times: "", alert: false, compact: true });
    const pinMeta = findMetaRow(pinOnly.tree, pinOnly.styles);
    expect(pinMeta).toBeDefined();
    const pinTexts = collectElements(pinMeta, (el) => el.type === "Text");
    expect(pinTexts.map((el) => textContent(el))).toEqual(["logs"]);
    expect(flattenStyle(pinTexts[0]!.props?.style)).toMatchObject({ flexShrink: 0 });

    const tailOnly = await renderPaneRow({ place: "", pin: "", times: "active 3m", alert: false, compact: true });
    const tailMeta = findMetaRow(tailOnly.tree, tailOnly.styles);
    expect(tailMeta).toBeDefined();
    const tailTexts = collectElements(tailMeta, (el) => el.type === "Text");
    expect(tailTexts.map((el) => textContent(el))).toEqual(["active 3m"]);
    expect(flattenStyle(tailTexts[0]!.props?.style)).toMatchObject({ flexShrink: 0 });

    const empty = await renderPaneRow({ place: "", pin: "", times: "", alert: false, compact: true });
    expect(findMetaRow(empty.tree, empty.styles)).toBeUndefined();

    const leadAndPinOnly = await renderPaneRow({ place: "Idle · one", pin: "pane 2", times: "", alert: false, compact: true });
    const leadPinTexts = collectElements(findMetaRow(leadAndPinOnly.tree, leadAndPinOnly.styles), (el) => el.type === "Text");
    expect(leadPinTexts.map((el) => textContent(el))).toEqual(["Idle · one", " · ", "pane 2"]);
    expect(flattenStyle(leadPinTexts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(flattenStyle(leadPinTexts[2]!.props?.style)).toMatchObject({ flexShrink: 0 });
  });

  it("prefixes status head into the truncatable lead in wide mode while keeping pin and tail protected", async () => {
    const { tree, styles } = await renderPaneRow({
      place: "very-long-tab-name",
      pin: "pane 2",
      times: "active 3m ago",
      alert: false,
      compact: false,
    });
    const metaRow = findMetaRow(tree, styles);
    expect(metaRow).toBeDefined();
    const texts = collectElements(metaRow, (el) => el.type === "Text");
    expect(texts.map((el) => textContent(el))).toEqual(["Blocked · very-long-tab-name", " · ", "pane 2", " · ", "active 3m ago"]);
    expect(flattenStyle(texts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(flattenStyle(texts[2]!.props?.style)).toMatchObject({ flexShrink: 0 });
    expect(flattenStyle(texts[4]!.props?.style)).toMatchObject({ flexShrink: 0 });
  });
});

describe("PaneRow Pressable pressed state", () => {
  it("applies styles.pressed when pressed on an actionable row and not when unpressed", async () => {
    const { tree, styles } = await renderPaneRow({ compact: true });
    const pressables = collectElements(tree, (el) => el.type === "Pressable");
    expect(pressables).toHaveLength(1);

    const pressable = pressables[0]!;
    expect(pressable.props?.disabled).toBe(false);
    expect(pressable.props?.accessibilityRole).toBe("button");
    expect(pressable.props?.accessibilityState).toEqual({ busy: false, disabled: false });
    expect(typeof pressable.props?.style).toBe("function");

    const styleFn = pressable.props?.style as (state: { pressed: boolean }) => unknown;
    const unpressed = flattenStyle(styleFn({ pressed: false }));
    const pressed = flattenStyle(styleFn({ pressed: true }));

    expect(unpressed).toMatchObject({ flexDirection: "row", flex: 1, minWidth: 0, gap: 10 });
    expect(unpressed.opacity).toBeUndefined();
    expect(pressed).toMatchObject({ flexDirection: "row", flex: 1, minWidth: 0, gap: 10, opacity: styles.pressed.opacity });
  });

  it("suppresses pressed state when busy or when the row has no primary action", async () => {
    mockOpenAgentState.link.isPending = true;
    const busyRender = await renderPaneRow({ compact: true });
    const busyPressable = collectElements(busyRender.tree, (el) => el.type === "Pressable")[0]!;
    expect(busyPressable.props?.disabled).toBe(true);
    expect(busyPressable.props?.accessibilityState).toEqual({ busy: true, disabled: true });
    const busyStyleFn = busyPressable.props?.style as (state: { pressed: boolean }) => unknown;
    expect(flattenStyle(busyStyleFn({ pressed: true })).opacity).toBeUndefined();

    mockOpenAgentState.link.isPending = false;
    const nonNavRender = await renderPaneRow({ compact: true, navigation: undefined });
    const nonNavPressable = collectElements(nonNavRender.tree, (el) => el.type === "Pressable")[0]!;
    expect(nonNavPressable.props?.disabled).toBe(true);
    expect(nonNavPressable.props?.accessibilityRole).toBe("text");
    expect(nonNavPressable.props?.accessibilityState).toBeUndefined();
    const nonNavStyleFn = nonNavPressable.props?.style as (state: { pressed: boolean }) => unknown;
    expect(flattenStyle(nonNavStyleFn({ pressed: true })).opacity).toBeUndefined();
  });
});

describe("PaneRow finished-unseen indicator", () => {
  it("renders mux-unseen-dot immediately before the title and shows Finished in wide line 2 when idle/done and unseen", async () => {
    for (const status of ["idle", "done"] as const) {
      const { tree, styles, toneColor } = await renderPaneRow({
        item: makeItem({ status, finishedUnseen: true }),
        compact: false,
      });
      const dots = collectElements(tree, (el) => el.props?.testID === "mux-unseen-dot");
      expect(dots).toHaveLength(1);
      expect(dots[0]!.props?.accessibilityElementsHidden).toBe(true);
      expect(dots[0]!.props?.importantForAccessibility).toBe("no");
      expect(flattenStyle(dots[0]!.props?.style)).toMatchObject({
        width: 8,
        height: 8,
        backgroundColor: toneColor(THEME, "success"),
        flexShrink: 0,
      });

      const titleRow = collectElements(
        tree,
        (el) => el.type === "View" && el.props?.style === styles.row && Array.isArray(el.props?.children) && collectElements(el, (c) => c.props?.testID === "mux-unseen-dot").length === 1,
      )[0];
      expect(titleRow).toBeDefined();
      const visibleChildren = (titleRow!.props!.children as unknown[]).filter(Boolean) as ElementNode[];
      expect(visibleChildren[0]!.props?.testID).toBe("mux-unseen-dot");
      expect(visibleChildren[1]!.type).toBe("Text");
      expect(textContent(visibleChildren[1])).toBe("Fix mobile layout");

      const metaRow = findMetaRow(tree, styles);
      const texts = collectElements(metaRow, (el) => el.type === "Text");
      expect(textContent(texts[0])).toBe("Finished · very-long-tab-name");
    }
  });

  it("omits mux-unseen-dot when seen, working, blocked, unknown, or plain", async () => {
    const cases: Array<Partial<OverviewAgent>> = [
      { status: "idle", finishedUnseen: false },
      { status: "done", finishedUnseen: false },
      { status: "working", finishedUnseen: true },
      { status: "blocked", finishedUnseen: true },
      { status: "unknown", finishedUnseen: true },
      { status: "idle", plain: true, finishedUnseen: true, kind: null, harness: null, provider: null, program: "zsh", isShell: true },
    ];
    for (const extra of cases) {
      const { tree } = await renderPaneRow({ item: makeItem(extra), compact: false });
      expect(collectElements(tree, (el) => el.props?.testID === "mux-unseen-dot")).toEqual([]);
    }
  });
});
