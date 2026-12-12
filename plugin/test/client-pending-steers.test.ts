import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import { muxPendingSteersSub, type PendingSteersSnapshot } from "../shared/pending-steers.js";
import { muxFoldersSuggestRpc } from "../shared/rpc.js";
import { OVERVIEW_SCREEN_ID } from "../client/helpers.js";
import { cancelPendingTerminalFocus, registerWorkspaceLayout, TERMINAL_PANEL_ID } from "../client/terminal-focus.js";
import type { ThemeColors } from "../client/ui/theme-colors.js";

type EffectEntry = {
  deps: readonly unknown[] | undefined;
  cleanup?: (() => void) | undefined;
  effect: () => (() => void) | undefined;
};

interface ComponentInstance {
  type: (props: Record<string, unknown>) => unknown;
  props: Record<string, unknown>;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps: readonly unknown[] | undefined; value: unknown }>;
  effects: EffectEntry[];
  child: ComponentInstance | null;
  unmounted: boolean;
}

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

let activeInstance: ComponentInstance | null = null;
let stateIdx = 0;
let refIdx = 0;
let memoIdx = 0;
let effectIdx = 0;
let pendingEffects: number[] = [];

const mountedRoots = new Set<ComponentInstance>();

function unmountInstance(inst: ComponentInstance | null): void {
  if (!inst || inst.unmounted) return;
  inst.unmounted = true;
  unmountInstance(inst.child);
  inst.child = null;
  for (const entry of inst.effects) entry.cleanup?.();
  inst.effects = [];
  mountedRoots.delete(inst);
}

function createInstance(
  type: (props: Record<string, unknown>) => unknown,
  props: Record<string, unknown>,
): ComponentInstance {
  const inst: ComponentInstance = {
    type,
    props,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    child: null,
    unmounted: false,
  };
  mountedRoots.add(inst);
  return inst;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderInstance(inst: ComponentInstance): unknown {
  const prevActive = activeInstance;
  const prevState = stateIdx;
  const prevRef = refIdx;
  const prevMemo = memoIdx;
  const prevEffect = effectIdx;
  const prevPending = pendingEffects;

  activeInstance = inst;
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  pendingEffects = [];

  const result = inst.type(inst.props);
  const toRun = pendingEffects;

  activeInstance = prevActive;
  stateIdx = prevState;
  refIdx = prevRef;
  memoIdx = prevMemo;
  effectIdx = prevEffect;
  pendingEffects = prevPending;

  let leaf: unknown = result;
  if (
    result &&
    typeof result === "object" &&
    "type" in result &&
    typeof (result as { type: unknown }).type === "function"
  ) {
    const el = result as { type: (props: Record<string, unknown>) => unknown; props?: Record<string, unknown> };
    const nextProps = el.props ?? {};
    if (inst.child && inst.child.type === el.type) {
      inst.child.props = nextProps;
    } else {
      unmountInstance(inst.child);
      inst.child = {
        type: el.type,
        props: nextProps,
        states: [],
        refs: [],
        memos: [],
        effects: [],
        child: null,
        unmounted: false,
      };
    }
    leaf = renderInstance(inst.child);
  } else if (inst.child) {
    unmountInstance(inst.child);
    inst.child = null;
  }

  for (const idx of toRun) {
    const entry = inst.effects[idx]!;
    entry.cleanup?.();
    entry.cleanup = entry.effect();
  }

  return leaf;
}

function resetAllMounted(): void {
  for (const root of [...mountedRoots]) unmountInstance(root);
  mountedRoots.clear();
  activeInstance = null;
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  pendingEffects = [];
}

function collectElements(
  node: unknown,
  predicate: (el: ElementNode) => boolean,
  out: ElementNode[] = [],
): ElementNode[] {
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

function collectText(node: unknown): string[] {
  return collectElements(node, (el) => el.type === "Text").map((el) => {
    const children = el.props?.children;
    if (typeof children === "string" || typeof children === "number") return String(children);
    if (Array.isArray(children)) {
      return children.filter((c) => typeof c === "string" || typeof c === "number").join("");
    }
    return "";
  });
}

let mockProvider: string | null = "mux-pi";
let mockArchivedAt: string | null = null;
let mockAgentCwd: string | null = null;
let mockAgentMetadata: Record<string, unknown> | undefined;
let mockWorkspaceCwd: string | null = null;
let mockSubscriptionSupported = true;
let mockSubscriptionState: { status: "connecting" } | { status: "live" } | { status: "closed" } | { status: "error"; error: Error } = {
  status: "live",
};
let mockPaseoSupported = false;
let mockPaseo: Record<string, unknown> | null = null;
let mockRpcSupported = false;
let mockSuggestFolders: ((input: { query: string }) => Promise<{ resolved: string | null }>) | null = null;
let mockCopyTextSupported = false;
const mockCopyText = vi.fn(async (_text: string) => undefined);
let mockToastSupported = false;
const mockToast = {
  show: vi.fn(),
  error: vi.fn(),
};

interface SubscriptionCall {
  contract: unknown;
  input: unknown;
  onEvent: (event: PendingSteersSnapshot) => void;
}

const subscriptionCalls: SubscriptionCall[] = [];
const mockUseSubscription = vi.fn(
  (contract: unknown, input: unknown, onEvent: (event: PendingSteersSnapshot) => void) => {
    subscriptionCalls.push({ contract, input, onEvent });
    return mockSubscriptionState;
  },
);
const mockUsePaseo = vi.fn(() => mockPaseo);
const mockUseRpc = vi.fn((contract: unknown) => {
  if (contract === muxFoldersSuggestRpc) return mockSuggestFolders;
  return null;
});
const mockUseToast = vi.fn(() => mockToast);

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const inst = activeInstance!;
      const idx = stateIdx++;
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (inst.unmounted) return;
        inst.states[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(inst.states[idx] as T) : next;
      };
      return [inst.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const inst = activeInstance!;
      const idx = refIdx++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = memoIdx++;
      const prev = inst.memos[idx];
      if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useEffect: (effect: () => (() => void) | undefined, deps?: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = effectIdx++;
      const prev = inst.effects[idx];
      if (!prev) {
        inst.effects[idx] = { deps, effect };
        pendingEffects.push(idx);
      } else if (deps === undefined || depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        prev.effect = effect;
        pendingEffects.push(idx);
      }
    },
    useCallback: <T,>(fn: T) => fn,
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (opts: { default?: string }) => opts.default ?? "monospace" },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (
    _agentId: string,
    selector?: (agent: {
      provider: string;
      archivedAt?: string | null;
      cwd?: string | null;
      metadata?: Record<string, unknown>;
    }) => unknown,
  ) => {
    if (mockProvider === null) return null;
    const snap = {
      provider: mockProvider,
      archivedAt: mockArchivedAt,
      ...(mockAgentCwd !== null ? { cwd: mockAgentCwd } : {}),
      ...(mockAgentMetadata ? { metadata: mockAgentMetadata } : {}),
    };
    return selector ? selector(snap) : snap;
  },
  useWorkspace: (_workspaceId: string) => (mockWorkspaceCwd !== null ? { cwd: mockWorkspaceCwd } : null),
  get useSubscription() {
    return mockSubscriptionSupported ? mockUseSubscription : undefined;
  },
  get usePaseo() {
    return mockPaseoSupported ? mockUsePaseo : undefined;
  },
  get useRpc() {
    return mockRpcSupported ? mockUseRpc : undefined;
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill",
  Icon: "Icon",
  ScrollView: "ScrollView",
  get copyText() {
    return mockCopyTextSupported ? mockCopyText : undefined;
  },
  get useToast() {
    return mockToastSupported ? mockUseToast : undefined;
  },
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

async function loadModule() {
  // Computed specifier: server tsconfig checks tests without JSX; Vitest resolves the .tsx at run time.
  const modPath = "../client/pending-steers-pill.js";
  return (await import(modPath)) as {
    PASEO_QUEUE_TIP: string;
    PENDING_STEERS_SUBTITLE: string;
    MuxPendingSteersPill: (props: Record<string, unknown>) => unknown;
    PendingSteersPopover: (props: Record<string, unknown>) => unknown;
    formatPendingSteersPillLabel: (count: number) => string;
    formatPendingSteersPillTooltip: (count: number, harnessLabel: string | null) => string;
    formatPendingSteersHeader: (count: number, harnessLabel: string | null) => string;
    formatPendingSteerPreview: (text: string) => string;
    formatPendingSteersCopyAll: (items: readonly { readonly text: string }[]) => string;
    resolvePendingSteersTerminalAction: (opts: {
      readonly terminalId: string | null;
      readonly cwd: string | null;
      readonly canOpenWorkspace: boolean;
      readonly canResolveHome: boolean;
      readonly canOpenScreen: boolean;
    }) => Record<string, unknown> | null;
  };
}

function makePillProps(overrides: Record<string, unknown> = {}) {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    theme: darkTheme,
    host: { id: "local", label: "Local" },
    layout: { compact: false, platform: "web" },
    openScreen: vi.fn(),
    openPopover: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  mockProvider = "mux-pi";
  mockArchivedAt = null;
  mockAgentCwd = null;
  mockAgentMetadata = undefined;
  mockWorkspaceCwd = null;
  mockSubscriptionSupported = true;
  mockSubscriptionState = { status: "live" };
  mockPaseoSupported = false;
  mockPaseo = null;
  mockRpcSupported = false;
  mockSuggestFolders = null;
  mockCopyTextSupported = false;
  mockCopyText.mockReset().mockResolvedValue(undefined);
  mockToastSupported = false;
  mockToast.show.mockReset();
  mockToast.error.mockReset();
  subscriptionCalls.length = 0;
  mockUseSubscription.mockClear();
  mockUsePaseo.mockClear();
  mockUseRpc.mockClear();
  mockUseToast.mockClear();
  cancelPendingTerminalFocus();
  resetAllMounted();
});

afterEach(() => {
  cancelPendingTerminalFocus();
  resetAllMounted();
});

describe("MuxPendingSteersPill", () => {
  it("exports a plain function component", async () => {
    const { MuxPendingSteersPill } = await loadModule();
    expect(typeof MuxPendingSteersPill).toBe("function");
  });

  it("renders null and does not subscribe for non-Mux or archived agents", async () => {
    const { MuxPendingSteersPill } = await loadModule();

    // Non-Mux native agent
    mockProvider = "claude";
    const nativeRoot = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-native" }));
    expect(renderInstance(nativeRoot)).toBeNull();
    expect(mockUseSubscription).not.toHaveBeenCalled();

    // Archived Mux agent
    unmountInstance(nativeRoot);
    mockProvider = "mux-pi";
    mockArchivedAt = "2026-12-01T00:00:00.000Z";
    const archivedRoot = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-archived" }));
    expect(renderInstance(archivedRoot)).toBeNull();
    expect(mockUseSubscription).not.toHaveBeenCalled();

    // Missing agent snapshot (e.g. archived agent omitted from store)
    unmountInstance(archivedRoot);
    mockProvider = null;
    mockArchivedAt = null;
    const missingRoot = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-missing" }));
    expect(renderInstance(missingRoot)).toBeNull();
    expect(mockUseSubscription).not.toHaveBeenCalled();
  });

  it("renders null gracefully when useSubscription is unavailable or errors on an older daemon", async () => {
    const { MuxPendingSteersPill } = await loadModule();

    mockSubscriptionSupported = false;
    const unsupportedRoot = createInstance(MuxPendingSteersPill, makePillProps());
    expect(renderInstance(unsupportedRoot)).toBeNull();
    expect(mockUseSubscription).not.toHaveBeenCalled();

    unmountInstance(unsupportedRoot);
    mockSubscriptionSupported = true;
    mockSubscriptionState = { status: "error", error: new Error("unknown subscription mux.steers.subscribe") };
    const errorRoot = createInstance(MuxPendingSteersPill, makePillProps());
    expect(renderInstance(errorRoot)).toBeNull();
    expect(mockUseSubscription).toHaveBeenCalledTimes(1);
    expect(subscriptionCalls[0]!.contract).toBe(muxPendingSteersSub);
    expect(subscriptionCalls[0]!.input).toEqual({ agentId: "agent-1" });
  });

  it("subscribes for live Mux agents, renders null when empty, shows ComposerPill on items, and clears when drained", async () => {
    const { MuxPendingSteersPill } = await loadModule();
    const props = makePillProps({ agentId: "agent-pi-1" });
    const root = createInstance(MuxPendingSteersPill, props);

    // Initial render before events: subscribed, renders null.
    expect(renderInstance(root)).toBeNull();
    expect(mockUseSubscription).toHaveBeenCalledTimes(1);
    expect(subscriptionCalls[0]!.contract).toBe(muxPendingSteersSub);
    expect(subscriptionCalls[0]!.input).toEqual({ agentId: "agent-pi-1" });

    // Empty snapshot arrives -> still null.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-pi-1",
      harness: "pi",
      harnessLabel: "Pi",
      items: [],
      terminalEditHint: null,
    });
    expect(renderInstance(root)).toBeNull();

    // Two steers arrive -> renders ComposerPill with Clock icon and count.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-pi-1",
      harness: "pi",
      harnessLabel: "Pi",
      items: [
        { id: "s1", text: "  First follow-up  ", queuedAt: "2026-12-11T10:00:00.000Z" },
        { id: "s2", text: "Second follow-up", queuedAt: "2026-12-11T10:00:05.000Z" },
      ],
      terminalEditHint: "Press Option+Up in Pi to edit queued messages.",
    });
    const pill = renderInstance(root) as ElementNode;
    expect(pill).not.toBeNull();
    expect(pill.type).toBe("ComposerPill");
    expect(pill.props).toMatchObject({
      icon: "Clock",
      label: "Queued (2)",
      title: "2 messages queued in Pi",
      onPress: expect.any(Function),
    });

    // Items drain to 1 -> count updates and singular tooltip used.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-pi-1",
      harness: "pi",
      harnessLabel: "Pi",
      items: [{ id: "s2", text: "Second follow-up", queuedAt: "2026-12-11T10:00:05.000Z" }],
      terminalEditHint: "Press Option+Up in Pi to edit queued messages.",
    });
    const onePill = renderInstance(root) as ElementNode;
    expect(onePill.props).toMatchObject({
      label: "Queued (1)",
      title: "1 message queued in Pi",
    });

    // Items drain to empty -> pill clears cleanly.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-pi-1",
      harness: "pi",
      harnessLabel: "Pi",
      items: [],
      terminalEditHint: null,
    });
    expect(renderInstance(root)).toBeNull();
  });

  it("opens popover displaying queued items, terminalEditHint, Paseo queue tip, and live updates", async () => {
    const { MuxPendingSteersPill, PASEO_QUEUE_TIP, PENDING_STEERS_SUBTITLE } = await loadModule();
    const openPopover = vi.fn();
    const props = makePillProps({ agentId: "agent-pop", openPopover });
    const pillRoot = createInstance(MuxPendingSteersPill, props);
    renderInstance(pillRoot);

    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-pop",
      harness: "pi",
      harnessLabel: "Pi",
      items: [
        { id: "s1", text: "  Fix the flaky test\r\nwith retries  ", queuedAt: "2026-12-11T10:00:00.000Z" },
        { id: "s2", text: "Run typecheck after", queuedAt: "2026-12-11T10:00:04.000Z" },
      ],
      terminalEditHint: "Press Option+Up in Pi to recall and edit queued messages.",
    });

    const pill = renderInstance(pillRoot) as ElementNode;
    (pill.props!.onPress as () => void)();
    expect(openPopover).toHaveBeenCalledTimes(1);

    const PopoverComponent = openPopover.mock.calls[0]![0] as (p: Record<string, unknown>) => unknown;
    expect(typeof PopoverComponent).toBe("function");

    const popoverRoot = createInstance(PopoverComponent, {
      agentId: "agent-pop",
      workspaceId: "ws-1",
      theme: lightTheme,
      host: { id: "local", label: "Local" },
      layout: { compact: false, platform: "web" },
      close: vi.fn(),
      openScreen: vi.fn(),
    });
    const popoverTree = renderInstance(popoverRoot) as ElementNode;
    // Host PluginPopoverSurface owns popover width (minWidth 280 / maxWidth 420); no hard-coded 340px width.
    const rootStyle = popoverTree.props?.style as { width?: unknown; maxWidth?: unknown };
    expect(rootStyle.width).toBeUndefined();
    expect(rootStyle.maxWidth).toBe("100%");

    // Bounded ScrollView contains the queued items.
    const scrollViews = collectElements(popoverTree, (el) => el.type === "ScrollView");
    expect(scrollViews).toHaveLength(1);
    expect((scrollViews[0]!.props?.style as { maxHeight?: number })?.maxHeight).toBeGreaterThan(0);

    const texts = collectText(popoverTree);
    expect(texts).toContain("Queued in Pi (2)");
    expect(texts).toContain(PENDING_STEERS_SUBTITLE);
    expect(texts).toContain("#1");
    expect(texts).toContain("Fix the flaky test\nwith retries");
    expect(texts).toContain("#2");
    expect(texts).toContain("Run typecheck after");
    expect(texts).toContain("Press Option+Up in Pi to recall and edit queued messages.");
    expect(texts).toContain(PASEO_QUEUE_TIP);

    // Live update while popover is open: item 1 drains and hint becomes null.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-pop",
      harness: "pi",
      harnessLabel: null,
      items: [{ id: "s2", text: "Run typecheck after", queuedAt: "2026-12-11T10:00:04.000Z" }],
      terminalEditHint: null,
    });
    const updatedTexts = collectText(renderInstance(popoverRoot));
    expect(updatedTexts).toContain("Queued in terminal (1)");
    expect(updatedTexts).toContain("#1");
    expect(updatedTexts).toContain("Run typecheck after");
    expect(updatedTexts).not.toContain("Press Option+Up in Pi to recall and edit queued messages.");
    expect(updatedTexts).toContain(PASEO_QUEUE_TIP);

    // Queue drains completely while popover is open -> empty state instead of stale items.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-pop",
      harness: "pi",
      harnessLabel: "Pi",
      items: [],
      terminalEditHint: null,
    });
    const drainedTexts = collectText(renderInstance(popoverRoot));
    expect(drainedTexts).toContain("Queued in Pi (0)");
    expect(drainedTexts).toContain("No messages currently queued.");
    expect(drainedTexts).toContain(PASEO_QUEUE_TIP);
  });

  it("resets state when agentId changes and ignores stale events from the previous agent", async () => {
    const { MuxPendingSteersPill } = await loadModule();
    const root = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-a" }));
    renderInstance(root);

    const onEventA = subscriptionCalls.at(-1)!.onEvent;
    onEventA({
      agentId: "agent-a",
      harness: "pi",
      harnessLabel: "Pi",
      items: [{ id: "a1", text: "Message for A", queuedAt: "2026-12-11T10:00:00.000Z" }],
      terminalEditHint: null,
    });
    expect((renderInstance(root) as ElementNode).props).toMatchObject({ label: "Queued (1)" });

    // Switch to agent-b: pill immediately clears (no stale A pill flash) and re-subscribes for agent-b.
    root.props = makePillProps({ agentId: "agent-b" });
    expect(renderInstance(root)).toBeNull();
    expect(subscriptionCalls.at(-1)!.input).toEqual({ agentId: "agent-b" });

    // Stale event tagged with agent-a sent into agent-b's callback is ignored.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-a",
      harness: "pi",
      harnessLabel: "Pi",
      items: [{ id: "a2", text: "Stale message for A", queuedAt: "2026-12-11T10:00:01.000Z" }],
      terminalEditHint: null,
    });
    expect(renderInstance(root)).toBeNull();

    // Event for agent-b displays properly.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-b",
      harness: "codex",
      harnessLabel: "Codex",
      items: [{ id: "b1", text: "Message for B", queuedAt: "2026-12-11T10:00:02.000Z" }],
      terminalEditHint: null,
    });
    expect((renderInstance(root) as ElementNode).props).toMatchObject({
      label: "Queued (1)",
      title: "1 message queued in Codex",
    });
  });

  it("clears displayed pill if subscription transitions into error state", async () => {
    const { MuxPendingSteersPill } = await loadModule();
    const root = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-err" }));
    renderInstance(root);

    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-err",
      harness: "pi",
      harnessLabel: "Pi",
      items: [{ id: "s1", text: "Queued before error", queuedAt: "2026-12-11T10:00:00.000Z" }],
      terminalEditHint: null,
    });
    expect((renderInstance(root) as ElementNode).props).toMatchObject({ label: "Queued (1)" });

    mockSubscriptionState = { status: "error", error: new Error("connection lost") };
    expect(renderInstance(root)).toBeNull();
  });

  it("formats copy-all text and resolves attach vs overview terminal actions cleanly", async () => {
    const { formatPendingSteersCopyAll, resolvePendingSteersTerminalAction } = await loadModule();

    expect(
      formatPendingSteersCopyAll([
        { text: "  First line\r\nsecond  " },
        { text: "   " },
        { text: "Third" },
      ]),
    ).toBe("First line\nsecond\n\nThird");

    // Local attachable herdr-core & tmux panes with cwd -> Open in terminal
    expect(
      resolvePendingSteersTerminalAction({
        terminalId: "hc:t3",
        cwd: "/repo/app",
        canOpenWorkspace: true,
        canResolveHome: false,
        canOpenScreen: true,
      }),
    ).toEqual({ mode: "attach", terminalId: "hc:t3", cwd: "/repo/app", remote: false, label: "Open in terminal" });

    expect(
      resolvePendingSteersTerminalAction({
        terminalId: "tmux:%12",
        cwd: "/repo/app",
        canOpenWorkspace: true,
        canResolveHome: false,
        canOpenScreen: true,
      }),
    ).toEqual({ mode: "attach", terminalId: "tmux:%12", cwd: "/repo/app", remote: false, label: "Open in terminal" });

    // Remote herdr-core pane requires home resolution to attach directly, otherwise falls back to Open in Mux
    expect(
      resolvePendingSteersTerminalAction({
        terminalId: "hc:homelab/t9",
        cwd: null,
        canOpenWorkspace: true,
        canResolveHome: true,
        canOpenScreen: true,
      }),
    ).toEqual({ mode: "attach", terminalId: "hc:homelab/t9", cwd: null, remote: true, label: "Open in terminal" });

    expect(
      resolvePendingSteersTerminalAction({
        terminalId: "hc:homelab/t9",
        cwd: null,
        canOpenWorkspace: true,
        canResolveHome: false,
        canOpenScreen: true,
      }),
    ).toEqual({ mode: "overview", terminalId: "hc:homelab/t9", label: "Open in Mux" });

    // Rex or missing local cwd falls back to Open in Mux
    expect(
      resolvePendingSteersTerminalAction({
        terminalId: "rex:block:1111-2222",
        cwd: "/repo/app",
        canOpenWorkspace: true,
        canResolveHome: true,
        canOpenScreen: true,
      }),
    ).toEqual({ mode: "overview", terminalId: "rex:block:1111-2222", label: "Open in Mux" });

    expect(
      resolvePendingSteersTerminalAction({
        terminalId: "tmux:%12",
        cwd: null,
        canOpenWorkspace: true,
        canResolveHome: true,
        canOpenScreen: true,
      }),
    ).toEqual({ mode: "overview", terminalId: "tmux:%12", label: "Open in Mux" });

    expect(
      resolvePendingSteersTerminalAction({
        terminalId: null,
        cwd: "/repo/app",
        canOpenWorkspace: true,
        canResolveHome: true,
        canOpenScreen: true,
      }),
    ).toBeNull();
  });

  it("supports per-item Copy, Copy all when >1 item, and enforces >= 44pt touch targets in compact mode", async () => {
    mockCopyTextSupported = true;
    mockToastSupported = true;

    const { MuxPendingSteersPill } = await loadModule();
    const openPopover = vi.fn();
    const pillRoot = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-copy", openPopover }));
    renderInstance(pillRoot);

    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-copy",
      harness: "pi",
      harnessLabel: "Pi",
      items: [
        { id: "s1", text: "  First msg\r\nline 2  ", queuedAt: "2026-12-11T10:00:00.000Z" },
        { id: "s2", text: "Second msg", queuedAt: "2026-12-11T10:00:04.000Z" },
      ],
      terminalEditHint: null,
    });

    const pill = renderInstance(pillRoot) as ElementNode;
    (pill.props!.onPress as () => void)();
    const PopoverComponent = openPopover.mock.calls[0]![0] as (p: Record<string, unknown>) => unknown;

    const popoverRoot = createInstance(PopoverComponent, {
      agentId: "agent-copy",
      workspaceId: "ws-1",
      theme: darkTheme,
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "ios" },
      close: vi.fn(),
      openScreen: vi.fn(),
    });
    const tree = renderInstance(popoverRoot);
    const pressables = collectElements(tree, (el) => el.type === "Pressable");

    const flattenStyle = (entries: unknown): Record<string, unknown> => {
      if (!Array.isArray(entries)) return (entries as Record<string, unknown>) ?? {};
      return Object.assign({}, ...entries.filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object"));
    };

    const copy1 = pressables.find((el) => el.props?.accessibilityLabel === "Copy queued message #1")!;
    const copy2 = pressables.find((el) => el.props?.accessibilityLabel === "Copy queued message #2")!;
    const copyAll = pressables.find((el) => el.props?.accessibilityLabel === "Copy all queued messages")!;
    expect(copy1).toBeDefined();
    expect(copy2).toBeDefined();
    expect(copyAll).toBeDefined();

    // All compact buttons meet >= 44pt touch target.
    expect(flattenStyle((copy1.props!.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }))).toMatchObject({
      minWidth: 44,
      minHeight: 44,
    });
    expect(flattenStyle((copyAll.props!.style as (s: { pressed: boolean }) => unknown[])({ pressed: false }))).toMatchObject({
      minHeight: 44,
    });

    (copy1.props!.onPress as () => void)();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mockCopyText).toHaveBeenCalledWith("First msg\nline 2");
    expect(mockToast.show).toHaveBeenCalledWith("Copied queued message #1", { variant: "success" });

    (copyAll.props!.onPress as () => void)();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mockCopyText).toHaveBeenLastCalledWith("First msg\nline 2\n\nSecond msg");
    expect(mockToast.show).toHaveBeenLastCalledWith("Copied 2 queued messages", { variant: "success" });

    // Clipboard failure shows error toast cleanly.
    mockCopyText.mockRejectedValueOnce(new Error("clipboard denied"));
    (copy2.props!.onPress as () => void)();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mockToast.error).toHaveBeenCalledWith("Couldn't copy. Select the text instead.");

    // Draining to 1 item hides Copy all while preserving Copy #1.
    subscriptionCalls.at(-1)!.onEvent({
      agentId: "agent-copy",
      harness: "pi",
      harnessLabel: "Pi",
      items: [{ id: "s2", text: "Second msg", queuedAt: "2026-12-11T10:00:04.000Z" }],
      terminalEditHint: null,
    });
    const oneItemTree = renderInstance(popoverRoot);
    const oneItemPressables = collectElements(oneItemTree, (el) => el.type === "Pressable");
    expect(oneItemPressables.find((el) => el.props?.accessibilityLabel === "Copy queued message #1")).toBeDefined();
    expect(oneItemPressables.find((el) => el.props?.accessibilityLabel === "Copy all queued messages")).toBeUndefined();
  });

  it("opens and focuses the attached terminal tab for local hc:/tmux: panes and remote hc: panes, and falls back to Open in Mux for Rex", async () => {
    mockPaseoSupported = true;
    mockRpcSupported = true;
    mockToastSupported = true;

    const { MuxPendingSteersPill } = await loadModule();

    // 1. Local attachable hc: pane resolved via agent persistence + workspace cwd fallback
    const terminalCreate = vi.fn(async () => ({ id: "term-created-1" }));
    const workspacesOpen = vi.fn(async () => ({
      id: "ws-local",
      terminals: { create: terminalCreate },
    }));
    const layoutOpen = vi.fn(() => ({ tabId: "tab-term-1", paneId: "main" }));
    const unregisterLayout = registerWorkspaceLayout(() => ({
      workspaceId: "ws-local",
      open: layoutOpen,
      focus: vi.fn(),
      close: vi.fn(),
      move: vi.fn(),
      closePane: vi.fn(),
      explorer: { show: vi.fn(), hide: vi.fn(), toggle: vi.fn() },
      get: () => ({ panes: [], tabs: [], focusedPaneId: null, focusedTabId: null, explorer: { visible: false } }),
      subscribe: vi.fn(() => () => {}),
    }));

    mockPaseo = {
      agents: {
        ref: (id: string) => ({
          current: () =>
            id === "agent-hc"
              ? {
                  id,
                  provider: "mux-pi",
                  persistence: {
                    metadata: {
                      pluginProviderPersistence: {
                        version: 1,
                        data: { terminalId: "hc:t7", harness: "pi" },
                      },
                    },
                  },
                }
              : null,
        }),
      },
      workspaces: {
        ref: (id: string) => ({
          current: () => (id === "ws-local" ? { cwd: "/Users/yue/repo" } : null),
        }),
        open: workspacesOpen,
      },
    };

    try {
      const openPopover = vi.fn();
      const pillRoot = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-hc", openPopover }));
      renderInstance(pillRoot);
      subscriptionCalls.at(-1)!.onEvent({
        agentId: "agent-hc",
        harness: "pi",
        harnessLabel: "Pi",
        items: [{ id: "s1", text: "Check build", queuedAt: "2026-12-11T10:00:00.000Z" }],
        terminalEditHint: null,
      });
      const pill = renderInstance(pillRoot) as ElementNode;
      (pill.props!.onPress as () => void)();
      const PopoverComponent = openPopover.mock.calls[0]![0] as (p: Record<string, unknown>) => unknown;

      const close = vi.fn();
      const openScreen = vi.fn();
      const popoverRoot = createInstance(PopoverComponent, {
        agentId: "agent-hc",
        workspaceId: "ws-local",
        theme: darkTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: true, platform: "ios" },
        close,
        openScreen,
      });
      const tree = renderInstance(popoverRoot);
      const jumpBtn = collectElements(tree, (el) => el.type === "Pressable").find(
        (el) => el.props?.accessibilityLabel === "Open in terminal",
      )!;
      expect(jumpBtn).toBeDefined();
      expect(collectText(jumpBtn)).toContain("Open in terminal");

      (jumpBtn.props!.onPress as () => void)();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(workspacesOpen).toHaveBeenCalledExactlyOnceWith("/Users/yue/repo");
      expect(terminalCreate).toHaveBeenCalledExactlyOnceWith({
        name: "herdr-core: Pi",
        command: "herdr-core",
        args: ["attach", "t7"],
      });
      expect(layoutOpen).toHaveBeenCalledExactlyOnceWith({
        panelId: TERMINAL_PANEL_ID,
        params: { terminalId: "term-created-1" },
      });
      expect(close).toHaveBeenCalledTimes(1);
      expect(openScreen).not.toHaveBeenCalled();

      // 2. Remote hc: pane resolves daemon home via muxFoldersSuggestRpc
      workspacesOpen.mockClear();
      terminalCreate.mockClear();
      layoutOpen.mockClear();
      close.mockClear();
      mockSuggestFolders = vi.fn(async () => ({ resolved: "/Users/yue" }));
      mockPaseo = {
        agents: {
          ref: () => ({
            current: () => ({
              id: "agent-remote",
              provider: "mux-pi",
              metadata: { mux: { version: 1, terminalId: "hc:homelab/t9", harness: "pi" } },
            }),
          }),
        },
        workspaces: {
          ref: () => ({ current: () => null }),
          open: workspacesOpen,
        },
      };
      const remotePopover = createInstance(PopoverComponent, {
        agentId: "agent-remote",
        workspaceId: "ws-local",
        theme: darkTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        close,
        openScreen,
      });
      const remoteTree = renderInstance(remotePopover);
      const remoteJump = collectElements(remoteTree, (el) => el.type === "Pressable").find(
        (el) => el.props?.accessibilityLabel === "Open in terminal",
      )!;
      expect(remoteJump).toBeDefined();
      (remoteJump.props!.onPress as () => void)();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(mockSuggestFolders).toHaveBeenCalledExactlyOnceWith({ query: "~" });
      expect(workspacesOpen).toHaveBeenCalledExactlyOnceWith("/Users/yue");
      expect(terminalCreate).toHaveBeenCalledExactlyOnceWith({
        name: "herdr-core: Terminal",
        command: "herdr-core",
        args: ["attach", "homelab/t9"],
      });
      expect(layoutOpen).toHaveBeenCalledExactlyOnceWith({
        panelId: TERMINAL_PANEL_ID,
        params: { terminalId: "term-created-1" },
      });
      expect(close).toHaveBeenCalledTimes(1);

      // 3. Attach error surfaces via toast.error without closing the popover
      close.mockClear();
      mockToast.error.mockClear();
      workspacesOpen.mockRejectedValueOnce(new Error("daemon disconnected"));
      (remoteJump.props!.onPress as () => void)();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(mockToast.error).toHaveBeenCalledExactlyOnceWith("daemon disconnected");
      expect(close).not.toHaveBeenCalled();

      // 4. Rex pane (not directly attachable) falls back to Open in Mux
      close.mockClear();
      openScreen.mockClear();
      mockPaseo = {
        agents: {
          ref: () => ({
            current: () => ({
              id: "agent-rex",
              provider: "mux-pi",
              cwd: "/Users/yue/repo",
              metadata: { mux: { version: 1, terminalId: "rex:block:abcd-1234", harness: "pi" } },
            }),
          }),
        },
        workspaces: {
          ref: () => ({ current: () => ({ cwd: "/Users/yue/repo" }) }),
          open: workspacesOpen,
        },
      };
      const rexPopover = createInstance(PopoverComponent, {
        agentId: "agent-rex",
        workspaceId: "ws-local",
        theme: darkTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        close,
        openScreen,
      });
      const rexTree = renderInstance(rexPopover);
      const rexJump = collectElements(rexTree, (el) => el.type === "Pressable").find(
        (el) => el.props?.accessibilityLabel === "Open in Mux",
      )!;
      expect(rexJump).toBeDefined();
      expect(collectText(rexJump)).toContain("Open in Mux");
      await (rexJump.props!.onPress as () => Promise<void>)();
      expect(openScreen).toHaveBeenCalledExactlyOnceWith({
        screenId: OVERVIEW_SCREEN_ID,
        params: { focus: "rex:block:abcd-1234" },
      });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      unregisterLayout();
    }
  });

  it("resolves Open in terminal from useAgent metadata and cwd even when paseo.agents.ref lacks current()", async () => {
    const { MuxPendingSteersPill } = await loadModule();
    mockProvider = "mux-claude";
    mockAgentCwd = "/Users/yue/work";
    mockAgentMetadata = { mux: { version: 1, terminalId: "tmux:%7", harness: "claude" } };
    mockPaseoSupported = true;
    const terminalCreate = vi.fn(async () => ({ id: "term-hook-1" }));
    const workspacesOpen = vi.fn(async () => ({
      id: "ws-hook",
      terminals: { create: terminalCreate },
    }));
    // Real Paseo 0.21.x `paseo.agents.ref()` exposes command methods, not `.current()`.
    mockPaseo = {
      agents: { ref: () => ({ refresh: vi.fn() }) },
      workspaces: { open: workspacesOpen },
    };

    const openPopover = vi.fn();
    const pill = createInstance(MuxPendingSteersPill, makePillProps({ agentId: "agent-hook", openPopover }));
    renderInstance(pill);
    subscriptionCalls[0]!.onEvent({
      agentId: "agent-hook",
      harness: "claude",
      harnessLabel: "Claude Code",
      terminalEditHint: null,
      items: [{ id: "steer-hook-1", text: "queued via hook", queuedAt: "2026-12-12T00:00:00.000Z" }],
    });
    const pillTree = renderInstance(pill);
    const pillEl = collectElements(pillTree, (el) => el.type === "ComposerPill")[0]!;
    (pillEl.props!.onPress as () => void)();
    const PopoverComponent = openPopover.mock.calls[0]![0] as (props: Record<string, unknown>) => unknown;

    const popover = createInstance(PopoverComponent, {
      agentId: "agent-hook",
      workspaceId: "ws-hook",
      theme: darkTheme,
      host: { id: "local", label: "Local" },
      layout: { compact: false, platform: "web" },
      close: vi.fn(),
      openScreen: vi.fn(),
    });
    const tree = renderInstance(popover);
    const openBtn = collectElements(tree, (el) => el.type === "Pressable").find(
      (el) => el.props?.accessibilityLabel === "Open in terminal",
    );
    expect(openBtn).toBeDefined();
    expect(collectText(openBtn)).toContain("Open in terminal");
  });
});
