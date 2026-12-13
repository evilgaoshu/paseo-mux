import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/query-core";
import { OVERVIEW_QUERY_KEY } from "../client/helpers.js";
import {
  acquireOverviewSubscription,
  registerOverviewSubscriber,
  resetOverviewSubscriptionState,
} from "../client/overview-subscription.js";
import { resetOverviewState } from "../client/overview-state.js";
import {
  EMPTY_SECTIONS,
  rawClockSkewMs,
  SKEW_DEADBAND_MS,
  stabilizeSections,
  stabilizeSkewMs,
} from "../client/ui/overview-stability.js";
import type { FlatAgent, OverviewSort } from "../client/view.js";
import { groupedSections, type PaneSection } from "../client/view-sections.js";
import { muxOverviewOutputSchema, overviewAgentSchema, type MuxOverview, type OverviewAgent, type OverviewWorkspace } from "../shared/rpc.js";
import { act, findHost, renderTree, spyMemoComponent, type MountedTree } from "./support/react-test-harness.js";

/**
 * Memo-stability and skew dead-band test suite for Issue #154 (Sub-item 1):
 * mounts real `MuxOverviewScreen` -> `FlatList` -> `React.memo(WorkspaceSection)` -> `React.memo(PaneRow)` ->
 * `React.memo(PaneRowContent)` through `react-test-renderer` (real React Fiber, hooks, effects, and `React.memo`
 * shallow-prop bailout), proving that unchanged 10 s polls with network/event-loop skew jitter do not re-render
 * sections or rows, partial updates only re-render the affected section and changed row, and clock drift exceeding
 * the dead band updates `skewMs`.
 */

let mockOverviewState: {
  query: { data?: Record<string, unknown>; error?: unknown; dataUpdatedAt: number };
  refresh: () => void;
  refreshing: boolean;
};

let mockRemoteHostsState: {
  readonly supported: boolean;
  readonly currentServerId: string | null;
  readonly byMachine: ReadonlyMap<string, never>;
  readonly refreshRemote: () => void;
  readonly markMissingPlugin: () => void;
  readonly recordOptimisticBind: () => void;
};

const stableRefresh = vi.fn();
const stableCopyText = vi.fn();
const stableInstallCompanion = { isPending: false, mutate: vi.fn() };
const stableSessionHooksStatus = { data: undefined, error: null };
const stableOpenAgent = { link: { isPending: false, error: null }, open: vi.fn() };
const stableOpenTerminal = { isPending: false, error: null, mutate: vi.fn() };
const stableImportMutation = { isPending: false, error: null, mutate: vi.fn() };
const stableToast = { show: vi.fn(), error: vi.fn() };
const stablePaseo = { workspaces: { open: vi.fn() } };
const stableNavigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

function MockFlatList(props: {
  data?: readonly unknown[];
  renderItem: (info: { item: unknown; index: number }) => React.ReactNode;
  keyExtractor?: (item: unknown, index: number) => string;
  ListHeaderComponent?: React.ReactNode;
  ListEmptyComponent?: React.ReactNode;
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
  );
}

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Pressable: "Pressable",
  RefreshControl: "RefreshControl",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => stablePaseo,
  useRpc: () => vi.fn(async () => ({})),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  FlatList: MockFlatList,
  Icon: "Icon",
  ProviderIcon: undefined,
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  useToast: () => stableToast,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => stableImportMutation,
}));

let mockTickValue = 0;
const useTickSpy = vi.fn((_intervalMs: number | null) => mockTickValue);

vi.mock("../client/ui/hooks.js", () => ({
  useCopyText: () => stableCopyText,
  useInstallCompanion: () => stableInstallCompanion,
  useOpenAgent: () => stableOpenAgent,
  useOpenAgentInFlight: () => false,
  useOpenTerminal: () => stableOpenTerminal,
  useOverview: () => mockOverviewState,
  useRemoteHosts: () => mockRemoteHostsState,
  useSessionHooksStatus: () => stableSessionHooksStatus,
  useTick: (intervalMs: number | null) => useTickSpy(intervalMs),
}));

const PaneSheetStub = vi.fn((_props: Record<string, unknown>) => null);
const NewSheetStub = vi.fn(() => null);
const BackendsSheetStub = vi.fn(() => null);
const HooksSheetStub = vi.fn(() => null);
const FilterSheetStub = vi.fn((_props: Record<string, unknown>) => null);
const SortSheetStub = vi.fn((_props: Record<string, unknown>) => null);
const RemoteHostAliasSheetStub = vi.fn((_props: Record<string, unknown>) => null);

vi.mock("../client/ui/pane-sheet.js", () => ({
  PaneSheet: (props: Record<string, unknown>) => PaneSheetStub(props),
}));
vi.mock("../client/ui/new-sheet.js", () => ({ NewSheet: () => NewSheetStub() }));
vi.mock("../client/ui/backends-sheet.js", () => ({ BackendsSheet: () => BackendsSheetStub() }));
vi.mock("../client/ui/hooks-sheet.js", () => ({ HooksSheet: () => HooksSheetStub() }));
vi.mock("../client/ui/filter-sheet.js", () => ({ FilterSheet: (props: Record<string, unknown>) => FilterSheetStub(props) }));
vi.mock("../client/ui/sort-sheet.js", () => ({ SortSheet: (props: Record<string, unknown>) => SortSheetStub(props) }));
vi.mock("../client/ui/remote-host-alias-picker.js", () => ({
  RemoteHostAliasSheet: (props: Record<string, unknown>) => RemoteHostAliasSheetStub(props),
}));

const THEME = {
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

const BASE_TIME = Date.parse("2026-11-12T12:00:00.000Z");

function makeAgent(id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: id,
    paneId: id,
    name: null,
    title: `Agent ${id}`,
    kind: "claude",
    harness: "Claude Code",
    provider: "mux-claude",
    status: "idle",
    cwd: "/repo/alpha",
    paseoAgentId: null,
    attachCommand: `hc attach ${id}`,
    attach: { command: "hc", args: ["attach", id] },
    inputReady: true,
    canRestart: true,
    paneNumber: 1,
    lastActivityAt: new Date(BASE_TIME - 60_000).toISOString(),
    ...extra,
  });
}

function makeWorkspaces(overrides?: {
  a1?: Partial<OverviewAgent>;
  a2?: Partial<OverviewAgent>;
  b1?: Partial<OverviewAgent>;
}): OverviewWorkspace[] {
  return [
    {
      backend: "herdr-core",
      workspaceId: "hc:ws:alpha",
      number: 1,
      label: "alpha",
      focused: true,
      cwd: "/repo/alpha",
      status: "idle",
      tabs: [
        {
          tabId: "hc:tab:1",
          number: 1,
          label: "main",
          focused: true,
          status: "idle",
          agents: [
            makeAgent("hc:t1", { title: "Alpha 1", paneNumber: 1, ...overrides?.a1 }),
            makeAgent("hc:t2", { title: "Alpha 2", paneNumber: 2, ...overrides?.a2 }),
          ],
        },
      ],
    },
    {
      backend: "tmux",
      workspaceId: "tmux:ws:beta",
      number: 2,
      label: "beta",
      focused: false,
      cwd: "/repo/beta",
      status: "idle",
      tabs: [
        {
          tabId: "tmux:tab:1",
          number: 1,
          label: "dev",
          focused: false,
          status: "idle",
          agents: [
            makeAgent("tmux:t3", {
              backend: "tmux",
              title: "Beta 1",
              cwd: "/repo/beta",
              paneNumber: 1,
              ...overrides?.b1,
            }),
          ],
        },
      ],
    },
  ];
}

let mountedTree: MountedTree | null = null;
const activeSpies: Array<{ restore(): void }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  resetOverviewState();
  mountedTree = null;
  mockRemoteHostsState = {
    supported: false,
    currentServerId: null,
    byMachine: new Map<string, never>(),
    refreshRemote: vi.fn(),
    markMissingPlugin: vi.fn(),
    recordOptimisticBind: vi.fn(),
  };
});

afterEach(() => {
  mountedTree?.unmount();
  mountedTree = null;
  resetOverviewSubscriptionState();
  while (activeSpies.length > 0) activeSpies.pop()?.restore();
});

describe("overview-stability pure helpers", () => {
  it("extracts raw skew only when both serverNow and receivedAtMs are valid", () => {
    expect(rawClockSkewMs("2026-11-12T12:00:05.000Z", BASE_TIME)).toBe(5000);
    expect(rawClockSkewMs("2026-11-12T12:00:00.000Z", BASE_TIME)).toBe(0);
    expect(rawClockSkewMs("2026-11-12T11:59:58.500Z", BASE_TIME)).toBe(-1500);
    expect(rawClockSkewMs(undefined, BASE_TIME)).toBeNull();
    expect(rawClockSkewMs("not-a-date", BASE_TIME)).toBeNull();
    expect(rawClockSkewMs("2026-11-12T12:00:05.000Z", 0)).toBeNull();
    expect(rawClockSkewMs("2026-11-12T12:00:05.000Z", Number.NaN)).toBeNull();
  });

  it("holds stabilized skew within the 1 s dead band and commits drift beyond it with hysteresis", () => {
    expect(SKEW_DEADBAND_MS).toBe(1_000);

    // Before first valid sample, stays null.
    expect(stabilizeSkewMs(null, null)).toBeNull();

    // First valid sample is adopted verbatim.
    const first = stabilizeSkewMs(null, 5000);
    expect(first).toBe(5000);

    // Jitter up to and including ±1000 ms is ignored.
    expect(stabilizeSkewMs(first, 5001)).toBe(5000);
    expect(stabilizeSkewMs(first, 4950)).toBe(5000);
    expect(stabilizeSkewMs(first, 5500)).toBe(5000);
    expect(stabilizeSkewMs(first, 6000)).toBe(5000);
    expect(stabilizeSkewMs(first, 4000)).toBe(5000);

    // Missing/invalid sample preserves last committed skew.
    expect(stabilizeSkewMs(first, null)).toBe(5000);
    expect(stabilizeSkewMs(first, Number.NaN)).toBe(5000);

    // Drift exceeding dead band commits the new baseline.
    const driftedUp = stabilizeSkewMs(first, 6001);
    expect(driftedUp).toBe(6001);

    // Subsequent jitter around the new baseline (even dipping back below 6000) does not chatter.
    expect(stabilizeSkewMs(driftedUp, 5990)).toBe(6001);
    expect(stabilizeSkewMs(driftedUp, 5500)).toBe(6001);

    // Large negative jump commits again.
    expect(stabilizeSkewMs(driftedUp, 4500)).toBe(4500);
  });

  it("stabilizes sections and FlatAgent items across cloned polls and partial updates", () => {
    const initial = stabilizeSections(EMPTY_SECTIONS, groupedSections(makeWorkspaces(), "all", ""));
    expect(initial).toHaveLength(2);

    // Fresh cloned workspaces with identical data -> exact same array, section, and item references.
    const clonedNext = groupedSections(makeWorkspaces(), "all", "");
    expect(clonedNext).not.toBe(initial);
    expect(clonedNext[0]).not.toBe(initial[0]);
    expect(clonedNext[0]!.items[0]).not.toBe(initial[0]!.items[0]);

    const stabilizedSame = stabilizeSections(initial, clonedNext);
    expect(stabilizedSame).toBe(initial);
    expect(stabilizedSame[0]).toBe(initial[0]);
    expect(stabilizedSame[1]).toBe(initial[1]);
    expect(stabilizedSame[0]!.items[0]).toBe(initial[0]!.items[0]);
    expect(stabilizedSame[0]!.items[1]).toBe(initial[0]!.items[1]);
    expect(stabilizedSame[1]!.items[0]).toBe(initial[1]!.items[0]);

    // Partial update: only alpha pane 2 changes status -> beta section & alpha pane 1 keep exact references.
    const partialNext = groupedSections(makeWorkspaces({ a2: { status: "blocked" } }), "all", "");
    const stabilizedPartial = stabilizeSections(stabilizedSame, partialNext);
    expect(stabilizedPartial).not.toBe(stabilizedSame);
    expect(stabilizedPartial[0]).not.toBe(stabilizedSame[0]);
    expect(stabilizedPartial[1]).toBe(stabilizedSame[1]); // untouched workspace section reused!
    // In alpha, blocked sorts first, so pane 2 is now index 0 and unchanged pane 1 is index 1.
    const alphaPane1Prev = stabilizedSame[0]!.items.find((i) => i.agent.terminalId === "hc:t1")!;
    const alphaPane1Next = stabilizedPartial[0]!.items.find((i) => i.agent.terminalId === "hc:t1")!;
    const alphaPane2Prev = stabilizedSame[0]!.items.find((i) => i.agent.terminalId === "hc:t2")!;
    const alphaPane2Next = stabilizedPartial[0]!.items.find((i) => i.agent.terminalId === "hc:t2")!;
    expect(alphaPane1Next).toBe(alphaPane1Prev);
    expect(alphaPane2Next).not.toBe(alphaPane2Prev);
    expect(alphaPane2Next.agent.status).toBe("blocked");

    // Nested OverviewAgent field change (cache.anchorAt) is never swallowed.
    const withCache1 = stabilizeSections(
      EMPTY_SECTIONS,
      groupedSections(
        makeWorkspaces({
          a1: { cache: { provider: "anthropic", anchorAt: "2026-11-12T11:58:00.000Z", ttlSec: 300, ttlKnown: true } },
        }),
        "all",
        "",
      ),
    );
    const withCache2 = stabilizeSections(
      withCache1,
      groupedSections(
        makeWorkspaces({
          a1: { cache: { provider: "anthropic", anchorAt: "2026-11-12T11:59:00.000Z", ttlSec: 300, ttlKnown: true } },
        }),
        "all",
        "",
      ),
    );
    expect(withCache2[0]).not.toBe(withCache1[0]);
    expect(withCache2[1]).toBe(withCache1[1]);
    expect(withCache2[0]!.items[0]!.agent.cache?.anchorAt).toBe("2026-11-12T11:59:00.000Z");

    // Empty stabilization returns canonical EMPTY_SECTIONS reference.
    const emptied = stabilizeSections(withCache2, []);
    expect(emptied).toBe(EMPTY_SECTIONS);
    expect(stabilizeSections(emptied, [])).toBe(EMPTY_SECTIONS);
  });
});

function TrackedOverview({
  Screen,
  screenProps,
  onRender,
}: {
  Screen: React.ComponentType<Record<string, unknown>>;
  screenProps: Record<string, unknown>;
  onRender: () => void;
}) {
  onRender();
  return React.createElement(Screen, screenProps);
}

describe("MuxOverviewScreen memo stability across polls (Issue #154 Sub-item 1)", () => {
  async function mountOverview() {
    const overviewPath = "../client/overview.js";
    const wsPath = "../client/ui/workspace-section.js";
    const rowPath = "../client/ui/pane-row.js";
    const [{ MuxOverviewScreen }, { WorkspaceSection }, { PaneRow, PaneRowContent }] = await Promise.all([
      import(overviewPath) as Promise<{ MuxOverviewScreen: React.ComponentType<Record<string, unknown>> }>,
      import(wsPath) as Promise<{ WorkspaceSection: unknown }>,
      import(rowPath) as Promise<{ PaneRow: unknown; PaneRowContent: unknown }>,
    ]);

    const sectionSpy = spyMemoComponent<{ section: PaneSection; skewMs: number }>(
      WorkspaceSection,
      (props) => props.section.title ?? props.section.workspace.id,
    );
    const rowSpy = spyMemoComponent<{ item: FlatAgent; skewMs: number }>(
      PaneRow,
      (props) => props.item.agent.terminalId,
    );
    const contentSpy = spyMemoComponent<{ item: FlatAgent; skewMs: number }>(
      PaneRowContent,
      (props) => props.item.agent.terminalId,
    );
    activeSpies.push(sectionSpy, rowSpy, contentSpy);

    let rootRenderCount = 0;
    const rootProps = {
      theme: THEME,
      layout: { compact: false },
      navigation: stableNavigation,
    };
    const onRender = () => {
      rootRenderCount++;
    };

    const render = () => {
      const el = React.createElement(TrackedOverview, {
        Screen: MuxOverviewScreen,
        screenProps: rootProps,
        onRender,
      });
      if (!mountedTree) {
        mountedTree = renderTree(el);
      } else {
        mountedTree.rerender(el);
      }
    };

    const flatListProps = () => findHost(mountedTree!.root, "FlatList").props as Record<string, unknown>;

    return {
      render,
      rootRenderCount: () => rootRenderCount,
      flatListProps,
      sectionSpy,
      rowSpy,
      contentSpy,
    };
  }

  function setPoll(opts: {
    dataUpdatedAt: number;
    rawSkewMs: number;
    workspaces: OverviewWorkspace[];
  }) {
    mockOverviewState = {
      query: {
        data: {
          connection: { status: "connected", version: "0.1.0", autoStarted: false },
          serverNow: new Date(opts.dataUpdatedAt + opts.rawSkewMs).toISOString(),
          piEnabled: true,
          chatError: null,
          workspaces: opts.workspaces,
        },
        error: null,
        dataUpdatedAt: opts.dataUpdatedAt,
      },
      refresh: stableRefresh,
      refreshing: false,
    };
  }

  it("skips WorkspaceSection and PaneRow re-renders on unchanged polls with skew jitter, and updates when skew drifts past the dead band", async () => {
    const { render, rootRenderCount, flatListProps, sectionSpy, rowSpy, contentSpy } = await mountOverview();

    // Initial poll: skew = +5000 ms.
    setPoll({ dataUpdatedAt: BASE_TIME, rawSkewMs: 5000, workspaces: makeWorkspaces() });
    render();

    expect(sectionSpy.keys()).toEqual(["alpha", "beta"]);
    expect(rowSpy.keys()).toEqual(["hc:t1", "hc:t2", "tmux:t3"]);
    expect(contentSpy.keys()).toEqual(["hc:t1", "hc:t2", "tmux:t3"]);

    const initialListProps = flatListProps();
    expect(sectionSpy.lastProps("alpha")?.skewMs).toBe(5000);
    expect(sectionSpy.lastProps("beta")?.skewMs).toBe(5000);
    expect(PaneSheetStub).toHaveBeenLastCalledWith(expect.objectContaining({ skewMs: 5000 }));

    // Poll 2 (+10 s): fresh cloned workspaces with identical data, +37 ms jitter (raw skew 5037 ms).
    setPoll({ dataUpdatedAt: BASE_TIME + 10_000, rawSkewMs: 5037, workspaces: makeWorkspaces() });
    render();

    // Poll 3 (+20 s): fresh cloned workspaces with identical data, -480 ms jitter (raw skew 4520 ms).
    setPoll({ dataUpdatedAt: BASE_TIME + 20_000, rawSkewMs: 4520, workspaces: makeWorkspaces() });
    render();

    expect(rootRenderCount()).toBe(3);
    for (const key of sectionSpy.keys()) expect(sectionSpy.count(key)).toBe(1);
    for (const key of rowSpy.keys()) expect(rowSpy.count(key)).toBe(1);
    for (const key of contentSpy.keys()) expect(contentSpy.count(key)).toBe(1);

    const afterJitterListProps = flatListProps();
    expect(afterJitterListProps.data).toBe(initialListProps.data);
    expect(afterJitterListProps.renderItem).toBe(initialListProps.renderItem);

    // Poll 4 (+30 s): clock steps by +1500 ms (raw skew 6500 ms > 5000 + 1000) -> updates skewMs and re-renders.
    setPoll({ dataUpdatedAt: BASE_TIME + 30_000, rawSkewMs: 6500, workspaces: makeWorkspaces() });
    render();

    for (const key of sectionSpy.keys()) {
      expect(sectionSpy.count(key)).toBe(2);
      expect(sectionSpy.lastProps(key)?.skewMs).toBe(6500);
    }
    for (const key of rowSpy.keys()) {
      expect(rowSpy.count(key)).toBe(2);
      expect(rowSpy.lastProps(key)?.skewMs).toBe(6500);
    }
    expect(PaneSheetStub).toHaveBeenLastCalledWith(expect.objectContaining({ skewMs: 6500 }));

    // Poll 5 (+40 s): ±30 ms jitter around the new 6500 ms baseline -> zero additional re-renders.
    setPoll({ dataUpdatedAt: BASE_TIME + 40_000, rawSkewMs: 6470, workspaces: makeWorkspaces() });
    render();

    for (const key of sectionSpy.keys()) expect(sectionSpy.count(key)).toBe(2);
    for (const key of rowSpy.keys()) expect(rowSpy.count(key)).toBe(2);
  });

  it("re-renders only the affected section and changed PaneRow on a partial poll update", async () => {
    const { render, sectionSpy, rowSpy } = await mountOverview();

    setPoll({ dataUpdatedAt: BASE_TIME, rawSkewMs: 120, workspaces: makeWorkspaces() });
    render();

    expect(sectionSpy.count("alpha")).toBe(1);
    expect(sectionSpy.count("beta")).toBe(1);
    expect(rowSpy.count("hc:t1")).toBe(1);
    expect(rowSpy.count("hc:t2")).toBe(1);
    expect(rowSpy.count("tmux:t3")).toBe(1);

    // Poll 2: only hc:t2 title changes (order stays identical so `first` stays unchanged) + 25 ms skew jitter.
    setPoll({
      dataUpdatedAt: BASE_TIME + 10_000,
      rawSkewMs: 145,
      workspaces: makeWorkspaces({ a2: { title: "Alpha 2 updated" } }),
    });
    render();

    expect(sectionSpy.count("alpha")).toBe(2);
    expect(sectionSpy.count("beta")).toBe(1); // untouched section skipped!
    expect(rowSpy.count("hc:t1")).toBe(1); // untouched sibling row skipped!
    expect(rowSpy.count("hc:t2")).toBe(2); // changed row updated!
    expect(rowSpy.count("tmux:t3")).toBe(1);
  });

  it("keeps sections and rows memoized across 10 s polls under activity grouping when no pane changes bucket", async () => {
    const { render, flatListProps, sectionSpy, rowSpy } = await mountOverview();

    setPoll({ dataUpdatedAt: BASE_TIME, rawSkewMs: 0, workspaces: makeWorkspaces() });
    render();

    // Switch grouping to activity via SortSheet's onChange callback.
    const lastSortProps = SortSheetStub.mock.calls.at(-1)?.[0] as { onChange: (sort: OverviewSort) => void };
    sectionSpy.reset();
    rowSpy.reset();
    act(() => {
      lastSortProps.onChange({ by: "activity", dir: "desc" });
    });

    const activitySectionKeys = sectionSpy.keys();
    const activityRowKeys = rowSpy.keys();
    expect(activitySectionKeys).toHaveLength(1); // all 3 panes are in "Active now"
    expect(activityRowKeys).toHaveLength(3);

    const sectionKey = activitySectionKeys[0]!;
    const sectionRenderCountBefore = sectionSpy.count(sectionKey);
    const rowRenderCountsBefore = activityRowKeys.map((k) => rowSpy.count(k));
    const listPropsBefore = flatListProps();

    // Next 10 s poll: serverNow advances 10 s (so referenceNowMs advances) with +18 ms skew jitter; all panes remain "Active now".
    setPoll({ dataUpdatedAt: BASE_TIME + 10_000, rawSkewMs: 18, workspaces: makeWorkspaces() });
    render();

    expect(sectionSpy.count(sectionKey)).toBe(sectionRenderCountBefore);
    expect(activityRowKeys.map((k) => rowSpy.count(k))).toEqual(rowRenderCountsBefore);
    const listPropsAfter = flatListProps();
    expect(listPropsAfter.data).toBe(listPropsBefore.data);
    expect(listPropsAfter.renderItem).toBe(listPropsBefore.renderItem);
  });

  it("updates the stabilized section reference when section.newTarget changes", () => {
    const base = groupedSections(makeWorkspaces(), "all", "", "all", "all", { by: "project", dir: "asc" });
    const same = stabilizeSections(base, groupedSections(makeWorkspaces(), "all", "", "all", "all", { by: "project", dir: "asc" }));
    expect(same).toBe(base);

    const changedTarget = base.map((sec, idx) =>
      idx === 0
        ? { ...sec, newTarget: { kind: "folder" as const, folder: "/repo/alpha-moved", workspaceIds: [sec.workspace.id] } }
        : sec,
    );
    const next = stabilizeSections(base, changedTarget);
    expect(next).not.toBe(base);
    expect(next[0]).not.toBe(base[0]);
    expect(next[0]!.newTarget).toEqual({ kind: "folder", folder: "/repo/alpha-moved", workspaceIds: [base[0]!.workspace.id] });
    expect(next[1]).toBe(base[1]);
  });

  it("causes zero WorkspaceSection and PaneRow re-renders on pushed subscription snapshots with unchanged rows and advancing serverNow (#194 P2)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    const queryClient = new QueryClient();
    let emitSnapshot: ((snapshot: MuxOverview) => void) | null = null;
    const unregister = registerOverviewSubscriber((_input, onEvent) => {
      emitSnapshot = onEvent;
      return Object.assign(() => {}, {
        ready: Promise.resolve(),
        release: async () => {},
      });
    });
    const releaseSub = acquireOverviewSubscription(queryClient);

    try {
      const { render, rootRenderCount, sectionSpy, rowSpy, contentSpy } = await mountOverview();

      const syncFromCache = () => {
        const state = queryClient.getQueryState<MuxOverview>(OVERVIEW_QUERY_KEY);
        mockOverviewState = {
          query: {
            data: state?.data as unknown as Record<string, unknown> | undefined,
            error: null,
            dataUpdatedAt: state?.dataUpdatedAt ?? 0,
          },
          refresh: stableRefresh,
          refreshing: false,
        };
        render();
      };

      const pushSnapshot = (offsetMs: number, rawSkewMs: number, workspaces: OverviewWorkspace[]) => {
        vi.setSystemTime(BASE_TIME + offsetMs);
        const snap = muxOverviewOutputSchema.parse({
          piEnabled: true,
          connection: { status: "connected", version: "0.21.1" },
          serverNow: new Date(BASE_TIME + offsetMs + rawSkewMs).toISOString(),
          workspaces,
          chatError: null,
        });
        emitSnapshot!(snap);
        syncFromCache();
      };

      // Initial pushed snapshot.
      pushSnapshot(0, 200, makeWorkspaces());
      expect(sectionSpy.keys()).toEqual(["alpha", "beta"]);
      expect(rowSpy.keys()).toEqual(["hc:t1", "hc:t2", "tmux:t3"]);

      // Rapid pushed snapshots with identical rows and advancing serverNow (+small jitter): zero section/row re-renders!
      pushSnapshot(500, 240, makeWorkspaces());
      pushSnapshot(2_000, 180, makeWorkspaces());
      pushSnapshot(5_000, 215, makeWorkspaces());

      expect(rootRenderCount()).toBe(4);
      for (const key of sectionSpy.keys()) expect(sectionSpy.count(key)).toBe(1);
      for (const key of rowSpy.keys()) expect(rowSpy.count(key)).toBe(1);
      for (const key of contentSpy.keys()) expect(contentSpy.count(key)).toBe(1);

      // Pushed snapshot where only beta's pane updates status: only beta section and tmux:t3 re-render.
      pushSnapshot(6_000, 220, makeWorkspaces({ b1: { status: "working" } }));
      expect(sectionSpy.count("alpha")).toBe(1);
      expect(sectionSpy.count("beta")).toBe(2);
      expect(rowSpy.count("hc:t1")).toBe(1);
      expect(rowSpy.count("hc:t2")).toBe(1);
      expect(rowSpy.count("tmux:t3")).toBe(2);
    } finally {
      releaseSub();
      unregister();
      queryClient.clear();
      vi.useRealTimers();
    }
  });

  it("advances activity recency buckets on idle 60s foreground ticks without server pushes while keeping non-activity sorts tick-free (#251)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    mockTickValue = 0;
    useTickSpy.mockClear();

    try {
      const { render, flatListProps } = await mountOverview();
      // Pane a1 had activity 14 minutes ago (just inside "Active now" < 15m); a2 had activity 2 minutes ago.
      setPoll({
        dataUpdatedAt: BASE_TIME,
        rawSkewMs: 0,
        workspaces: makeWorkspaces({
          a1: { lastActivityAt: new Date(BASE_TIME - 14 * 60_000).toISOString() },
          a2: { lastActivityAt: new Date(BASE_TIME - 2 * 60_000).toISOString() },
          b1: { lastActivityAt: new Date(BASE_TIME - 2 * 60_000).toISOString() },
        }),
      });
      render();
      // Default `project` sort MUST NOT mount the 60s screen-level ActivityBucketClock (only leaf PaneRow 15s clocks run).
      expect(useTickSpy).not.toHaveBeenCalledWith(60_000);

      // Switch grouping to `activity`: mounts ActivityBucketClock (60s foreground tick); all 3 panes start in "Active now".
      const lastSortProps = SortSheetStub.mock.calls.at(-1)?.[0] as { onChange: (sort: OverviewSort) => void };
      act(() => {
        lastSortProps.onChange({ by: "activity", dir: "desc" });
      });
      expect(useTickSpy).toHaveBeenCalledWith(60_000);
      const initialSections = flatListProps().data as readonly PaneSection[];
      expect(initialSections.map((s) => s.title)).toEqual(["Active now"]);

      // Advance wall clock by 2 minutes and tick the 60s activity clock with ZERO new server snapshots (0 idle wire pushes).
      vi.setSystemTime(BASE_TIME + 2 * 60_000);
      mockTickValue = 2;
      render();

      // a1 is now 16 minutes old and MUST age out of "Active now" into "Last hour" without any server push!
      const sectionsAfterIdle = flatListProps().data as readonly PaneSection[];
      expect(sectionsAfterIdle.map((s) => s.title)).toEqual(["Active now", "Last hour"]);
      expect(sectionsAfterIdle[1]!.items.map((item) => item.agent.terminalId)).toEqual(["hc:t1"]);

      // Switching back to `project` unmounts ActivityBucketClock (zero further 60s screen-level ticks).
      useTickSpy.mockClear();
      const sortPropsAfter = SortSheetStub.mock.calls.at(-1)?.[0] as { onChange: (sort: OverviewSort) => void };
      act(() => {
        sortPropsAfter.onChange({ by: "project", dir: "asc" });
      });
      expect(useTickSpy).not.toHaveBeenCalledWith(60_000);
    } finally {
      mockTickValue = 0;
      vi.useRealTimers();
    }
  });
});
