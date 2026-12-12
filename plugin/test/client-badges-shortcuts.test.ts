import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cachedWorkspaceAttentionCounts,
  normalizeDirPath,
  overviewAttentionCounts,
  workspaceAttentionCounts,
  workspaceAttentionCountsByDirectory,
} from "../client/badges.js";
import * as badgesModule from "../client/badges.js";
import { handleNotificationOpen, parseOverviewParams } from "../client/notifications.js";
import {
  ACTION_JUMP_NEXT_BLOCKED,
  ACTION_OPEN_MUX,
  ACTION_REFRESH_OVERVIEW,
  ACTION_REFRESH_QUOTA,
  consumeJumpNonce,
  KEYBINDING_JUMP_NEXT_BLOCKED,
  KEYBINDING_OPEN_MUX,
  KEYBINDING_REFRESH_OVERVIEW,
  KEYBINDING_REFRESH_QUOTA,
  OVERVIEW_ACTION_SCOPE,
  pickNextBlocked,
  registerMuxActionsAndKeybindings,
  resetShortcutState,
  runJumpNextBlockedGlobal,
  runQuotaRefresh,
} from "../client/shortcuts.js";
import { getRegisteredToast, registerToastApi, resetToastBridge } from "../client/toast-bridge.js";
import { blockedAgents, filterCounts, flattenOverview } from "../client/view.js";
import { markAgentViewed, markTerminalViewed } from "../client/viewed-agents.js";
import { OVERVIEW_SCREEN_ID } from "../shared/notifications.js";
import {
  muxOverviewRpc,
  muxPaneSeenRpc,
  muxQuotaRefreshRpc,
  overviewAgentSchema,
  type OverviewAgent,
  type OverviewWorkspace,
} from "../shared/rpc.js";

let mockOverviewData: { workspaces: OverviewWorkspace[] } | undefined;
let mockWorkspaceSnapshot: { id: string; directory: string } | null = null;
let mockWorkspacesResult: unknown = undefined;

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
    useEffect: () => {},
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "web", select: <T,>(spec: { web?: T; default?: T }) => spec.web ?? spec.default },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn(),
  useWorkspace: () => mockWorkspaceSnapshot,
  useWorkspaces: () => mockWorkspacesResult,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  SidebarRow: "SidebarRow",
  WorkspaceRowBadge: "WorkspaceRowBadge",
}));

vi.mock("../client/ui/hooks.js", () => ({
  useOverview: () => ({ query: { data: mockOverviewData }, refresh: vi.fn(), refreshing: false }),
}));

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
    if (el.props && "trailing" in el.props) collectElements(el.props.trailing, predicate, out);
  }
  return out;
}

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textContent((node as ElementNode).props?.children);
  }
  return "";
}

const THEME = {
  colors: {
    surface0: "#111315",
    surface1: "#181B1E",
    surface2: "#22262A",
    border: "#2E343A",
    foreground: "#FAFAFA",
    foregroundMuted: "#9BA3AB",
    accent: "#2563EB",
    accentForeground: "#FFFFFF",
    statusSuccess: "#22C55E",
    statusWarning: "#F59E0B",
    statusDanger: "#EF4444",
  },
};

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
    cwd: "/repo",
    paseoAgentId: null,
    attachCommand: `hc attach ${id}`,
    attach: null,
    inputReady: true,
    canRestart: true,
    paneNumber: 1,
    ...extra,
  });
}

function makeWorkspace(id: string, number: number, cwd: string | null, agents: OverviewAgent[]): OverviewWorkspace {
  return {
    workspaceId: id,
    number,
    label: `ws-${number}`,
    focused: number === 1,
    cwd,
    status: "idle",
    tabs: [{ tabId: `${id}:t1`, number: 1, label: "t1", focused: true, status: "idle", agents }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetShortcutState();
  resetToastBridge();
  mockOverviewData = undefined;
  mockWorkspaceSnapshot = null;
  mockWorkspacesResult = undefined;
});

describe("overviewAttentionCounts & workspaceAttentionCounts", () => {
  it("matches filterCounts(flattenOverview(...)) across all pane statuses and viewed-agent masking", async () => {
    const workspaces: OverviewWorkspace[] = [
      makeWorkspace("hc:ws:1", 1, "/repo", [
        makeAgent("hc:t1", { status: "blocked", finishedUnseen: false, paseoAgentId: "ag-1" }),
        makeAgent("hc:t2", { status: "blocked", finishedUnseen: true, paseoAgentId: "ag-2" }),
        makeAgent("hc:t3", { status: "idle", finishedUnseen: true, paseoAgentId: "ag-3" }),
        makeAgent("hc:t4", { status: "done", finishedUnseen: true, paseoAgentId: "ag-4" }),
        makeAgent("hc:t5", { status: "working", finishedUnseen: true, paseoAgentId: "ag-5" }),
        makeAgent("hc:t6", { status: "idle", finishedUnseen: false }),
        makeAgent("hc:t7", { status: "done", finishedUnseen: false }),
        makeAgent("hc:t8", { plain: true, status: "idle", finishedUnseen: true }),
      ]),
    ];

    const expected = filterCounts(flattenOverview(workspaces));
    expect(overviewAttentionCounts(workspaces)).toEqual({
      blocked: expected.blocked,
      finished: expected.finished,
    });
    expect(overviewAttentionCounts(workspaces)).toEqual({ blocked: 2, finished: 2 });

    // After masking viewed agent ag-3, finished count drops in lockstep with overview filterCounts.
    // Computed specifier keeps react-native ambient types (via base-hooks.ts) out of server tsconfig.json.
    const baseHooksPath = "../client/ui/base-hooks.js";
    const { clearFinishedUnseenInOverview } = (await import(baseHooksPath)) as {
      clearFinishedUnseenInOverview: <T extends { workspaces: OverviewWorkspace[] }>(
        data: T,
        target: { agentId?: string; terminalId?: string },
      ) => T;
    };
    const masked = clearFinishedUnseenInOverview({ workspaces }, { agentId: "ag-3" });
    const expectedMasked = filterCounts(flattenOverview(masked.workspaces));
    expect(overviewAttentionCounts(masked.workspaces)).toEqual({
      blocked: expectedMasked.blocked,
      finished: expectedMasked.finished,
    });
    expect(overviewAttentionCounts(masked.workspaces)).toEqual({ blocked: 2, finished: 1 });
  });

  it("normalizes paths and computes per-workspace counts with longest-prefix, worktree isolation, and remote exclusion", () => {
    expect(normalizeDirPath(" /repo/foo/// ")).toBe("/repo/foo");
    expect(normalizeDirPath("/")).toBe("/");
    expect(normalizeDirPath("///")).toBe("/");
    expect(normalizeDirPath("C:\\repo\\sub\\")).toBe("C:/repo/sub");
    expect(normalizeDirPath("C:\\")).toBe("C:/");
    expect(normalizeDirPath("   ")).toBeNull();
    expect(normalizeDirPath(null)).toBeNull();

    const workspaces: OverviewWorkspace[] = [
      makeWorkspace("hc:ws:1", 1, "/repo", [
        // Exact match on /repo -> belongs to /repo
        makeAgent("hc:t1", { status: "blocked", cwd: "/repo/" }),
        // Non-worktree subdir -> belongs to /repo when /repo/packages/app isn't its own workspace
        makeAgent("hc:t2", { status: "idle", finishedUnseen: true, cwd: "/repo/packages/app" }),
        // Subdir that matches more specific workspace /repo/sub
        makeAgent("hc:t3", { status: "blocked", cwd: "/repo/sub/src" }),
        // Worktree path -> MUST NOT bleed into /repo, only into /repo/.worktrees/feat
        makeAgent("hc:t4", { status: "blocked", cwd: "/repo/.worktrees/feat" }),
        makeAgent("hc:t5", { status: "done", finishedUnseen: true, cwd: "/repo/.worktrees/feat/plugin" }),
        // Remote panes with identical cwd -> ALWAYS excluded from local workspace badges
        makeAgent("hc:homelab/t6", { status: "blocked", cwd: "/repo" }),
        makeAgent("rex:buildbox/block:7", { status: "idle", finishedUnseen: true, cwd: "/repo" }),
        // Sibling prefix collision (/repo-other) -> must NOT match /repo
        makeAgent("hc:t8", { status: "blocked", cwd: "/repo-other" }),
      ]),
    ];

    const allDirs = ["/repo", "/repo/sub", "/repo/.worktrees/feat"];

    // /repo gets t1 (blocked) + t2 (finished); excludes t3 (owned by /repo/sub), t4/t5 (.worktrees), t6/t7 (remote), t8 (/repo-other).
    expect(workspaceAttentionCounts(workspaces, "/repo/", allDirs)).toEqual({ blocked: 1, finished: 1 });
    // /repo/sub gets only t3 (blocked).
    expect(workspaceAttentionCounts(workspaces, "/repo/sub", allDirs)).toEqual({ blocked: 1, finished: 0 });
    // /repo/.worktrees/feat gets t4 (blocked) + t5 (finished).
    expect(workspaceAttentionCounts(workspaces, "/repo/.worktrees/feat", allDirs)).toEqual({ blocked: 1, finished: 1 });
    // Even without allWorkspaceDirectories, worktrees still do not bleed into /repo.
    expect(workspaceAttentionCounts(workspaces, "/repo")).toEqual({ blocked: 2, finished: 1 });
    // Unmatched directory returns 0/0.
    expect(workspaceAttentionCounts(workspaces, "/other", allDirs)).toEqual({ blocked: 0, finished: 0 });

    // Batch aggregation & shared per-snapshot cache are 100% identical to workspaceAttentionCounts across every case.
    const byDir = workspaceAttentionCountsByDirectory(workspaces, allDirs);
    for (const dir of [...allDirs, "/repo/", "/other"]) {
      const expected = workspaceAttentionCounts(workspaces, dir, allDirs);
      expect(cachedWorkspaceAttentionCounts(workspaces, dir, allDirs)).toEqual(expected);
      const norm = normalizeDirPath(dir)!;
      if (allDirs.includes(norm)) {
        expect(byDir.get(norm) ?? { blocked: 0, finished: 0 }).toEqual(expected);
      }
    }
    // Fallback when allWorkspaceDirectories is omitted or excludes the target dir also matches identically.
    expect(cachedWorkspaceAttentionCounts(workspaces, "/repo")).toEqual(workspaceAttentionCounts(workspaces, "/repo"));
    expect(cachedWorkspaceAttentionCounts(workspaces, "/repo-other", allDirs)).toEqual(
      workspaceAttentionCounts(workspaces, "/repo-other", allDirs),
    );
  });
});

describe("MuxSidebarItem & MuxWorkspaceRowBadge rendering", () => {
  async function loadSidebar() {
    const modPath = "../client/sidebar.js";
    return (await import(modPath)) as {
      MuxSidebarItem: (props: Record<string, unknown>) => unknown;
      MuxWorkspaceRowBadge: (props: Record<string, unknown>) => unknown;
    };
  }

  it("renders trailing blocked & finished pills in MuxSidebarItem matching overview counts and omits trailing when 0/0", async () => {
    const { MuxSidebarItem } = await loadSidebar();
    const openScreen = vi.fn();

    mockOverviewData = {
      workspaces: [
        makeWorkspace("hc:ws:1", 1, "/repo", [
          makeAgent("hc:t1", { status: "blocked" }),
          makeAgent("hc:t2", { status: "blocked" }),
          makeAgent("hc:t3", { status: "idle", finishedUnseen: true }),
          makeAgent("hc:t4", { status: "working" }),
        ]),
      ],
    };

    const tree = MuxSidebarItem({
      host: { id: "host-1", label: "Local" },
      theme: THEME,
      layout: { compact: false, platform: "web" },
      currentScreen: null,
      openScreen,
      openPopover: vi.fn(),
    }) as ElementNode;

    expect(tree.type).toBe("SidebarRow");
    expect(tree.props?.trailing).toBeDefined();
    const blockedBadge = collectElements(tree, (el) => el.props?.testID === "mux-sidebar-badge-blocked")[0];
    const finishedBadge = collectElements(tree, (el) => el.props?.testID === "mux-sidebar-badge-finished")[0];
    expect(blockedBadge?.props?.accessibilityLabel).toBe("2 blocked");
    expect(textContent(blockedBadge)).toBe("2");
    expect(finishedBadge?.props?.accessibilityLabel).toBe("1 finished");
    expect(textContent(finishedBadge)).toBe("1");

    // 0/0 omits trailing altogether.
    mockOverviewData = {
      workspaces: [makeWorkspace("hc:ws:1", 1, "/repo", [makeAgent("hc:t1", { status: "idle" })])],
    };
    const emptyTree = MuxSidebarItem({
      host: { id: "host-1", label: "Local" },
      theme: THEME,
      layout: { compact: false, platform: "web" },
      currentScreen: null,
      openScreen,
      openPopover: vi.fn(),
    }) as ElementNode;
    expect(emptyTree.props?.trailing).toBeUndefined();
  });

  it("renders native WorkspaceRowBadge pills in MuxWorkspaceRowBadge and returns null when 0/0", async () => {
    const { MuxWorkspaceRowBadge } = await loadSidebar();
    mockOverviewData = {
      workspaces: [
        makeWorkspace("hc:ws:1", 1, "/repo", [
          makeAgent("hc:t1", { status: "blocked", cwd: "/repo" }),
          makeAgent("hc:t2", { status: "idle", finishedUnseen: true, cwd: "/repo/src" }),
          makeAgent("hc:t3", { status: "blocked", cwd: "/repo/.worktrees/feat" }),
          makeAgent("hc:remote/t4", { status: "blocked", cwd: "/repo" }),
        ]),
      ],
    };
    mockWorkspaceSnapshot = { id: "ws-1", directory: "/repo" };
    mockWorkspacesResult = [{ key: "/repo", items: [] }, { key: "/repo/.worktrees/feat", items: [] }];

    const tree = MuxWorkspaceRowBadge({
      workspaceId: "ws-1",
      host: { id: "host-1", label: "Local" },
      theme: THEME,
      layout: { compact: false, platform: "web" },
    });
    const badges = collectElements(tree, (el) => el.type === "WorkspaceRowBadge");
    expect(badges).toHaveLength(2);
    expect(badges[0]!.props).toMatchObject({ icon: "CircleAlert", label: "1", tone: "warning" });
    expect(badges[1]!.props).toMatchObject({ icon: "CircleCheck", label: "1", tone: "success" });

    // Workspace with no matching attention panes returns null.
    mockWorkspaceSnapshot = { id: "ws-2", directory: "/unrelated" };
    const none = MuxWorkspaceRowBadge({
      workspaceId: "ws-2",
      host: { id: "host-1", label: "Local" },
      theme: THEME,
      layout: { compact: false, platform: "web" },
    });
    expect(none).toBeNull();
  });

  it("shares a single aggregated result per overview snapshot across all MuxWorkspaceRowBadge instances while staying a plain function (#251)", async () => {
    const { MuxSidebarItem, MuxWorkspaceRowBadge } = await loadSidebar();
    // Critical Paseo constraint: registered components MUST be plain functions, never React.memo.
    expect(typeof MuxSidebarItem).toBe("function");
    expect((MuxSidebarItem as unknown as { $$typeof?: unknown }).$$typeof).toBeUndefined();
    expect(typeof MuxWorkspaceRowBadge).toBe("function");
    expect((MuxWorkspaceRowBadge as unknown as { $$typeof?: unknown }).$$typeof).toBeUndefined();

    const dirs = Array.from({ length: 20 }, (_, i) => `/repos/project-${i}`);
    dirs.push("/repos/project-0/sub", "/repos/project-0/.worktrees/feat");

    const workspaces: OverviewWorkspace[] = [
      makeWorkspace("hc:ws:1", 1, "/repos/project-0", [
        makeAgent("hc:t1", { status: "blocked", cwd: "/repos/project-0" }),
        makeAgent("hc:t2", { status: "idle", finishedUnseen: true, cwd: "/repos/project-0/src" }),
        makeAgent("hc:t3", { status: "blocked", cwd: "/repos/project-0/sub/deep" }),
        makeAgent("hc:t4", { status: "blocked", cwd: "/repos/project-0/.worktrees/feat/pkg" }),
        makeAgent("hc:homelab/t5", { status: "blocked", cwd: "/repos/project-0" }),
        makeAgent("hc:t6", { status: "done", finishedUnseen: true, cwd: "/repos/project-7" }),
      ]),
    ];
    mockOverviewData = { workspaces };
    mockWorkspacesResult = dirs.map((d) => ({ key: d, items: [] }));

    // Spy on a getter/proxy of cached lookup: verify rendering 22 workspace badges executes the overview
    // scan ONLY ONCE for this overview snapshot (not 22x), and recomputes once on a fresh snapshot.
    const filterTabsSpy = vi.fn();
    const countedWorkspaces: OverviewWorkspace[] = workspaces.map((ws) => ({
      ...ws,
      get tabs() {
        filterTabsSpy();
        return ws.tabs;
      },
    }));
    mockOverviewData = { workspaces: countedWorkspaces };

    const renderedCounts = new Map<string, { blocked: number; finished: number }>();
    for (let i = 0; i < dirs.length; i++) {
      const dir = dirs[i]!;
      mockWorkspaceSnapshot = { id: `ws-${i}`, directory: dir };
      const tree = MuxWorkspaceRowBadge({
        workspaceId: `ws-${i}`,
        host: { id: "host-1", label: "Local" },
        theme: THEME,
        layout: { compact: false, platform: "web" },
      });
      const badges = collectElements(tree, (el) => el.type === "WorkspaceRowBadge");
      const blocked = Number(badges.find((b) => b.props?.tone === "warning")?.props?.label ?? 0);
      const finished = Number(badges.find((b) => b.props?.tone === "success")?.props?.label ?? 0);
      renderedCounts.set(dir, { blocked, finished });
      expect({ blocked, finished }).toEqual(workspaceAttentionCounts(workspaces, dir, dirs));
    }

    // All 22 MuxWorkspaceRowBadge renders shared ONE aggregation pass!
    expect(filterTabsSpy).toHaveBeenCalledTimes(1);
    expect(renderedCounts.get("/repos/project-0")).toEqual({ blocked: 1, finished: 1 });
    expect(renderedCounts.get("/repos/project-0/sub")).toEqual({ blocked: 1, finished: 0 });
    expect(renderedCounts.get("/repos/project-0/.worktrees/feat")).toEqual({ blocked: 1, finished: 0 });
    expect(renderedCounts.get("/repos/project-7")).toEqual({ blocked: 0, finished: 1 });

    // A new overview snapshot recomputes once and updates counts.
    const nextWorkspaces: OverviewWorkspace[] = [
      {
        ...workspaces[0]!,
        get tabs() {
          filterTabsSpy();
          return workspaces[0]!.tabs;
        },
      },
    ];
    mockOverviewData = { workspaces: nextWorkspaces };
    mockWorkspaceSnapshot = { id: "ws-0", directory: "/repos/project-0" };
    MuxWorkspaceRowBadge({
      workspaceId: "ws-0",
      host: { id: "host-1", label: "Local" },
      theme: THEME,
      layout: { compact: false, platform: "web" },
    });
    mockWorkspaceSnapshot = { id: "ws-7", directory: "/repos/project-7" };
    MuxWorkspaceRowBadge({
      workspaceId: "ws-7",
      host: { id: "host-1", label: "Local" },
      theme: THEME,
      layout: { compact: false, platform: "web" },
    });
    expect(filterTabsSpy).toHaveBeenCalledTimes(2);
    expect(typeof badgesModule.cachedWorkspaceAttentionCounts).toBe("function");
  });
});

describe("handleNotificationOpen & parseOverviewParams", () => {
  it("clears unseen (without viewing lease) and opens bound agent chat directly", () => {
    const rpc = vi.fn(async () => ({ cleared: true }));
    const openAgent = vi.fn();
    const openScreen = vi.fn();

    handleNotificationOpen({
      event: {
        type: "opened",
        notificationId: "n-1",
        data: { kind: "blocked", terminalId: "hc:t1", agentId: "ag-1", paneId: "hc:t1" },
      },
      rpc,
      navigation: { openAgent, openWorkspace: vi.fn() },
      openScreen,
    } as never);

    expect(rpc).toHaveBeenCalledExactlyOnceWith(muxPaneSeenRpc, { terminalId: "hc:t1" });
    expect(openAgent).toHaveBeenCalledExactlyOnceWith({ agentId: "ag-1" });
    expect(openScreen).not.toHaveBeenCalled();
  });

  it("falls back to overview screen with focus params when navigation.openAgent throws", () => {
    const rpc = vi.fn(async () => ({ cleared: true }));
    const openAgent = vi.fn(() => {
      throw new Error("chat archived");
    });
    const openScreen = vi.fn();

    handleNotificationOpen({
      event: {
        type: "opened",
        notificationId: "n-2",
        data: { kind: "finished", terminalId: "hc:t2", agentId: "ag-archived" },
      },
      rpc,
      navigation: { openAgent, openWorkspace: vi.fn() },
      openScreen,
    } as never);

    expect(rpc).toHaveBeenCalledExactlyOnceWith(muxPaneSeenRpc, { terminalId: "hc:t2" });
    expect(openAgent).toHaveBeenCalledOnce();
    expect(openScreen).toHaveBeenCalledExactlyOnceWith({
      screenId: OVERVIEW_SCREEN_ID,
      params: { filter: "finished", focus: "hc:t2" },
    });
  });

  it("opens overview with focus params for unbound or remote panes without agentId", () => {
    const rpc = vi.fn();
    const openAgent = vi.fn();
    const openScreen = vi.fn();

    handleNotificationOpen({
      event: {
        type: "opened",
        notificationId: "n-3",
        data: { kind: "blocked", terminalId: "hc:homelab/t9" },
      },
      rpc,
      navigation: { openAgent, openWorkspace: vi.fn() },
      openScreen,
    } as never);

    expect(rpc).not.toHaveBeenCalled();
    expect(openAgent).not.toHaveBeenCalled();
    expect(openScreen).toHaveBeenCalledExactlyOnceWith({
      screenId: OVERVIEW_SCREEN_ID,
      params: { filter: "blocked", focus: "hc:homelab/t9" },
    });
  });

  it("parses valid overview params and ignores invalid filters", () => {
    expect(parseOverviewParams(undefined)).toEqual({});
    expect(
      parseOverviewParams({
        filter: "blocked",
        focus: " hc:t1 ",
        openAgentId: "ag-1",
        jump: "3",
      }),
    ).toEqual({
      filter: "blocked",
      focus: "hc:t1",
      openAgentId: "ag-1",
      jump: "3",
    });
    expect(parseOverviewParams({ filter: "bogus", focus: "   " })).toEqual({});
  });
});

describe("pickNextBlocked & actions/keybindings", () => {
  it("cycles deterministically with wrap-around and skips currently viewed panes on initial jump", () => {
    const workspaces = [
      makeWorkspace("hc:ws:1", 1, "/repo", [
        makeAgent("hc:t1", { status: "blocked", paneNumber: 1, paseoAgentId: "ag-1" }),
        makeAgent("hc:t2", { status: "blocked", paneNumber: 2, paseoAgentId: "ag-2" }),
        makeAgent("hc:t3", { status: "blocked", paneNumber: 3, paseoAgentId: null }),
      ]),
    ];
    const blocked = blockedAgents(flattenOverview(workspaces));
    expect(blocked.map((b) => b.agent.terminalId)).toEqual(["hc:t1", "hc:t2", "hc:t3"]);

    // Initial pick skips viewed ag-1 -> picks hc:t2.
    expect(pickNextBlocked(blocked, null, new Set(["ag-1"]))?.agent.terminalId).toBe("hc:t2");
    // Also skips viewed terminal IDs -> picks hc:t3.
    expect(pickNextBlocked(blocked, null, new Set(["ag-1"]), new Set(["hc:t2"]))?.agent.terminalId).toBe("hc:t3");
    // If all blocked panes are viewed, falls back to blocked[0].
    expect(
      pickNextBlocked(blocked, null, new Set(["ag-1", "ag-2"]), new Set(["hc:t3"]))?.agent.terminalId,
    ).toBe("hc:t1");

    // Subsequent cycling advances deterministically and wraps around.
    expect(pickNextBlocked(blocked, "hc:t1")?.agent.terminalId).toBe("hc:t2");
    expect(pickNextBlocked(blocked, "hc:t2")?.agent.terminalId).toBe("hc:t3");
    expect(pickNextBlocked(blocked, "hc:t3")?.agent.terminalId).toBe("hc:t1");
    expect(pickNextBlocked([], null)).toBeNull();
  });

  it("registers all 4 actions and collision-free keybindings, and executes each global handler", async () => {
    const actions: Array<{ id: string; run?: (ctx: unknown) => Promise<void> | void }> = [];
    const keybindings: Array<{ action: string; combo: string; when?: { scope?: string } }> = [];
    const commands: Array<{ id: string; action?: string }> = [];

    const client = {
      addAction: vi.fn((a: (typeof actions)[number]) => {
        actions.push(a);
        return () => {};
      }),
      addKeybinding: vi.fn((kb: (typeof keybindings)[number]) => {
        keybindings.push(kb);
        return () => {};
      }),
      addCommandCenterItem: vi.fn((cmd: (typeof commands)[number]) => {
        commands.push(cmd);
        return () => {};
      }),
    };

    const cleanups = registerMuxActionsAndKeybindings(client as never);
    expect(cleanups.length).toBe(12);

    expect(actions.map((a) => a.id)).toEqual([
      ACTION_OPEN_MUX,
      ACTION_JUMP_NEXT_BLOCKED,
      ACTION_REFRESH_OVERVIEW,
      ACTION_REFRESH_QUOTA,
    ]);
    expect(keybindings).toEqual([
      { action: ACTION_OPEN_MUX, combo: KEYBINDING_OPEN_MUX },
      { action: ACTION_JUMP_NEXT_BLOCKED, combo: KEYBINDING_JUMP_NEXT_BLOCKED },
      { action: ACTION_REFRESH_OVERVIEW, combo: KEYBINDING_REFRESH_OVERVIEW, when: { scope: OVERVIEW_ACTION_SCOPE } },
      { action: ACTION_REFRESH_QUOTA, combo: KEYBINDING_REFRESH_QUOTA },
    ]);

    // 1. open-mux opens overview screen.
    const openScreen = vi.fn();
    await actions.find((a) => a.id === ACTION_OPEN_MUX)!.run!({ openScreen });
    expect(openScreen).toHaveBeenCalledExactlyOnceWith({ screenId: OVERVIEW_SCREEN_ID });

    // 2. refresh-quota calls muxQuotaRefreshRpc({ adapterId: "agy" }).
    const quotaRpc = vi.fn(async () => ({}));
    await actions.find((a) => a.id === ACTION_REFRESH_QUOTA)!.run!({ rpc: quotaRpc });
    expect(quotaRpc).toHaveBeenCalledExactlyOnceWith(muxQuotaRefreshRpc, { adapterId: "agy" });

    // 3. jump-next-blocked skips viewed agent, opens local bound agent with openAgentId + jump nonce, then cycles to remote without openAgentId.
    const releaseViewed = markAgentViewed("ag-viewed");
    const releaseViewedTerm = markTerminalViewed("hc:other");
    try {
      const overview = {
        workspaces: [
          makeWorkspace("hc:ws:1", 1, "/repo", [
            makeAgent("hc:t1", { status: "blocked", paneNumber: 1, paseoAgentId: "ag-viewed" }),
            makeAgent("hc:t2", { status: "blocked", paneNumber: 2, paseoAgentId: "ag-local" }),
            makeAgent("hc:homelab/t3", { status: "blocked", paneNumber: 3, paseoAgentId: "ag-remote" }),
          ]),
        ],
      };
      const jumpRpc = vi.fn(async () => overview);
      const jumpOpen = vi.fn();
      await runJumpNextBlockedGlobal({ rpc: jumpRpc, openScreen: jumpOpen } as never);
      expect(jumpRpc).toHaveBeenCalledExactlyOnceWith(muxOverviewRpc, {});
      expect(jumpOpen).toHaveBeenCalledWith({
        screenId: OVERVIEW_SCREEN_ID,
        params: { filter: "blocked", focus: "hc:t2", openAgentId: "ag-local", jump: "1" },
      });
      expect(consumeJumpNonce("1")).toBe(true);
      expect(consumeJumpNonce("1")).toBe(false);

      // Next invocation advances to remote pane hc:homelab/t3 without local openAgentId.
      jumpOpen.mockClear();
      await runJumpNextBlockedGlobal({ rpc: jumpRpc, openScreen: jumpOpen } as never);
      expect(jumpOpen).toHaveBeenCalledWith({
        screenId: OVERVIEW_SCREEN_ID,
        params: { filter: "blocked", focus: "hc:homelab/t3", jump: "2" },
      });

      // When no blocked panes exist, opens plain overview screen.
      jumpOpen.mockClear();
      await runJumpNextBlockedGlobal({
        rpc: vi.fn(async () => ({ workspaces: [] })),
        openScreen: jumpOpen,
      } as never);
      expect(jumpOpen).toHaveBeenCalledExactlyOnceWith({ screenId: OVERVIEW_SCREEN_ID });
    } finally {
      releaseViewed();
      releaseViewedTerm();
    }
  });

  it("runQuotaRefresh surfaces success and cleaned error toasts across all 3 entry points without leaking RPC metadata or retrying (QA-18)", async () => {
    const toastA = { show: vi.fn(), error: vi.fn() };
    const toastB = { show: vi.fn(), error: vi.fn() };
    const unregisterA = registerToastApi(toastA);
    const unregisterB = registerToastApi(toastB);
    expect(getRegisteredToast()).toBe(toastB);

    // 1. Direct helper success & failure (strips requestType= and code=handler_error, never retries).
    const okRpc = vi.fn(async () => ({ updatedAt: "2026-12-12T00:00:00Z" }));
    expect(await runQuotaRefresh(okRpc as never)).toBe(true);
    expect(okRpc).toHaveBeenCalledExactlyOnceWith(muxQuotaRefreshRpc, { adapterId: "agy" });
    expect(toastB.show).toHaveBeenCalledExactlyOnceWith("Antigravity quota refreshed", { variant: "success" });

    const failRpc = vi.fn(async () => {
      throw new Error(
        "Quota was refreshed recently; wait 42s before refreshing again. requestType=plugin.rpc.invoke.request code=handler_error",
      );
    });
    expect(await runQuotaRefresh(failRpc as never)).toBe(false);
    expect(failRpc).toHaveBeenCalledTimes(1);
    expect(toastB.error).toHaveBeenCalledExactlyOnceWith(
      "Quota was refreshed recently; wait 42s before refreshing again.",
    );
    expect(toastB.error.mock.calls[0]![0]).not.toMatch(/requestType=|code=handler_error/i);

    // Unmounting latest surface falls back to earlier mounted surface (e.g. MuxSidebarItem).
    unregisterB();
    expect(getRegisteredToast()).toBe(toastA);

    // 2. Modern ACTION_REFRESH_QUOTA uses the shared helper.
    const modernActions: Array<{ id: string; run?: (ctx: unknown) => Promise<void> | void }> = [];
    registerMuxActionsAndKeybindings({
      addAction: (a: (typeof modernActions)[number]) => {
        modernActions.push(a);
        return () => {};
      },
      addKeybinding: () => () => {},
      addCommandCenterItem: () => () => {},
    } as never);
    toastA.error.mockClear();
    await modernActions.find((a) => a.id === ACTION_REFRESH_QUOTA)!.run!({ rpc: failRpc });
    expect(toastA.error).toHaveBeenCalledExactlyOnceWith(
      "Quota was refreshed recently; wait 42s before refreshing again.",
    );

    // 3. Paseo 0.19.x fallback Command Center item uses the shared helper.
    const legacyCommands: Array<{ id: string; onSelect?: (ctx: unknown) => Promise<void> | void }> = [];
    registerMuxActionsAndKeybindings({
      addCommandCenterItem: (cmd: (typeof legacyCommands)[number]) => {
        legacyCommands.push(cmd);
        return () => {};
      },
    } as never);
    toastA.show.mockClear();
    await legacyCommands.find((c) => c.id === "mux-refresh-agy-quota")!.onSelect!({ rpc: okRpc });
    expect(toastA.show).toHaveBeenCalledExactlyOnceWith("Antigravity quota refreshed", { variant: "success" });

    // 4. When no toast bridge is mounted, failure logs cleaned text via console.warn and never throws unhandled rejection.
    unregisterA();
    expect(getRegisteredToast()).toBeNull();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await runQuotaRefresh(failRpc as never)).toBe(false);
      expect(warnSpy).toHaveBeenCalledOnce();
      expect(warnSpy.mock.calls[0]![0]).toContain("Quota was refreshed recently; wait 42s before refreshing again.");
      expect(warnSpy.mock.calls[0]![0]).not.toMatch(/requestType=|code=handler_error/i);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
