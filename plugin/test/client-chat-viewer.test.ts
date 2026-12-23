import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OVERVIEW_QUERY_KEY } from "../client/helpers.js";
import {
  notifyViewerHostRecovery,
  registerViewerSubscriber,
  resetViewerSubscriptionState,
} from "../client/viewer-subscription.js";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";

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
  effects: EffectEntry[];
  child: ComponentInstance | null;
  unmounted: boolean;
}

let rootInstance: ComponentInstance | null = null;
let activeInstance: ComponentInstance | null = null;
let stateIdx = 0;
let refIdx = 0;
let effectIdx = 0;
let pendingEffects: number[] = [];

function unmountInstance(inst: ComponentInstance | null): void {
  if (!inst || inst.unmounted) return;
  inst.unmounted = true;
  unmountInstance(inst.child);
  inst.child = null;
  for (const entry of inst.effects) entry.cleanup?.();
  inst.effects = [];
}

function resetHookRuntime(): void {
  unmountInstance(rootInstance);
  rootInstance = null;
  activeInstance = null;
  stateIdx = 0;
  refIdx = 0;
  effectIdx = 0;
  pendingEffects = [];
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderInstance(inst: ComponentInstance): unknown {
  const prevActive = activeInstance;
  const prevState = stateIdx;
  const prevRef = refIdx;
  const prevEffect = effectIdx;
  const prevPending = pendingEffects;

  activeInstance = inst;
  stateIdx = 0;
  refIdx = 0;
  effectIdx = 0;
  pendingEffects = [];

  const result = inst.type(inst.props);
  const toRun = pendingEffects;

  activeInstance = prevActive;
  stateIdx = prevState;
  refIdx = prevRef;
  effectIdx = prevEffect;
  pendingEffects = prevPending;

  let leaf: unknown = result;
  if (result && typeof result === "object" && "type" in result && typeof (result as { type: unknown }).type === "function") {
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

function renderComponent(
  Component: (props: Record<string, unknown>) => unknown,
  props: Record<string, unknown>,
): unknown {
  if (rootInstance && rootInstance.type === Component) {
    rootInstance.props = props;
  } else {
    unmountInstance(rootInstance);
    rootInstance = {
      type: Component,
      props,
      states: [],
      refs: [],
      effects: [],
      child: null,
      unmounted: false,
    };
  }
  return renderInstance(rootInstance);
}

let mockProvider: string | null = "mux-claude";
let mockArchivedAt: string | null = null;
let mockForeground = true;
let mockPlatformOS = "web";
let mockOverviewCache: unknown = undefined;
let mockPaseoOverride: Record<string, unknown> | null = null;
const mockAgentSelections: unknown[] = [];
const mockUseAppForeground = vi.fn(() => mockForeground);
const mockMarkSeen = vi.fn(async (_input: Record<string, unknown>) => ({ cleared: true }));
const mockCancelQueries = vi.fn(async (_filters?: unknown) => undefined);
const mockSetQueryData = vi.fn((queryKey: unknown, updater: unknown) => {
  if (
    Array.isArray(queryKey) &&
    queryKey.length === OVERVIEW_QUERY_KEY.length &&
    queryKey.every((part, i) => part === OVERVIEW_QUERY_KEY[i])
  ) {
    mockOverviewCache = typeof updater === "function" ? (updater as (prev: unknown) => unknown)(mockOverviewCache) : updater;
  }
  return mockOverviewCache;
});
const mockQueryClient = {
  cancelQueries: mockCancelQueries,
  setQueryData: mockSetQueryData,
  invalidateQueries: vi.fn(),
};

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
        inst.states[idx] = typeof next === "function" ? (next as (prev: T) => T)(inst.states[idx] as T) : next;
      };
      return [inst.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const inst = activeInstance!;
      const idx = refIdx++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx] as { current: T };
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
  AppState: { currentState: "active", addEventListener: vi.fn() },
  View: "View",
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
  },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (_agentId: string, selector?: (agent: { provider: string; archivedAt?: string | null }) => unknown) => {
    if (mockProvider === null) return null;
    const snap = { provider: mockProvider, archivedAt: mockArchivedAt };
    const selected = selector ? selector(snap) : snap;
    if (selector) mockAgentSelections.push(selected);
    return selected;
  },
  usePaseo: () => mockPaseoOverride ?? {},
  useRpc: () => mockMarkSeen,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(),
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: vi.fn(),
  useQuery: vi.fn(),
  useQueryClient: () => mockQueryClient,
}));

vi.mock("../client/ui/hooks.js", async () => {
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const hooksPath = "../client/ui/hooks.js";
  const actual = (await vi.importActual(hooksPath)) as Record<string, unknown>;
  return {
    ...actual,
    useAppForeground: () => mockUseAppForeground(),
  };
});

interface FocusHarness {
  listeners: Map<string, Set<() => void>>;
  docListeners: Map<string, Set<() => void>>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  docAddEventListener: ReturnType<typeof vi.fn>;
  docRemoveEventListener: ReturnType<typeof vi.fn>;
  setFocus(focused: boolean): void;
  setVisibility(state: "visible" | "hidden"): void;
  dispatch(type: string): void;
  dispatchDoc(type: string): void;
}

async function withFocusWindow(
  initialHasFocus: boolean,
  run: (env: FocusHarness) => Promise<void> | void,
): Promise<void> {
  const listeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  let hasFocus = initialHasFocus;
  let visibilityState: "visible" | "hidden" = "visible";
  const origDoc = (globalThis as { document?: unknown }).document;
  const origWin = (globalThis as { window?: unknown }).window;
  const addEventListener = vi.fn((type: string, fn: () => void) => {
    const set = listeners.get(type) ?? new Set<() => void>();
    set.add(fn);
    listeners.set(type, set);
  });
  const removeEventListener = vi.fn((type: string, fn: () => void) => {
    listeners.get(type)?.delete(fn);
  });
  const docAddEventListener = vi.fn((type: string, fn: () => void) => {
    const set = docListeners.get(type) ?? new Set<() => void>();
    set.add(fn);
    docListeners.set(type, set);
  });
  const docRemoveEventListener = vi.fn((type: string, fn: () => void) => {
    docListeners.get(type)?.delete(fn);
  });
  (globalThis as { document?: unknown }).document = {
    get visibilityState() {
      return visibilityState;
    },
    hasFocus: () => hasFocus,
    addEventListener: docAddEventListener,
    removeEventListener: docRemoveEventListener,
  };
  (globalThis as { window?: unknown }).window = { addEventListener, removeEventListener };
  try {
    await run({
      listeners,
      docListeners,
      addEventListener,
      removeEventListener,
      docAddEventListener,
      docRemoveEventListener,
      setFocus: (focused) => {
        hasFocus = focused;
      },
      setVisibility: (state) => {
        visibilityState = state;
      },
      dispatch: (type) => {
        for (const fn of listeners.get(type) ?? []) fn();
      },
      dispatchDoc: (type) => {
        for (const fn of docListeners.get(type) ?? []) fn();
      },
    });
  } finally {
    if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDoc;
    if (origWin === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWin;
  }
}

const makeAgent = (id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent =>
  overviewAgentSchema.parse({
    terminalId: id,
    paneId: `p-${id}`,
    name: null,
    title: id,
    kind: "pi",
    harness: "Pi",
    provider: "mux-pi",
    status: "idle",
    cwd: "/repo",
    paseoAgentId: null,
    attachCommand: "x",
    attach: null,
    inputReady: true,
    canRestart: false,
    ...extra,
  });

beforeEach(() => {
  vi.useFakeTimers();
  resetViewerSubscriptionState();
  mockProvider = "mux-claude";
  mockArchivedAt = null;
  mockForeground = true;
  mockPlatformOS = "web";
  mockOverviewCache = undefined;
  mockPaseoOverride = null;
  mockAgentSelections.length = 0;
  mockUseAppForeground.mockClear();
  mockCancelQueries.mockClear();
  mockSetQueryData.mockClear();
  mockQueryClient.invalidateQueries.mockClear();
  mockMarkSeen.mockReset().mockResolvedValue({ cleared: true });
  resetHookRuntime();
});

afterEach(() => {
  resetHookRuntime();
  resetViewerSubscriptionState();
  vi.useRealTimers();
});

async function loadChatViewer() {
  // Computed specifier: server tsconfig checks tests without JSX; Vitest resolves chat-viewer.tsx at runtime.
  const modPath = "../client/chat-viewer.js";
  return (await import(modPath)) as {
    CHAT_VIEWER_RENEW_MS: number;
    MuxChatViewer: (props: Record<string, unknown>) => unknown;
  };
}

describe("MuxChatViewer", () => {
  it("sends viewing:true on mount, renews every 20s, and sends viewing:false on background and unmount", async () => {
    const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
    const out = renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
    expect(out).toBeNull();
    expect(mockAgentSelections).toEqual([true]);
    expect(mockMarkSeen).toHaveBeenCalledTimes(1);
    const firstCall = mockMarkSeen.mock.calls[0]![0];
    expect(firstCall).toMatchObject({ agentId: "agent-1", viewing: true });
    expect(typeof firstCall.viewerId).toBe("string");
    const viewerId = firstCall.viewerId as string;

    vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS);
    expect(mockMarkSeen).toHaveBeenCalledTimes(2);
    expect(mockMarkSeen.mock.calls[1]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId, seq: 2 });

    // Backgrounding releases the lease and stops renewal.
    mockForeground = false;
    renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
    expect(mockMarkSeen).toHaveBeenCalledTimes(3);
    expect(mockMarkSeen.mock.calls[2]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId, seq: 3 });

    vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
    expect(mockMarkSeen).toHaveBeenCalledTimes(3);

    // Returning to foreground re-acquires with the same viewerId; unmount releases.
    mockForeground = true;
    renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
    expect(mockMarkSeen).toHaveBeenCalledTimes(4);
    expect(mockMarkSeen.mock.calls[3]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId, seq: 4 });

    resetHookRuntime();
    expect(mockMarkSeen).toHaveBeenCalledTimes(5);
    expect(mockMarkSeen.mock.calls[4]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId, seq: 5 });
  });

  it("does not call RPC or attach focus/blur listeners for archived mux chats, and tears down if archived while open", async () => {
    await withFocusWindow(true, async (win) => {
      const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
      mockProvider = "mux-claude";
      mockArchivedAt = "2026-12-01T00:00:00.000Z";

      const out = renderComponent(MuxChatViewer, { agentId: "agent-archived", workspaceId: "ws-1" });
      expect(out).toBeNull();
      expect(mockAgentSelections).toEqual([false]);
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(mockCancelQueries).not.toHaveBeenCalled();
      expect(mockSetQueryData).not.toHaveBeenCalled();
      expect(mockUseAppForeground).not.toHaveBeenCalled();
      expect(win.addEventListener).not.toHaveBeenCalled();

      // Archiving an already-mounted active mux chat releases its lease and removes listeners.
      resetHookRuntime();
      mockArchivedAt = null;
      renderComponent(MuxChatViewer, { agentId: "agent-live", workspaceId: "ws-1" });
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      const viewerId = mockMarkSeen.mock.calls[0]![0].viewerId as string;
      expect(win.listeners.get("focus")?.size).toBe(1);
      expect(win.listeners.get("blur")?.size).toBe(1);

      mockArchivedAt = "2026-12-02T00:00:00.000Z";
      renderComponent(MuxChatViewer, { agentId: "agent-live", workspaceId: "ws-1" });
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toEqual({ agentId: "agent-live", viewing: false, viewerId, seq: 2 });
      expect(win.listeners.get("focus")?.size ?? 0).toBe(0);
      expect(win.listeners.get("blur")?.size ?? 0).toBe(0);

      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
    });
  });

  it("does not call RPC or attach focus/blur listeners for non-mux chats, and swallows old-daemon RPC failures", async () => {
    await withFocusWindow(true, async (win) => {
      const { MuxChatViewer } = await loadChatViewer();
      mockProvider = "claude";
      const out = renderComponent(MuxChatViewer, { agentId: "agent-native", workspaceId: "ws-1" });
      expect(out).toBeNull();
      expect(mockAgentSelections).toEqual([false]);
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(mockCancelQueries).not.toHaveBeenCalled();
      expect(mockSetQueryData).not.toHaveBeenCalled();
      expect(mockUseAppForeground).not.toHaveBeenCalled();
      expect(win.addEventListener).not.toHaveBeenCalled();

      resetHookRuntime();
      mockProvider = "mux-pi";
      mockMarkSeen.mockRejectedValue(new Error("unknown rpc mux.pane.seen"));
      expect(() => renderComponent(MuxChatViewer, { agentId: "agent-pi", workspaceId: "ws-1" })).not.toThrow();
      await Promise.resolve();
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
    });
  });

  it("releases the viewer lease when the desktop/web window blurs and re-acquires on focus", async () => {
    await withFocusWindow(false, async (win) => {
      const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
      // Initially unfocused desktop window: must NOT acquire viewer lease.
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(mockCancelQueries).not.toHaveBeenCalled();

      // Window gains focus -> acquires lease.
      win.setFocus(true);
      win.dispatch("focus");
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      const viewerId = mockMarkSeen.mock.calls[0]![0].viewerId as string;
      expect(mockMarkSeen.mock.calls[0]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId, seq: 1 });

      // Window blurs (user switches apps) -> releases lease and stops renewing.
      win.setFocus(false);
      win.dispatch("blur");
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId, seq: 2 });

      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);

      // Unmount cleans up window listeners cleanly.
      resetHookRuntime();
      expect(win.listeners.get("focus")?.size ?? 0).toBe(0);
      expect(win.listeners.get("blur")?.size ?? 0).toBe(0);
    });
  });

  it("marks the agent viewed only while active, without cancelling or writing the overview query", async () => {
    // Computed specifier: server tsconfig checks tests without JSX; Vitest shares the module with chat-viewer.tsx.
    const viewedPath = "../client/viewed-agents.js";
    const { viewedAgentIds } = (await import(viewedPath)) as { viewedAgentIds: () => ReadonlySet<string> };

    await withFocusWindow(false, async (win) => {
      const { MuxChatViewer } = await loadChatViewer();

      // Unfocused window: inner viewer is mounted but inactive, so nothing is marked viewed.
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(viewedAgentIds().has("agent-1")).toBe(false);

      // Backgrounded while the window is focused: still inactive.
      mockForeground = false;
      win.setFocus(true);
      win.dispatch("focus");
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(viewedAgentIds().has("agent-1")).toBe(false);

      // Foreground + focused: marked viewed. The refetch the focus event starts is left alone.
      mockForeground = true;
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(viewedAgentIds().has("agent-1")).toBe(true);
      expect(mockCancelQueries).not.toHaveBeenCalled();
      expect(mockSetQueryData).not.toHaveBeenCalled();

      // Blur releases the mark; unmount leaves nothing behind.
      win.setFocus(false);
      win.dispatch("blur");
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(viewedAgentIds().has("agent-1")).toBe(false);

      win.setFocus(true);
      win.dispatch("focus");
      renderComponent(MuxChatViewer, { agentId: "agent-1", workspaceId: "ws-1" });
      expect(viewedAgentIds().has("agent-1")).toBe(true);
      resetHookRuntime();
      expect(viewedAgentIds().size).toBe(0);
    });
  });
});

describe("MuxChatViewer attention (#86)", () => {
  async function loadAttention() {
    const modPath = "../client/chat-viewer.js";
    return (await import(modPath)) as {
      CHAT_VIEWER_RENEW_MS: number;
      CHAT_VIEWER_IDLE_MS: number;
      CHAT_VIEWER_ATTENTION_CHECK_MS: number;
      MuxChatViewer: (props: Record<string, unknown>) => unknown;
    };
  }
  const props = { agentId: "agent-1", workspaceId: "ws-1" };

  it("releases the lease once the focused window gets no input for the idle timeout, and re-acquires on input", async () => {
    await withFocusWindow(true, async (win) => {
      const { CHAT_VIEWER_RENEW_MS, CHAT_VIEWER_IDLE_MS, CHAT_VIEWER_ATTENTION_CHECK_MS, MuxChatViewer } = await loadAttention();
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(win.addEventListener).toHaveBeenCalledWith("pointermove", expect.any(Function), { capture: true, passive: true });

      // Input before the timeout restarts the idle clock.
      vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS - CHAT_VIEWER_ATTENTION_CHECK_MS);
      win.dispatch("keydown");
      vi.advanceTimersByTime(CHAT_VIEWER_ATTENTION_CHECK_MS * 2);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.every(([input]) => input.viewing === true)).toBe(true);

      // No input for the whole timeout: the next check releases the lease and renewals stop.
      vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ agentId: "agent-1", viewing: false });
      const released = mockMarkSeen.mock.calls.length;
      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(released);

      // Any input counts as viewing again, with a newer seq.
      win.dispatch("pointermove");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(released + 1);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ agentId: "agent-1", viewing: true, seq: released + 1 });

      resetHookRuntime();
      for (const type of ["focus", "blur", "keydown", "pointerdown", "pointermove", "wheel", "touchstart"]) {
        expect(win.listeners.get(type)?.size ?? 0).toBe(0);
      }
    });
  });

  it("keeps the lease when focus moves into an embedded frame, and drops it when the app is left from inside the frame", async () => {
    await withFocusWindow(true, async (win) => {
      const { CHAT_VIEWER_ATTENTION_CHECK_MS, MuxChatViewer } = await loadAttention();
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);

      // Focus moves into an iframe / <webview>: the window blurs but the document still has focus.
      win.dispatch("blur");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);

      // The user switches apps from inside the frame: no blur reaches the window, the periodic check notices.
      win.setFocus(false);
      vi.advanceTimersByTime(CHAT_VIEWER_ATTENTION_CHECK_MS);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toMatchObject({ agentId: "agent-1", viewing: false, seq: 2 });
    });
  });
});

describe("MuxChatViewer attention scope and polling (#145)", () => {
  async function loadAttention() {
    const modPath = "../client/chat-viewer.js";
    return (await import(modPath)) as {
      CHAT_VIEWER_RENEW_MS: number;
      CHAT_VIEWER_IDLE_MS: number;
      CHAT_VIEWER_ATTENTION_CHECK_MS: number;
      MuxChatViewer: (props: Record<string, unknown>) => unknown;
    };
  }
  const props = { agentId: "agent-1", workspaceId: "ws-1" };

  it("never idles out or listens to a window polyfill on React Native", async () => {
    const { CHAT_VIEWER_RENEW_MS, CHAT_VIEWER_IDLE_MS, MuxChatViewer } = await loadAttention();
    const origDoc = (globalThis as { document?: unknown }).document;
    const origWin = (globalThis as { window?: unknown }).window;
    // Hermes-style polyfills: `window.addEventListener` exists but delivers no DOM input; a `document.hasFocus`
    // shim (even one answering false) must not count either, since the platform is not web.
    const setups: Array<{ os: string; doc: unknown }> = [
      { os: "ios", doc: undefined },
      { os: "android", doc: { hasFocus: () => false } },
    ];
    try {
      for (const { os, doc } of setups) {
        resetHookRuntime();
        mockMarkSeen.mockClear();
        mockPlatformOS = os;
        const addEventListener = vi.fn();
        (globalThis as { window?: unknown }).window = { addEventListener, removeEventListener: vi.fn() };
        if (doc === undefined) delete (globalThis as { document?: unknown }).document;
        else (globalThis as { document?: unknown }).document = doc;

        renderComponent(MuxChatViewer, props);
        expect(mockMarkSeen).toHaveBeenCalledTimes(1);
        expect(addEventListener).not.toHaveBeenCalled();
        // Only the lease renewal runs: no attention check.
        expect(vi.getTimerCount()).toBe(1);

        vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS * 3);
        renderComponent(MuxChatViewer, props);
        const calls = mockMarkSeen.mock.calls.map(([input]) => input.viewing);
        expect(calls.length).toBe(1 + Math.floor((CHAT_VIEWER_IDLE_MS * 3) / CHAT_VIEWER_RENEW_MS));
        expect(calls.every((viewing) => viewing === true)).toBe(true);

        resetHookRuntime();
        expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: false });
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDoc;
      if (origWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWin;
    }
  });

  it("releases the lease while blurred, stops all timers when hidden, and resumes on focus or input", async () => {
    await withFocusWindow(true, async (win) => {
      const { CHAT_VIEWER_RENEW_MS, CHAT_VIEWER_ATTENTION_CHECK_MS, MuxChatViewer } = await loadAttention();
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      // Lease renewal + attention check.
      expect(vi.getTimerCount()).toBe(2);

      // Blur to another app while visible: lease released (no renewal timer), only the lightweight focus-recovery check stays armed.
      win.setFocus(false);
      win.dispatch("blur");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: false, seq: 2 });
      expect(vi.getTimerCount()).toBe(1);

      // Hovering the unfocused window is input but not focus: still released, no lease RPCs sent.
      win.dispatch("pointermove");
      renderComponent(MuxChatViewer, props);
      vi.advanceTimersByTime(CHAT_VIEWER_ATTENTION_CHECK_MS * 10);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);

      // Hiding the page stops even the lightweight focus-recovery check (0 timers off-screen).
      win.setVisibility("hidden");
      win.dispatchDoc("visibilitychange");
      expect(vi.getTimerCount()).toBe(0);
      win.setVisibility("visible");
      win.dispatchDoc("visibilitychange");
      expect(vi.getTimerCount()).toBe(1);

      // Focus returns: lease re-acquired at once, both timers running.
      win.setFocus(true);
      win.dispatch("focus");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(3);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: true, seq: 3 });
      expect(vi.getTimerCount()).toBe(2);

      // Focus comes back with outer input (no `focus` event): wakes immediately on input.
      win.setFocus(false);
      win.dispatch("blur");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: false, seq: 4 });
      expect(vi.getTimerCount()).toBe(1);
      win.setFocus(true);
      win.dispatch("pointerdown");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: true, seq: 5 });
      expect(vi.getTimerCount()).toBe(2);

      // The check still notices leaving the app from inside a frame (no blur reaches the window).
      win.setFocus(false);
      vi.advanceTimersByTime(CHAT_VIEWER_ATTENTION_CHECK_MS);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: false, seq: 6 });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(6);

      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);
      for (const type of ["focus", "blur", "keydown", "pointerdown", "pointermove", "wheel", "touchstart"]) {
        expect(win.listeners.get(type)?.size ?? 0).toBe(0);
      }
      expect(win.docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
    });
  });

  it("wakes up and renews the lease when focus returns directly into a cross-origin iframe without window focus or outer input (#154)", async () => {
    await withFocusWindow(true, async (win) => {
      const { CHAT_VIEWER_RENEW_MS, CHAT_VIEWER_IDLE_MS, CHAT_VIEWER_ATTENTION_CHECK_MS, MuxChatViewer } =
        await loadAttention();
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      const viewerId = mockMarkSeen.mock.calls[0]![0].viewerId as string;

      // User switches to another app; window stays visible on screen, blurred.
      win.setFocus(false);
      win.dispatch("blur");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId, seq: 2 });

      // Remain unfocused for longer than CHAT_VIEWER_IDLE_MS: zero lease renewals while truly blurred.
      vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS * 2);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);

      // User clicks directly into a cross-origin/sandboxed iframe (or Cmd+Tabs back to it):
      // `document.hasFocus()` becomes true, but NO `window` `focus` and NO outer DOM input events fire.
      win.setFocus(true);
      vi.advanceTimersByTime(CHAT_VIEWER_ATTENTION_CHECK_MS);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(3);
      expect(mockMarkSeen.mock.calls[2]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId, seq: 3 });

      // Lease renewal resumes every CHAT_VIEWER_RENEW_MS.
      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS);
      expect(mockMarkSeen).toHaveBeenCalledTimes(4);
      expect(mockMarkSeen.mock.calls[3]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId, seq: 4 });

      // Backgrounding (`foreground = false`) releases the lease and clears every timer (no leaked intervals).
      mockForeground = false;
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(5);
      expect(mockMarkSeen.mock.calls[4]![0]).toEqual({ agentId: "agent-1", viewing: false, viewerId, seq: 5 });
      expect(vi.getTimerCount()).toBe(0);

      // Returning to foreground while focus lands inside an iframe wakes up immediately on visibilitychange.
      win.setVisibility("hidden");
      win.dispatchDoc("visibilitychange");
      mockForeground = true;
      win.setFocus(false);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);

      win.setFocus(true);
      win.setVisibility("visible");
      win.dispatchDoc("visibilitychange");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(6);
      expect(mockMarkSeen.mock.calls[5]![0]).toEqual({ agentId: "agent-1", viewing: true, viewerId, seq: 6 });

      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);
      expect(win.docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
    });
  });

  it("stops the attention check once idle and resumes it on input, idling out again from the new input", async () => {
    await withFocusWindow(true, async (win) => {
      const { CHAT_VIEWER_RENEW_MS, CHAT_VIEWER_IDLE_MS, CHAT_VIEWER_ATTENTION_CHECK_MS, MuxChatViewer } =
        await loadAttention();
      renderComponent(MuxChatViewer, props);
      expect(vi.getTimerCount()).toBe(2);

      // No input for the idle timeout: released, and the check stops with it.
      vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: false });
      const released = mockMarkSeen.mock.calls.length;
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS * 2);
      expect(mockMarkSeen).toHaveBeenCalledTimes(released);

      // Input re-acquires immediately and restarts the check.
      win.dispatch("keydown");
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen).toHaveBeenCalledTimes(released + 1);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: true, seq: released + 1 });
      expect(vi.getTimerCount()).toBe(2);

      // Idle is measured from that input, not from before the pause.
      vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS - CHAT_VIEWER_ATTENTION_CHECK_MS);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: true });
      vi.advanceTimersByTime(CHAT_VIEWER_ATTENTION_CHECK_MS);
      renderComponent(MuxChatViewer, props);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ viewing: false });
      expect(vi.getTimerCount()).toBe(0);
      const releasedAgain = mockMarkSeen.mock.calls.length;
      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(releasedAgain);

      // Unmounting while paused leaves nothing behind.
      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);
      for (const type of ["focus", "blur", "keydown", "pointerdown", "pointermove", "wheel", "touchstart"]) {
        expect(win.listeners.get(type)?.size ?? 0).toBe(0);
      }
    });
  });
});

describe("useMarkPaneSeen", () => {
  it("cancels an in-flight overview fetch before the optimistic update (#86)", async () => {
    // Computed specifier: keep react-native ambient types out of server tsconfig.json.
    const basePath = "../client/ui/base-hooks.js";
    type Mark = (input: { terminalId?: string; agentId?: string }) => void;
    const { useMarkPaneSeen } = (await import(basePath)) as { useMarkPaneSeen: () => Mark };
    const holder: { mark?: Mark } = {};
    renderComponent(() => {
      holder.mark = useMarkPaneSeen();
      return null;
    }, {});
    mockOverviewCache = { workspaces: [{ tabs: [{ agents: [makeAgent("hc:t1", { finishedUnseen: true })] }] }] };

    holder.mark!({ terminalId: "hc:t1" });
    expect(mockCancelQueries).toHaveBeenCalledWith({ queryKey: OVERVIEW_QUERY_KEY });
    expect(mockCancelQueries.mock.invocationCallOrder[0]!).toBeLessThan(mockSetQueryData.mock.invocationCallOrder[0]!);
    const cache = mockOverviewCache as { workspaces: { tabs: { agents: OverviewAgent[] }[] }[] };
    expect(cache.workspaces[0]!.tabs[0]!.agents[0]!.finishedUnseen).toBe(false);
    expect(mockMarkSeen).toHaveBeenCalledWith({ terminalId: "hc:t1" });
  });
});

describe("viewed-agent overview mask", () => {
  it("hides finishedUnseen for viewed agents on every overview read, including responses that land later", async () => {
    // Computed specifiers: keep react-native ambient types out of server tsconfig.json.
    const hooksPath = "../client/ui/hooks.js";
    const viewedPath = "../client/viewed-agents.js";
    const { maskViewedAgents } = (await import(hooksPath)) as {
      maskViewedAgents: <T>(data: T, viewed: ReadonlySet<string>) => T;
    };
    const { markAgentViewed, viewedAgentIds } = (await import(viewedPath)) as {
      markAgentViewed: (agentId: string) => () => void;
      viewedAgentIds: () => ReadonlySet<string>;
    };
    const overview = () => ({
      workspaces: [
        {
          tabs: [
            {
              agents: [
                makeAgent("hc:t1", { finishedUnseen: true, paseoAgentId: "agent-1" }),
                makeAgent("hc:t2", { finishedUnseen: true, paseoAgentId: "agent-2" }),
              ],
            },
          ],
        },
      ],
    });

    const empty = viewedAgentIds();
    const release = markAgentViewed("agent-1");
    const viewed = viewedAgentIds();
    expect(viewed).not.toBe(empty);

    // A response computed before the daemon handled mux.pane.seen still reads as seen for agent-1 only.
    const stale = overview();
    const masked = maskViewedAgents(stale, viewed);
    expect(masked.workspaces[0]!.tabs[0]!.agents[0]!.finishedUnseen).toBe(false);
    expect(masked.workspaces[0]!.tabs[0]!.agents[1]!.finishedUnseen).toBe(true);
    // Nothing to hide: the same object comes back (keeps TanStack's structural sharing cheap).
    expect(maskViewedAgents(masked, viewed)).toBe(masked);

    // Nested viewers are reference counted; the mark goes away with the last one.
    const releaseSecond = markAgentViewed("agent-1");
    release();
    release();
    expect(viewedAgentIds().has("agent-1")).toBe(true);
    releaseSecond();
    expect(viewedAgentIds().has("agent-1")).toBe(false);
    const fresh = overview();
    expect(maskViewedAgents(fresh, viewedAgentIds())).toBe(fresh);
  });

  it("hides finishedUnseen for viewed remote terminals via maskViewedAgents", async () => {
    const hooksPath = "../client/ui/hooks.js";
    const viewedPath = "../client/viewed-agents.js";
    const { maskViewedAgents } = (await import(hooksPath)) as {
      maskViewedAgents: <T>(data: T, viewed: ReadonlySet<string>, viewedTerminals?: ReadonlySet<string>) => T;
    };
    const { markTerminalViewed, viewedTerminalIds } = (await import(viewedPath)) as {
      markTerminalViewed: (terminalId: string) => () => void;
      viewedTerminalIds: () => ReadonlySet<string>;
    };
    const overview = {
      workspaces: [
        {
          tabs: [
            {
              agents: [
                makeAgent("hc:homelab/t3", { finishedUnseen: true, paseoAgentId: null }),
                makeAgent("hc:homelab/t4", { finishedUnseen: true, paseoAgentId: null }),
              ],
            },
          ],
        },
      ],
    };

    const release = markTerminalViewed("hc:homelab/t3");
    try {
      const masked = maskViewedAgents(overview, new Set(), viewedTerminalIds());
      expect(masked.workspaces[0]!.tabs[0]!.agents[0]!.finishedUnseen).toBe(false);
      expect(masked.workspaces[0]!.tabs[0]!.agents[1]!.finishedUnseen).toBe(true);
      expect(maskViewedAgents(masked, new Set(), viewedTerminalIds())).toBe(masked);
    } finally {
      release();
    }
    expect(maskViewedAgents(overview, new Set(), viewedTerminalIds())).toBe(overview);
  });
});

describe("clearFinishedUnseenInOverview", () => {
  it("optimistically clears finishedUnseen only for matching panes and preserves reference when unchanged", async () => {
    // Computed specifier: keep react-native ambient types out of server tsconfig.json.
    const hooksPath = "../client/ui/hooks.js";
    const { clearFinishedUnseenInOverview } = (await import(hooksPath)) as {
      clearFinishedUnseenInOverview: <T>(data: T, match: { terminalId?: string; agentId?: string }) => T;
    };
    const overview = {
      workspaces: [
        {
          tabs: [
            {
              agents: [
                makeAgent("hc:t1", { finishedUnseen: true, paseoAgentId: "a1" }),
                makeAgent("hc:t2", { finishedUnseen: true, paseoAgentId: "a2" }),
              ],
            },
          ],
        },
      ],
    };

    const byTerminal = clearFinishedUnseenInOverview(overview, { terminalId: "hc:t1" });
    expect(byTerminal).not.toBe(overview);
    expect(byTerminal.workspaces[0]!.tabs[0]!.agents[0]!.finishedUnseen).toBe(false);
    expect(byTerminal.workspaces[0]!.tabs[0]!.agents[1]!.finishedUnseen).toBe(true);

    // Clearing an already-seen pane returns the same object reference.
    expect(clearFinishedUnseenInOverview(byTerminal, { terminalId: "hc:t1" })).toBe(byTerminal);

    // Clearing by paseoAgentId also works.
    const byAgent = clearFinishedUnseenInOverview(byTerminal, { agentId: "a2" });
    expect(byAgent.workspaces[0]!.tabs[0]!.agents[1]!.finishedUnseen).toBe(false);
  });
});

describe("MuxChatViewer cross-host lease forwarding (#154)", () => {
  it("forwards active lease heartbeats, settled transitions, and blur/idle/unmount releases to peer local observer without extra timers or local double-renewal", async () => {
    const crossHostPath = "../client/cross-host-viewer.js";
    const { createCrossHostViewerParticipant } = (await import(crossHostPath)) as {
      createCrossHostViewerParticipant: () => {
        registerRpc: (fn: (input: Record<string, unknown>) => Promise<unknown>) => () => void;
        syncRemoteHostMappings: (mappings: {
          currentServerId?: string | null;
          machinesByServerId: ReadonlyMap<string, ReadonlySet<string>>;
          backendsByMachine: ReadonlyMap<string, ReadonlySet<"herdr-core" | "rex" | "tmux">>;
          agentToRemoteTerminalId: ReadonlyMap<string, string>;
        }) => void;
        dispose: () => void;
      };
    };

    const localObserver = createCrossHostViewerParticipant();
    const localRpc = vi.fn(async (_input: Record<string, unknown>) => ({ cleared: true }));
    const unregisterLocal = localObserver.registerRpc(localRpc);
    localObserver.syncRemoteHostMappings({
      currentServerId: "srv_local",
      machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
      backendsByMachine: new Map([["homelab", new Set<"herdr-core">(["herdr-core"])]]),
      agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-42", "hc:homelab/t3"]]),
    });

    const subscribers = new Set<(update: { kind: string; agent?: Record<string, unknown> }) => void>();
    let currentSnap: Record<string, unknown> = {
      id: "remote-chat-42",
      provider: "mux-claude",
      status: "running",
      metadata: { mux: { version: 1, terminalId: "hc:t3", harness: "claude" } },
    };
    mockPaseoOverride = {
      agents: {
        ref: () => ({
          current: () => currentSnap,
          subscribe: (fn: (update: { kind: string; agent?: Record<string, unknown> }) => void) => {
            subscribers.add(fn);
            return () => subscribers.delete(fn);
          },
        }),
      },
    };

    try {
      await withFocusWindow(true, async (win) => {
        const modPath = "../client/chat-viewer.js";
        const { CHAT_VIEWER_RENEW_MS, CHAT_VIEWER_IDLE_MS, MuxChatViewer } = (await import(modPath)) as {
          CHAT_VIEWER_RENEW_MS: number;
          CHAT_VIEWER_IDLE_MS: number;
          MuxChatViewer: (props: Record<string, unknown>) => unknown;
        };
        const remoteProps = {
          agentId: "remote-chat-42",
          workspaceId: "ws-remote",
          host: { id: "srv_homelab", label: "homelab" },
        };

        // Mount on focused window: both remote daemon and local observer acquire lease, with no extra timers.
        renderComponent(MuxChatViewer, remoteProps);
        expect(mockMarkSeen).toHaveBeenCalledTimes(1);
        expect(localRpc).toHaveBeenCalledTimes(1);
        expect(localRpc.mock.calls[0]![0]).toMatchObject({
          terminalId: "hc:homelab/t3",
          viewing: true,
          seq: 1,
        });
        expect(localRpc.mock.calls[0]![0]).not.toHaveProperty("settled");
        expect(vi.getTimerCount()).toBe(2);

        // 20s renewal renews both remote and local observer leases.
        vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS);
        expect(mockMarkSeen).toHaveBeenCalledTimes(2);
        expect(localRpc).toHaveBeenCalledTimes(2);
        expect(localRpc.mock.calls[1]![0]).toMatchObject({
          terminalId: "hc:homelab/t3",
          viewing: true,
          seq: 2,
        });

        // Remote agent finishes while user is actively viewing: local observer receives `settled: true`.
        currentSnap = { ...currentSnap, status: "idle" };
        for (const fn of subscribers) fn({ kind: "upsert", agent: currentSnap });
        expect(localRpc).toHaveBeenCalledTimes(3);
        expect(localRpc.mock.calls[2]![0]).toMatchObject({
          terminalId: "hc:homelab/t3",
          viewing: true,
          settled: true,
          seq: 3,
        });

        // Blur stops both remote and local observer leases immediately.
        win.setFocus(false);
        win.dispatch("blur");
        renderComponent(MuxChatViewer, remoteProps);
        expect(localRpc).toHaveBeenCalledTimes(4);
        expect(localRpc.mock.calls[3]![0]).toMatchObject({
          terminalId: "hc:homelab/t3",
          viewing: false,
          seq: 4,
        });
        vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
        expect(localRpc).toHaveBeenCalledTimes(4);

        // Focus re-acquires both leases.
        win.setFocus(true);
        win.dispatch("focus");
        renderComponent(MuxChatViewer, remoteProps);
        expect(localRpc).toHaveBeenCalledTimes(5);
        expect(localRpc.mock.calls[4]![0]).toMatchObject({
          terminalId: "hc:homelab/t3",
          viewing: true,
          settled: true,
          seq: 5,
        });

        // 5-min idle releases both leases and leaves 0 timers.
        vi.advanceTimersByTime(CHAT_VIEWER_IDLE_MS);
        renderComponent(MuxChatViewer, remoteProps);
        expect(localRpc.mock.calls.at(-1)![0]).toMatchObject({
          terminalId: "hc:homelab/t3",
          viewing: false,
        });
        expect(vi.getTimerCount()).toBe(0);

        // Switching to a local chat on srv_local must NOT trigger any forwarded RPC on localObserver.
        const beforeLocalChat = localRpc.mock.calls.length;
        win.dispatch("keydown");
        renderComponent(MuxChatViewer, {
          agentId: "local-chat-1",
          workspaceId: "ws-local",
          host: { id: "srv_local", label: "Mac" },
        });
        vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS);
        expect(localRpc).toHaveBeenCalledTimes(beforeLocalChat);

        resetHookRuntime();
        expect(subscribers.size).toBe(0);
      });
    } finally {
      unregisterLocal();
      localObserver.dispose();
    }
  });
});

describe("MuxChatViewer Web hidden tab / frozen route visibility (#192)", () => {
  it("imperatively releases viewing:false without re-rendering when IntersectionObserver reports hidden (display:none / react-freeze)", async () => {
    const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
    const viewedPath = "../client/viewed-agents.js";
    const { viewedAgentIds } = (await import(viewedPath)) as { viewedAgentIds: () => ReadonlySet<string> };
    let visible = true;
    let observerCallback: ((entries: readonly { isIntersecting: boolean }[]) => void) | null = null;
    const disconnect = vi.fn();
    const fakeEl = {
      getClientRects: () => (visible ? [{ width: 1, height: 1 }] : []),
    };

    const prevIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class MockIntersectionObserver {
      constructor(cb: (entries: readonly { isIntersecting: boolean }[]) => void) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {
        disconnect();
      }
    };
    (globalThis as { document?: unknown }).document = {
      visibilityState: "visible",
      hasFocus: () => true,
      querySelector: () => fakeEl,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      renderComponent(MuxChatViewer, { agentId: "chat-frozen-1", workspaceId: "ws-1" });
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls[0]![0]).toMatchObject({ agentId: "chat-frozen-1", viewing: true, seq: 1 });
      expect(viewedAgentIds().has("chat-frozen-1")).toBe(true);
      expect(observerCallback).not.toBeNull();

      // Simulate Paseo hiding the tab/route (`display: none` + `<Freeze>`): NO React re-render occurs.
      visible = false;
      observerCallback!([{ isIntersecting: false }]);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toMatchObject({ agentId: "chat-frozen-1", viewing: false, seq: 2 });
      expect(viewedAgentIds().has("chat-frozen-1")).toBe(false);

      // Advancing past multiple 20s renew intervals while hidden must NOT renew viewing:true.
      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);

      // Returning to the chat tab restores visibility and immediately re-acquires viewing:true.
      visible = true;
      observerCallback!([{ isIntersecting: true }]);
      expect(mockMarkSeen).toHaveBeenCalledTimes(3);
      expect(mockMarkSeen.mock.calls[2]![0]).toMatchObject({ agentId: "chat-frozen-1", viewing: true, seq: 3 });
      expect(viewedAgentIds().has("chat-frozen-1")).toBe(true);

      resetHookRuntime();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ agentId: "chat-frozen-1", viewing: false, seq: 4 });
    } finally {
      (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevIO;
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});

describe("MuxChatViewer push viewer lease subscription (#194 P2)", () => {
  function makeViewerSubHarness() {
    const opens: Array<{
      input: { agentId?: string; terminalId?: string; settled?: boolean; clientId?: string };
      resolveReady: () => void;
      rejectReady: (error: Error) => void;
      closeFromServer: (error?: Error) => void;
      releaseSpy: ReturnType<typeof vi.fn>;
    }> = [];

    const subscribeFn = vi.fn(
      (
        input: { agentId?: string; terminalId?: string; settled?: boolean; clientId?: string },
        _onEvent: (event: { cleared: boolean }) => void,
        options?: { onClosed?: (closed: { error?: Error }) => void },
      ) => {
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        });
        let closed = false;
        const releaseSpy = vi.fn(() => {
          closed = true;
        });
        const handle = Object.assign(
          () => {
            releaseSpy();
          },
          {
            ready,
            release: async () => {
              releaseSpy();
            },
          },
        );
        opens.push({
          input,
          resolveReady,
          rejectReady,
          closeFromServer: (error) => {
            if (closed) return;
            closed = true;
            options?.onClosed?.(error ? { error } : {});
          },
          releaseSpy,
        });
        return handle;
      },
    );

    return { opens, subscribeFn };
  }

  it("holds viewer lease via mux.pane.viewing with zero 20s heartbeat timer and zero mux.pane.seen RPCs", async () => {
    const harness = makeViewerSubHarness();
    const unregister = registerViewerSubscriber(harness.subscribeFn);

    try {
      const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
      mockPlatformOS = "ios";
      renderComponent(MuxChatViewer, { agentId: "agent-sub-1", workspaceId: "ws-1" });

      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(harness.opens[0]!.input.agentId).toBe("agent-sub-1");
      expect(harness.opens[0]!.input.clientId).toMatch(/^mux-c-/);
      expect(mockMarkSeen).not.toHaveBeenCalled();
      // Bounded ready timeout timer is armed while `handle.ready` is pending.
      expect(vi.getTimerCount()).toBe(1);

      harness.opens[0]!.resolveReady();
      await Promise.resolve();
      // Once ready settles, zero timers remain (no 20s heartbeat timer).
      expect(vi.getTimerCount()).toBe(0);

      // Advancing past multiple 20s renewal windows keeps zero timers and sends zero RPCs.
      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 4);
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(harness.opens[0]!.releaseSpy).not.toHaveBeenCalled();

      // Backgrounding releases the subscription imperatively without calling mux.pane.seen(viewing: false).
      mockForeground = false;
      renderComponent(MuxChatViewer, { agentId: "agent-sub-1", workspaceId: "ws-1" });
      expect(harness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).not.toHaveBeenCalled();

      // Returning to foreground re-opens the subscription; unmount releases it.
      mockForeground = true;
      renderComponent(MuxChatViewer, { agentId: "agent-sub-1", workspaceId: "ws-1" });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(2);

      resetHookRuntime();
      expect(harness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("imperatively closes and re-opens mux.pane.viewing on IntersectionObserver hide/show under react-freeze without React re-render", async () => {
    const harness = makeViewerSubHarness();
    const unregister = registerViewerSubscriber(harness.subscribeFn);
    const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
    const viewedPath = "../client/viewed-agents.js";
    const { viewedAgentIds } = (await import(viewedPath)) as { viewedAgentIds: () => ReadonlySet<string> };

    let visible = true;
    let observerCallback: ((entries: readonly { isIntersecting: boolean }[]) => void) | null = null;
    const disconnect = vi.fn();
    const fakeEl = {
      getClientRects: () => (visible ? [{ width: 1, height: 1 }] : []),
    };

    const prevIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class MockIntersectionObserver {
      constructor(cb: (entries: readonly { isIntersecting: boolean }[]) => void) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {
        disconnect();
      }
    };
    (globalThis as { document?: unknown }).document = {
      visibilityState: "visible",
      hasFocus: () => true,
      querySelector: () => fakeEl,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      renderComponent(MuxChatViewer, { agentId: "chat-sub-frozen", workspaceId: "ws-1" });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(viewedAgentIds().has("chat-sub-frozen")).toBe(true);
      // Web window-attention check timer + bounded ready timeout while `handle.ready` is pending.
      expect(vi.getTimerCount()).toBe(2);

      harness.opens[0]!.resolveReady();
      await Promise.resolve();
      // Once ready settles, only the web window-attention check timer remains (zero 20s heartbeat timer).
      expect(vi.getTimerCount()).toBe(1);

      // Tab hidden via display:none + react-freeze: NO React re-render occurs; handle() is called immediately.
      visible = false;
      observerCallback!([{ isIntersecting: false }]);
      expect(harness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(viewedAgentIds().has("chat-sub-frozen")).toBe(false);
      expect(mockMarkSeen).not.toHaveBeenCalled();

      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 3);
      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).not.toHaveBeenCalled();

      // Tab becomes visible again: re-opens subscription imperatively with zero React re-render.
      visible = true;
      observerCallback!([{ isIntersecting: true }]);
      expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
      expect(viewedAgentIds().has("chat-sub-frozen")).toBe(true);
      expect(mockMarkSeen).not.toHaveBeenCalled();

      resetHookRuntime();
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(harness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).not.toHaveBeenCalled();
    } finally {
      unregister();
      (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevIO;
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it("falls back to mux.pane.seen + 20s timer on ready reject or onClosed, and remembers permanent unsupported hosts", async () => {
    const harness = makeViewerSubHarness();
    const unregister = registerViewerSubscriber(harness.subscribeFn);

    try {
      const { CHAT_VIEWER_RENEW_MS, MuxChatViewer } = await loadChatViewer();
      mockPlatformOS = "ios";

      // Case 1: transient onClosed while holding -> immediate RPC fallback + 20s timer + viewing:false on unmount.
      renderComponent(MuxChatViewer, { agentId: "agent-fallback-1", workspaceId: "ws-1" });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).not.toHaveBeenCalled();

      harness.opens[0]!.closeFromServer(new Error("plugin stopped"));
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls[0]![0]).toMatchObject({ agentId: "agent-fallback-1", viewing: true });
      // 20s RPC renewal timer + 5s backoff upgrade retry timer (transient close stays retryable).
      expect(vi.getTimerCount()).toBe(2);

      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toMatchObject({ agentId: "agent-fallback-1", viewing: true });

      resetHookRuntime();
      expect(mockMarkSeen).toHaveBeenCalledTimes(3);
      expect(mockMarkSeen.mock.calls[2]![0]).toMatchObject({ agentId: "agent-fallback-1", viewing: false });
      expect(vi.getTimerCount()).toBe(0);

      // Case 2: permanent unsupported error on ready -> immediate RPC fallback, and next mount skips subscribe entirely.
      mockMarkSeen.mockClear();
      const opensBeforeUnsupported = harness.subscribeFn.mock.calls.length;
      renderComponent(MuxChatViewer, { agentId: "agent-fallback-2", workspaceId: "ws-1" });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(opensBeforeUnsupported + 1);
      harness.opens[opensBeforeUnsupported]!.rejectReady(new Error("Update the host to use plugin subscriptions and binary plugin RPC"));
      await Promise.resolve();
      await Promise.resolve();

      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls[0]![0]).toMatchObject({ agentId: "agent-fallback-2", viewing: true });
      // Permanent unsupported error schedules NO upgrade retry timer (only the 20s RPC renewal timer).
      expect(vi.getTimerCount()).toBe(1);
      resetHookRuntime();
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toMatchObject({ agentId: "agent-fallback-2", viewing: false });

      // Next mount goes straight to RPC without attempting subscribe again.
      mockMarkSeen.mockClear();
      renderComponent(MuxChatViewer, { agentId: "agent-fallback-3", workspaceId: "ws-1" });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(opensBeforeUnsupported + 1);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls[0]![0]).toMatchObject({ agentId: "agent-fallback-3", viewing: true });
    } finally {
      unregister();
    }
  });

  it("retries with backoff to upgrade from transient RPC fallback back to mux.pane.viewing with zero lease gap and zero double-hold (#251)", async () => {
    const { FinishedUnseenStore } = await import("../server/finished-unseen.js");
    const store = new FinishedUnseenStore();
    const activeSubLeases: Array<{ release: () => void }> = [];

    // Wire mockMarkSeen to the real FinishedUnseenStore so we verify zero gap and zero double-hold on the server!
    mockMarkSeen.mockImplementation(async (input: Record<string, unknown>) => {
      store.setViewing({
        agentId: String(input.agentId),
        viewing: Boolean(input.viewing),
        viewerId: String(input.viewerId),
        seq: Number(input.seq),
      });
      return { cleared: false };
    });

    const opens: Array<{
      resolveReady: () => void;
      rejectReady: (error: Error) => void;
      closeFromServer: (error?: Error) => void;
      releaseSpy: ReturnType<typeof vi.fn>;
    }> = [];
    const subscribeFn = vi.fn(
      (
        input: { agentId?: string; clientId?: string },
        _onEvent: (event: { cleared: boolean }) => void,
        options?: { onClosed?: (closed: { error?: Error }) => void },
      ) => {
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        });
        let closed = false;
        let serverLease: { release: () => void } | null = null;
        const releaseSpy = vi.fn(() => {
          if (closed) return;
          closed = true;
          serverLease?.release();
          serverLease = null;
        });
        const handle = Object.assign(
          () => {
            releaseSpy();
          },
          {
            ready,
            release: async () => {
              releaseSpy();
            },
          },
        );
        opens.push({
          resolveReady: () => {
            if (!closed) {
              // Server acquires connection-bound lease synchronously before acknowledging `ready`.
              serverLease = store.acquireViewingLease({
                agentId: input.agentId,
                leaseId: `sub-${opens.length}`,
              });
              activeSubLeases.push(serverLease);
            }
            resolveReady();
          },
          rejectReady,
          closeFromServer: (error) => {
            if (closed) return;
            closed = true;
            serverLease?.release();
            serverLease = null;
            options?.onClosed?.(error ? { error } : {});
          },
          releaseSpy,
        });
        return handle;
      },
    );

    const unregister = registerViewerSubscriber(subscribeFn);
    try {
      const modPath = "../client/chat-viewer.js";
      const { CHAT_VIEWER_RENEW_MS, CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS, MuxChatViewer } = (await import(modPath)) as {
        CHAT_VIEWER_RENEW_MS: number;
        CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS: readonly number[];
        MuxChatViewer: (props: Record<string, unknown>) => unknown;
      };
      mockPlatformOS = "ios";

      renderComponent(MuxChatViewer, { agentId: "agent-upgrade", workspaceId: "ws-1" });
      opens[0]!.resolveReady();
      await Promise.resolve();
      expect(store.isViewing("tmux:%1", "agent-upgrade")).toBe(true);
      expect(mockMarkSeen).not.toHaveBeenCalled();

      // Transient "Plugin subscription closed" MUST NOT permanently disable subscriptions!
      opens[0]!.closeFromServer(new Error("Plugin subscription closed"));
      // Immediately falls back to RPC (zero gap!) and schedules 5s upgrade retry.
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls[0]![0]).toMatchObject({ agentId: "agent-upgrade", viewing: true });
      expect(store.isViewing("tmux:%1", "agent-upgrade")).toBe(true);

      // 5s backoff -> upgrade attempt #1 opens; rejects transiently -> RPC stays active (no extra viewing:true spam), backs off to 15s.
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[0]!);
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      opens[1]!.rejectReady(new Error("Plugin is not available: paseo-mux"));
      await Promise.resolve();
      await Promise.resolve();
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(store.isViewing("tmux:%1", "agent-upgrade")).toBe(true);

      // 15s backoff (total t=20s) -> both 20s RPC renewal AND upgrade attempt #2 run cleanly (zero gap while #2 connects).
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[1]!);
      expect(subscribeFn).toHaveBeenCalledTimes(3);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(store.isViewing("tmux:%1", "agent-upgrade")).toBe(true);

      // Upgrade attempt #2 resolves ready -> immediately stops 20s timer AND releases old RPC lease (viewing: false)!
      opens[2]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(mockMarkSeen).toHaveBeenCalledTimes(3);
      expect(mockMarkSeen.mock.calls[2]![0]).toMatchObject({ agentId: "agent-upgrade", viewing: false });
      expect(vi.getTimerCount()).toBe(0);
      // Lease is STILL held continuously via the upgraded subscription!
      expect(store.isViewing("tmux:%1", "agent-upgrade")).toBe(true);

      // Advancing past 20s sends ZERO RPCs (back in timer-free subscription mode).
      vi.advanceTimersByTime(CHAT_VIEWER_RENEW_MS * 2);
      expect(mockMarkSeen).toHaveBeenCalledTimes(3);

      // Unmounting closes the upgraded subscription with zero extra viewing:false RPC and drops isViewing to false
      // — proving NO double-held RPC lease remained!
      resetHookRuntime();
      expect(opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).toHaveBeenCalledTimes(3);
      expect(store.isViewing("tmux:%1", "agent-upgrade")).toBe(false);

      // Test unmount mid-upgrade: closes pending upgrade handle, releases RPC lease, and ignores late resolveReady().
      mockMarkSeen.mockClear();
      renderComponent(MuxChatViewer, { agentId: "agent-mid-unmount", workspaceId: "ws-1" });
      opens[3]!.closeFromServer(new Error("Plugin subscription closed"));
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[0]!);
      expect(subscribeFn).toHaveBeenCalledTimes(5);
      // Unmount BEFORE opens[4].ready resolves.
      resetHookRuntime();
      expect(opens[4]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
      expect(mockMarkSeen.mock.calls[1]![0]).toMatchObject({ agentId: "agent-mid-unmount", viewing: false });
      expect(vi.getTimerCount()).toBe(0);
      // Late resolve on abandoned upgrade handle does nothing.
      opens[4]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(mockMarkSeen).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
    }
  });

  it("times out hung initial and upgrade handle.ready handshakes to RPC fallback / retry and ignores late callbacks (#546)", async () => {
    const { FinishedUnseenStore } = await import("../server/finished-unseen.js");
    const store = new FinishedUnseenStore();
    mockMarkSeen.mockImplementation(async (input: Record<string, unknown>) => {
      store.setViewing({
        agentId: String(input.agentId),
        viewing: Boolean(input.viewing),
        viewerId: String(input.viewerId),
        seq: Number(input.seq),
      });
      return { cleared: false };
    });

    const opens: Array<{
      resolveReady: () => void;
      rejectReady: (error: Error) => void;
      closeFromServer: (error?: Error) => void;
      releaseSpy: ReturnType<typeof vi.fn>;
    }> = [];
    const subscribeFn = vi.fn(
      (
        input: { agentId?: string },
        _onEvent: (event: { cleared: boolean }) => void,
        options?: { onClosed?: (closed: { error?: Error }) => void },
      ) => {
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        });
        let closed = false;
        let serverLease: { release: () => void } | null = null;
        const releaseSpy = vi.fn(() => {
          if (closed) return;
          closed = true;
          serverLease?.release();
          serverLease = null;
        });
        const handle = Object.assign(() => releaseSpy(), {
          ready,
          release: async () => releaseSpy(),
        });
        opens.push({
          resolveReady: () => {
            if (!closed) {
              serverLease = store.acquireViewingLease({
                agentId: input.agentId,
                leaseId: `sub-${opens.length}`,
              });
            }
            resolveReady();
          },
          rejectReady,
          closeFromServer: (error) => {
            serverLease?.release();
            serverLease = null;
            options?.onClosed?.(error ? { error } : {});
          },
          releaseSpy,
        });
        return handle;
      },
    );

    const unregister = registerViewerSubscriber(subscribeFn);
    try {
      const modPath = "../client/chat-viewer.js";
      const {
        CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS,
        CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS,
        MuxChatViewer,
      } = (await import(modPath)) as {
        CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS: number;
        CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS: readonly number[];
        MuxChatViewer: (props: Record<string, unknown>) => unknown;
      };
      mockPlatformOS = "ios";

      // 1. Initial acquireLease hangs on `handle.ready` without firing `onClosed`.
      renderComponent(MuxChatViewer, { agentId: "agent-hang-init", workspaceId: "ws-1" });
      expect(subscribeFn).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(store.hasActiveViewerLease("tmux:%1", "agent-hang-init")).toBe(false);

      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS - 1);
      expect(opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(mockMarkSeen).not.toHaveBeenCalled();

      // At the bounded ready timeout, the hung handle is closed and RPC fallback immediately establishes a lease.
      vi.advanceTimersByTime(1);
      expect(opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls[0]![0]).toMatchObject({ agentId: "agent-hang-init", viewing: true });
      expect(store.hasActiveViewerLease("tmux:%1", "agent-hang-init")).toBe(true);

      // Late resolve or late permanent-unsupported close from timed-out handle #0 must be ignored.
      opens[0]!.resolveReady();
      opens[0]!.closeFromServer(new Error("Update the host to use plugin subscriptions and binary plugin RPC"));
      await Promise.resolve();
      await Promise.resolve();

      // 2. First upgrade retry (#1) also hangs on `handle.ready` without firing `onClosed`.
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[0]!);
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      expect(opens[1]!.releaseSpy).not.toHaveBeenCalled();

      // Upgrade ready timeout closes hung handle #1 and unblocks `pendingUpgradeHandle` for subsequent retries.
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      expect(opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(store.hasActiveViewerLease("tmux:%1", "agent-hang-init")).toBe(true);

      // Next backoff retry (#2) is NOT blocked by hung #1 and promotes cleanly once ready resolves.
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[1]!);
      expect(subscribeFn).toHaveBeenCalledTimes(3);
      opens[2]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(mockMarkSeen.mock.calls.at(-1)![0]).toMatchObject({ agentId: "agent-hang-init", viewing: false });
      expect(store.hasActiveViewerLease("tmux:%1", "agent-hang-init")).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Late callbacks from timed-out handles #0 and #1 must NEVER close or replace promoted handle #2!
      opens[0]!.closeFromServer(new Error("late dead socket 0"));
      opens[1]!.resolveReady();
      opens[1]!.closeFromServer(new Error("late dead socket 1"));
      await Promise.resolve();
      await Promise.resolve();
      expect(opens[2]!.releaseSpy).not.toHaveBeenCalled();
      expect(store.hasActiveViewerLease("tmux:%1", "agent-hang-init")).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Unmounting while a ready timer is pending clears every timer cleanly.
      resetHookRuntime();
      expect(opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      renderComponent(MuxChatViewer, { agentId: "agent-unmount-pending", workspaceId: "ws-1" });
      expect(vi.getTimerCount()).toBe(1);
      resetHookRuntime();
      expect(opens[3]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      unregister();
    }
  });

  it("rebuilds live subscription make-before-break on same-host recovery, falls back if rebuild hangs, and ignores other hosts/hidden/unmounted (#546)", async () => {
    const { FinishedUnseenStore } = await import("../server/finished-unseen.js");
    const store = new FinishedUnseenStore();
    mockMarkSeen.mockImplementation(async (input: Record<string, unknown>) => {
      store.setViewing({
        agentId: String(input.agentId),
        viewing: Boolean(input.viewing),
        viewerId: String(input.viewerId),
        seq: Number(input.seq),
      });
      return { cleared: false };
    });

    const opens: Array<{
      resolveReady: () => void;
      rejectReady: (error: Error) => void;
      closeFromServer: (error?: Error) => void;
      releaseSpy: ReturnType<typeof vi.fn>;
    }> = [];
    const subscribeFn = vi.fn(
      (
        input: { agentId?: string },
        _onEvent: (event: { cleared: boolean }) => void,
        options?: { onClosed?: (closed: { error?: Error }) => void },
      ) => {
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        });
        let closed = false;
        let serverLease: { release: () => void } | null = null;
        const releaseSpy = vi.fn(() => {
          if (closed) return;
          closed = true;
          serverLease?.release();
          serverLease = null;
        });
        const handle = Object.assign(() => releaseSpy(), {
          ready,
          release: async () => releaseSpy(),
        });
        opens.push({
          resolveReady: () => {
            if (!closed) {
              serverLease = store.acquireViewingLease({
                agentId: input.agentId,
                leaseId: `rec-${opens.length}`,
              });
            }
            resolveReady();
          },
          rejectReady,
          closeFromServer: (error) => {
            serverLease?.release();
            serverLease = null;
            options?.onClosed?.(error ? { error } : {});
          },
          releaseSpy,
        });
        return handle;
      },
    );

    const unregister = registerViewerSubscriber(subscribeFn);
    try {
      const modPath = "../client/chat-viewer.js";
      const { CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS, MuxChatViewer } = (await import(modPath)) as {
        CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS: number;
        MuxChatViewer: (props: Record<string, unknown>) => unknown;
      };
      mockPlatformOS = "ios";

      renderComponent(MuxChatViewer, {
        agentId: "agent-rec-1",
        workspaceId: "ws-1",
        host: { id: "host-a", label: "Mac" },
      });
      opens[0]!.resolveReady();
      await Promise.resolve();
      expect(store.hasActiveViewerLease("tmux:%1", "agent-rec-1")).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Recovery of a DIFFERENT host is ignored.
      notifyViewerHostRecovery("host-b");
      expect(subscribeFn).toHaveBeenCalledTimes(1);
      expect(opens[0]!.releaseSpy).not.toHaveBeenCalled();

      // Recovery of the SAME host rebuilds subscription even while `!usingRpcFallback` (silent death recovery).
      notifyViewerHostRecovery("host-a");
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      // Make-before-break: old handle #0 stays open while #1 connects -> ZERO gap in the server lease!
      expect(opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(store.hasActiveViewerLease("tmux:%1", "agent-rec-1")).toBe(true);

      // Once #1 resolves ready, old handle #0 is closed immediately (no long double-hold) and 0 timers remain.
      opens[1]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(opens[1]!.releaseSpy).not.toHaveBeenCalled();
      expect(store.hasActiveViewerLease("tmux:%1", "agent-rec-1")).toBe(true);
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      // Late onClosed from old handle #0 must NEVER close or replace handle #1.
      opens[0]!.closeFromServer(new Error("stale close from old handle"));
      expect(opens[1]!.releaseSpy).not.toHaveBeenCalled();
      expect(mockMarkSeen).not.toHaveBeenCalled();
      expect(store.hasActiveViewerLease("tmux:%1", "agent-rec-1")).toBe(true);

      // If a recovery rebuild hangs past the ready timeout, BOTH the hung rebuild and pre-recovery handle close
      // and RPC fallback kicks in immediately so the server lease is restored even if #1 had died silently.
      notifyViewerHostRecovery("host-a");
      expect(subscribeFn).toHaveBeenCalledTimes(3);
      expect(opens[1]!.releaseSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      expect(opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen).toHaveBeenCalledTimes(1);
      expect(mockMarkSeen.mock.calls[0]![0]).toMatchObject({ agentId: "agent-rec-1", viewing: true });
      expect(store.hasActiveViewerLease("tmux:%1", "agent-rec-1")).toBe(true);

      // Unmounted component does NOT reconnect on recovery and clears all timers.
      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);
      notifyViewerHostRecovery("host-a");
      expect(subscribeFn).toHaveBeenCalledTimes(3);
    } finally {
      unregister();
    }
  });

  it("does not reconnect hidden pages or hidden frozen tabs on same-host recovery and clears ready timers on hide (#546)", async () => {
    const harness = makeViewerSubHarness();
    const unregister = registerViewerSubscriber(harness.subscribeFn);
    const { MuxChatViewer } = await loadChatViewer();
    let visible = true;
    let observerCallback: ((entries: readonly { isIntersecting: boolean }[]) => void) | null = null;
    const fakeEl = {
      getClientRects: () => (visible ? [{ width: 1, height: 1 }] : []),
    };
    let visibilityState: "visible" | "hidden" = "visible";

    const prevIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class MockIntersectionObserver {
      constructor(cb: (entries: readonly { isIntersecting: boolean }[]) => void) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
    };
    (globalThis as { document?: unknown }).document = {
      get visibilityState() {
        return visibilityState;
      },
      hasFocus: () => true,
      querySelector: () => fakeEl,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      renderComponent(MuxChatViewer, {
        agentId: "agent-hidden-rec",
        workspaceId: "ws-1",
        host: { id: "host-a", label: "Mac" },
      });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
      // Attention check timer + pending ready timeout timer.
      expect(vi.getTimerCount()).toBe(2);

      // Hiding the frozen tab while ready is still pending releases the handle and clears the ready timer immediately.
      visible = false;
      observerCallback!([{ isIntersecting: false }]);
      expect(harness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      // Same-host recovery while hidden tab is not visible must NOT reconnect.
      notifyViewerHostRecovery("host-a");
      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);

      // Tab becomes visible again and resolves ready.
      visible = true;
      observerCallback!([{ isIntersecting: true }]);
      expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
      harness.opens[1]!.resolveReady();
      await Promise.resolve();

      // Hidden document (`document.visibilityState === "hidden"`) must NOT reconnect on recovery.
      visibilityState = "hidden";
      notifyViewerHostRecovery("host-a");
      expect(harness.subscribeFn).toHaveBeenCalledTimes(2);

      // Hidden DOM element (before IntersectionObserver fires) releases lease and does NOT reconnect.
      visibilityState = "visible";
      visible = false;
      notifyViewerHostRecovery("host-a");
      expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
      expect(harness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);

      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      unregister();
      (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevIO;
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it("cancels a hung pending recovery rebuild when same-host recovery fires again (#565)", async () => {
    const harness = makeViewerSubHarness();
    const unregister = registerViewerSubscriber(harness.subscribeFn);

    try {
      const { MuxChatViewer } = await loadChatViewer();
      mockPlatformOS = "ios";

      renderComponent(MuxChatViewer, {
        agentId: "agent-rec-cancel",
        workspaceId: "ws-1",
        host: { id: "host-a", label: "Mac" },
      });
      harness.opens[0]!.resolveReady();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);

      // First recovery opens a pending rebuild (#1) whose `ready` hangs.
      notifyViewerHostRecovery("host-a");
      expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
      expect(harness.opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(harness.opens[1]!.releaseSpy).not.toHaveBeenCalled();

      // Second recovery while #1's `ready` is still pending cancels #1 and opens a third subscription (#2).
      notifyViewerHostRecovery("host-a");
      expect(harness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(harness.subscribeFn).toHaveBeenCalledTimes(3);
      expect(harness.opens[0]!.releaseSpy).not.toHaveBeenCalled();

      // Late settlement on cancelled #1 must not replace #2 or release #0.
      harness.opens[1]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(harness.opens[2]!.releaseSpy).not.toHaveBeenCalled();
      expect(mockMarkSeen).not.toHaveBeenCalled();

      // Promoting #2 closes #0 and leaves zero timers.
      harness.opens[2]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(harness.opens[2]!.releaseSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      resetHookRuntime();
      expect(harness.opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      unregister();
    }
  });

  it("starts mux.pane.seen(viewing: true) before closing the old subscription when a rebuild fails, times out, or falls back (#565)", async () => {
    const { FinishedUnseenStore } = await import("../server/finished-unseen.js");
    const store = new FinishedUnseenStore();
    const events: string[] = [];
    const leaseAliveAfterClose = new Map<number, boolean>();

    mockMarkSeen.mockImplementation(async (input: Record<string, unknown>) => {
      events.push(`rpc:viewing:${String(input.viewing)}`);
      store.setViewing({
        agentId: String(input.agentId),
        viewing: Boolean(input.viewing),
        viewerId: String(input.viewerId),
        seq: Number(input.seq),
      });
      return { cleared: false };
    });

    const opens: Array<{
      resolveReady: () => void;
      rejectReady: (error: Error) => void;
      closeFromServer: (error?: Error) => void;
      releaseSpy: ReturnType<typeof vi.fn>;
    }> = [];
    const subscribeFn = vi.fn(
      (
        input: { agentId?: string },
        _onEvent: (event: { cleared: boolean }) => void,
        options?: { onClosed?: (closed: { error?: Error }) => void },
      ) => {
        const idx = opens.length;
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        });
        let closed = false;
        let serverLease: { release: () => void } | null = null;
        const releaseSpy = vi.fn(() => {
          if (closed) return;
          closed = true;
          serverLease?.release();
          serverLease = null;
          events.push(`close:#${idx}`);
          leaseAliveAfterClose.set(idx, store.hasActiveViewerLease("tmux:%1", input.agentId));
        });
        const handle = Object.assign(() => releaseSpy(), {
          ready,
          release: async () => releaseSpy(),
        });
        opens.push({
          resolveReady: () => {
            if (!closed) {
              serverLease = store.acquireViewingLease({
                agentId: input.agentId,
                leaseId: `gap-${idx}`,
              });
            }
            resolveReady();
          },
          rejectReady,
          closeFromServer: (error) => {
            serverLease?.release();
            serverLease = null;
            options?.onClosed?.(error ? { error } : {});
          },
          releaseSpy,
        });
        return handle;
      },
    );

    const unregister = registerViewerSubscriber(subscribeFn);
    try {
      const modPath = "../client/chat-viewer.js";
      const { CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS, MuxChatViewer } = (await import(modPath)) as {
        CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS: number;
        MuxChatViewer: (props: Record<string, unknown>) => unknown;
      };
      mockPlatformOS = "ios";

      // Case 1: recovery rebuild rejects while old handle #0 is still healthy.
      renderComponent(MuxChatViewer, {
        agentId: "agent-gap-reject",
        workspaceId: "ws-1",
        host: { id: "host-a", label: "Mac" },
      });
      opens[0]!.resolveReady();
      await Promise.resolve();
      expect(store.hasActiveViewerLease("tmux:%1", "agent-gap-reject")).toBe(true);

      notifyViewerHostRecovery("host-a");
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      opens[1]!.rejectReady(new Error("transient rebuild failure"));
      await Promise.resolve();
      await Promise.resolve();

      expect(events.indexOf("rpc:viewing:true")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#0"));
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#1"));
      expect(leaseAliveAfterClose.get(0)).toBe(true);
      expect(opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);

      // Case 2: recovery rebuild times out while old handle #2 is still healthy.
      events.length = 0;
      leaseAliveAfterClose.clear();
      renderComponent(MuxChatViewer, {
        agentId: "agent-gap-timeout",
        workspaceId: "ws-1",
        host: { id: "host-a", label: "Mac" },
      });
      opens[2]!.resolveReady();
      await Promise.resolve();
      notifyViewerHostRecovery("host-a");
      expect(subscribeFn).toHaveBeenCalledTimes(4);
      vi.advanceTimersByTime(CHAT_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);

      expect(events.indexOf("rpc:viewing:true")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#2"));
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#3"));
      expect(leaseAliveAfterClose.get(2)).toBe(true);
      expect(opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(opens[3]!.releaseSpy).toHaveBeenCalledTimes(1);
      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);

      // Case 3: host recovery fallback when subscriber is no longer available (fallbackFromSubscription path).
      events.length = 0;
      leaseAliveAfterClose.clear();
      renderComponent(MuxChatViewer, {
        agentId: "agent-gap-unsub",
        workspaceId: "ws-1",
        host: { id: "host-a", label: "Mac" },
      });
      opens[4]!.resolveReady();
      await Promise.resolve();
      unregister();
      notifyViewerHostRecovery("host-a");

      expect(events.indexOf("rpc:viewing:true")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#4"));
      expect(leaseAliveAfterClose.get(4)).toBe(true);
      expect(opens[4]!.releaseSpy).toHaveBeenCalledTimes(1);
      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      unregister();
    }
  });
});
