import {
  agentLabel,
  backendOf,
  deriveProject,
  isFinishedUnseen,
  paneText,
  remoteHostOf,
  tabText,
  workspaceText,
} from "./helpers.js";
import type { RemoteHostResolution } from "../shared/remote.js";
import type { BackendKind, BackendsHealth, OverviewAgent, OverviewWorkspace, PaneAgentStatus } from "../shared/rpc.js";

/**
 * What the Mux screen shows, as pure functions of the overview: the panes flattened with their place, the filter chips and
 * their counts, the search, and workspace host/backend introspection. Nothing here reads `Date.now()`, so rows only move
 * when new data arrives or the user changes the sort/group mode, never on a timer tick.
 */

export type OverviewGroupBy = "status" | "project" | "host" | "agent" | "backend" | "activity";
export type SortDirection = "asc" | "desc";
export type StatusSectionBucket = "blocked" | "finished" | "working" | "idle" | "unknown" | "terminals";

export interface OverviewSort {
  by: OverviewGroupBy;
  dir: SortDirection;
}

export interface OverviewGroupOption {
  id: OverviewGroupBy;
  label: string;
  description: string;
  defaultDir: SortDirection;
  ascLabel: string;
  descLabel: string;
}

export const OVERVIEW_GROUP_OPTIONS: readonly OverviewGroupOption[] = [
  { id: "status", label: "Status", description: "Needs you, finished, working, idle", defaultDir: "asc", ascLabel: "Needs you first", descLabel: "Reverse order" },
  { id: "project", label: "Project", description: "Workspace or repo folder", defaultDir: "asc", ascLabel: "A → Z", descLabel: "Z → A" },
  { id: "host", label: "Host", description: "Local machine and remote peers", defaultDir: "asc", ascLabel: "Local first (A → Z)", descLabel: "Remote first (Z → A)" },
  { id: "agent", label: "Agent", description: "Harness or terminal", defaultDir: "asc", ascLabel: "A → Z", descLabel: "Z → A" },
  { id: "backend", label: "Backend", description: "herdr-core, Rex (Experimental), tmux", defaultDir: "asc", ascLabel: "Default order", descLabel: "Reverse order" },
  { id: "activity", label: "Activity", description: "Recency of last activity", defaultDir: "desc", ascLabel: "Oldest first", descLabel: "Newest first" },
];

export const DEFAULT_OVERVIEW_SORT: OverviewSort = { by: "project", dir: "asc" };
export const COMPACT_DEFAULT_OVERVIEW_SORT: OverviewSort = { by: "status", dir: "asc" };

export function defaultOverviewSort(compact: boolean): OverviewSort {
  return compact ? COMPACT_DEFAULT_OVERVIEW_SORT : DEFAULT_OVERVIEW_SORT;
}

export function overviewGroupOption(by: OverviewGroupBy): OverviewGroupOption {
  return OVERVIEW_GROUP_OPTIONS.find((option) => option.id === by) ?? OVERVIEW_GROUP_OPTIONS[0]!;
}

export function defaultSortDirection(by: OverviewGroupBy): SortDirection {
  return overviewGroupOption(by).defaultDir;
}

/** Deterministic ISO timestamp parser (returns null for missing or invalid strings; never reads `Date.now()`). */
export function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

export interface FlatAgent {
  agent: OverviewAgent;
  workspace: { id: string; number: number; label: string; cwd: string | null; backend?: BackendKind };
  tab: { id: string; number: number; label: string };
  /** How many panes (agents and plain terminals) the tab holds; a pane number is shown only when this is more than one. */
  tabPanes: number;
}

export function flattenOverview(workspaces: readonly OverviewWorkspace[]): FlatAgent[] {
  return workspaces.flatMap((workspace) => workspace.tabs.flatMap((tab) => tab.agents.map((agent): FlatAgent => ({
    agent,
    workspace: {
      id: workspace.workspaceId,
      number: workspace.number,
      label: workspace.label,
      cwd: workspace.cwd,
      ...(workspace.backend ? { backend: workspace.backend } : {}),
    },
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

/** The filter chips, in display order. `all` is every pane, plain ones (no agent) included; `terminals` is just the plain ones. */
export type PaneFilter = "all" | "blocked" | "finished" | "working" | "idle" | "terminals";
export const PANE_FILTERS: readonly { id: PaneFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "blocked", label: "Needs you" },
  { id: "finished", label: "Finished" },
  { id: "working", label: "Working" },
  { id: "idle", label: "Idle" },
  { id: "terminals", label: "Terminals" },
];

const BUCKET: Record<PaneAgentStatus, PaneFilter | null> = { blocked: "blocked", working: "working", idle: "idle", done: "idle", unknown: null };

/** The one chip (besides `all`) a pane counts under; an agent in an unknown state counts only under `all`. */
export function bucketOf(agent: Pick<OverviewAgent, "plain" | "status"> & { finishedUnseen?: boolean }): PaneFilter | null {
  if (agent.plain) return "terminals";
  if (isFinishedUnseen(agent)) return "finished";
  return BUCKET[agent.status];
}

export function matchesFilter(agent: Pick<OverviewAgent, "plain" | "status"> & { finishedUnseen?: boolean }, filter: PaneFilter): boolean {
  return filter === "all" || bucketOf(agent) === filter;
}

export function filterCounts(items: readonly FlatAgent[]): Record<PaneFilter, number> {
  const counts: Record<PaneFilter, number> = { all: 0, blocked: 0, finished: 0, working: 0, idle: 0, terminals: 0 };
  for (const { agent } of items) {
    counts.all++;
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
  return remoteHostOf(agent.terminalId) ?? LOCAL_HOST;
}

export function matchesHost(agent: Pick<OverviewAgent, "terminalId">, hostFilter: HostFilter): boolean {
  return hostFilter === "all" || paneHost(agent) === hostFilter;
}

const NO_SERVER_IDS: ReadonlySet<string> = new Set();

/**
 * The Paseo hosts whose remote-chat probe (paged `agents.list`) keeps polling: none while the app is in the background,
 * none under the `"local"` Host filter, only the chosen machine's host under a remote one, and every matched online host
 * under `"all"`. Only `herdr-core` and `rex` expose remote panes, so a `tmux` Backend filter polls none; when
 * `machineBackends` is provided, a `"herdr-core"` or `"rex"` Backend filter polls only machines with panes on that
 * backend. A host left out keeps its cached probe (same query key) but stops refetching until it is back in scope.
 */
export function remotePollServerIds(
  resolutions: ReadonlyMap<string, RemoteHostResolution>,
  hostFilter: HostFilter,
  foreground: boolean,
  backendFilter: BackendFilter = "all",
  machineBackends?: ReadonlyMap<string, ReadonlySet<BackendKind>>,
): ReadonlySet<string> {
  if (!foreground || hostFilter === LOCAL_HOST) return NO_SERVER_IDS;
  if (backendFilter !== "all" && backendFilter !== "herdr-core" && backendFilter !== "rex") return NO_SERVER_IDS;
  const out = new Set<string>();
  for (const [machine, resolved] of resolutions) {
    if (hostFilter !== "all" && machine !== hostFilter) continue;
    if (backendFilter !== "all" && machineBackends && !machineBackends.get(machine)?.has(backendFilter)) continue;
    if (resolved.status === "matched") out.add(resolved.host.serverId);
  }
  return out.size === 0 ? NO_SERVER_IDS : out;
}

/** Backend filter chip selection: `"all"` or one of the supported terminal backends. */
export type BackendFilter = "all" | BackendKind;

/** Supported backend filter chips in canonical display order (`herdr-core`, `Rex`, `tmux`). */
export const BACKEND_FILTERS: readonly { id: BackendKind; label: string }[] = [
  { id: "herdr-core", label: "herdr-core" },
  { id: "rex", label: "Rex (Experimental)" },
  { id: "tmux", label: "tmux" },
];

/** The backend owning a pane (`"herdr-core"`, `"rex"`, `"tmux"`), falling back to its workspace when the pane has none. */
export function paneBackend(
  agent: Pick<OverviewAgent, "backend" | "terminalId">,
  workspace?: { backend?: BackendKind; id?: string; workspaceId?: string },
): BackendKind | null {
  return (
    backendOf(agent) ??
    (workspace ? backendOf({ backend: workspace.backend, workspaceId: workspace.workspaceId ?? workspace.id }) : null)
  );
}

export function matchesBackend(
  agent: Pick<OverviewAgent, "backend" | "terminalId">,
  backendFilter: BackendFilter,
  workspace?: { backend?: BackendKind; id?: string; workspaceId?: string },
): boolean {
  return backendFilter === "all" || paneBackend(agent, workspace) === backendFilter;
}

/** Case-insensitive match on what a row shows or could be looked up by: names, project, host, backend, place, harness, program, folder, pane id. */
export function matchesQuery(item: FlatAgent, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const { agent } = item;
  return [
    workspaceText(item.workspace),
    deriveProject(item.workspace, agent.cwd).name,
    paneHost(agent),
    paneBackend(agent, item.workspace) ?? "",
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

/** Machines that a workspace's remote `herdr-core` / `rex` panes (or remote workspace ID) run on; empty when all are local. */
export function workspaceMachines(workspace: OverviewWorkspace): string[] {
  const fromPanes = workspace.tabs.flatMap((tab) => tab.agents.flatMap((agent) => remoteHostOf(agent.terminalId) ?? []));
  const wsHost = remoteHostOf(workspace.workspaceId);
  return [...new Set(wsHost ? [...fromPanes, wsHost] : fromPanes)];
}

/** Distinct hosts present in a workspace (local first if present, else remote machines; empty workspaces inherit their workspace ID host or `"local"`). */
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
  if (!hasLocal && remotes.length === 0) return [remoteHostOf(workspace.workspaceId) ?? LOCAL_HOST];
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

/** Distinct backends represented in a workspace, in canonical display order (`herdr-core`, `rex`, `tmux`). */
export function workspaceBackends(workspace: OverviewWorkspace): BackendKind[] {
  const seen = new Set<BackendKind>();
  for (const tab of workspace.tabs) {
    for (const agent of tab.agents) {
      const backend = paneBackend(agent, workspace);
      if (backend) seen.add(backend);
    }
  }
  if (seen.size === 0) {
    const wsBackend = backendOf(workspace);
    if (wsBackend) seen.add(wsBackend);
  }
  return BACKEND_FILTERS.map((entry) => entry.id).filter((backend) => seen.has(backend));
}

/**
 * Backends offered by the Backend filter in canonical display order (`herdr-core`, `rex`, `tmux`):
 * every backend enabled in daemon health plus any backend present in `workspaces`. Older daemons that omit
 * `backends` health show all three so the filter remains usable.
 */
export function availableBackends(workspaces: readonly OverviewWorkspace[], backends?: BackendsHealth): BackendKind[] {
  if (!backends) return BACKEND_FILTERS.map((entry) => entry.id);
  const enabled: Record<BackendKind, boolean> = {
    "herdr-core": Boolean(backends.herdrCore?.enabled),
    rex: Boolean(backends.rex?.enabled),
    tmux: Boolean(backends.tmux.enabled),
  };
  const present = new Set(workspaces.flatMap(workspaceBackends));
  return BACKEND_FILTERS.map((entry) => entry.id).filter((backend) => enabled[backend] || present.has(backend));
}

/** Agents waiting on a person (a terminal dialog or approval), in the backend's order: the screen's call-out. */
export function blockedAgents(items: readonly FlatAgent[]): FlatAgent[] {
  return items.filter(({ agent }) => !agent.plain && agent.status === "blocked").sort(compareMuxOrder);
}
