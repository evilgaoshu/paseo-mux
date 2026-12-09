import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OVERVIEW_QUERY_KEY, OVERVIEW_REFETCH_MS, OVERVIEW_STALE_MS } from "../client/helpers.js";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";

type EffectEntry = {
  deps: readonly unknown[] | undefined;
  cleanup?: (() => void) | void;
  effect: () => (() => void) | void;
};

let stateValues: unknown[] = [];
let stateIdx = 0;
let refValues: { current: unknown }[] = [];
let refIdx = 0;
let memoEntries: Array<{ deps: readonly unknown[]; value: unknown }> = [];
let memoIdx = 0;
let effectEntries: EffectEntry[] = [];
let effectIdx = 0;
let pendingEffects: number[] = [];

function resetHookRuntime() {
  for (const entry of effectEntries) entry.cleanup?.();
  stateValues = [];
  stateIdx = 0;
  refValues = [];
  refIdx = 0;
  memoEntries = [];
  memoIdx = 0;
  effectEntries = [];
  effectIdx = 0;
  pendingEffects = [];
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderHook<T>(fn: () => T): T {
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  pendingEffects = [];
  const result = fn();
  for (const idx of pendingEffects) {
    const entry = effectEntries[idx]!;
    entry.cleanup?.();
    entry.cleanup = entry.effect();
  }
  return result;
}

const appStateListeners = new Set<(state: string) => void>();
const appStateMock: {
  currentState: string | undefined;
  addEventListener: ReturnType<typeof vi.fn>;
} = {
  currentState: "active",
  addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
    appStateListeners.add(listener);
    return { remove: vi.fn(() => { appStateListeners.delete(listener); }) };
  }),
};

let lastUseQueryOptions: Record<string, unknown> | null = null;
let mockRefetch: ReturnType<typeof vi.fn> = vi.fn(async () => ({ data: undefined }));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const idx = stateIdx++;
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = stateValues[idx] as T;
        stateValues[idx] = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [stateValues[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const idx = refIdx++;
      if (!(idx in refValues)) refValues[idx] = { current: init };
      return refValues[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps: readonly unknown[]) => {
      const idx = memoIdx++;
      const prev = memoEntries[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        memoEntries[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
      const idx = memoIdx++;
      const prev = memoEntries[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        memoEntries[idx] = { deps, value: fn };
        return fn;
      }
      return prev.value as T;
    },
    useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
      const idx = effectIdx++;
      const prev = effectEntries[idx];
      if (!prev) {
        effectEntries[idx] = { deps, effect };
        pendingEffects.push(idx);
      } else if (deps === undefined || depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        prev.effect = effect;
        pendingEffects.push(idx);
      }
    },
  };
});

vi.mock("react-native", () => ({
  AppState: appStateMock,
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({}),
  useRpc: () => vi.fn(async () => ({})),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(async () => {}),
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQuery: (options: Record<string, unknown>) => {
    lastUseQueryOptions = options;
    return {
      data: undefined,
      error: null,
      isFetching: false,
      dataUpdatedAt: 0,
      refetch: mockRefetch,
    };
  },
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

const rowTextsSpy = vi.fn((...args: unknown[]) => ({
  place: "tab 1",
  pin: "",
  times: String(args[2]),
  cache: null,
  alert: false,
  speech: "agent",
}));

vi.mock("../client/row.js", () => ({
  rowTexts: (...args: unknown[]) => rowTextsSpy(...args),
}));

vi.mock("../client/ui/pane-row.js", () => ({ PaneRow: () => null }));
vi.mock("../client/ui/primitives.js", () => ({
  Badge: () => null,
  HostBadge: () => null,
  IconButton: () => null,
  RowButton: () => null,
}));

beforeEach(() => {
  resetHookRuntime();
  appStateListeners.clear();
  appStateMock.currentState = "active";
  appStateMock.addEventListener.mockClear();
  lastUseQueryOptions = null;
  mockRefetch = vi.fn(async () => ({ data: undefined }));
  rowTextsSpy.mockClear();
});

afterEach(() => {
  resetHookRuntime();
  Reflect.deleteProperty(globalThis, "document");
});

async function loadHooks() {
  // Computed specifier: keep react-native ambient types out of server tsconfig.json.
  const modPath = "../client/ui/hooks.js";
  return (await import(modPath)) as {
    isForegroundState: (appState?: string, visibilityState?: string) => boolean;
    overviewQueryOptions: (foreground: boolean) => Record<string, unknown>;
    useOverview: () => { query: Record<string, unknown>; refresh: () => void; refreshing: boolean };
  };
}

describe("overview polling interval & background pause", () => {
  it("widens overview refetch interval to 8–10s and configures staleTime", () => {
    expect(OVERVIEW_REFETCH_MS).toBeGreaterThanOrEqual(8_000);
    expect(OVERVIEW_REFETCH_MS).toBeLessThanOrEqual(10_000);
    expect(OVERVIEW_STALE_MS).toBeGreaterThan(0);
    expect(OVERVIEW_STALE_MS).toBeLessThanOrEqual(OVERVIEW_REFETCH_MS);
  });

  it("evaluates foreground state across AppState and Web document visibilityState", async () => {
    const { isForegroundState, overviewQueryOptions } = await loadHooks();
    expect(isForegroundState("active", "visible")).toBe(true);
    expect(isForegroundState(undefined, undefined)).toBe(true);
    expect(isForegroundState("background", "visible")).toBe(false);
    expect(isForegroundState("inactive", "visible")).toBe(false);
    expect(isForegroundState("active", "hidden")).toBe(false);
    // Unrecognised/initial states must not block the first overview load.
    expect(isForegroundState("unknown", "visible")).toBe(true);
    expect(isForegroundState("extension", undefined)).toBe(true);

    const fg = overviewQueryOptions(true);
    expect(fg).toMatchObject({
      queryKey: OVERVIEW_QUERY_KEY,
      enabled: true,
      retry: 1,
      refetchIntervalInBackground: false,
      staleTime: OVERVIEW_STALE_MS,
    });
    expect(typeof fg.retryDelay).toBe("function");
    const retryDelay = fg.retryDelay as (attempt: number) => number;
    expect(retryDelay(0)).toBe(1_000);
    expect(retryDelay(1)).toBe(2_000);
    expect(retryDelay(2)).toBe(4_000);
    expect(retryDelay(5)).toBe(30_000);

    expect(typeof fg.refetchInterval).toBe("function");
    const refetchInterval = fg.refetchInterval as (query: { state: { status: string } }) => number | false;
    expect(refetchInterval({ state: { status: "success" } })).toBe(OVERVIEW_REFETCH_MS);
    expect(refetchInterval({ state: { status: "pending" } })).toBe(OVERVIEW_REFETCH_MS);
    expect(refetchInterval({ state: { status: "error" } })).toBe(false);

    const bg = overviewQueryOptions(false);
    expect(bg).toMatchObject({
      queryKey: OVERVIEW_QUERY_KEY,
      enabled: false,
      retry: 1,
      refetchInterval: false,
      refetchIntervalInBackground: false,
      staleTime: OVERVIEW_STALE_MS,
    });
    expect(bg.retryDelay).toBe(fg.retryDelay);
  });

  it("pauses useOverview polling on AppState background, document hidden, and query error, and resumes in foreground", async () => {
    const visibilityListeners = new Set<() => void>();
    const fakeDocument = {
      visibilityState: "visible",
      addEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.add(cb); }),
      removeEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.delete(cb); }),
    };
    Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });

    const { useOverview } = await loadHooks();

    // Foreground mount -> enabled and polling at OVERVIEW_REFETCH_MS unless the last fetch errored
    renderHook(() => useOverview());
    expect(lastUseQueryOptions).toMatchObject({
      queryKey: OVERVIEW_QUERY_KEY,
      enabled: true,
      retry: 1,
      refetchIntervalInBackground: false,
      staleTime: OVERVIEW_STALE_MS,
    });
    expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
    const fgInterval = lastUseQueryOptions?.refetchInterval as (query: { state: { status: string } }) => number | false;
    expect(fgInterval({ state: { status: "success" } })).toBe(OVERVIEW_REFETCH_MS);
    expect(fgInterval({ state: { status: "error" } })).toBe(false);
    expect(appStateListeners.size).toBe(1);
    expect(visibilityListeners.size).toBe(1);

    // App goes to background -> polling pauses
    appStateMock.currentState = "background";
    for (const listener of appStateListeners) listener("background");
    renderHook(() => useOverview());
    expect(lastUseQueryOptions).toMatchObject({ enabled: false, refetchInterval: false });

    // App returns to active -> polling resumes
    appStateMock.currentState = "active";
    for (const listener of appStateListeners) listener("active");
    renderHook(() => useOverview());
    expect(lastUseQueryOptions).toMatchObject({ enabled: true });
    const resumedInterval = lastUseQueryOptions!.refetchInterval as (q: { state: { status: string } }) => number | false;
    expect(resumedInterval({ state: { status: "success" } })).toBe(OVERVIEW_REFETCH_MS);

    // Web page becomes hidden -> polling pauses even if AppState stays active
    fakeDocument.visibilityState = "hidden";
    for (const listener of visibilityListeners) listener();
    renderHook(() => useOverview());
    expect(lastUseQueryOptions).toMatchObject({ enabled: false, refetchInterval: false });

    // Web page becomes visible -> polling resumes
    fakeDocument.visibilityState = "visible";
    for (const listener of visibilityListeners) listener();
    renderHook(() => useOverview());
    expect(lastUseQueryOptions).toMatchObject({ enabled: true });
    const visibleInterval = lastUseQueryOptions!.refetchInterval as (q: { state: { status: string } }) => number | false;
    expect(visibleInterval({ state: { status: "success" } })).toBe(OVERVIEW_REFETCH_MS);

    // Unmount cleans up both AppState and visibilitychange listeners
    resetHookRuntime();
    expect(appStateListeners.size).toBe(0);
    expect(visibilityListeners.size).toBe(0);
  });

  it("tracks manual pull-to-refresh state until refetch settles (both resolve and reject)", async () => {
    let finishRefetch!: () => void;
    mockRefetch = vi.fn(() => new Promise<void>((resolve) => { finishRefetch = resolve; }));

    const { useOverview } = await loadHooks();
    const first = renderHook(() => useOverview());
    expect(first.refreshing).toBe(false);

    first.refresh();
    expect(mockRefetch).toHaveBeenCalledOnce();
    expect(renderHook(() => useOverview()).refreshing).toBe(true);

    finishRefetch();
    await Promise.resolve();
    await Promise.resolve();
    expect(renderHook(() => useOverview()).refreshing).toBe(false);

    // Also resets refreshing cleanly if refetch rejects
    let rejectRefetch!: (err: Error) => void;
    mockRefetch = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectRefetch = reject; }));
    const second = renderHook(() => useOverview());
    second.refresh();
    expect(renderHook(() => useOverview()).refreshing).toBe(true);

    rejectRefetch(new Error("network failed"));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(renderHook(() => useOverview()).refreshing).toBe(false);
  });
});

describe("WorkspaceSection memoization", () => {
  function sampleAgent(id: string): OverviewAgent {
    return overviewAgentSchema.parse({
      terminalId: id,
      paneId: id,
      name: null,
      title: "Agent",
      kind: "pi",
      harness: "Pi",
      provider: "mux-pi",
      status: "idle",
      cwd: "/repo",
      paseoAgentId: null,
      attachCommand: "hc attach t1",
      attach: null,
      inputReady: true,
      canRestart: false,
      paneNumber: 1,
    });
  }

  it("wraps WorkspaceSection in React.memo and memoizes rowTexts across unrelated re-renders", async () => {
    const modPath = "../client/ui/workspace-section.js";
    const { WorkspaceSection } = (await import(modPath)) as {
      WorkspaceSection: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
    };

    expect(WorkspaceSection.$$typeof).toBe(Symbol.for("react.memo"));

    const section = {
      workspace: { id: "hc:ws:1", number: 1, label: "main", cwd: "/repo" },
      items: [
        {
          agent: sampleAgent("hc:t1"),
          workspace: { id: "hc:ws:1", number: 1, label: "main", cwd: "/repo" },
          tab: { id: "hc:tab:1", number: 1, label: "t1" },
          tabPanes: 1,
        },
      ],
      hiddenTerminals: 0,
      remoteMachines: [],
      hosts: ["local"],
    };
    const baseProps = {
      section,
      nowMs: 1_700_000_000_000,
      multiHost: false,
      canEnablePiInput: false,
      compact: false,
      theme: { colors: { foregroundMuted: "#999" } },
      styles: new Proxy({}, { get: () => ({}) }),
      navigation: undefined,
      onChanged: () => {},
      onMore: () => {},
      onNew: () => {},
      onShowTerminals: () => {},
    };

    // Initial render computes rowTexts once per item
    renderHook(() => WorkspaceSection.type(baseProps));
    expect(rowTextsSpy).toHaveBeenCalledTimes(1);

    // Unrelated prop change (multiHost / theme) reuses memoized rowTexts without recomputing
    renderHook(() => WorkspaceSection.type({ ...baseProps, multiHost: true, theme: { colors: { foregroundMuted: "#aaa" } } }));
    expect(rowTextsSpy).toHaveBeenCalledTimes(1);

    // Changing nowMs or compact recomputes rowTexts
    renderHook(() => WorkspaceSection.type({ ...baseProps, nowMs: baseProps.nowMs + 1000 }));
    expect(rowTextsSpy).toHaveBeenCalledTimes(2);

    renderHook(() => WorkspaceSection.type({ ...baseProps, nowMs: baseProps.nowMs + 1000, compact: true }));
    expect(rowTextsSpy).toHaveBeenCalledTimes(3);
  });
});
