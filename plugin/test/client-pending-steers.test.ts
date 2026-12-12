import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import { muxPendingSteersSub, type PendingSteersSnapshot } from "../shared/pending-steers.js";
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
let mockSubscriptionSupported = true;
let mockSubscriptionState: { status: "connecting" } | { status: "live" } | { status: "closed" } | { status: "error"; error: Error } = {
  status: "live",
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
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (
    _agentId: string,
    selector?: (agent: { provider: string; archivedAt?: string | null }) => unknown,
  ) => {
    if (mockProvider === null) return null;
    const snap = { provider: mockProvider, archivedAt: mockArchivedAt };
    return selector ? selector(snap) : snap;
  },
  get useSubscription() {
    return mockSubscriptionSupported ? mockUseSubscription : undefined;
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill",
  Icon: "Icon",
  ScrollView: "ScrollView",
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
  mockSubscriptionSupported = true;
  mockSubscriptionState = { status: "live" };
  subscriptionCalls.length = 0;
  mockUseSubscription.mockClear();
  resetAllMounted();
});

afterEach(() => {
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
});
