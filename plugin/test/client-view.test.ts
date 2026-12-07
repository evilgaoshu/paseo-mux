import { describe, expect, it } from "vitest";
import { overviewAgentSchema, type BackendsHealth, type OverviewAgent, type OverviewWorkspace } from "../shared/rpc.js";
import {
  backendSummary,
  blockedAgents,
  bucketOf,
  compareMuxOrder,
  filterCounts,
  flattenOverview,
  matchesQuery,
  paneSections,
} from "../client/view.js";

function agent(id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: id, paneId: `p-${id}`, name: null, title: id, kind: "pi", harness: "Pi", provider: "mux-pi", status: "idle",
    cwd: "/a", paseoAgentId: null, attachCommand: "x", attach: null, inputReady: null, canRestart: false, ...extra,
  });
}
const plain = (id: string, extra: Partial<OverviewAgent> = {}) =>
  agent(id, { kind: null, harness: null, provider: "mux-generic", status: "unknown", title: null, plain: true, isShell: true, program: "zsh", ...extra });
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
  it("puts each pane in at most one chip: done counts as idle, unknown only under All, plain panes only under Terminals", () => {
    expect(bucketOf({ plain: false, status: "blocked" })).toBe("blocked");
    expect(bucketOf({ plain: false, status: "done" })).toBe("idle");
    expect(bucketOf({ plain: false, status: "unknown" })).toBeNull();
    expect(bucketOf({ plain: true, status: "unknown" })).toBe("terminals");
  });
  it("counts agents under All and plain panes separately", () => {
    expect(filterCounts(flattenOverview(sample))).toEqual({ all: 4, blocked: 1, working: 1, idle: 1, terminals: 2 });
    expect(filterCounts([])).toEqual({ all: 0, blocked: 0, working: 0, idle: 0, terminals: 0 });
  });
});

describe("sections", () => {
  it("lists every workspace in number order with its agents in tab and pane order, and counts hidden terminals", () => {
    const sections = paneSections(sample, "all", "");
    expect(sections.map((s) => s.workspace.label)).toEqual(["alpha", "beta", "gamma", "empty"]);
    expect(ids(sections[0]!.items)).toEqual(["a1", "a2", "a3"]);
    expect(sections[1]!).toMatchObject({ hiddenTerminals: 1 });
    expect(ids(sections[1]!.items)).toEqual(["b1"]);
    expect(sections[2]!).toMatchObject({ items: [], hiddenTerminals: 1 });
    expect(sections[3]!).toMatchObject({ items: [], hiddenTerminals: 0 });
  });
  it("a chip or a search leaves out workspaces with nothing to show, and hides no terminal count", () => {
    expect(paneSections(sample, "blocked", "").map((s) => [s.workspace.label, ids(s.items), s.hiddenTerminals])).toEqual([["beta", ["b1"], 0]]);
    expect(paneSections(sample, "terminals", "").map((s) => ids(s.items))).toEqual([["b-sh"], ["g-sh"]]);
    expect(paneSections(sample, "all", "deploy").map((s) => ids(s.items))).toEqual([["b1"]]);
    expect(paneSections(sample, "idle", "nothing like it")).toEqual([]);
  });
  it("names the machines a workspace's remote herdr-core panes run on, hidden terminals included", () => {
    const remote = [
      ws(1, "lab", [tab(1, "t", [agent("hc:homelab/t1"), plain("hc:homelab/t2"), plain("hc:pi4/t3"), agent("hc:t4")])]),
      ws(2, "local", [tab(1, "t", [agent("hc:t5")])]),
    ];
    expect(paneSections(remote, "all", "").map((s) => s.remoteMachines)).toEqual([["homelab", "pi4"], []]);
    expect(paneSections(remote, "blocked", "")).toEqual([]);
  });
  it("with a search under All, only matching terminals are counted as hidden", () => {
    expect(paneSections(sample, "all", "gamma")).toEqual([]);
    expect(paneSections(sample, "all", "beta")[0]!).toMatchObject({ hiddenTerminals: 1 });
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
    expect(agent("o")).toMatchObject({ paneNumber: null, lastActivityAt: null, lastActivitySource: null, stateChangedAt: null, stateChangedExact: false, stateChangeSeq: 0, sessionStartedAt: null, lastAssistantAt: null, model: null, cache: null });
  });
});
