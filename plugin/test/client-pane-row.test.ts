import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteHostConnectionStatus } from "../client/helpers.js";
import type { RemoteHostTargetState } from "../client/helpers-row-actions.js";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";
import type { ThemeColors } from "../client/ui/theme-colors.js";
import type { FlatAgent } from "../client/view.js";
import { boundChats } from "./remote-fixtures.js";

type TestRemoteMachineStatus =
  | { readonly kind: "ready"; readonly serverId: string; readonly hostLabel: string; readonly target: RemoteHostTargetState & { readonly serverId: string } }
  | { readonly kind: "loading"; readonly serverId: string; readonly hostLabel: string }
  | { readonly kind: "offline"; readonly serverId: string; readonly hostLabel: string; readonly connectionStatus: RemoteHostConnectionStatus }
  | { readonly kind: "missing-plugin"; readonly serverId: string; readonly hostLabel: string }
  | { readonly kind: "no-backend"; readonly serverId: string; readonly hostLabel: string; readonly reason: string | null }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unmatched" }
  | { readonly kind: "query-error"; readonly serverId: string; readonly hostLabel: string; readonly error: string };

interface TestRemoteHostsState {
  readonly supported: boolean;
  readonly currentServerId: string | null;
  readonly byMachine: ReadonlyMap<string, TestRemoteMachineStatus>;
  readonly refreshRemote: (serverId?: string) => void;
  readonly markMissingPlugin: (serverId: string) => void;
  readonly recordOptimisticBind: (serverId: string, localTerminalId: string, remoteAgentId: string, harness: string) => void;
}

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

let stateSlots: unknown[] = [];
let stateCursor = 0;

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
  Icon: "Icon",
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => mockImportMutationState,
}));

const useTickMock = vi.fn((_intervalMs: number | null) => 0);
const useOpenAgentSpy = vi.fn((..._args: unknown[]) => mockOpenAgentState);
let mockOpenAgentInFlight = false;
const useOpenAgentInFlightSpy = vi.fn((_terminalId: string) => mockOpenAgentInFlight);

vi.mock("../client/ui/hooks.js", () => ({
  useOpenAgent: (...args: unknown[]) => useOpenAgentSpy(...args),
  useOpenAgentInFlight: (terminalId: string) => useOpenAgentInFlightSpy(terminalId),
  useOpenTerminal: () => mockOpenTerminalState,
  useTick: (intervalMs: number | null) => useTickMock(intervalMs),
}));

const BackendIcon = () => null;
const Badge = () => null;
const Button = () => null;
const ErrorText = () => null;
const HarnessBadge = () => null;
const IconButton = () => null;
const RowButton = () => null;
const StatusGlyph = () => null;

vi.mock("../client/ui/primitives.js", () => ({
  BackendIcon,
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
  skewMs?: number;
  showRowHost?: boolean;
  showRowProject?: boolean;
  showRowBackend?: boolean;
  hideRowHarness?: boolean;
  hideRowExperimental?: boolean;
  canEnablePiInput?: boolean;
  summaryRow?: unknown;
  remoteHosts?: TestRemoteHostsState | null;
  compact?: boolean;
  navigation?: TestNavigation;
  onMore?: ReturnType<typeof vi.fn>;
} = {}) {
  const item = opts.item ?? makeItem();
  const compact = opts.compact ?? true;
  const { toneColor, useStyles } = await loadStylesModule();
  // biome-ignore lint/correctness/useHookAtTopLevel: the test renders PaneRow by calling it as a plain function, outside React.
  const styles = useStyles(THEME, compact);
  // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves pane-row.tsx at runtime.
  const modPath = "../client/ui/pane-row.js";
  const { PaneRow, PaneRowContent } = (await import(modPath)) as {
    PaneRow: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
    PaneRowContent: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
  };
  stateCursor = 0;
  const onMore = opts.onMore ?? vi.fn();
  const tree = PaneRow.type({
    item,
    skewMs: opts.skewMs ?? 0,
    first: true,
    showRowHost: opts.showRowHost ?? false,
    showRowProject: opts.showRowProject ?? false,
    showRowBackend: opts.showRowBackend ?? false,
    hideRowHarness: opts.hideRowHarness ?? false,
    hideRowExperimental: opts.hideRowExperimental ?? false,
    canEnablePiInput: opts.canEnablePiInput ?? false,
    ...("summaryRow" in opts ? { summaryRow: opts.summaryRow } : {}),
    ...("remoteHosts" in opts ? { remoteHosts: opts.remoteHosts } : {}),
    compact,
    theme: THEME,
    styles,
    navigation: "navigation" in opts ? opts.navigation : NAVIGATION,
    onChanged: vi.fn(),
    onMore,
  });
  const contentNode = collectElements(tree, (el) => el.type === PaneRowContent)[0];
  const metaTree = contentNode?.props ? PaneRowContent.type(contentNode.props) : null;
  return { tree, metaTree, contentNode, PaneRowContent, styles, toneColor, onMore };
}

function findMetaRow(metaTree: unknown, styles: TestStyles): ElementNode | undefined {
  return collectElements(metaTree, (el) => el.type === "View" && el.props?.style === styles.paneMeta)[0];
}

beforeEach(() => {
  stateSlots = [];
  stateCursor = 0;
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  useTickMock.mockClear();
  useOpenAgentSpy.mockClear();
  useOpenAgentInFlightSpy.mockClear();
  mockOpenAgentInFlight = false;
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

afterEach(() => {
  vi.useRealTimers();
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

    const { metaTree, styles, toneColor } = await renderPaneRow({ item: cooling, compact: true });
    expect(useTickMock).toHaveBeenCalledWith(1000);
    const metaRow = findMetaRow(metaTree, styles);
    expect(metaRow).toBeDefined();
    expect(flattenStyle(metaRow!.props?.style)).toMatchObject({
      flexDirection: "row",
      alignItems: "center",
      minWidth: 0,
    });

    const texts = collectElements(metaRow, (el) => el.type === "Text");
    const contents = texts.map((el) => textContent(el));
    expect(contents).toEqual(["Blocked · very-long-tab-name", "\u00A0·\u00A0", "pane 2", "\u00A0·\u00A0", "cache 45s⚠\uFE0E est."]);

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
    const cooling = makeItem({
      status: "blocked",
      cache: {
        provider: "anthropic",
        anchorAt: new Date(NOW - 255 * 1000).toISOString(),
        ttlSec: 300,
        ttlKnown: false,
      },
    });
    const chatRender = await renderPaneRow({ item: cooling, compact: true });
    // While pending, leaf clock pauses (null interval).
    expect(useTickMock).toHaveBeenCalledWith(null);
    const chatMeta = findMetaRow(chatRender.metaTree, chatRender.styles);
    expect(chatMeta).toBeDefined();
    const chatTexts = collectElements(chatMeta, (el) => el.type === "Text");
    expect(chatTexts.map((el) => textContent(el))).toEqual(["Blocked · very-long-tab-name", "\u00A0·\u00A0", "Opening chat…"]);
    expect(flattenStyle(chatTexts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(flattenStyle(chatTexts[2]!.props?.style)).toMatchObject({
      flexShrink: 0,
      color: THEME.colors.foregroundMuted,
    });

    mockOpenAgentState.link.isPending = false;
    mockOpenTerminalState.isPending = true;
    const namedItem: FlatAgent = {
      ...makeItem({ status: "idle", paneLabel: "logs", lastActivityAt: new Date(NOW - 120_000).toISOString() }),
      tab: { id: "hc:tab:1", number: 1, label: "one" },
    };
    const termRender = await renderPaneRow({ item: namedItem, compact: true });
    const termMeta = findMetaRow(termRender.metaTree, termRender.styles);
    const termTexts = collectElements(termMeta, (el) => el.type === "Text");
    expect(termTexts.map((el) => textContent(el))).toEqual(["Idle · one", "\u00A0·\u00A0", "logs", "\u00A0·\u00A0", "Opening terminal…"]);
    expect(flattenStyle(termTexts[4]!.props?.style)).toMatchObject({
      flexShrink: 0,
      color: THEME.colors.foregroundMuted,
    });
  });

  it("omits leading separators when place is empty and omits the metadata row when all parts are empty", async () => {
    // Plain shell whose tab repeats its program name -> empty place, empty head, no times -> no metadata row.
    const plainEmpty: FlatAgent = {
      ...makeItem({ plain: true, isShell: true, program: "zsh", title: "zsh", kind: null, harness: null, provider: null, status: "unknown" }),
      tab: { id: "hc:tab:1", number: 1, label: "zsh" },
    };
    const empty = await renderPaneRow({ item: plainEmpty, compact: false });
    expect(useTickMock).toHaveBeenCalledWith(null);
    expect(findMetaRow(empty.metaTree, empty.styles)).toBeUndefined();

    const pinOnly = await renderPaneRow({
      item: { ...plainEmpty, agent: { ...plainEmpty.agent, paneLabel: "logs" } },
      compact: false,
    });
    const pinMeta = findMetaRow(pinOnly.metaTree, pinOnly.styles);
    expect(pinMeta).toBeDefined();
    const pinTexts = collectElements(pinMeta, (el) => el.type === "Text");
    expect(pinTexts.map((el) => textContent(el))).toEqual(["logs"]);
    expect(flattenStyle(pinTexts[0]!.props?.style)).toMatchObject({ flexShrink: 0 });

    const tailOnly = await renderPaneRow({
      item: { ...plainEmpty, agent: { ...plainEmpty.agent, lastActivityAt: new Date(NOW - 180_000).toISOString() } },
      compact: false,
    });
    expect(useTickMock).toHaveBeenLastCalledWith(15000);
    const tailMeta = findMetaRow(tailOnly.metaTree, tailOnly.styles);
    expect(tailMeta).toBeDefined();
    const tailTexts = collectElements(tailMeta, (el) => el.type === "Text");
    expect(tailTexts.map((el) => textContent(el))).toEqual(["active 3m ago"]);
    expect(flattenStyle(tailTexts[0]!.props?.style)).toMatchObject({ flexShrink: 0 });

    const leadAndPinOnly = await renderPaneRow({
      item: {
        ...makeItem({ status: "idle" }, 2),
        tab: { id: "hc:tab:1", number: 1, label: "one" },
      },
      compact: true,
    });
    const leadPinTexts = collectElements(findMetaRow(leadAndPinOnly.metaTree, leadAndPinOnly.styles), (el) => el.type === "Text");
    expect(leadPinTexts.map((el) => textContent(el))).toEqual(["Idle · one", "\u00A0·\u00A0", "pane 2"]);
    expect(flattenStyle(leadPinTexts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(flattenStyle(leadPinTexts[2]!.props?.style)).toMatchObject({ flexShrink: 0 });
  });

  it("prefixes status head into the truncatable lead in wide mode while keeping pin and tail protected", async () => {
    const activeItem = makeItem({
      status: "blocked",
      lastActivityAt: new Date(NOW - 180_000).toISOString(),
    }, 2);
    const { metaTree, styles } = await renderPaneRow({ item: activeItem, compact: false });
    const metaRow = findMetaRow(metaTree, styles);
    expect(metaRow).toBeDefined();
    const texts = collectElements(metaRow, (el) => el.type === "Text");
    expect(texts.map((el) => textContent(el))).toEqual(["Blocked · very-long-tab-name", "\u00A0·\u00A0", "pane 2", "\u00A0·\u00A0", "active 3m ago"]);
    expect(flattenStyle(texts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(flattenStyle(texts[2]!.props?.style)).toMatchObject({ flexShrink: 0 });
    expect(flattenStyle(texts[4]!.props?.style)).toMatchObject({ flexShrink: 0 });
  });

  it("uses non-collapsing NBSP around · separators inside flex-row paneMeta so RN-Web does not trim spaces", async () => {
    const idleActive = makeItem({
      status: "idle",
      lastActivityAt: new Date(NOW - 46_000).toISOString(),
    }, 2);
    for (const compact of [false, true]) {
      const { metaTree, styles } = await renderPaneRow({ item: idleActive, compact });
      const metaRow = findMetaRow(metaTree, styles);
      const texts = collectElements(metaRow, (el) => el.type === "Text");
      const sepTexts = texts.map((el) => textContent(el)).filter((value) => value.trim() === "·");
      expect(sepTexts).toHaveLength(2);
      for (const sep of sepTexts) {
        expect(sep).toBe("\u00A0·\u00A0");
        expect(sep).not.toBe(" · ");
      }
    }
  });

  it("folds state duration into the status head without repeating the status word on both wide and compact rows", async () => {
    const blockedNoActivity: FlatAgent = {
      ...makeItem({
        status: "blocked",
        stateChangedAt: new Date(NOW - 4 * 60_000).toISOString(),
        stateChangedExact: false,
      }),
      tab: { id: "hc:tab:1", number: 1, label: "Fix mobile layout" }, // matches title -> empty place
    };

    for (const compact of [false, true]) {
      const { metaTree, styles } = await renderPaneRow({ item: blockedNoActivity, compact });
      const metaRow = findMetaRow(metaTree, styles);
      expect(metaRow).toBeDefined();
      const texts = collectElements(metaRow, (el) => el.type === "Text").map((el) => textContent(el));
      expect(texts).toEqual(["Blocked ≥ 4m"]);
      expect(texts.join("")).not.toMatch(/\bblocked\b.*\bblocked\b/i);
    }

    const idleWithTab = makeItem({
      status: "idle",
      stateChangedAt: new Date(NOW - 4 * 60_000).toISOString(),
      stateChangedExact: false,
    });
    for (const compact of [false, true]) {
      const { metaTree, styles } = await renderPaneRow({ item: idleWithTab, compact });
      const texts = collectElements(findMetaRow(metaTree, styles), (el) => el.type === "Text").map((el) => textContent(el));
      expect(texts).toEqual(["Idle ≥ 4m · very-long-tab-name"]);
    }
  });
});

describe("PaneRow narrow-screen (375pt) layout & action decluttering", () => {
  it("omits inline RowButton chips in compact mode (leaving actions in PaneSheet) and keeps them in wide mode", async () => {
    const degradedPi = makeItem({
      title: "Refactor auth middleware",
      inputMode: "degraded",
      inputReady: false,
    });
    const compactRender = await renderPaneRow({ item: degradedPi, compact: true, canEnablePiInput: true });
    expect(collectElements(compactRender.tree, (el) => el.type === RowButton)).toEqual([]);
    // Still renders the ⋯ IconButton so the user can open PaneSheet for Terminal / Enable input.
    expect(collectElements(compactRender.tree, (el) => el.type === IconButton)).toHaveLength(1);

    const wideRender = await renderPaneRow({ item: degradedPi, compact: false, canEnablePiInput: true });
    const wideButtons = collectElements(wideRender.tree, (el) => el.type === RowButton);
    expect(wideButtons.map((b) => [b.props?.label, (b.props?.icon as ElementNode | undefined)?.props?.name])).toEqual([
      ["Enable input", "Zap"],
      ["Chat", "MessageSquare"],
      ["Terminal", "Terminal"],
    ]);
    expect(wideButtons.map((b) => [b.props?.label, Boolean(b.props?.on), Boolean(b.props?.warn)])).toEqual([
      ["Enable input", false, true],
      ["Chat", true, false],
      ["Terminal", false, false],
    ]);
  });

  it("strips leading ✳ / spinner glyphs from titles and omits duplicate agent text when title equals harness", async () => {
    const duplicateClaude = makeItem({
      title: "✳ Claude Code",
      kind: "claude",
      harness: "Claude Code",
      provider: "mux-claude",
    });
    const rendered = await renderPaneRow({ item: duplicateClaude, compact: false });
    const titleRow = collectElements(rendered.metaTree, (el) => el.type === "View" && el.props?.style === rendered.styles.paneTitleRow)[0];
    const titleTexts = collectElements(titleRow, (el) => el.type === "Text").map(textContent);
    expect(titleTexts).toEqual(["Claude Code"]);

    const customClaude = makeItem({
      title: "✳ PONG",
      kind: "claude",
      harness: "Claude Code",
      provider: "mux-claude",
    });
    const customRendered = await renderPaneRow({ item: customClaude, compact: false });
    const customTitleRow = collectElements(customRendered.metaTree, (el) => el.type === "View" && el.props?.style === customRendered.styles.paneTitleRow)[0];
    expect(collectElements(customTitleRow, (el) => el.type === "Text").map(textContent)).toEqual(["PONG", "Claude Code"]);
  });

  it("gives title priority over truncatable harness label and remote host Badge on wide line 1, and hides redundant harness text on compact", async () => {
    const remoteClaude = makeItem({
      terminalId: "hc:homelab-production-01/t1",
      title: "Investigate high memory usage in worker pool",
      kind: "claude",
      harness: "Claude Code",
      provider: "mux-claude",
    });

    const wide = await renderPaneRow({ item: remoteClaude, compact: false, showRowHost: true });
    const wideTitleRow = collectElements(wide.metaTree, (el) => el.type === "View" && el.props?.style === wide.styles.paneTitleRow)[0];
    expect(wideTitleRow).toBeDefined();
    const wideTexts = collectElements(wideTitleRow, (el) => el.type === "Text");
    expect(wideTexts.map((t) => textContent(t))).toEqual(["Investigate high memory usage in worker pool", "Claude Code"]);
    expect(flattenStyle(wideTexts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    expect(flattenStyle(wideTexts[1]!.props?.style)).toMatchObject({ flexShrink: 2, minWidth: 0, maxWidth: "30%" });
    const wideBadges = collectElements(wideTitleRow, (el) => el.type === Badge);
    expect(wideBadges).toHaveLength(1);
    expect(wideBadges[0]!.props?.label).toBe("homelab-production-01");
    expect(flattenStyle(wideBadges[0]!.props?.style)).toMatchObject({ flexShrink: 2, minWidth: 0, maxWidth: "30%" });

    // Compact hides redundant paneHarness (HarnessBadge already shows the icon) and keeps only the host badge on line 1.
    const compact = await renderPaneRow({ item: remoteClaude, compact: true, showRowHost: true });
    const compactTitleRow = collectElements(compact.metaTree, (el) => el.type === "View" && el.props?.style === compact.styles.paneTitleRow)[0];
    expect(compactTitleRow).toBeDefined();
    const compactTexts = collectElements(compactTitleRow, (el) => el.type === "Text");
    expect(compactTexts.map((t) => textContent(t))).toEqual(["Investigate high memory usage in worker pool"]);
    expect(flattenStyle(compactTexts[0]!.props?.style)).toMatchObject({ flexShrink: 1, minWidth: 0 });
    const compactBadges = collectElements(compactTitleRow, (el) => el.type === Badge);
    expect(compactBadges).toHaveLength(1);
    expect(compactBadges[0]!.props?.label).toBe("homelab-production-01");
    expect(flattenStyle(compactBadges[0]!.props?.style)).toMatchObject({ flexShrink: 2, minWidth: 0, maxWidth: "35%" });
  });

  it("caps line 1 to at most 1 label on compact (hiding paneHarness) and 2 on wide, moving overflow metadata to line 2 paneMeta", async () => {
    const item: FlatAgent = {
      ...makeItem({
        terminalId: "hc:homelab/t1",
        backend: "herdr-core",
        title: "Investigate timeout",
        kind: "claude",
        harness: "Claude Code",
        provider: "mux-claude",
        cwd: "/Users/yue/Repo/paseo-mux/.worktrees/feat-sort",
        lastActivityAt: new Date(NOW - 60_000).toISOString(),
      }),
      workspace: { id: "hc:ws:1", number: 1, label: "default", cwd: null, backend: "herdr-core" },
    };

    // Compact with all metadata flags enabled (activity grouping on multi-host + multi-backend, even with hideRowHarness=false):
    // line 1 renders ONLY title + 1 badge ("paseo-mux"), no paneHarness; host & backend move to line 2 lead.
    const compactAll = await renderPaneRow({
      item,
      compact: true,
      showRowProject: true,
      showRowHost: true,
      showRowBackend: true,
      hideRowHarness: false,
    });
    const compactTitleRow = collectElements(compactAll.metaTree, (el) => el.type === "View" && el.props?.style === compactAll.styles.paneTitleRow)[0]!;
    expect(collectElements(compactTitleRow, (el) => el.type === "Text").map((t) => textContent(t))).toEqual(["Investigate timeout"]);
    const compactBadges = collectElements(compactTitleRow, (el) => el.type === Badge);
    expect(compactBadges.map((b) => b.props?.label)).toEqual(["paseo-mux"]);
    const compactMetaTexts = collectElements(findMetaRow(compactAll.metaTree, compactAll.styles), (el) => el.type === "Text").map((t) => textContent(t));
    expect(compactMetaTexts).toEqual(["Blocked · homelab · herdr-core · very-long-tab-name", "\u00A0·\u00A0", "active 1m"]);

    // Compact in default project grouping: zero extra labels on line 1 (no truncated "Claude Code").
    const compactProject = await renderPaneRow({
      item,
      compact: true,
      showRowProject: false,
      showRowHost: false,
      showRowBackend: false,
      hideRowHarness: false,
    });
    const compactProjectTitleRow = collectElements(compactProject.metaTree, (el) => el.type === "View" && el.props?.style === compactProject.styles.paneTitleRow)[0]!;
    expect(collectElements(compactProjectTitleRow, (el) => el.type === "Text").map((t) => textContent(t))).toEqual(["Investigate timeout"]);
    expect(collectElements(compactProjectTitleRow, (el) => el.type === Badge)).toEqual([]);

    // Wide with all 4 metadata flags enabled: line 1 caps at 2 labels (project + host), backend moves to line 2.
    const wideAll = await renderPaneRow({
      item,
      compact: false,
      showRowProject: true,
      showRowHost: true,
      showRowBackend: true,
      hideRowHarness: false,
    });
    const wideTitleRow = collectElements(wideAll.metaTree, (el) => el.type === "View" && el.props?.style === wideAll.styles.paneTitleRow)[0]!;
    expect(collectElements(wideTitleRow, (el) => el.type === "Text").map((t) => textContent(t))).toEqual(["Investigate timeout"]);
    expect(collectElements(wideTitleRow, (el) => el.type === Badge).map((b) => b.props?.label)).toEqual(["paseo-mux", "homelab"]);
    const wideMetaTexts = collectElements(findMetaRow(wideAll.metaTree, wideAll.styles), (el) => el.type === "Text").map((t) => textContent(t));
    expect(wideMetaTexts).toEqual(["Blocked · herdr-core · very-long-tab-name", "\u00A0·\u00A0", "active 1m ago"]);

    // Wide when backend fits within the 2-label cap (e.g. local pane in agent grouping): renders backend badge with BackendIcon.
    const wideProjectBackend = await renderPaneRow({
      item,
      compact: false,
      showRowProject: true,
      showRowHost: false,
      showRowBackend: true,
      hideRowHarness: true,
    });
    const widePbTitleRow = collectElements(wideProjectBackend.metaTree, (el) => el.type === "View" && el.props?.style === wideProjectBackend.styles.paneTitleRow)[0]!;
    const widePbBadges = collectElements(widePbTitleRow, (el) => el.type === Badge);
    expect(widePbBadges.map((b) => b.props?.label)).toEqual(["paseo-mux", "herdr-core"]);
    expect((widePbBadges[1]!.props?.icon as ElementNode | undefined)?.type).toBe(BackendIcon);
  });
});

describe("PaneRow Pressable pressed state and live accessibilityLabel", () => {
  it("applies styles.pressed on the full outer paneRow when pressed on an actionable row and not when unpressed", async () => {
    const initial = await renderPaneRow({ compact: true });
    const pressables = collectElements(initial.metaTree, (el) => el.type === "Pressable");
    expect(pressables).toHaveLength(1);

    const pressable = pressables[0]!;
    expect(pressable.props?.disabled).toBe(false);
    expect(pressable.props?.accessibilityRole).toBe("button");
    expect(pressable.props?.accessibilityState).toEqual({ busy: false, disabled: false });
    const getOuterRow = (tree: unknown) =>
      collectElements(tree, (el) => el.type === "View" && typeof el.props?.onPointerEnter === "function")[0]!;

    const unpressedInner = flattenStyle(pressable.props?.style);
    expect(unpressedInner).toMatchObject({ flexDirection: "row", flex: 1, minWidth: 0, gap: 10 });
    expect(flattenStyle(getOuterRow(initial.tree).props?.style).opacity).toBeUndefined();

    (pressable.props!.onPressIn as () => void)();
    const pressedRender = await renderPaneRow({ compact: true });
    expect(flattenStyle(getOuterRow(pressedRender.tree).props?.style).opacity).toBe(pressedRender.styles.pressed.opacity);

    (pressable.props!.onPressOut as () => void)();
    const releasedRender = await renderPaneRow({ compact: true });
    expect(flattenStyle(getOuterRow(releasedRender.tree).props?.style).opacity).toBeUndefined();
  });

  it("updates Pressable accessibilityLabel inside the ticking leaf as time advances without re-rendering PaneRow", async () => {
    const activeItem = makeItem({
      terminalId: "hc:homelab/t1",
      status: "idle",
      lastActivityAt: new Date(NOW - 60_000).toISOString(),
    });
    const { metaTree, contentNode, PaneRowContent } = await renderPaneRow({ item: activeItem, compact: true });
    const initialPressable = collectElements(metaTree, (el) => el.type === "Pressable")[0]!;
    expect(String(initialPressable.props?.accessibilityLabel)).toContain("active 1 minute ago");
    expect(String(initialPressable.props?.accessibilityLabel)).toContain("on homelab");

    // Advance clock by 1 minute and re-render ONLY the leaf PaneRowContent with identical props.
    vi.setSystemTime(NOW + 60_000);
    const laterTree = PaneRowContent.type(contentNode!.props!);
    const laterPressable = collectElements(laterTree, (el) => el.type === "Pressable")[0]!;
    expect(String(laterPressable.props?.accessibilityLabel)).toContain("active 2 minutes ago");
    expect(String(laterPressable.props?.accessibilityLabel)).toContain("on homelab");
  });

  it("suppresses pressed state when busy or when the row has no primary action", async () => {
    const getOuterRow = (tree: unknown) =>
      collectElements(tree, (el) => el.type === "View" && typeof el.props?.onPointerEnter === "function")[0]!;

    mockOpenAgentState.link.isPending = true;
    const busyInitial = await renderPaneRow({ compact: true });
    const busyPressable = collectElements(busyInitial.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(busyPressable.props?.disabled).toBe(true);
    expect(busyPressable.props?.accessibilityState).toEqual({ busy: true, disabled: true });
    (busyPressable.props!.onPressIn as () => void)();
    const busyRender = await renderPaneRow({ compact: true });
    expect(flattenStyle(getOuterRow(busyRender.tree).props?.style).opacity).toBeUndefined();

    mockOpenAgentState.link.isPending = false;
    stateSlots = [];
    const nonNavInitial = await renderPaneRow({ compact: true, navigation: undefined });
    const nonNavPressable = collectElements(nonNavInitial.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(nonNavPressable.props?.disabled).toBe(true);
    expect(nonNavPressable.props?.accessibilityRole).toBe("text");
    expect(nonNavPressable.props?.accessibilityState).toBeUndefined();
    (nonNavPressable.props!.onPressIn as () => void)();
    const nonNavRender = await renderPaneRow({ compact: true, navigation: undefined });
    expect(flattenStyle(getOuterRow(nonNavRender.tree).props?.style).opacity).toBeUndefined();
  });

  it("shows an open started elsewhere (the pane's sheet) as Opening… on the row, busy, without its own mutation pending", async () => {
    mockOpenAgentInFlight = true;
    const item = makeItem({ status: "blocked" });
    const wide = await renderPaneRow({ item, compact: false });
    expect(useOpenAgentInFlightSpy).toHaveBeenCalledWith(item.agent.terminalId);
    const chat = collectElements(wide.tree, (el) => el.type === RowButton && typeof el.props?.label === "string" && /Chat|Opening/.test(el.props.label as string));
    expect(chat.map((el) => el.props?.label)).toEqual(["Opening…"]);
    expect(chat[0]!.props?.disabled).toBe(true);
    const metaTexts = collectElements(findMetaRow(wide.metaTree, wide.styles), (el) => el.type === "Text");
    expect(textContent(metaTexts.at(-1))).toBe("Opening chat…");
    const pressable = collectElements(wide.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(pressable.props?.disabled).toBe(true);
    expect(pressable.props?.accessibilityState).toEqual({ busy: true, disabled: true });
    // A tap while the other open is in flight starts no second one.
    (pressable.props!.onPress as () => void)();
    expect(mockOpenAgentState.open).not.toHaveBeenCalled();

    // Nothing in flight anywhere: the row offers its chat again.
    mockOpenAgentInFlight = false;
    const idle = await renderPaneRow({ item, compact: false });
    const idleChat = collectElements(idle.tree, (el) => el.type === RowButton && typeof el.props?.label === "string" && /Chat|Opening/.test(el.props.label as string));
    expect(idleChat.map((el) => el.props?.label)).toEqual(["Chat"]);
    expect(idleChat[0]!.props?.disabled).toBe(false);
  });
});

describe("PaneRow finished-unseen indicator", () => {
  it("renders mux-unseen-dot on the bottom-right corner of the leading icon box and shows Finished in wide line 2 when idle/done and unseen", async () => {
    for (const status of ["idle", "done"] as const) {
      const { metaTree, styles, toneColor } = await renderPaneRow({
        item: makeItem({ status, finishedUnseen: true }),
        compact: false,
      });
      const dots = collectElements(metaTree, (el) => el.props?.testID === "mux-unseen-dot");
      expect(dots).toHaveLength(1);
      expect(dots[0]!.props?.accessibilityElementsHidden).toBe(true);
      expect(dots[0]!.props?.importantForAccessibility).toBe("no");
      expect(flattenStyle(dots[0]!.props?.style)).toMatchObject({
        width: 9,
        height: 9,
        backgroundColor: toneColor(THEME, "success"),
      });

      const titleRow = collectElements(
        metaTree,
        (el) => el.type === "View" && el.props?.style === styles.paneTitleRow && Array.isArray(el.props?.children),
      )[0];
      expect(titleRow).toBeDefined();
      expect(collectElements(titleRow, (c) => c.props?.testID === "mux-unseen-dot")).toEqual([]);
      const visibleChildren = (titleRow!.props!.children as unknown[]).filter(Boolean) as ElementNode[];
      expect(visibleChildren[0]!.type).toBe("Text");
      expect(textContent(visibleChildren[0])).toBe("Fix mobile layout");

      const metaRow = findMetaRow(metaTree, styles);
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
      const { metaTree } = await renderPaneRow({ item: makeItem(extra), compact: false });
      expect(collectElements(metaTree, (el) => el.props?.testID === "mux-unseen-dot")).toEqual([]);
    }
  });
});

function makeRemoteHosts(
  byMachine: ReadonlyMap<string, TestRemoteMachineStatus>,
  currentServerId: string | null = "srv_local",
): TestRemoteHostsState {
  return {
    supported: true,
    currentServerId,
    byMachine,
    refreshRemote: vi.fn(),
    markMissingPlugin: vi.fn(),
    recordOptimisticBind: vi.fn(),
  };
}

describe("PaneRow cross-host herdr-core actions, accessibilityHint, and link error fallback", () => {
  it("shows Open chat and 'Opens its chat' accessibilityHint for a cross-host bound herdr-core pane", async () => {
    const remoteBound = makeItem({
      terminalId: "hc:homelab/t3",
      paneId: "hc:homelab/t3",
      paseoAgentId: null,
      cwd: "/home/yue/repo/quipu",
    });
    const remoteHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-pi"]),
              boundAgents: boundChats([["hc:t3", "remote-agent-42"]]),
            },
          },
        ],
      ]),
    );

    const { tree, metaTree } = await renderPaneRow({ item: remoteBound, remoteHosts, compact: false });
    expect(useOpenAgentSpy).toHaveBeenCalledWith(NAVIGATION, expect.any(Function), remoteHosts);

    const buttons = collectElements(tree, (el) => el.type === RowButton);
    expect(buttons.map((b) => [b.props?.label, b.props?.on])).toEqual([
      ["Chat", true],
      ["Terminal", undefined],
    ]);

    const pressable = collectElements(metaTree, (el) => el.type === "Pressable")[0]!;
    expect(pressable.props?.accessibilityHint).toBe("Opens its chat");
    (pressable.props!.onPress as () => void)();
    expect(mockOpenAgentState.open).toHaveBeenCalledWith(remoteBound.agent, "Fix mobile layout");
  });

  it("shows Attach chat and 'Attaches a chat' accessibilityHint for a cross-host unbound herdr-core pane, while leaving Rex remote terminal-only", async () => {
    const remoteHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-pi"]),
              boundAgents: boundChats([]),
            },
          },
        ],
      ]),
    );

    const remoteUnbound = makeItem({
      terminalId: "hc:homelab/t4",
      paneId: "hc:homelab/t4",
      paseoAgentId: null,
      cwd: "/home/yue/repo/quipu",
    });
    const hcRender = await renderPaneRow({ item: remoteUnbound, remoteHosts, compact: false });
    const hcButtons = collectElements(hcRender.tree, (el) => el.type === RowButton);
    expect(hcButtons.map((b) => [b.props?.label, b.props?.on])).toEqual([
      ["Chat", true],
      ["Terminal", undefined],
    ]);
    const hcPressable = collectElements(hcRender.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(hcPressable.props?.accessibilityHint).toBe("Attaches a chat");

    const rexRemoteUnbound = makeItem({
      backend: "rex",
      terminalId: "rex:homelab/block:b-1",
      paneId: "rex:homelab/block:b-1",
      paseoAgentId: null,
      cwd: "/home/yue/repo/quipu",
      attach: null,
    });
    const rexRender = await renderPaneRow({ item: rexRemoteUnbound, remoteHosts, compact: false });
    const rexButtons = collectElements(rexRender.tree, (el) => el.type === RowButton);
    expect(rexButtons.map((b) => [b.props?.label, b.props?.on])).toEqual([["Chat", true]]);
    const rexPressable = collectElements(rexRender.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(rexPressable.props?.accessibilityHint).toBe("Attaches a chat");

    const rexBoundHosts = makeRemoteHosts(
      new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: {
              serverId: "srv_homelab",
              muxCapable: true,
              muxProviders: new Set(["mux-pi"]),
              boundAgents: boundChats([["rex:block:b-1", "rex-remote-chat"]]),
            },
          },
        ],
      ]),
    );
    const rexBoundRender = await renderPaneRow({ item: rexRemoteUnbound, remoteHosts: rexBoundHosts, compact: false });
    const rexBoundButtons = collectElements(rexBoundRender.tree, (el) => el.type === RowButton);
    expect(rexBoundButtons.map((b) => [b.props?.label, b.props?.on])).toEqual([["Chat", true]]);
    const rexBoundPressable = collectElements(rexBoundRender.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(rexBoundPressable.props?.accessibilityHint).toBe("Opens its chat");

    // Offline Rex host degrades cleanly (no chat button, no terminal attach for Rex).
    const rexOfflineHosts = makeRemoteHosts(
      new Map([["homelab", { kind: "offline", serverId: "srv_homelab", hostLabel: "homelab", connectionStatus: "offline" }]]),
    );
    const rexOfflineRender = await renderPaneRow({ item: rexRemoteUnbound, remoteHosts: rexOfflineHosts, compact: false });
    expect(collectElements(rexOfflineRender.tree, (el) => el.type === RowButton)).toEqual([]);
  });

  it("disables the row tap and shows Checking <host>… while the remote host loads, instead of falling back to Open terminal (#109)", async () => {
    const remoteHosts = makeRemoteHosts(new Map([["homelab", { kind: "loading", serverId: "srv_homelab", hostLabel: "homelab" }]]));
    const remoteUnbound = makeItem({ terminalId: "hc:homelab/t4", paneId: "hc:homelab/t4", paseoAgentId: null, cwd: "/home/yue/repo/quipu" });

    const compactRender = await renderPaneRow({ item: remoteUnbound, remoteHosts, compact: true });
    expect(compactRender.contentNode?.props).toMatchObject({ primary: "remoteLoading", busy: true, pressDisabled: true, pending: "Checking homelab…" });
    const pressable = collectElements(compactRender.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(pressable.props).toMatchObject({
      accessibilityRole: "button",
      accessibilityState: { busy: true, disabled: true },
      accessibilityHint: "Checking the remote host for its chat",
      disabled: true,
    });
    expect(textContent(findMetaRow(compactRender.metaTree, compactRender.styles))).toContain("Checking homelab…");
    (pressable.props!.onPress as () => void)();
    expect(mockOpenTerminalState.mutate).not.toHaveBeenCalled();
    expect(mockOpenAgentState.open).not.toHaveBeenCalled();

    // Wide rows keep a neutral Terminal button (`on` is never set).
    const wideRender = await renderPaneRow({ item: remoteUnbound, remoteHosts, compact: false });
    const buttons = collectElements(wideRender.tree, (el) => el.type === RowButton);
    expect(buttons.map((b) => [b.props?.label, b.props?.on, b.props?.disabled])).toEqual([["Terminal", undefined, false]]);

    // Settled states (offline etc.) still fall back to the terminal.
    const offline = makeRemoteHosts(
      new Map([["homelab", { kind: "offline", serverId: "srv_homelab", hostLabel: "homelab", connectionStatus: "offline" }]]),
    );
    const offlineRender = await renderPaneRow({ item: remoteUnbound, remoteHosts: offline, compact: true });
    expect(offlineRender.contentNode?.props).toMatchObject({ primary: "openTerminal", busy: false, pressDisabled: false, pending: null });
  });

  it("offers no chat on a host whose paseo-mux has no terminal backend, keeping Open terminal as the row's action", async () => {
    const remoteHosts = makeRemoteHosts(
      new Map([["homelab", { kind: "no-backend", serverId: "srv_homelab", hostLabel: "homelab", reason: "No terminal backend is reachable" }]]),
    );
    const remoteUnbound = makeItem({ terminalId: "hc:homelab/t4", paneId: "hc:homelab/t4", paseoAgentId: null, cwd: "/home/yue/repo/quipu" });

    const wideRender = await renderPaneRow({ item: remoteUnbound, remoteHosts, compact: false });
    const buttons = collectElements(wideRender.tree, (el) => el.type === RowButton);
    expect(buttons.map((b) => [b.props?.label, b.props?.on])).toEqual([["Terminal", undefined]]);

    const compactRender = await renderPaneRow({ item: remoteUnbound, remoteHosts, compact: true });
    expect(compactRender.contentNode?.props).toMatchObject({ primary: "openTerminal", busy: false, pressDisabled: false, pending: null });
    const pressable = collectElements(compactRender.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(pressable.props?.accessibilityHint).toBe("Opens the terminal");
    (pressable.props!.onPress as () => void)();
    expect(mockOpenTerminalState.mutate).toHaveBeenCalledTimes(1);
    expect(mockOpenAgentState.open).not.toHaveBeenCalled();
  });

  it("hides 'Import it instead' on remote link errors while keeping it for local panes", async () => {
    mockOpenAgentState.link.error = new Error("attach failed");

    const localRender = await renderPaneRow({ item: makeItem({ terminalId: "hc:t1", paneId: "hc:t1" }), compact: false });
    expect(collectElements(localRender.tree, (el) => el.type === ErrorText && el.props?.error === "Couldn't open a chat: attach failed")).toHaveLength(1);
    expect(collectElements(localRender.tree, (el) => el.type === Button && el.props?.label === "Import it instead")).toHaveLength(1);

    const remoteRender = await renderPaneRow({
      item: makeItem({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", cwd: "/home/yue/repo/quipu" }),
      compact: false,
    });
    expect(collectElements(remoteRender.tree, (el) => el.type === ErrorText && el.props?.error === "Couldn't open a chat: attach failed")).toHaveLength(1);
    expect(collectElements(remoteRender.tree, (el) => el.type === Button && el.props?.label === "Import it instead")).toEqual([]);
  });
});

describe("PaneRow full-row highlight and overflow actions", () => {
  it("omits inline × on wide, compact, and remote rows, keeping ⋯ as the overflow entry", async () => {
    const localItem = makeItem({ terminalId: "hc:t1", paneId: "hc:p1", title: "Build worker" });
    const onMore = vi.fn();
    const wideRender = await renderPaneRow({ item: localItem, compact: false, onMore });
    const wideIcons = collectElements(wideRender.tree, (el) => el.type === IconButton);
    expect(wideIcons.map((b) => [b.props?.icon, b.props?.label])).toEqual([
      ["Ellipsis", "More for Build worker"],
    ]);
    (wideIcons[0]!.props!.onPress as () => void)();
    expect(onMore).toHaveBeenCalledOnce();
    expect(onMore).toHaveBeenCalledWith(localItem);

    const compactRender = await renderPaneRow({ item: localItem, compact: true });
    expect(collectElements(compactRender.tree, (el) => el.type === IconButton).map((b) => b.props?.icon)).toEqual(["Ellipsis"]);

    const remoteItem = makeItem({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", title: "Remote worker" });
    const remoteWideRender = await renderPaneRow({ item: remoteItem, compact: false });
    expect(collectElements(remoteWideRender.tree, (el) => el.type === IconButton).map((b) => b.props?.icon)).toEqual(["Ellipsis"]);
  });

  it("applies full-row surfaceHovered, focusedInset, and pressed on the outer paneRow container and suppresses them when pressDisabled", async () => {
    const item = makeItem({ title: "Hoverable row" });
    const initial = await renderPaneRow({ item, compact: false });
    const getOuterRow = (tree: unknown) =>
      collectElements(tree, (el) => el.type === "View" && typeof el.props?.onPointerEnter === "function")[0]!;

    // Idle: no hover/focus/pressed style on the outer row; inner Pressable has no partial-row hover/focus box.
    const outerIdle = getOuterRow(initial.tree);
    expect(outerIdle.props?.style).toContain(initial.styles.paneRow);
    expect(outerIdle.props?.style).not.toContain(initial.styles.surfaceHovered);
    expect(outerIdle.props?.style).not.toContain(initial.styles.focusedInset);
    const innerPressable = collectElements(initial.metaTree, (el) => el.type === "Pressable")[0]!;
    expect(Array.isArray(innerPressable.props?.style)).toBe(true);
    expect(innerPressable.props?.style).not.toContain(initial.styles.surfaceHovered);
    expect(innerPressable.props?.style).not.toContain(initial.styles.focusedInset);

    // Pointer hover highlights the entire outer paneRow edge-to-edge.
    (outerIdle.props!.onPointerEnter as () => void)();
    const hovered = await renderPaneRow({ item, compact: false });
    const outerHovered = getOuterRow(hovered.tree);
    expect(outerHovered.props?.style).toContain(hovered.styles.surfaceHovered);
    expect(outerHovered.props?.style).not.toContain(hovered.styles.focusedInset);
    (outerHovered.props!.onPointerLeave as () => void)();

    // Keyboard focus on the row highlights and outlines the entire outer paneRow edge-to-edge.
    (innerPressable.props!.onFocus as () => void)();
    const focused = await renderPaneRow({ item, compact: false });
    const outerFocused = getOuterRow(focused.tree);
    expect(outerFocused.props?.style).toContain(focused.styles.surfaceHovered);
    expect(outerFocused.props?.style).toContain(focused.styles.focusedInset);
    (innerPressable.props!.onBlur as () => void)();

    // Press feedback applies across the full outer row.
    (innerPressable.props!.onPressIn as () => void)();
    const pressed = await renderPaneRow({ item, compact: false });
    expect(getOuterRow(pressed.tree).props?.style).toContain(pressed.styles.pressed);
    (innerPressable.props!.onPressOut as () => void)();

    // When pressDisabled (e.g. busy), hover/focus/press visual states are suppressed on the outer row.
    (outerIdle.props!.onPointerEnter as () => void)();
    (innerPressable.props!.onFocus as () => void)();
    (innerPressable.props!.onPressIn as () => void)();
    mockOpenAgentState.link.isPending = true;
    const busyRender = await renderPaneRow({ item: makeItem({ title: "Disabled row" }), compact: false });
    const outerBusy = getOuterRow(busyRender.tree);
    expect(outerBusy.props?.style).not.toContain(busyRender.styles.surfaceHovered);
    expect(outerBusy.props?.style).not.toContain(busyRender.styles.focusedInset);
    expect(outerBusy.props?.style).not.toContain(busyRender.styles.pressed);
  });

  it("renders an optional summaryRow slot directly under titleRow when provided", async () => {
    const summaryEl = { type: "Text", props: { children: "Approve: npm test" } };
    const { metaTree } = await renderPaneRow({
      item: makeItem({ title: "Decision agent", status: "blocked" }),
      compact: true,
      summaryRow: summaryEl,
    });
    const summaryMatches = collectElements(metaTree, (el) => el.type === "Text" && el.props?.children === "Approve: npm test");
    expect(summaryMatches).toHaveLength(1);
  });
});

describe("PaneRow pendingDecision and lastReply summaries (#280)", () => {
  it("renders a single-line muted pendingDecision summary on blocked rows and includes it in accessibilityLabel without altering paneMeta", async () => {
    const blocked = makeItem({
      status: "blocked",
      title: "Deploy script",
      lastActivityAt: new Date(NOW - 60_000).toISOString(),
      pendingDecision: {
        kind: "approval",
        summary: "Run rm -rf dist && npm run build",
        observedAt: new Date(NOW - 10_000).toISOString(),
      },
      lastReply: { text: "Old reply should not show while blocked", at: new Date(NOW - 120_000).toISOString() },
    }, 2);

    const { tree, metaTree, styles } = await renderPaneRow({ item: blocked, compact: false });
    const summaries = collectElements(metaTree, (el) => el.props?.testID === "mux-row-summary");
    expect(summaries).toHaveLength(1);
    const summary = summaries[0]!;
    expect(summary.type).toBe("Text");
    expect(summary.props?.numberOfLines).toBe(1);
    expect(textContent(summary)).toBe("Run rm -rf dist && npm run build");
    expect(flattenStyle(summary.props?.style)).toMatchObject({
      color: THEME.colors.foregroundMuted,
      fontSize: 12,
      lineHeight: 16,
      minWidth: 0,
      flexShrink: 1,
    });

    // Summary sits directly between titleRow and paneMeta inside paneMain, and paneMeta is untouched.
    const paneMain = collectElements(metaTree, (el) => el.type === "View" && el.props?.style === styles.paneMain)[0]!;
    const mainChildren = (paneMain.props!.children as unknown[]).filter(Boolean) as ElementNode[];
    expect(mainChildren).toHaveLength(3);
    expect(mainChildren[0]!.props?.style).toBe(styles.paneTitleRow);
    expect(mainChildren[1]!.props?.testID).toBe("mux-row-summary");
    expect(mainChildren[2]!.props?.style).toBe(styles.paneMeta);

    const metaTexts = collectElements(findMetaRow(metaTree, styles), (el) => el.type === "Text").map(textContent);
    expect(metaTexts).toEqual(["Blocked · very-long-tab-name", "\u00A0·\u00A0", "pane 2", "\u00A0·\u00A0", "active 1m ago"]);

    // Screen-reader label announces the pending decision; row remains display-only (no approve/deny/answer controls).
    const pressable = collectElements(metaTree, (el) => el.type === "Pressable")[0]!;
    expect(String(pressable.props?.accessibilityLabel)).toContain("needs approval: Run rm -rf dist && npm run build");
    const buttonLabels = collectElements(tree, (el) => el.type === RowButton || el.type === Button).map((el) => el.props?.label);
    expect(buttonLabels).not.toEqual(expect.arrayContaining([expect.stringMatching(/allow|approve|deny|reject|answer/i)]));
  });

  it("renders a single-line muted lastReply summary on finished-unseen, idle, and done rows and includes it in accessibilityLabel", async () => {
    const cases: Array<Partial<OverviewAgent>> = [
      { status: "idle", finishedUnseen: true, lastReply: { text: "All 42 unit tests passed.", at: new Date(NOW - 30_000).toISOString() } },
      { status: "idle", finishedUnseen: false, lastReply: { text: "Refactored client helpers.", at: null } },
      { status: "done", finishedUnseen: false, lastReply: { text: "PR ready for review.", at: new Date(NOW - 10_000).toISOString() } },
    ];

    for (const extra of cases) {
      const { metaTree } = await renderPaneRow({ item: makeItem(extra), compact: true });
      const summaries = collectElements(metaTree, (el) => el.props?.testID === "mux-row-summary");
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.props?.numberOfLines).toBe(1);
      expect(textContent(summaries[0])).toBe(extra.lastReply!.text);

      const pressable = collectElements(metaTree, (el) => el.type === "Pressable")[0]!;
      expect(String(pressable.props?.accessibilityLabel)).toContain(`last reply: ${extra.lastReply!.text}`);
    }
  });

  it("omits mux-row-summary for working rows, plain rows, and rows with null or blank summaries", async () => {
    const cases: Array<Partial<OverviewAgent>> = [
      {
        status: "working",
        pendingDecision: { kind: "approval", summary: "Stale approval", observedAt: new Date(NOW).toISOString() },
        lastReply: { text: "Previous reply", at: new Date(NOW).toISOString() },
      },
      {
        status: "unknown",
        plain: true,
        isShell: true,
        program: "zsh",
        kind: null,
        harness: null,
        provider: null,
        pendingDecision: { kind: "approval", summary: "Should never show", observedAt: new Date(NOW).toISOString() },
        lastReply: { text: "Should never show", at: null },
      },
      { status: "blocked", pendingDecision: null, lastReply: { text: "Prior reply", at: null } },
      { status: "blocked", pendingDecision: { kind: "question", summary: "   ", observedAt: new Date(NOW).toISOString() }, lastReply: null },
      { status: "idle", pendingDecision: null, lastReply: null },
      { status: "idle", finishedUnseen: true, lastReply: { text: "   ", at: null } },
    ];

    for (const extra of cases) {
      const { metaTree } = await renderPaneRow({ item: makeItem(extra), compact: false });
      expect(collectElements(metaTree, (el) => el.props?.testID === "mux-row-summary")).toEqual([]);
    }
  });

  it("renders a compact Experimental badge on Generic rows (desktop & mobile) and overflows to line 2 when compact line 1 is full", async () => {
    const genericItem = makeItem({
      kind: "opencode",
      harness: "Generic",
      provider: "mux-generic",
      title: "Fix routing",
      status: "idle",
    });

    // Desktop (wide): title + harness label + Experimental badge on line 1.
    const wide = await renderPaneRow({ item: genericItem, compact: false });
    const wideBadges = collectElements(wide.metaTree, (el) => el.type === Badge);
    expect(wideBadges.map((b) => [b.props?.label, b.props?.size])).toEqual([["Experimental", "xs"]]);

    // Compact mobile without competing line-1 badge: Experimental badge fits in the 1 line-1 slot.
    const compactClean = await renderPaneRow({ item: genericItem, compact: true });
    const compactCleanBadges = collectElements(compactClean.metaTree, (el) => el.type === Badge);
    expect(compactCleanBadges.map((b) => [b.props?.label, b.props?.size])).toEqual([["Experimental", "xs"]]);

    // Compact mobile with project badge taking line 1: Experimental overflows cleanly to line 2 extraContext.
    const compactWithProject = await renderPaneRow({ item: genericItem, compact: true, showRowProject: true });
    const compactProjectBadges = collectElements(compactWithProject.metaTree, (el) => el.type === Badge);
    expect(compactProjectBadges.map((b) => b.props?.label)).not.toContain("Experimental");
    expect(compactWithProject.contentNode?.props?.extraContext).toContain("Experimental");

    // When grouped by Agent (section header already displays Experimental), hideRowExperimental suppresses duplication.
    const groupedByAgent = await renderPaneRow({ item: genericItem, compact: false, hideRowHarness: true, hideRowExperimental: true });
    expect(collectElements(groupedByAgent.metaTree, (el) => el.type === Badge)).toEqual([]);

    // Dedicated adapter rows never show an Experimental badge.
    const dedicated = await renderPaneRow({
      item: makeItem({ kind: "claude", harness: "Claude Code", provider: "mux-claude", title: "Review PR" }),
      compact: false,
    });
    expect(collectElements(dedicated.metaTree, (el) => el.type === Badge && el.props?.label === "Experimental")).toEqual([]);
  });
});
