import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteHostConnectionStatus } from "../client/helpers.js";
import { rowActions, type RemoteHostTargetState } from "../client/helpers-row-actions.js";
import { resetOverviewState } from "../client/overview-state.js";
import { ACTION_JUMP_NEXT_BLOCKED } from "../client/shortcuts.js";
import { paneSections } from "../client/view-sections.js";
import { overviewAgentSchema, type CompanionStatus, type OverviewAgent, type OverviewWorkspace } from "../shared/rpc.js";
import { boundChats } from "./remote-fixtures.js";

type TestRemoteMachineStatus =
  | { readonly kind: "ready"; readonly serverId: string; readonly hostLabel: string; readonly target: RemoteHostTargetState & { readonly serverId: string } }
  | { readonly kind: "loading"; readonly serverId: string; readonly hostLabel: string }
  | { readonly kind: "offline"; readonly serverId: string; readonly hostLabel: string; readonly connectionStatus: RemoteHostConnectionStatus }
  | { readonly kind: "missing-plugin"; readonly serverId: string; readonly hostLabel: string }
  | { readonly kind: "no-backend"; readonly serverId: string; readonly hostLabel: string; readonly reason: string | null }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unmatched" }
  | { readonly kind: "query-error"; readonly serverId: string; readonly hostLabel: string; readonly error: string };

interface TestRemoteHostsState {
  readonly supported: boolean;
  readonly currentServerId: string | null;
  readonly byMachine: ReadonlyMap<string, TestRemoteMachineStatus>;
  readonly refreshRemote: (serverId?: string) => void;
  readonly markMissingPlugin: (serverId: string) => void;
  readonly recordOptimisticBind: (serverId: string, localTerminalId: string, remoteAgentId: string, harness: string) => void;
  readonly availableHosts?: readonly { readonly serverId: string; readonly label: string; readonly status: RemoteHostConnectionStatus }[];
  readonly aliases?: Readonly<Record<string, string>>;
  readonly canEditAliases?: boolean;
  readonly savingAliases?: boolean;
  readonly aliasSaveError?: string | null;
  readonly setAlias?: (machine: string, serverId: string) => Promise<boolean>;
  readonly removeAlias?: (machine: string) => Promise<boolean>;
}

let mockOverviewState: {
  query: { data?: Record<string, unknown>; error?: unknown; dataUpdatedAt: number };
  refresh: () => void;
  refreshing: boolean;
};

let mockInstallCompanion: { isPending: boolean; mutate: ReturnType<typeof vi.fn> };
const mockSessionHooksStatus: { data?: Record<string, unknown>; error?: unknown } = { data: undefined, error: null };
let mockRemoteHostsState: TestRemoteHostsState;
const mockCopyText = vi.fn();
const mockDisableUsageGuardRpc = vi.fn<(input: unknown) => Promise<unknown>>();
const mockInvalidateQueries = vi.fn<(filters?: unknown) => Promise<void>>();
const useRemoteHostsSpy = vi.fn(
  (_workspaces: unknown, _currentServerId?: string | null, _hostFilter?: string, _backendFilter?: string) => mockRemoteHostsState,
);

type EffectEntry = { deps: readonly unknown[] | undefined; effect: () => void };

let stateSlots: unknown[] = [];
let stateCursor = 0;
let refSlots: Array<{ current: unknown }> = [];
let refCursor = 0;
let effectSlots: EffectEntry[] = [];
let effectCursor = 0;
let pendingEffects: number[] = [];

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function resetHooks(): void {
  stateSlots = [];
  stateCursor = 0;
  refSlots = [];
  refCursor = 0;
  effectSlots = [];
  effectCursor = 0;
  pendingEffects = [];
}

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        stateSlots[idx] = typeof next === "function" ? (next as (prev: T) => T)(stateSlots[idx] as T) : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const idx = refCursor++;
      if (!(idx in refSlots)) refSlots[idx] = { current: init };
      return refSlots[idx] as { current: T };
    },
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
    useEffect: (effect: () => void, deps?: readonly unknown[]) => {
      const idx = effectCursor++;
      const prev = effectSlots[idx];
      if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
        effectSlots[idx] = { deps, effect };
        pendingEffects.push(idx);
      }
    },
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "web", select: <T,>(spec: { web?: T; default?: T }) => spec.web ?? spec.default },
  Pressable: "Pressable",
  RefreshControl: "RefreshControl",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => mockDisableUsageGuardRpc,
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  FlatList: "FlatList",
  Icon: "Icon",
  Loading: "Loading",
  Shortcut: "Shortcut",
  TextInput: "TextInput",
}));

const useTickSpy = vi.fn(() => 0);
const openAgentSpy = vi.fn();
const useOpenAgentSpy = vi.fn((_navigation?: unknown, _onChanged?: unknown, _remoteHosts?: unknown) => ({
  open: openAgentSpy,
  link: { isPending: false, error: null },
}));

vi.mock("../client/ui/hooks.js", () => ({
  useCopyText: () => mockCopyText,
  useInstallCompanion: () => mockInstallCompanion,
  useOpenAgent: (navigation?: unknown, onChanged?: unknown, remoteHosts?: unknown) =>
    useOpenAgentSpy(navigation, onChanged, remoteHosts),
  useOverview: () => mockOverviewState,
  useRemoteHosts: (workspaces: unknown, currentServerId?: string | null, hostFilter?: string, backendFilter?: string) =>
    useRemoteHostsSpy(workspaces, currentServerId, hostFilter, backendFilter),
  useSessionHooksStatus: () => mockSessionHooksStatus,
  useTick: useTickSpy,
}));

const mockStyles = new Proxy<Record<string, Record<string, unknown>>>(
  {},
  { get: (target, key) => (typeof key === "string" ? (target[key] ??= { __styleKey: key }) : undefined) },
);

vi.mock("../client/ui/styles.js", () => ({
  SPACE: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
  toneColor: (_theme: unknown, tone: string) => tone,
  useStyles: () => mockStyles,
}));

const AgentGroupBadge = () => null;
const BackendIcon = () => null;
const Badge = () => null;
const Banner = () => null;
const Button = () => null;
const Chip = () => null;
const GroupByIcon = () => null;
const HostBadge = () => null;
const HostIcon = () => null;
const IconButton = () => null;
const RowButton = () => null;
const SearchIcon = () => null;
const SortDirectionIcon = () => null;
const SortIcon = () => null;
const StatusIcon = () => null;
const StatusSectionIcon = () => null;
const PaneRow = () => null;
const WorkspaceSection = () => null;
const PaneSheet = () => null;
const NewSheet = () => null;
const BackendsSheet = () => null;
const HooksSheet = () => null;
const FilterSheet = () => null;
const SortSheet = () => null;
const RefreshButton = () => null;

vi.mock("../client/ui/primitives.js", () => ({ AgentGroupBadge, BackendIcon, Badge, Banner, Button, Chip, GroupByIcon, HostBadge, HostIcon, IconButton, RowButton, SearchIcon, SortDirectionIcon, SortIcon, StatusIcon, StatusSectionIcon }));
vi.mock("../client/ui/refresh-button.js", () => ({ RefreshButton }));
vi.mock("../client/ui/pane-row.js", () => ({ PaneRow }));
vi.mock("../client/ui/workspace-section.js", () => ({ WorkspaceSection }));
vi.mock("../client/ui/pane-sheet.js", () => ({ PaneSheet }));
vi.mock("../client/ui/new-sheet.js", () => ({ NewSheet }));
vi.mock("../client/ui/backends-sheet.js", () => ({ BackendsSheet }));
vi.mock("../client/ui/hooks-sheet.js", () => ({ HooksSheet }));
vi.mock("../client/ui/filter-sheet.js", () => ({ FilterSheet }));
vi.mock("../client/ui/sort-sheet.js", () => ({ SortSheet }));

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
    if (el.type === "FlatList" && el.props) collectElements(flatListContent(el.props), predicate, out);
    if (typeof el.type === "function" && (el.type.name === "UsageGuardBanner" || el.type.name === "UsageGuardBannerView") && el.props) {
      collectElements((el.type as (props: Record<string, unknown>) => unknown)(el.props), predicate, out);
    }
    const memoInner =
      el.type && typeof el.type === "object" && "type" in el.type
        ? (el.type as { type?: unknown }).type
        : null;
    if (typeof memoInner === "function" && memoInner.name === "OverviewStatusBadge" && el.props) {
      collectElements((memoInner as (props: Record<string, unknown>) => unknown)(el.props), predicate, out);
    }
  }
  return out;
}

/** What the (mocked) FlatList would mount: its header, then every cell from `renderItem` (or the empty state), then its footer. */
function flatListContent(props: Record<string, unknown>): unknown[] {
  const data = (props.data ?? []) as readonly unknown[];
  const renderItem = props.renderItem as (info: { item: unknown; index: number }) => unknown;
  return [
    props.ListHeaderComponent,
    ...(data.length === 0 ? [props.ListEmptyComponent] : data.map((item, index) => renderItem({ item, index }))),
    props.ListFooterComponent,
  ];
}

function overviewList(tree: unknown): ElementNode {
  const lists = collectElements(tree, (el) => el.type === "FlatList");
  expect(lists).toHaveLength(1);
  return lists[0]!;
}

function piAgent(id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: id,
    paneId: id,
    name: null,
    title: "Pi session",
    kind: "pi",
    harness: "Pi",
    provider: "mux-pi",
    status: "idle",
    cwd: "/repo",
    paseoAgentId: null,
    attachCommand: "hc attach t1",
    attach: null,
    inputReady: true,
    canRestart: true,
    paneNumber: 1,
    ...extra,
  });
}

function workspaceWith(agents: OverviewAgent[]): OverviewWorkspace[] {
  return [
    {
      workspaceId: "hc:ws:1",
      number: 1,
      label: "main",
      focused: true,
      cwd: "/repo",
      status: "idle",
      tabs: [{ tabId: "hc:tab:1", number: 1, label: "t1", focused: true, status: "idle", agents }],
    },
  ];
}

const theme = {
  colors: {
    foreground: "#fff",
    foregroundMuted: "#999",
    accent: "#09f",
    accentForeground: "#fff",
    statusWarning: "#fa0",
    statusDanger: "#f33",
    statusSuccess: "#0c6",
  },
};

async function renderOverview(
  data: Record<string, unknown> | undefined,
  error?: unknown,
  opts: {
    dataUpdatedAt?: number;
    refresh?: () => void;
    refreshing?: boolean;
    compact?: boolean;
    host?: { id: string; label: string };
    params?: Record<string, string>;
    navigation?: Record<string, unknown> | null;
  } = {},
) {
  stateCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  pendingEffects = [];
  mockOverviewState = {
    query: { data, error, dataUpdatedAt: opts.dataUpdatedAt ?? Date.now() },
    refresh: opts.refresh ?? (() => {}),
    refreshing: opts.refreshing ?? false,
  };
  // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves overview.tsx at runtime.
  const modPath = "../client/overview.js";
  const { MuxOverviewScreen } = (await import(modPath)) as {
    MuxOverviewScreen: (props: Record<string, unknown>) => unknown;
  };
  const tree = MuxOverviewScreen({
    ...("host" in opts ? { host: opts.host } : {}),
    ...("params" in opts ? { params: opts.params } : {}),
    theme,
    layout: { compact: opts.compact ?? false },
    navigation: "navigation" in opts ? opts.navigation : {},
  });
  for (const idx of pendingEffects) effectSlots[idx]!.effect();
  return tree;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHooks();
  resetOverviewState();
  mockInstallCompanion = { isPending: false, mutate: vi.fn() };
  mockRemoteHostsState = {
    supported: false,
    currentServerId: null,
    byMachine: new Map(),
    refreshRemote: vi.fn(),
    markMissingPlugin: vi.fn(),
    recordOptimisticBind: vi.fn(),
  };
});

describe("MuxOverviewScreen banners", () => {
  it("keeps the read-only (missing) companion notice off the overview, leaving it to rows and pane sheets", async () => {
    for (const inputReady of [true, false, null]) {
      const tree = await renderOverview({
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        companion: { state: "missing", path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" },
        chatError: null,
        workspaces: workspaceWith([piAgent("hc:t1", { inputReady })]),
      });

      expect(collectElements(tree, (el) => el.type === Banner)).toEqual([]);
      const sheets = collectElements(tree, (el) => el.type === PaneSheet);
      expect(sheets).toHaveLength(1);
      expect(sheets[0]!.props?.companion).toBeTruthy();
      const sections = collectElements(tree, (el) => el.type === WorkspaceSection);
      expect(sections[0]!.props?.canEnablePiInput).toBe(true);
    }
  });

  it("shows outdated, foreign and unknown companion notices on the overview unless a row offers Enable input", async () => {
    const path = "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts";
    const cases: Array<{ companion: CompanionStatus; title: string; agents: OverviewAgent[]; banner: boolean }> = [
      { companion: { state: "outdated", path }, title: "The Pi input companion is outdated", agents: [piAgent("hc:t1", { inputReady: true })], banner: true },
      { companion: { state: "outdated", path }, title: "The Pi input companion is outdated", agents: [], banner: true },
      { companion: { state: "outdated", path }, title: "The Pi input companion is outdated", agents: [piAgent("hc:t1", { inputReady: false })], banner: false },
      { companion: { state: "foreign", path }, title: "Another file is in the companion's place", agents: [piAgent("hc:t1", { inputReady: null })], banner: true },
      { companion: { state: "foreign", path }, title: "Another file is in the companion's place", agents: [piAgent("hc:t1", { inputReady: false })], banner: false },
      // No action, so no row offers Enable input: the overview banner is the only place it shows.
      { companion: { state: "unknown" }, title: "Couldn't check the Pi input companion", agents: [piAgent("hc:t1", { inputReady: false })], banner: true },
    ];

    for (const { companion, title, agents, banner } of cases) {
      const tree = await renderOverview({
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        companion,
        chatError: null,
        workspaces: workspaceWith(agents),
      });
      const titles = collectElements(tree, (el) => el.type === Banner).map((b) => b.props?.title);
      expect(titles.includes(title), `${companion.state} with ${agents.length} agent(s)`).toBe(banner);
    }
  });

  it("still renders legitimate alert and warning banners on the overview", async () => {
    const tree = await renderOverview(
      {
        connection: { status: "unavailable", error: "backend offline" },
        piEnabled: true,
        companion: { state: "missing", path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" },
        paseoUsageGuard: { safe: false, configPath: "/home/u/.paseo/config.json", warning: "Disable usage polling" },
        chatError: "agents.list failed",
        workspaces: workspaceWith([piAgent("hc:t1", { status: "blocked", title: "Needs approval" })]),
      },
      new Error("network down"),
    );

    const banners = collectElements(tree, (el) => el.type === Banner);
    const titles = banners.map((b) => b.props?.title);
    const children = banners.map((b) => b.props?.children);

    expect(titles).toContain("Couldn't load Mux");
    expect(titles).toContain("No terminal backend is reachable");
    expect(titles).toContain("1 agent needs you");
    expect(titles).not.toContain("Pi agents are read-only");
    expect(titles).not.toContain("Pi input companion not installed");
    expect(children).toContain("Disable usage polling (/home/u/.paseo/config.json)");
    expect(children).toContain("Couldn't check which agents already have a Paseo chat: agents.list failed");
    expect(banners).toHaveLength(5);
    const usageBanner = banners.find((b) => b.props?.children === "Disable usage polling (/home/u/.paseo/config.json)");
    expect(usageBanner?.props?.action).toBeDefined();
    expect(mockDisableUsageGuardRpc).not.toHaveBeenCalled();
  });

  it("wires the one-click Disable usage polling button on the overview banner through idle -> fixing -> fixed and refused states", async () => {
    const overviewData = {
      connection: { status: "connected", version: "0.1.0" },
      piEnabled: true,
      paseoUsageGuard: { safe: false, usageEnabled: "default", configPath: "/home/u/.paseo/config.json", warning: "Disable usage polling" },
      chatError: null,
      workspaces: [],
    };
    const tree1 = await renderOverview(overviewData);
    const banners1 = collectElements(tree1, (el) => el.type === Banner);
    expect(banners1).toHaveLength(1);
    const actionBtn1 = banners1[0]!.props?.action as ElementNode;
    expect(actionBtn1.type).toBe(Button);
    expect(actionBtn1.props?.label).toBe("Disable usage polling");
    expect(actionBtn1.props?.disabled).toBe(false);
    expect(mockDisableUsageGuardRpc).not.toHaveBeenCalled();

    let resolveRpc!: (value: unknown) => void;
    mockDisableUsageGuardRpc.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRpc = resolve; }),
    );
    const pendingClick = (actionBtn1.props!.onPress as () => Promise<void>)();

    // Re-render while in-flight -> disabled "Disabling…" button.
    const treeFixing = await renderOverview(overviewData);
    const fixingBtn = collectElements(treeFixing, (el) => el.type === Banner)[0]!.props?.action as ElementNode;
    expect(fixingBtn.props?.label).toBe("Disabling…");
    expect(fixingBtn.props?.disabled).toBe(true);

    resolveRpc({
      status: "updated",
      configPath: "/home/u/.paseo/config.json",
      backupPath: "/home/u/.paseo/config.json.paseo-mux-backup-2026-12-13T07-00-00-000Z",
      created: false,
      restartRequired: true,
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null },
    });
    await pendingClick;
    expect(mockDisableUsageGuardRpc).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["mux", "overview"] });

    // Even after overview refreshes to safe=true, the success + restart notice stays visible until dismissed.
    const treeFixed = await renderOverview({
      ...overviewData,
      paseoUsageGuard: { safe: true, usageEnabled: false, configPath: "/home/u/.paseo/config.json", warning: null },
    });
    const fixedBanner = collectElements(treeFixed, (el) => el.type === Banner)[0]!;
    expect(fixedBanner.props?.tone).toBe("success");
    expect(String(fixedBanner.props?.title)).toContain("restart Paseo daemon");
    expect(String(fixedBanner.props?.children)).toContain("config.json.paseo-mux-backup-");
    expect(String(fixedBanner.props?.children)).toContain("Restart the Paseo daemon");

    // Dismissing clears the banner when guard is now safe.
    const dismissBtn = fixedBanner.props?.action as ElementNode;
    expect(dismissBtn.props?.label).toBe("Dismiss");
    (dismissBtn.props!.onPress as () => void)();
    const treeDismissed = await renderOverview({
      ...overviewData,
      paseoUsageGuard: { safe: true, usageEnabled: false, configPath: "/home/u/.paseo/config.json", warning: null },
    });
    expect(collectElements(treeDismissed, (el) => el.type === Banner)).toHaveLength(0);

    // Refused response surfaces manual instructions and a retry button.
    mockDisableUsageGuardRpc.mockResolvedValueOnce({
      status: "refused",
      configPath: "/home/u/.paseo/config.json",
      backupPath: null,
      reason: "invalid_json",
      message: 'Could not parse /home/u/.paseo/config.json as valid JSON; file was left untouched. Edit it manually to set "daemon": { "usage": { "enabled": false } }, then restart the Paseo daemon.',
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: "default", safe: false, warning: "Disable usage polling" },
    });
    const treeUnsafe = await renderOverview(overviewData);
    const unsafeBtn = collectElements(treeUnsafe, (el) => el.type === Banner)[0]!.props?.action as ElementNode;
    await (unsafeBtn.props!.onPress as () => Promise<void>)();

    const treeRefused = await renderOverview(overviewData);
    const refusedBanner = collectElements(treeRefused, (el) => el.type === Banner)[0]!;
    expect(refusedBanner.props?.tone).toBe("danger");
    expect(String(refusedBanner.props?.children)).toContain("left untouched");
    expect(String(refusedBanner.props?.children)).toContain('"enabled": false');
    const retryBtn = refusedBanner.props?.action as ElementNode | undefined;
    expect(retryBtn?.props?.label).toBe("Try again");
  });

  it("displays pendingDecision.summary in the blocked banner slots and omits it cleanly when null (#280)", async () => {
    const blockedBannerModPath = "../client/ui/blocked-banner.js";
    const { BlockedBannerRow, BlockedBannerSingleBody } = (await import(blockedBannerModPath)) as {
      BlockedBannerRow: { type: (props: Record<string, unknown>) => unknown };
      BlockedBannerSingleBody: { type: (props: Record<string, unknown>) => unknown };
    };
    const singleWithSummary = await renderOverview({
      connection: { status: "connected", version: "0.1.0" },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([
        piAgent("hc:t1", {
          status: "blocked",
          title: "Deploy worker",
          pendingDecision: { kind: "approval", summary: "Run kubectl apply", observedAt: "2026-11-12T12:00:00Z" },
        }),
      ]),
    });
    const singleBodyEl = collectElements(singleWithSummary, (el) => el.type === BlockedBannerSingleBody)[0]!;
    const renderedSingle = BlockedBannerSingleBody.type(singleBodyEl.props as Record<string, unknown>);
    const singleSummary = collectElements(renderedSingle, (el) => el.props?.testID === "mux-banner-summary");
    expect(singleSummary).toHaveLength(1);
    expect(singleSummary[0]?.props?.children).toBe("Run kubectl apply");
    expect(singleSummary[0]?.props?.numberOfLines).toBe(1);

    const singleFallback = await renderOverview({
      connection: { status: "connected", version: "0.1.0" },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([
        piAgent("hc:t1", { status: "blocked", title: "Deploy worker", pendingDecision: null }),
      ]),
    });
    const fallbackBodyEl = collectElements(singleFallback, (el) => el.type === BlockedBannerSingleBody)[0]!;
    const renderedFallback = BlockedBannerSingleBody.type(fallbackBodyEl.props as Record<string, unknown>);
    expect(collectElements(renderedFallback, (el) => el.props?.testID === "mux-banner-summary")).toEqual([]);

    const multipleBlocked = await renderOverview({
      connection: { status: "connected", version: "0.1.0" },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([
        piAgent("hc:t1", {
          status: "blocked",
          title: "Alpha",
          pendingDecision: { kind: "approval", summary: "Run npm publish", observedAt: "2026-11-12T12:00:00Z" },
        }),
        piAgent("hc:t2", { status: "blocked", title: "Beta", pendingDecision: null }),
        piAgent("hc:t3", {
          status: "blocked",
          title: "Gamma",
          pendingDecision: { kind: "question", summary: "Target prod?", observedAt: "2026-11-12T12:00:00Z" },
        }),
        piAgent("hc:t4", { status: "blocked", title: "Delta", pendingDecision: null }),
      ]),
    });
    const bannerRows = collectElements(multipleBlocked, (el) => el.type === BlockedBannerRow);
    expect(bannerRows).toHaveLength(3);
    const renderedRows = bannerRows.map((row) => BlockedBannerRow.type(row.props as Record<string, unknown>));
    const rowSummaries = renderedRows.map((tree) => collectElements(tree, (el) => el.props?.testID === "mux-banner-summary")[0]?.props?.children ?? null);
    expect(rowSummaries).toEqual(["Run npm publish", null, "Target prod?"]);
    const firstPressable = collectElements(renderedRows[0], (el) => el.props?.accessibilityRole === "button")[0];
    expect(firstPressable?.props?.accessibilityLabel).toContain("Run npm publish");
  });

  it("does not show a top degraded-input warning banner on the overview (rows and PaneSheet already surface degraded state)", async () => {
    for (const state of ["current", "missing"] as const) {
      const degradedTree = await renderOverview({
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        companion: { state, path: "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts" },
        chatError: null,
        workspaces: workspaceWith([piAgent("hc:t1", { title: "Pi fallback", inputReady: false, inputMode: "degraded" })]),
      });
      expect(collectElements(degradedTree, (el) => el.type === Banner)).toEqual([]);
    }
  });

  it("renders backend status as a dot Badge, single-row Status pills, and passes Host/Backend options to FilterSheet", async () => {
    const tree = await renderOverview({
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([
        piAgent("hc:t1", { status: "idle" }),
        piAgent("hc:homelab/t2", { status: "working" }),
      ]),
    });

    const badges = collectElements(tree, (el) => el.type === Badge);
    expect(badges).toHaveLength(1);
    expect(badges[0]!.props).toMatchObject({ dot: true, tone: "success", label: "Connected" });

    const chips = collectElements(tree, (el) => el.type === Chip);
    expect(chips.length).toBeGreaterThanOrEqual(3);
    for (const chip of chips) {
      expect(chip.props?.shape).toBeUndefined();
      const icon = chip.props?.icon as ElementNode | undefined;
      if (icon && !chip.props?.selected) {
        const expectedColor = icon.type === StatusIcon && icon.props?.filter === "working" ? "accent" : theme.colors.foregroundMuted;
        expect(icon.props?.color).toBe(expectedColor);
      }
    }

    const filterSheet = collectElements(tree, (el) => el.type === FilterSheet)[0]!;
    expect(filterSheet.props?.hosts).toEqual(["local", "homelab"]);
  });

  it("renders 12pt Status chip icons cleanly and surfaces active Host/Backend filters as Filter · N trigger and dismissible pills", async () => {
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      backends: {
        herdrCore: { enabled: true, available: true, terminals: 3 },
        rex: { enabled: true, available: true, sessions: 1 },
        tmux: { enabled: true, available: true, sessions: 1 },
      },
      piEnabled: true,
      chatError: null,
      workspaces: [
        ...workspaceWith([
          piAgent("hc:t1", { status: "blocked" }),
          piAgent("hc:t2", { status: "idle", finishedUnseen: true }),
          piAgent("hc:homelab/t3", { status: "working" }),
          piAgent("hc:t4", { status: "idle" }),
          piAgent("hc:t5", { plain: true, kind: null, harness: null, provider: null, program: "zsh", isShell: true }),
        ]),
        {
          workspaceId: "rex:ws:2",
          number: 2,
          label: "rex-ws",
          focused: false,
          cwd: "/repo-rex",
          status: "idle",
          backend: "rex" as const,
          tabs: [{ tabId: "rex:tab:1", number: 1, label: "t1", focused: false, status: "idle", agents: [piAgent("rex:r1", { status: "idle", backend: "rex" })] }],
        },
        {
          workspaceId: "tmux:ws:3",
          number: 3,
          label: "tmux-ws",
          focused: false,
          cwd: "/repo-tmux",
          status: "idle",
          backend: "tmux" as const,
          tabs: [{ tabId: "tmux:tab:1", number: 1, label: "t1", focused: false, status: "idle", agents: [piAgent("tmux:%1", { status: "idle", backend: "tmux" })] }],
        },
      ],
    };

    const rowChips = (tree: unknown) => {
      const row = collectElements(tree, (el) => el.type === "View" && el.props?.accessibilityLabel === "Status")[0];
      expect(row).toBeDefined();
      return collectElements(row, (el) => el.type === Chip);
    };

    const initial = await renderOverview(data);

    // Inline row is Status only: All is iconless; all 5 statuses use 12pt StatusIcon with semantic unselected colors.
    const statusChips = rowChips(initial);
    expect(statusChips.map((c) => c.props?.label)).toEqual(["All", "Needs you", "Finished", "Working", "Idle", "Terminals"]);
    expect(statusChips[0]!.props?.icon).toBeUndefined();
    const expectedUnselectedStatus = [
      ["Needs you", "blocked", "warning"],
      ["Finished", "finished", "success"],
      ["Working", "working", "accent"],
      ["Idle", "idle", theme.colors.foregroundMuted],
      ["Terminals", "terminals", theme.colors.foregroundMuted],
    ] as const;
    for (const [label, filter, color] of expectedUnselectedStatus) {
      const chip = statusChips.find((c) => c.props?.label === label)!;
      const icon = chip.props?.icon as ElementNode | undefined;
      expect(icon?.type).toBe(StatusIcon);
      expect(icon?.props).toEqual({ filter, color, size: 12 });
    }

    // Selecting each Status chip switches its icon color to accent while leaving All iconless.
    for (const [label, filter] of expectedUnselectedStatus) {
      const target = rowChips(initial).find((c) => c.props?.label === label)!;
      (target.props!.onPress as () => void)();
      const next = await renderOverview(data);
      const selectedChip = rowChips(next).find((c) => c.props?.label === label)!;
      expect(selectedChip.props?.selected).toBe(true);
      expect((selectedChip.props?.icon as ElementNode | undefined)?.props).toEqual({ filter, color: "accent", size: 12 });
    }
    // Reset status filter back to All.
    (rowChips(initial)[0]!.props!.onPress as () => void)();
    const afterReset = await renderOverview(data);

    // Filter trigger opens FilterSheet, passes Host + Backend lists, and reflects active filter counts + dismissible pills.
    const filterSheet = collectElements(afterReset, (el) => el.type === FilterSheet)[0]!;
    expect(filterSheet.props?.hosts).toEqual(["local", "homelab"]);
    expect(filterSheet.props?.backends).toEqual(["herdr-core", "rex", "tmux"]);
    const trigger = collectElements(afterReset, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Filter panes")[0]!;
    (trigger.props!.onPress as () => void)();
    let filtered = await renderOverview(data);
    expect(collectElements(filtered, (el) => el.type === FilterSheet)[0]!.props?.open).toBe(true);

    (filterSheet.props!.onChangeHost as (host: string) => void)("homelab");
    (filterSheet.props!.onChangeBackend as (backend: string) => void)("herdr-core");
    filtered = await renderOverview(data);
    const activeTrigger = collectElements(
      filtered,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Filter panes ("),
    )[0]!;
    expect(activeTrigger.props?.accessibilityLabel).toBe("Filter panes (2 active)");

    const clearHostBtn = collectElements(filtered, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear host filter: homelab")[0]!;
    const clearBackendBtn = collectElements(
      filtered,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear backend filter: herdr-core",
    )[0]!;
    (clearHostBtn.props!.onPress as () => void)();
    filtered = await renderOverview(data);
    expect(collectElements(filtered, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear host filter: homelab")).toEqual([]);
    expect(collectElements(filtered, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Filter panes (1 active)")).toHaveLength(1);
    (clearBackendBtn.props!.onPress as () => void)();
  });

  it("stops showing stale Connected and shows warning status + Retry action when overview refresh fails", async () => {
    const refresh = vi.fn();
    const updatedAt = Date.now() - 120_000;
    const tree = await renderOverview(
      {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([piAgent("hc:t1", { status: "idle" })]),
      },
      new Error("network offline"),
      { dataUpdatedAt: updatedAt, refresh },
    );

    const badges = collectElements(tree, (el) => el.type === Badge);
    expect(badges).toHaveLength(1);
    expect(badges[0]!.props?.tone).toBe("warning");
    expect(String(badges[0]!.props?.label)).toMatch(/^May be stale · updated /);
    expect(String(badges[0]!.props?.label)).not.toContain("Connected");

    const errorBanner = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Couldn't load Mux")[0];
    expect(errorBanner).toBeDefined();
    const retryAction = errorBanner!.props?.action as ElementNode | undefined;
    expect(retryAction?.type).toBe(Button);
    expect(retryAction?.props?.label).toBe("Retry");
    (retryAction?.props?.onPress as (() => void) | undefined)?.();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("wires pull-to-refresh RefreshControl on the overview list to refreshing and refresh", async () => {
    const refresh = vi.fn();
    const tree = await renderOverview(
      {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([piAgent("hc:t1", { status: "idle" })]),
      },
      undefined,
      { refresh, refreshing: true },
    );

    // Single-row horizontal ScrollView is limited to the inline status strip; the list itself stays an unnested FlatList.
    expect(collectElements(tree, (el) => el.type === "ScrollView" && collectElements(el, (c) => c.type === "FlatList").length > 0)).toEqual([]);
    expect(overviewList(tree).type).toBe("FlatList");
    const refreshControl = overviewList(tree).props?.refreshControl as ElementNode | undefined;
    expect(refreshControl?.type).toBe("RefreshControl");
    expect(refreshControl?.props?.refreshing).toBe(true);
    expect(typeof refreshControl?.props?.onRefresh).toBe("function");
    (refreshControl?.props?.onRefresh as (() => void) | undefined)?.();
    expect(refresh).toHaveBeenCalledOnce();
    expect(mockRemoteHostsState.refreshRemote).toHaveBeenCalledOnce();
  });

  it("renders a cross-platform search clear button when query is non-empty and disables iOS-only clearButtonMode", async () => {
    const overviewData = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([piAgent("hc:t1", { status: "idle" })]),
    };

    // Empty search: no clear button, native iOS clearButtonMode disabled to avoid double clear buttons.
    const emptyTree = await renderOverview(overviewData, undefined, { compact: true });
    const emptyInput = collectElements(emptyTree, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0];
    expect(emptyInput).toBeDefined();
    expect(emptyInput!.props?.value).toBe("");
    expect(emptyInput!.props?.clearButtonMode).toBe("never");
    expect(collectElements(emptyTree, (el) => el.type === IconButton && el.props?.label === "Clear search")).toEqual([]);

    // Non-empty search: explicit clear IconButton appears and clears search on press.
    (emptyInput!.props!.onChangeText as (value: string) => void)("pi");
    const populatedTree = await renderOverview(overviewData, undefined, { compact: true });
    const populatedInput = collectElements(populatedTree, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0];
    expect(populatedInput!.props?.value).toBe("pi");
    const clearButtons = collectElements(populatedTree, (el) => el.type === IconButton && el.props?.label === "Clear search");
    expect(clearButtons).toHaveLength(1);
    expect(clearButtons[0]!.props?.icon).toBe("X");

    (clearButtons[0]!.props!.onPress as () => void)();
    const clearedTree = await renderOverview(overviewData, undefined, { compact: true });
    const clearedInput = collectElements(clearedTree, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0];
    expect(clearedInput!.props?.value).toBe("");
    expect(collectElements(clearedTree, (el) => el.type === IconButton && el.props?.label === "Clear search")).toEqual([]);
  });

  it("aligns tablist container roles with tab roles on all Status, Host, and Backend filter Chips", async () => {
    const tree = await renderOverview({
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      backends: {
        herdrCore: { enabled: true, status: "connected" },
        tmux: { enabled: true, status: "connected" },
      },
      piEnabled: true,
      chatError: null,
      workspaces: [
        ...workspaceWith([
          piAgent("hc:t1", { status: "idle" }),
          piAgent("hc:homelab/t2", { status: "working" }),
        ]),
        {
          workspaceId: "tmux:ws:2",
          number: 2,
          label: "tmux-ws",
          focused: false,
          cwd: "/repo2",
          status: "idle",
          tabs: [{ tabId: "tmux:tab:1", number: 1, label: "t1", focused: false, status: "idle", agents: [piAgent("tmux:%1", { status: "idle" })] }],
        },
      ],
    });

    const tablists = collectElements(tree, (el) => el.type === "View" && el.props?.accessibilityRole === "tablist");
    expect(tablists).toHaveLength(1);
    expect(tablists.map((el) => el.props?.accessibilityLabel)).toEqual(["Status"]);

    for (const tablist of tablists) {
      const chips = collectElements(tablist, (el) => el.type === Chip);
      expect(chips.length).toBeGreaterThanOrEqual(2);
      for (const chip of chips) {
        expect(chip.props?.accessibilityRole).toBe("tab");
        expect(typeof chip.props?.selected).toBe("boolean");
      }
      expect(chips.filter((chip) => chip.props?.selected === true)).toHaveLength(1);
    }
  });

  it("shows the Finished chip with success tone when finished-unseen agents exist and hides it when empty", async () => {
    const withUnseen = await renderOverview({
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([
        piAgent("hc:t1", { status: "blocked" }),
        piAgent("hc:t2", { status: "idle", finishedUnseen: true }),
        piAgent("hc:t3", { status: "done", finishedUnseen: false }),
      ]),
    });
    const statusTablist = collectElements(withUnseen, (el) => el.type === "View" && el.props?.accessibilityLabel === "Status")[0];
    const chips = collectElements(statusTablist, (el) => el.type === Chip);
    expect(chips.map((c) => [c.props?.label, c.props?.count, c.props?.tone])).toEqual([
      ["All", 3, undefined],
      ["Needs you", 1, "warning"],
      ["Finished", 1, "success"],
      ["Idle", 1, undefined],
    ]);

    resetHooks();
    const withoutUnseen = await renderOverview({
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([piAgent("hc:t3", { status: "done", finishedUnseen: false })]),
    });
    const statusTablist2 = collectElements(withoutUnseen, (el) => el.type === "View" && el.props?.accessibilityLabel === "Status")[0];
    const chips2 = collectElements(statusTablist2, (el) => el.type === Chip);
    expect(chips2.map((c) => c.props?.label)).not.toContain("Finished");
  });

  it("removes screen-level useTick and passes skewMs (not nowMs) to WorkspaceSection and PaneSheet", async () => {
    const serverNow = "2026-11-12T12:00:05.000Z";
    const dataUpdatedAt = Date.parse("2026-11-12T12:00:00.000Z");
    const tree = await renderOverview(
      {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        serverNow,
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([piAgent("hc:t1", { status: "blocked" })]),
      },
      undefined,
      { dataUpdatedAt },
    );

    expect(useTickSpy).not.toHaveBeenCalled();
    const sections = collectElements(tree, (el) => el.type === WorkspaceSection);
    expect(sections).toHaveLength(1);
    expect(sections[0]!.props?.skewMs).toBe(5000);
    expect("nowMs" in (sections[0]!.props ?? {})).toBe(false);

    const sheets = collectElements(tree, (el) => el.type === PaneSheet);
    expect(sheets).toHaveLength(1);
    expect(sheets[0]!.props?.skewMs).toBe(5000);
    expect("nowMs" in (sheets[0]!.props ?? {})).toBe(false);
  });

  it("keeps outdated and foreign companion banners visible in compact mode even with read-only/degraded local Pi rows", async () => {
    const path = "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts";
    for (const [state, title] of [
      ["outdated", "The Pi input companion is outdated"],
      ["foreign", "Another file is in the companion's place"],
    ] as const) {
      const tree = await renderOverview(
        {
          connection: { status: "connected", version: "0.1.0", autoStarted: false },
          piEnabled: true,
          companion: { state, path },
          chatError: null,
          workspaces: workspaceWith([piAgent("hc:t1", { inputReady: false })]),
        },
        undefined,
        { compact: true },
      );
      const titles = collectElements(tree, (el) => el.type === Banner).map((b) => b.props?.title);
      expect(titles).toContain(title);
    }
  });

  it("requires inline confirmation before replacing a foreign companion file, while keeping Update one-tap", async () => {
    const path = "/home/u/.pi/agent/extensions/paseo-mux-pi-input.ts";
    const foreignData = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      companion: { state: "foreign", path },
      chatError: null,
      workspaces: workspaceWith([piAgent("hc:t1", { inputReady: null })]),
    };

    // First tap on "Replace file" only reveals the inline danger confirmation banner (no mutation yet).
    const initialTree = await renderOverview(foreignData);
    const warningBanner = collectElements(initialTree, (el) => el.type === Banner && el.props?.title === "Another file is in the companion's place")[0];
    expect(warningBanner).toBeDefined();
    const triggerButton = warningBanner!.props?.action as ElementNode | undefined;
    expect(triggerButton?.type).toBe(Button);
    expect(triggerButton?.props).toMatchObject({ kind: "destructive", label: "Replace file" });

    (triggerButton!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).not.toHaveBeenCalled();

    const confirmTree = await renderOverview(foreignData);
    const warningWhileConfirming = collectElements(confirmTree, (el) => el.type === Banner && el.props?.title === "Another file is in the companion's place")[0];
    expect(warningWhileConfirming?.props?.action).toBeUndefined();

    const confirmBanner = collectElements(confirmTree, (el) => el.type === Banner && el.props?.tone === "danger" && el.props?.title === "Replace existing file?")[0];
    expect(confirmBanner).toBeDefined();
    expect(String(confirmBanner!.props?.children)).toContain(path);
    const confirmButtons = collectElements(confirmBanner!.props?.action, (el) => el.type === Button);
    const replaceBtn = confirmButtons.find((b) => b.props?.label === "Replace");
    const cancelBtn = confirmButtons.find((b) => b.props?.label === "Cancel");
    expect(replaceBtn?.props?.kind).toBe("destructive");
    expect(cancelBtn?.props?.kind).toBe("outline");

    // Cancel resets confirmation without mutating.
    (cancelBtn!.props!.onPress as () => void)();
    const afterCancelTree = await renderOverview(foreignData);
    expect(collectElements(afterCancelTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);
    expect(mockInstallCompanion.mutate).not.toHaveBeenCalled();

    // Confirm again -> pending state shows "Replacing…" and disables button; pressing while idle mutates with "replace".
    const reopenTrigger = collectElements(afterCancelTree, (el) => el.type === Banner && el.props?.title === "Another file is in the companion's place")[0]!.props!.action as ElementNode;
    (reopenTrigger.props!.onPress as () => void)();

    mockInstallCompanion.isPending = true;
    const pendingTree = await renderOverview(foreignData);
    const pendingBanner = collectElements(pendingTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")[0];
    const pendingButtons = collectElements(pendingBanner!.props?.action, (el) => el.type === Button);
    const replacingBtn = pendingButtons.find((b) => b.props?.label === "Replacing…");
    expect(replacingBtn?.props).toMatchObject({ kind: "destructive", disabled: true });
    (replacingBtn!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).not.toHaveBeenCalled();

    mockInstallCompanion.isPending = false;
    const readyConfirmTree = await renderOverview(foreignData);
    const readyButtons = collectElements(
      collectElements(readyConfirmTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")[0]!.props?.action,
      (el) => el.type === Button,
    );
    (readyButtons.find((b) => b.props?.label === "Replace")!.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).toHaveBeenCalledTimes(1);
    expect(mockInstallCompanion.mutate).toHaveBeenCalledWith("replace", expect.objectContaining({ onSuccess: expect.any(Function) }));

    // Completing replace (onSuccess) resets confirmation state.
    const mutateOpts = mockInstallCompanion.mutate.mock.calls[0]![1] as { onSuccess?: () => void };
    mutateOpts.onSuccess?.();
    const afterSuccessTree = await renderOverview(foreignData);
    expect(collectElements(afterSuccessTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);

    // Switching away from "foreign" also resets confirmation state even if "foreign" returns later.
    const reTrigger = collectElements(afterSuccessTree, (el) => el.type === Banner && el.props?.title === "Another file is in the companion's place")[0]!.props!.action as ElementNode;
    (reTrigger.props!.onPress as () => void)();
    await renderOverview({ ...foreignData, companion: { state: "current", path } });
    const returnedForeignTree = await renderOverview(foreignData);
    expect(collectElements(returnedForeignTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);

    // Outdated ("Update companion") remains one-tap without any confirmation banner.
    mockInstallCompanion.mutate.mockClear();
    const outdatedTree = await renderOverview({
      ...foreignData,
      companion: { state: "outdated", path },
    });
    const outdatedBanner = collectElements(outdatedTree, (el) => el.type === Banner && el.props?.title === "The Pi input companion is outdated")[0];
    const updateBtn = outdatedBanner!.props?.action as ElementNode;
    expect(updateBtn.props).toMatchObject({ kind: "primary", label: "Update companion" });
    (updateBtn.props!.onPress as () => void)();
    expect(mockInstallCompanion.mutate).toHaveBeenCalledOnce();
    expect(mockInstallCompanion.mutate).toHaveBeenCalledWith("install");
    expect(collectElements(outdatedTree, (el) => el.type === Banner && el.props?.title === "Replace existing file?")).toEqual([]);
  });
});

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textContent((node as ElementNode).props?.children);
  }
  return "";
}

describe("MuxOverviewScreen and WorkspaceSection cross-host herdr-core threading", () => {
  it("passes host.id to useRemoteHosts, forwards remoteHosts to WorkspaceSection and PaneSheet, and refreshes remote state only on an explicit refresh", async () => {
    const refresh = vi.fn();
    const refreshRemote = vi.fn();
    mockRemoteHostsState = {
      supported: true,
      currentServerId: "srv_mac",
      byMachine: new Map([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: { serverId: "srv_homelab", muxCapable: true, boundAgents: boundChats([]) },
          },
        ],
      ]),
      refreshRemote,
      markMissingPlugin: vi.fn(),
      recordOptimisticBind: vi.fn(),
    };
    const workspaces = workspaceWith([piAgent("hc:homelab/t1")]);
    const tree = await renderOverview(
      {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces,
      },
      undefined,
      { refresh, host: { id: "srv_mac", label: "MacBook Pro" } },
    );

    expect(useRemoteHostsSpy).toHaveBeenCalledWith(workspaces, "srv_mac", "all", "all");
    const section = collectElements(tree, (el) => el.type === WorkspaceSection)[0];
    expect(section?.props?.remoteHosts).toBe(mockRemoteHostsState);
    const sheet = collectElements(tree, (el) => el.type === PaneSheet)[0];
    expect(sheet?.props?.remoteHosts).toBe(mockRemoteHostsState);

    const refreshBtn = collectElements(tree, (el) => el.type === RefreshButton)[0];
    (refreshBtn?.props?.onPress as (() => void) | undefined)?.();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refreshRemote).toHaveBeenCalledTimes(1);

    // A row action refreshes only the local overview; remote hosts are re-probed by the refresh button (above) or by a
    // cross-host bind for its own host.
    (section?.props?.onChanged as (() => void) | undefined)?.();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refreshRemote).toHaveBeenCalledTimes(1);
  });

  it("scopes remote host polling to the active Host filter selected via FilterSheet", async () => {
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([piAgent("hc:t1"), piAgent("hc:homelab/t2"), piAgent("hc:sgcc/t3")]),
    };
    const filterSheetOf = (tree: unknown) => collectElements(tree, (el) => el.type === FilterSheet)[0]!;
    const lastHostFilter = () => useRemoteHostsSpy.mock.calls.at(-1)?.[2];

    let tree = await renderOverview(data);
    expect(lastHostFilter()).toBe("all");

    (filterSheetOf(tree).props!.onChangeHost as (host: string) => void)("local");
    tree = await renderOverview(data);
    expect(lastHostFilter()).toBe("local");

    (filterSheetOf(tree).props!.onChangeHost as (host: string) => void)("sgcc");
    tree = await renderOverview(data);
    expect(lastHostFilter()).toBe("sgcc");

    // A host filter whose panes are gone falls back to "all", and so does polling.
    await renderOverview({ ...data, workspaces: workspaceWith([piAgent("hc:t1"), piAgent("hc:homelab/t2")]) });
    expect(lastHostFilter()).toBe("all");
  });

  it("scopes remote host polling to the active Backend filter in FilterSheet, and keeps the refresh button re-probing in scope", async () => {
    const refresh = vi.fn();
    const refreshRemote = vi.fn();
    mockRemoteHostsState = { ...mockRemoteHostsState, refreshRemote };
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      backends: {
        herdrCore: { enabled: true, status: "connected" },
        rex: { enabled: true, status: "connected" },
        tmux: { enabled: true, status: "connected" },
      },
      piEnabled: true,
      chatError: null,
      workspaces: [
        ...workspaceWith([piAgent("hc:t1"), piAgent("hc:homelab/t2")]),
        {
          workspaceId: "tmux:ws:2",
          number: 2,
          label: "tmux-ws",
          focused: false,
          cwd: "/repo2",
          status: "idle",
          tabs: [{ tabId: "tmux:tab:1", number: 1, label: "t1", focused: false, status: "idle", agents: [piAgent("tmux:%1")] }],
        },
      ],
    };
    const filterSheetOf = (tree: unknown) => collectElements(tree, (el) => el.type === FilterSheet)[0]!;
    const lastScope = () => useRemoteHostsSpy.mock.calls.at(-1)?.slice(2);
    const render = () => renderOverview(data, undefined, { refresh });

    let tree = await render();
    expect(lastScope()).toEqual(["all", "all"]);

    // tmux and Rex hide every remote (herdr-core) pane, and the screen passes the filter on so nothing remote polls.
    (filterSheetOf(tree).props!.onChangeBackend as (backend: string) => void)("tmux");
    tree = await render();
    expect(lastScope()).toEqual(["all", "tmux"]);
    expect(collectElements(tree, (el) => el.type === WorkspaceSection).map((el) => (el.props!.section as { workspace: { id: string } }).workspace.id)).toEqual([
      "tmux:ws:2",
    ]);
    // The refresh button still goes through refreshRemote, which re-probes only the hosts in scope (none here).
    (collectElements(tree, (el) => el.type === RefreshButton)[0]!.props!.onPress as () => void)();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refreshRemote).toHaveBeenCalledTimes(1);

    (filterSheetOf(tree).props!.onChangeBackend as (backend: string) => void)("rex");
    tree = await render();
    expect(lastScope()).toEqual(["all", "rex"]);

    (filterSheetOf(tree).props!.onChangeBackend as (backend: string) => void)("herdr-core");
    tree = await render();
    expect(lastScope()).toEqual(["all", "herdr-core"]);

    // A backend filter the daemon no longer offers falls back to "all", and so does polling.
    (filterSheetOf(tree).props!.onChangeBackend as (backend: string) => void)("tmux");
    await render();
    expect(lastScope()).toEqual(["all", "tmux"]);
    await renderOverview({
      ...data,
      backends: { herdrCore: { enabled: true, status: "connected" }, tmux: { enabled: false, status: "disabled" } },
      workspaces: data.workspaces.slice(0, 1),
    });
    expect(lastScope()).toEqual(["all", "all"]);
  });

  it("hides WorkspaceSection setup footer when remote herdr-core host is ready, shows accurate non-setup/setup footers, and keeps Rex unchanged", async () => {
    const wsModPath = "../client/ui/workspace-section.js";
    const actualMod = (await vi.importActual(wsModPath)) as {
      WorkspaceSection: { type: (props: Record<string, unknown>) => unknown };
    };
    const RealWorkspaceSection = actualMod.WorkspaceSection;
    const styles = new Proxy({}, { get: () => ({}) });

    const renderSection = (workspaces: OverviewWorkspace[], remoteHosts?: TestRemoteHostsState | null) => {
      const section = paneSections(workspaces, "all", "", "all", "all")[0]!;
      return RealWorkspaceSection.type({
        section,
        skewMs: 0,
        multiHost: false,
        canEnablePiInput: false,
        ...(remoteHosts !== undefined ? { remoteHosts } : {}),
        compact: false,
        theme,
        styles,
        navigation: {},
        onChanged: vi.fn(),
        onMore: vi.fn(),
        onNew: vi.fn(),
      });
    };

    const makeHosts = (
      entries: Array<[string, TestRemoteMachineStatus]>,
      supported = true,
    ): TestRemoteHostsState => ({
      supported,
      currentServerId: "srv_local",
      byMachine: new Map(entries),
      refreshRemote: vi.fn(),
      markMissingPlugin: vi.fn(),
      recordOptimisticBind: vi.fn(),
    });

    const hcWorkspaces = workspaceWith([piAgent("hc:homelab/t1")]);

    // 1. Cross-host ready -> hides setup footnote & Copy setup command button, and forwards remoteHosts to PaneRow.
    const readyHosts = makeHosts([
      [
        "homelab",
        {
          kind: "ready",
          serverId: "srv_homelab",
          hostLabel: "homelab",
          target: { serverId: "srv_homelab", muxCapable: true, boundAgents: boundChats([]) },
        },
      ],
    ]);
    const readyTree = renderSection(hcWorkspaces, readyHosts);
    expect(collectElements(readyTree, (el) => el.type === PaneRow)[0]?.props?.remoteHosts).toBe(readyHosts);
    expect(textContent(readyTree)).not.toContain("set up Paseo");
    expect(collectElements(readyTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toEqual([]);

    // 2. Offline -> concise offline footnote without Copy setup command button.
    const offlineTree = renderSection(
      hcWorkspaces,
      makeHosts([["homelab", { kind: "offline", serverId: "srv_homelab", hostLabel: "homelab", connectionStatus: "offline" }]]),
    );
    expect(textContent(offlineTree)).toContain("Remote host · homelab is offline in Paseo");
    expect(collectElements(offlineTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toEqual([]);

    // 2b. Two machines resolving to the same offline Paseo host name that host once.
    const sameHostOffline = { kind: "offline", serverId: "srv_homelab", hostLabel: "Homelab", connectionStatus: "offline" } as const;
    const dedupeTree = renderSection(
      workspaceWith([piAgent("hc:homelab/t1"), piAgent("hc:homelab2/t2")]),
      makeHosts([["homelab", sameHostOffline], ["homelab2", sameHostOffline]]),
    );
    expect(textContent(dedupeTree)).toContain("Homelab is offline in Paseo");
    expect(textContent(dedupeTree)).not.toContain("Homelab, Homelab");

    // 3. Ambiguous -> concise ambiguous footnote without Copy setup command button.
    const ambiguousTree = renderSection(hcWorkspaces, makeHosts([["homelab", { kind: "ambiguous" }]]));
    expect(textContent(ambiguousTree)).toContain("Remote host · multiple Paseo hosts match homelab");
    expect(collectElements(ambiguousTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toEqual([]);

    // 4. Missing plugin -> install paseo-mux footnote WITH Copy setup command button.
    const missingPluginTree = renderSection(
      hcWorkspaces,
      makeHosts([["homelab", { kind: "missing-plugin", serverId: "srv_homelab", hostLabel: "homelab" }]]),
    );
    expect(textContent(missingPluginTree)).toContain("Remote host · install paseo-mux on homelab to attach chats");
    expect(collectElements(missingPluginTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toHaveLength(1);

    // 4b. paseo-mux installed but no terminal backend -> says so, without the install command (it wouldn't help).
    const noBackendStatus = { kind: "no-backend", serverId: "srv_homelab", hostLabel: "Homelab", reason: "No terminal backend is reachable" } as const;
    const noBackendTree = renderSection(hcWorkspaces, makeHosts([["homelab", noBackendStatus]]));
    expect(textContent(noBackendTree)).toContain("Remote host · paseo-mux on Homelab has no terminal backend available");
    expect(textContent(noBackendTree)).not.toContain("install paseo-mux");
    expect(collectElements(noBackendTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toEqual([]);

    // 4c. Mixed with a host that lacks paseo-mux: each is named for what it needs; the install command is for the latter.
    const mixedNoBackendTree = renderSection(
      workspaceWith([piAgent("hc:homelab/t1"), piAgent("hc:sgcc/t2")]),
      makeHosts([
        ["homelab", noBackendStatus],
        ["sgcc", { kind: "missing-plugin", serverId: "srv_sgcc", hostLabel: "sgcc" }],
      ]),
    );
    expect(textContent(mixedNoBackendTree)).toContain("Remote hosts · Homelab (no terminal backend), sgcc (install paseo-mux)");
    expect(collectElements(mixedNoBackendTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toHaveLength(1);

    // 5. Multi-machine herdr-core workspace filters out ready host and only mentions unmatched host.
    const mixedRemoteWs = workspaceWith([piAgent("hc:homelab/t1"), piAgent("hc:sgcc/t2")]);
    const mixedTree = renderSection(
      mixedRemoteWs,
      makeHosts([
        [
          "homelab",
          {
            kind: "ready",
            serverId: "srv_homelab",
            hostLabel: "homelab",
            target: { serverId: "srv_homelab", muxCapable: true, boundAgents: boundChats([]) },
          },
        ],
        ["sgcc", { kind: "unmatched" }],
      ]),
    );
    expect(textContent(mixedTree)).toContain("Remote host · set up Paseo on sgcc to attach chats");
    expect(textContent(mixedTree)).not.toContain("set up Paseo on homelab");
    expect(collectElements(mixedTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toHaveLength(1);

    // 6. Rex workspace follows cross-host status (hides setup footnote when ready, shows offline/unmatched/legacy hints).
    const rexWorkspaces: OverviewWorkspace[] = [
      {
        workspaceId: "rex:homelab/session:s-1",
        backend: "rex",
        number: 1,
        label: "rex-main",
        focused: true,
        cwd: "/repo",
        status: "idle",
        tabs: [{ tabId: "rex:homelab/window:w-1", number: 1, label: "w1", focused: true, status: "idle", agents: [piAgent("rex:homelab/block:b-1")] }],
      },
    ];
    const rexReadyTree = renderSection(rexWorkspaces, readyHosts);
    expect(textContent(rexReadyTree)).not.toContain("Remote host");
    expect(collectElements(rexReadyTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toEqual([]);

    const rexOfflineTree = renderSection(
      rexWorkspaces,
      makeHosts([["homelab", { kind: "offline", serverId: "srv_homelab", hostLabel: "homelab", connectionStatus: "offline" }]]),
    );
    expect(textContent(rexOfflineTree)).toContain("Remote host · homelab is offline in Paseo");
    expect(collectElements(rexOfflineTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toEqual([]);

    const rexLegacyTree = renderSection(rexWorkspaces, null);
    expect(textContent(rexLegacyTree)).toContain("Remote host · set up Paseo on homelab to attach chats");
    expect(collectElements(rexLegacyTree, (el) => el.type === RowButton && el.props?.label === "Copy setup command")).toHaveLength(1);

    // 7. Unmatched remote section offers a "Map host" entry point when non-current Paseo hosts are configured (#248).
    const onMapHost = vi.fn();
    const renderSectionWithMap = (
      workspaces: readonly OverviewWorkspace[],
      remoteHosts: TestRemoteHostsState,
    ) => {
      const [section] = paneSections(workspaces, "all", "");
      return RealWorkspaceSection.type({
        section,
        skewMs: 0,
        multiHost: true,
        remoteHosts,
        compact: false,
        theme,
        styles,
        navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
        onChanged: vi.fn(),
        onMore: vi.fn(),
        onNew: vi.fn(),
        onMapHost,
      });
    };
    const mappableHosts: TestRemoteHostsState = {
      ...makeHosts([["homelab", { kind: "unmatched" }]]),
      availableHosts: [{ serverId: "srv_box", label: "My Home Server", status: "online" }],
      canEditAliases: true,
      setAlias: vi.fn(async () => true),
    };
    const mapTree = renderSectionWithMap(rexWorkspaces, mappableHosts);
    const mapBtn = collectElements(mapTree, (el) => el.type === RowButton && el.props?.label === "Map host")[0];
    expect(mapBtn).toBeDefined();
    (mapBtn!.props!.onPress as () => void)();
    expect(onMapHost).toHaveBeenCalledExactlyOnceWith("homelab");

    // When no other Paseo hosts are configured, "Map host" is hidden.
    const noTargetTree = renderSectionWithMap(rexWorkspaces, { ...mappableHosts, availableHosts: [] });
    expect(collectElements(noTargetTree, (el) => el.type === RowButton && el.props?.label === "Map host")).toEqual([]);
  });
});

describe("MuxOverviewScreen virtualized list", () => {
  const connection = { status: "connected", version: "0.1.0", autoStarted: false };
  const twoWorkspaces = (): OverviewWorkspace[] => [
    ...workspaceWith([piAgent("hc:t1", { status: "idle" })]),
    {
      workspaceId: "hc:ws:2",
      number: 2,
      label: "second",
      focused: false,
      cwd: "/repo2",
      status: "idle",
      tabs: [{ tabId: "hc:tab:2", number: 1, label: "t1", focused: false, status: "idle", agents: [piAgent("hc:t2", { status: "working" })] }],
    },
  ];

  it("renders one virtualized cell per grouped section, keyed stably by group, with the header and keyboard taps kept", async () => {
    const tree = await renderOverview({ connection, piEnabled: true, chatError: null, workspaces: twoWorkspaces() });
    const props = overviewList(tree).props!;

    const data = props.data as { key?: string; workspace: { id: string } }[];
    expect(data.map((section) => section.workspace.id)).toEqual(["hc:ws:1", "hc:ws:2"]);
    const keyExtractor = props.keyExtractor as (item: unknown, index: number) => string;
    expect(data.map((section, index) => keyExtractor(section, index))).toEqual(["project:named:main", "project:named:second"]);
    const renderItem = props.renderItem as (info: { item: unknown; index: number }) => ElementNode;
    const cell = renderItem({ item: data[1], index: 1 });
    expect(cell.type).toBe(WorkspaceSection);
    expect(cell.props?.section).toBe(data[1]);
    expect(typeof props.ItemSeparatorComponent).toBe("function");

    // Taps on chips or the search's clear button land while the keyboard is up, as on the old ScrollView.
    expect(props.keyboardShouldPersistTaps).toBe("handled");
    // Scrolling the list puts the keyboard away.
    expect(props.keyboardDismissMode).toBe("on-drag");

    // The header is an element, not a component type that would remount (and drop the search box's focus) on every
    // render, and it holds the title bar, search and filters but no section.
    const header = props.ListHeaderComponent as ElementNode;
    expect(typeof header).toBe("object");
    expect(header.type).toBe("View");
    const searchInputs = collectElements(header, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes");
    expect(searchInputs).toHaveLength(1);
    expect(searchInputs[0]!.props?.returnKeyType).toBe("search");
    expect(collectElements(header, (el) => el.type === "View" && el.props?.accessibilityRole === "tablist").length).toBeGreaterThan(0);
    expect(collectElements(header, (el) => el.type === WorkspaceSection)).toEqual([]);

    expect(props.ListEmptyComponent).toBeNull();

    // The sheets stay outside the list, so they are mounted wherever it is scrolled.
    expect(collectElements(flatListContent(props), (el) => el.type === PaneSheet || el.type === NewSheet || el.type === BackendsSheet)).toEqual([]);
    expect(collectElements(tree, (el) => el.type === PaneSheet)).toHaveLength(1);
  });

  it("omits a duplicate Mux h1 header and keeps backends status, refresh, and + New in one toolbar row", async () => {
    const data = { connection, piEnabled: true, chatError: null, workspaces: twoWorkspaces() };
    const tree = await renderOverview(data);
    const header = overviewList(tree).props?.ListHeaderComponent as ElementNode;

    // Paseo already renders the screen title from addScreen({ title: "Mux" }), so no duplicate "Mux" header text is rendered.
    const headingTexts = collectElements(header, (el) => el.type === "Text" && el.props?.accessibilityRole === "header");
    expect(headingTexts).toEqual([]);
    const muxTexts = collectElements(header, (el) => el.type === "Text" && textContent(el) === "Mux");
    expect(muxTexts).toEqual([]);

    // The top toolbar row holds the Backends status pill on the left and animated Refresh / + New on the right (no detached R shortcut badge).
    const headerChildren = (Array.isArray(header.props?.children) ? header.props.children : [header.props?.children]).filter(Boolean) as ElementNode[];
    const toolbar = headerChildren[0]!;
    expect(toolbar.type).toBe("View");
    const backendsBtn = collectElements(toolbar, (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Backends:"));
    expect(backendsBtn).toHaveLength(1);
    const refreshBtn = collectElements(toolbar, (el) => el.type === RefreshButton);
    expect(refreshBtn).toHaveLength(1);
    expect(refreshBtn[0]!.props).toMatchObject({ refreshing: false, failed: false, compact: false });
    expect(collectElements(toolbar, (el) => el.type === "Shortcut")).toEqual([]);
    expect(collectElements(toolbar, (el) => el.type === Button && el.props?.label === "+ New" && el.props?.kind === "primary")).toHaveLength(1);

    // Refreshing state forwards refreshing: true to RefreshButton; query errors forward failed: true.
    const refreshingTree = await renderOverview(data, undefined, { refreshing: true });
    const refreshingBtn = collectElements(refreshingTree, (el) => el.type === RefreshButton);
    expect(refreshingBtn).toHaveLength(1);
    expect(refreshingBtn[0]!.props).toMatchObject({ refreshing: true, failed: false });

    const errorTree = await renderOverview(data, new Error("down"), { refreshing: false });
    const failedBtn = collectElements(errorTree, (el) => el.type === RefreshButton);
    expect(failedBtn[0]!.props).toMatchObject({ refreshing: false, failed: true });

    // Sort trigger uses Lucide SortDirectionIcon instead of raw ↑ / ↓ text.
    const sortDirIcons = collectElements(header, (el) => el.type === SortDirectionIcon);
    expect(sortDirIcons).toHaveLength(1);
    expect(sortDirIcons[0]!.props?.dir).toBe("asc");
    expect(collectElements(header, (el) => el.type === "Text" && (textContent(el) === "↑" || textContent(el) === "↓"))).toEqual([]);

    // Tapping the Backends status pill still opens BackendsSheet.
    (backendsBtn[0]!.props!.onPress as () => void)();
    const afterOpen = await renderOverview(data);
    expect(collectElements(afterOpen, (el) => el.type === BackendsSheet)[0]!.props?.open).toBe(true);
  });

  it("renders a separate warning pill for unavailable expected/failing backends without tinting healthy backends yellow", async () => {
    const partialData = {
      connection,
      backends: {
        mode: "auto" as const,
        herdrCore: { enabled: true, available: true, reason: "ready" as const, configured: false, wasAvailable: true, version: "0.9.4", terminals: 1, error: null },
        rex: { enabled: true, available: false, reason: "not_running" as const, configured: true, wasAvailable: false, version: null, sessions: 0, error: "no active Rex server running" },
        tmux: { enabled: true, available: true, reason: "ready" as const, configured: false, wasAvailable: true, version: "3.5a", sessions: 0, error: null },
      },
      piEnabled: true,
      chatError: null,
      workspaces: twoWorkspaces(),
    };
    const tree = await renderOverview(partialData);
    const header = overviewList(tree).props?.ListHeaderComponent as ElementNode;
    const backendsBtns = collectElements(
      header,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Backends:"),
    );
    expect(backendsBtns).toHaveLength(1);
    expect(backendsBtns[0]!.props?.accessibilityLabel).toBe("Backends: herdr-core · tmux; Rex (Experimental) down");

    const badges = collectElements(backendsBtns[0]!, (el) => el.type === Badge);
    expect(badges.map((b) => ({ label: b.props?.label, tone: b.props?.tone, dot: b.props?.dot, chevron: b.props?.chevron }))).toEqual([
      { label: "herdr-core · tmux", tone: "success", dot: true, chevron: undefined },
      { label: "Rex (Experimental) down", tone: "warning", dot: true, chevron: true },
    ]);

    // Unconfigured Rex previously connected stays muted -> single green pill with chevron.
    const healthyTree = await renderOverview({
      ...partialData,
      backends: {
        ...partialData.backends,
        rex: { ...partialData.backends.rex, configured: false, wasAvailable: true },
      },
    });
    const healthyHeader = overviewList(healthyTree).props?.ListHeaderComponent as ElementNode;
    const healthyBtn = collectElements(
      healthyHeader,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Backends:"),
    )[0]!;
    expect(healthyBtn.props?.accessibilityLabel).toBe("Backends: herdr-core · tmux");
    const healthyBadges = collectElements(healthyBtn, (el) => el.type === Badge);
    expect(healthyBadges.map((b) => ({ label: b.props?.label, tone: b.props?.tone, dot: b.props?.dot, chevron: b.props?.chevron }))).toEqual([
      { label: "herdr-core · tmux", tone: "success", dot: true, chevron: true },
    ]);

    // No backend up while the connection still reads as connected -> the accessible label says "down".
    const noneUpTree = await renderOverview({
      ...partialData,
      backends: {
        mode: "auto" as const,
        herdrCore: { ...partialData.backends.herdrCore, available: false, reason: "not_running" as const },
        tmux: { ...partialData.backends.tmux, available: false, reason: "not_running" as const },
      },
    });
    const noneUpHeader = overviewList(noneUpTree).props?.ListHeaderComponent as ElementNode;
    const noneUpBtn = collectElements(
      noneUpHeader,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Backends:"),
    )[0]!;
    expect(noneUpBtn.props?.accessibilityLabel).toBe("Backends: herdr-core down");
  });

  it("renders SearchIcon inside searchBox, toggles searchBoxFocused on input focus/blur, and wires hover/focus on header Pressables", async () => {
    const data = { connection, piEnabled: true, chatError: null, workspaces: twoWorkspaces() };
    const unfocusedTree = await renderOverview(data);
    const header = overviewList(unfocusedTree).props?.ListHeaderComponent as ElementNode;

    const searchInput = collectElements(header, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0]!;
    const searchBox = collectElements(
      header,
      (el) => el.type === "View" && Array.isArray(el.props?.style) && el.props.style.includes(mockStyles.searchBox),
    )[0]!;
    expect(searchBox).toBeDefined();
    expect(searchBox.props?.style).not.toContain(mockStyles.searchBoxFocused);

    // Decorative SearchIcon sits inside searchBox wrapped in an accessibility-hidden View.
    const searchIcons = collectElements(searchBox, (el) => el.type === SearchIcon);
    expect(searchIcons).toHaveLength(1);
    expect(searchIcons[0]!.props).toMatchObject({ size: 14, color: theme.colors.foregroundMuted });

    // Focusing the search input applies searchBoxFocused and brightens the SearchIcon.
    (searchInput.props!.onFocus as () => void)();
    const focusedTree = await renderOverview(data);
    const focusedHeader = overviewList(focusedTree).props?.ListHeaderComponent as ElementNode;
    const focusedSearchBox = collectElements(
      focusedHeader,
      (el) => el.type === "View" && Array.isArray(el.props?.style) && el.props.style.includes(mockStyles.searchBox),
    )[0]!;
    expect(focusedSearchBox.props?.style).toContain(mockStyles.searchBoxFocused);
    expect(collectElements(focusedSearchBox, (el) => el.type === SearchIcon)[0]!.props?.color).toBe(theme.colors.foreground);

    // Blurring clears searchBoxFocused.
    const focusedInput = collectElements(focusedHeader, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0]!;
    (focusedInput.props!.onBlur as () => void)();
    const blurredTree = await renderOverview(data);
    const blurredHeader = overviewList(blurredTree).props?.ListHeaderComponent as ElementNode;
    const blurredSearchBox = collectElements(
      blurredHeader,
      (el) => el.type === "View" && Array.isArray(el.props?.style) && el.props.style.includes(mockStyles.searchBox),
    )[0]!;
    expect(blurredSearchBox.props?.style).not.toContain(mockStyles.searchBoxFocused);

    // Backends trigger and sort trigger respond to hovered and focused callbacks.
    const backendsBtn = collectElements(header, (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Backends:"))[0]!;
    const backendsStyle = backendsBtn.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    expect(backendsStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([mockStyles.backendsLink, mockStyles.hovered, mockStyles.focused]),
    );

    const sortBtn = collectElements(header, (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"))[0]!;
    const sortStyle = sortBtn.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    expect(sortStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([mockStyles.sortTrigger, mockStyles.controlHovered, mockStyles.focused]),
    );
  });

  it("keeps the loading, no-workspaces and nothing-matches states as the list's empty component", async () => {
    const empty = (tree: unknown) => overviewList(tree).props?.ListEmptyComponent;

    const loadingEmpty = empty(await renderOverview(undefined)) as ElementNode;
    expect(loadingEmpty.type).toBe("View");
    expect(loadingEmpty.props?.style).toBe(mockStyles.loadingState);
    expect(loadingEmpty.props?.accessibilityLabel).toBe("Loading Mux");
    expect(loadingEmpty.props?.accessibilityState).toEqual({ busy: true });
    expect(collectElements(loadingEmpty, (el) => el.type === "Loading")).toHaveLength(1);
    expect(textContent(loadingEmpty)).not.toContain("Loading…");
    expect(empty(await renderOverview(undefined, new Error("down")))).toBeNull();

    resetHooks();
    expect(textContent(empty(await renderOverview({ connection, piEnabled: true, chatError: null, workspaces: [] })))).toContain("No workspaces yet");

    resetHooks();
    const data = { connection, piEnabled: true, chatError: null, workspaces: twoWorkspaces() };
    const tree = await renderOverview(data);
    const input = collectElements(tree, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0]!;
    (input.props!.onChangeText as (value: string) => void)("no such pane");
    const searched = await renderOverview(data);
    expect(overviewList(searched).props?.data).toEqual([]);
    expect(textContent(empty(searched))).toContain("Nothing matches “no such pane”.");
    const showEverything = collectElements(empty(searched), (el) => el.type === Button && el.props?.label === "Show everything")[0]!;
    (showEverything.props!.onPress as () => void)();
    expect(overviewList(await renderOverview(data)).props?.data).toHaveLength(2);
  });

  it("forwards backends health and defaultLaunchBackend from overview data to NewSheet", async () => {
    const backends = {
      mode: "auto",
      herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, error: null },
      rex: { enabled: true, available: true, version: "0.1.0", sessions: 0, error: null },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
    };
    const [ws1, ws2] = twoWorkspaces();
    const tree = await renderOverview({
      connection,
      backends,
      defaultLaunchBackend: "rex",
      piEnabled: true,
      chatError: null,
      workspaces: [
        { ...ws1!, backend: "herdr-core" },
        { ...ws2!, backend: "tmux" },
      ],
    });
    const newSheets = collectElements(tree, (el) => el.type === NewSheet);
    expect(newSheets).toHaveLength(1);
    expect(newSheets[0]!.props?.backends).toBe(backends);
    expect(newSheets[0]!.props?.defaultLaunchBackend).toBe("rex");
    expect(newSheets[0]!.props?.workspaces).toEqual([
      expect.objectContaining({ id: "hc:ws:1", backend: "herdr-core" }),
      expect.objectContaining({ id: "hc:ws:2", backend: "tmux" }),
    ]);
  });

  it("opens PaneSheet when WorkspaceSection invokes onMore and does not pass onClosePane", async () => {
    const data = {
      connection,
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([piAgent("hc:t1", { title: "Local worker" })]),
    };
    const tree = await renderOverview(data);
    const section = collectElements(tree, (el) => el.type === WorkspaceSection)[0]!;
    const flatItem = (section.props!.section as { items: unknown[] }).items[0];
    expect(section.props?.onClosePane).toBeUndefined();

    (section.props!.onMore as (item: unknown) => void)(flatItem);
    const normalTree = await renderOverview(data);
    const normalSheet = collectElements(normalTree, (el) => el.type === PaneSheet)[0]!;
    expect(normalSheet.props?.item).toEqual(flatItem);
  });

  it("renders WorkspaceSection header backend badge with matching BackendIcon", async () => {
    const wsModPath = "../client/ui/workspace-section.js";
    const actualMod = (await vi.importActual(wsModPath)) as {
      WorkspaceSection: { type: (props: Record<string, unknown>) => unknown };
    };
    const RealWorkspaceSection = actualMod.WorkspaceSection;
    const styles = new Proxy({}, { get: () => ({}) });

    const cases: Array<{ backend: "herdr-core" | "rex" | "tmux"; workspaceId: string; terminalId: string; label: string }> = [
      { backend: "herdr-core", workspaceId: "hc:ws:1", terminalId: "hc:t1", label: "herdr-core" },
      { backend: "rex", workspaceId: "rex:ws:1", terminalId: "rex:t1", label: "Rex (Experimental)" },
      { backend: "tmux", workspaceId: "tmux:ws:1", terminalId: "tmux:%1", label: "tmux" },
    ];
    for (const c of cases) {
      const ws: OverviewWorkspace[] = [
        {
          workspaceId: c.workspaceId,
          number: 1,
          label: "Repo",
          focused: true,
          cwd: "/repo",
          status: "idle",
          backend: c.backend,
          tabs: [{ tabId: "tab-1", number: 1, label: "tab", focused: true, status: "idle", agents: [piAgent(c.terminalId, { backend: c.backend })] }],
        },
      ];
      const section = paneSections(ws, "all", "", "all", "all")[0]!;
      const rendered = RealWorkspaceSection.type({
        section,
        skewMs: 0,
        multiHost: false,
        canEnablePiInput: false,
        compact: false,
        theme,
        styles,
        navigation: {},
        onChanged: vi.fn(),
        onMore: vi.fn(),
        onNew: vi.fn(),
      });
      const badge = collectElements(rendered, (el) => el.type === Badge && el.props?.label === c.label)[0];
      expect(badge).toBeDefined();
      expect(badge!.props?.size).toBe("xs");
      const icon = badge!.props?.icon as ElementNode | undefined;
      expect(icon?.type).toBe(BackendIcon);
      expect(icon?.props).toEqual({ backend: c.backend, color: theme.colors.foregroundMuted, size: 11 });
    }
  });

  it("renders a compact sort trigger next to the search box, opens SortSheet, and dynamically re-groups sections without persistence", async () => {
    const data = {
      connection,
      serverNow: "2026-12-12T12:00:00Z",
      backends: {
        herdrCore: { enabled: true, available: true, terminals: 2 },
        tmux: { enabled: true, available: true, sessions: 1 },
      },
      piEnabled: true,
      chatError: null,
      workspaces: [
        {
          workspaceId: "hc:ws:1",
          number: 1,
          label: "default",
          focused: true,
          cwd: "/Users/yue/Repo/paseo-mux",
          status: "idle",
          backend: "herdr-core" as const,
          tabs: [
            {
              tabId: "hc:tab:1",
              number: 1,
              label: "t1",
              focused: true,
              status: "idle",
              agents: [
                piAgent("hc:t1", { backend: "herdr-core", cwd: "/Users/yue/Repo/paseo-mux/.worktrees/feat-x", lastActivityAt: "2026-12-12T11:55:00Z" }),
                piAgent("hc:homelab/t2", { backend: "herdr-core", kind: "claude", harness: "Claude Code", provider: "mux-claude", cwd: "/Users/yue/Repo/alpha", lastActivityAt: "2026-12-12T10:00:00Z" }),
              ],
            },
          ],
        },
        {
          workspaceId: "tmux:ws:2",
          number: 2,
          label: "paseo-mux",
          focused: false,
          cwd: "/Users/yue/Repo/paseo-mux",
          status: "idle",
          backend: "tmux" as const,
          tabs: [
            {
              tabId: "tmux:tab:1",
              number: 1,
              label: "t1",
              focused: false,
              status: "idle",
              agents: [piAgent("tmux:%1", { backend: "tmux", cwd: "/Users/yue/Repo/paseo-mux" })],
            },
          ],
        },
      ],
    };

    const initial = await renderOverview(data);
    // Defaults to project ascending with local/matched groups before unmatched remote hosts (homelab is unmatched here).
    const initialSections = collectElements(initial, (el) => el.type === WorkspaceSection);
    expect(initialSections.map((el) => (el.props!.section as { title?: string }).title)).toEqual(["paseo-mux", "alpha"]);
    expect(initialSections[0]!.props?.multiBackend).toBe(true);

    // Desktop (non-compact) trigger shows sort icon, visible dimension label, and direction icon.
    const trigger = collectElements(
      initial,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"),
    )[0];
    expect(trigger).toBeDefined();
    expect(trigger!.props?.accessibilityLabel).toBe("Sort and group: Project, A → Z");
    expect(textContent(trigger)).toBe("Project");
    expect(collectElements(trigger, (el) => el.type === SortIcon)).toHaveLength(1);
    expect(collectElements(trigger, (el) => el.type === SortDirectionIcon && el.props?.dir === "asc")).toHaveLength(1);
    const sortSheets = collectElements(initial, (el) => el.type === SortSheet);
    expect(sortSheets).toHaveLength(1);
    expect(sortSheets[0]!.props?.open).toBe(false);
    expect(collectElements(flatListContent(overviewList(initial).props!), (el) => el.type === SortSheet)).toEqual([]);

    // Compact (mobile 390px) defaults to status-first grouping and shrinks the trigger to an icon-only button
    // so the search box gets full width, while keeping the full spoken accessibilityLabel and muted default icon color.
    const compactDefaultTree = await renderOverview(data, undefined, { compact: true });
    const compactDefaultTrigger = collectElements(
      compactDefaultTree,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"),
    )[0]!;
    expect(compactDefaultTrigger.props?.accessibilityLabel).toBe("Sort and group: Status, Needs you first");
    expect(collectElements(compactDefaultTrigger, (el) => el.type === "Text")).toEqual([]);
    expect(collectElements(compactDefaultTrigger, (el) => el.type === SortIcon)[0]!.props?.color).toBe(theme.colors.foregroundMuted);
    expect(collectElements(compactDefaultTrigger, (el) => el.type === SortDirectionIcon)[0]!.props).toMatchObject({ dir: "asc", color: theme.colors.foregroundMuted });
    const compactSortStyle = compactDefaultTrigger.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    expect(compactSortStyle({ pressed: false, hovered: true, focused: true })).toEqual(
      expect.arrayContaining([mockStyles.sortTrigger, mockStyles.controlHovered, mockStyles.focused]),
    );

    // Tap trigger -> opens SortSheet.
    (trigger!.props!.onPress as () => void)();
    const openTree = await renderOverview(data);
    const openSheet = collectElements(openTree, (el) => el.type === SortSheet)[0]!;
    expect(openSheet.props?.open).toBe(true);

    // Switch to Host grouping -> sections become local, homelab.
    (openSheet.props!.onChange as (next: { by: string; dir: string }) => void)({ by: "host", dir: "asc" });
    (openSheet.props!.onClose as () => void)();
    const hostTree = await renderOverview(data);
    expect(collectElements(hostTree, (el) => el.type === WorkspaceSection).map((el) => (el.props!.section as { title?: string }).title)).toEqual([
      "local",
      "homelab",
    ]);
    const hostTrigger = collectElements(
      hostTree,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"),
    )[0];
    expect(hostTrigger!.props?.accessibilityLabel).toBe("Sort and group: Host, Local first (A → Z)");
    expect(textContent(hostTrigger)).toBe("Host");

    // In compact mode with a non-default sort active, the icon-only trigger highlights with accent tone and keeps the updated spoken label.
    const compactHostTree = await renderOverview(data, undefined, { compact: true });
    const compactHostTrigger = collectElements(
      compactHostTree,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"),
    )[0]!;
    expect(compactHostTrigger.props?.accessibilityLabel).toBe("Sort and group: Host, Local first (A → Z)");
    expect(collectElements(compactHostTrigger, (el) => el.type === "Text")).toEqual([]);
    expect(collectElements(compactHostTrigger, (el) => el.type === SortIcon)[0]!.props?.color).toBe("accent");
    expect(collectElements(compactHostTrigger, (el) => el.type === SortDirectionIcon)[0]!.props?.color).toBe("accent");

    // When all panes close leaving only empty workspace(s) while a non-project sort is active,
    // the screen falls back to default project grouping so empty workspaces stay reachable instead of showing an empty dead-end.
    const emptyWorkspaceData = {
      ...data,
      workspaces: [
        {
          workspaceId: "hc:ws:empty",
          number: 1,
          label: "empty-project",
          focused: true,
          cwd: "/Users/yue/Repo/empty-project",
          status: "idle",
          backend: "herdr-core" as const,
          tabs: [],
        },
      ],
    };
    const emptyAfterHostTree = await renderOverview(emptyWorkspaceData);
    expect(collectElements(emptyAfterHostTree, (el) => el.type === WorkspaceSection).map((el) => (el.props!.section as { title?: string }).title)).toEqual([
      "empty-project",
    ]);
    expect(overviewList(emptyAfterHostTree).props?.ListEmptyComponent).toBeNull();

    // Remounting (simulating returning from a chat) preserves the persisted sort selection across navigation.
    resetHooks();
    const remountedTree = await renderOverview(data);
    const remountedTrigger = collectElements(
      remountedTree,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"),
    )[0];
    expect(remountedTrigger!.props?.accessibilityLabel).toBe("Sort and group: Host, Local first (A → Z)");

    // Clearing the session store resets back to default Project ascending.
    resetOverviewState();
    resetHooks();
    const freshTree = await renderOverview(data);
    const freshTrigger = collectElements(
      freshTree,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"),
    )[0];
    expect(freshTrigger!.props?.accessibilityLabel).toBe("Sort and group: Project, A → Z");
  });

  it("persists filter, hostFilter, backendFilter, search, and sort across remounts and resets vanished host/backend filters once data loads", async () => {
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      backends: {
        mode: "auto",
        herdrCore: { enabled: true, available: true, version: "0.5.0", terminals: 2 },
        tmux: { enabled: true, available: true, version: "3.4", sessions: 1 },
      },
      workspaces: [
        {
          workspaceId: "hc:ws:1",
          number: 1,
          label: "paseo-mux",
          focused: true,
          cwd: "/Users/yue/Repo/paseo-mux",
          status: "idle",
          backend: "herdr-core",
          tabs: [
            {
              tabId: "hc:tab:1",
              number: 1,
              label: "t1",
              focused: true,
              status: "idle",
              agents: [
                piAgent("hc:t1", { backend: "herdr-core", status: "working", title: "Local work" }),
                piAgent("hc:homelab/t2", { backend: "herdr-core", status: "working", title: "Homelab work" }),
              ],
            },
          ],
        },
        {
          workspaceId: "tmux:ws:2",
          number: 2,
          label: "paseo-mux",
          focused: false,
          cwd: "/Users/yue/Repo/paseo-mux",
          status: "idle",
          backend: "tmux",
          tabs: [
            {
              tabId: "tmux:tab:1",
              number: 1,
              label: "t1",
              focused: false,
              status: "idle",
              agents: [piAgent("tmux:%1", { backend: "tmux", status: "idle", title: "Tmux idle" })],
            },
          ],
        },
      ],
    };

    const host = { id: "daemon-1", label: "Mac" };
    let tree = await renderOverview(data, { host });
    const workingChip = collectElements(tree, (el) => el.type === Chip && el.props?.label === "Working")[0]!;
    (workingChip.props!.onPress as () => void)();
    const filterSheet = collectElements(tree, (el) => el.type === FilterSheet)[0]!;
    (filterSheet.props!.onChangeHost as (host: string) => void)("homelab");
    (filterSheet.props!.onChangeBackend as (backend: string) => void)("herdr-core");
    const searchInput = collectElements(tree, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0]!;
    (searchInput.props!.onChangeText as (v: string) => void)("Homelab");
    const sortSheet = collectElements(tree, (el) => el.type === SortSheet)[0]!;
    (sortSheet.props!.onChange as (s: { by: string; dir: string }) => void)({ by: "activity", dir: "desc" });

    // Simulate navigating away and remounting while query data is briefly loading (undefined): persisted values must NOT be wiped.
    resetHooks();
    await renderOverview(undefined, { host });

    // Data arrives: all 5 controls remain restored.
    tree = await renderOverview(data, { host });
    expect(collectElements(tree, (el) => el.type === Chip && el.props?.label === "Working")[0]!.props?.selected).toBe(true);
    const restoredFilterSheet = collectElements(tree, (el) => el.type === FilterSheet)[0]!;
    expect(restoredFilterSheet.props?.hostFilter).toBe("homelab");
    expect(restoredFilterSheet.props?.backendFilter).toBe("herdr-core");
    expect(collectElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear host filter: homelab")).toHaveLength(1);
    expect(collectElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear backend filter: herdr-core")).toHaveLength(1);
    expect(collectElements(tree, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0]!.props?.value).toBe("Homelab");
    const sortTrigger = collectElements(
      tree,
      (el) => el.type === "Pressable" && typeof el.props?.accessibilityLabel === "string" && (el.props.accessibilityLabel as string).startsWith("Sort and group:"),
    )[0]!;
    expect(sortTrigger.props?.accessibilityLabel).toBe("Sort and group: Activity, Newest first");

    // When homelab disappears and only tmux remains, persisted hostFilter & backendFilter gracefully reset to "all".
    const narrowedData = {
      ...data,
      backends: {
        mode: "tmux",
        herdrCore: { enabled: false, available: false, terminals: 0 },
        tmux: { enabled: true, available: true, version: "3.4", sessions: 1 },
      },
      workspaces: [data.workspaces[1]!],
    };
    await renderOverview(narrowedData, { host });
    // Even if homelab returns later, the vanished filters were reset rather than silently re-engaging.
    resetHooks();
    const afterReturn = await renderOverview(data, { host });
    const afterReturnFilterSheet = collectElements(afterReturn, (el) => el.type === FilterSheet)[0]!;
    expect(afterReturnFilterSheet.props?.hostFilter).toBe("all");
    expect(afterReturnFilterSheet.props?.backendFilter).toBe("all");
    expect(collectElements(afterReturn, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Filter panes")).toHaveLength(1);
    // Still preserves valid filter, search, and sort.
    expect(collectElements(afterReturn, (el) => el.type === Chip && el.props?.label === "Working")[0]!.props?.selected).toBe(true);
    expect(collectElements(afterReturn, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0]!.props?.value).toBe("Homelab");
  });

  it("forwards a merged project group's SectionNewTarget from WorkspaceSection + to NewSheet", async () => {
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: [
        {
          workspaceId: "hc:ws:1",
          number: 1,
          label: "paseo-mux",
          focused: true,
          cwd: "/Users/yue/Repo/paseo-mux",
          status: "idle",
          backend: "herdr-core",
          tabs: [{ tabId: "t1", number: 1, label: "t1", focused: true, status: "idle", agents: [piAgent("hc:t1", { backend: "herdr-core" })] }],
        },
        {
          workspaceId: "tmux:ws:2",
          number: 2,
          label: "paseo-mux",
          focused: false,
          cwd: "/Users/yue/Repo/paseo-mux",
          status: "idle",
          backend: "tmux",
          tabs: [{ tabId: "t2", number: 1, label: "t2", focused: false, status: "idle", agents: [piAgent("tmux:%1", { backend: "tmux" })] }],
        },
      ],
    };
    let tree = await renderOverview(data);
    const sectionEl = collectElements(tree, (el) => el.type === WorkspaceSection)[0]!;
    const section = sectionEl.props!.section as { newTarget?: unknown };
    expect(section.newTarget).toEqual({
      kind: "folder",
      folder: "/Users/yue/Repo/paseo-mux",
      workspaceIds: ["hc:ws:1", "tmux:ws:2"],
    });
    (sectionEl.props!.onNew as (id: string | null, target?: unknown) => void)(null, section.newTarget);
    tree = await renderOverview(data);
    const newSheet = collectElements(tree, (el) => el.type === NewSheet)[0]!;
    expect(newSheet.props?.open).toBe(true);
    expect(newSheet.props?.initialWorkspaceId).toBeNull();
    expect(newSheet.props?.initialTarget).toEqual({
      kind: "folder",
      folder: "/Users/yue/Repo/paseo-mux",
      workspaceIds: ["hc:ws:1", "tmux:ws:2"],
    });
  });

  it("renders unified h2 accessible WorkspaceSection headers across all 5 grouping modes, omits + on non-project dimensions, and avoids redundant PaneRow badges", async () => {
    const wsModPath = "../client/ui/workspace-section.js";
    const actualMod = (await vi.importActual(wsModPath)) as {
      WorkspaceSection: { type: (props: Record<string, unknown>) => unknown };
    };
    const RealWorkspaceSection = actualMod.WorkspaceSection;

    const workspaces: OverviewWorkspace[] = [
      {
        workspaceId: "hc:ws:1",
        number: 1,
        label: "paseo-mux",
        focused: true,
        cwd: "/Users/yue/Repo/paseo-mux",
        status: "idle",
        backend: "herdr-core",
        tabs: [
          {
            tabId: "hc:tab:1",
            number: 1,
            label: "t1",
            focused: true,
            status: "idle",
            agents: [
              piAgent("hc:t1", { backend: "herdr-core", lastActivityAt: "2026-12-12T11:55:00Z" }),
              piAgent("hc:homelab/t2", { backend: "herdr-core", lastActivityAt: "2026-12-12T11:50:00Z" }),
            ],
          },
        ],
      },
      {
        workspaceId: "tmux:ws:2",
        number: 2,
        label: "paseo-mux",
        focused: false,
        cwd: "/Users/yue/Repo/paseo-mux",
        status: "idle",
        backend: "tmux",
        tabs: [
          {
            tabId: "tmux:tab:1",
            number: 1,
            label: "t1",
            focused: false,
            status: "idle",
            agents: [piAgent("tmux:%1", { backend: "tmux", lastActivityAt: "2026-12-12T11:45:00Z" })],
          },
        ],
      },
    ];

    const renderGroup = (by: "project" | "host" | "agent" | "backend" | "activity", sectionIndex = 0) => {
      const section = paneSections(workspaces, "all", "", "all", "all", { by }, { referenceNowMs: Date.parse("2026-12-12T12:00:00Z") })[sectionIndex]!;
      const onNew = vi.fn();
      const tree = RealWorkspaceSection.type({
        section,
        skewMs: 0,
        multiHost: true,
        multiBackend: true,
        canEnablePiInput: false,
        compact: false,
        theme,
        styles: mockStyles,
        navigation: {},
        onChanged: vi.fn(),
        onMore: vi.fn(),
        onNew,
      });
      return { tree, section, onNew };
    };

    const assertUnifiedAccessibleHeader = (tree: unknown, expectedTitle: string, expectedA11yLabel: string) => {
      const headers = collectElements(tree, (el) => el.props?.accessibilityRole === "header");
      expect(headers).toHaveLength(1);
      const headerEl = headers[0]!;
      expect(headerEl.type).toBe("View");
      expect(headerEl.props?.accessible).toBe(true);
      expect(headerEl.props?.accessibilityLabel).toBe(expectedA11yLabel);
      const h2Texts = collectElements(
        headerEl,
        (el) => el.type === "Text" && Array.isArray(el.props?.style) && el.props.style.includes(mockStyles.h2),
      );
      expect(h2Texts).toHaveLength(1);
      expect(textContent(h2Texts[0])).toBe(expectedTitle);
      return headerEl;
    };

    // Project: unified h2 title + decorative HostBadge & xs backend Badges, shows "+", hides row project tag.
    const project = renderGroup("project");
    assertUnifiedAccessibleHeader(project.tree, "paseo-mux", "local, homelab / paseo-mux, herdr-core, tmux");
    const plusBtn = collectElements(project.tree, (el) => el.type === IconButton && el.props?.icon === "Plus");
    expect(plusBtn).toHaveLength(1);
    (plusBtn[0]!.props!.onPress as () => void)();
    expect(project.onNew).toHaveBeenCalledWith(null, {
      kind: "folder",
      folder: "/Users/yue/Repo/paseo-mux",
      workspaceIds: ["hc:ws:1", "tmux:ws:2"],
    });
    const projectRow = collectElements(project.tree, (el) => el.type === PaneRow)[0]!;
    expect(projectRow.props).toMatchObject({ showRowProject: false, showRowHost: true, showRowBackend: true, hideRowHarness: false });

    // Host (local & remote): unified h2 title with HostIcon (not 12px HostBadge pill), no "+", row hides host.
    const localHost = renderGroup("host", 0);
    const localHeader = assertUnifiedAccessibleHeader(localHost.tree, "local", "local");
    expect(collectElements(localHeader, (el) => el.type === HostBadge)).toEqual([]);
    expect(collectElements(localHeader, (el) => el.type === HostIcon)[0]!.props).toEqual({
      remote: false,
      color: theme.colors.foregroundMuted,
      size: 14,
    });
    expect(collectElements(localHost.tree, (el) => el.type === IconButton && el.props?.icon === "Plus")).toEqual([]);
    expect(collectElements(localHost.tree, (el) => el.type === PaneRow)[0]!.props).toMatchObject({ showRowProject: true, showRowHost: false, showRowBackend: true, hideRowHarness: false });

    const remoteHost = renderGroup("host", 1);
    const remoteHeader = assertUnifiedAccessibleHeader(remoteHost.tree, "homelab", "homelab");
    expect(collectElements(remoteHeader, (el) => el.type === HostIcon)[0]!.props).toEqual({
      remote: true,
      color: "accent",
      size: 14,
    });

    // Agent: unified h2 title with AgentGroupBadge, no "+", row hides harness text and shows project/host/backend.
    const agentGroup = renderGroup("agent");
    const agentHeader = assertUnifiedAccessibleHeader(agentGroup.tree, "Pi", "Pi");
    expect(collectElements(agentHeader, (el) => el.type === AgentGroupBadge)).toHaveLength(1);
    expect(collectElements(agentGroup.tree, (el) => el.type === IconButton && el.props?.icon === "Plus")).toEqual([]);
    expect(collectElements(agentGroup.tree, (el) => el.type === PaneRow)[0]!.props).toMatchObject({ showRowProject: true, showRowHost: true, showRowBackend: true, hideRowHarness: true });

    // Backend: unified h2 title with BackendIcon (not 12px Badge pill), no "+", row hides backend and shows project/host.
    const backend = renderGroup("backend");
    const backendHeader = assertUnifiedAccessibleHeader(backend.tree, "herdr-core", "herdr-core");
    expect(collectElements(backendHeader, (el) => el.type === Badge)).toEqual([]);
    expect(collectElements(backendHeader, (el) => el.type === BackendIcon)[0]!.props).toEqual({
      backend: "herdr-core",
      color: theme.colors.foregroundMuted,
      size: 14,
    });
    expect(collectElements(backend.tree, (el) => el.type === IconButton && el.props?.icon === "Plus")).toEqual([]);
    expect(collectElements(backend.tree, (el) => el.type === PaneRow)[0]!.props).toMatchObject({ showRowProject: true, showRowHost: true, showRowBackend: false, hideRowHarness: false });

    // Backend fallback (unknown backendKind): still renders unified h2 title with GroupByIcon("backend").
    const unknownBackendTree = RealWorkspaceSection.type({
      section: { ...backend.section, title: "Other", backendKind: null },
      skewMs: 0,
      multiHost: true,
      multiBackend: true,
      canEnablePiInput: false,
      compact: false,
      theme,
      styles: mockStyles,
      navigation: {},
      onChanged: vi.fn(),
      onMore: vi.fn(),
      onNew: vi.fn(),
    });
    const unknownBackendHeader = assertUnifiedAccessibleHeader(unknownBackendTree, "Other", "Other");
    expect(collectElements(unknownBackendHeader, (el) => el.type === GroupByIcon && el.props?.groupBy === "backend")).toHaveLength(1);

    // Activity: unified h2 title with GroupByIcon("activity"), no "+", row shows project/host/backend.
    const activity = renderGroup("activity");
    const activityHeader = assertUnifiedAccessibleHeader(activity.tree, "Active now", "Active now");
    expect(collectElements(activityHeader, (el) => el.type === GroupByIcon && el.props?.groupBy === "activity")).toHaveLength(1);
    expect(collectElements(activity.tree, (el) => el.type === IconButton && el.props?.icon === "Plus")).toEqual([]);
    expect(collectElements(activity.tree, (el) => el.type === PaneRow)[0]!.props).toMatchObject({ showRowProject: true, showRowHost: true, showRowBackend: true, hideRowHarness: false });
  });

  it("coalesces repeated unresolved remote host footnotes into one host-level Banner below sections and enables hideRemoteFootnote", async () => {
    mockRemoteHostsState = {
      ...mockRemoteHostsState,
      supported: true,
      currentServerId: "local-1",
      byMachine: new Map([
        [
          "homelab",
          {
            kind: "unmatched",
          },
        ],
      ]),
    };

    const tree = await renderOverview({
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: [
        ...workspaceWith([piAgent("hc:local-1", { cwd: "/Users/yue/Repo/local-proj" })]),
        {
          workspaceId: "hc:homelab/ws:2",
          number: 2,
          label: "remote-a",
          focused: false,
          cwd: "/home/u/remote-a",
          status: "idle",
          backend: "herdr-core",
          tabs: [{ tabId: "t2", number: 1, label: "t2", focused: false, status: "idle", agents: [piAgent("hc:homelab/r1", { cwd: "/home/u/remote-a" })] }],
        },
        {
          workspaceId: "hc:homelab/ws:3",
          number: 3,
          label: "remote-b",
          focused: false,
          cwd: "/home/u/remote-b",
          status: "idle",
          backend: "herdr-core",
          tabs: [{ tabId: "t3", number: 1, label: "t3", focused: false, status: "idle", agents: [piAgent("hc:homelab/r2", { cwd: "/home/u/remote-b" })] }],
        },
      ],
    });

    const sectionEls = collectElements(tree, (el) => el.type === WorkspaceSection);
    expect(sectionEls).toHaveLength(3);
    for (const sectionEl of sectionEls) {
      expect(sectionEl.props?.hideRemoteFootnote).toBe(true);
    }

    // Option A: Overview keeps the footer clean without stacked per-host unmatched banners; remote agent pairing lives in PaneSheet and Settings.
    expect(overviewList(tree).props?.ListFooterComponent).toBeUndefined();
  });

  it("wraps WorkspaceSection project header with 3 backends and never hardcodes flexShrink: 0 on backend badges (#251)", async () => {
    const wsModPath = "../client/ui/workspace-section.js";
    const stylesModPath = "../client/ui/styles.js";
    const [{ WorkspaceSection: RealWorkspaceSection }, { useStyles: realUseStyles }] = (await Promise.all([
      vi.importActual(wsModPath),
      vi.importActual(stylesModPath),
    ])) as [
      { WorkspaceSection: { type: (props: Record<string, unknown>) => unknown } },
      { useStyles: (t: Record<string, unknown>, compact: boolean) => Record<string, Record<string, unknown>> },
    ];

    const realCompactStyles = realUseStyles(
      {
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
      },
      true,
    );

    // Header row and badge group must wrap so 3 backend badges never crush the workspace title on 375pt mobile viewports.
    expect(realCompactStyles.headerTitleRow).toMatchObject({
      flexDirection: "row",
      flexWrap: "wrap",
      flex: 1,
      minWidth: 0,
    });
    expect(realCompactStyles.headerTitleLead).toMatchObject({
      flexDirection: "row",
      flexShrink: 1,
      minWidth: 0,
      maxWidth: "100%",
    });
    expect(realCompactStyles.headerBadges).toMatchObject({
      flexDirection: "row",
      flexWrap: "wrap",
      flexShrink: 1,
      minWidth: 0,
      maxWidth: "100%",
    });

    const workspaces: OverviewWorkspace[] = [
      {
        workspaceId: "hc:ws:1",
        number: 1,
        label: "my-awesome-project",
        focused: true,
        cwd: "/Users/yue/Repo/my-awesome-project",
        status: "idle",
        backend: "herdr-core",
        tabs: [{ tabId: "hc:t1", number: 1, label: "t1", focused: true, status: "idle", agents: [piAgent("hc:p1", { backend: "herdr-core", cwd: "/Users/yue/Repo/my-awesome-project" })] }],
      },
      {
        workspaceId: "rex:ws:2",
        number: 2,
        label: "my-awesome-project",
        focused: false,
        cwd: "/Users/yue/Repo/my-awesome-project",
        status: "idle",
        backend: "rex",
        tabs: [{ tabId: "rex:t1", number: 1, label: "t1", focused: false, status: "idle", agents: [piAgent("rex:p1", { backend: "rex", cwd: "/Users/yue/Repo/my-awesome-project" })] }],
      },
      {
        workspaceId: "tmux:ws:3",
        number: 3,
        label: "my-awesome-project",
        focused: false,
        cwd: "/Users/yue/Repo/my-awesome-project",
        status: "idle",
        backend: "tmux",
        tabs: [{ tabId: "tmux:t1", number: 1, label: "t1", focused: false, status: "idle", agents: [piAgent("tmux:%1", { backend: "tmux", cwd: "/Users/yue/Repo/my-awesome-project" })] }],
      },
    ];

    const section = paneSections(workspaces, "all", "", "all", "all", { by: "project" })[0]!;
    expect(section.backends).toEqual(["herdr-core", "rex", "tmux"]);

    const tree = RealWorkspaceSection.type({
      section,
      skewMs: 0,
      multiHost: false,
      multiBackend: true,
      canEnablePiInput: false,
      compact: true,
      theme,
      styles: realCompactStyles,
      navigation: {},
      onChanged: vi.fn(),
      onMore: vi.fn(),
      onNew: vi.fn(),
    });

    const header = collectElements(tree, (el) => el.props?.accessibilityRole === "header")[0]!;
    expect(header.props?.accessibilityLabel).toBe("my-awesome-project, herdr-core, Rex (Experimental), tmux");
    expect(header.props?.style).toBe(realCompactStyles.headerTitleRow);

    const badges = collectElements(header, (el) => el.type === Badge);
    expect(badges.map((b) => b.props?.label)).toEqual(["herdr-core", "Rex (Experimental)", "tmux"]);
    for (const badge of badges) {
      expect(badge.props?.style).not.toEqual(expect.objectContaining({ flexShrink: 0 }));
    }
  });

  it("renders blocked banner variants for 1, 2–3, and >3 blocked agents and opens the exact target without sending keys", async () => {
    const blockedBannerModPath = "../client/ui/blocked-banner.js";
    const { BlockedBannerRow, BlockedBannerSingleBody, blockedBannerItemParts } = (await import(blockedBannerModPath)) as {
      BlockedBannerRow: { type: (props: Record<string, unknown>) => unknown };
      BlockedBannerSingleBody: { type: (props: Record<string, unknown>) => unknown };
      blockedBannerItemParts: (item: unknown, nowMs: number) => { label: string; project: string; since: string | null; meta: string };
    };
    const nowIso = "2026-12-12T12:00:00Z";
    const baseData = (agents: OverviewAgent[]) => ({
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      serverNow: nowIso,
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith(agents),
    });

    // 1 blocked agent: single "Open" button only (no Show/Next), tapping opens that agent directly.
    const oneAgent = piAgent("hc:b1", { status: "blocked", title: "Alpha", stateChangedAt: "2026-12-12T11:57:00Z", cwd: "/repo/alpha" });
    const oneTree = await renderOverview(baseData([oneAgent]), undefined, { compact: true });
    const oneBanner = collectElements(oneTree, (el) => el.type === Banner && el.props?.title === "1 agent needs you")[0]!;
    expect(oneBanner).toBeDefined();
    const oneButtons = collectElements(oneBanner.props?.action, (el) => el.type === Button);
    expect(oneButtons.map((b) => b.props?.label)).toEqual(["Open"]);
    expect(oneBanner.props?.children).toBeDefined();
    (oneButtons[0]!.props!.onPress as () => void)();
    expect(openAgentSpy).toHaveBeenCalledTimes(1);
    expect(openAgentSpy).toHaveBeenCalledWith(expect.objectContaining({ terminalId: "hc:b1" }), "Alpha");

    // Single-body leaf renders label, project, relative time, and optional summaryRow slot.
    const singleBodyEl = oneBanner.props?.children as ElementNode;
    expect(singleBodyEl.type).toBe(BlockedBannerSingleBody);
    const singleRendered = BlockedBannerSingleBody.type({
      item: singleBodyEl.props!.item,
      skewMs: 0,
      summaryRow: { type: "Text", props: { children: "Approve bash rm?" } },
      styles: mockStyles,
    });
    expect(textContent(singleRendered)).toContain("Approve bash rm?");

    // 2–3 blocked agents: renders tappable rows (no Show/Next buttons) that open each specific agent directly.
    openAgentSpy.mockClear();
    resetHooks();
    const threeAgents = [
      piAgent("hc:b1", { status: "blocked", title: "Alpha", paneNumber: 1, stateChangedAt: "2026-12-12T11:58:00Z", stateChangedExact: true }),
      piAgent("hc:b2", { status: "blocked", title: "Beta", paneNumber: 2, stateChangedAt: "2026-12-12T11:55:00Z", stateChangedExact: true }),
      piAgent("hc:b3", { status: "blocked", title: "Gamma", paneNumber: 3, stateChangedAt: "2026-12-12T11:50:00Z", stateChangedExact: true }),
    ];
    const threeTree = await renderOverview(baseData(threeAgents), undefined, { compact: true });
    const threeBanner = collectElements(threeTree, (el) => el.type === Banner && el.props?.title === "3 agents need you")[0]!;
    expect(threeBanner).toBeDefined();
    expect(collectElements(threeBanner.props?.action, (el) => el.type === Button)).toEqual([]);
    const threeRows = collectElements(threeBanner.props?.children, (el) => el.type === BlockedBannerRow);
    expect(threeRows).toHaveLength(3);
    // Tapping row 2 opens specifically hc:b2 (not always the first agent).
    const row2Item = threeRows[1]!.props!.item;
    (threeRows[1]!.props!.onPress as (item: unknown) => void)(row2Item);
    expect(openAgentSpy).toHaveBeenCalledTimes(1);
    expect(openAgentSpy).toHaveBeenCalledWith(expect.objectContaining({ terminalId: "hc:b2" }), "Beta");

    // Verify BlockedBannerRow parts include agent label, project/cwd basename, relative stateChangedAt time, and summaryRow slot.
    const parts = blockedBannerItemParts(row2Item, Date.parse(nowIso));
    expect(parts).toEqual({ label: "Beta", project: "main", since: "5m ago", meta: "main · 5m ago" });
    const rowRendered = BlockedBannerRow.type({
      item: row2Item,
      skewMs: 0,
      onPress: vi.fn(),
      summaryRow: { type: "Text", props: { children: "Run npm test?" } },
      theme,
      styles: mockStyles,
    });
    expect(textContent(rowRendered)).toContain("Run npm test?");

    // Unmatched remote blocked agent falls back to filtering/focusing without calling openAgent.
    openAgentSpy.mockClear();
    resetHooks();
    mockRemoteHostsState = {
      ...mockRemoteHostsState,
      supported: true,
      byMachine: new Map([["homelab", { kind: "unmatched" }]]),
    };
    const remoteBlocked = piAgent("hc:homelab/b9", { status: "blocked", title: "Remote Blocked" });
    const remoteTree = await renderOverview(baseData([remoteBlocked]), undefined, { compact: true });
    const remoteBanner = collectElements(remoteTree, (el) => el.type === Banner && el.props?.title === "1 agent needs you")[0]!;
    const remoteOpenBtn = collectElements(remoteBanner.props?.action, (el) => el.type === Button)[0]!;
    (remoteOpenBtn.props!.onPress as () => void)();
    expect(openAgentSpy).not.toHaveBeenCalled();
    const afterFallback = await renderOverview(baseData([remoteBlocked]), undefined, { compact: true });
    expect(collectElements(afterFallback, (el) => el.type === Banner && el.props?.title === "Focused: Remote Blocked")).toHaveLength(1);

    // >3 blocked agents (5): renders first 3 tappable rows + "Show all 5" button, and clears any active search.
    resetOverviewState();
    resetHooks();
    const fiveAgents = [1, 2, 3, 4, 5].map((n) =>
      piAgent(`hc:m${n}`, { status: "blocked", title: `Agent ${n}`, paneNumber: n }),
    );
    const fiveTreeBeforeSearch = await renderOverview(baseData(fiveAgents), undefined, { compact: true });
    const searchInput = collectElements(fiveTreeBeforeSearch, (el) => el.type === "TextInput")[0]!;
    (searchInput.props!.onChangeText as (next: string) => void)("non-matching-query");
    const fiveTree = await renderOverview(baseData(fiveAgents), undefined, { compact: true });
    const fiveBanner = collectElements(fiveTree, (el) => el.type === Banner && el.props?.title === "5 agents need you")[0]!;
    expect(collectElements(fiveBanner.props?.children, (el) => el.type === BlockedBannerRow)).toHaveLength(3);
    const showAllButtons = collectElements(fiveBanner.props?.action, (el) => el.type === Button);
    expect(showAllButtons.map((b) => b.props?.label)).toEqual(["Show all 5"]);
    (showAllButtons[0]!.props!.onPress as () => void)();
    const afterShowAll = await renderOverview(baseData(fiveAgents), undefined, { compact: true });
    // Banner hides once filter is set to "blocked", and active search is cleared so all 5 blocked agents render.
    expect(collectElements(afterShowAll, (el) => el.type === Banner && el.props?.title === "5 agents need you")).toEqual([]);
    expect(collectElements(afterShowAll, (el) => el.type === "TextInput")[0]!.props?.value).toBe("");
    const afterShowAllSections = collectElements(afterShowAll, (el) => el.type === WorkspaceSection);
    expect(afterShowAllSections).toHaveLength(1);
    expect((afterShowAllSections[0]!.props!.section as { items: unknown[] }).items).toHaveLength(5);

    // Desktop (wide) keeps ACTION_JUMP_NEXT_BLOCKED Shortcut badge across 1, 2–3, and >3 blocked banner variants (compact omits it).
    for (const group of [[oneAgent], threeAgents, fiveAgents]) {
      resetOverviewState();
      resetHooks();
      const wideBanner = collectElements(
        await renderOverview(baseData(group), undefined, { compact: false }),
        (el) => el.type === Banner && typeof el.props?.title === "string" && /agent(s)? needs? you/.test(el.props.title),
      )[0]!;
      expect(
        collectElements(wideBanner.props?.action, (el) => el.type === "Shortcut" && el.props?.action === ACTION_JUMP_NEXT_BLOCKED),
      ).toHaveLength(1);
      resetOverviewState();
      resetHooks();
      const compactBanner = collectElements(
        await renderOverview(baseData(group), undefined, { compact: true }),
        (el) => el.type === Banner && typeof el.props?.title === "string" && /agent(s)? needs? you/.test(el.props.title),
      )[0]!;
      expect(collectElements(compactBanner.props?.action, (el) => el.type === "Shortcut")).toEqual([]);
    }

    // Lower-bound stateChangedExact=false renders "≥ 5m" instead of an exact "5m ago".
    const approxAgent = piAgent("hc:approx", {
      status: "blocked",
      title: "Approx",
      stateChangedAt: "2026-12-12T11:55:00Z",
      stateChangedExact: false,
    });
    expect(
      blockedBannerItemParts(
        { agent: approxAgent, workspace: { id: "hc:ws:1", number: 1, label: "main", cwd: "/repo" }, tab: { id: "t1", number: 1, label: "t1" }, tabPanes: 1 },
        Date.parse(nowIso),
      ),
    ).toEqual({ label: "Approx", project: "main", since: "≥ 5m", meta: "main · ≥ 5m" });
  });

  it("collapses Idle by default under status grouping, never collapses unknown status, and preserves explicit sort across compact <-> wide switches", async () => {
    const wsModPath = "../client/ui/workspace-section.js";
    const actualMod = (await vi.importActual(wsModPath)) as {
      WorkspaceSection: { type: (props: Record<string, unknown>) => unknown };
    };
    const RealWorkspaceSection = actualMod.WorkspaceSection;

    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      serverNow: "2026-12-12T12:00:00Z",
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([
        piAgent("hc:b1", { status: "blocked", title: "Blocked", paneNumber: 1 }),
        piAgent("hc:i1", { status: "idle", title: "Idle One", paneNumber: 2 }),
        piAgent("hc:i2", { status: "idle", title: "Idle Two", paneNumber: 3 }),
        piAgent("hc:u1", { status: "unknown", title: "Unknown One", paneNumber: 4 }),
      ]),
    };

    // Compact starts in status grouping: Needs you -> Idle (collapsed) -> Status unknown (NEVER collapsed).
    const compactTree = await renderOverview(data, undefined, { compact: true });
    const compactSections = collectElements(compactTree, (el) => el.type === WorkspaceSection);
    expect(compactSections.map((el) => (el.props!.section as { title?: string }).title)).toEqual([
      "Needs you",
      "Idle",
      "Status unknown",
    ]);
    const idleEl = compactSections[1]!;
    const unknownEl = compactSections[2]!;
    expect(idleEl.props).toMatchObject({ collapsible: true, collapsed: true });
    expect(unknownEl.props).toMatchObject({ collapsible: false, collapsed: false });

    // Real WorkspaceSection hides PaneRows when collapsed and shows count + aria-expanded=false, while unknown always renders its row.
    const collapsedIdleRendered = RealWorkspaceSection.type({
      section: idleEl.props!.section,
      skewMs: 0,
      multiHost: false,
      multiBackend: false,
      canEnablePiInput: false,
      collapsible: true,
      collapsed: true,
      onToggleCollapse: idleEl.props!.onToggleCollapse,
      compact: true,
      theme,
      styles: mockStyles,
      navigation: {},
      onChanged: vi.fn(),
      onMore: vi.fn(),
      onNew: vi.fn(),
    });
    expect(collectElements(collapsedIdleRendered, (el) => el.type === PaneRow)).toEqual([]);
    const toggleBtn = collectElements(collapsedIdleRendered, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "button")[0]!;
    expect(toggleBtn.props?.accessibilityLabel).toBe("Idle, 2 agents");
    expect(toggleBtn.props?.["aria-expanded"]).toBe(false);

    const unknownRendered = RealWorkspaceSection.type({
      section: unknownEl.props!.section,
      skewMs: 0,
      multiHost: false,
      multiBackend: false,
      canEnablePiInput: false,
      collapsible: false,
      collapsed: false,
      compact: true,
      theme,
      styles: mockStyles,
      navigation: {},
      onChanged: vi.fn(),
      onMore: vi.fn(),
      onNew: vi.fn(),
    });
    expect(collectElements(unknownRendered, (el) => el.type === PaneRow)).toHaveLength(1);

    // Tapping Idle expands it and persists in session state.
    (idleEl.props!.onToggleCollapse as () => void)();
    const expandedTree = await renderOverview(data, undefined, { compact: true });
    const expandedIdle = collectElements(expandedTree, (el) => el.type === WorkspaceSection)[1]!;
    expect(expandedIdle.props).toMatchObject({ collapsible: true, collapsed: false });

    // Under filter === "idle" or active search, Idle is forced expanded and non-collapsible (no dead collapse toggle).
    resetOverviewState();
    resetHooks();
    const freshCompact = await renderOverview(data, undefined, { compact: true });
    const idleChip = collectElements(freshCompact, (el) => el.type === Chip && el.props?.label === "Idle")[0]!;
    (idleChip.props!.onPress as () => void)();
    const idleFiltered = await renderOverview(data, undefined, { compact: true });
    const idleFilteredSection = collectElements(idleFiltered, (el) => el.type === WorkspaceSection)[0]!;
    expect(idleFilteredSection.props).toMatchObject({ collapsible: false, collapsed: false, onToggleCollapse: undefined });

    resetOverviewState();
    resetHooks();
    const searchTreeStart = await renderOverview(data, undefined, { compact: true });
    (collectElements(searchTreeStart, (el) => el.type === "TextInput")[0]!.props!.onChangeText as (v: string) => void)("Idle One");
    const searchedTree = await renderOverview(data, undefined, { compact: true });
    const searchedIdleSection = collectElements(searchedTree, (el) => el.type === WorkspaceSection)[0]!;
    expect(searchedIdleSection.props).toMatchObject({ collapsible: false, collapsed: false, onToggleCollapse: undefined });

    // Terminals status section uses "terminal"/"terminals" in its header accessibilityLabel.
    const terminalSection = paneSections(
      workspaceWith([
        piAgent("hc:sh1", { plain: true, title: "zsh", kind: null, harness: null, provider: null, paneNumber: 1 }),
        piAgent("hc:sh2", { plain: true, title: "bash", kind: null, harness: null, provider: null, paneNumber: 2 }),
      ]),
      "all",
      "",
      "all",
      "all",
      { by: "status" },
    )[0]!;
    const terminalsRendered = RealWorkspaceSection.type({
      section: terminalSection,
      skewMs: 0,
      multiHost: false,
      multiBackend: false,
      canEnablePiInput: false,
      compact: true,
      theme,
      styles: mockStyles,
      navigation: {},
      onChanged: vi.fn(),
      onMore: vi.fn(),
      onNew: vi.fn(),
    });
    const terminalsHeader = collectElements(terminalsRendered, (el) => el.props?.accessibilityRole === "header")[0]!;
    expect(terminalsHeader.props?.accessibilityLabel).toBe("Terminals, 2 terminals");

    // Reset back to default compact tree before verifying layout switch behavior.
    resetOverviewState();
    resetHooks();
    const compactBeforeWide = await renderOverview(data, undefined, { compact: true });

    // Switching compact -> wide without an explicit sort choice switches to project grouping.
    const wideTree = await renderOverview(data, undefined, { compact: false });
    expect(collectElements(wideTree, (el) => el.type === WorkspaceSection).map((el) => (el.props!.section as { title?: string }).title)).toEqual(["main"]);

    // Explicitly choosing Project on compact is preserved when switching compact -> wide -> compact.
    const sortSheet = collectElements(compactBeforeWide, (el) => el.type === SortSheet)[0]!;
    expect(sortSheet.props?.sort).toEqual({ by: "status", dir: "asc" });
    (sortSheet.props!.onChange as (next: { by: string; dir: string }) => void)({ by: "project", dir: "asc" });
    const compactAfterExplicit = await renderOverview(data, undefined, { compact: true });
    expect(collectElements(compactAfterExplicit, (el) => el.type === WorkspaceSection).map((el) => (el.props!.section as { title?: string }).title)).toEqual(["main"]);
    await renderOverview(data, undefined, { compact: false });
    const compactAfterRoundTrip = await renderOverview(data, undefined, { compact: true });
    expect(collectElements(compactAfterRoundTrip, (el) => el.type === WorkspaceSection).map((el) => (el.props!.section as { title?: string }).title)).toEqual(["main"]);
  });

  it("renders active Host/Backend dismissible pills outside the horizontal Status ScrollView on compact so they never scroll off-screen", async () => {
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      backends: {
        herdrCore: { enabled: true, available: true, terminals: 2 },
        tmux: { enabled: true, available: true, sessions: 1 },
      },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([
        piAgent("hc:t1", { backend: "herdr-core", status: "working" }),
        piAgent("tmux:%1", { backend: "tmux", status: "idle" }),
      ]),
    };

    const initialCompact = await renderOverview(data, undefined, { compact: true });
    const filterSheet = collectElements(initialCompact, (el) => el.type === FilterSheet)[0]!;
    (filterSheet.props!.onChangeBackend as (next: string) => void)("tmux");

    const filteredCompact = await renderOverview(data, undefined, { compact: true });
    const scrollViews = collectElements(filteredCompact, (el) => el.type === "ScrollView");
    expect(scrollViews).toHaveLength(1);
    // On compact, active backend dismissible pill renders outside the horizontal Status ScrollView.
    expect(
      collectElements(scrollViews[0], (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear backend filter: tmux"),
    ).toEqual([]);
    const clearPill = collectElements(
      filteredCompact,
      (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear backend filter: tmux",
    );
    expect(clearPill).toHaveLength(1);
  });

  it("notification landing names a question or an approval only when the overview knows which it is", async () => {
    for (const [kind, copy] of [["question", "Waiting for an answer"], ["approval", "Waiting for approval"]] as const) {
      const pendingDecision = { kind, summary: "static summary", observedAt: "2026-12-25T08:00:00Z" };
      const data = {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([piAgent("hc:b1", { status: "blocked", title: "Blocked Alpha", pendingDecision })]),
      };
      const params = { filter: "blocked", focus: "hc:b1" };
      await renderOverview(data, undefined, { compact: true, params });
      const tree = await renderOverview(data, undefined, { compact: true, params });
      const focused = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Blocked Alpha")[0]!;
      expect(focused.props?.children).toBe(copy);
    }
  });

  it("notification landing (Case A): keeps blocked filter, shows Waiting for you, opens chat without sending keys, and omits no-op buttons", async () => {
    const blocked = piAgent("hc:b1", { status: "blocked", title: "Blocked Alpha", paseoAgentId: "ag_1" });
    const working = piAgent("hc:w1", { status: "working", title: "Working Beta", paneNumber: 2 });
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([blocked, working]),
    };
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const params = { filter: "blocked", focus: "hc:b1" };

    // First render applies params + runs one-shot reconciliation; second render reflects settled state.
    await renderOverview(data, undefined, { compact: true, params, navigation });
    const tree = await renderOverview(data, undefined, { compact: true, params, navigation });

    // Keeps filter="blocked": "Needs you" chip selected and only the blocked pane is listed.
    const needsYouChip = collectElements(tree, (el) => el.type === Chip && el.props?.label === "Needs you")[0]!;
    expect(needsYouChip.props?.selected).toBe(true);
    const sections = collectElements(tree, (el) => el.type === WorkspaceSection);
    expect(sections).toHaveLength(1);
    expect((sections[0]!.props!.section as { items: Array<{ agent: OverviewAgent }> }).items.map((i) => i.agent.terminalId)).toEqual(["hc:b1"]);

    // Focused banner shows Case A copy + primary Open chat, secondary Details, outline Dismiss.
    const focused = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Blocked Alpha")[0]!;
    expect(focused.props?.tone).toBe("warning");
    expect(focused.props?.children).toBe("Waiting for you");
    const buttons = collectElements(focused.props?.action, (el) => el.type === Button);
    expect(buttons.map((b) => ({ label: b.props?.label, kind: b.props?.kind }))).toEqual([
      { label: "Open chat", kind: "primary" },
      { label: "Details", kind: undefined },
      { label: "Dismiss", kind: "outline" },
    ]);

    // Pressing Open chat delegates to openAgentHandle.open (never sends keys/approvals or mutates filter).
    (buttons[0]!.props!.onPress as () => void)();
    expect(openAgentSpy).toHaveBeenCalledTimes(1);
    expect(openAgentSpy).toHaveBeenCalledWith(expect.objectContaining({ terminalId: "hc:b1" }), "Blocked Alpha");
    expect(navigation.openAgent).not.toHaveBeenCalled();

    // Pressing Details opens PaneSheet for the focused pane.
    (buttons[1]!.props!.onPress as () => void)();
    const withSheet = await renderOverview(data, undefined, { compact: true, params, navigation });
    const sheet = collectElements(withSheet, (el) => el.type === PaneSheet)[0]!;
    expect((sheet.props?.item as { agent: OverviewAgent } | null)?.agent.terminalId).toBe("hc:b1");

    // Pressing Dismiss hides the focused banner.
    (buttons[2]!.props!.onPress as () => void)();
    const afterDismiss = await renderOverview(data, undefined, { compact: true, params, navigation });
    expect(collectElements(afterDismiss, (el) => el.type === Banner && el.props?.title === "Focused: Blocked Alpha")).toEqual([]);

    // Without navigation, omits the primary Open chat button instead of rendering a no-op button.
    resetOverviewState();
    resetHooks();
    await renderOverview(data, undefined, { compact: true, params, navigation: null });
    const noNavTree = await renderOverview(data, undefined, { compact: true, params, navigation: null });
    const noNavBanner = collectElements(noNavTree, (el) => el.type === Banner && el.props?.title === "Focused: Blocked Alpha")[0]!;
    expect(collectElements(noNavBanner.props?.action, (el) => el.type === Button).map((b) => b.props?.label)).toEqual([
      "Details",
      "Dismiss",
    ]);

    // While a remote host is still loading, shows disabled "Checking <host>…" primary button.
    resetOverviewState();
    resetHooks();
    mockRemoteHostsState = {
      ...mockRemoteHostsState,
      supported: true,
      byMachine: new Map([["homelab", { kind: "loading", serverId: "srv_homelab", hostLabel: "Homelab" }]]),
    };
    const remoteLoadingPane = piAgent("hc:homelab/b2", { status: "blocked", title: "Remote Loading", paseoAgentId: null });
    const remoteLoadingData = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([remoteLoadingPane]),
    };
    const remoteParams = { filter: "blocked", focus: "hc:homelab/b2" };
    await renderOverview(remoteLoadingData, undefined, { compact: true, params: remoteParams, navigation });
    const loadingTree = await renderOverview(remoteLoadingData, undefined, { compact: true, params: remoteParams, navigation });
    const loadingBanner = collectElements(loadingTree, (el) => el.type === Banner && el.props?.title === "Focused: Remote Loading")[0]!;
    const loadingBtns = collectElements(loadingBanner.props?.action, (el) => el.type === Button);
    expect(loadingBtns.map((b) => ({ label: b.props?.label, disabled: Boolean(b.props?.disabled) }))).toEqual([
      { label: "Checking Homelab…", disabled: true },
      { label: "Details", disabled: false },
      { label: "Dismiss", disabled: false },
    ]);
  });

  it("notification landing (remote Case A): primary Open chat uses matched ready remote host path with serverId", async () => {
    const remoteTarget: RemoteHostTargetState & { readonly serverId: string } = {
      serverId: "srv_homelab",
      muxCapable: true,
      muxProviders: new Set(["mux-pi"]),
      boundAgents: boundChats([["hc:b9", "rem_agent_9"]], "pi"),
    };
    mockRemoteHostsState = {
      ...mockRemoteHostsState,
      supported: true,
      currentServerId: "srv_local",
      byMachine: new Map([["homelab", { kind: "ready", serverId: "srv_homelab", hostLabel: "Homelab", target: remoteTarget }]]),
    };
    const remoteBlocked = piAgent("hc:homelab/b9", {
      status: "blocked",
      title: "Remote Blocked",
      paseoAgentId: null,
    });
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([remoteBlocked]),
    };
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
    const params = { filter: "blocked", focus: "hc:homelab/b9" };

    // Confirm rowActions resolves the remote target's serverId and remoteAgentId.
    expect(
      rowActions(remoteBlocked, {
        canNavigate: true,
        remoteTarget,
        currentServerId: "srv_local",
      }),
    ).toMatchObject({
      openAgent: "open",
      serverId: "srv_homelab",
      remoteAgentId: "rem_agent_9",
    });

    await renderOverview(data, undefined, { compact: true, params, navigation });
    const tree = await renderOverview(data, undefined, { compact: true, params, navigation });

    expect(useOpenAgentSpy).toHaveBeenCalledWith(navigation, expect.any(Function), mockRemoteHostsState);
    const focused = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Remote Blocked")[0]!;
    expect(focused.props?.tone).toBe("warning");
    expect(focused.props?.children).toBe("Waiting for you");
    const openBtn = collectElements(focused.props?.action, (el) => el.type === Button && el.props?.label === "Open chat")[0]!;
    expect(openBtn.props?.kind).toBe("primary");
    (openBtn.props!.onPress as () => void)();
    expect(openAgentSpy).toHaveBeenCalledTimes(1);
    expect(openAgentSpy).toHaveBeenCalledWith(expect.objectContaining({ terminalId: "hc:homelab/b9" }), "Remote Blocked");
  });

  it("notification landing (Case B): reconciles filter to all when pane is already working, idle (expanding Idle in compact status grouping), finished, or plain", async () => {
    const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

    // B1: blocked notification -> pane is now working
    {
      const working = piAgent("hc:t1", { status: "working", title: "Now Working" });
      const data = {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([working]),
      };
      const params = { filter: "blocked", focus: "hc:t1" };
      await renderOverview(data, undefined, { compact: true, params, navigation });
      const tree = await renderOverview(data, undefined, { compact: true, params, navigation });

      const allChip = collectElements(tree, (el) => el.type === Chip && el.props?.label === "All")[0]!;
      expect(allChip.props?.selected).toBe(true);
      const banner = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Now Working")[0]!;
      expect(banner.props?.tone).toBe("accent");
      expect(banner.props?.children).toBe("No longer waiting · Working");
      expect(collectElements(banner.props?.action, (el) => el.type === Button).map((b) => b.props?.label)).toEqual([
        "Open chat",
        "Details",
        "Dismiss",
      ]);
    }

    // B2: blocked notification -> pane is now idle under compact status grouping (Idle starts collapsed, must auto-expand!)
    {
      resetOverviewState();
      resetHooks();
      const idle = piAgent("hc:t2", { status: "idle", title: "Now Idle" });
      const data = {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([idle]),
      };
      const params = { filter: "blocked", focus: "hc:t2" };
      await renderOverview(data, undefined, { compact: true, params, navigation });
      const tree = await renderOverview(data, undefined, { compact: true, params, navigation });

      const allChip = collectElements(tree, (el) => el.type === Chip && el.props?.label === "All")[0]!;
      expect(allChip.props?.selected).toBe(true);
      const idleSection = collectElements(tree, (el) => el.type === WorkspaceSection)[0]!;
      expect((idleSection.props!.section as { title?: string; statusBucket?: string }).statusBucket).toBe("idle");
      expect(idleSection.props?.collapsed).toBe(false);
      const banner = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Now Idle")[0]!;
      expect(banner.props?.tone).toBe("accent");
      expect(banner.props?.children).toBe("No longer waiting · Idle");
    }

    // B3: blocked notification -> pane is now finishedUnseen
    {
      resetOverviewState();
      resetHooks();
      const finished = piAgent("hc:t3", { status: "idle", finishedUnseen: true, title: "Now Finished" });
      const data = {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([finished]),
      };
      const params = { filter: "blocked", focus: "hc:t3" };
      await renderOverview(data, undefined, { compact: true, params, navigation });
      const tree = await renderOverview(data, undefined, { compact: true, params, navigation });

      const banner = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Now Finished")[0]!;
      expect(banner.props?.tone).toBe("accent");
      expect(banner.props?.children).toBe("No longer waiting · Finished");
      expect(collectElements(banner.props?.action, (el) => el.type === Button).map((b) => b.props?.label)).toEqual([
        "Open chat",
        "Details",
        "Dismiss",
      ]);
    }

    // B4: blocked notification -> pane is now a plain terminal (no Open chat button)
    {
      resetOverviewState();
      resetHooks();
      const plain = piAgent("hc:t4", { plain: true, status: "unknown", title: "zsh", kind: null, harness: null, provider: null, isShell: true, program: "zsh" });
      const data = {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([plain]),
      };
      const params = { filter: "blocked", focus: "hc:t4" };
      await renderOverview(data, undefined, { compact: true, params, navigation });
      const tree = await renderOverview(data, undefined, { compact: true, params, navigation });

      const banner = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: zsh")[0]!;
      expect(banner.props?.tone).toBe("accent");
      expect(banner.props?.children).toBe("No longer waiting · Terminal");
      expect(collectElements(banner.props?.action, (el) => el.type === Button).map((b) => b.props?.label)).toEqual([
        "Details",
        "Dismiss",
      ]);
    }

    // B5: finished notification -> pane resumed working
    {
      resetOverviewState();
      resetHooks();
      const working = piAgent("hc:t5", { status: "working", title: "Resumed Agent" });
      const data = {
        connection: { status: "connected", version: "0.1.0", autoStarted: false },
        piEnabled: true,
        chatError: null,
        workspaces: workspaceWith([working]),
      };
      const params = { filter: "finished", focus: "hc:t5" };
      await renderOverview(data, undefined, { compact: true, params, navigation });
      const tree = await renderOverview(data, undefined, { compact: true, params, navigation });

      const allChip = collectElements(tree, (el) => el.type === Chip && el.props?.label === "All")[0]!;
      expect(allChip.props?.selected).toBe(true);
      const banner = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Resumed Agent")[0]!;
      expect(banner.props?.children).toBe("Working");
    }
  });

  it("notification landing (Case C): switches filter to all and explicitly shows Status unknown without claiming handled", async () => {
    const unknownAgent = piAgent("hc:u1", { status: "unknown", title: "Unknown Agent" });
    const data = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([unknownAgent]),
    };
    const params = { filter: "blocked", focus: "hc:u1" };

    await renderOverview(data, undefined, { compact: true, params });
    const tree = await renderOverview(data, undefined, { compact: true, params });

    const allChip = collectElements(tree, (el) => el.type === Chip && el.props?.label === "All")[0]!;
    expect(allChip.props?.selected).toBe(true);
    const sections = collectElements(tree, (el) => el.type === WorkspaceSection);
    expect(sections).toHaveLength(1);
    expect((sections[0]!.props!.section as { title?: string }).title).toBe("Status unknown");

    const banner = collectElements(tree, (el) => el.type === Banner && el.props?.title === "Focused: Unknown Agent")[0]!;
    expect(banner.props?.tone).toBe("accent");
    expect(banner.props?.children).toBe("Status unknown");
    expect(String(banner.props?.children).toLowerCase()).not.toContain("no longer waiting");
    expect(String(banner.props?.children).toLowerCase()).not.toContain("handled");
  });

  it("notification landing (Case D): never claims vanished while loading, shows unavailable when backend is down, and switches to all when genuinely vanished", async () => {
    const params = { filter: "blocked", focus: "hc:gone" };

    // 1. While initial overview data is loading (data === undefined), never prematurely show a vanished banner.
    await renderOverview(undefined, undefined, { compact: true, params });
    const loadingTree = await renderOverview(undefined, undefined, { compact: true, params });
    expect(collectElements(loadingTree, (el) => el.type === Banner && (el.props?.title === "Pane no longer running" || el.props?.title === "Focused pane unavailable"))).toEqual([]);

    // 2. Once a healthy snapshot loads without hc:gone, switch filter to "all" (not empty blocked list) and show vanished banner.
    const healthyData = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      backends: {
        mode: "auto",
        herdrCore: { enabled: true, available: true, terminals: 1 },
        tmux: { enabled: true, available: true, sessions: 0 },
      },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([piAgent("hc:other", { status: "working", title: "Other Working" })]),
    };
    await renderOverview(healthyData, undefined, { compact: true, params });
    const vanishedTree = await renderOverview(healthyData, undefined, { compact: true, params });

    const allChip = collectElements(vanishedTree, (el) => el.type === Chip && el.props?.label === "All")[0]!;
    expect(allChip.props?.selected).toBe(true);
    expect(collectElements(vanishedTree, (el) => el.type === WorkspaceSection)).toHaveLength(1);
    const vanishedBanner = collectElements(vanishedTree, (el) => el.type === Banner && el.props?.title === "Pane no longer running")[0]!;
    expect(vanishedBanner.props?.tone).toBe("accent");
    expect(vanishedBanner.props?.children).toBe("This pane is no longer in the overview. The agent or terminal may have closed.");
    const dismissBtn = collectElements(vanishedBanner.props?.action, (el) => el.type === Button && el.props?.label === "Dismiss")[0]!;
    (dismissBtn.props!.onPress as () => void)();
    const afterDismiss = await renderOverview(healthyData, undefined, { compact: true, params });
    expect(collectElements(afterDismiss, (el) => el.type === Banner && el.props?.title === "Pane no longer running")).toEqual([]);

    // 3. When target backend (herdr-core) is enabled & unavailable while tmux is connected, show neutral unavailable notice instead of claiming closed.
    resetOverviewState();
    resetHooks();
    const backendDownData = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      backends: {
        mode: "auto",
        herdrCore: { enabled: true, available: false, terminals: 0, error: "socket unreachable" },
        tmux: { enabled: true, available: true, sessions: 1 },
      },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([piAgent("tmux:%1", { backend: "tmux", status: "blocked", title: "Tmux Blocked" })]),
    };
    await renderOverview(backendDownData, undefined, { compact: true, params });
    const unavailableTree = await renderOverview(backendDownData, undefined, { compact: true, params });

    expect(collectElements(unavailableTree, (el) => el.type === Banner && el.props?.title === "Pane no longer running")).toEqual([]);
    const unavailableBanner = collectElements(unavailableTree, (el) => el.type === Banner && el.props?.title === "Focused pane unavailable")[0]!;
    expect(unavailableBanner.props?.tone).toBe("warning");
    expect(unavailableBanner.props?.children).toBe("Couldn't verify this pane because its backend is unavailable.");
    expect(collectElements(unavailableBanner.props?.action, (el) => el.type === Button).map((b) => b.props?.label)).toEqual([
      "Show all",
      "Dismiss",
    ]);
  });

  it("notification landing reconciliation is one-shot and never overrides a user clicking another filter chip", async () => {
    const blocked = piAgent("hc:b1", { status: "blocked", title: "Blocked Alpha" });
    const working = piAgent("hc:w1", { status: "working", title: "Working Beta", paneNumber: 2 });
    const initialData = {
      connection: { status: "connected", version: "0.1.0", autoStarted: false },
      piEnabled: true,
      chatError: null,
      workspaces: workspaceWith([blocked, working]),
    };
    const params = { filter: "blocked", focus: "hc:b1" };

    // Land with hc:b1 still blocked -> keeps filter="blocked" and completes one-shot reconciliation.
    await renderOverview(initialData, undefined, { compact: true, params });
    const landedTree = await renderOverview(initialData, undefined, { compact: true, params });
    expect(collectElements(landedTree, (el) => el.type === Chip && el.props?.label === "Needs you")[0]!.props?.selected).toBe(true);

    // User manually selects the "Working" filter chip.
    const workingChip = collectElements(landedTree, (el) => el.type === Chip && el.props?.label === "Working")[0]!;
    (workingChip.props!.onPress as () => void)();
    const afterClick = await renderOverview(initialData, undefined, { compact: true, params });
    expect(collectElements(afterClick, (el) => el.type === Chip && el.props?.label === "Working")[0]!.props?.selected).toBe(true);

    // Later poll updates hc:b1 to idle — must NOT override the user's "Working" filter back to "all".
    const laterData = {
      ...initialData,
      workspaces: workspaceWith([
        piAgent("hc:b1", { status: "idle", title: "Blocked Alpha" }),
        working,
      ]),
    };
    await renderOverview(laterData, undefined, { compact: true, params });
    const afterPoll = await renderOverview(laterData, undefined, { compact: true, params });
    expect(collectElements(afterPoll, (el) => el.type === Chip && el.props?.label === "Working")[0]!.props?.selected).toBe(true);
    expect(collectElements(afterPoll, (el) => el.type === Chip && el.props?.label === "All")[0]!.props?.selected).toBe(false);
  });
});

describe("QA #505 overview details", () => {
  const connected = { status: "connected", version: "0.1.0", autoStarted: false } as const;

  it("labels the empty-section button for what it does (it opens the + New sheet) on every backend", async () => {
    const wsModPath = "../client/ui/workspace-section.js";
    const actualMod = (await vi.importActual(wsModPath)) as {
      WorkspaceSection: { type: (props: Record<string, unknown>) => unknown };
      EMPTY_SECTION_NEW_LABEL: string;
    };
    const styles = new Proxy({}, { get: () => ({}) });
    for (const terminalId of ["tmux:%1", "hc:t1", "rex:b1"]) {
      const onNew = vi.fn();
      const section = paneSections(workspaceWith([]), "all", "", "all", "all")[0]!;
      const tree = actualMod.WorkspaceSection.type({
        section: { ...section, backends: [terminalId.startsWith("rex:") ? "rex" : terminalId.startsWith("hc:") ? "herdr-core" : "tmux"] },
        skewMs: 0,
        multiHost: false,
        compact: true,
        theme,
        styles,
        navigation: {},
        onChanged: vi.fn(),
        onMore: vi.fn(),
        onNew,
      });
      expect(textContent(tree)).toContain("No agents running here.");
      const button = collectElements(tree, (el) => el.type === RowButton && el.props?.label === actualMod.EMPTY_SECTION_NEW_LABEL)[0];
      expect(button, terminalId).toBeDefined();
      // The old label promised a terminal while the action opened the + New sheet.
      expect(collectElements(tree, (el) => el.type === RowButton && el.props?.label === "Terminal")).toEqual([]);
      (button!.props!.onPress as () => void)();
      expect(onNew).toHaveBeenCalledTimes(1);
    }
  });

  it("wraps the backend status pill and shortens the search hint on compact layouts", async () => {
    const data = { connection: connected, piEnabled: true, chatError: null, workspaces: workspaceWith([piAgent("hc:t1")]) };
    const wide = await renderOverview(data, undefined, { compact: false });
    const compactTree = await renderOverview(data, undefined, { compact: true });
    for (const tree of [wide, compactTree]) {
      // Three backends read "herdr-core · Rex (Experimental) · tmux": it wraps instead of ending in "…".
      expect(collectElements(tree, (el) => el.type === Badge && el.props?.dot === true)[0]!.props?.wrap).toBe(true);
    }
    const hint = (tree: unknown) =>
      String(collectElements(tree, (el) => el.type === "TextInput" && el.props?.accessibilityLabel === "Search panes")[0]!.props?.placeholder);
    expect(hint(wide)).toBe("Search agents, terminals, hosts, folders");
    expect(hint(compactTree).length).toBeLessThanOrEqual(25);
  });
});
