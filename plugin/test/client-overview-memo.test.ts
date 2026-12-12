import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_SECTIONS,
  rawClockSkewMs,
  SKEW_DEADBAND_MS,
  stabilizeSections,
  stabilizeSkewMs,
} from "../client/ui/overview-stability.js";
import { groupedSections, type FlatAgent, type OverviewSort, type PaneSection } from "../client/view.js";
import { overviewAgentSchema, type OverviewAgent, type OverviewWorkspace } from "../shared/rpc.js";

/**
 * Memo-stability and skew dead-band test suite for Issue #154 (Sub-item 1):
 * mounts real `MuxOverviewScreen` -> `FlatList` -> `React.memo(WorkspaceSection)` -> `React.memo(PaneRow)` ->
 * `React.memo(PaneRowContent)` with per-instance hooks and shallow-prop memo bailout, proving that unchanged 10 s
 * polls with network/event-loop skew jitter do not re-render sections or rows, partial updates only re-render the
 * affected section and changed row, and clock drift exceeding the dead band updates `skewMs`.
 */

interface EffectSlot {
  deps: readonly unknown[] | undefined;
  effect: () => (() => void) | void;
  cleanup?: (() => void) | void;
}

interface ComponentInstance {
  type: unknown;
  props: Record<string, unknown>;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps: readonly unknown[]; value: unknown }>;
  effects: EffectSlot[];
  children: Map<string, ComponentInstance>;
  output: unknown;
  renderCount: number;
  unmounted: boolean;
}

let activeInstance: ComponentInstance | null = null;
let stateIdx = 0;
let refIdx = 0;
let memoIdx = 0;
let effectIdx = 0;
let pendingEffects: number[] = [];

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.is(a[k], b[k]));
}

interface ElementNode {
  type: unknown;
  key?: string | number | null;
  props?: Record<string, unknown>;
}

const MEMO_TYPE = Symbol.for("react.memo");
const FRAGMENT_TYPE = Symbol.for("react.fragment");

function isComponentType(type: unknown): boolean {
  if (typeof type === "function") return true;
  return Boolean(type && typeof type === "object" && (type as { $$typeof?: symbol }).$$typeof === MEMO_TYPE);
}

function renderComponentFn(type: unknown): (props: Record<string, unknown>) => unknown {
  if (typeof type === "function") return type as (props: Record<string, unknown>) => unknown;
  return (type as { type: (props: Record<string, unknown>) => unknown }).type;
}

function unmountInstance(inst: ComponentInstance): void {
  if (inst.unmounted) return;
  inst.unmounted = true;
  for (const child of inst.children.values()) unmountInstance(child);
  inst.children.clear();
  for (const slot of inst.effects) slot.cleanup?.();
  inst.effects = [];
}

function reconcileNode(node: unknown, parent: ComponentInstance, path: string, seen: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index++) {
      reconcileNode(node[index], parent, `${path}[${index}]`, seen);
    }
    return;
  }
  const el = node as ElementNode;
  if (!("type" in el)) return;
  const key = el.key != null ? `${path}:${String(el.key)}` : path;
  if (isComponentType(el.type)) {
    seen.add(key);
    const props = el.props ?? {};
    const existing = parent.children.get(key);
    if (existing && existing.type === el.type) {
      const isMemo = typeof el.type === "object" && (el.type as { $$typeof?: symbol }).$$typeof === MEMO_TYPE;
      if (isMemo && shallowEqual(existing.props, props)) return;
      existing.props = props;
      renderInstance(existing);
    } else {
      if (existing) unmountInstance(existing);
      const child: ComponentInstance = {
        type: el.type,
        props,
        states: [],
        refs: [],
        memos: [],
        effects: [],
        children: new Map(),
        output: null,
        renderCount: 0,
        unmounted: false,
      };
      parent.children.set(key, child);
      renderInstance(child);
    }
    return;
  }
  if (el.type === "FlatList" && el.props) {
    const data = (el.props.data ?? []) as readonly unknown[];
    const renderItem = el.props.renderItem as (info: { item: unknown; index: number }) => unknown;
    const keyExtractor = el.props.keyExtractor as ((item: unknown, index: number) => string) | undefined;
    if (el.props.ListHeaderComponent) {
      reconcileNode(el.props.ListHeaderComponent, parent, `${key}.header`, seen);
    }
    if (data.length === 0) {
      if (el.props.ListEmptyComponent) {
        reconcileNode(el.props.ListEmptyComponent, parent, `${key}.empty`, seen);
      }
    } else {
      for (let index = 0; index < data.length; index++) {
        const item = data[index];
        const cellKey = keyExtractor ? keyExtractor(item, index) : String(index);
        reconcileNode(renderItem({ item, index }), parent, `${key}.cell:${cellKey}`, seen);
      }
    }
    return;
  }
  if (el.type === FRAGMENT_TYPE || typeof el.type === "string") {
    if (el.props && "children" in el.props) {
      reconcileNode(el.props.children, parent, `${key}.c`, seen);
    }
  }
}

function renderInstance(inst: ComponentInstance): void {
  if (inst.unmounted) return;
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

  inst.renderCount++;
  const output = renderComponentFn(inst.type)(inst.props);
  inst.output = output;
  const toRun = pendingEffects;

  activeInstance = prevActive;
  stateIdx = prevState;
  refIdx = prevRef;
  memoIdx = prevMemo;
  effectIdx = prevEffect;
  pendingEffects = prevPending;

  const seen = new Set<string>();
  reconcileNode(output, inst, "r", seen);
  for (const [key, child] of inst.children) {
    if (!seen.has(key)) {
      unmountInstance(child);
      inst.children.delete(key);
    }
  }

  for (const idx of toRun) {
    const slot = inst.effects[idx]!;
    slot.cleanup?.();
    slot.cleanup = slot.effect();
  }
}

function findInstances(root: ComponentInstance, targetType: unknown, out: ComponentInstance[] = []): ComponentInstance[] {
  if (root.type === targetType) out.push(root);
  for (const child of root.children.values()) findInstances(child, targetType, out);
  return out;
}

function findFlatListProps(node: unknown): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findFlatListProps(child);
      if (found) return found;
    }
    return null;
  }
  const el = node as ElementNode;
  if (el.type === "FlatList" && el.props) return el.props;
  if (el.props && "children" in el.props) return findFlatListProps(el.props.children);
  return null;
}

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
const stableOpenAgent = { link: { isPending: false, error: null }, open: vi.fn() };
const stableOpenTerminal = { isPending: false, error: null, mutate: vi.fn() };
const stableImportMutation = { isPending: false, error: null, mutate: vi.fn() };
const stableToast = { show: vi.fn(), error: vi.fn() };
const stablePaseo = { workspaces: { open: vi.fn() } };
const stableNavigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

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
        const prev = inst.states[idx] as T;
        const value = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, value)) return;
        inst.states[idx] = value;
        renderInstance(inst);
      };
      return [inst.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const inst = activeInstance!;
      const idx = refIdx++;
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init };
      return inst.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = memoIdx++;
      const prev = inst.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => {
      const inst = activeInstance!;
      const idx = memoIdx++;
      const prev = inst.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.memos[idx] = { deps, value: fn };
        return fn;
      }
      return prev.value as T;
    },
    useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => {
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
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Pressable: "Pressable",
  RefreshControl: "RefreshControl",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => stablePaseo,
  useRpc: () => vi.fn(async () => ({})),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  FlatList: "FlatList",
  Icon: "Icon",
  ProviderIcon: undefined,
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  useToast: () => stableToast,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => stableImportMutation,
}));

vi.mock("../client/ui/hooks.js", () => ({
  useCopyText: () => stableCopyText,
  useInstallCompanion: () => stableInstallCompanion,
  useOpenAgent: () => stableOpenAgent,
  useOpenAgentInFlight: () => false,
  useOpenTerminal: () => stableOpenTerminal,
  useOverview: () => mockOverviewState,
  useRemoteHosts: () => mockRemoteHostsState,
  useTick: () => 0,
}));

const PaneSheetStub = vi.fn((_props: Record<string, unknown>) => null);
const ClosePaneSheetStub = vi.fn(() => null);
const NewSheetStub = vi.fn(() => null);
const BackendsSheetStub = vi.fn(() => null);
const SortSheetStub = vi.fn((_props: Record<string, unknown>) => null);

vi.mock("../client/ui/pane-sheet.js", () => ({
  PaneSheet: PaneSheetStub,
  ClosePaneSheet: ClosePaneSheetStub,
}));
vi.mock("../client/ui/new-sheet.js", () => ({ NewSheet: NewSheetStub }));
vi.mock("../client/ui/backends-sheet.js", () => ({ BackendsSheet: BackendsSheetStub }));
vi.mock("../client/ui/sort-sheet.js", () => ({ SortSheet: SortSheetStub }));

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

let mountedRoot: ComponentInstance | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  mountedRoot = null;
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
  if (mountedRoot) unmountInstance(mountedRoot);
  mountedRoot = null;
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

describe("MuxOverviewScreen memo stability across polls (Issue #154 Sub-item 1)", () => {
  async function mountOverview() {
    const overviewPath = "../client/overview.js";
    const wsPath = "../client/ui/workspace-section.js";
    const rowPath = "../client/ui/pane-row.js";
    const [{ MuxOverviewScreen }, { WorkspaceSection }, { PaneRow, PaneRowContent }] = await Promise.all([
      import(overviewPath) as Promise<{ MuxOverviewScreen: (props: Record<string, unknown>) => unknown }>,
      import(wsPath) as Promise<{ WorkspaceSection: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown } }>,
      import(rowPath) as Promise<{
        PaneRow: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
        PaneRowContent: { $$typeof?: symbol; type: (props: Record<string, unknown>) => unknown };
      }>,
    ]);

    const rootProps = {
      theme: THEME,
      layout: { compact: false },
      navigation: stableNavigation,
    };

    const root: ComponentInstance = {
      type: MuxOverviewScreen,
      props: rootProps,
      states: [],
      refs: [],
      memos: [],
      effects: [],
      children: new Map(),
      output: null,
      renderCount: 0,
      unmounted: false,
    };
    mountedRoot = root;
    return { root, WorkspaceSection, PaneRow, PaneRowContent };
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
    const { root, WorkspaceSection, PaneRow, PaneRowContent } = await mountOverview();

    // Initial poll: skew = +5000 ms.
    setPoll({ dataUpdatedAt: BASE_TIME, rawSkewMs: 5000, workspaces: makeWorkspaces() });
    renderInstance(root);

    const sections = findInstances(root, WorkspaceSection);
    const rows = findInstances(root, PaneRow);
    const contents = findInstances(root, PaneRowContent);
    expect(sections).toHaveLength(2);
    expect(rows).toHaveLength(3);
    expect(contents).toHaveLength(3);

    const initialListProps = findFlatListProps(root.output)!;
    expect(sections[0]!.props.skewMs).toBe(5000);
    expect(sections[1]!.props.skewMs).toBe(5000);
    expect(PaneSheetStub).toHaveBeenLastCalledWith(expect.objectContaining({ skewMs: 5000 }));

    // Poll 2 (+10 s): fresh cloned workspaces with identical data, +37 ms jitter (raw skew 5037 ms).
    setPoll({ dataUpdatedAt: BASE_TIME + 10_000, rawSkewMs: 5037, workspaces: makeWorkspaces() });
    renderInstance(root);

    // Poll 3 (+20 s): fresh cloned workspaces with identical data, -480 ms jitter (raw skew 4520 ms).
    setPoll({ dataUpdatedAt: BASE_TIME + 20_000, rawSkewMs: 4520, workspaces: makeWorkspaces() });
    renderInstance(root);

    expect(root.renderCount).toBe(3);
    for (const sec of sections) expect(sec.renderCount).toBe(1);
    for (const row of rows) expect(row.renderCount).toBe(1);
    for (const content of contents) expect(content.renderCount).toBe(1);

    const afterJitterListProps = findFlatListProps(root.output)!;
    expect(afterJitterListProps.data).toBe(initialListProps.data);
    expect(afterJitterListProps.renderItem).toBe(initialListProps.renderItem);

    // Poll 4 (+30 s): clock steps by +1500 ms (raw skew 6500 ms > 5000 + 1000) -> updates skewMs and re-renders.
    setPoll({ dataUpdatedAt: BASE_TIME + 30_000, rawSkewMs: 6500, workspaces: makeWorkspaces() });
    renderInstance(root);

    for (const sec of sections) {
      expect(sec.renderCount).toBe(2);
      expect(sec.props.skewMs).toBe(6500);
    }
    for (const row of rows) {
      expect(row.renderCount).toBe(2);
      expect(row.props.skewMs).toBe(6500);
    }
    expect(PaneSheetStub).toHaveBeenLastCalledWith(expect.objectContaining({ skewMs: 6500 }));

    // Poll 5 (+40 s): ±30 ms jitter around the new 6500 ms baseline -> zero additional re-renders.
    setPoll({ dataUpdatedAt: BASE_TIME + 40_000, rawSkewMs: 6470, workspaces: makeWorkspaces() });
    renderInstance(root);

    for (const sec of sections) expect(sec.renderCount).toBe(2);
    for (const row of rows) expect(row.renderCount).toBe(2);
  });

  it("re-renders only the affected section and changed PaneRow on a partial poll update", async () => {
    const { root, WorkspaceSection, PaneRow } = await mountOverview();

    setPoll({ dataUpdatedAt: BASE_TIME, rawSkewMs: 120, workspaces: makeWorkspaces() });
    renderInstance(root);

    const sections = findInstances(root, WorkspaceSection);
    const alphaSection = sections.find((s) => (s.props.section as PaneSection).title === "alpha")!;
    const betaSection = sections.find((s) => (s.props.section as PaneSection).title === "beta")!;
    const rows = findInstances(root, PaneRow);
    const alphaRow1 = rows.find((r) => (r.props.item as FlatAgent).agent.terminalId === "hc:t1")!;
    const alphaRow2 = rows.find((r) => (r.props.item as FlatAgent).agent.terminalId === "hc:t2")!;
    const betaRow = rows.find((r) => (r.props.item as FlatAgent).agent.terminalId === "tmux:t3")!;

    // Poll 2: only hc:t2 title changes (order stays identical so `first` stays unchanged) + 25 ms skew jitter.
    setPoll({
      dataUpdatedAt: BASE_TIME + 10_000,
      rawSkewMs: 145,
      workspaces: makeWorkspaces({ a2: { title: "Alpha 2 updated" } }),
    });
    renderInstance(root);

    expect(alphaSection.renderCount).toBe(2);
    expect(betaSection.renderCount).toBe(1); // untouched section skipped!
    expect(alphaRow1.renderCount).toBe(1); // untouched sibling row skipped!
    expect(alphaRow2.renderCount).toBe(2); // changed row updated!
    expect(betaRow.renderCount).toBe(1);
  });

  it("keeps sections and rows memoized across 10 s polls under activity grouping when no pane changes bucket", async () => {
    const { root, WorkspaceSection, PaneRow } = await mountOverview();

    setPoll({ dataUpdatedAt: BASE_TIME, rawSkewMs: 0, workspaces: makeWorkspaces() });
    renderInstance(root);

    // Switch grouping to activity via SortSheet's onChange callback.
    const lastSortProps = SortSheetStub.mock.calls.at(-1)?.[0] as { onChange: (sort: OverviewSort) => void };
    lastSortProps.onChange({ by: "activity", dir: "desc" });

    const sectionsAfterSort = findInstances(root, WorkspaceSection);
    const rowsAfterSort = findInstances(root, PaneRow);
    expect(sectionsAfterSort).toHaveLength(1); // all 3 panes are in "Active now"
    expect(rowsAfterSort).toHaveLength(3);

    const sectionRenderCountBefore = sectionsAfterSort[0]!.renderCount;
    const rowRenderCountsBefore = rowsAfterSort.map((r) => r.renderCount);
    const listPropsBefore = findFlatListProps(root.output)!;

    // Next 10 s poll: serverNow advances 10 s (so referenceNowMs advances) with +18 ms skew jitter; all panes remain "Active now".
    setPoll({ dataUpdatedAt: BASE_TIME + 10_000, rawSkewMs: 18, workspaces: makeWorkspaces() });
    renderInstance(root);

    expect(sectionsAfterSort[0]!.renderCount).toBe(sectionRenderCountBefore);
    expect(rowsAfterSort.map((r) => r.renderCount)).toEqual(rowRenderCountsBefore);
    const listPropsAfter = findFlatListProps(root.output)!;
    expect(listPropsAfter.data).toBe(listPropsBefore.data);
    expect(listPropsAfter.renderItem).toBe(listPropsBefore.renderItem);
  });
});
