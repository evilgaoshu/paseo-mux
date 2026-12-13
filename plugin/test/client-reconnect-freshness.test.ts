import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import {
  classifyOverviewFreshness,
  createHostRecoveryCoordinator,
  isReconnectConditionActive,
  nextReconnectEpisode,
  RECONNECT_GRACE_MS,
  RECONNECTING_STALE_REASON,
  resetHostRecoveryCoordinator,
  resolveCurrentHostStatus,
  STALE_ERROR_REASON,
  type OverviewFreshness,
} from "../client/overview-freshness.js";
import {
  acquireOverviewSubscription,
  getOverviewSubscriptionStatus,
  isOverviewSubscriptionTransientFallback,
  OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS,
  reconnectOverviewSubscriptionNow,
  registerOverviewSubscriber,
  resetOverviewSubscriptionState,
} from "../client/overview-subscription.js";
import { resetOverviewState } from "../client/overview-state.js";
import { backendSummary, type FlatAgent } from "../client/view.js";
import {
  notifyViewerHostRecovery,
  registerViewerSubscriber,
  resetViewerSubscriptionState,
  subscribeViewerHostRecovery,
} from "../client/viewer-subscription.js";
import {
  muxOverviewOutputSchema,
  overviewAgentSchema,
  type MuxOverview,
  type OverviewAgent,
  type OverviewWorkspace,
} from "../shared/rpc.js";
import { act, collectText, renderTree, spyMemoComponent, type MountedTree } from "./support/react-test-harness.js";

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

function MockFlatList(props: {
  data?: readonly unknown[];
  renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
  keyExtractor?: (item: unknown, index: number) => string;
  ListHeaderComponent?: React.ReactNode;
  ListEmptyComponent?: React.ReactNode;
  ListFooterComponent?: React.ReactNode;
}) {
  const items = props.data ?? [];
  return React.createElement(
    "FlatList",
    props,
    props.ListHeaderComponent ?? null,
    items.length === 0
      ? (props.ListEmptyComponent ?? null)
      : items.map((item, index) => {
          const key = props.keyExtractor ? props.keyExtractor(item, index) : String(index);
          return React.createElement(React.Fragment, { key }, props.renderItem({ item, index }));
        }),
    props.ListFooterComponent ?? null,
  );
}

const MockModal = Object.assign(
  function MockModal(props: { open?: boolean; title?: string; children?: React.ReactNode }) {
    if (!props.open) return null;
    return React.createElement("Modal", props, props.children);
  },
  {
    Content: function MockModalContent(props: { children?: React.ReactNode }) {
      return React.createElement("ModalContent", props, props.children);
    },
  },
);

vi.mock("react-native", () => ({
  AppState: appStateMock,
  Platform: { OS: "ios", select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Pressable: "Pressable",
  RefreshControl: "RefreshControl",
  ScrollView: "ScrollView",
  StyleSheet: {
    create: <T extends Record<string, unknown>>(s: T) => s,
    hairlineWidth: 1,
  },
  Text: "Text",
  View: "View",
}));

let mockHostsList: Array<{ serverId: string; label: string; status: string }> | undefined = [];
const mockRpcSpy = vi.fn(async (_input?: unknown) => ({}));
const mockToast = { show: vi.fn(), error: vi.fn() };
const mockPaseo = {
  workspaces: { open: vi.fn(async () => ({ id: "ws-1", agents: { create: vi.fn(async () => ({ id: "ag-new" })) } })) },
  agents: { ref: vi.fn(() => ({ current: () => null, subscribe: () => () => {}, archive: vi.fn(async () => {}) })) },
};
const mockNavigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (_id: string, selector: (agent: { provider: string; archivedAt?: string | null }) => unknown) =>
    selector({ provider: "mux-claude", archivedAt: null }),
  useHosts: () => mockHostsList,
  usePaseo: () => mockPaseo,
  useRpc: (contract: { name?: string }) => (input: unknown) => mockRpcSpy({ contract: contract?.name, input }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(async () => {}),
  FlatList: MockFlatList,
  Icon: "Icon",
  Loading: "Loading",
  Modal: MockModal,
  ProviderIcon: undefined,
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  useToast: () => mockToast,
}));

interface MockOverviewQueryState {
  data?: MuxOverview;
  error?: unknown;
  dataUpdatedAt: number;
  dataUpdateCount: number;
  refetch: ReturnType<typeof vi.fn>;
}

let mockQueryState: MockOverviewQueryState;
let mockCacheEntry: {
  state: { status: string; errorUpdateCount?: number; dataUpdateCount?: number };
} | undefined;
const mockSetQueryData = vi.fn();
const mockQueryClient = {
  setQueryData: (...args: unknown[]) => mockSetQueryData(...args),
  cancelQueries: vi.fn(async () => {}),
  invalidateQueries: vi.fn(async () => {}),
  getQueryCache: () => ({
    find: () => mockCacheEntry,
  }),
};

vi.mock("@tanstack/react-query", () => ({
  useIsMutating: () => 0,
  useMutation: (opts: { mutationFn?: (...args: unknown[]) => unknown }) => ({
    isPending: false,
    error: null,
    mutate: (...args: unknown[]) => {
      void opts?.mutationFn?.(...args);
    },
  }),
  useQuery: (opts: { select?: (data: MuxOverview) => MuxOverview }) => {
    const selectedData =
      mockQueryState.data && typeof opts.select === "function"
        ? opts.select(mockQueryState.data)
        : mockQueryState.data;
    return {
      data: selectedData,
      error: mockQueryState.error,
      dataUpdatedAt: mockQueryState.dataUpdatedAt,
      dataUpdateCount: mockQueryState.dataUpdateCount,
      refetch: mockQueryState.refetch,
    };
  },
  useQueryClient: () => mockQueryClient,
}));

const hooksModPath = "../client/ui/hooks.js";
const baseHooksModPath = "../client/ui/base-hooks.js";
const overviewModPath = "../client/overview.js";
const workspaceSectionModPath = "../client/ui/workspace-section.js";
const paneRowModPath = "../client/ui/pane-row.js";
const paneSheetModPath = "../client/ui/pane-sheet.js";
const chatViewerModPath = "../client/chat-viewer.js";
const stylesModPath = "../client/ui/styles.js";

const theme = {
  colors: {
    surface0: "#111111",
    surface1: "#1a1a1a",
    surface2: "#222222",
    border: "#333333",
    foreground: "#ffffff",
    foregroundMuted: "#999999",
    accent: "#0099ff",
    accentForeground: "#ffffff",
    statusWarning: "#ffaa00",
    statusDanger: "#ff3333",
    statusSuccess: "#00cc66",
    destructive: "#ff3333",
    destructiveForeground: "#ffffff",
  },
};

function makeAgent(id = "tmux:%1", overrides: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: id,
    paneId: id,
    name: "Claude work",
    title: "Claude work",
    kind: "claude",
    harness: "Claude Code",
    provider: "mux-claude",
    status: "idle",
    cwd: "/repo/app",
    paseoAgentId: "agent-1",
    attachCommand: `tmux attach -t ${id}`,
    attach: { command: "tmux", args: ["attach", "-t", id] },
    inputReady: true,
    canRestart: true,
    paneNumber: 1,
    backend: "tmux",
    ...overrides,
  });
}

function makeFlatAgent(overrides: Partial<OverviewAgent> = {}): FlatAgent {
  const agent = makeAgent("tmux:%1", overrides);
  return {
    agent,
    workspace: { id: "tmux:ws:1", number: 1, label: "app", cwd: "/repo/app", backend: "tmux" },
    tab: { id: "tmux:tab:1", number: 1, label: "main" },
    tabPanes: 1,
  };
}

function makeOverview(agents: OverviewAgent[] = [makeAgent()]): MuxOverview {
  const workspaces: OverviewWorkspace[] = [
    {
      workspaceId: "tmux:ws:1",
      number: 1,
      label: "app",
      focused: true,
      cwd: "/repo/app",
      backend: "tmux",
      status: "idle",
      tabs: [{ tabId: "tmux:tab:1", number: 1, label: "main", focused: true, status: "idle", agents }],
    },
  ];
  return muxOverviewOutputSchema.parse({
    connection: { status: "connected", version: "0.1.0", autoStarted: false },
    serverNow: new Date(Date.now()).toISOString(),
    piEnabled: true,
    chatError: null,
    workspaces,
  });
}

function makeControlledSubscription() {
  const handles: Array<{
    unsubscribe: ReturnType<typeof vi.fn>;
    emit: (snapshot: MuxOverview) => void;
    closeWithError: (error?: unknown) => void;
    resolveReady: () => void;
    rejectReady: (error: unknown) => void;
  }> = [];
  const subscribeFn = vi.fn(
    (
      _input: { clientId?: string },
      onEvent: (snapshot: MuxOverview) => void,
      options?: PluginSubscribeOptions,
    ): PluginSubscriptionHandle => {
      let resolveReady!: () => void;
      let rejectReady!: (error: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      // Prevent unhandled rejection warnings when tests reject ready synchronously before `.then` attaches.
      ready.catch(() => undefined);
      const close = vi.fn();
      const handle: PluginSubscriptionHandle = Object.assign(() => {
        close();
      }, { ready, release: async () => { close(); } });
      handles.push({
        unsubscribe: close,
        emit: (snapshot) => onEvent(snapshot),
        closeWithError: (error) => options?.onClosed?.({ reason: "error", error: error instanceof Error ? error : new Error(String(error)) } as never),
        resolveReady,
        rejectReady,
      });
      return handle;
    },
  );
  return { subscribeFn, handles };
}

function setAppState(next: string): void {
  appStateMock.currentState = next;
  for (const listener of [...appStateListeners]) {
    listener(next);
  }
}

function OverviewConsumer({
  useOverviewHook,
  hostId,
  onFreshness,
}: {
  useOverviewHook: (hostId?: string | null) => { freshness: OverviewFreshness };
  hostId: string;
  onFreshness?: (freshness: OverviewFreshness) => void;
}) {
  const res = useOverviewHook(hostId);
  onFreshness?.(res.freshness);
  return null;
}

function ThreeOverviewConsumers({
  useOverviewHook,
  hostId,
  onFreshness,
}: {
  useOverviewHook: (hostId?: string | null) => { freshness: OverviewFreshness };
  hostId: string;
  onFreshness?: (freshness: OverviewFreshness) => void;
}) {
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(OverviewConsumer, { useOverviewHook, hostId, onFreshness }),
    React.createElement(OverviewConsumer, { useOverviewHook, hostId }),
    React.createElement(OverviewConsumer, { useOverviewHook, hostId }),
  );
}

function StyledHarness({
  useStylesHook,
  render,
}: {
  useStylesHook: (t: never, compact: boolean) => unknown;
  render: (styles: unknown) => React.ReactNode;
}) {
  const styles = useStylesHook(theme as never, false);
  return React.createElement(React.Fragment, null, render(styles));
}

describe("backendSummary reconnecting & freshness display", () => {
  const nowMs = Date.parse("2026-11-12T12:00:00Z");

  it("shows warning/danger Reconnecting… with elapsed ago span when cached data is reconnecting (never green)", () => {
    const resSec = backendSummary({ status: "connected" }, undefined, {
      reconnecting: true,
      lastUpdatedAt: nowMs - 14_000,
      nowMs,
    });
    expect(resSec).toEqual({ tone: "warning", text: "Reconnecting… · updated 14s ago" });

    const resMin = backendSummary({ status: "connected" }, undefined, {
      reconnecting: true,
      lastUpdatedAt: nowMs - 125_000,
      nowMs,
    });
    expect(resMin).toEqual({ tone: "warning", text: "Reconnecting… · updated 2m ago" });

    const resDown = backendSummary({ status: "unavailable" }, undefined, {
      reconnecting: true,
      lastUpdatedAt: nowMs - 8_000,
      nowMs,
    });
    expect(resDown).toEqual({ tone: "danger", text: "Reconnecting… · updated 8s ago" });

    const resNoTs = backendSummary({ status: "connected" }, undefined, {
      reconnecting: true,
      lastUpdatedAt: 0,
      nowMs,
    });
    expect(resNoTs).toEqual({ tone: "warning", text: "Reconnecting…" });
  });

  it("keeps first load without cached data as Connecting… (muted) or Connection error (danger)", () => {
    expect(backendSummary(undefined, undefined, { reconnecting: true, nowMs })).toEqual({
      tone: "muted",
      text: "Connecting…",
    });
    expect(backendSummary(null, undefined, { error: new Error("timeout"), reconnecting: true, nowMs })).toEqual({
      tone: "danger",
      text: "Connection error",
    });
  });

  it("preserves May be stale · updated HH:MM when error is set without reconnecting", () => {
    expect(
      backendSummary({ status: "connected" }, undefined, {
        error: new Error("network"),
        lastUpdatedAt: Date.parse("2026-11-12T11:55:00Z"),
        nowMs,
        timeZone: "UTC",
      }),
    ).toEqual({ tone: "warning", text: "May be stale · updated 11:55" });
  });
});

describe("overview-freshness pure state machine", () => {
  it("resolves host status safely and returns null when useHosts data is absent or unmatched", () => {
    expect(resolveCurrentHostStatus(undefined, "h1")).toBeNull();
    expect(resolveCurrentHostStatus([], "h1")).toBeNull();
    expect(resolveCurrentHostStatus([{ serverId: "h1", status: "online" }], null)).toBeNull();
    expect(resolveCurrentHostStatus([{ serverId: "h2", status: "offline" }], "h1")).toBeNull();
    expect(resolveCurrentHostStatus([{ serverId: "h1", status: "bogus" }], "h1")).toBeNull();
    expect(resolveCurrentHostStatus([{ serverId: "h1", status: "connecting" }], "h1")).toBe("connecting");
    expect(resolveCurrentHostStatus([{ serverId: "h1", status: "online" }], "h1")).toBe("online");
  });

  it("never triggers reconnect on first load, older Paseo without useHosts, or permanently unsupported subscriptions", () => {
    expect(
      isReconnectConditionActive({
        hasData: false,
        hostStatus: "offline",
        subscriptionStatus: "connecting",
        subscriptionTransientFallback: true,
      }),
    ).toBe(false);

    expect(
      isReconnectConditionActive({
        hasData: true,
        hostStatus: null,
        subscriptionStatus: "unsupported",
        subscriptionTransientFallback: false,
      }),
    ).toBe(false);

    expect(
      isReconnectConditionActive({
        hasData: true,
        hostStatus: "online",
        subscriptionStatus: "fallback",
        subscriptionTransientFallback: false,
      }),
    ).toBe(false);

    expect(
      isReconnectConditionActive({
        hasData: true,
        hostStatus: "online",
        subscriptionStatus: "fallback",
        subscriptionTransientFallback: true,
      }),
    ).toBe(true);
  });

  it("suppresses flicker during brief < 1.5s reconnects, flips stale at >= 1.5s, waits for a fresh snapshot after online, and recovers immediately when fresh data lands", () => {
    const t0 = 10_000;

    // First load stays loading.
    expect(
      classifyOverviewFreshness({ hasData: false, lastUpdatedAt: 0, episode: null, nowMs: t0 }),
    ).toEqual({
      kind: "loading",
      stale: false,
      reconnecting: false,
      reason: null,
      graceRemainingMs: null,
    });

    // Disconnect at t0: episode starts, still fresh within 1.5s grace.
    const ep1 = nextReconnectEpisode(null, {
      hasData: true,
      hostStatus: "offline",
      subscriptionStatus: "live",
      subscriptionTransientFallback: false,
      nowMs: t0,
      lastUpdatedAt: 9_000,
      dataUpdateCount: 3,
    });
    expect(ep1).toEqual({ sinceMs: t0, baselineUpdatedAt: 9_000, baselineUpdateCount: 3 });

    const withinGrace = classifyOverviewFreshness({
      hasData: true,
      lastUpdatedAt: 9_000,
      episode: ep1,
      nowMs: t0 + RECONNECT_GRACE_MS - 100,
    });
    expect(withinGrace).toEqual({
      kind: "fresh",
      stale: false,
      reconnecting: false,
      reason: null,
      graceRemainingMs: 100,
    });

    // Brief recovery before 1.5s with a fresh snapshot clears episode without ever flickering stale.
    const clearedQuickly = nextReconnectEpisode(ep1, {
      hasData: true,
      hostStatus: "online",
      subscriptionStatus: "live",
      subscriptionTransientFallback: false,
      nowMs: t0 + 800,
      lastUpdatedAt: t0 + 800,
      dataUpdateCount: 4,
    });
    expect(clearedQuickly).toBeNull();

    // Prolonged disconnect (>= 1.5s): flips to reconnecting / stale.
    const epStill = nextReconnectEpisode(ep1, {
      hasData: true,
      hostStatus: "connecting",
      subscriptionStatus: "connecting",
      subscriptionTransientFallback: false,
      nowMs: t0 + 2_000,
      lastUpdatedAt: 9_000,
      dataUpdateCount: 3,
    });
    expect(epStill).toBe(ep1); // Preserves original sinceMs!

    const pastGrace = classifyOverviewFreshness({
      hasData: true,
      lastUpdatedAt: 9_000,
      episode: epStill,
      nowMs: t0 + RECONNECT_GRACE_MS,
    });
    expect(pastGrace).toEqual({
      kind: "reconnecting",
      stale: true,
      reconnecting: true,
      reason: RECONNECTING_STALE_REASON,
      graceRemainingMs: null,
    });

    // Host flips back online BEFORE a new snapshot lands: episode MUST stay active!
    const epWaitingForSnapshot = nextReconnectEpisode(epStill, {
      hasData: true,
      hostStatus: "online",
      subscriptionStatus: "live",
      subscriptionTransientFallback: false,
      nowMs: t0 + 3_000,
      lastUpdatedAt: 9_000,
      dataUpdateCount: 3,
    });
    expect(epWaitingForSnapshot).toBe(ep1);

    // Same-millisecond fresh snapshot (dataUpdateCount bumps even if lastUpdatedAt ties) clears immediately!
    const epRecovered = nextReconnectEpisode(epWaitingForSnapshot, {
      hasData: true,
      hostStatus: "online",
      subscriptionStatus: "live",
      subscriptionTransientFallback: false,
      nowMs: 9_000,
      lastUpdatedAt: 9_000,
      dataUpdateCount: 4,
    });
    expect(epRecovered).toBeNull();
    expect(
      classifyOverviewFreshness({
        hasData: true,
        lastUpdatedAt: 9_000,
        episode: epRecovered,
        nowMs: t0 + 3_100,
      }),
    ).toEqual({
      kind: "fresh",
      stale: false,
      reconnecting: false,
      reason: null,
      graceRemainingMs: null,
    });

    // Query error without reconnect episode classifies as stale-error.
    expect(
      classifyOverviewFreshness({
        hasData: true,
        lastUpdatedAt: 9_000,
        queryError: new Error("500"),
        episode: null,
        nowMs: t0 + 4_000,
      }),
    ).toEqual({
      kind: "stale-error",
      stale: true,
      reconnecting: false,
      reason: STALE_ERROR_REASON,
      graceRemainingMs: null,
    });

    // Transient subscription fallback recovers once unary polling delivers a fresh snapshot while host is online.
    const epFallback = nextReconnectEpisode(null, {
      hasData: true,
      hostStatus: "online",
      subscriptionStatus: "fallback",
      subscriptionTransientFallback: true,
      nowMs: t0 + 5_000,
      lastUpdatedAt: 9_000,
      dataUpdateCount: 4,
    });
    expect(epFallback).not.toBeNull();
    const epFallbackRecovered = nextReconnectEpisode(epFallback, {
      hasData: true,
      hostStatus: "online",
      subscriptionStatus: "fallback",
      subscriptionTransientFallback: true,
      nowMs: t0 + 7_000,
      lastUpdatedAt: t0 + 7_000,
      dataUpdateCount: 5,
    });
    expect(epFallbackRecovered).toBeNull();
  });

  it("HostRecoveryCoordinator deduplicates multi-consumer transitions, skips initial online & backgrounded, and rate-limits rapid flapping", () => {
    const coord = createHostRecoveryCoordinator({ minIntervalMs: 2_000, windowMs: 60_000, maxPerWindow: 3 });

    // Initial mount with online never triggers.
    expect(coord.observe("h1", "online", true, 1_000)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 1_000)).toEqual({ action: "none" });

    // Offline -> online while backgrounded (activePolling = false) never triggers.
    expect(coord.observe("h1", "offline", false, 2_000)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", false, 3_000)).toEqual({ action: "none" });

    // Offline -> online while active: 3 consumers report same transition -> ONLY FIRST triggers sync.
    expect(coord.observe("h1", "offline", true, 4_000)).toEqual({ action: "none" });
    expect(coord.observe("h1", "offline", true, 4_000)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 5_000)).toEqual({ action: "sync" });
    expect(coord.observe("h1", "online", true, 5_000)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 5_000)).toEqual({ action: "none" });

    // Rapid flapping within minIntervalMs: first flap defers, further flaps coalesce to drop.
    expect(coord.observe("h1", "offline", true, 5_200)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 5_500)).toEqual({ action: "defer", deferMs: 1_500 });
    expect(coord.observe("h1", "offline", true, 5_700)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 5_900)).toEqual({ action: "drop" });

    // Deferred timer fires at 7_000 -> executes 2nd sync.
    expect(coord.consumeDeferred("h1", "online", true, 7_000)).toEqual({ action: "sync" });

    // 3rd sync at 10_000 succeeds.
    expect(coord.observe("h1", "offline", true, 9_500)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 10_000)).toEqual({ action: "sync" });

    // 4th sync within 60s window is dropped (maxPerWindow = 3).
    expect(coord.observe("h1", "offline", true, 15_000)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 16_000)).toEqual({ action: "drop" });

    // After sliding window expires (5_000 + 60_000 = 65_000), recovery is permitted again.
    expect(coord.observe("h1", "offline", true, 65_500)).toEqual({ action: "none" });
    expect(coord.observe("h1", "online", true, 66_000)).toEqual({ action: "sync" });
  });
});

describe("overview-subscription & polling backoff recovery integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T12:00:00Z"));
    resetOverviewSubscriptionState();
    resetViewerSubscriptionState();
    resetHostRecoveryCoordinator();
    resetOverviewState();
    appStateMock.currentState = "active";
    mockHostsList = [{ serverId: "h1", label: "mac", status: "online" }];
    mockRpcSpy.mockClear();
    mockSetQueryData.mockClear();
    mockCacheEntry = undefined;
    mockQueryState = {
      data: makeOverview(),
      error: undefined,
      dataUpdatedAt: Date.now(),
      dataUpdateCount: 1,
      refetch: vi.fn(async () => ({ data: makeOverview() })),
    };
  });

  afterEach(() => {
    resetOverviewSubscriptionState();
    resetViewerSubscriptionState();
    resetHostRecoveryCoordinator();
    vi.useRealTimers();
  });

  it("reconnectOverviewSubscriptionNow clears retry backoff immediately and distinguishes transient vs permanent fallback", () => {
    const { subscribeFn, handles } = makeControlledSubscription();
    registerOverviewSubscriber(subscribeFn);
    const release = acquireOverviewSubscription({ setQueryData: mockSetQueryData });

    expect(subscribeFn).toHaveBeenCalledTimes(1);
    expect(getOverviewSubscriptionStatus()).toBe("connecting");
    expect(isOverviewSubscriptionTransientFallback()).toBe(false);

    // Transient disconnect enters fallback + retry backoff.
    handles[0]!.closeWithError(new Error("socket closed"));
    expect(getOverviewSubscriptionStatus()).toBe("fallback");
    expect(isOverviewSubscriptionTransientFallback()).toBe(true);

    // Advance partway through backoff: reconnectOverviewSubscriptionNow bypasses timer immediately.
    expect(reconnectOverviewSubscriptionNow()).toBe(true);
    expect(subscribeFn).toHaveBeenCalledTimes(2);
    expect(getOverviewSubscriptionStatus()).toBe("connecting");

    // Verify retry attempt counter was reset: next failure uses the FIRST retry delay, not a later backoff step.
    handles[1]!.closeWithError(new Error("transient again"));
    expect(subscribeFn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(OVERVIEW_SUBSCRIPTION_RETRY_DELAYS_MS[0]!);
    expect(subscribeFn).toHaveBeenCalledTimes(3);

    // Permanently unsupported error marks fallback non-transient and reconnectOverviewSubscriptionNow returns false.
    handles[2]!.closeWithError(new Error("Unknown subscription mux.overview.subscribe"));
    expect(getOverviewSubscriptionStatus()).toBe("fallback");
    expect(isOverviewSubscriptionTransientFallback()).toBe(false);
    expect(reconnectOverviewSubscriptionNow()).toBe(false);

    release();
  });

  it("resetOverviewErrorBackoff resets polling backoff from 60s back to step 1 on host recovery", async () => {
    const { overviewErrorRefetchMs, overviewRefetchInterval, resetOverviewErrorBackoff } = await import(baseHooksModPath);
    const query = { state: { status: "error", errorUpdateCount: 6, dataUpdateCount: 1 } };

    // 6 consecutive errors saturate at 60s.
    expect(overviewRefetchInterval(query)).toBe(60_000);

    // Host recovers -> reset backoff.
    resetOverviewErrorBackoff(query);
    // If a subsequent fetch still errors once (errorUpdateCount: 7), backoff restarts from step 1, not 60s.
    query.state.errorUpdateCount = 7;
    expect(overviewRefetchInterval(query)).toBe(overviewErrorRefetchMs(1));
  });

  it("useOverview triggers ONE recovery sync across multiple mounted consumers, skips when backgrounded, and resets subscription backoff on host online", async () => {
    const { useOverview } = await import(hooksModPath);
    const { overviewErrorRefetchMs, overviewRefetchInterval } = await import(baseHooksModPath);
    const { subscribeFn, handles } = makeControlledSubscription();
    registerOverviewSubscriber(subscribeFn);

    mockCacheEntry = { state: { status: "error", errorUpdateCount: 5, dataUpdateCount: 1 } };
    expect(overviewRefetchInterval(mockCacheEntry)).toBe(60_000);

    const viewerRecovered = vi.fn();
    subscribeViewerHostRecovery(viewerRecovered);

    let latestFreshness: OverviewFreshness | undefined;
    const captureFreshness = (next: OverviewFreshness) => {
      latestFreshness = next;
    };

    const tree = renderTree(
      React.createElement(ThreeOverviewConsumers, {
        useOverviewHook: useOverview,
        hostId: "h1",
        onFreshness: captureFreshness,
      }),
    );
    try {
      // Initial mount with online host opens 1 shared subscription, no refetch, no viewer recovery.
      expect(subscribeFn).toHaveBeenCalledTimes(1);
      expect(mockQueryState.refetch).not.toHaveBeenCalled();
      expect(viewerRecovered).not.toHaveBeenCalled();

      // Deliver initial live frame.
      act(() => {
        handles[0]!.resolveReady();
        handles[0]!.emit(makeOverview());
      });
      expect(getOverviewSubscriptionStatus()).toBe("live");
      expect(latestFreshness?.kind).toBe("fresh");

      // Host goes offline + subscription drops into transient fallback.
      mockHostsList = [{ serverId: "h1", label: "mac", status: "offline" }];
      act(() => {
        handles[0]!.closeWithError(new Error("disconnect"));
      });
      tree.rerender(
        React.createElement(ThreeOverviewConsumers, {
          useOverviewHook: useOverview,
          hostId: "h1",
          onFreshness: captureFreshness,
        }),
      );
      // Still within 1.5s grace window -> not stale yet!
      expect(latestFreshness?.stale).toBe(false);
      expect(latestFreshness?.reconnecting).toBe(false);

      // Advance past 1.5s grace -> flips stale / reconnecting!
      act(() => {
        vi.advanceTimersByTime(RECONNECT_GRACE_MS);
      });
      expect(latestFreshness?.kind).toBe("reconnecting");
      expect(latestFreshness?.stale).toBe(true);
      expect(latestFreshness?.reconnecting).toBe(true);

      // Host transitions offline -> online across all 3 mounted consumers!
      mockHostsList = [{ serverId: "h1", label: "mac", status: "online" }];
      tree.rerender(
        React.createElement(ThreeOverviewConsumers, {
          useOverviewHook: useOverview,
          hostId: "h1",
          onFreshness: captureFreshness,
        }),
      );

      // Exactly ONE subscription reconnect (not 3!), zero redundant unary refetch, viewer notified once, polling backoff reset!
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      expect(mockQueryState.refetch).not.toHaveBeenCalled();
      expect(viewerRecovered).toHaveBeenCalledTimes(1);
      expect(viewerRecovered).toHaveBeenCalledWith("h1");
      mockCacheEntry.state.errorUpdateCount = 6;
      expect(overviewRefetchInterval(mockCacheEntry)).toBe(overviewErrorRefetchMs(1));

      // Still stale until a fresh snapshot actually arrives!
      expect(latestFreshness?.stale).toBe(true);

      // Fresh snapshot arrives -> recovers immediately!
      act(() => {
        handles[1]!.resolveReady();
        handles[1]!.emit(makeOverview());
      });
      mockQueryState = {
        ...mockQueryState,
        dataUpdatedAt: Date.now(),
        dataUpdateCount: mockQueryState.dataUpdateCount + 1,
      };
      tree.rerender(
        React.createElement(ThreeOverviewConsumers, {
          useOverviewHook: useOverview,
          hostId: "h1",
          onFreshness: captureFreshness,
        }),
      );
      expect(latestFreshness?.kind).toBe("fresh");
      expect(latestFreshness?.stale).toBe(false);
      expect(latestFreshness?.reconnecting).toBe(false);

      // Background app -> offline -> online must NOT trigger recovery sync.
      act(() => {
        setAppState("background");
      });
      mockHostsList = [{ serverId: "h1", label: "mac", status: "offline" }];
      tree.rerender(
        React.createElement(ThreeOverviewConsumers, {
          useOverviewHook: useOverview,
          hostId: "h1",
          onFreshness: captureFreshness,
        }),
      );
      mockHostsList = [{ serverId: "h1", label: "mac", status: "online" }];
      tree.rerender(
        React.createElement(ThreeOverviewConsumers, {
          useOverviewHook: useOverview,
          hostId: "h1",
          onFreshness: captureFreshness,
        }),
      );
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      expect(mockQueryState.refetch).not.toHaveBeenCalled();
      expect(viewerRecovered).toHaveBeenCalledTimes(1);
    } finally {
      tree.unmount();
    }
  });

  it("useOverview calls refetch once on host recovery when subscriptions are unsupported, and rate-limits rapid flapping", async () => {
    const { useOverview } = await import(hooksModPath);

    const tree = renderTree(React.createElement(OverviewConsumer, { useOverviewHook: useOverview, hostId: "h1" }));
    try {
      expect(mockQueryState.refetch).not.toHaveBeenCalled();

      // Offline -> online with no subscription registered -> calls refetch ONCE.
      mockHostsList = [{ serverId: "h1", label: "mac", status: "offline" }];
      tree.rerender(React.createElement(OverviewConsumer, { useOverviewHook: useOverview, hostId: "h1" }));
      mockHostsList = [{ serverId: "h1", label: "mac", status: "online" }];
      tree.rerender(React.createElement(OverviewConsumer, { useOverviewHook: useOverview, hostId: "h1" }));
      expect(mockQueryState.refetch).toHaveBeenCalledTimes(1);
      expect(mockQueryState.refetch).toHaveBeenCalledWith({ cancelRefetch: false });

      // Rapidly flap 10 times within 500ms -> coalesced into a single deferred refetch after 2s!
      for (let i = 0; i < 10; i++) {
        act(() => {
          vi.advanceTimersByTime(25);
        });
        mockHostsList = [{ serverId: "h1", label: "mac", status: "offline" }];
        tree.rerender(React.createElement(OverviewConsumer, { useOverviewHook: useOverview, hostId: "h1" }));
        act(() => {
          vi.advanceTimersByTime(25);
        });
        mockHostsList = [{ serverId: "h1", label: "mac", status: "online" }];
        tree.rerender(React.createElement(OverviewConsumer, { useOverviewHook: useOverview, hostId: "h1" }));
      }
      expect(mockQueryState.refetch).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(mockQueryState.refetch).toHaveBeenCalledTimes(2);
    } finally {
      tree.unmount();
    }
  });

  it("notifies MuxChatViewer in RPC fallback to retry subscription upgrade immediately on host recovery", async () => {
    const { MuxChatViewer } = (await import(chatViewerModPath)) as {
      MuxChatViewer: React.ComponentType<Record<string, unknown>>;
    };
    const viewerHandles: Array<{
      unsubscribe: ReturnType<typeof vi.fn>;
      closeWithError: (err?: unknown) => void;
      resolveReady: () => void;
    }> = [];
    const viewerSubFn = vi.fn((_input: unknown, _onEvent: unknown, options?: PluginSubscribeOptions): PluginSubscriptionHandle => {
      let resolveReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      const close = vi.fn();
      const handle: PluginSubscriptionHandle = Object.assign(() => {
        close();
      }, { ready, release: async () => { close(); } });
      viewerHandles.push({
        unsubscribe: close,
        closeWithError: (error) => options?.onClosed?.({ reason: "error", error: error instanceof Error ? error : new Error(String(error)) } as never),
        resolveReady,
      });
      return handle;
    });
    registerViewerSubscriber(viewerSubFn);

    const tree = renderTree(
      React.createElement(MuxChatViewer, {
        agentId: "agent-1",
        host: { id: "h1", label: "mac" },
      }),
    );
    try {
      expect(viewerSubFn).toHaveBeenCalledTimes(1);

      // Subscription drops -> enters RPC fallback with upgrade retry timer.
      act(() => {
        viewerHandles[0]!.closeWithError(new Error("socket dropped"));
      });
      expect(viewerSubFn).toHaveBeenCalledTimes(1);

      // Host recovery for another host is ignored.
      act(() => {
        notifyViewerHostRecovery("other-host");
      });
      expect(viewerSubFn).toHaveBeenCalledTimes(1);

      // Host recovery for h1 immediately attempts upgrade without waiting for retry backoff.
      act(() => {
        notifyViewerHostRecovery("h1");
      });
      expect(viewerSubFn).toHaveBeenCalledTimes(2);
    } finally {
      tree.unmount();
    }
  });
});

describe("OverviewStatusBadge leaf clock isolation", () => {
  let tree: MountedTree | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T12:00:10Z"));
    resetOverviewSubscriptionState();
    resetHostRecoveryCoordinator();
    resetOverviewState();
    appStateMock.currentState = "active";
    mockHostsList = [{ serverId: "h1", label: "mac", status: "offline" }];
    mockQueryState = {
      data: makeOverview([makeAgent("tmux:%1", { lastActivityAt: null, stateChangedAt: null, sessionStartedAt: null, cache: null })]),
      error: undefined,
      dataUpdatedAt: Date.parse("2026-11-12T12:00:05Z"),
      dataUpdateCount: 1,
      refetch: vi.fn(async () => ({ data: makeOverview() })),
    };
  });

  afterEach(() => {
    tree?.unmount();
    tree = null;
    resetOverviewSubscriptionState();
    resetHostRecoveryCoordinator();
    vi.useRealTimers();
  });

  it("ticks OverviewStatusBadge elapsed time while WorkspaceSection and PaneRow render counts stay zero", async () => {
    const { MuxOverviewScreen } = (await import(overviewModPath)) as {
      MuxOverviewScreen: React.ComponentType<Record<string, unknown>>;
    };
    const { WorkspaceSection } = await import(workspaceSectionModPath);
    const { PaneRow } = await import(paneRowModPath);

    const wsSpy = spyMemoComponent(WorkspaceSection, (p: { section: { key?: string; workspace: { id: string } } }) => p.section.key ?? p.section.workspace.id);
    const rowSpy = spyMemoComponent(PaneRow, (p: { item: FlatAgent }) => p.item.agent.terminalId);

    try {
      tree = renderTree(
        React.createElement(MuxOverviewScreen, {
          host: { id: "h1", label: "mac" },
          theme,
          layout: { compact: false, width: 1024, height: 768 },
          navigation: mockNavigation,
        }),
      );

      // Wait past the 1.5s reconnect grace so OverviewStatusBadge enters ticking reconnecting state.
      act(() => {
        vi.advanceTimersByTime(RECONNECT_GRACE_MS);
      });

      const statusTextBefore = () => {
        const pressable = tree!.root.find(
          (node) => (node.type as unknown) === "Pressable" && String(node.props?.accessibilityLabel ?? "").startsWith("Backends:"),
        );
        return String(pressable.props.accessibilityLabel);
      };
      expect(statusTextBefore()).toBe("Backends: Reconnecting… · updated 6s ago");

      // Reset memo spies right after reconnecting state settles; subsequent clock ticks MUST NOT re-render sections or rows!
      wsSpy.reset();
      rowSpy.reset();

      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      expect(statusTextBefore()).toBe("Backends: Reconnecting… · updated 10s ago");
      expect(wsSpy.keys()).toEqual([]);
      expect(rowSpy.keys()).toEqual([]);

      // Advance past 60s so badge switches cleanly to minutes span (15s slow tick) — still zero section/row re-renders!
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(statusTextBefore()).toBe("Backends: Reconnecting… · updated 1m ago");
      expect(wsSpy.keys()).toEqual([]);
      expect(rowSpy.keys()).toEqual([]);
    } finally {
      wsSpy.restore();
      rowSpy.restore();
    }
  });
});

describe("Stale UI gating on PaneRow, PaneSheet, and ClosePaneSheet", () => {
  beforeEach(() => {
    mockRpcSpy.mockClear();
    mockNavigation.openAgent.mockClear();
    mockNavigation.openWorkspace.mockClear();
  });

  it("disables PaneRow inline close when stale while keeping Open chat, Open terminal, and Details enabled", async () => {
    const { PaneRow } = await import(paneRowModPath);
    const { useStyles } = await import(stylesModPath);
    const item = makeFlatAgent();
    const onMore = vi.fn();
    const onClosePane = vi.fn();
    const onChanged = vi.fn();

    const tree = renderTree(
      React.createElement(StyledHarness, {
        useStylesHook: useStyles,
        render: (styles) =>
          React.createElement(PaneRow, {
            item,
            skewMs: 0,
            first: true,
            stale: true,
            compact: false,
            theme: theme as never,
            styles: styles as never,
            navigation: mockNavigation as never,
            onChanged,
            onMore,
            onClosePane,
          }),
      }),
    );

    try {
      const closeBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && String(node.props?.accessibilityLabel ?? "").startsWith("Close Claude work"),
      );
      expect(closeBtn.props.disabled).toBe(true);
      expect(String(closeBtn.props.accessibilityLabel)).toContain("unavailable while reconnecting");
      act(() => {
        (closeBtn.props.onPress as () => void)();
      });
      expect(onClosePane).not.toHaveBeenCalled();

      // Details ("More for …") stays enabled!
      const moreBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "More for Claude work",
      );
      expect(moreBtn.props.disabled).toBeFalsy();
      act(() => {
        (moreBtn.props.onPress as () => void)();
      });
      expect(onMore).toHaveBeenCalledTimes(1);

      // Chat button stays enabled!
      const chatBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Chat for Claude work",
      );
      expect(chatBtn.props.disabled).toBeFalsy();
      act(() => {
        (chatBtn.props.onPress as () => void)();
      });
      expect(mockNavigation.openAgent).toHaveBeenCalledTimes(1);

      // Terminal button stays enabled!
      const termBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Terminal for Claude work",
      );
      expect(termBtn.props.disabled).toBeFalsy();
    } finally {
      tree.unmount();
    }
  });

  it("disables Restart and Close actions in PaneSheet with stale explanation while keeping Open chat, Open terminal, Copy attach, and Details enabled", async () => {
    const { PaneSheet } = await import(paneSheetModPath);
    const { useStyles } = await import(stylesModPath);
    const item = makeFlatAgent();
    const onClose = vi.fn();
    const onChanged = vi.fn();

    const tree = renderTree(
      React.createElement(StyledHarness, {
        useStylesHook: useStyles,
        render: (styles) =>
          React.createElement(PaneSheet, {
            item,
            onClose,
            skewMs: 0,
            stale: true,
            staleReason: RECONNECTING_STALE_REASON,
            theme: theme as never,
            styles: styles as never,
            navigation: mockNavigation as never,
            onChanged,
          }),
      }),
    );

    try {
      const texts = collectText(tree.root).join(" ");
      expect(texts).toContain(RECONNECTING_STALE_REASON);
      expect(texts).toContain("DETAILS");

      const restartBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Restart agent",
      );
      const closeBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Close pane",
      );
      expect(restartBtn.props.disabled).toBe(true);
      expect(closeBtn.props.disabled).toBe(true);

      // Calling guarded handlers while stale must not open confirmations or send RPCs.
      act(() => {
        (restartBtn.props.onPress as () => void)();
        (closeBtn.props.onPress as () => void)();
      });
      expect(mockRpcSpy).not.toHaveBeenCalled();

      // Open chat, Open in terminal, and Copy attach command stay enabled!
      const openChatBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Open chat",
      );
      const openTermBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Open in terminal",
      );
      const copyAttachBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Copy attach command",
      );
      expect(openChatBtn.props.disabled).toBeFalsy();
      expect(openTermBtn.props.disabled).toBeFalsy();
      expect(copyAttachBtn.props.disabled).toBeFalsy();
    } finally {
      tree.unmount();
    }
  });

  it("disables Close confirm in PaneSheet if overview becomes stale while confirmation is already open, while keeping Cancel enabled", async () => {
    const { PaneSheet } = await import(paneSheetModPath);
    const { useStyles } = await import(stylesModPath);
    const item = makeFlatAgent();
    const onClose = vi.fn();
    const onChanged = vi.fn();

    const renderSheet = (stale: boolean) =>
      React.createElement(StyledHarness, {
        useStylesHook: useStyles,
        render: (styles) =>
          React.createElement(PaneSheet, {
            item,
            onClose,
            skewMs: 0,
            stale,
            staleReason: stale ? RECONNECTING_STALE_REASON : null,
            theme: theme as never,
            styles: styles as never,
            navigation: mockNavigation as never,
            onChanged,
          }),
      });

    const tree = renderTree(renderSheet(false));
    try {
      // Open close confirmation while fresh.
      const closeTrigger = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Close pane",
      );
      act(() => {
        (closeTrigger.props.onPress as () => void)();
      });

      // Now overview becomes stale mid-confirmation!
      tree.rerender(renderSheet(true));

      const confirmCloseBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Close",
      );
      const cancelBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Cancel",
      );
      expect(confirmCloseBtn.props.disabled).toBe(true);
      expect(cancelBtn.props.disabled).toBeFalsy();

      act(() => {
        (confirmCloseBtn.props.onPress as () => void)();
      });
      expect(mockRpcSpy).not.toHaveBeenCalled();

      // Cancel still dismisses the confirmation.
      act(() => {
        (cancelBtn.props.onPress as () => void)();
      });
      expect(
        tree.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Close"),
      ).toHaveLength(0);
    } finally {
      tree.unmount();
    }
  });

  it("disables Restart confirm in PaneSheet if overview becomes stale while confirmation is already open, while keeping Cancel enabled", async () => {
    const { PaneSheet } = await import(paneSheetModPath);
    const { useStyles } = await import(stylesModPath);
    const item = makeFlatAgent();
    const onClose = vi.fn();
    const onChanged = vi.fn();

    const renderSheet = (stale: boolean) =>
      React.createElement(StyledHarness, {
        useStylesHook: useStyles,
        render: (styles) =>
          React.createElement(PaneSheet, {
            item,
            onClose,
            skewMs: 0,
            stale,
            staleReason: stale ? RECONNECTING_STALE_REASON : null,
            theme: theme as never,
            styles: styles as never,
            navigation: mockNavigation as never,
            onChanged,
          }),
      });

    const tree = renderTree(renderSheet(false));
    try {
      const restartTrigger = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Restart agent",
      );
      act(() => {
        (restartTrigger.props.onPress as () => void)();
      });

      tree.rerender(renderSheet(true));

      const confirmRestartBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Restart",
      );
      const cancelBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Cancel",
      );
      expect(confirmRestartBtn.props.disabled).toBe(true);
      expect(cancelBtn.props.disabled).toBeFalsy();

      act(() => {
        (confirmRestartBtn.props.onPress as () => void)();
      });
      expect(mockRpcSpy).not.toHaveBeenCalled();

      act(() => {
        (cancelBtn.props.onPress as () => void)();
      });
      expect(
        tree.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Restart"),
      ).toHaveLength(0);
    } finally {
      tree.unmount();
    }
  });

  it("disables Close in ClosePaneSheet when stale with explanation text while keeping Cancel enabled", async () => {
    const { ClosePaneSheet } = await import(paneSheetModPath);
    const { useStyles } = await import(stylesModPath);
    const item = makeFlatAgent();
    const onClose = vi.fn();
    const onChanged = vi.fn();

    const tree = renderTree(
      React.createElement(StyledHarness, {
        useStylesHook: useStyles,
        render: (styles) =>
          React.createElement(ClosePaneSheet, {
            item,
            onClose,
            stale: true,
            staleReason: RECONNECTING_STALE_REASON,
            styles: styles as never,
            onChanged,
          }),
      }),
    );

    try {
      expect(collectText(tree.root).join(" ")).toContain(RECONNECTING_STALE_REASON);

      const closeBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Close",
      );
      const cancelBtn = tree.root.find(
        (node) => (node.type as unknown) === "Pressable" && node.props?.accessibilityLabel === "Cancel",
      );
      expect(closeBtn.props.disabled).toBe(true);
      expect(cancelBtn.props.disabled).toBeFalsy();

      act(() => {
        (closeBtn.props.onPress as () => void)();
      });
      expect(mockRpcSpy).not.toHaveBeenCalled();

      act(() => {
        (cancelBtn.props.onPress as () => void)();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      tree.unmount();
    }
  });
});
