import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { environmentManager, focusManager, QueryClient, QueryObserver } from "@tanstack/query-core";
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

const PaneRowMock = () => null;
vi.mock("../client/ui/pane-row.js", () => ({ PaneRow: PaneRowMock }));
vi.mock("../client/ui/primitives.js", () => ({
  BackendIcon: () => null,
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
    OVERVIEW_ERROR_REFETCH_MAX_MS: number;
    overviewErrorRefetchMs: (consecutiveErrors: number) => number;
    isForegroundState: (appState?: string, visibilityState?: string) => boolean;
    overviewQueryOptions: (foreground: boolean) => {
      queryKey: readonly string[];
      enabled: boolean;
      retry: number;
      retryDelay: (attempt: number) => number;
      refetchInterval:
        | false
        | ((query: { state: { status: string; errorUpdateCount?: number; dataUpdateCount?: number } }) => number | false);
      refetchIntervalInBackground: boolean;
      staleTime: number;
    };
    useAppForeground: (enabled?: boolean) => boolean;
    useOverview: () => { query: Record<string, unknown>; refresh: () => void; refreshing: boolean };
    useTick: (intervalMs: number | null) => number;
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
    const refetchInterval = fg.refetchInterval as (query: {
      state: { status: string; errorUpdateCount?: number; dataUpdateCount?: number };
    }) => number | false;
    expect(refetchInterval({ state: { status: "success", dataUpdateCount: 1, errorUpdateCount: 0 } })).toBe(OVERVIEW_REFETCH_MS);
    expect(refetchInterval({ state: { status: "pending", dataUpdateCount: 0, errorUpdateCount: 0 } })).toBe(OVERVIEW_REFETCH_MS);
    expect(refetchInterval({ state: { status: "error", dataUpdateCount: 0, errorUpdateCount: 1 } })).toBe(OVERVIEW_REFETCH_MS * 2);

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

  it("backs off overview polling exponentially on consecutive foreground errors, stays idempotent, and resets on recovery", async () => {
    const { OVERVIEW_ERROR_REFETCH_MAX_MS, overviewQueryOptions } = await loadHooks();
    const refetchInterval = overviewQueryOptions(true).refetchInterval as (query: {
      state: { status: string; errorUpdateCount: number; dataUpdateCount: number };
    }) => number | false;

    const query = {
      state: { status: "pending", dataUpdateCount: 0, errorUpdateCount: 0 },
    };

    // Normal pending and success states poll at OVERVIEW_REFETCH_MS.
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS);
    query.state = { status: "success", dataUpdateCount: 1, errorUpdateCount: 0 };
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS);

    // Consecutive errors back off exponentially (2x, 4x, capped at OVERVIEW_ERROR_REFETCH_MAX_MS).
    query.state = { status: "error", dataUpdateCount: 1, errorUpdateCount: 1 };
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 2);
    // Idempotent: repeated observer reads on the same error state must not advance the step.
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 2);
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 2);

    query.state = { status: "error", dataUpdateCount: 1, errorUpdateCount: 2 };
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 4);

    query.state = { status: "error", dataUpdateCount: 1, errorUpdateCount: 3 };
    expect(refetchInterval(query)).toBe(OVERVIEW_ERROR_REFETCH_MAX_MS);

    query.state = { status: "error", dataUpdateCount: 1, errorUpdateCount: 10 };
    expect(refetchInterval(query)).toBe(OVERVIEW_ERROR_REFETCH_MAX_MS);

    // Recovery resets immediately to OVERVIEW_REFETCH_MS, and a later outage restarts at step 1 (not the cap).
    query.state = { status: "success", dataUpdateCount: 2, errorUpdateCount: 10 };
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS);

    query.state = { status: "error", dataUpdateCount: 2, errorUpdateCount: 11 };
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 2);
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 2);

    query.state = { status: "error", dataUpdateCount: 2, errorUpdateCount: 12 };
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 4);

    // Even if a recovery happened while unobserved (e.g. backgrounded) before a new error, dataUpdateCount advancing resets the streak.
    query.state = { status: "error", dataUpdateCount: 3, errorUpdateCount: 13 };
    expect(refetchInterval(query)).toBe(OVERVIEW_REFETCH_MS * 2);

    // Initial-load retry (dataUpdateCount === 0): TanStack temporarily flips status to "pending" while fetching;
    // keep the current backoff interval and do not reset errorBaseline mid-flight.
    const coldQuery = {
      state: { status: "error", dataUpdateCount: 0, errorUpdateCount: 1 },
    };
    expect(refetchInterval(coldQuery)).toBe(OVERVIEW_REFETCH_MS * 2);
    coldQuery.state = { status: "pending", dataUpdateCount: 0, errorUpdateCount: 1 };
    expect(refetchInterval(coldQuery)).toBe(OVERVIEW_REFETCH_MS * 2);
    coldQuery.state = { status: "error", dataUpdateCount: 0, errorUpdateCount: 2 };
    expect(refetchInterval(coldQuery)).toBe(OVERVIEW_REFETCH_MS * 4);

    // Backgrounded query never polls even on error.
    expect(overviewQueryOptions(false).refetchInterval).toBe(false);
  });

  it("reschedules and auto-recovers through a real TanStack QueryObserver after daemon outages", async () => {
    vi.useFakeTimers();
    const prevIsServer = environmentManager.isServer();
    const prevFocused = focusManager.isFocused();
    environmentManager.setIsServer(() => false);
    focusManager.setFocused(true);
    const queryClient = new QueryClient();
    let unsubscribe: (() => void) | undefined;

    try {
      const { overviewQueryOptions } = await loadHooks();
      let calls = 0;
      let shouldFail = true;
      const queryFn = vi.fn(async () => {
        calls += 1;
        if (shouldFail) throw new Error(`daemon down #${calls}`);
        return { ok: true, calls };
      });

      const observer = new QueryObserver(queryClient, {
        ...overviewQueryOptions(true),
        queryFn,
      });
      unsubscribe = observer.subscribe(() => {});

      // Outage #1, attempt 1: initial fetch + 1 retry (at +1s) both fail -> errorUpdateCount === 1 (backoff = 20s).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().status).toBe("error");

      // Does not fire at the normal 10s interval; waits the full 20s backoff.
      await vi.advanceTimersByTimeAsync(OVERVIEW_REFETCH_MS * 2 - 1);
      expect(queryFn).toHaveBeenCalledTimes(2);

      // Outage #1, attempt 2 at +20s: fetch + 1 retry (+1s) fail -> errorUpdateCount === 2 (backoff = 40s).
      await vi.advanceTimersByTimeAsync(1 + 1_000);
      expect(queryFn).toHaveBeenCalledTimes(4);
      expect(observer.getCurrentResult().status).toBe("error");

      // Waits the full 40s backoff before attempting again.
      await vi.advanceTimersByTimeAsync(OVERVIEW_REFETCH_MS * 4 - 1);
      expect(queryFn).toHaveBeenCalledTimes(4);

      // Daemon comes back before +40s tick -> auto-recovers without manual Retry!
      shouldFail = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(queryFn).toHaveBeenCalledTimes(5);
      expect(observer.getCurrentResult().status).toBe("success");

      // Normal polling resumes at OVERVIEW_REFETCH_MS (10s).
      await vi.advanceTimersByTimeAsync(OVERVIEW_REFETCH_MS);
      expect(queryFn).toHaveBeenCalledTimes(6);
      expect(observer.getCurrentResult().status).toBe("success");

      // Outage #2 starts after recovery: next 10s poll + 1s retry fail -> backoff restarts at 20s (not 60s cap).
      shouldFail = true;
      await vi.advanceTimersByTimeAsync(OVERVIEW_REFETCH_MS + 1_000);
      expect(queryFn).toHaveBeenCalledTimes(8);
      expect(observer.getCurrentResult().status).toBe("error");

      await vi.advanceTimersByTimeAsync(OVERVIEW_REFETCH_MS * 2 - 1);
      expect(queryFn).toHaveBeenCalledTimes(8);

      shouldFail = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(queryFn).toHaveBeenCalledTimes(9);
      expect(observer.getCurrentResult().status).toBe("success");
    } finally {
      unsubscribe?.();
      queryClient.clear();
      focusManager.setFocused(prevFocused);
      environmentManager.setIsServer(() => prevIsServer);
      vi.useRealTimers();
    }
  });

  it("pauses useOverview polling on AppState background and document hidden, backs off on error, and resumes in foreground", async () => {
    const visibilityListeners = new Set<() => void>();
    const fakeDocument = {
      visibilityState: "visible",
      addEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.add(cb); }),
      removeEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.delete(cb); }),
    };
    Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });

    const { useOverview } = await loadHooks();

    // Foreground mount -> enabled and polling at OVERVIEW_REFETCH_MS (backing off on error)
    renderHook(() => useOverview());
    expect(lastUseQueryOptions).toMatchObject({
      queryKey: OVERVIEW_QUERY_KEY,
      enabled: true,
      retry: 1,
      refetchIntervalInBackground: false,
      staleTime: OVERVIEW_STALE_MS,
    });
    expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
    const fgInterval = lastUseQueryOptions?.refetchInterval as (query: {
      state: { status: string; errorUpdateCount?: number; dataUpdateCount?: number };
    }) => number | false;
    expect(fgInterval({ state: { status: "success", dataUpdateCount: 1, errorUpdateCount: 0 } })).toBe(OVERVIEW_REFETCH_MS);
    expect(fgInterval({ state: { status: "error", dataUpdateCount: 0, errorUpdateCount: 1 } })).toBe(OVERVIEW_REFETCH_MS * 2);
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

  it("shares a single AppState/visibilitychange subscription across multiple leaves and skips timers/listeners when useTick(null)", async () => {
    vi.useFakeTimers();
    try {
      const visibilityListeners = new Set<() => void>();
      const fakeDocument = {
        visibilityState: "visible",
        addEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.add(cb); }),
        removeEventListener: vi.fn((_type: string, cb: () => void) => { visibilityListeners.delete(cb); }),
      };
      Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });

      const { useAppForeground, useTick } = await loadHooks();

      // Null interval schedules zero timers and registers zero platform listeners.
      renderHook(() => useTick(null));
      expect(vi.getTimerCount()).toBe(0);
      expect(appStateListeners.size).toBe(0);
      expect(visibilityListeners.size).toBe(0);

      // Multiple active hooks share exactly 1 AppState listener and 1 visibilitychange listener.
      resetHookRuntime();
      renderHook(() => {
        useAppForeground();
        useTick(1000);
        useTick(15000);
      });
      expect(appStateListeners.size).toBe(1);
      expect(visibilityListeners.size).toBe(1);
      expect(vi.getTimerCount()).toBe(2);

      // Cleanup detaches the shared listeners once the last caller unmounts.
      resetHookRuntime();
      expect(appStateListeners.size).toBe(0);
      expect(visibilityListeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("WorkspaceSection memoization and hidden-terminal touch target", () => {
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

  it("wraps WorkspaceSection in React.memo, passes skewMs to PaneRow without calling rowTexts, and keeps hidden-terminal row >= 44pt", async () => {
    const modPath = "../client/ui/workspace-section.js";
    const { WorkspaceSection } = (await import(modPath)) as {
      WorkspaceSection: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
    };

    expect(WorkspaceSection.$$typeof).toBe(Symbol.for("react.memo"));

    const styles = {
      footnoteButton: { minHeight: 44, justifyContent: "center", borderTopWidth: 1, paddingVertical: 8 },
      pressed: { opacity: 0.85 },
      section: {},
      sectionHeader: {},
      headerTitleRow: {},
      h2: {},
      card: {},
      footnote: {},
      row: {},
      muted: {},
      grow: {},
      small: {},
      wrap: {},
      hostSlash: {},
    };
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
      hiddenTerminals: 2,
      remoteMachines: [],
      hosts: ["local"],
    };
    const baseProps = {
      section,
      skewMs: 2500,
      multiHost: false,
      canEnablePiInput: false,
      compact: true,
      theme: { colors: { foregroundMuted: "#999" } },
      styles,
      navigation: undefined,
      onChanged: () => {},
      onMore: () => {},
      onNew: () => {},
      onShowTerminals: () => {},
    };

    const tree = renderHook(() => WorkspaceSection.type(baseProps));
    // Section no longer runs rowTexts on every tick; leaf PaneRowMeta owns clock ticks.
    expect(rowTextsSpy).not.toHaveBeenCalled();

    const paneRows = collectElements(tree, (el) => el.type === PaneRowMock);
    expect(paneRows).toHaveLength(1);
    expect(paneRows[0]!.props?.skewMs).toBe(2500);
    expect("nowMs" in (paneRows[0]!.props ?? {})).toBe(false);

    // Hidden-terminal button uses footnoteButton (>= 44pt) + pressed state, both with and without agent rows.
    const hiddenBtn = collectElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Show 2 terminals")[0];
    expect(hiddenBtn).toBeDefined();
    const styleFn = hiddenBtn!.props?.style as (state: { pressed: boolean }) => unknown[];
    expect(styleFn({ pressed: false })).toEqual([styles.footnoteButton, false, false]);
    expect(styleFn({ pressed: true })).toEqual([styles.footnoteButton, false, styles.pressed]);

    const emptyItemsTree = renderHook(() => WorkspaceSection.type({ ...baseProps, section: { ...section, items: [] } }));
    const emptyHiddenBtn = collectElements(emptyItemsTree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Show 2 terminals")[0];
    const emptyStyleFn = emptyHiddenBtn!.props?.style as (state: { pressed: boolean }) => unknown[];
    // Strips borderTopWidth without collapsing paddingTop / minHeight.
    expect(emptyStyleFn({ pressed: false })).toEqual([styles.footnoteButton, { borderTopWidth: 0 }, false]);
  });
});
