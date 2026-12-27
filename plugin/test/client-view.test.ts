import { describe, expect, it } from "vitest";
import { overviewAgentSchema, type BackendKind, type BackendsHealth, type OverviewAgent, type OverviewWorkspace } from "../shared/rpc.js";
import {
  availableBackends,
  availableHosts,
  BACKEND_FILTERS,
  blockedAgents,
  bucketOf,
  compareMuxOrder,
  filterCounts,
  flattenOverview,
  LOCAL_HOST,
  matchesFilter,
  matchesQuery,
  OVERVIEW_GROUP_OPTIONS,
  PANE_FILTERS,
  paneBackend,
  paneHost,
  remotePollServerIds,
  workspaceBackends,
  workspaceHosts,
  workspaceMachines,
  type BackendFilter,
  type HostFilter,
  type PaneFilter,
} from "../client/view.js";
import {
  backendCounts,
  chipCounts,
  dedupedPanesOf,
  filterCountsOf,
  hostCounts,
  indexOverview,
  matchingPanesOf,
  type OverviewIndex,
} from "../client/view-index.js";
import {
  groupedSections,
  groupedSectionsOf,
  paneSections,
  paneSectionsOf,
  type PaneSection,
  type SectionNewTarget,
} from "../client/view-sections.js";
import { backendSummary } from "../client/view-summary.js";
import type { RemoteHostResolution } from "../shared/remote.js";

// Reference predicates for the Host and Backend filters, built on the production `paneHost` / `paneBackend`.
const matchesHost = (a: Pick<OverviewAgent, "terminalId">, hostFilter: HostFilter): boolean =>
  hostFilter === "all" || paneHost(a) === hostFilter;
const matchesBackend = (
  a: Pick<OverviewAgent, "backend" | "terminalId">,
  backendFilter: BackendFilter,
  workspace?: { backend?: BackendKind; id?: string; workspaceId?: string },
): boolean => backendFilter === "all" || paneBackend(a, workspace) === backendFilter;

function agent(id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: id, paneId: `p-${id}`, name: null, title: id, kind: "pi", harness: "Pi", provider: "mux-pi", status: "idle",
    cwd: "/a", paseoAgentId: null, attachCommand: "x", attach: null, inputReady: null, canRestart: false, ...extra,
  });
}
const plain = (id: string, extra: Partial<OverviewAgent> = {}) =>
  agent(id, { kind: null, harness: null, provider: null, status: "unknown", title: null, plain: true, isShell: true, program: "zsh", ...extra });
const tab = (number: number, label: string, agents: OverviewAgent[]) => ({ tabId: `tab${number}-${label}`, number, label, focused: false, status: "idle" as const, agents });
const ws = (number: number, label: string, tabs: ReturnType<typeof tab>[], cwd: string | null = `/ws${number}`): OverviewWorkspace =>
  ({ workspaceId: `w${number}`, number, label, focused: false, cwd, status: "idle", tabs });
const ids = (items: { agent: OverviewAgent }[]) => items.map((x) => x.agent.terminalId);

// Listed out of order on purpose: the screen follows workspace, tab and pane numbers, not the order the backend sent.
const sample = [
  ws(2, "beta", [tab(1, "t", [agent("b1", { paneNumber: 1, status: "blocked", title: "Deploy fix" }), plain("b-sh", { paneNumber: 2 })])]),
  ws(1, "alpha", [
    tab(2, "y", [agent("a3", { paneNumber: 1, status: "done" })]),
    tab(1, "x", [agent("a2", { paneNumber: 2, status: "working" }), agent("a1", { paneNumber: 1, status: "unknown" })]),
  ]),
  ws(3, "gamma", [tab(1, "t", [plain("g-sh", { program: "vim", isShell: false })])], "/ops"),
  ws(4, "empty", []),
];

describe("filter buckets", () => {
  it("puts each pane in at most one chip: besides All: done counts as idle, unknown under none, plain panes under Terminals", () => {
    expect(PANE_FILTERS.map((f) => [f.id, f.label])).toEqual([
      ["all", "All"],
      ["blocked", "Needs you"],
      ["finished", "Finished"],
      ["working", "Working"],
      ["idle", "Idle"],
      ["terminals", "Terminals"],
    ]);
    expect(bucketOf({ plain: false, status: "blocked" })).toBe("blocked");
    expect(bucketOf({ plain: false, status: "done" })).toBe("idle");
    expect(bucketOf({ plain: false, status: "unknown" })).toBeNull();
    expect(bucketOf({ plain: true, status: "unknown" })).toBe("terminals");
  });
  it("buckets finished-unseen idle/done agents under finished, while blocked/working/plain take precedence", () => {
    expect(bucketOf({ plain: false, status: "idle", finishedUnseen: true })).toBe("finished");
    expect(bucketOf({ plain: false, status: "done", finishedUnseen: true })).toBe("finished");
    expect(bucketOf({ plain: false, status: "done", finishedUnseen: false })).toBe("idle");
    expect(bucketOf({ plain: false, status: "blocked", finishedUnseen: true })).toBe("blocked");
    expect(bucketOf({ plain: false, status: "working", finishedUnseen: true })).toBe("working");
    expect(bucketOf({ plain: false, status: "unknown", finishedUnseen: true })).toBeNull();
    expect(bucketOf({ plain: true, status: "idle", finishedUnseen: true })).toBe("terminals");

    expect(matchesFilter({ plain: false, status: "idle", finishedUnseen: true }, "finished")).toBe(true);
    expect(matchesFilter({ plain: false, status: "idle", finishedUnseen: true }, "all")).toBe(true);
    expect(matchesFilter({ plain: true, status: "unknown" }, "all")).toBe(true);
    expect(matchesFilter({ plain: true, status: "unknown" }, "terminals")).toBe(true);
    expect(matchesFilter({ plain: true, status: "unknown" }, "idle")).toBe(false);
    expect(matchesFilter({ plain: false, status: "idle", finishedUnseen: true }, "idle")).toBe(false);
    expect(matchesFilter({ plain: false, status: "blocked", finishedUnseen: true }, "finished")).toBe(false);
  });
  it("counts every pane under All, plain ones included, and plain panes again under Terminals", () => {
    expect(filterCounts(flattenOverview(sample))).toEqual({ all: 6, blocked: 1, finished: 0, working: 1, idle: 1, terminals: 2 });
    expect(filterCounts([])).toEqual({ all: 0, blocked: 0, finished: 0, working: 0, idle: 0, terminals: 0 });

    const withFinished = [
      ws(1, "alpha", [
        tab(1, "t", [
          agent("f2", { paneNumber: 2, status: "done", finishedUnseen: true }),
          agent("f1", { paneNumber: 1, status: "idle", finishedUnseen: true }),
          agent("seen", { paneNumber: 3, status: "done", finishedUnseen: false }),
          agent("blk", { paneNumber: 4, status: "blocked", finishedUnseen: true }),
          agent("wrk", { paneNumber: 5, status: "working", finishedUnseen: true }),
          plain("sh", { paneNumber: 6, finishedUnseen: true }),
        ]),
      ]),
    ];
    const flat = flattenOverview(withFinished);
    expect(filterCounts(flat)).toEqual({ all: 6, blocked: 1, finished: 2, working: 1, idle: 1, terminals: 1 });
    expect(paneSections(withFinished, "finished", "").map((s) => ids(s.items))).toEqual([["f1", "f2"]]);
  });
});

describe("sections", () => {
  it("lists every workspace in number order with its agents and plain terminals in tab and pane order", () => {
    const sections = paneSections(sample, "all", "");
    expect(sections.map((s) => s.workspace.label)).toEqual(["alpha", "beta", "gamma", "empty"]);
    expect(ids(sections[0]!.items)).toEqual(["a1", "a2", "a3"]);
    expect(ids(sections[1]!.items)).toEqual(["b1", "b-sh"]);
    expect(ids(sections[2]!.items)).toEqual(["g-sh"]);
    expect(sections[3]!.items).toEqual([]);
  });
  it("a chip or a search leaves out workspaces with nothing to show", () => {
    expect(paneSections(sample, "blocked", "").map((s) => [s.workspace.label, ids(s.items)])).toEqual([["beta", ["b1"]]]);
    expect(paneSections(sample, "terminals", "").map((s) => ids(s.items))).toEqual([["b-sh"], ["g-sh"]]);
    expect(paneSections(sample, "all", "deploy").map((s) => ids(s.items))).toEqual([["b1"]]);
    expect(paneSections(sample, "idle", "nothing like it")).toEqual([]);
  });
  it("names remote machines, plain terminals included, and keeps a workspace with a local pane in backend order", () => {
    const remote = [
      ws(1, "lab", [tab(1, "t", [agent("hc:homelab/t1"), plain("hc:homelab/t2"), plain("hc:pi4/t3"), agent("hc:t4")])]),
      ws(2, "local", [tab(1, "t", [agent("hc:t5")])]),
    ];
    expect(paneSections(remote, "all", "").map((s) => [s.workspace.label, s.remoteMachines, s.hosts])).toEqual([
      ["lab", ["homelab", "pi4"], [LOCAL_HOST, "homelab", "pi4"]],
      ["local", [], [LOCAL_HOST]],
    ]);
    expect(paneSections(remote, "blocked", "")).toEqual([]);
  });
  it("counts the plain terminals a host lists", () => {
    const shells = [
      ws(1, "local-ws", [tab(1, "t", [agent("hc:t1", { status: "working" })])]),
      ws(2, "lacc-shells", [tab(1, "t", [plain("hc:lacc/t2"), plain("hc:lacc/t3")])]),
    ];
    const counts = hostCounts(shells, availableHosts(shells), "all");
    const listed = paneSections(shells, "all", "", "lacc").reduce((sum, s) => sum + s.items.length, 0);
    expect(listed).toBe(2);
    expect(counts).toEqual({ all: 3, [LOCAL_HOST]: 1, lacc: 2 });
  });
  it("lists a workspace with a local pane with the local ones, even when it also has remote panes", () => {
    const both = [
      ws(1, "remote-only", [tab(1, "t", [agent("hc:pi4/t1")])]),
      ws(2, "lab", [tab(1, "t", [agent("hc:homelab/t2"), agent("hc:t4")])]),
    ];
    const sections = paneSections(both, "all", "");
    expect(sections.map((s) => [s.workspace.label, s.hosts])).toEqual([
      ["lab", [LOCAL_HOST, "homelab"]],
      ["remote-only", ["pi4"]],
    ]);
  });
  it("lists available hosts with local first and filters sections and counts by host", () => {
    const mixed = [
      ws(1, "remote-only", [tab(1, "t", [agent("hc:lacc/t1", { status: "done" }), plain("hc:lacc/t2")])]),
      ws(2, "local-ws", [tab(1, "t", [agent("hc:t3", { status: "working" }), agent("rex:t4", { status: "blocked" })])]),
      ws(3, "empty-local", []),
    ];
    expect(availableHosts(mixed)).toEqual([LOCAL_HOST, "lacc"]);
    expect(paneHost(agent("hc:lacc/t1"))).toBe("lacc");
    expect(paneHost(agent("hc:t3"))).toBe(LOCAL_HOST);
    expect(hostCounts(mixed, availableHosts(mixed), "all")).toEqual({ all: 4, [LOCAL_HOST]: 2, lacc: 2 });
    expect(hostCounts(mixed, availableHosts(mixed), "terminals")).toEqual({ all: 1, [LOCAL_HOST]: 0, lacc: 1 });
    expect(paneSections(mixed, "all", "", "lacc").map((s) => [s.workspace.label, ids(s.items)])).toEqual([
      ["remote-only", ["hc:lacc/t1", "hc:lacc/t2"]],
    ]);
    expect(paneSections(mixed, "all", "", LOCAL_HOST).map((s) => [s.workspace.label, ids(s.items)])).toEqual([
      ["local-ws", ["hc:t3", "rex:t4"]],
      ["empty-local", []],
    ]);
  });
  it("finds plain terminals with a search under All, by place and by program", () => {
    expect(paneSections(sample, "all", "gamma").map((s) => ids(s.items))).toEqual([["g-sh"]]);
    expect(paneSections(sample, "all", "vim").map((s) => ids(s.items))).toEqual([["g-sh"]]);
    expect(paneSections(sample, "all", "beta").map((s) => ids(s.items))).toEqual([["b1", "b-sh"]]);
  });
});

describe("search", () => {
  const items = flattenOverview(sample);
  const find = (id: string) => items.find((item) => item.agent.terminalId === id)!;
  it("matches names, place, program and folder, ignoring case and padding", () => {
    expect(matchesQuery(find("b1"), "  DEPLOY ")).toBe(true);
    expect(matchesQuery(find("b1"), "beta")).toBe(true);
    expect(matchesQuery(find("g-sh"), "vim")).toBe(true);
    expect(matchesQuery(find("a1"), "/a")).toBe(true);
    expect(matchesQuery(find("a1"), "p-a1")).toBe(true);
    expect(matchesQuery(find("a1"), "deploy")).toBe(false);
    expect(matchesQuery(find("a1"), "   ")).toBe(true);
  });
});

describe("order and call-out", () => {
  it("orders by workspace, tab, then pane number, with unknown pane numbers last", () => {
    const items = flattenOverview([ws(1, "a", [tab(1, "t", [agent("z", { paneNumber: null }), agent("y", { paneNumber: 2 }), agent("x", { paneNumber: 1 })])])]);
    expect(ids([...items].sort(compareMuxOrder))).toEqual(["x", "y", "z"]);
  });
  it("calls out only agents that are blocked, never plain panes", () => {
    expect(ids(blockedAgents(flattenOverview(sample)))).toEqual(["b1"]);
    expect(blockedAgents(flattenOverview([ws(1, "a", [tab(1, "t", [plain("p", { status: "blocked" })])])]))).toEqual([]);
  });
});

describe("older daemon", () => {
  it("an agent row without any of the new fields still parses, with no invented values", () => {
    expect(agent("o")).toMatchObject({ paneNumber: null, lastActivityAt: null, lastActivitySource: null, stateChangedAt: null, stateChangedExact: false, stateChangeSeq: 0, sessionStartedAt: null, lastAssistantAt: null, model: null, cache: null, finishedUnseen: false });
  });
});

describe("backend filter", () => {
  const wsWith = (
    workspaceId: string,
    number: number,
    label: string,
    tabs: ReturnType<typeof tab>[],
    extra: Partial<OverviewWorkspace> = {},
  ): OverviewWorkspace => ({
    workspaceId,
    number,
    label,
    focused: false,
    cwd: `/ws${number}`,
    status: "idle",
    tabs,
    ...extra,
  });

  const multiBackendWorkspaces: OverviewWorkspace[] = [
    wsWith("hc:ws:remote", 1, "remote-hc", [
      tab(1, "t", [
        agent("hc:lacc/t1", { backend: "herdr-core", status: "working" }),
        plain("hc:lacc/t2", { backend: "herdr-core" }),
      ]),
    ], { backend: "herdr-core" }),
    wsWith("hc:ws:local", 2, "local-hc", [
      tab(1, "t", [
        agent("hc:t3", { backend: "herdr-core", status: "blocked" }),
      ]),
    ], { backend: "herdr-core" }),
    wsWith("rex:session:s1", 3, "rex-dev", [
      tab(1, "t", [
        agent("rex:block:b1", { backend: "rex", status: "idle" }),
        plain("rex:block:b2", { backend: "rex" }),
      ]),
    ], { backend: "rex" }),
    wsWith("tmux:ws:$0", 4, "tmux-shells", [
      tab(1, "t", [
        plain("tmux:%1", { backend: "tmux" }),
        plain("tmux:%2", { backend: "tmux" }),
      ]),
    ], { backend: "tmux" }),
    wsWith("tmux:ws:$1", 5, "tmux-empty", [], { backend: "tmux" }),
  ];

  it("resolves pane and workspace backends from explicit fields, ID prefixes (including remote herdr-core), and workspace fallback", () => {
    expect(BACKEND_FILTERS.map((entry) => entry.id)).toEqual(["herdr-core", "rex", "tmux"]);
    expect(paneBackend(agent("hc:lacc/t1"))).toBe("herdr-core");
    expect(paneHost(agent("hc:lacc/t1"))).toBe("lacc");
    expect(paneBackend(agent("hc:t3"))).toBe("herdr-core");
    expect(paneBackend(agent("rex:block:b1"))).toBe("rex");
    expect(paneBackend(agent("tmux:%1"))).toBe("tmux");
    expect(paneBackend(agent("unprefixed", { backend: "rex" }))).toBe("rex");
    expect(paneBackend(agent("unprefixed"), { id: "tmux:ws:$0" })).toBe("tmux");
    expect(paneBackend(agent("unprefixed"), { id: "w1", backend: "herdr-core" })).toBe("herdr-core");
    expect(paneBackend(agent("unprefixed"))).toBeNull();
    expect(matchesBackend(agent("unprefixed"), "all")).toBe(true);
    expect(matchesBackend(agent("unprefixed"), "tmux")).toBe(false);
    expect(workspaceBackends(wsWith("tmux:ws:$1", 1, "empty", []))).toEqual(["tmux"]);
    expect(workspaceBackends(wsWith("w1", 1, "explicit", [], { backend: "rex" }))).toEqual(["rex"]);
  });

  it("lists available backends in canonical order from daemon health and present workspaces", () => {
    const autoHealth: BackendsHealth = {
      mode: "auto",
      herdrCore: { enabled: true, available: true, version: "1.0.0", terminals: 2, error: null },
      rex: { enabled: true, available: false, version: null, sessions: 0, error: "not running" },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
    };
    const tmuxOnlyHealth: BackendsHealth = {
      mode: "tmux",
      herdrCore: { enabled: false, available: false, version: null, terminals: 0, error: null },
      rex: { enabled: false, available: false, version: null, sessions: 0, error: null },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
    };
    expect(availableBackends([], undefined)).toEqual(["herdr-core", "rex", "tmux"]);
    expect(availableBackends([], autoHealth)).toEqual(["herdr-core", "rex", "tmux"]);
    expect(availableBackends([multiBackendWorkspaces[3]!], tmuxOnlyHealth)).toEqual(["tmux"]);
    expect(availableBackends([multiBackendWorkspaces[2]!, multiBackendWorkspaces[3]!], tmuxOnlyHealth)).toEqual(["rex", "tmux"]);
  });

  it("filters sections by backend, including remote herdr-core, plain terminals, and empty workspaces", () => {
    expect(paneSections(multiBackendWorkspaces, "all", "", "all", "herdr-core").map((s) => [s.workspace.label, ids(s.items)])).toEqual([
      ["local-hc", ["hc:t3"]],
      ["remote-hc", ["hc:lacc/t1", "hc:lacc/t2"]],
    ]);
    expect(paneSections(multiBackendWorkspaces, "all", "", "all", "rex").map((s) => [s.workspace.label, ids(s.items)])).toEqual([
      ["rex-dev", ["rex:block:b1", "rex:block:b2"]],
    ]);
    expect(paneSections(multiBackendWorkspaces, "all", "", "all", "tmux").map((s) => [s.workspace.label, ids(s.items)])).toEqual([
      ["tmux-shells", ["tmux:%1", "tmux:%2"]],
      ["tmux-empty", []],
    ]);
    // Combining remote host + non-herdr-core backend produces empty state.
    expect(paneSections(multiBackendWorkspaces, "all", "", "lacc", "rex")).toEqual([]);
    expect(paneSections(multiBackendWorkspaces, "all", "", "lacc", "tmux")).toEqual([]);
    expect(paneSections(multiBackendWorkspaces, "all", "", "lacc", "herdr-core").map((s) => [s.workspace.label, ids(s.items)])).toEqual([
      ["remote-hc", ["hc:lacc/t1", "hc:lacc/t2"]],
    ]);
  });

  it("does not emit an empty card for a mixed workspace when host and backend filters intersect to zero panes", () => {
    const mixedWs = [
      ws(1, "mixed", [tab(1, "t", [agent("hc:lacc/t1", { status: "working" }), agent("tmux:%1", { status: "idle" })])]),
    ];
    expect(paneSections(mixedWs, "all", "", "lacc", "tmux")).toEqual([]);
    expect(paneSections(mixedWs, "all", "", "lacc", "herdr-core").map((s) => ids(s.items))).toEqual([["hc:lacc/t1"]]);
    expect(paneSections(mixedWs, "all", "", LOCAL_HOST, "tmux").map((s) => ids(s.items))).toEqual([["tmux:%1"]]);
  });

  it("cross-filters status, host, and backend counts consistently with rendered rows", () => {
    const hosts = availableHosts(multiBackendWorkspaces);
    const backends = availableBackends(multiBackendWorkspaces);

    // Backend counts under All (plain terminals included) and Terminals
    expect(backendCounts(multiBackendWorkspaces, backends, "all", "all")).toEqual({
      all: 7,
      "herdr-core": 3,
      rex: 2,
      tmux: 2,
    });
    expect(backendCounts(multiBackendWorkspaces, backends, "terminals", "all")).toEqual({
      all: 4,
      "herdr-core": 1,
      rex: 1,
      tmux: 2,
    });
    expect(backendCounts(multiBackendWorkspaces, backends, "all", "lacc")).toEqual({
      all: 2,
      "herdr-core": 2,
      rex: 0,
      tmux: 0,
    });
    expect(backendCounts(multiBackendWorkspaces, backends, "all", LOCAL_HOST)).toEqual({
      all: 5,
      "herdr-core": 1,
      rex: 2,
      tmux: 2,
    });

    // Host counts scoped by backend filter
    expect(hostCounts(multiBackendWorkspaces, hosts, "all", "herdr-core")).toEqual({
      all: 3,
      [LOCAL_HOST]: 1,
      lacc: 2,
    });
    expect(hostCounts(multiBackendWorkspaces, hosts, "all", "rex")).toEqual({
      all: 2,
      [LOCAL_HOST]: 2,
      lacc: 0,
    });
    expect(hostCounts(multiBackendWorkspaces, hosts, "all", "tmux")).toEqual({
      all: 2,
      [LOCAL_HOST]: 2,
      lacc: 0,
    });

    // Status counts scoped by both host and backend filters
    const allItems = flattenOverview(multiBackendWorkspaces);
    const hcLocal = allItems.filter((item) => matchesHost(item.agent, LOCAL_HOST) && matchesBackend(item.agent, "herdr-core", item.workspace));
    expect(filterCounts(hcLocal)).toEqual({ all: 1, blocked: 1, finished: 0, working: 0, idle: 0, terminals: 0 });
    const hcRemote = allItems.filter((item) => matchesHost(item.agent, "lacc") && matchesBackend(item.agent, "herdr-core", item.workspace));
    expect(filterCounts(hcRemote)).toEqual({ all: 2, blocked: 0, finished: 0, working: 1, idle: 0, terminals: 1 });
    const tmuxLocal = allItems.filter((item) => matchesHost(item.agent, LOCAL_HOST) && matchesBackend(item.agent, "tmux", item.workspace));
    expect(filterCounts(tmuxLocal)).toEqual({ all: 2, blocked: 0, finished: 0, working: 0, idle: 0, terminals: 2 });
  });

  it("matches backend names in search queries", () => {
    const items = flattenOverview(multiBackendWorkspaces);
    const byId = (id: string) => items.find((item) => item.agent.terminalId === id)!;
    expect(matchesQuery(byId("hc:lacc/t1"), "herdr-core")).toBe(true);
    expect(matchesQuery(byId("rex:block:b1"), "REX")).toBe(true);
    expect(matchesQuery(byId("tmux:%1"), "tmux")).toBe(true);
    expect(matchesQuery(byId("tmux:%1"), "rex")).toBe(false);
  });
});

describe("backendSummary", () => {
  const nowMs = Date.parse("2026-11-12T12:00:00Z");
  const fiveMinAgo = Date.parse("2026-11-12T11:55:00Z");
  const yesterday = Date.parse("2026-11-11T11:55:00Z");

  it("shows stale warning with last successful update time instead of Connected when a refresh error occurs", () => {
    expect(
      backendSummary({ status: "connected" }, undefined, {
        error: new Error("timeout"),
        lastUpdatedAt: fiveMinAgo,
        nowMs,
        timeZone: "UTC",
      }),
    ).toEqual({ tone: "warning", text: "May be stale · updated 11:55" });

    expect(
      backendSummary({ status: "connected" }, undefined, {
        error: new Error("timeout"),
        lastUpdatedAt: yesterday,
        nowMs,
        timeZone: "UTC",
      }),
    ).toEqual({ tone: "warning", text: "May be stale · updated 11 Nov 11:55" });

    expect(
      backendSummary({ status: "connected" }, undefined, {
        error: new Error("timeout"),
        lastUpdatedAt: 0,
        nowMs,
        timeZone: "UTC",
      }),
    ).toEqual({ tone: "warning", text: "May be stale" });
  });

  it("shows danger tone on error when previously unavailable or never loaded", () => {
    expect(
      backendSummary({ status: "unavailable" }, undefined, {
        error: new Error("offline"),
        lastUpdatedAt: fiveMinAgo,
        nowMs,
        timeZone: "UTC",
      }),
    ).toEqual({ tone: "danger", text: "May be stale · updated 11:55" });

    expect(backendSummary(undefined, undefined, { error: new Error("offline"), nowMs })).toEqual({
      tone: "danger",
      text: "Connection error",
    });
  });

  it("preserves healthy summary when there is no error", () => {
    expect(backendSummary(undefined, undefined)).toEqual({ tone: "muted", text: "Connecting…" });
    expect(backendSummary({ status: "connected" }, undefined)).toEqual({ tone: "success", text: "Connected" });
    expect(backendSummary({ status: "unavailable" }, undefined)).toEqual({ tone: "danger", text: "No backend reachable" });
  });

  it("stays green with no down suffix in Auto mode when only tmux is ready and optional backends are unconfigured", () => {
    const autoTmuxOnly: BackendsHealth = {
      mode: "auto",
      herdrCore: {
        enabled: true,
        available: false,
        reason: "not_running",
        configured: false,
        wasAvailable: false,
        version: null,
        terminals: 0,
        error: "socket not found",
      },
      rex: {
        enabled: true,
        available: false,
        reason: "not_installed",
        configured: false,
        wasAvailable: false,
        version: null,
        sessions: 0,
        error: "rex not found",
      },
      tmux: {
        enabled: true,
        available: true,
        reason: "ready",
        configured: false,
        wasAvailable: true,
        version: "3.4",
        sessions: 1,
        error: null,
      },
    };
    expect(backendSummary({ status: "connected" }, autoTmuxOnly)).toEqual({ tone: "success", text: "tmux" });
  });

  it("keeps healthy backends green and splits the unavailable backends that count as down into downText", () => {
    // Configured backend not running -> green up pill + named warning pill
    expect(
      backendSummary(
        { status: "connected" },
        {
          mode: "auto",
          herdrCore: {
            enabled: true,
            available: false,
            reason: "not_running",
            configured: true,
            wasAvailable: false,
            version: null,
            terminals: 0,
            error: "socket missing",
          },
          rex: {
            enabled: true,
            available: false,
            reason: "not_installed",
            configured: false,
            wasAvailable: false,
            version: null,
            sessions: 0,
            error: null,
          },
          tmux: {
            enabled: true,
            available: true,
            reason: "ready",
            configured: false,
            wasAvailable: true,
            version: "3.4",
            sessions: 1,
            error: null,
          },
        },
      ),
    ).toEqual({ tone: "success", text: "tmux", downText: "herdr-core down" });

    // herdr-core that was available earlier warns alongside a failed backend
    expect(
      backendSummary(
        { status: "connected" },
        {
          mode: "auto",
          herdrCore: {
            enabled: true,
            available: false,
            reason: "not_running",
            configured: false,
            wasAvailable: true,
            version: null,
            terminals: 0,
            error: "disconnected",
          },
          rex: {
            enabled: true,
            available: false,
            reason: "failed",
            configured: false,
            wasAvailable: false,
            version: null,
            sessions: 0,
            error: "timeout",
          },
          tmux: {
            enabled: true,
            available: true,
            reason: "ready",
            configured: false,
            wasAvailable: true,
            version: "3.4",
            sessions: 1,
            error: null,
          },
        },
      ),
    ).toEqual({ tone: "success", text: "tmux", downText: "herdr-core · Rex (Experimental) down" });

    // Unconfigured Rex previously connected with no failures stays completely green
    expect(
      backendSummary(
        { status: "connected" },
        {
          mode: "auto",
          herdrCore: {
            enabled: true,
            available: true,
            reason: "ready",
            configured: false,
            wasAvailable: true,
            version: "0.9.4",
            terminals: 1,
            error: null,
          },
          rex: {
            enabled: true,
            available: false,
            reason: "not_running",
            configured: false,
            wasAvailable: true,
            version: null,
            sessions: 0,
            error: "no active Rex server running",
          },
          tmux: {
            enabled: true,
            available: true,
            reason: "ready",
            configured: false,
            wasAvailable: true,
            version: "3.4",
            sessions: 0,
            error: null,
          },
        },
      ),
    ).toEqual({ tone: "success", text: "herdr-core · tmux" });

    // Legacy daemon omitting reason splits unavailable backends into downText
    expect(
      backendSummary(
        { status: "connected" },
        {
          mode: "auto",
          herdrCore: { enabled: true, available: false, version: null, terminals: 0, error: "ENOENT" },
          rex: { enabled: true, available: false, version: null, sessions: 0, error: "ENOENT" },
          tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
        },
      ),
    ).toEqual({ tone: "success", text: "tmux", downText: "herdr-core · Rex (Experimental) down" });

    // herdr-core never seen, Rex and tmux previously available -> no warning at all
    const stopped = { enabled: true, available: false, reason: "not_running" as const, configured: false, version: null, error: null };
    expect(
      backendSummary(
        { status: "connected" },
        {
          mode: "auto",
          herdrCore: { ...stopped, wasAvailable: false, terminals: 0 },
          rex: { ...stopped, wasAvailable: true, sessions: 0 },
          tmux: { ...stopped, available: true, reason: "ready", wasAvailable: true, sessions: 1 },
        },
      ),
    ).toEqual({ tone: "success", text: "tmux" });

    // Nothing up while the connection still reads as connected -> the text itself says "down"
    expect(
      backendSummary(
        { status: "connected" },
        {
          mode: "auto",
          herdrCore: { ...stopped, wasAvailable: true, terminals: 0 },
          tmux: { ...stopped, wasAvailable: true, sessions: 0 },
        },
      ),
    ).toEqual({ tone: "warning", text: "herdr-core down" });

    // All backends unreachable -> danger
    expect(
      backendSummary(
        { status: "unavailable" },
        {
          mode: "auto",
          herdrCore: {
            enabled: true,
            available: false,
            reason: "not_running",
            configured: false,
            wasAvailable: false,
            version: null,
            terminals: 0,
            error: "socket missing",
          },
          rex: {
            enabled: true,
            available: false,
            reason: "not_installed",
            configured: false,
            wasAvailable: false,
            version: null,
            sessions: 0,
            error: "not found",
          },
          tmux: {
            enabled: true,
            available: false,
            reason: "not_installed",
            configured: false,
            wasAvailable: false,
            version: null,
            sessions: 0,
            error: "not found",
          },
        },
      ),
    ).toEqual({ tone: "danger", text: "No backend reachable" });
  });
});

describe("remote poll gating", () => {
  const homelab = { serverId: "srv_homelab", label: "homelab", status: "online" as const };
  const sgcc = { serverId: "srv_sgcc", label: "sgcc", status: "online" as const };
  const resolutions: ReadonlyMap<string, RemoteHostResolution> = new Map<string, RemoteHostResolution>([
    ["homelab", { status: "matched", host: homelab }],
    // A second machine name resolving to the same Paseo host (by its serverId).
    ["srv_homelab", { status: "matched", host: homelab }],
    ["sgcc", { status: "matched", host: sgcc }],
    ["lacc", { status: "offline", host: { serverId: "srv_lacc", label: "lacc", status: "offline" } }],
    ["dup", { status: "ambiguous" }],
    ["nowhere", { status: "unmatched" }],
  ]);

  it("polls every matched online host under the all filter, and nothing unmatched, offline, or ambiguous", () => {
    expect([...remotePollServerIds(resolutions, "all", true)]).toEqual(["srv_homelab", "srv_sgcc"]);
  });

  it("polls no remote host under the local filter", () => {
    expect(remotePollServerIds(resolutions, LOCAL_HOST, true).size).toBe(0);
  });

  it("polls only the chosen machine's host under a remote host filter", () => {
    expect([...remotePollServerIds(resolutions, "sgcc", true)]).toEqual(["srv_sgcc"]);
    expect([...remotePollServerIds(resolutions, "srv_homelab", true)]).toEqual(["srv_homelab"]);
    expect(remotePollServerIds(resolutions, "lacc", true).size).toBe(0);
    expect(remotePollServerIds(resolutions, "gone", true).size).toBe(0);
  });

  it("polls no remote host under a tmux Backend filter, which has no remote panes", () => {
    for (const hostFilter of ["all", "homelab", "sgcc"]) {
      expect(remotePollServerIds(resolutions, hostFilter, true, "tmux").size).toBe(0);
    }
    expect(remotePollServerIds(resolutions, "all", true, "tmux")).toBe(remotePollServerIds(new Map(), "all", false));
  });

  it("polls under the all, herdr-core, and rex Backend filters as the Host filter decides (and scopes per machine when machineBackends is provided)", () => {
    for (const hostFilter of ["all", LOCAL_HOST, "homelab", "sgcc", "lacc"]) {
      const hostOnly = [...remotePollServerIds(resolutions, hostFilter, true)];
      expect([...remotePollServerIds(resolutions, hostFilter, true, "all")]).toEqual(hostOnly);
      expect([...remotePollServerIds(resolutions, hostFilter, true, "herdr-core")]).toEqual(hostOnly);
      expect([...remotePollServerIds(resolutions, hostFilter, true, "rex")]).toEqual(hostOnly);
    }
    expect([...remotePollServerIds(resolutions, "all", true, "herdr-core")]).toEqual(["srv_homelab", "srv_sgcc"]);
    expect([...remotePollServerIds(resolutions, "all", true, "rex")]).toEqual(["srv_homelab", "srv_sgcc"]);

    const machineBackends = new Map<string, ReadonlySet<"herdr-core" | "rex" | "tmux">>([
      ["homelab", new Set(["herdr-core"])],
      ["sgcc", new Set(["rex"])],
    ]);
    expect([...remotePollServerIds(resolutions, "all", true, "all", machineBackends)]).toEqual(["srv_homelab", "srv_sgcc"]);
    expect([...remotePollServerIds(resolutions, "all", true, "herdr-core", machineBackends)]).toEqual(["srv_homelab"]);
    expect([...remotePollServerIds(resolutions, "all", true, "rex", machineBackends)]).toEqual(["srv_sgcc"]);
    expect(remotePollServerIds(resolutions, "homelab", true, "rex", machineBackends).size).toBe(0);
    expect(remotePollServerIds(resolutions, "sgcc", true, "herdr-core", machineBackends).size).toBe(0);
    expect(remotePollServerIds(resolutions, "all", true, "tmux", machineBackends).size).toBe(0);
  });

  it("polls nothing while the app is in the background, whatever the filter", () => {
    for (const filter of ["all", LOCAL_HOST, "homelab", "sgcc"]) {
      expect(remotePollServerIds(resolutions, filter, false).size).toBe(0);
    }
  });

  it("returns one shared empty set when nothing polls, so callers' memos stay stable", () => {
    expect(remotePollServerIds(resolutions, LOCAL_HOST, true)).toBe(remotePollServerIds(new Map(), "all", false));
    expect(remotePollServerIds(new Map(), "all", true)).toBe(remotePollServerIds(resolutions, "nowhere", true));
  });
});

/**
 * `paneSections` as it was before #109 §2 (with `all` listing plain terminals, as it has since #192): it re-flattened, re-sorted and re-grouped the overview on every call,
 * and every Host and Backend chip count was one more call. The reference the single-pass index must match exactly.
 */
function legacyPaneSections(
  workspaces: readonly OverviewWorkspace[],
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
): PaneSection[] {
  const showEmpty = filter === "all" && !query.trim();
  const ordered = [...workspaces]
    .map((workspace) => ({
      workspace,
      remoteMachines: workspaceMachines(workspace),
      hosts: workspaceHosts(workspace),
      backends: workspaceBackends(workspace),
    }))
    .sort((a, b) => Number(!a.hosts.includes(LOCAL_HOST)) - Number(!b.hosts.includes(LOCAL_HOST)) || a.workspace.number - b.workspace.number);
  const sections: PaneSection[] = [];
  for (const { workspace, remoteMachines, hosts, backends } of ordered) {
    const own = flattenOverview([workspace])
      .sort(compareMuxOrder)
      .filter(
        (item) =>
          matchesHost(item.agent, hostFilter) &&
          matchesBackend(item.agent, backendFilter, item.workspace),
      );
    const shown = own.filter((item) => matchesFilter(item.agent, filter) && matchesQuery(item, query));
    const isEmptyWorkspace = workspace.tabs.every((tab) => tab.agents.length === 0);
    const hostMatches = hostFilter === "all" || hosts.includes(hostFilter);
    const backendMatches = backendFilter === "all" || backends.includes(backendFilter);
    if (shown.length === 0 && !(showEmpty && isEmptyWorkspace && hostMatches && backendMatches)) continue;
    sections.push({
      workspace: {
        id: workspace.workspaceId,
        number: workspace.number,
        label: workspace.label,
        cwd: workspace.cwd,
        ...(workspace.backend ? { backend: workspace.backend } : {}),
      },
      items: shown,
      remoteMachines,
      hosts,
    });
  }
  return sections;
}

const listedRows = (sections: readonly PaneSection[]) => sections.reduce((sum, section) => sum + section.items.length, 0);

function legacyHostCounts(workspaces: readonly OverviewWorkspace[], hosts: readonly string[], filter: PaneFilter, backendFilter: BackendFilter): Record<string, number> {
  const rows = (host: HostFilter) => listedRows(legacyPaneSections(workspaces, filter, "", host, backendFilter));
  return Object.fromEntries([["all", rows("all")], ...hosts.map((host) => [host, rows(host)])]);
}

function legacyBackendCounts(workspaces: readonly OverviewWorkspace[], backends: readonly BackendKind[], filter: PaneFilter, hostFilter: HostFilter): Record<string, number> {
  const rows = (backend: BackendFilter) => listedRows(legacyPaneSections(workspaces, filter, "", hostFilter, backend));
  return Object.fromEntries([["all", rows("all")], ...backends.map((backend) => [backend, rows(backend)])]);
}

/** mulberry32: a small seeded generator, so a failing fixture can be replayed from its seed. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A random overview covering what the grouping has to get right: local and remote (herdr-core and Rex) panes, every
 * status with and without finished-unseen, plain terminals, panes whose backend comes from an explicit field, their ID or
 * only their workspace, empty workspaces and tabs, tied workspace and tab numbers, unknown pane numbers, and the odd
 * workspace ID listed twice.
 */
function randomOverview(rand: () => number): OverviewWorkspace[] {
  const pick = <T,>(choices: readonly T[]): T => choices[Math.floor(rand() * choices.length)]!;
  const below = (n: number) => Math.floor(rand() * n);
  const statuses = ["blocked", "working", "idle", "done", "unknown"] as const;
  let serial = 0;
  return Array.from({ length: below(7) }, (): OverviewWorkspace => {
    const prefix = pick(["hc:", "rex:", "tmux:", ""] as const);
    const backend = pick([undefined, undefined, "herdr-core", "rex", "tmux"] as const);
    const tabs = Array.from({ length: below(3) }, (_, t) =>
      tab(1 + below(3), `t${t}`, Array.from({ length: below(5) }, () => {
        const host = pick([null, null, "lacc", "homelab"] as const);
        const paneId = pick(["hc:", "hc:", "rex:", "tmux:", ""] as const);
        const id = `${paneId}${host && paneId !== "tmux:" && paneId !== "" ? `${host}/` : ""}p${serial++}`;
        const extra: Partial<OverviewAgent> = {
          status: pick(statuses),
          finishedUnseen: rand() < 0.3,
          paneNumber: rand() < 0.2 ? null : 1 + below(4),
          title: pick(["Deploy fix", "lint the repo", id]),
          ...(rand() < 0.2 ? { backend: pick(["herdr-core", "rex", "tmux"] as const) } : {}),
        };
        return rand() < 0.35 ? plain(id, extra) : agent(id, extra);
      })),
    );
    return {
      workspaceId: `${prefix}ws${below(8)}`,
      number: 1 + below(5),
      label: pick(["alpha", "beta", "ops"]),
      focused: false,
      cwd: pick(["/a", null]),
      status: "idle",
      tabs,
      ...(backend ? { backend } : {}),
    };
  });
}

describe("single-pass overview index", () => {
  const SEEDS = 80;
  const filters = PANE_FILTERS.map((entry) => entry.id);

  it("lists the same sections as the legacy per-call grouping, for every filter, host, backend and search", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const workspaces = randomOverview(seeded(seed));
      const index = indexOverview(workspaces);
      for (const filter of filters) {
        for (const host of ["all", ...availableHosts(workspaces), "nowhere"]) {
          for (const backend of ["all", ...BACKEND_FILTERS.map((entry) => entry.id)] as BackendFilter[]) {
            for (const query of ["", "lint", "LACC"]) {
              expect(paneSectionsOf(index, filter, query, host, backend), `seed ${seed} ${filter}/${host}/${backend}/"${query}"`).toEqual(
                legacyPaneSections(workspaces, filter, query, host, backend),
              );
            }
          }
        }
      }
    }
  });

  it("counts on every Host and Backend chip exactly the rows that chip would list, as the legacy per-chip calls did", () => {
    const seen = { remote: false, plainOnly: false, zeroChip: false, empty: false };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const workspaces = randomOverview(seeded(seed));
      const index = indexOverview(workspaces);
      const hosts = availableHosts(workspaces);
      const backends = availableBackends(workspaces);
      seen.remote ||= hosts.some((host) => host !== LOCAL_HOST);
      seen.empty ||= workspaces.some((workspace) => workspace.tabs.every((t) => t.agents.length === 0));
      for (const filter of filters) {
        for (const activeHost of ["all", ...hosts]) {
          for (const activeBackend of ["all", ...backends] as BackendFilter[]) {
            const label = `seed ${seed} ${filter}/${activeHost}/${activeBackend}`;
            const counts = chipCounts(index, hosts, backends, filter, activeHost, activeBackend);
            expect(counts.hosts, label).toEqual(legacyHostCounts(workspaces, hosts, filter, activeBackend));
            expect(counts.backends, label).toEqual(legacyBackendCounts(workspaces, backends, filter, activeHost));
            // And against what the new sections list when that chip is chosen.
            for (const host of ["all", ...hosts]) {
              expect(counts.hosts[host], `${label} host ${host}`).toBe(listedRows(paneSectionsOf(index, filter, "", host, activeBackend)));
            }
            for (const backend of ["all", ...backends] as BackendFilter[]) {
              expect(counts.backends[backend], `${label} backend ${backend}`).toBe(listedRows(paneSectionsOf(index, filter, "", activeHost, backend)));
            }
            seen.zeroChip ||= Object.values(counts.hosts).includes(0);
            seen.plainOnly ||=
              filter === "all" && paneSectionsOf(index, filter, "", activeHost, activeBackend).some((s) => s.items.length > 0 && s.items.every((item) => item.agent.plain));
          }
        }
      }
    }
    // The fixtures did exercise the cases the counts have to get right.
    expect(seen).toEqual({ remote: true, plainOnly: true, zeroChip: true, empty: true });
  });

  it("carries the flat pane list in flattenOverview's own order, sharing its pane objects with the sorted sections", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const workspaces = randomOverview(seeded(seed));
      const index = indexOverview(workspaces);
      expect(index.items, `seed ${seed}`).toEqual(flattenOverview(workspaces));
      // Indexing sorts a copy: the flat list keeps the overview's order, and the sections hold those same pane objects.
      const indexed = new Set(index.workspaces.flatMap((workspace) => workspace.panes.map((pane) => pane.item)));
      expect(indexed, `seed ${seed}`).toEqual(new Set(index.items));
      expect([...indexed].every((item) => index.items.includes(item)), `seed ${seed}`).toBe(true);
    }
  });
});

describe("herdr-core remote workspace grouping and compatibility (issue #154 Fix A)", () => {
  it("keeps local and remote herdr-core workspaces in the same default space distinct and targets the right workspace on +", () => {
    const localWs: OverviewWorkspace = {
      backend: "herdr-core",
      workspaceId: "hc:ws:default",
      number: 1,
      label: "default",
      focused: false,
      cwd: "/Users/alice/repo/paseo-mux",
      status: "idle",
      tabs: [
        {
          tabId: "hc:tab:default:main",
          number: 1,
          label: "main",
          focused: false,
          status: "idle",
          agents: [agent("hc:t1", { paneId: "hc:t1", cwd: "/Users/alice/repo/paseo-mux" })],
        },
      ],
    };
    const remoteWs: OverviewWorkspace = {
      backend: "herdr-core",
      workspaceId: "hc:homelab/ws:default",
      number: 2,
      label: "default",
      focused: false,
      cwd: "/home/alice/repo/paseo-mux",
      status: "working",
      tabs: [
        {
          tabId: "hc:homelab/tab:default:main",
          number: 1,
          label: "main",
          focused: false,
          status: "working",
          agents: [agent("hc:homelab/t3", { paneId: "hc:homelab/t3", status: "working", cwd: "/home/alice/repo/paseo-mux" })],
        },
      ],
    };

    expect(workspaceMachines(localWs)).toEqual([]);
    expect(workspaceHosts(localWs)).toEqual([LOCAL_HOST]);
    expect(workspaceMachines(remoteWs)).toEqual(["homelab"]);
    expect(workspaceHosts(remoteWs)).toEqual(["homelab"]);
    expect(availableHosts([remoteWs, localWs])).toEqual([LOCAL_HOST, "homelab"]);

    const legacySections = paneSections([remoteWs, localWs], "all", "");
    expect(legacySections.map((s) => s.workspace.id)).toEqual(["hc:ws:default", "hc:homelab/ws:default"]);
    expect(legacySections[0]!.hosts).toEqual([LOCAL_HOST]);
    expect(legacySections[1]!.hosts).toEqual(["homelab"]);

    // Under Project grouping with host filter, "+" targets the matching machine's workspace ID
    const remoteProjectSections = groupedSections([localWs, remoteWs], "all", "", "homelab", "all", { by: "project" });
    expect(remoteProjectSections).toHaveLength(1);
    expect(remoteProjectSections[0]!.newWorkspaceId).toBe("hc:homelab/ws:default");
    expect(remoteProjectSections[0]!.hosts).toEqual(["homelab"]);

    const localProjectSections = groupedSections([localWs, remoteWs], "all", "", LOCAL_HOST, "all", { by: "project" });
    expect(localProjectSections).toHaveLength(1);
    expect(localProjectSections[0]!.newWorkspaceId).toBe("hc:ws:default");
    expect(localProjectSections[0]!.hosts).toEqual([LOCAL_HOST]);
  });

  it("classifies empty remote workspaces by workspaceId host and remains backwards-compatible with legacy hc:ws:<space> mixed workspaces", () => {
    const emptyRemote: OverviewWorkspace = {
      backend: "herdr-core",
      workspaceId: "hc:homelab/ws:default",
      number: 1,
      label: "default",
      focused: false,
      cwd: null,
      status: "unknown",
      tabs: [],
    };
    expect(workspaceMachines(emptyRemote)).toEqual(["homelab"]);
    expect(workspaceHosts(emptyRemote)).toEqual(["homelab"]);
    expect(availableHosts([emptyRemote])).toEqual(["homelab"]);
    expect(groupedSections([emptyRemote], "all", "", LOCAL_HOST, "all", { by: "project" })).toEqual([]);
    const shownForRemote = groupedSections([emptyRemote], "all", "", "homelab", "all", { by: "project" });
    expect(shownForRemote).toHaveLength(1);
    expect(shownForRemote[0]!.newWorkspaceId).toBe("hc:homelab/ws:default");
    expect(shownForRemote[0]!.remoteMachines).toEqual(["homelab"]);

    // Legacy daemon payload: remote pane inside un-prefixed `hc:ws:default`
    const legacyMixed: OverviewWorkspace = {
      backend: "herdr-core",
      workspaceId: "hc:ws:default",
      number: 2,
      label: "default",
      focused: false,
      cwd: "/Users/alice/repo",
      status: "idle",
      tabs: [
        {
          tabId: "hc:tab:default:main",
          number: 1,
          label: "main",
          focused: false,
          status: "idle",
          agents: [agent("hc:t1", { paneId: "hc:t1" }), agent("hc:homelab/t3", { paneId: "hc:homelab/t3" })],
        },
      ],
    };
    expect(workspaceMachines(legacyMixed)).toEqual(["homelab"]);
    expect(workspaceHosts(legacyMixed)).toEqual([LOCAL_HOST, "homelab"]);
  });
});

describe("unified chip counts and visible rows across all grouping modes", () => {
  const filters = PANE_FILTERS.map((entry) => entry.id);
  const groupModes = OVERVIEW_GROUP_OPTIONS.map((entry) => entry.id);

  function assertAllCountsMatchVisibleRows(index: OverviewIndex, hosts: readonly string[], backends: readonly BackendKind[], labelPrefix: string) {
    const dedupedItems = dedupedPanesOf(index).map((entry) => entry.pane.item);

    for (const activeHost of ["all", ...hosts]) {
      for (const activeBackend of ["all", ...backends] as BackendFilter[]) {
        const scopedItems = dedupedItems.filter(
          (item) => matchesHost(item.agent, activeHost) && matchesBackend(item.agent, activeBackend, item.workspace),
        );
        const byFilterFromItems = filterCounts(scopedItems);
        const byFilterFromIndex = filterCountsOf(index, activeHost, activeBackend);
        expect(byFilterFromIndex, `${labelPrefix} filterCountsOf ${activeHost}/${activeBackend}`).toEqual(byFilterFromItems);

        for (const filter of filters) {
          const ctx = `${labelPrefix} ${filter}/${activeHost}/${activeBackend}`;
          const chips = chipCounts(index, hosts, backends, filter, activeHost, activeBackend);
          const expectedVisible = matchingPanesOf(index, filter, "", activeHost, activeBackend).length;

          expect(byFilterFromItems[filter], `${ctx} filterCounts`).toBe(expectedVisible);
          expect(chips.hosts[activeHost], `${ctx} chipCounts.hosts[${activeHost}]`).toBe(expectedVisible);
          expect(chips.backends[activeBackend], `${ctx} chipCounts.backends[${activeBackend}]`).toBe(expectedVisible);
          expect(listedRows(paneSectionsOf(index, filter, "", activeHost, activeBackend)), `${ctx} paneSectionsOf`).toBe(expectedVisible);

          for (const by of groupModes) {
            const grouped = groupedSectionsOf(index, filter, "", activeHost, activeBackend, { by });
            expect(listedRows(grouped), `${ctx} grouped(${by})`).toBe(expectedVisible);
          }

          // Cross-check every other host chip and backend chip against groupedSectionsOf across all 5 modes.
          for (const candidateHost of ["all", ...hosts]) {
            const hostExpected = listedRows(groupedSectionsOf(index, filter, "", candidateHost, activeBackend, { by: "project" }));
            expect(chips.hosts[candidateHost], `${ctx} host chip ${candidateHost}`).toBe(hostExpected);
          }
          for (const candidateBackend of ["all", ...backends] as BackendFilter[]) {
            const backendExpected = listedRows(groupedSectionsOf(index, filter, "", activeHost, candidateBackend, { by: "backend" }));
            expect(chips.backends[candidateBackend], `${ctx} backend chip ${candidateBackend}`).toBe(backendExpected);
          }
        }
      }
    }
  }

  it("never drifts across all 5 grouping modes on rich mixed-bucket overviews including duplicate workspaceIds", () => {
    const NOW = "2026-12-12T12:00:00Z";
    const richWorkspaces: OverviewWorkspace[] = [
      // Agent-only local herdr-core workspace
      {
        backend: "herdr-core",
        workspaceId: "hc:ws:app",
        number: 1,
        label: "app",
        focused: false,
        cwd: "/Users/alice/repo/app",
        status: "working",
        tabs: [
          tab(1, "main", [
            agent("hc:a1", { backend: "herdr-core", kind: "claude", harness: "Claude Code", provider: "mux-claude", status: "blocked", lastActivityAt: NOW }),
            agent("hc:a2", { backend: "herdr-core", kind: "codex", harness: "Codex", provider: "mux-codex", status: "done", finishedUnseen: true, lastActivityAt: "2026-12-12T11:30:00Z" }),
            agent("hc:a3", { backend: "herdr-core", kind: "pi", harness: "Pi", provider: "mux-pi", status: "unknown", finishedUnseen: true }),
          ]),
        ],
      },
      // Duplicate workspaceId ("hc:ws:app") with different panes — malformed overview!
      {
        backend: "herdr-core",
        workspaceId: "hc:ws:app",
        number: 1,
        label: "app",
        focused: false,
        cwd: "/Users/alice/repo/app",
        status: "idle",
        tabs: [
          tab(2, "dup", [
            agent("hc:a4", { backend: "herdr-core", kind: "agy", harness: "Antigravity", provider: "mux-agy", status: "working" }),
            plain("hc:sh-dup", { backend: "herdr-core", finishedUnseen: true }),
          ]),
        ],
      },
      // Plain-terminal-only tmux workspace in the SAME "app" project bucket
      {
        backend: "tmux",
        workspaceId: "tmux:ws:$1",
        number: 2,
        label: "app",
        focused: false,
        cwd: "/Users/alice/repo/app",
        status: "idle",
        tabs: [
          tab(1, "shells", [
            plain("tmux:%1", { backend: "tmux" }),
            plain("tmux:%2", { backend: "tmux", isShell: false, program: "vim" }),
          ]),
        ],
      },
      // Mixed workspace (agents + plain terminals + local + remote herdr-core)
      {
        backend: "herdr-core",
        workspaceId: "hc:ws:mixed",
        number: 3,
        label: "mixed",
        focused: false,
        cwd: "/Users/alice/repo/mixed",
        status: "idle",
        tabs: [
          tab(1, "t1", [
            agent("hc:homelab/t1", { backend: "herdr-core", status: "idle", finishedUnseen: true }),
            plain("hc:homelab/t2", { backend: "herdr-core" }),
            agent("hc:local-m1", { backend: "herdr-core", status: "idle", finishedUnseen: false }),
          ]),
        ],
      },
      // Remote Rex workspace + unknown status + plain terminal
      {
        backend: "rex",
        workspaceId: "rex:sgcc/ws:ops",
        number: 4,
        label: "ops",
        focused: false,
        cwd: "/srv/ops",
        status: "working",
        tabs: [
          tab(1, "t1", [
            agent("rex:sgcc/b1", { backend: "rex", status: "working", finishedUnseen: true }),
            agent("rex:sgcc/b2", { backend: "rex", status: "unknown" }),
            plain("rex:sgcc/b3", { backend: "rex" }),
          ]),
        ],
      },
      // Local Rex workspace + empty local tmux workspace
      {
        backend: "rex",
        workspaceId: "rex:ws:local",
        number: 5,
        label: "ops",
        focused: false,
        cwd: "/Users/alice/ops",
        status: "idle",
        tabs: [tab(1, "t1", [agent("rex:b4", { backend: "rex", status: "done", finishedUnseen: false })])],
      },
      {
        backend: "tmux",
        workspaceId: "tmux:ws:$empty",
        number: 6,
        label: "empty-project",
        focused: false,
        cwd: "/Users/alice/empty",
        status: "idle",
        tabs: [],
      },
    ];

    const index = indexOverview(richWorkspaces);
    const hosts = availableHosts(richWorkspaces);
    const backends = availableBackends(richWorkspaces);
    assertAllCountsMatchVisibleRows(index, hosts, backends, "rich");

    // Also verify a manually constructed malformed OverviewIndex whose workspaces share IndexedPane references.
    const duplicatedRefIndex: OverviewIndex = {
      items: index.items,
      workspaces: [
        ...index.workspaces,
        { ...index.workspaces[0]!, workspace: { ...index.workspaces[0]!.workspace } },
      ],
    };
    assertAllCountsMatchVisibleRows(duplicatedRefIndex, hosts, backends, "malformed-ref");
  });

  it("holds across seeded randomized mixed overviews for all 5 grouping modes", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const workspaces = randomOverview(seeded(seed));
      const index = indexOverview(workspaces);
      const hosts = availableHosts(workspaces);
      const backends = availableBackends(workspaces);
      assertAllCountsMatchVisibleRows(index, hosts, backends, `seed-${seed}`);
    }
  });
});

describe("Project section newTarget (+ button resolution)", () => {
  const wsWith = (
    workspaceId: string,
    number: number,
    label: string,
    tabs: ReturnType<typeof tab>[],
    extra: Partial<OverviewWorkspace> = {},
  ): OverviewWorkspace => ({
    workspaceId,
    number,
    label,
    focused: false,
    cwd: null,
    status: "idle",
    tabs,
    ...extra,
  });

  function projectSection(workspaces: readonly OverviewWorkspace[], title: string): PaneSection {
    const found = groupedSections(workspaces, "all", "", "all", "all", { by: "project" }).find((s) => s.title === title);
    expect(found, `missing project section ${title}`).toBeDefined();
    return found!;
  }

  it("resolves single local and single remote workspaces to kind: 'workspace' matching newWorkspaceId", () => {
    const localOnly = [
      wsWith("hc:ws:1", 1, "solo-local", [tab(1, "t", [agent("hc:t1", { cwd: "/Users/alice/solo" })])], {
        backend: "herdr-core",
        cwd: "/Users/alice/solo",
      }),
    ];
    const localSec = projectSection(localOnly, "solo-local");
    expect(localSec.newWorkspaceId).toBe("hc:ws:1");
    expect(localSec.newTarget).toEqual<SectionNewTarget>({ kind: "workspace", workspaceId: "hc:ws:1" });

    const remoteOnly = [
      wsWith("hc:homelab/ws:1", 1, "solo-remote", [tab(1, "t", [agent("hc:homelab/t1", { cwd: "/home/alice/solo" })])], {
        backend: "herdr-core",
        cwd: "/home/alice/solo",
      }),
    ];
    const remoteSec = projectSection(remoteOnly, "solo-remote");
    expect(remoteSec.newWorkspaceId).toBe("hc:homelab/ws:1");
    expect(remoteSec.newTarget).toEqual<SectionNewTarget>({ kind: "workspace", workspaceId: "hc:homelab/ws:1" });
  });

  it("resolves 2+ local workspaces sharing one normalized path (e.g. tmux + herdr-core) to kind: 'folder'", () => {
    const mergedSamePath = [
      wsWith("hc:ws:1", 1, "paseo-mux", [tab(1, "t", [agent("hc:t1", { backend: "herdr-core" })])], {
        backend: "herdr-core",
        cwd: "  /Users/alice/repo/paseo-mux///  ",
      }),
      wsWith("tmux:ws:$1", 2, "paseo-mux", [tab(1, "t", [agent("tmux:%1", { backend: "tmux" })])], {
        backend: "tmux",
        cwd: "/Users/alice/repo/paseo-mux",
      }),
    ];
    const sec = projectSection(mergedSamePath, "paseo-mux");
    expect(sec.newWorkspaceId).toBeNull();
    expect(sec.newTarget).toEqual<SectionNewTarget>({
      kind: "folder",
      folder: "/Users/alice/repo/paseo-mux",
      workspaceIds: ["hc:ws:1", "tmux:ws:$1"],
    });

    // Root path "/" is preserved rather than stripped to empty string.
    const rootMerged = [
      wsWith("hc:ws:r1", 1, "root-proj", [tab(1, "t", [agent("hc:r1")])], { backend: "herdr-core", cwd: "/" }),
      wsWith("tmux:ws:r2", 2, "root-proj", [tab(1, "t", [agent("tmux:%r2")])], { backend: "tmux", cwd: " /// " }),
    ];
    expect(projectSection(rootMerged, "root-proj").newTarget).toEqual<SectionNewTarget>({
      kind: "folder",
      folder: "/",
      workspaceIds: ["hc:ws:r1", "tmux:ws:r2"],
    });

    // A generic workspace with cwd: null whose panes in the bucket share the same path still resolves cleanly.
    const withNullWsCwd = [
      wsWith("hc:ws:default", 1, "default", [tab(1, "t", [agent("hc:d1", { cwd: "/Users/alice/repo/app/" })])], {
        backend: "herdr-core",
        cwd: null,
      }),
      wsWith("tmux:ws:app", 2, "app", [tab(1, "t", [agent("tmux:%a1", { cwd: "/Users/alice/repo/app" })])], {
        backend: "tmux",
        cwd: "/Users/alice/repo/app",
      }),
    ];
    expect(projectSection(withNullWsCwd, "app").newTarget).toEqual<SectionNewTarget>({
      kind: "folder",
      folder: "/Users/alice/repo/app",
      workspaceIds: ["hc:ws:default", "tmux:ws:app"],
    });
  });

  it("resolves 2+ local workspaces with different paths (including same basename) or missing cwd to kind: 'choose' with sharedFolder: null", () => {
    const diffPaths = [
      wsWith("hc:ws:1", 1, "app", [tab(1, "t", [agent("hc:t1")])], { backend: "herdr-core", cwd: "/a/app" }),
      wsWith("tmux:ws:2", 2, "app", [tab(1, "t", [agent("tmux:%2")])], { backend: "tmux", cwd: "/b/app" }),
    ];
    const sec = projectSection(diffPaths, "app");
    expect(sec.newWorkspaceId).toBeNull();
    expect(sec.newTarget).toEqual<SectionNewTarget>({
      kind: "choose",
      workspaceIds: ["hc:ws:1", "tmux:ws:2"],
      title: "app",
      sharedFolder: null,
    });

    const oneWhitespaceCwd = [
      wsWith("hc:ws:1", 1, "app", [tab(1, "t", [agent("hc:t1", { cwd: "/a/app" })])], { backend: "herdr-core", cwd: "/a/app" }),
      wsWith("tmux:ws:2", 2, "app", [], { backend: "tmux", cwd: "   " }),
    ];
    expect(projectSection(oneWhitespaceCwd, "app").newTarget).toEqual<SectionNewTarget>({
      kind: "choose",
      workspaceIds: ["hc:ws:1", "tmux:ws:2"],
      title: "app",
      sharedFolder: null,
    });
  });

  it("resolves 0 local + 2+ remote workspaces to kind: 'choose' with sharedFolder when paths match and null when they differ", () => {
    const remoteSamePath = [
      wsWith("hc:homelab/ws:1", 1, "svc", [tab(1, "t", [agent("hc:homelab/t1")])], { backend: "herdr-core", cwd: "/srv/svc/" }),
      wsWith("hc:sgcc/ws:2", 2, "svc", [tab(1, "t", [agent("hc:sgcc/t2")])], { backend: "herdr-core", cwd: "/srv/svc" }),
    ];
    const sameSec = projectSection(remoteSamePath, "svc");
    expect(sameSec.newWorkspaceId).toBeNull();
    expect(sameSec.newTarget).toEqual<SectionNewTarget>({
      kind: "choose",
      workspaceIds: ["hc:homelab/ws:1", "hc:sgcc/ws:2"],
      title: "svc",
      sharedFolder: "/srv/svc",
    });

    const remoteDiffPath = [
      wsWith("hc:homelab/ws:1", 1, "svc", [tab(1, "t", [agent("hc:homelab/t1")])], { backend: "herdr-core", cwd: "/home/a/svc" }),
      wsWith("hc:sgcc/ws:2", 2, "svc", [tab(1, "t", [agent("hc:sgcc/t2")])], { backend: "herdr-core", cwd: "/opt/b/svc" }),
    ];
    const diffSec = projectSection(remoteDiffPath, "svc");
    expect(diffSec.newWorkspaceId).toBeNull();
    expect(diffSec.newTarget).toEqual<SectionNewTarget>({
      kind: "choose",
      workspaceIds: ["hc:homelab/ws:1", "hc:sgcc/ws:2"],
      title: "svc",
      sharedFolder: null,
    });
  });

  it("handles local + remote mixed Project groups consistently", () => {
    // 1 local + 1 remote: matches existing newWorkspaceId (the single local workspace).
    const oneLocalOneRemote = [
      wsWith("hc:ws:local", 1, "paseo", [tab(1, "t", [agent("hc:t1")])], { backend: "herdr-core", cwd: "/Users/alice/paseo" }),
      wsWith("hc:homelab/ws:remote", 2, "paseo", [tab(1, "t", [agent("hc:homelab/t2")])], { backend: "herdr-core", cwd: "/home/alice/paseo" }),
    ];
    const oneLocalSec = projectSection(oneLocalOneRemote, "paseo");
    expect(oneLocalSec.newWorkspaceId).toBe("hc:ws:local");
    expect(oneLocalSec.newTarget).toEqual<SectionNewTarget>({ kind: "workspace", workspaceId: "hc:ws:local" });

    // 2 local (same path) + 1 remote: prefill shared local folder while keeping all group workspaceIds available.
    const twoLocalSameOneRemote = [
      wsWith("hc:ws:local", 1, "paseo", [tab(1, "t", [agent("hc:t1")])], { backend: "herdr-core", cwd: "/Users/alice/paseo" }),
      wsWith("tmux:ws:local", 2, "paseo", [tab(1, "t", [agent("tmux:%1")])], { backend: "tmux", cwd: "/Users/alice/paseo/" }),
      wsWith("hc:homelab/ws:remote", 3, "paseo", [tab(1, "t", [agent("hc:homelab/t2")])], { backend: "herdr-core", cwd: "/home/alice/paseo" }),
    ];
    const twoLocalSameSec = projectSection(twoLocalSameOneRemote, "paseo");
    expect(twoLocalSameSec.newWorkspaceId).toBeNull();
    expect(twoLocalSameSec.newTarget).toEqual<SectionNewTarget>({
      kind: "folder",
      folder: "/Users/alice/paseo",
      workspaceIds: ["hc:ws:local", "tmux:ws:local", "hc:homelab/ws:remote"],
    });

    // 2 local (different paths) + 1 remote: ambiguous -> choose.
    const twoLocalDiffOneRemote = [
      wsWith("hc:ws:local", 1, "paseo", [tab(1, "t", [agent("hc:t1")])], { backend: "herdr-core", cwd: "/a/paseo" }),
      wsWith("tmux:ws:local", 2, "paseo", [tab(1, "t", [agent("tmux:%1")])], { backend: "tmux", cwd: "/b/paseo" }),
      wsWith("hc:homelab/ws:remote", 3, "paseo", [tab(1, "t", [agent("hc:homelab/t2")])], { backend: "herdr-core", cwd: "/home/alice/paseo" }),
    ];
    const twoLocalDiffSec = projectSection(twoLocalDiffOneRemote, "paseo");
    expect(twoLocalDiffSec.newWorkspaceId).toBeNull();
    expect(twoLocalDiffSec.newTarget).toEqual<SectionNewTarget>({
      kind: "choose",
      workspaceIds: ["hc:ws:local", "tmux:ws:local", "hc:homelab/ws:remote"],
      title: "paseo",
      sharedFolder: null,
    });
  });

  it("sets newTarget to null for all non-project grouping modes", () => {
    const workspaces = [
      wsWith("hc:ws:1", 1, "app", [tab(1, "t", [agent("hc:t1", { lastActivityAt: "2026-12-12T12:00:00Z" })])], {
        backend: "herdr-core",
        cwd: "/Users/alice/app",
      }),
    ];
    for (const by of ["status", "host", "agent", "backend", "activity"] as const) {
      const sections = groupedSections(workspaces, "all", "", "all", "all", { by });
      expect(sections.length, by).toBeGreaterThan(0);
      for (const section of sections) {
        expect(section.newWorkspaceId, by).toBeNull();
        expect(section.newTarget, by).toBeNull();
      }
    }
  });
});
