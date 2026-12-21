import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import type { ThemeColors } from "../client/ui/theme-colors.js";
import { CHAT_CLOSE_PANEL_RPC_NAME } from "../shared/persisted-names.js";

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

interface MockAgentSnapshot {
  id: string;
  provider: string;
  workspaceId?: string | null;
  status?: string | null;
  archivedAt?: string | null;
  lastError?: string | null;
  runtimeInfo?: { model?: string | null; thinkingOptionId?: string | null } | null;
  cwd?: string | null;
  title?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}

const mockAgentSnapshots = new Map<string, MockAgentSnapshot | null>();
const mockFullAgents = new Map<string, MockAgentSnapshot | null>();
const mockAgentUpdateHandlers = new Map<
  string,
  Set<(update: { kind: string; agent?: MockAgentSnapshot; agentId?: string }) => void>
>();

const mockAgentRefresh = vi.fn(async (agentId: string) => {
  const full = mockFullAgents.get(agentId) ?? null;
  return full ? { agent: full } : null;
});
const mockClosePanelRpc = vi.fn(
  async (_input: unknown): Promise<unknown> => ({ result: "closed" }),
);
const mockToastError = vi.fn();
const mockToastShow = vi.fn();
let mockClosePanelRpcSupported = true;
let mockToastSupported = true;
let mockPaseoInstance: Record<string, unknown>;

function makeMockPaseo() {
  return {
    agents: {
      list: vi.fn(),
      ref: (agentId: string) => ({
        id: agentId,
        current: () => null,
        refresh: () => mockAgentRefresh(agentId),
        subscribe: (
          handler: (update: { kind: string; agent?: MockAgentSnapshot; agentId?: string }) => void,
        ) => {
          let set = mockAgentUpdateHandlers.get(agentId);
          if (!set) {
            set = new Set();
            mockAgentUpdateHandlers.set(agentId, set);
          }
          set.add(handler);
          return () => {
            set?.delete(handler);
          };
        },
      }),
    },
    providers: {
      listModels: vi.fn(async () => ({ models: [] })),
      refresh: vi.fn(async () => ({})),
    },
  };
}

mockPaseoInstance = makeMockPaseo();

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
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
  Platform: { OS: "web", select: (opts: { default?: string }) => opts.default ?? "monospace" },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (agentId: string, selector?: (agent: MockAgentSnapshot) => unknown) => {
    const snap = mockAgentSnapshots.get(agentId) ?? null;
    if (!snap) return null;
    return selector ? selector(snap) : snap;
  },
  usePaseo: () => mockPaseoInstance,
  useRpc: (contract?: { name?: string }) => {
    if (contract?.name === CHAT_CLOSE_PANEL_RPC_NAME) {
      return mockClosePanelRpcSupported ? mockClosePanelRpc : undefined;
    }
    return undefined;
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill",
  Icon: "Icon",
  useToast: () => (mockToastSupported ? { error: mockToastError, show: mockToastShow } : undefined),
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

const darkTheme = { colors: DARK_COLORS } as unknown as PluginTheme;

async function loadClosePanelModule() {
  const modPath = "../client/close-panel-pill.js";
  return (await import(modPath)) as {
    needsClosePanel: (overlay: "closed" | "open" | "unknown" | null | undefined) => boolean;
    MuxClosePanelPill: (props: Record<string, unknown>) => unknown;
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

function makeMuxMetadata(terminalOverlay?: "closed" | "open" | "unknown") {
  return {
    mux: {
      version: 1,
      backend: "herdr-core",
      terminalId: "hc:t1",
      paneId: "hc:t1",
      workspaceId: "hc:ws:1",
      harness: "claude",
      outcome: "active",
      sessionRef: null,
      ...(terminalOverlay !== undefined ? { terminalOverlay } : {}),
    },
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("MuxClosePanelPill", () => {
  beforeEach(() => {
    resetAllMounted();
    mockAgentSnapshots.clear();
    mockFullAgents.clear();
    mockAgentUpdateHandlers.clear();
    mockAgentRefresh.mockClear();
    mockClosePanelRpc.mockReset();
    mockClosePanelRpc.mockResolvedValue({ result: "closed" });
    mockToastError.mockClear();
    mockToastShow.mockClear();
    mockClosePanelRpcSupported = true;
    mockToastSupported = true;
    mockPaseoInstance = makeMockPaseo();
  });

  afterEach(() => {
    resetAllMounted();
  });

  it("evaluates needsClosePanel for open, unknown, closed, and absent overlay states", async () => {
    const { needsClosePanel } = await loadClosePanelModule();
    expect(needsClosePanel("open")).toBe(true);
    expect(needsClosePanel("unknown")).toBe(true);
    expect(needsClosePanel("closed")).toBe(false);
    expect(needsClosePanel(null)).toBe(false);
    expect(needsClosePanel(undefined)).toBe(false);
  });

  it("shows only for live Mux chats with open or unknown terminalOverlay and stays hidden for closed, absent, archived, or non-Mux chats", async () => {
    const { MuxClosePanelPill } = await loadClosePanelModule();
    expect(typeof MuxClosePanelPill).toBe("function");

    // Non-Mux native chat -> hidden.
    mockAgentSnapshots.set("native-1", {
      id: "native-1",
      provider: "claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("open"),
    });
    expect(renderInstance(createInstance(MuxClosePanelPill, makePillProps({ agentId: "native-1" })))).toBeNull();

    // Archived Mux chat -> hidden.
    mockAgentSnapshots.set("arch-1", {
      id: "arch-1",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      archivedAt: "2026-12-12T00:00:00Z",
      metadata: makeMuxMetadata("open"),
    });
    expect(renderInstance(createInstance(MuxClosePanelPill, makePillProps({ agentId: "arch-1" })))).toBeNull();

    // Older server without terminalOverlay in metadata -> hidden.
    mockAgentSnapshots.set("legacy-1", {
      id: "legacy-1",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata(),
    });
    expect(renderInstance(createInstance(MuxClosePanelPill, makePillProps({ agentId: "legacy-1" })))).toBeNull();

    // Closed overlay -> hidden.
    mockAgentSnapshots.set("closed-1", {
      id: "closed-1",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("closed"),
    });
    expect(renderInstance(createInstance(MuxClosePanelPill, makePillProps({ agentId: "closed-1" })))).toBeNull();

    // Open overlay -> visible.
    mockAgentSnapshots.set("open-1", {
      id: "open-1",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("open"),
    });
    const openPill = renderInstance(
      createInstance(MuxClosePanelPill, makePillProps({ agentId: "open-1" })),
    ) as ElementNode;
    expect(openPill).not.toBeNull();
    expect(openPill.type).toBe("ComposerPill");
    expect(openPill.props).toMatchObject({
      icon: "X",
      label: "Close panel",
      title: "Send Esc to close the open panel in the terminal",
      disabled: false,
      onPress: expect.any(Function),
    });

    // Unknown overlay -> visible with "may be open" tooltip.
    mockAgentSnapshots.set("unk-1", {
      id: "unk-1",
      provider: "mux-codex",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("unknown"),
    });
    const unknownPill = renderInstance(
      createInstance(MuxClosePanelPill, makePillProps({ agentId: "unk-1" })),
    ) as ElementNode;
    expect(unknownPill).not.toBeNull();
    expect(unknownPill.props).toMatchObject({
      icon: "X",
      label: "Close panel",
      title: "Send Esc to close a panel that may be open in the terminal",
      disabled: false,
    });
  });

  it("updates visibility live when ref.subscribe delivers terminalOverlay transitions", async () => {
    const { MuxClosePanelPill } = await loadClosePanelModule();

    // Snapshot without metadata (Paseo 0.20/0.21 shape); detail arrives via ref.refresh / ref.subscribe.
    mockAgentSnapshots.set("live-1", {
      id: "live-1",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
    });
    mockFullAgents.set("live-1", {
      id: "live-1",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("closed"),
    });

    const root = createInstance(MuxClosePanelPill, makePillProps({ agentId: "live-1" }));
    expect(renderInstance(root)).toBeNull();
    await flushMicrotasks();
    expect(renderInstance(root)).toBeNull();

    // Push live upsert with terminalOverlay: "open".
    const handlers = mockAgentUpdateHandlers.get("live-1");
    expect(handlers && handlers.size > 0).toBe(true);
    for (const h of handlers!) {
      h({
        kind: "upsert",
        agent: {
          id: "live-1",
          provider: "mux-claude",
          workspaceId: "ws-1",
          status: "idle",
          metadata: makeMuxMetadata("open"),
        },
      });
    }
    const pill = renderInstance(root) as ElementNode;
    expect(pill).not.toBeNull();
    expect(pill.props).toMatchObject({ label: "Close panel", disabled: false });

    // Push live upsert back to "closed".
    for (const h of handlers!) {
      h({
        kind: "upsert",
        agent: {
          id: "live-1",
          provider: "mux-claude",
          workspaceId: "ws-1",
          status: "idle",
          metadata: makeMuxMetadata("closed"),
        },
      });
    }
    expect(renderInstance(root)).toBeNull();
  });

  it("shows progress while RPC runs, prevents double-clicks, calls mux.chat.close-panel, and hides after closed", async () => {
    const { MuxClosePanelPill } = await loadClosePanelModule();
    const deferred = createDeferred<{ result: "closed" }>();
    mockClosePanelRpc.mockReturnValueOnce(deferred.promise);

    mockAgentSnapshots.set("a-close", {
      id: "a-close",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("open"),
    });
    mockFullAgents.set("a-close", {
      id: "a-close",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("closed"),
    });

    const root = createInstance(MuxClosePanelPill, makePillProps({ agentId: "a-close" }));
    const pill = renderInstance(root) as ElementNode;
    expect(pill).not.toBeNull();

    // First click triggers RPC and immediately blocks rapid double-clicks.
    const onPress = pill.props!.onPress as () => void;
    onPress();
    onPress();
    expect(mockClosePanelRpc).toHaveBeenCalledExactlyOnceWith({ agentId: "a-close" });

    // Loading state while in flight.
    const loadingPill = renderInstance(root) as ElementNode;
    expect(loadingPill.props).toMatchObject({
      label: "Closing…",
      title: "Closing panel in the terminal…",
      disabled: true,
    });
    (loadingPill.props!.onPress as () => void)();
    expect(mockClosePanelRpc).toHaveBeenCalledTimes(1);

    // Resolve "closed" -> pill hides immediately even before metadata snapshot updates, and requests refresh.
    deferred.resolve({ result: "closed" });
    await flushMicrotasks();
    expect(renderInstance(root)).toBeNull();
    expect(mockAgentRefresh).toHaveBeenCalledWith("a-close");
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockToastShow).not.toHaveBeenCalled();

    // After metadata settles to closed and later opens a new panel, pill re-appears cleanly.
    mockAgentSnapshots.set("a-close", {
      id: "a-close",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("closed"),
    });
    expect(renderInstance(root)).toBeNull();

    mockAgentSnapshots.set("a-close", {
      id: "a-close",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("open"),
    });
    const reopenedPill = renderInstance(root) as ElementNode;
    expect(reopenedPill).not.toBeNull();
    expect(reopenedPill.props).toMatchObject({ label: "Close panel", disabled: false });
  });

  it("hides silently on not_open and shows toasts with reasons for still_open, unknown, refused, and RPC errors", async () => {
    const { MuxClosePanelPill } = await loadClosePanelModule();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockAgentSnapshots.set("a-outcomes", {
        id: "a-outcomes",
        provider: "mux-codex",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });

      const root = createInstance(MuxClosePanelPill, makePillProps({ agentId: "a-outcomes" }));

      // 1. still_open -> warning toast with returned reason; pill stays visible for second click (2-Esc panel).
      const stillOpenReason =
        "Sent Esc, but the panel is still open. Click Close panel again if it needs another Esc, or close it in the terminal.";
      mockClosePanelRpc.mockResolvedValueOnce({ result: "still_open", reason: stillOpenReason });
      const pill1 = renderInstance(root) as ElementNode;
      (pill1.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastShow).toHaveBeenLastCalledWith(stillOpenReason, { variant: "warning" });
      expect(mockToastError).not.toHaveBeenCalled();
      const pillAfterStillOpen = renderInstance(root) as ElementNode;
      expect(pillAfterStillOpen).not.toBeNull();
      expect(pillAfterStillOpen.props).toMatchObject({ label: "Close panel", disabled: false });

      // 2. unknown -> warning toast with returned reason; pill stays visible.
      const unknownReason = "Sent Esc, but the terminal screen could not be read; check the terminal.";
      mockClosePanelRpc.mockResolvedValueOnce({ result: "unknown", reason: unknownReason });
      (pillAfterStillOpen.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastShow).toHaveBeenLastCalledWith(unknownReason, { variant: "warning" });
      const pillAfterUnknown = renderInstance(root) as ElementNode;
      expect(pillAfterUnknown).not.toBeNull();
      expect(pillAfterUnknown.props).toMatchObject({ label: "Close panel", disabled: false });

      // 3. refused -> error toast with returned reason; pill stays visible.
      const refusedReason = "Agent is working; cannot send Esc to close a panel.";
      mockClosePanelRpc.mockResolvedValueOnce({ result: "refused", reason: refusedReason });
      (pillAfterUnknown.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastError).toHaveBeenLastCalledWith(refusedReason);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(refusedReason));
      const pillAfterRefused = renderInstance(root) as ElementNode;
      expect(pillAfterRefused).not.toBeNull();
      expect(pillAfterRefused.props).toMatchObject({ label: "Close panel", disabled: false });

      // 4. RPC rejection -> error toast with cleaned message; pill stays visible.
      mockClosePanelRpc.mockRejectedValueOnce(
        new Error("Backend timeout requestType=plugin.rpc.invoke.request code=handler_error"),
      );
      (pillAfterRefused.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(mockToastError).toHaveBeenLastCalledWith("Close panel failed: Backend timeout");
      const pillAfterError = renderInstance(root) as ElementNode;
      expect(pillAfterError).not.toBeNull();
      expect(pillAfterError.props).toMatchObject({ label: "Close panel", disabled: false });

      // 5. not_open -> hides silently without a new toast.
      const showCountBeforeNotOpen = mockToastShow.mock.calls.length;
      const errorCountBeforeNotOpen = mockToastError.mock.calls.length;
      mockClosePanelRpc.mockResolvedValueOnce({ result: "not_open" });
      (pillAfterError.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(renderInstance(root)).toBeNull();
      expect(mockToastShow).toHaveBeenCalledTimes(showCountBeforeNotOpen);
      expect(mockToastError).toHaveBeenCalledTimes(errorCountBeforeNotOpen);
    } finally {
      warn.mockRestore();
    }
  });

  it("degrades cleanly without toast API or closePanel RPC and ignores stale responses after agent switch", async () => {
    const { MuxClosePanelPill } = await loadClosePanelModule();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Missing toast API does not throw on still_open or refused.
      mockToastSupported = false;
      mockAgentSnapshots.set("no-toast", {
        id: "no-toast",
        provider: "mux-agy",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });
      mockClosePanelRpc.mockResolvedValueOnce({ result: "still_open", reason: "Still open" });
      const noToastRoot = createInstance(MuxClosePanelPill, makePillProps({ agentId: "no-toast" }));
      const noToastPill = renderInstance(noToastRoot) as ElementNode;
      (noToastPill.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(renderInstance(noToastRoot)).not.toBeNull();

      // Missing RPC shows error toast without throwing.
      mockToastSupported = true;
      mockClosePanelRpcSupported = false;
      mockAgentSnapshots.set("no-rpc", {
        id: "no-rpc",
        provider: "mux-pi",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });
      const noRpcRoot = createInstance(MuxClosePanelPill, makePillProps({ agentId: "no-rpc" }));
      const noRpcPill = renderInstance(noRpcRoot) as ElementNode;
      (noRpcPill.props!.onPress as () => void)();
      expect(mockToastError).toHaveBeenLastCalledWith("Close panel failed: Close panel is unavailable");

      // Switching agentId while RPC is in flight ignores the stale response for the previous agent.
      mockClosePanelRpcSupported = true;
      mockToastError.mockClear();
      const stale = createDeferred<{ result: "refused"; reason: string }>();
      mockClosePanelRpc.mockReturnValueOnce(stale.promise);
      mockAgentSnapshots.set("agent-a", {
        id: "agent-a",
        provider: "mux-claude",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });
      mockAgentSnapshots.set("agent-b", {
        id: "agent-b",
        provider: "mux-claude",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });
      const switchRoot = createInstance(MuxClosePanelPill, makePillProps({ agentId: "agent-a" }));
      const pillA = renderInstance(switchRoot) as ElementNode;
      (pillA.props!.onPress as () => void)();

      switchRoot.props = makePillProps({ agentId: "agent-b" });
      const pillB = renderInstance(switchRoot) as ElementNode;
      expect(pillB.props).toMatchObject({ label: "Close panel", disabled: false });

      stale.resolve({ result: "refused", reason: "stale agent error" });
      await flushMicrotasks();
      expect(mockToastError).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("reappears when terminalOverlay flips to closed before mux.chat.close-panel resolves and later reopens (#532)", async () => {
    const { MuxClosePanelPill } = await loadClosePanelModule();
    const firstClose = createDeferred<{ result: "closed" }>();
    const secondClose = createDeferred<{ result: "closed" }>();
    mockClosePanelRpc
      .mockReturnValueOnce(firstClose.promise)
      .mockReturnValueOnce(secondClose.promise);

    mockAgentSnapshots.set("a-reopen-race", {
      id: "a-reopen-race",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("open"),
    });
    mockFullAgents.set("a-reopen-race", {
      id: "a-reopen-race",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("closed"),
    });

    const root = createInstance(MuxClosePanelPill, makePillProps({ agentId: "a-reopen-race" }));
    const initialPill = renderInstance(root) as ElementNode;
    expect(initialPill).not.toBeNull();
    expect(initialPill.props).toMatchObject({ label: "Close panel", disabled: false });

    // Click Close panel -> enters "closing" state.
    (initialPill.props!.onPress as () => void)();
    expect((renderInstance(root) as ElementNode).props).toMatchObject({
      label: "Closing…",
      disabled: true,
    });

    // Server flushes setMetadata("closed") and broadcasts agent_update BEFORE the RPC response arrives!
    mockAgentSnapshots.set("a-reopen-race", {
      id: "a-reopen-race",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("closed"),
    });
    expect(renderInstance(root)).toBeNull();

    // Now the RPC resolves with { result: "closed" } while overlayActive is ALREADY false.
    firstClose.resolve({ result: "closed" });
    await flushMicrotasks();
    expect(renderInstance(root)).toBeNull();

    // Another turn runs while panel stays closed (same chat, no unmount/switch).
    mockAgentSnapshots.set("a-reopen-race", {
      id: "a-reopen-race",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "running",
      metadata: makeMuxMetadata("closed"),
    });
    expect(renderInstance(root)).toBeNull();
    mockAgentSnapshots.set("a-reopen-race", {
      id: "a-reopen-race",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("closed"),
    });
    expect(renderInstance(root)).toBeNull();

    // User opens /config or /model again in the terminal -> terminalOverlay flips back to "open".
    mockAgentSnapshots.set("a-reopen-race", {
      id: "a-reopen-race",
      provider: "mux-claude",
      workspaceId: "ws-1",
      status: "idle",
      metadata: makeMuxMetadata("open"),
    });
    const reopenedPill = renderInstance(root) as ElementNode;
    expect(reopenedPill).not.toBeNull();
    expect(reopenedPill.props).toMatchObject({
      label: "Close panel",
      disabled: false,
    });

    // Clicking Close panel a second time still works cleanly.
    (reopenedPill.props!.onPress as () => void)();
    expect(mockClosePanelRpc).toHaveBeenCalledTimes(2);
    secondClose.resolve({ result: "closed" });
    await flushMicrotasks();
  });

  it("reappears without observing an intermediate closed render when post-close refresh sees an open panel, overlay flips to unknown, or hide grace expires (#532)", async () => {
    vi.useFakeTimers();
    try {
      const { MuxClosePanelPill } = await loadClosePanelModule();

      // Case 1: Rapid reopen where post-close ref.refresh() already sees terminalOverlay: "open"
      // (client never rendered overlayActive === false).
      const deferred1 = createDeferred<{ result: "closed" }>();
      mockClosePanelRpc.mockReturnValueOnce(deferred1.promise);
      mockAgentSnapshots.set("a-rapid", {
        id: "a-rapid",
        provider: "mux-claude",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });
      mockFullAgents.set("a-rapid", {
        id: "a-rapid",
        provider: "mux-claude",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });

      const rapidRoot = createInstance(MuxClosePanelPill, makePillProps({ agentId: "a-rapid" }));
      const rapidPill = renderInstance(rapidRoot) as ElementNode;
      (rapidPill.props!.onPress as () => void)();
      deferred1.resolve({ result: "closed" });
      await flushMicrotasks();
      const rapidReopened = renderInstance(rapidRoot) as ElementNode;
      expect(rapidReopened).not.toBeNull();
      expect(rapidReopened.props).toMatchObject({ label: "Close panel", disabled: false });

      // Case 2: Overlay transitions open -> unknown while optimistically hidden (no intermediate closed render).
      mockClosePanelRpc.mockResolvedValueOnce({ result: "closed" });
      mockAgentSnapshots.set("a-unk-reopen", {
        id: "a-unk-reopen",
        provider: "mux-codex",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });
      const unkRoot = createInstance(MuxClosePanelPill, makePillProps({ agentId: "a-unk-reopen" }));
      const unkPill = renderInstance(unkRoot) as ElementNode;
      (unkPill.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(renderInstance(unkRoot)).toBeNull();

      mockAgentSnapshots.set("a-unk-reopen", {
        id: "a-unk-reopen",
        provider: "mux-codex",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("unknown"),
      });
      // First render runs the effect that clears optimistic hide; second render shows the pill.
      renderInstance(unkRoot);
      const unkReopened = renderInstance(unkRoot) as ElementNode;
      expect(unkReopened).not.toBeNull();
      expect(unkReopened.props).toMatchObject({
        label: "Close panel",
        title: "Send Esc to close a panel that may be open in the terminal",
        disabled: false,
      });

      // Case 3: Coalesced closed -> open where ref.refresh() returns null (offline/unavailable):
      // pill hides optimistically, then releases after bounded grace timeout so it is never permanently stuck.
      mockClosePanelRpc.mockResolvedValueOnce({ result: "closed" });
      mockAgentSnapshots.set("a-grace", {
        id: "a-grace",
        provider: "mux-claude",
        workspaceId: "ws-1",
        status: "idle",
        metadata: makeMuxMetadata("open"),
      });
      const graceRoot = createInstance(MuxClosePanelPill, makePillProps({ agentId: "a-grace" }));
      const gracePill = renderInstance(graceRoot) as ElementNode;
      (gracePill.props!.onPress as () => void)();
      await flushMicrotasks();
      expect(renderInstance(graceRoot)).toBeNull();

      await vi.advanceTimersByTimeAsync(2_500);
      const graceReopened = renderInstance(graceRoot) as ElementNode;
      expect(graceReopened).not.toBeNull();
      expect(graceReopened.props).toMatchObject({ label: "Close panel", disabled: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
