import {
  agentLabel,
  backendLabel,
  backendOf,
  deriveProject,
  harnessBadgeSpec,
  isFinishedUnseen,
  paneText,
  remoteHostOf,
  tabText,
  workspaceText,
  type DerivedProject,
  type HarnessBadgeSpec,
} from "./helpers.js";
import { clockTextMs } from "./time.js";
import type { RemoteHostResolution } from "../shared/remote.js";
import type { BackendKind, BackendsHealth, OverviewAgent, OverviewWorkspace, PaneAgentStatus } from "../shared/rpc.js";

/**
 * What the Mux screen shows, as pure functions of the overview: the panes flattened with their place, the filter chips and
 * their counts, the search, and the workspace / dynamic sections. Nothing here reads `Date.now()`, so rows only move when
 * new data arrives or the user changes the sort/group mode, never on a timer tick.
 */

export type OverviewGroupBy = "project" | "host" | "agent" | "backend" | "activity";
export type SortDirection = "asc" | "desc";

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
  { id: "project", label: "Project", description: "Workspace or repo folder", defaultDir: "asc", ascLabel: "A → Z", descLabel: "Z → A" },
  { id: "host", label: "Host", description: "Local machine and remote peers", defaultDir: "asc", ascLabel: "Local first (A → Z)", descLabel: "Remote first (Z → A)" },
  { id: "agent", label: "Agent", description: "Harness or terminal", defaultDir: "asc", ascLabel: "A → Z", descLabel: "Z → A" },
  { id: "backend", label: "Backend", description: "herdr-core, Rex, tmux", defaultDir: "asc", ascLabel: "Default order", descLabel: "Reverse order" },
  { id: "activity", label: "Activity", description: "Recency of last activity", defaultDir: "desc", ascLabel: "Oldest first", descLabel: "Newest first" },
];

export const DEFAULT_OVERVIEW_SORT: OverviewSort = { by: "project", dir: "asc" };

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

/** The filter chips, in display order. `all` is every agent; plain panes (no agent) appear only under `terminals`. */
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
  return filter === "all" ? !agent.plain : bucketOf(agent) === filter;
}

export function filterCounts(items: readonly FlatAgent[]): Record<PaneFilter, number> {
  const counts: Record<PaneFilter, number> = { all: 0, blocked: 0, finished: 0, working: 0, idle: 0, terminals: 0 };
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
  { id: "rex", label: "Rex" },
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

export interface PaneSection {
  /** Stable unique list key for this section (optional on legacy manually-constructed sections, falling back to `workspace.id`). */
  key?: string;
  /** Active grouping dimension that created this section (omitted on legacy workspace-only sections, which render as `"project"`). */
  groupBy?: OverviewGroupBy;
  /** Display title for the section header (project name, host name, harness name, backend label, or activity bucket label). */
  title?: string;
  workspace: FlatAgent["workspace"];
  /** Target workspace id for the section header's "+" button, or null when ambiguous / omitted (non-project dimensions). */
  newWorkspaceId?: string | null;
  /** Distinct backends present in this section, in canonical order (`herdr-core`, `rex`, `tmux`). */
  backends?: BackendKind[];
  /** Representative harness badge metadata when `groupBy === "agent"` (null for plain `Terminals`). */
  agentBadge?: HarnessBadgeSpec | null;
  /** Backend represented by this section when `groupBy === "backend"` (null if unknown). */
  backendKind?: BackendKind | null;
  items: FlatAgent[];
  /** Plain panes in this section that the `all` filter hides; shown as a count so an all-terminal section isn't blank. */
  hiddenTerminals: number;
  /** Machines that this section's remote `herdr-core` / `rex` panes run on, including panes the filter hides. */
  remoteMachines: string[];
  /** Distinct hosts represented by this section's panes (`"local"` when empty or local-only). */
  hosts: string[];
}

/** Machines that a workspace's remote `herdr-core` panes run on, in the order the backend lists them; empty when all are local. */
export function workspaceMachines(workspace: OverviewWorkspace): string[] {
  return [...new Set(workspace.tabs.flatMap((tab) => tab.agents.flatMap((agent) => remoteHostOf(agent.terminalId) ?? [])))];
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

/** One pane with what the filters and dynamic grouping test, worked out once per overview. */
export interface IndexedPane {
  item: FlatAgent;
  host: string;
  backend: BackendKind | null;
  bucket: PaneFilter | null;
  project: DerivedProject;
  activityMs: number | null;
  agentBadge: HarnessBadgeSpec | null;
}

/** One workspace with its panes in the backend's order and what its section header and the filters need. */
export interface IndexedWorkspace {
  workspace: FlatAgent["workspace"];
  project: DerivedProject;
  panes: IndexedPane[];
  remoteMachines: string[];
  hosts: string[];
  backends: BackendKind[];
  /** No tab holds a pane, so the `all` filter with no search still lists it (it can offer "+"). */
  isEmpty: boolean;
}

/**
 * The overview flattened, sorted and grouped once per data change, in section order: workspaces with a local pane above
 * purely remote ones, then by backend number. `paneSectionsOf`, `groupedSectionsOf` and `chipCounts` only filter/group
 * it, so a refetch, a chip tap or a keystroke never re-flattens or re-parses the panes.
 */
export interface OverviewIndex {
  workspaces: IndexedWorkspace[];
  /** Every pane as `flattenOverview` returns it (the overview's own order), for callers that need the flat list. */
  items: FlatAgent[];
}

export function indexOverview(workspaces: readonly OverviewWorkspace[]): OverviewIndex {
  const items = flattenOverview(workspaces);
  const byWorkspace = new Map<string, IndexedPane[]>();
  for (const item of [...items].sort(compareMuxOrder)) {
    const pane: IndexedPane = {
      item,
      host: paneHost(item.agent),
      backend: paneBackend(item.agent, item.workspace),
      bucket: bucketOf(item.agent),
      project: deriveProject(item.workspace, item.agent.cwd),
      activityMs: parseTimestampMs(item.agent.lastActivityAt),
      agentBadge: harnessBadgeSpec(item.agent),
    };
    const own = byWorkspace.get(item.workspace.id);
    if (own) own.push(pane);
    else byWorkspace.set(item.workspace.id, [pane]);
  }
  const indexed = workspaces.map((workspace): IndexedWorkspace => {
    const ws = {
      id: workspace.workspaceId,
      number: workspace.number,
      label: workspace.label,
      cwd: workspace.cwd,
      ...(workspace.backend ? { backend: workspace.backend } : {}),
    };
    return {
      workspace: ws,
      project: deriveProject(ws, null),
      panes: byWorkspace.get(workspace.workspaceId) ?? [],
      remoteMachines: workspaceMachines(workspace),
      hosts: workspaceHosts(workspace),
      backends: workspaceBackends(workspace),
      isEmpty: workspace.tabs.every((tab) => tab.agents.length === 0),
    };
  });
  indexed.sort((a, b) => Number(!a.hosts.includes(LOCAL_HOST)) - Number(!b.hosts.includes(LOCAL_HOST)) || a.workspace.number - b.workspace.number);
  return { workspaces: indexed, items };
}

function inScope(pane: IndexedPane, hostFilter: HostFilter, backendFilter: BackendFilter): boolean {
  return (hostFilter === "all" || pane.host === hostFilter) && (backendFilter === "all" || pane.backend === backendFilter);
}

/** `matchesFilter` on the precomputed bucket. */
function inBucket(pane: IndexedPane, filter: PaneFilter): boolean {
  return filter === "all" ? !pane.item.agent.plain : pane.bucket === filter;
}

export interface GroupSectionsOptions {
  /** Reference timestamp (ms) for activity recency buckets (derived from `serverNow` / `dataUpdatedAt`; never `Date.now()` on ticks). */
  referenceNowMs?: number;
}

const ACTIVITY_NOW_MS = 15 * 60_000;
const ACTIVITY_HOUR_MS = 60 * 60_000;
const ACTIVITY_TODAY_MS = 24 * 60 * 60_000;

const BACKEND_RANK: Record<BackendKind, number> = { "herdr-core": 0, rex: 1, tmux: 2 };
const KNOWN_AGENT_LABELS: Record<"agy" | "claude" | "codex" | "pi", string> = {
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }) || a.localeCompare(b);
}

/** Status urgency rank for secondary ordering inside dynamic groups: blocked -> finished -> working -> idle/done -> unknown -> plain. */
function statusUrgencyRank(pane: IndexedPane): number {
  const { agent } = pane.item;
  if (agent.plain) return 5;
  if (agent.status === "blocked") return 0;
  if (isFinishedUnseen(agent)) return 1;
  if (agent.status === "working") return 2;
  if (agent.status === "idle" || agent.status === "done") return 3;
  return 4;
}

/** Compare two optional activity timestamps, always placing missing timestamps last. */
function compareActivityMs(aMs: number | null, bMs: number | null, dir: SortDirection): number {
  if (aMs === null && bMs === null) return 0;
  if (aMs === null) return 1;
  if (bMs === null) return -1;
  return dir === "desc" ? bMs - aMs : aMs - bMs;
}

function compareGroupPanes(a: IndexedPane, b: IndexedPane, by: OverviewGroupBy, dir: SortDirection): number {
  if (by === "activity") {
    return (
      compareActivityMs(a.activityMs, b.activityMs, dir) ||
      statusUrgencyRank(a) - statusUrgencyRank(b) ||
      compareText(agentLabel(a.item.agent), agentLabel(b.item.agent)) ||
      compareMuxOrder(a.item, b.item)
    );
  }
  return (
    statusUrgencyRank(a) - statusUrgencyRank(b) ||
    compareActivityMs(a.activityMs, b.activityMs, "desc") ||
    compareText(agentLabel(a.item.agent), agentLabel(b.item.agent)) ||
    compareMuxOrder(a.item, b.item)
  );
}

interface GroupDescriptor {
  key: string;
  title: string;
  /** Primary ordering tier; groups with `alwaysLast` remain at the bottom in both asc and desc. */
  tier: number;
  alwaysLast: boolean;
  /** Secondary sort string (for alphabetical dimensions). */
  sortText: string;
  /** Numeric rank within tier (for canonical backend/activity dimensions). */
  sortRank: number;
  agentBadge?: HarnessBadgeSpec | null;
  backendKind?: BackendKind | null;
}

function groupDescriptorForPane(pane: IndexedPane, by: OverviewGroupBy, referenceNowMs: number): GroupDescriptor {
  switch (by) {
    case "project":
      return {
        key: pane.project.key,
        title: pane.project.name,
        tier: pane.project.isFallback ? 1 : 0,
        alwaysLast: pane.project.isFallback,
        sortText: pane.project.name,
        sortRank: pane.project.isFallback ? pane.item.workspace.number : 0,
      };
    case "host": {
      const isLocal = pane.host === LOCAL_HOST;
      return {
        key: pane.host,
        title: pane.host,
        tier: isLocal ? 0 : 1,
        alwaysLast: false,
        sortText: pane.host,
        sortRank: isLocal ? 0 : 1,
      };
    }
    case "agent": {
      if (pane.item.agent.plain || !pane.agentBadge) {
        return {
          key: "plain",
          title: "Terminals",
          tier: 2,
          alwaysLast: true,
          sortText: "Terminals",
          sortRank: 2,
          agentBadge: null,
        };
      }
      if (pane.agentBadge.id !== "generic") {
        const label = KNOWN_AGENT_LABELS[pane.agentBadge.id];
        return {
          key: `known:${pane.agentBadge.id}`,
          title: label,
          tier: 0,
          alwaysLast: false,
          sortText: label,
          sortRank: 0,
          agentBadge: { ...pane.agentBadge, label },
        };
      }
      const label = pane.agentBadge.label;
      return {
        key: `generic:${label.toLowerCase()}`,
        title: label,
        tier: 1,
        alwaysLast: false,
        sortText: label,
        sortRank: 1,
        agentBadge: pane.agentBadge,
      };
    }
    case "backend": {
      const kind = pane.backend;
      if (!kind) {
        return {
          key: "unknown",
          title: "Other",
          tier: 1,
          alwaysLast: true,
          sortText: "Other",
          sortRank: 99,
          backendKind: null,
        };
      }
      const label = backendLabel(kind);
      return {
        key: kind,
        title: label,
        tier: 0,
        alwaysLast: false,
        sortText: label,
        sortRank: BACKEND_RANK[kind],
        backendKind: kind,
      };
    }
    case "activity": {
      const { agent } = pane.item;
      if (!agent.plain && agent.status === "working") {
        return { key: "active-now", title: "Active now", tier: 0, alwaysLast: false, sortText: "Active now", sortRank: 0 };
      }
      if (pane.activityMs !== null) {
        const delta = Math.max(0, referenceNowMs - pane.activityMs);
        if (delta <= ACTIVITY_NOW_MS) {
          return { key: "active-now", title: "Active now", tier: 0, alwaysLast: false, sortText: "Active now", sortRank: 0 };
        }
        if (delta <= ACTIVITY_HOUR_MS) {
          return { key: "last-hour", title: "Last hour", tier: 0, alwaysLast: false, sortText: "Last hour", sortRank: 1 };
        }
        if (delta <= ACTIVITY_TODAY_MS) {
          return { key: "today", title: "Today", tier: 0, alwaysLast: false, sortText: "Today", sortRank: 2 };
        }
        return { key: "earlier", title: "Earlier", tier: 0, alwaysLast: false, sortText: "Earlier", sortRank: 3 };
      }
      return { key: "no-activity", title: "No recent activity", tier: 1, alwaysLast: true, sortText: "No recent activity", sortRank: 4 };
    }
  }
}

function compareGroupDescriptors(a: GroupDescriptor, b: GroupDescriptor, by: OverviewGroupBy, dir: SortDirection): number {
  if (a.alwaysLast !== b.alwaysLast) return Number(a.alwaysLast) - Number(b.alwaysLast);
  if (a.alwaysLast && b.alwaysLast) {
    return compareText(a.sortText, b.sortText) || a.sortRank - b.sortRank;
  }
  const factor = dir === "asc" ? 1 : -1;
  switch (by) {
    case "project":
      return factor * compareText(a.sortText, b.sortText);
    case "host":
      return factor * (a.tier - b.tier || compareText(a.sortText, b.sortText));
    case "agent":
      return factor * (a.tier - b.tier || compareText(a.sortText, b.sortText));
    case "backend":
      return factor * (a.sortRank - b.sortRank);
    case "activity":
      // Activity ranks are ordered newest (0) -> oldest (3), so desc (newest first) sorts ascending by rank.
      return (dir === "desc" ? 1 : -1) * (a.sortRank - b.sortRank);
  }
}

function orderedHosts(panes: readonly IndexedPane[], workspaces: readonly IndexedWorkspace[]): { hosts: string[]; remoteMachines: string[] } {
  let hasLocal = false;
  const remotes: string[] = [];
  const seenRemotes = new Set<string>();
  const addHost = (host: string) => {
    if (host === LOCAL_HOST) {
      hasLocal = true;
    } else if (!seenRemotes.has(host)) {
      seenRemotes.add(host);
      remotes.push(host);
    }
  };
  if (panes.length > 0) {
    for (const pane of panes) addHost(pane.host);
  } else {
    for (const ws of workspaces) {
      for (const host of ws.hosts) addHost(host);
    }
  }
  remotes.sort(compareText);
  const hosts = !hasLocal && remotes.length === 0 ? [LOCAL_HOST] : hasLocal ? [LOCAL_HOST, ...remotes] : remotes;
  return { hosts, remoteMachines: remotes };
}

function orderedBackends(panes: readonly IndexedPane[], workspaces: readonly IndexedWorkspace[]): BackendKind[] {
  const seen = new Set<BackendKind>();
  if (panes.length > 0) {
    for (const pane of panes) {
      if (pane.backend) seen.add(pane.backend);
    }
  } else {
    for (const ws of workspaces) {
      for (const backend of ws.backends) seen.add(backend);
    }
  }
  return BACKEND_FILTERS.map((entry) => entry.id).filter((backend) => seen.has(backend));
}

interface GroupBucket {
  descriptor: GroupDescriptor;
  panes: IndexedPane[];
  workspaces: Map<string, IndexedWorkspace>;
  hasEmptyWorkspace: boolean;
}

/**
 * Dynamic Scheme A grouping & sorting: groups in-scope panes by `sort.by` (`project`, `host`, `agent`, `backend`,
 * or `activity`) and orders both sections and rows deterministically without reading `Date.now()`.
 */
export function groupedSectionsOf(
  index: OverviewIndex,
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
  sort: { by: OverviewGroupBy; dir?: SortDirection } = DEFAULT_OVERVIEW_SORT,
  options?: GroupSectionsOptions,
): PaneSection[] {
  const by = sort.by;
  const dir = sort.dir ?? defaultSortDirection(by);
  const searching = query.trim().length > 0;
  const showEmpty = filter === "all" && !searching;

  // Deduplicate pane instances in case a malformed overview lists a workspace id twice.
  const inScopePanes: Array<{ pane: IndexedPane; ws: IndexedWorkspace }> = [];
  const seenPanes = new Set<IndexedPane>();
  let maxActivityMs: number | null = null;
  for (const ws of index.workspaces) {
    for (const pane of ws.panes) {
      if (seenPanes.has(pane)) continue;
      seenPanes.add(pane);
      if (pane.activityMs !== null && (maxActivityMs === null || pane.activityMs > maxActivityMs)) {
        maxActivityMs = pane.activityMs;
      }
      if (inScope(pane, hostFilter, backendFilter)) {
        inScopePanes.push({ pane, ws });
      }
    }
  }

  const referenceNowMs =
    typeof options?.referenceNowMs === "number" && Number.isFinite(options.referenceNowMs)
      ? options.referenceNowMs
      : (maxActivityMs ?? 0);

  const buckets = new Map<string, GroupBucket>();
  const ensureBucket = (descriptor: GroupDescriptor): GroupBucket => {
    let bucket = buckets.get(descriptor.key);
    if (!bucket) {
      bucket = { descriptor, panes: [], workspaces: new Map(), hasEmptyWorkspace: false };
      buckets.set(descriptor.key, bucket);
    }
    return bucket;
  };

  let anyMatchedAgent = false;
  for (const { pane, ws } of inScopePanes) {
    if (inBucket(pane, filter) && (!searching || matchesQuery(pane.item, query))) {
      anyMatchedAgent = true;
    }
    const descriptor = groupDescriptorForPane(pane, by, referenceNowMs);
    const bucket = ensureBucket(descriptor);
    bucket.panes.push(pane);
    if (!bucket.workspaces.has(ws.workspace.id)) bucket.workspaces.set(ws.workspace.id, ws);
  }

  // Empty workspace visibility is preserved under `project` mode (when filter is `all` and no search query).
  if (by === "project" && showEmpty) {
    for (const ws of index.workspaces) {
      if (!ws.isEmpty) continue;
      const hostMatches = hostFilter === "all" || ws.hosts.includes(hostFilter);
      const backendMatches = backendFilter === "all" || ws.backends.includes(backendFilter);
      if (!hostMatches || !backendMatches) continue;
      const descriptor: GroupDescriptor = {
        key: ws.project.key,
        title: ws.project.name,
        tier: ws.project.isFallback ? 1 : 0,
        alwaysLast: ws.project.isFallback,
        sortText: ws.project.name,
        sortRank: ws.project.isFallback ? ws.workspace.number : 0,
      };
      const bucket = ensureBucket(descriptor);
      bucket.hasEmptyWorkspace = true;
      if (!bucket.workspaces.has(ws.workspace.id)) bucket.workspaces.set(ws.workspace.id, ws);
    }
  }

  const orderedBuckets = [...buckets.values()].sort((a, b) => compareGroupDescriptors(a.descriptor, b.descriptor, by, dir));
  const sections: PaneSection[] = [];
  for (const bucket of orderedBuckets) {
    const { descriptor, panes, workspaces, hasEmptyWorkspace } = bucket;
    const matched = panes.filter((pane) => inBucket(pane, filter) && (!searching || matchesQuery(pane.item, query)));
    const plainMatching = panes.filter((pane) => pane.item.agent.plain && (!searching || matchesQuery(pane.item, query)));
    // Under `project`/`host`/`backend`, an all-terminal group falls back to showing its plain terminals under `all`.
    // Under `agent` and `activity`, plain terminals stay collapsed behind `hiddenTerminals` when agents exist elsewhere,
    // and only expand directly if the overview has no agents at all (or the user picked the `Terminals` chip).
    const allowPlainFallback =
      showEmpty &&
      matched.length === 0 &&
      (by === "project" || by === "host" || by === "backend" || !anyMatchedAgent);
    const fallbackTerminals = allowPlainFallback ? plainMatching : [];
    const shown = (matched.length > 0 ? matched : fallbackTerminals).sort((a, b) => compareGroupPanes(a, b, by, dir));
    const hiddenTerminals = filter === "all" && fallbackTerminals.length === 0 ? plainMatching.length : 0;
    const keepEmptyProject = by === "project" && showEmpty && hasEmptyWorkspace;
    const keepCollapsedTerminals = showEmpty && hiddenTerminals > 0;
    if (shown.length === 0 && !keepEmptyProject && !keepCollapsedTerminals) continue;

    const allWs = [...workspaces.values()];
    const localWs = allWs.filter((ws) => ws.hosts.includes(LOCAL_HOST));
    const newWorkspaceId =
      by === "project"
        ? localWs.length === 1
          ? localWs[0]!.workspace.id
          : allWs.length === 1
            ? allWs[0]!.workspace.id
            : null
        : null;
    const representativeWorkspace = shown[0]?.item.workspace ?? panes[0]?.item.workspace ?? allWs[0]!.workspace;
    const { hosts, remoteMachines } = orderedHosts(panes, allWs);
    const backends = orderedBackends(panes, allWs);

    sections.push({
      key: `${by}:${descriptor.key}`,
      groupBy: by,
      title: descriptor.title,
      workspace: representativeWorkspace,
      newWorkspaceId,
      backends,
      ...(by === "agent" ? { agentBadge: descriptor.agentBadge ?? null } : {}),
      ...(by === "backend" ? { backendKind: descriptor.backendKind ?? null } : {}),
      items: shown.map((pane) => pane.item),
      hiddenTerminals,
      remoteMachines,
      hosts,
    });
  }
  return sections;
}

/** `groupedSectionsOf` straight from the overview workspaces, for one-off callers and tests. */
export function groupedSections(
  workspaces: readonly OverviewWorkspace[],
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
  sort: { by: OverviewGroupBy; dir?: SortDirection } = DEFAULT_OVERVIEW_SORT,
  options?: GroupSectionsOptions,
): PaneSection[] {
  return groupedSectionsOf(indexOverview(workspaces), filter, query, hostFilter, backendFilter, sort, options);
}

/**
 * One section per workspace (legacy default when `sort` is omitted) or dynamically grouped via Scheme A when `sort` is
 * provided, holding the panes that pass the status filter, host filter, backend filter, and search.
 */
export function paneSectionsOf(
  index: OverviewIndex,
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
  sort?: { by: OverviewGroupBy; dir?: SortDirection },
  options?: GroupSectionsOptions,
): PaneSection[] {
  if (sort) {
    return groupedSectionsOf(index, filter, query, hostFilter, backendFilter, sort, options);
  }
  const searching = query.trim().length > 0;
  const showEmpty = filter === "all" && !searching;
  const sections: PaneSection[] = [];
  for (const { workspace, panes, remoteMachines, hosts, backends, isEmpty } of index.workspaces) {
    const own = panes.filter((pane) => inScope(pane, hostFilter, backendFilter));
    const matched = own.filter((pane) => inBucket(pane, filter) && (!searching || matchesQuery(pane.item, query)));
    const fallbackTerminals = showEmpty && matched.length === 0 ? own.filter((pane) => pane.item.agent.plain) : [];
    const shown = matched.length > 0 ? matched : fallbackTerminals;
    const hostMatches = hostFilter === "all" || hosts.includes(hostFilter);
    const backendMatches = backendFilter === "all" || backends.includes(backendFilter);
    if (shown.length === 0 && !(showEmpty && isEmpty && hostMatches && backendMatches)) continue;
    sections.push({
      workspace,
      items: shown.map((pane) => pane.item),
      hiddenTerminals:
        filter === "all" && fallbackTerminals.length === 0
          ? own.filter((pane) => pane.item.agent.plain && (!searching || matchesQuery(pane.item, query))).length
          : 0,
      remoteMachines,
      hosts,
    });
  }
  return sections;
}

/** `paneSectionsOf` straight from the overview, for one-off callers; the screen indexes once per refresh and reuses it. */
export function paneSections(
  workspaces: readonly OverviewWorkspace[],
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
  sort?: { by: OverviewGroupBy; dir?: SortDirection },
  options?: GroupSectionsOptions,
): PaneSection[] {
  return paneSectionsOf(indexOverview(workspaces), filter, query, hostFilter, backendFilter, sort, options);
}

/** Row counts for the Host and Backend chips, each keyed by `"all"` plus every chip id. */
export interface ChipCounts {
  hosts: Record<string, number>;
  backends: Record<string, number>;
}

/** A workspace's rows under one chip: those passing the status filter, and the plain terminals it falls back to. */
interface Tally {
  matched: number;
  plain: number;
}

function addTally(tally: Tally, counted: boolean): void {
  if (counted) tally.matched++;
  else tally.plain++;
}

function addTallyAt(tallies: Map<string, Tally>, key: string, counted: boolean): void {
  let tally = tallies.get(key);
  if (!tally) {
    tally = { matched: 0, plain: 0 };
    tallies.set(key, tally);
  }
  addTally(tally, counted);
}

/**
 * How many rows each Host chip (under `filter` and `backendFilter`) and each Backend chip (under `filter` and `hostFilter`)
 * would list, plus `"all"` for each: exactly the rows `paneSectionsOf` returns with no search when that chip is chosen, so
 * a chip whose workspaces show only their plain terminals counts those rows too. One pass over the index covers every
 * chip, where calling `paneSectionsOf` per chip would filter every workspace once per chip.
 */
export function chipCounts(
  index: OverviewIndex,
  hosts: readonly string[],
  backends: readonly BackendKind[],
  filter: PaneFilter,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
): ChipCounts {
  // Counts ignore the search, so a workspace with no row passing the status filter falls back to its plain terminals
  // exactly when the filter is `all` (see `paneSectionsOf`). Under `all` no plain pane passes the filter itself.
  const fallback = filter === "all";
  const rows = (tally: Tally) => (tally.matched > 0 ? tally.matched : fallback ? tally.plain : 0);
  const hostRows = new Map<string, number>();
  const backendRows = new Map<string, number>();
  let hostAll = 0;
  let backendAll = 0;
  for (const workspace of index.workspaces) {
    const byHost = new Map<string, Tally>();
    const byBackend = new Map<string, Tally>();
    const hostTotal: Tally = { matched: 0, plain: 0 };
    const backendTotal: Tally = { matched: 0, plain: 0 };
    for (const pane of workspace.panes) {
      const counted = inBucket(pane, filter);
      if (!counted && !(fallback && pane.item.agent.plain)) continue;
      if (backendFilter === "all" || pane.backend === backendFilter) {
        addTallyAt(byHost, pane.host, counted);
        addTally(hostTotal, counted);
      }
      if (hostFilter === "all" || pane.host === hostFilter) {
        if (pane.backend) addTallyAt(byBackend, pane.backend, counted);
        addTally(backendTotal, counted);
      }
    }
    hostAll += rows(hostTotal);
    backendAll += rows(backendTotal);
    for (const [host, tally] of byHost) hostRows.set(host, (hostRows.get(host) ?? 0) + rows(tally));
    for (const [backend, tally] of byBackend) backendRows.set(backend, (backendRows.get(backend) ?? 0) + rows(tally));
  }
  return {
    hosts: Object.fromEntries([["all", hostAll], ...hosts.map((host) => [host, hostRows.get(host) ?? 0])]),
    backends: Object.fromEntries([["all", backendAll], ...backends.map((backend) => [backend, backendRows.get(backend) ?? 0])]),
  };
}

/** The Host chips' row counts under `filter` and `backendFilter` (see `chipCounts`). */
export function hostCounts(
  workspaces: readonly OverviewWorkspace[],
  hosts: readonly string[],
  filter: PaneFilter,
  backendFilter: BackendFilter = "all",
): Record<string, number> {
  return chipCounts(indexOverview(workspaces), hosts, [], filter, "all", backendFilter).hosts;
}

/** The Backend chips' row counts under `filter` and `hostFilter` (see `chipCounts`). */
export function backendCounts(
  workspaces: readonly OverviewWorkspace[],
  backends: readonly BackendKind[],
  filter: PaneFilter,
  hostFilter: HostFilter = "all",
): Record<string, number> {
  return chipCounts(indexOverview(workspaces), [], backends, filter, hostFilter, "all").backends;
}

/** Agents waiting on a person (a terminal dialog or approval), in the backend's order: the screen's call-out. */
export function blockedAgents(items: readonly FlatAgent[]): FlatAgent[] {
  return items.filter(({ agent }) => !agent.plain && agent.status === "blocked").sort(compareMuxOrder);
}

export interface BackendSummaryOptions {
  /** Query error from the latest overview refresh; prevents showing a stale "Connected" status. */
  error?: unknown;
  /** Device timestamp (ms) of the last successful overview fetch. */
  lastUpdatedAt?: number | null;
  /** Reference device timestamp (ms) for deciding whether `lastUpdatedAt` is today. */
  nowMs?: number;
  /** Optional IANA time zone (for deterministic tests). */
  timeZone?: string;
}

/** The header's one-line backend status: which backends answered, coloured by whether anything enabled is down. */
export function backendSummary(
  connection: { status: "connected" } | { status: "unavailable" } | null | undefined,
  backends: BackendsHealth | undefined,
  options?: BackendSummaryOptions,
): { tone: "success" | "warning" | "danger" | "muted"; text: string } {
  if (options?.error) {
    if (!connection) return { tone: "danger", text: "Connection error" };
    const updated =
      typeof options.lastUpdatedAt === "number" && options.lastUpdatedAt > 0
        ? clockTextMs(options.lastUpdatedAt, options.nowMs ?? Date.now(), options.timeZone)
        : null;
    return {
      tone: connection.status === "connected" ? "warning" : "danger",
      text: updated ? `May be stale · updated ${updated}` : "May be stale",
    };
  }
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
