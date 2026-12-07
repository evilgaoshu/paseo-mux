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

/** Host identifier for panes running on this machine (not a remote herdr-core peer). */
export const LOCAL_HOST = "local";

/** Host filter chip selection: `"all"`, `"local"`, or a remote herdr-core machine name. */
export type HostFilter = "all" | string;

/** The host a pane runs on (`"local"` for local panes, else the remote herdr-core machine name). */
export function paneHost(agent: Pick<OverviewAgent, "terminalId">): string {
  return herdrCoreMachine(agent.terminalId) ?? LOCAL_HOST;
}

export function matchesHost(agent: Pick<OverviewAgent, "terminalId">, hostFilter: HostFilter): boolean {
  return hostFilter === "all" || paneHost(agent) === hostFilter;
}

/** Case-insensitive match on what a row shows or could be looked up by: names, host, place, harness, program, folder, pane id. */
export function matchesQuery(item: FlatAgent, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const { agent } = item;
  return [
    workspaceText(item.workspace),
    paneHost(agent),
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
  /** Distinct hosts represented by this workspace's panes (`"local"` when empty or local-only). */
  hosts: string[];
}

/** Machines that a workspace's remote `herdr-core` panes run on, in the order the backend lists them; empty when all are local. */
export function workspaceMachines(workspace: OverviewWorkspace): string[] {
  return [...new Set(workspace.tabs.flatMap((tab) => tab.agents.flatMap((agent) => herdrCoreMachine(agent.terminalId) ?? [])))];
}

/** Distinct hosts present in a workspace (local first if present, else remote machines; empty workspaces belong to `"local"`). */
export function workspaceHosts(workspace: OverviewWorkspace): string[] {
  const seen = new Set<string>();
  let hasLocal = false;
  const remotes: string[] = [];
  for (const tab of workspace.tabs) {
    for (const agent of tab.agents) {
      const host = paneHost(agent);
      if (host === LOCAL_HOST) hasLocal = true;
      else if (!seen.has(host)) {
        seen.add(host);
        remotes.push(host);
      }
    }
  }
  if (!hasLocal && remotes.length === 0) return [LOCAL_HOST];
  return hasLocal ? [LOCAL_HOST, ...remotes] : remotes;
}

/** Distinct hosts across all workspaces, always listing `"local"` first when present. */
export function availableHosts(workspaces: readonly OverviewWorkspace[]): string[] {
  let hasLocal = false;
  const remotes: string[] = [];
  const seen = new Set<string>();
  for (const workspace of [...workspaces].sort((a, b) => a.number - b.number)) {
    for (const host of workspaceHosts(workspace)) {
      if (host === LOCAL_HOST) hasLocal = true;
      else if (!seen.has(host)) {
        seen.add(host);
        remotes.push(host);
      }
    }
  }
  return hasLocal ? [LOCAL_HOST, ...remotes] : remotes;
}

/**
 * How many rows each Host chip would list under `filter`, plus `"all"`: exactly what `paneSections` returns for that host,
 * so a host whose workspaces show only their plain terminals (see `paneSections`) counts those rows too.
 */
export function hostCounts(workspaces: readonly OverviewWorkspace[], hosts: readonly string[], filter: PaneFilter): Record<string, number> {
  const rows = (host: HostFilter) => paneSections(workspaces, filter, "", host).reduce((sum, section) => sum + section.items.length, 0);
  return Object.fromEntries([["all", rows("all")], ...hosts.map((host) => [host, rows(host)])]);
}

/**
 * One section per workspace, with workspaces that have a local pane listed above purely remote ones (and backend number order within each group),
 * holding the panes that pass the status filter, host filter, and search. With the `all` filter and no search every
 * matching workspace is listed, even one with no agent (so it can still offer "+"); otherwise a workspace with nothing to
 * show is left out.
 */
export function paneSections(
  workspaces: readonly OverviewWorkspace[],
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
): PaneSection[] {
  const items = flattenOverview(workspaces).sort(compareMuxOrder);
  const showEmpty = filter === "all" && !query.trim();
  const ordered = [...workspaces]
    .map((workspace) => ({ workspace, remoteMachines: workspaceMachines(workspace), hosts: workspaceHosts(workspace) }))
    .sort((a, b) => Number(!a.hosts.includes(LOCAL_HOST)) - Number(!b.hosts.includes(LOCAL_HOST)) || a.workspace.number - b.workspace.number);
  const sections: PaneSection[] = [];
  for (const { workspace, remoteMachines, hosts } of ordered) {
    const own = items.filter((item) => item.workspace.id === workspace.workspaceId && matchesHost(item.agent, hostFilter));
    const matched = own.filter((item) => matchesFilter(item.agent, filter) && matchesQuery(item, query));
    const fallbackTerminals = showEmpty && matched.length === 0 ? own.filter((item) => item.agent.plain) : [];
    const shown = matched.length > 0 ? matched : fallbackTerminals;
    const hostMatches = hostFilter === "all" || hosts.includes(hostFilter);
    if (shown.length === 0 && !(showEmpty && hostMatches)) continue;
    sections.push({
      workspace: { id: workspace.workspaceId, number: workspace.number, label: workspace.label, cwd: workspace.cwd },
      items: shown,
      hiddenTerminals: filter === "all" && fallbackTerminals.length === 0 ? own.filter((item) => item.agent.plain && matchesQuery(item, query)).length : 0,
      remoteMachines,
      hosts,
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
