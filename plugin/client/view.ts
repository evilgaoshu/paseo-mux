import { agentLabel, herdrCoreMachine, paneText, tabText, workspaceText } from "./helpers.js";
import type { BackendsHealth, OverviewAgent, OverviewWorkspace, PaneAgentStatus } from "../shared/rpc.js";

/**
 * What the Mux screen shows, as pure functions of the overview: the panes flattened with their place, the filter chips and
 * their counts, the search, and the workspace sections. Nothing here reads the clock, so rows only move when new data
 * arrives, never on a timer tick, and they keep the backend's own order (workspace, tab, pane) so they stay where you saw them.
 */

export interface FlatAgent {
  agent: OverviewAgent;
  workspace: { id: string; number: number; label: string; cwd: string | null };
  tab: { id: string; number: number; label: string };
  /** How many panes (agents and plain terminals) the tab holds; a pane number is shown only when this is more than one. */
  tabPanes: number;
}

export function flattenOverview(workspaces: readonly OverviewWorkspace[]): FlatAgent[] {
  return workspaces.flatMap((workspace) => workspace.tabs.flatMap((tab) => tab.agents.map((agent): FlatAgent => ({
    agent,
    workspace: { id: workspace.workspaceId, number: workspace.number, label: workspace.label, cwd: workspace.cwd },
    tab: { id: tab.tabId, number: tab.number, label: tab.label },
    tabPanes: tab.agents.length,
  }))));
}

/** The backend's own order: workspace, tab, pane number (unknown pane numbers last), then terminal id for a stable tie. */
export function compareMuxOrder(a: FlatAgent, b: FlatAgent): number {
  return a.workspace.number - b.workspace.number
    || a.tab.number - b.tab.number
    || (a.agent.paneNumber ?? Number.MAX_SAFE_INTEGER) - (b.agent.paneNumber ?? Number.MAX_SAFE_INTEGER)
    || a.agent.terminalId.localeCompare(b.agent.terminalId);
}

/** The filter chips, in display order. `all` is every agent; plain panes (no agent) appear only under `terminals`. */
export type PaneFilter = "all" | "blocked" | "working" | "idle" | "terminals";
export const PANE_FILTERS: readonly { id: PaneFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "blocked", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "idle", label: "Idle" },
  { id: "terminals", label: "Terminals" },
];

const BUCKET: Record<PaneAgentStatus, PaneFilter | null> = { blocked: "blocked", working: "working", idle: "idle", done: "idle", unknown: null };

/** The one chip (besides `all`) a pane counts under; an agent in an unknown state counts only under `all`. */
export function bucketOf(agent: Pick<OverviewAgent, "plain" | "status">): PaneFilter | null {
  return agent.plain ? "terminals" : BUCKET[agent.status];
}

export function matchesFilter(agent: Pick<OverviewAgent, "plain" | "status">, filter: PaneFilter): boolean {
  return filter === "all" ? !agent.plain : bucketOf(agent) === filter;
}

export function filterCounts(items: readonly FlatAgent[]): Record<PaneFilter, number> {
  const counts: Record<PaneFilter, number> = { all: 0, blocked: 0, working: 0, idle: 0, terminals: 0 };
  for (const { agent } of items) {
    if (!agent.plain) counts.all++;
    const bucket = bucketOf(agent);
    if (bucket) counts[bucket]++;
  }
  return counts;
}

/** Case-insensitive match on what a row shows or could be looked up by: names, place, harness, program, folder, pane id. */
export function matchesQuery(item: FlatAgent, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const { agent } = item;
  return [
    workspaceText(item.workspace),
    tabText(item.tab),
    paneText(agent, item.tabPanes),
    agentLabel(agent),
    agent.harness ?? "",
    agent.kind ?? "",
    agent.program ?? "",
    agent.cwd ?? "",
    agent.paneId,
  ].some((field) => field.toLowerCase().includes(needle));
}

export interface PaneSection {
  workspace: FlatAgent["workspace"];
  items: FlatAgent[];
  /** Plain panes in this workspace that the `all` filter hides; shown as a count so an all-terminal workspace isn't blank. */
  hiddenTerminals: number;
  /** Machines that this workspace's remote `herdr-core` panes run on, including panes the filter hides. */
  remoteMachines: string[];
}

/** Machines that a workspace's remote `herdr-core` panes run on, in the order the backend lists them; empty when all are local. */
export function workspaceMachines(workspace: OverviewWorkspace): string[] {
  return [...new Set(workspace.tabs.flatMap((tab) => tab.agents.flatMap((agent) => herdrCoreMachine(agent.terminalId) ?? [])))];
}

/**
 * One section per workspace, in the backend's order, holding the panes that pass the filter and the search. With the `all`
 * filter and no search every workspace is listed, even one with no agent (so it can still offer "+"); otherwise a workspace
 * with nothing to show is left out.
 */
export function paneSections(workspaces: readonly OverviewWorkspace[], filter: PaneFilter, query: string): PaneSection[] {
  const items = flattenOverview(workspaces).sort(compareMuxOrder);
  const showEmpty = filter === "all" && !query.trim();
  const sections: PaneSection[] = [];
  for (const workspace of [...workspaces].sort((a, b) => a.number - b.number)) {
    const own = items.filter((item) => item.workspace.id === workspace.workspaceId);
    const shown = own.filter((item) => matchesFilter(item.agent, filter) && matchesQuery(item, query));
    if (shown.length === 0 && !showEmpty) continue;
    sections.push({
      workspace: { id: workspace.workspaceId, number: workspace.number, label: workspace.label, cwd: workspace.cwd },
      items: shown,
      hiddenTerminals: filter === "all" ? own.filter((item) => item.agent.plain && matchesQuery(item, query)).length : 0,
      remoteMachines: workspaceMachines(workspace),
    });
  }
  return sections;
}

/** Agents waiting on a person (a terminal dialog or approval), in the backend's order: the screen's call-out. */
export function blockedAgents(items: readonly FlatAgent[]): FlatAgent[] {
  return items.filter(({ agent }) => !agent.plain && agent.status === "blocked").sort(compareMuxOrder);
}

/** The header's one-line backend status: which backends answered, coloured by whether anything enabled is down. */
export function backendSummary(
  connection: { status: "connected" } | { status: "unavailable" } | null | undefined,
  backends: BackendsHealth | undefined,
): { tone: "success" | "warning" | "danger" | "muted"; text: string } {
  if (!connection) return { tone: "muted", text: "Connecting…" };
  if (connection.status !== "connected") return { tone: "danger", text: "No backend reachable" };
  if (!backends) return { tone: "success", text: "Connected" };
  const all = [
    { label: "herdr-core", health: backends.herdrCore },
    { label: "Rex", health: backends.rex },
    { label: "tmux", health: backends.tmux },
  ].filter((entry) => entry.health?.enabled);
  const up = all.filter((entry) => entry.health?.available).map((entry) => entry.label);
  const down = all.length - up.length;
  const text = [up.join(" · ") || "Connected", down ? `${down} down` : null].filter(Boolean).join(" · ");
  return { tone: down ? "warning" : "success", text };
}
