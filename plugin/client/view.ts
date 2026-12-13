import { classifyBackendHealth } from "./backend-health.js";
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
import { clockTextMs, formatSpan } from "./time.js";
import type { RemoteHostResolution } from "../shared/remote.js";
import type { BackendKind, BackendsHealth, OverviewAgent, OverviewWorkspace, PaneAgentStatus } from "../shared/rpc.js";

/**
 * What the Mux screen shows, as pure functions of the overview: the panes flattened with their place, the filter chips and
 * their counts, the search, and the workspace / dynamic sections. Nothing here reads `Date.now()`, so rows only move when
 * new data arrives or the user changes the sort/group mode, never on a timer tick.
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

/**
 * Target for a Project section header's "+" button:
 * - `"workspace"`: unambiguous single target (single local workspace, or single workspace overall — matches `newWorkspaceId`).
 * - `"folder"`: 2+ local workspaces in the merged Project group that all share the same normalized non-empty directory path.
 * - `"choose"`: merged Project group whose members don't share one path, or 0 local + 2+ remote workspaces where "New folder"
 *   would create locally instead of picking a remote workspace (`sharedFolder` is populated if all members share one path).
 */
export type SectionNewTarget =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "folder"; folder: string; workspaceIds: readonly string[] }
  | { kind: "choose"; workspaceIds: readonly string[]; title: string; sharedFolder: string | null };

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
  /** Structured target for the section header's "+" button when `groupBy === "project"` (null for non-project dimensions). */
  newTarget?: SectionNewTarget | null;
  /** Distinct backends present in this section, in canonical order (`herdr-core`, `rex`, `tmux`). */
  backends?: BackendKind[];
  /** Representative harness badge metadata when `groupBy === "agent"` (null for plain `Terminals`). */
  agentBadge?: HarnessBadgeSpec | null;
  /** Backend represented by this section when `groupBy === "backend"` (null if unknown). */
  backendKind?: BackendKind | null;
  /** Status bucket represented by this section when `groupBy === "status"`. */
  statusBucket?: StatusSectionBucket | null;
  items: FlatAgent[];
  /** Machines that this section's remote `herdr-core` / `rex` panes run on, including panes the filter hides. */
  remoteMachines: string[];
  /** Distinct hosts represented by this section's panes (`"local"` when empty or local-only). */
  hosts: string[];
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

/** One pane with what the filters and dynamic grouping test, worked out once per overview. */
export interface IndexedPane {
  item: FlatAgent;
  host: string;
  backend: BackendKind | null;
  bucket: PaneFilter | null;
  project: DerivedProject;
  activityMs: number | null;
  stateChangedMs: number | null;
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
  const items: FlatAgent[] = [];
  const indexed = workspaces.map((workspace): IndexedWorkspace => {
    const ws: FlatAgent["workspace"] = {
      id: workspace.workspaceId,
      number: workspace.number,
      label: workspace.label,
      cwd: workspace.cwd,
      ...(workspace.backend ? { backend: workspace.backend } : {}),
    };
    const ownItems: FlatAgent[] = [];
    for (const tab of workspace.tabs) {
      const tabInfo = { id: tab.tabId, number: tab.number, label: tab.label };
      for (const agent of tab.agents) {
        const flat: FlatAgent = { agent, workspace: ws, tab: tabInfo, tabPanes: tab.agents.length };
        items.push(flat);
        ownItems.push(flat);
      }
    }
    ownItems.sort(compareMuxOrder);
    const panes: IndexedPane[] = ownItems.map((item) => ({
      item,
      host: paneHost(item.agent),
      backend: paneBackend(item.agent, item.workspace),
      bucket: bucketOf(item.agent),
      project: deriveProject(item.workspace, item.agent.cwd),
      activityMs: parseTimestampMs(item.agent.lastActivityAt),
      stateChangedMs: parseTimestampMs(item.agent.stateChangedAt),
      agentBadge: harnessBadgeSpec(item.agent),
    }));
    return {
      workspace: ws,
      project: deriveProject(ws, null),
      panes,
      remoteMachines: workspaceMachines(workspace),
      hosts: workspaceHosts(workspace),
      backends: workspaceBackends(workspace),
      isEmpty: workspace.tabs.every((tab) => tab.agents.length === 0),
    };
  });
  indexed.sort((a, b) => Number(!a.hosts.includes(LOCAL_HOST)) - Number(!b.hosts.includes(LOCAL_HOST)) || a.workspace.number - b.workspace.number);
  return { workspaces: indexed, items };
}

/** One deduplicated pane paired with the indexed workspace it belongs to. */
export interface ScopedIndexedPane {
  pane: IndexedPane;
  ws: IndexedWorkspace;
}

function inScope(pane: IndexedPane, hostFilter: HostFilter, backendFilter: BackendFilter): boolean {
  return (hostFilter === "all" || pane.host === hostFilter) && (backendFilter === "all" || pane.backend === backendFilter);
}

/** `matchesFilter` on the precomputed bucket. */
function inBucket(pane: IndexedPane, filter: PaneFilter): boolean {
  return filter === "all" || pane.bucket === filter;
}

/**
 * Every pane in `index`, deduplicated once in index order so `chipCounts`, `filterCountsOf`, `groupedSectionsOf`, and
 * `paneSectionsOf` share one canonical source of truth even when a malformed overview duplicates a workspace id or
 * shares `IndexedPane` instances across workspaces.
 */
export function dedupedPanesOf(index: OverviewIndex): ScopedIndexedPane[] {
  const out: ScopedIndexedPane[] = [];
  const seenPanes = new Set<IndexedPane>();
  for (const ws of index.workspaces) {
    for (const pane of ws.panes) {
      if (seenPanes.has(pane)) continue;
      seenPanes.add(pane);
      out.push({ pane, ws });
    }
  }
  return out;
}

/**
 * Canonical deduplicated pane-filtering pass shared by counts and section builders: returns every pane in `index`
 * matching `hostFilter`, `backendFilter`, `filter`, and `query`.
 */
export function matchingPanesOf(
  index: OverviewIndex,
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
): ScopedIndexedPane[] {
  const searching = query.trim().length > 0;
  return dedupedPanesOf(index).filter(
    ({ pane }) =>
      inScope(pane, hostFilter, backendFilter) &&
      inBucket(pane, filter) &&
      (!searching || matchesQuery(pane.item, query)),
  );
}

/**
 * Status chip counts scoped to `hostFilter` and `backendFilter`, derived from `dedupedPanesOf` so status chip counts
 * can never drift from `chipCounts`, `groupedSectionsOf`, or `paneSectionsOf`.
 */
export function filterCountsOf(
  index: OverviewIndex,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
): Record<PaneFilter, number> {
  const counts: Record<PaneFilter, number> = { all: 0, blocked: 0, finished: 0, working: 0, idle: 0, terminals: 0 };
  for (const { pane } of dedupedPanesOf(index)) {
    if (!inScope(pane, hostFilter, backendFilter)) continue;
    counts.all++;
    if (pane.bucket) counts[pane.bucket]++;
  }
  return counts;
}

export interface GroupSectionsOptions {
  /** Reference timestamp (ms) for activity recency buckets (derived from `serverNow` / `dataUpdatedAt`; never `Date.now()` on ticks). */
  referenceNowMs?: number;
  /** Remote machine names whose panes are currently unmatched to any Paseo host (pushed below local/matched sections in default project sort). */
  unmatchedHosts?: ReadonlySet<string>;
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
  if (by === "status") {
    const aRecency = a.stateChangedMs ?? a.activityMs;
    const bRecency = b.stateChangedMs ?? b.activityMs;
    return (
      compareActivityMs(aRecency, bRecency, "desc") ||
      compareActivityMs(a.activityMs, b.activityMs, "desc") ||
      compareText(agentLabel(a.item.agent), agentLabel(b.item.agent)) ||
      compareMuxOrder(a.item, b.item)
    );
  }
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
  /** 0 = local or matched Paseo host; 1 = unmatched-only remote host(s). Used by default `project` sort. */
  unmatchedTier?: number;
  /** Secondary sort string (for alphabetical dimensions). */
  sortText: string;
  /** Numeric rank within tier (for canonical backend/activity/status dimensions). */
  sortRank: number;
  agentBadge?: HarnessBadgeSpec | null;
  backendKind?: BackendKind | null;
  statusBucket?: StatusSectionBucket | null;
}

function groupDescriptorForPane(pane: IndexedPane, by: OverviewGroupBy, referenceNowMs: number): GroupDescriptor {
  switch (by) {
    case "status": {
      const { agent } = pane.item;
      if (agent.plain) {
        return { key: "terminals", title: "Terminals", tier: 0, alwaysLast: false, sortText: "Terminals", sortRank: 5, statusBucket: "terminals" };
      }
      if (agent.status === "blocked") {
        return { key: "blocked", title: "Needs you", tier: 0, alwaysLast: false, sortText: "Needs you", sortRank: 0, statusBucket: "blocked" };
      }
      if (isFinishedUnseen(agent)) {
        return { key: "finished", title: "Finished", tier: 0, alwaysLast: false, sortText: "Finished", sortRank: 1, statusBucket: "finished" };
      }
      if (agent.status === "working") {
        return { key: "working", title: "Working", tier: 0, alwaysLast: false, sortText: "Working", sortRank: 2, statusBucket: "working" };
      }
      if (agent.status === "idle" || agent.status === "done") {
        return { key: "idle", title: "Idle", tier: 0, alwaysLast: false, sortText: "Idle", sortRank: 3, statusBucket: "idle" };
      }
      return { key: "unknown", title: "Status unknown", tier: 0, alwaysLast: false, sortText: "Status unknown", sortRank: 4, statusBucket: "unknown" };
    }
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
  if (by === "project") {
    const unmatchedDiff = (a.unmatchedTier ?? 0) - (b.unmatchedTier ?? 0);
    if (unmatchedDiff !== 0) return unmatchedDiff;
  }
  if (a.alwaysLast !== b.alwaysLast) return Number(a.alwaysLast) - Number(b.alwaysLast);
  if (a.alwaysLast && b.alwaysLast) {
    return compareText(a.sortText, b.sortText) || a.sortRank - b.sortRank;
  }
  const factor = dir === "asc" ? 1 : -1;
  switch (by) {
    case "status":
      return factor * (a.sortRank - b.sortRank);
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

function normalizeFolderPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (/^\/+$/.test(trimmed)) return "/";
  if (/^\\+$/.test(trimmed)) return "\\";
  if (/^[a-zA-Z]:[\\/]+$/.test(trimmed)) return `${trimmed.slice(0, 2)}${trimmed[2]}`;
  return trimmed.replace(/[\\/]+$/, "");
}

function workspaceFolderPath(ws: IndexedWorkspace, bucketPanes: readonly ScopedIndexedPane[]): string | null {
  const wsPath = normalizeFolderPath(ws.workspace.cwd);
  if (wsPath !== null) return wsPath;
  let common: string | null = null;
  let seen = 0;
  for (const entry of bucketPanes) {
    if (entry.ws !== ws) continue;
    seen++;
    const panePath = normalizeFolderPath(entry.pane.item.agent.cwd);
    if (panePath === null) return null;
    if (common === null) common = panePath;
    else if (common !== panePath) return null;
  }
  return seen > 0 ? common : null;
}

function sharedFolderOf(workspaces: readonly IndexedWorkspace[], bucketPanes: readonly ScopedIndexedPane[]): string | null {
  if (workspaces.length === 0) return null;
  let common: string | null = null;
  for (const ws of workspaces) {
    const folder = workspaceFolderPath(ws, bucketPanes);
    if (folder === null) return null;
    if (common === null) common = folder;
    else if (common !== folder) return null;
  }
  return common;
}

function resolveSectionNewTarget(
  allWs: readonly IndexedWorkspace[],
  localWs: readonly IndexedWorkspace[],
  bucketPanes: readonly ScopedIndexedPane[],
  title: string,
): SectionNewTarget | null {
  if (allWs.length === 0) return null;
  if (localWs.length === 1) {
    return { kind: "workspace", workspaceId: localWs[0]!.workspace.id };
  }
  if (allWs.length === 1) {
    return { kind: "workspace", workspaceId: allWs[0]!.workspace.id };
  }
  const workspaceIds = allWs.map((ws) => ws.workspace.id);
  if (localWs.length >= 2) {
    const sharedLocalFolder = sharedFolderOf(localWs, bucketPanes);
    if (sharedLocalFolder !== null) {
      return { kind: "folder", folder: sharedLocalFolder, workspaceIds };
    }
    return { kind: "choose", workspaceIds, title, sharedFolder: null };
  }
  // 0 local + 2+ remote workspaces: never auto-default to local "New folder", but expose sharedFolder if all agree.
  return { kind: "choose", workspaceIds, title, sharedFolder: sharedFolderOf(allWs, bucketPanes) };
}

interface GroupBucket {
  descriptor: GroupDescriptor;
  entries: ScopedIndexedPane[];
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

  const allPanes = dedupedPanesOf(index);
  let maxActivityMs: number | null = null;
  for (const { pane } of allPanes) {
    if (pane.activityMs !== null && (maxActivityMs === null || pane.activityMs > maxActivityMs)) {
      maxActivityMs = pane.activityMs;
    }
  }
  const inScopePanes = matchingPanesOf(index, "all", "", hostFilter, backendFilter);

  const referenceNowMs =
    typeof options?.referenceNowMs === "number" && Number.isFinite(options.referenceNowMs)
      ? options.referenceNowMs
      : (maxActivityMs ?? 0);

  const buckets = new Map<string, GroupBucket>();
  const ensureBucket = (descriptor: GroupDescriptor): GroupBucket => {
    let bucket = buckets.get(descriptor.key);
    if (!bucket) {
      bucket = { descriptor, entries: [], workspaces: new Map(), hasEmptyWorkspace: false };
      buckets.set(descriptor.key, bucket);
    }
    return bucket;
  };

  for (const entry of inScopePanes) {
    const descriptor = groupDescriptorForPane(entry.pane, by, referenceNowMs);
    const bucket = ensureBucket(descriptor);
    bucket.entries.push(entry);
    if (!bucket.workspaces.has(entry.ws.workspace.id)) bucket.workspaces.set(entry.ws.workspace.id, entry.ws);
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

  const unmatchedHosts = options?.unmatchedHosts;
  const matchedPanes = new Set(matchingPanesOf(index, filter, query, hostFilter, backendFilter).map((entry) => entry.pane));
  if (by === "project" && unmatchedHosts && unmatchedHosts.size > 0) {
    for (const bucket of buckets.values()) {
      const bucketHosts = orderedHosts(bucket.entries.map((entry) => entry.pane), [...bucket.workspaces.values()]).hosts;
      bucket.descriptor.unmatchedTier =
        bucketHosts.length > 0 && bucketHosts.every((host) => host !== LOCAL_HOST && unmatchedHosts.has(host)) ? 1 : 0;
    }
  }
  const orderedBuckets = [...buckets.values()].sort((a, b) => compareGroupDescriptors(a.descriptor, b.descriptor, by, dir));
  const sections: PaneSection[] = [];
  for (const bucket of orderedBuckets) {
    const { descriptor, entries, workspaces, hasEmptyWorkspace } = bucket;
    const panes = entries.map((entry) => entry.pane);
    const shown = panes
      .filter((pane) => matchedPanes.has(pane))
      .sort((a, b) => compareGroupPanes(a, b, by, dir));
    const keepEmptyProject = by === "project" && showEmpty && hasEmptyWorkspace;
    if (shown.length === 0 && !keepEmptyProject) continue;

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
    const newTarget = by === "project" ? resolveSectionNewTarget(allWs, localWs, entries, descriptor.title) : null;
    const representativeWorkspace = shown[0]?.item.workspace ?? panes[0]?.item.workspace ?? allWs[0]!.workspace;
    const { hosts, remoteMachines } = orderedHosts(panes, allWs);
    const backends = orderedBackends(panes, allWs);

    sections.push({
      key: `${by}:${descriptor.key}`,
      groupBy: by,
      title: descriptor.title,
      workspace: representativeWorkspace,
      newWorkspaceId,
      newTarget,
      backends,
      ...(by === "agent" ? { agentBadge: descriptor.agentBadge ?? null } : {}),
      ...(by === "backend" ? { backendKind: descriptor.backendKind ?? null } : {}),
      ...(by === "status" ? { statusBucket: descriptor.statusBucket ?? null } : {}),
      items: shown.map((pane) => pane.item),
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
  const matchedByWs = new Map<IndexedWorkspace, FlatAgent[]>();
  for (const { pane, ws } of matchingPanesOf(index, filter, query, hostFilter, backendFilter)) {
    const list = matchedByWs.get(ws);
    if (list) list.push(pane.item);
    else matchedByWs.set(ws, [pane.item]);
  }
  const sections: PaneSection[] = [];
  for (const indexedWs of index.workspaces) {
    const { workspace, remoteMachines, hosts, backends, isEmpty } = indexedWs;
    const shown = matchedByWs.get(indexedWs) ?? [];
    const hostMatches = hostFilter === "all" || hosts.includes(hostFilter);
    const backendMatches = backendFilter === "all" || backends.includes(backendFilter);
    if (shown.length === 0 && !(showEmpty && isEmpty && hostMatches && backendMatches)) continue;
    sections.push({
      workspace,
      items: shown,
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

/**
 * How many rows each Host chip (under `filter` and `backendFilter`) and each Backend chip (under `filter` and `hostFilter`)
 * would list, plus `"all"` for each: exactly the rows `paneSectionsOf` returns with no search when that chip is chosen. One
 * pass over the index covers every chip, where calling `paneSectionsOf` per chip would filter every workspace once per chip.
 */
export function chipCounts(
  index: OverviewIndex,
  hosts: readonly string[],
  backends: readonly BackendKind[],
  filter: PaneFilter,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
): ChipCounts {
  const hostRows = new Map<string, number>();
  const backendRows = new Map<string, number>();
  let hostAll = 0;
  let backendAll = 0;
  for (const { pane } of matchingPanesOf(index, filter, "", "all", "all")) {
    if (backendFilter === "all" || pane.backend === backendFilter) {
      hostRows.set(pane.host, (hostRows.get(pane.host) ?? 0) + 1);
      hostAll++;
    }
    if (hostFilter === "all" || pane.host === hostFilter) {
      if (pane.backend) backendRows.set(pane.backend, (backendRows.get(pane.backend) ?? 0) + 1);
      backendAll++;
    }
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
  /** True when the host or overview subscription is reconnecting past the anti-flicker grace window. */
  reconnecting?: boolean;
  /** Device timestamp (ms) of the last successful overview fetch. */
  lastUpdatedAt?: number | null;
  /** Reference device timestamp (ms) for deciding whether `lastUpdatedAt` is today or computing elapsed time. */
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
  if (!connection) {
    if (options?.error) return { tone: "danger", text: "Connection error" };
    return { tone: "muted", text: "Connecting…" };
  }
  if (options?.reconnecting) {
    const tone = connection.status === "connected" ? "warning" : "danger";
    if (typeof options.lastUpdatedAt === "number" && options.lastUpdatedAt > 0) {
      const span = formatSpan(((options.nowMs ?? Date.now()) - options.lastUpdatedAt) / 1000, true);
      return { tone, text: `Reconnecting… · updated ${span} ago` };
    }
    return { tone, text: "Reconnecting…" };
  }
  if (options?.error) {
    const updated =
      typeof options.lastUpdatedAt === "number" && options.lastUpdatedAt > 0
        ? clockTextMs(options.lastUpdatedAt, options.nowMs ?? Date.now(), options.timeZone)
        : null;
    return {
      tone: connection.status === "connected" ? "warning" : "danger",
      text: updated ? `May be stale · updated ${updated}` : "May be stale",
    };
  }
  if (connection.status !== "connected") return { tone: "danger", text: "No backend reachable" };
  if (!backends) return { tone: "success", text: "Connected" };
  const enabled: Array<{
    kind: BackendKind;
    label: string;
    health: NonNullable<BackendsHealth["herdrCore"] | BackendsHealth["rex"] | BackendsHealth["tmux"]>;
  }> = [];
  if (backends.herdrCore?.enabled) enabled.push({ kind: "herdr-core", label: "herdr-core", health: backends.herdrCore });
  if (backends.rex?.enabled) enabled.push({ kind: "rex", label: "Rex (Experimental)", health: backends.rex });
  if (backends.tmux.enabled) enabled.push({ kind: "tmux", label: "tmux", health: backends.tmux });
  const up = enabled.filter((entry) => entry.health.available).map((entry) => entry.label);
  const down = enabled.filter((entry) => classifyBackendHealth(entry.kind, entry.health).countsAsDown).length;
  if (down === 0) {
    return { tone: "success", text: up.join(" · ") || "Connected" };
  }
  return { tone: "warning", text: [up.join(" · ") || "Connected", `${down} down`].join(" · ") };
}
