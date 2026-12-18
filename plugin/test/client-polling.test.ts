import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { environmentManager, focusManager, QueryClient, QueryObserver } from "@tanstack/query-core";
import { OVERVIEW_QUERY_KEY, OVERVIEW_REFETCH_MS, OVERVIEW_STALE_MS } from "../client/helpers.js";
import {
  acquireOverviewSubscription,
  getOverviewSubscriptionStatus,
  isOverviewSubscriptionManaged,
  OVERVIEW_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS,
  OVERVIEW_SUBSCRIPTION_READY_TIMEOUT_MS,
  OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS,
  registerOverviewSubscriber,
  resetOverviewSubscriptionState,
  subscribeOverviewSubscriptionStatus,
} from "../client/overview-subscription.js";
import { isUnsupportedSubscriptionError } from "../client/subscription-support.js";
import { DEFAULT_STATE_POLL_LEASE_MS } from "../server/rpc-state-poll.js";
import { muxOverviewOutputSchema, overviewAgentSchema, type MuxOverview, type OverviewAgent } from "../shared/rpc.js";

type EffectEntry = {
  deps: readonly unknown[] | undefined;
  cleanup?: (() => void) | undefined;
  effect: () => (() => void) | undefined;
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
const mockSetQueryData = vi.fn();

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
    useEffect: (effect: () => (() => void) | undefined, deps?: readonly unknown[]) => {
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

let mockPlatformOS: string | undefined = undefined;

vi.mock("react-native", () => ({
  AppState: appStateMock,
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
  },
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

const mockQueryClient = {
  invalidateQueries: vi.fn(async () => {}),
  setQueryData: mockSetQueryData,
};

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
  useQueryClient: () => mockQueryClient,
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
  resetOverviewSubscriptionState();
  mockPlatformOS = undefined;
  appStateListeners.clear();
  appStateMock.currentState = "active";
  appStateMock.addEventListener.mockClear();
  lastUseQueryOptions = null;
  mockRefetch = vi.fn(async () => ({ data: undefined }));
  mockSetQueryData.mockClear();
  rowTextsSpy.mockClear();
});

afterEach(() => {
  resetHookRuntime();
  resetOverviewSubscriptionState();
  Reflect.deleteProperty(globalThis, "document");
  Reflect.deleteProperty(globalThis, "window");
});

async function loadHooks() {
  // Computed specifiers: keep react-native ambient types out of server tsconfig.json.
  const modPaths = ["../client/ui/hooks.js", "../client/ui/base-hooks.js", "../client/ui/window-focus.js"];
  const modules = await Promise.all(modPaths.map((modPath) => import(modPath) as Promise<Record<string, unknown>>));
  return Object.assign({}, ...modules) as {
    OVERVIEW_ERROR_REFETCH_MAX_MS: number;
    WINDOW_IDLE_MS: number;
    WINDOW_ATTENTION_CHECK_MS: number;
    overviewErrorRefetchMs: (consecutiveErrors: number) => number;
    isForegroundState: (appState?: string, visibilityState?: string) => boolean;
    overviewQueryOptions: (foreground: boolean, active?: boolean, subscriptionLive?: boolean) => {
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
    useWindowAttention: (enabled?: boolean) => boolean;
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

  it("stops useOverview polling when a visible desktop window is blurred or idle, refreshes immediately on focus/activity return, and lets the server 60s statePoll lease expire (#154)", async () => {
    vi.useFakeTimers();
    try {
      mockPlatformOS = "web";
      let hasFocus = true;
      let visibilityState: "visible" | "hidden" = "visible";
      const docListeners = new Map<string, Set<() => void>>();
      const winListeners = new Map<string, Set<() => void>>();
      const fakeDocument = {
        get visibilityState() {
          return visibilityState;
        },
        hasFocus: () => hasFocus,
        addEventListener: vi.fn((type: string, cb: () => void) => {
          const set = docListeners.get(type) ?? new Set<() => void>();
          set.add(cb);
          docListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
          docListeners.get(type)?.delete(cb);
        }),
      };
      const fakeWindow = {
        addEventListener: vi.fn((type: string, cb: () => void) => {
          const set = winListeners.get(type) ?? new Set<() => void>();
          set.add(cb);
          winListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
          winListeners.get(type)?.delete(cb);
        }),
      };
      Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });

      const dispatchWin = (type: string) => {
        for (const cb of winListeners.get(type) ?? []) cb();
      };
      const dispatchDoc = (type: string) => {
        for (const cb of docListeners.get(type) ?? []) cb();
      };

      const { overviewQueryOptions, useOverview, WINDOW_ATTENTION_CHECK_MS, WINDOW_IDLE_MS } = await loadHooks();

      // Focused visible desktop window: enabled and polling at OVERVIEW_REFETCH_MS.
      renderHook(() => useOverview());
      expect(lastUseQueryOptions).toMatchObject({ enabled: true });
      expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
      expect(mockRefetch).not.toHaveBeenCalled();

      // Visible-but-unfocused (blurred) desktop window: stays enabled (initial load & manual refresh still work)
      // but disables periodic refetchInterval so no overview polls keep renewing the server's 60s statePoll lease.
      hasFocus = false;
      dispatchWin("blur");
      renderHook(() => useOverview());
      expect(lastUseQueryOptions).toMatchObject({ enabled: true, refetchInterval: false });
      expect(mockRefetch).not.toHaveBeenCalled();

      // Focus returns: immediately refreshes (`cancelRefetch: false`) and resumes polling.
      hasFocus = true;
      dispatchWin("focus");
      renderHook(() => useOverview());
      expect(lastUseQueryOptions).toMatchObject({ enabled: true });
      expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
      expect(mockRefetch).toHaveBeenCalledTimes(1);
      expect(mockRefetch).toHaveBeenLastCalledWith({ cancelRefetch: false });

      // Blur again, then focus returns directly into a cross-origin iframe (no `focus` event or outer input):
      // lightweight visible-only hasFocus() check catches it and refreshes immediately.
      hasFocus = false;
      dispatchWin("blur");
      renderHook(() => useOverview());
      expect(lastUseQueryOptions).toMatchObject({ enabled: true, refetchInterval: false });

      hasFocus = true;
      vi.advanceTimersByTime(WINDOW_ATTENTION_CHECK_MS);
      renderHook(() => useOverview());
      expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
      expect(mockRefetch).toHaveBeenCalledTimes(2);

      // Focused but idle for WINDOW_IDLE_MS: polling stops (0 timers), input wakes immediately and refreshes.
      vi.advanceTimersByTime(WINDOW_IDLE_MS);
      renderHook(() => useOverview());
      expect(lastUseQueryOptions).toMatchObject({ enabled: true, refetchInterval: false });
      expect(vi.getTimerCount()).toBe(0);

      dispatchWin("keydown");
      renderHook(() => useOverview());
      expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
      expect(mockRefetch).toHaveBeenCalledTimes(3);

      // Hidden tab stops polling AND clears attention timers; visibility return with focus refreshes immediately.
      visibilityState = "hidden";
      dispatchDoc("visibilitychange");
      renderHook(() => useOverview());
      expect(lastUseQueryOptions).toMatchObject({ enabled: false, refetchInterval: false });
      expect(vi.getTimerCount()).toBe(0);

      visibilityState = "visible";
      dispatchDoc("visibilitychange");
      renderHook(() => useOverview());
      expect(lastUseQueryOptions).toMatchObject({ enabled: true });
      expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
      expect(mockRefetch).toHaveBeenCalledTimes(4);

      resetHookRuntime();
      expect(vi.getTimerCount()).toBe(0);

      // Verify with a real TanStack QueryObserver that blurred overview sends zero requests across the server's
      // 60s `statePoll` lease window so the lease expires cleanly, and refetches immediately when focus returns.
      const prevIsServer = environmentManager.isServer();
      const prevFocused = focusManager.isFocused();
      environmentManager.setIsServer(() => false);
      focusManager.setFocused(true);
      const queryClient = new QueryClient();
      let unsubscribe: (() => void) | undefined;
      try {
        let lastOverviewAt = 0;
        const queryFn = vi.fn(async () => {
          lastOverviewAt = Date.now();
          return { ok: true };
        });
        const observer = new QueryObserver(queryClient, {
          ...overviewQueryOptions(true, true),
          queryFn,
        });
        unsubscribe = observer.subscribe(() => {});
        await vi.advanceTimersByTimeAsync(0);
        expect(queryFn).toHaveBeenCalledTimes(1);

        // Focused: polls every 10s (keeps server lease alive).
        await vi.advanceTimersByTimeAsync(OVERVIEW_REFETCH_MS);
        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(Date.now() - lastOverviewAt).toBeLessThan(DEFAULT_STATE_POLL_LEASE_MS);

        // Blurred while visible: `active = false` stops periodic polls for > 60s -> server lease expires cleanly.
        observer.setOptions({ ...overviewQueryOptions(true, false), queryFn });
        await vi.advanceTimersByTimeAsync(DEFAULT_STATE_POLL_LEASE_MS + OVERVIEW_REFETCH_MS * 2);
        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(Date.now() - lastOverviewAt).toBeGreaterThanOrEqual(DEFAULT_STATE_POLL_LEASE_MS);

        // Focus returns: resume options + immediate refetch (`cancelRefetch: false`).
        observer.setOptions({ ...overviewQueryOptions(true, true), queryFn });
        await observer.refetch({ cancelRefetch: false });
        expect(queryFn).toHaveBeenCalledTimes(3);
        expect(Date.now() - lastOverviewAt).toBe(0);

        // Normal 10s polling resumes.
        await vi.advanceTimersByTimeAsync(OVERVIEW_REFETCH_MS);
        expect(queryFn).toHaveBeenCalledTimes(4);
      } finally {
        unsubscribe?.();
        queryClient.clear();
        focusManager.setFocused(prevFocused);
        environmentManager.setIsServer(() => prevIsServer);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps mobile/RN overview polling working without window/document focus APIs and ignores Hermes polyfills (#154)", async () => {
    vi.useFakeTimers();
    try {
      const { useOverview, WINDOW_IDLE_MS } = await loadHooks();

      for (const setup of [
        { os: "ios", doc: undefined, win: undefined },
        { os: "android", doc: { hasFocus: () => false }, win: { addEventListener: vi.fn(), removeEventListener: vi.fn() } },
        { os: "web", doc: { visibilityState: "visible" }, win: undefined },
      ]) {
        resetHookRuntime();
        mockPlatformOS = setup.os;
        if (setup.doc === undefined) Reflect.deleteProperty(globalThis, "document");
        else Object.defineProperty(globalThis, "document", { value: setup.doc, configurable: true, writable: true });
        if (setup.win === undefined) Reflect.deleteProperty(globalThis, "window");
        else Object.defineProperty(globalThis, "window", { value: setup.win, configurable: true, writable: true });

        renderHook(() => useOverview());
        expect(lastUseQueryOptions).toMatchObject({ enabled: true });
        expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
        expect(vi.getTimerCount()).toBe(0);
        if (setup.win) expect(setup.win.addEventListener).not.toHaveBeenCalled();

        // Never idles out on RN/mobile or when document.hasFocus() is unavailable.
        vi.advanceTimersByTime(WINDOW_IDLE_MS * 2);
        renderHook(() => useOverview());
        expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");

        // RN AppState background still pauses polling cleanly.
        appStateMock.currentState = "background";
        for (const listener of appStateListeners) listener("background");
        renderHook(() => useOverview());
        expect(lastUseQueryOptions).toMatchObject({ enabled: false, refetchInterval: false });

        appStateMock.currentState = "active";
        for (const listener of appStateListeners) listener("active");
        renderHook(() => useOverview());
        expect(lastUseQueryOptions).toMatchObject({ enabled: true });
        expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");
      }
    } finally {
      vi.useRealTimers();
    }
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

  it("wraps WorkspaceSection in React.memo, passes skewMs to PaneRow without calling rowTexts", async () => {
    const modPath = "../client/ui/workspace-section.js";
    const { WorkspaceSection } = (await import(modPath)) as {
      WorkspaceSection: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
    };

    expect(WorkspaceSection.$$typeof).toBe(Symbol.for("react.memo"));

    const styles = {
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
    };

    const tree = renderHook(() => WorkspaceSection.type(baseProps));
    // Section no longer runs rowTexts on every tick; leaf PaneRowMeta owns clock ticks.
    expect(rowTextsSpy).not.toHaveBeenCalled();

    const paneRows = collectElements(tree, (el) => el.type === PaneRowMock);
    expect(paneRows).toHaveLength(1);
    expect(paneRows[0]!.props?.skewMs).toBe(2500);
    expect("nowMs" in (paneRows[0]!.props ?? {})).toBe(false);
  });
});

describe("overview push subscription (#194 P2)", () => {
  function sampleOverview(serverNow = "2026-12-12T10:00:00.000Z"): MuxOverview {
    return muxOverviewOutputSchema.parse({
      piEnabled: true,
      connection: { status: "connected", version: "0.21.1" },
      serverNow,
      workspaces: [],
      chatError: null,
    });
  }

  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeFakeSubHarness() {
    const opens: Array<{
      input: { clientId?: string };
      emit: (snapshot: MuxOverview) => void;
      closeFromServer: (error?: Error) => void;
      resolveReady: () => void;
      rejectReady: (error: Error) => void;
      releaseSpy: ReturnType<typeof vi.fn>;
    }> = [];

    const subscribeFn = vi.fn(
      (
        input: { clientId?: string },
        onEvent: (snapshot: MuxOverview) => void,
        options?: { onClosed?: (closed: { error?: Error }) => void },
      ) => {
        const ready = createDeferred<void>();
        let closed = false;
        const releaseSpy = vi.fn(() => {
          closed = true;
        });
        const handle = Object.assign(
          () => {
            releaseSpy();
          },
          {
            ready: ready.promise,
            release: async () => {
              releaseSpy();
            },
          },
        );
        opens.push({
          input,
          emit: (snapshot) => {
            if (!closed) onEvent(snapshot);
          },
          closeFromServer: (error) => {
            if (closed) return;
            closed = true;
            options?.onClosed?.(error ? { error } : {});
          },
          resolveReady: () => ready.resolve(),
          rejectReady: (error) => ready.reject(error),
          releaseSpy,
        });
        return handle;
      },
    );

    return { opens, subscribeFn };
  }

  it("disables mount and interval polling when subscriptionManaged is true while keeping 2-arg calls backward compatible", async () => {
    const { overviewQueryOptions } = await loadHooks();
    expect(typeof overviewQueryOptions(true).refetchInterval).toBe("function");
    expect(typeof overviewQueryOptions(true, true).refetchInterval).toBe("function");
    expect(overviewQueryOptions(true, true, true)).toMatchObject({
      queryKey: OVERVIEW_QUERY_KEY,
      enabled: false,
      refetchInterval: false,
    });
    expect(overviewQueryOptions(true, false, true)).toMatchObject({
      queryKey: OVERVIEW_QUERY_KEY,
      enabled: true,
      refetchInterval: false,
    });
    expect(typeof overviewQueryOptions(true, true, false).refetchInterval).toBe("function");
    expect(overviewQueryOptions(true, true, false).enabled).toBe(true);
    expect(overviewQueryOptions(true, false, false).refetchInterval).toBe(false);
    expect(overviewQueryOptions(false, false, true)).toMatchObject({
      enabled: false,
      refetchInterval: false,
    });
  });

  it("ref-counts a single subscription across multiple callers, pushes snapshots into OVERVIEW_QUERY_KEY, and suppresses unary mount/interval polling while managed", async () => {
    const harness = makeFakeSubHarness();
    const unregister = registerOverviewSubscriber(harness.subscribeFn);

    try {
      const { useOverview } = await loadHooks();

      // Three simultaneous consumers (sidebar, badge, overview screen) share ONE subscription.
      renderHook(() => {
        useOverview();
        useOverview();
        useOverview();
      });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(harness.opens[0]!.input.clientId).toMatch(/^mux-c-/);
      expect(getOverviewSubscriptionStatus()).toBe("connecting");
      // While managed by the subscription ("connecting"), unary mount/interval polling stays disabled so it cannot race or pin statePoll.
      expect(lastUseQueryOptions).toMatchObject({ enabled: false, refetchInterval: false });

      // Ack alone does NOT enter "live"; status stays "connecting" until a valid overview snapshot arrives.
      harness.opens[0]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(getOverviewSubscriptionStatus()).toBe("connecting");
      renderHook(() => {
        useOverview();
        useOverview();
        useOverview();
      });
      expect(lastUseQueryOptions).toMatchObject({ enabled: false, refetchInterval: false });

      // Pushed snapshot writes straight to OVERVIEW_QUERY_KEY once (deduped across same QueryClient, not 3x) and enters "live".
      const snap = sampleOverview("2026-12-12T10:00:01.000Z");
      harness.opens[0]!.emit(snap);
      expect(getOverviewSubscriptionStatus()).toBe("live");
      expect(mockSetQueryData).toHaveBeenCalledTimes(1);
      expect(mockSetQueryData).toHaveBeenCalledWith(OVERVIEW_QUERY_KEY, snap);

      // Direct acquire/release with a distinct QueryClient updates BOTH caches on push and stays open until last consumer leaves.
      const secondSetQueryData = vi.fn();
      const extraRelease = acquireOverviewSubscription({ setQueryData: secondSetQueryData });
      expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
      const snap2 = sampleOverview("2026-12-12T10:00:02.000Z");
      harness.opens[0]!.emit(snap2);
      expect(mockSetQueryData).toHaveBeenCalledTimes(2);
      expect(secondSetQueryData).toHaveBeenCalledTimes(1);
      expect(secondSetQueryData).toHaveBeenCalledWith(OVERVIEW_QUERY_KEY, snap2);

      resetHookRuntime(); // drops the 3 hook consumers; 1 direct consumer remains
      expect(harness.opens[0]!.releaseSpy).not.toHaveBeenCalled();

      extraRelease();
      extraRelease(); // idempotent
      expect(harness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(getOverviewSubscriptionStatus()).toBe("idle");
    } finally {
      unregister();
    }
  });

  it("releases subscription on blur, 5m idle, and background, and re-acquires on wake without redundant unary refetch", async () => {
    vi.useFakeTimers();
    try {
      mockPlatformOS = "web";
      let hasFocus = true;
      let visibilityState: "visible" | "hidden" = "visible";
      const docListeners = new Map<string, Set<() => void>>();
      const winListeners = new Map<string, Set<() => void>>();
      Object.defineProperty(globalThis, "document", {
        value: {
          get visibilityState() {
            return visibilityState;
          },
          hasFocus: () => hasFocus,
          addEventListener: vi.fn((type: string, cb: () => void) => {
            const set = docListeners.get(type) ?? new Set<() => void>();
            set.add(cb);
            docListeners.set(type, set);
          }),
          removeEventListener: vi.fn((type: string, cb: () => void) => {
            docListeners.get(type)?.delete(cb);
          }),
        },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener: vi.fn((type: string, cb: () => void) => {
            const set = winListeners.get(type) ?? new Set<() => void>();
            set.add(cb);
            winListeners.set(type, set);
          }),
          removeEventListener: vi.fn((type: string, cb: () => void) => {
            winListeners.get(type)?.delete(cb);
          }),
        },
        configurable: true,
        writable: true,
      });

      const dispatchWin = (type: string) => {
        for (const cb of winListeners.get(type) ?? []) cb();
      };
      const dispatchDoc = (type: string) => {
        for (const cb of docListeners.get(type) ?? []) cb();
      };

      const harness = makeFakeSubHarness();
      const unregister = registerOverviewSubscriber(harness.subscribeFn);

      try {
        const { useOverview, WINDOW_IDLE_MS } = await loadHooks();

        renderHook(() => useOverview());
        expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
        harness.opens[0]!.resolveReady();
        harness.opens[0]!.emit(sampleOverview("2026-12-12T10:00:00.000Z"));
        await Promise.resolve();
        await Promise.resolve();
        renderHook(() => useOverview());
        expect(lastUseQueryOptions?.refetchInterval).toBe(false);

        // Blur -> releases subscription immediately (1 -> 0).
        hasFocus = false;
        dispatchWin("blur");
        renderHook(() => useOverview());
        expect(harness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);

        // Focus returns -> opens fresh subscription (0 -> 1) without redundant unary refetch.
        hasFocus = true;
        dispatchWin("focus");
        renderHook(() => useOverview());
        expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
        expect(mockRefetch).not.toHaveBeenCalled();

        // 5m idle -> releases subscription; input wakes and re-opens subscription cleanly.
        harness.opens[1]!.resolveReady();
        harness.opens[1]!.emit(sampleOverview("2026-12-12T10:01:00.000Z"));
        await Promise.resolve();
        vi.advanceTimersByTime(WINDOW_IDLE_MS);
        renderHook(() => useOverview());
        expect(harness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);

        dispatchWin("keydown");
        renderHook(() => useOverview());
        expect(harness.subscribeFn).toHaveBeenCalledTimes(3);
        expect(mockRefetch).not.toHaveBeenCalled();

        // Hidden tab (background) -> releases subscription; visible re-opens it.
        visibilityState = "hidden";
        dispatchDoc("visibilitychange");
        renderHook(() => useOverview());
        expect(harness.opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);

        visibilityState = "visible";
        dispatchDoc("visibilitychange");
        renderHook(() => useOverview());
        expect(harness.subscribeFn).toHaveBeenCalledTimes(4);
        expect(mockRefetch).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to 10s polling on transient close/reject, retries with exponential backoff (5s -> 15s -> 30s), and stops retrying on permanent unsupported-host error", async () => {
    vi.useFakeTimers();
    try {
      const harness = makeFakeSubHarness();
      const unregister = registerOverviewSubscriber(harness.subscribeFn);

      try {
        const { useOverview } = await loadHooks();

        renderHook(() => useOverview());
        expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
        harness.opens[0]!.resolveReady();
        harness.opens[0]!.emit(sampleOverview("2026-12-12T10:00:00.000Z"));
        await Promise.resolve();
        await Promise.resolve();
        renderHook(() => useOverview());
        expect(lastUseQueryOptions?.refetchInterval).toBe(false);

        // Server closes stream (e.g. plugin reload) -> immediately falls back to polling + schedules 5s retry.
        harness.opens[0]!.closeFromServer(new Error("plugin stopped"));
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        renderHook(() => useOverview());
        expect(typeof lastUseQueryOptions?.refetchInterval).toBe("function");

        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[0] - 1);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
        // Retry from fallback MUST stay in "fallback" (no "connecting" oscillation).
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // Second attempt rejects -> 15s backoff.
        harness.opens[1]!.rejectReady(new Error("temporary overload"));
        await Promise.resolve();
        await Promise.resolve();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[1] - 1);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(1);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(3);
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // Third attempt rejects -> 30s backoff.
        harness.opens[2]!.rejectReady(new Error("still reloading"));
        await Promise.resolve();
        await Promise.resolve();
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[2] - 1);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(3);
        vi.advanceTimersByTime(1);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(4);
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // Fourth attempt resolves ready -> STILL "fallback" until valid data arrives!
        harness.opens[3]!.resolveReady();
        await Promise.resolve();
        await Promise.resolve();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        // First valid overview frame enters "live" and resets backoff!
        harness.opens[3]!.emit(sampleOverview("2026-12-12T10:01:00.000Z"));
        expect(getOverviewSubscriptionStatus()).toBe("live");
        renderHook(() => useOverview());
        expect(lastUseQueryOptions?.refetchInterval).toBe(false);

        // Transient "Plugin ... not found" / "Host ... not found" errors MUST NOT permanently disable subscriptions.
        harness.opens[3]!.closeFromServer(new Error("Plugin paseo-mux not found"));
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[0]);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(5);
        harness.opens[4]!.rejectReady(new Error("Host homelab not found"));
        await Promise.resolve();
        await Promise.resolve();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[1]);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(6);
        harness.opens[5]!.resolveReady();
        harness.opens[5]!.emit(sampleOverview("2026-12-12T10:02:00.000Z"));
        await Promise.resolve();
        await Promise.resolve();
        expect(getOverviewSubscriptionStatus()).toBe("live");

        // Next transient close restarts backoff at 5s (not 30s), and releasing cancels the timer + wake retries immediately.
        harness.opens[5]!.closeFromServer();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        appStateMock.currentState = "background";
        for (const listener of appStateListeners) listener("background");
        renderHook(() => useOverview());
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[2] * 2);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(6);

        // Returning to foreground retries immediately without waiting for backoff.
        appStateMock.currentState = "active";
        for (const listener of appStateListeners) listener("active");
        renderHook(() => useOverview());
        expect(harness.subscribeFn).toHaveBeenCalledTimes(7);

        // Permanent unsupported-host error -> stops retrying forever and resumes unary wake-up refetches.
        harness.opens[6]!.rejectReady(new Error("Update the host to use plugin subscriptions and binary plugin RPC"));
        await Promise.resolve();
        await Promise.resolve();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[2] * 3);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(7);

        appStateMock.currentState = "background";
        for (const listener of appStateListeners) listener("background");
        renderHook(() => useOverview());
        appStateMock.currentState = "active";
        for (const listener of appStateListeners) listener("active");
        renderHook(() => useOverview());
        expect(harness.subscribeFn).toHaveBeenCalledTimes(7);
        expect(mockRefetch).toHaveBeenCalledWith({ cancelRefetch: false });
      } finally {
        unregister();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("never oscillates between fallback and connecting during offline retries, preserving useQuery polling backoff (#251)", async () => {
    vi.useFakeTimers();
    try {
      const harness = makeFakeSubHarness();
      const unregister = registerOverviewSubscriber(harness.subscribeFn);

      try {
        const { useOverview } = await loadHooks();
        const transitions: string[] = [];
        const unsubscribeStatus = subscribeOverviewSubscriptionStatus((next) => transitions.push(next));

        try {
          // Cold start starts in "connecting" (unchanged).
          renderHook(() => useOverview());
          expect(getOverviewSubscriptionStatus()).toBe("connecting");
          expect(transitions).toEqual(["connecting"]);

          // Initial failure enters "fallback".
          harness.opens[0]!.rejectReady(new Error("Transport not connected"));
          await Promise.resolve();
          await Promise.resolve();
          expect(getOverviewSubscriptionStatus()).toBe("fallback");
          expect(isOverviewSubscriptionManaged(getOverviewSubscriptionStatus())).toBe(false);
          transitions.length = 0;

          // Multiple offline backoff retries (reject, ready timeout, first-frame timeout) MUST emit ZERO status transitions!
          vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[0]);
          expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
          expect(getOverviewSubscriptionStatus()).toBe("fallback");
          expect(transitions).toEqual([]);

          harness.opens[1]!.rejectReady(new Error("Connection lost"));
          await Promise.resolve();
          await Promise.resolve();
          expect(transitions).toEqual([]);

          vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[1]);
          expect(harness.subscribeFn).toHaveBeenCalledTimes(3);
          expect(transitions).toEqual([]);
          // Let ready time out.
          vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_READY_TIMEOUT_MS);
          expect(harness.opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
          expect(transitions).toEqual([]);

          // Next retry resolves ready -> STILL in "fallback" until a valid frame arrives.
          vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[2]);
          expect(harness.subscribeFn).toHaveBeenCalledTimes(4);
          harness.opens[3]!.resolveReady();
          await Promise.resolve();
          await Promise.resolve();
          expect(getOverviewSubscriptionStatus()).toBe("fallback");
          expect(transitions).toEqual([]);

          // Valid snapshot arrives -> writes cache and transitions directly "fallback" -> "live".
          const snap = sampleOverview("2026-12-12T10:05:00.000Z");
          harness.opens[3]!.emit(snap);
          expect(mockSetQueryData).toHaveBeenCalledWith(OVERVIEW_QUERY_KEY, snap);
          expect(getOverviewSubscriptionStatus()).toBe("live");
          expect(transitions).toEqual(["live"]);
        } finally {
          unsubscribeStatus();
        }
      } finally {
        unregister();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out half-open ready and first-frame cold starts to fallback, ignores invalid frames, and blocks late stale events (#251)", async () => {
    vi.useFakeTimers();
    try {
      const harness = makeFakeSubHarness();
      const unregister = registerOverviewSubscriber(harness.subscribeFn);

      try {
        const { useOverview } = await loadHooks();

        // Case 1: handle.ready never settles (e.g. dead WebSocket while offline).
        renderHook(() => useOverview());
        expect(getOverviewSubscriptionStatus()).toBe("connecting");
        expect(lastUseQueryOptions).toMatchObject({ enabled: false, refetchInterval: false });

        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_READY_TIMEOUT_MS - 1);
        expect(getOverviewSubscriptionStatus()).toBe("connecting");
        expect(harness.opens[0]!.releaseSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(harness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        renderHook(() => useOverview());
        expect(lastUseQueryOptions?.enabled).toBe(true);

        // Late resolve, event, or close from timed-out handle #0 MUST be completely ignored.
        harness.opens[0]!.resolveReady();
        await Promise.resolve();
        await Promise.resolve();
        harness.opens[0]!.emit(sampleOverview("2026-12-12T09:00:00.000Z"));
        harness.opens[0]!.closeFromServer(new Error("Update the host to use plugin subscriptions and binary plugin RPC"));
        expect(mockSetQueryData).not.toHaveBeenCalled();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // Case 2: backoff retry #1 resolves ready, receives an invalid frame, and never gets a valid first frame.
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[0]);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
        harness.opens[1]!.resolveReady();
        await Promise.resolve();
        await Promise.resolve();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // Invalid/malformed frame must NOT enter "live" or write cache.
        harness.opens[1]!.emit({ invalid: true } as unknown as MuxOverview);
        expect(mockSetQueryData).not.toHaveBeenCalled();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // First-frame timeout closes half-open handle #1 and schedules next backoff retry.
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS - 1);
        expect(harness.opens[1]!.releaseSpy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(harness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // Late valid snapshot from abandoned handle #1 must NOT overwrite state or enter "live".
        harness.opens[1]!.emit(sampleOverview("2026-12-12T09:01:00.000Z"));
        expect(mockSetQueryData).not.toHaveBeenCalled();
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        // Case 3: backoff retry #2 succeeds with valid frame -> enters "live"; late reject from #1 cannot downgrade it.
        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[1]);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(3);
        harness.opens[2]!.resolveReady();
        await Promise.resolve();
        const fresh = sampleOverview("2026-12-12T10:10:00.000Z");
        harness.opens[2]!.emit(fresh);
        expect(getOverviewSubscriptionStatus()).toBe("live");
        expect(mockSetQueryData).toHaveBeenCalledTimes(1);
        expect(mockSetQueryData).toHaveBeenCalledWith(OVERVIEW_QUERY_KEY, fresh);

        // Late close on abandoned handle #1 cannot knock live handle #2 back to fallback.
        harness.opens[1]!.closeFromServer(new Error("late close"));
        expect(getOverviewSubscriptionStatus()).toBe("live");
      } finally {
        unregister();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies transient plugin subscription errors as retryable and only permanent unsupported errors as unsupported (#251)", async () => {
    // Transient errors — MUST return false (never permanently disable subscriptions).
    expect(isUnsupportedSubscriptionError(new Error("Plugin subscription closed"))).toBe(false);
    expect(isUnsupportedSubscriptionError(new Error("Plugin subscription mux.overview.subscribe sent an invalid event"))).toBe(false);
    expect(isUnsupportedSubscriptionError(new Error("Plugin subscription is already attached"))).toBe(false);
    expect(
      isUnsupportedSubscriptionError(
        Object.assign(
          new Error("Request failed: Plugin is not available: paseo-mux requestType=plugin.rpc.subscribe.request code=handler_error"),
          { code: "handler_error", requestType: "plugin.rpc.subscribe.request", userMessage: "Request failed: Plugin is not available: paseo-mux" },
        ),
      ),
    ).toBe(false);
    expect(isUnsupportedSubscriptionError(new Error("Plugin process exited: paseo-mux"))).toBe(false);
    expect(isUnsupportedSubscriptionError(new Error("Request failed: Too many overview subscriptions (limit 32)"))).toBe(false);
    expect(isUnsupportedSubscriptionError(Object.assign(new Error("Connection lost"), { code: "DAEMON_CONNECTION_LOST" }))).toBe(false);
    expect(isUnsupportedSubscriptionError(Object.assign(new Error("Timed out"), { code: "DAEMON_REQUEST_TIMEOUT" }))).toBe(false);
    expect(isUnsupportedSubscriptionError(new Error("Overview snapshot failed after 4 consecutive attempts: feature not supported"))).toBe(false);
    expect(isUnsupportedSubscriptionError(new Error("Overview snapshot failed after 4 consecutive attempts: method not found"))).toBe(false);
    expect(
      isUnsupportedSubscriptionError(
        new Error("Request failed: Overview snapshot failed after 4 consecutive attempts: unknown method"),
      ),
    ).toBe(false);

    // Permanent unsupported errors — MUST return true (cleanly degrade on older hosts/daemons without retry storms).
    expect(isUnsupportedSubscriptionError(new Error("Update the host to use plugin subscriptions and binary plugin RPC"))).toBe(true);
    expect(
      isUnsupportedSubscriptionError(
        Object.assign(
          new Error("Unknown request, try upgrading the daemon (currently v0.20.0) requestType=plugin.rpc.subscribe.request code=unknown_schema"),
          { code: "unknown_schema", requestType: "plugin.rpc.subscribe.request", userMessage: "Unknown request, try upgrading the daemon (currently v0.20.0)" },
        ),
      ),
    ).toBe(true);
    expect(
      isUnsupportedSubscriptionError(
        Object.assign(
          new Error("Request failed: Plugin paseo-mux does not contribute subscription mux.overview.subscribe requestType=plugin.rpc.subscribe.request code=handler_error"),
          { code: "handler_error", requestType: "plugin.rpc.subscribe.request", userMessage: "Request failed: Plugin paseo-mux does not contribute subscription mux.overview.subscribe" },
        ),
      ),
    ).toBe(true);
    expect(isUnsupportedSubscriptionError(new Error("Request failed: Unknown subscription: mux.overview.subscribe"))).toBe(true);
    expect(isUnsupportedSubscriptionError(new Error("Method not found"))).toBe(true);

    // End-to-end check: "Plugin subscription closed" triggers backoff retry instead of permanently disabling.
    vi.useFakeTimers();
    try {
      const harness = makeFakeSubHarness();
      const unregister = registerOverviewSubscriber(harness.subscribeFn);
      try {
        const { useOverview } = await loadHooks();
        renderHook(() => useOverview());
        harness.opens[0]!.resolveReady();
        harness.opens[0]!.emit(sampleOverview("2026-12-12T10:00:00.000Z"));
        await Promise.resolve();
        expect(getOverviewSubscriptionStatus()).toBe("live");

        harness.opens[0]!.closeFromServer(new Error("Plugin subscription closed"));
        expect(getOverviewSubscriptionStatus()).toBe("fallback");

        vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[0]);
        expect(harness.subscribeFn).toHaveBeenCalledTimes(2);
        harness.opens[1]!.resolveReady();
        harness.opens[1]!.emit(sampleOverview("2026-12-12T10:00:06.000Z"));
        expect(getOverviewSubscriptionStatus()).toBe("live");
      } finally {
        unregister();
      }
    } finally {
      vi.useRealTimers();
    }

    // Synchronous onClosed + rejected handle.ready MUST NOT leak an unhandled rejection.
    vi.useFakeTimers();
    try {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      const releaseSpy = vi.fn();
      const unregisterSync = registerOverviewSubscriber((_input, _onEvent, options) => {
        options?.onClosed?.({ error: new Error("Plugin subscription closed") });
        return Object.assign(() => { releaseSpy(); }, {
          ready: Promise.reject(new Error("Subscription released")),
          release: async () => { releaseSpy(); },
        });
      });
      try {
        const { useOverview } = await loadHooks();
        renderHook(() => useOverview());
        await Promise.resolve();
        await Promise.resolve();
        expect(releaseSpy).toHaveBeenCalledTimes(1);
        expect(getOverviewSubscriptionStatus()).toBe("fallback");
        expect(unhandled).toEqual([]);
      } finally {
        unregisterSync();
        process.off("unhandledRejection", onUnhandled);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
