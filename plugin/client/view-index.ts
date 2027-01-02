import {
  deriveProject,
  harnessBadgeSpec,
  type DerivedProject,
  type HarnessBadgeSpec,
} from "./helpers.js";
import {
  bucketOf,
  compareMuxOrder,
  countTabPanes,
  LOCAL_HOST,
  matchesQuery,
  paneBackend,
  paneHost,
  parseTimestampMs,
  workspaceBackends,
  workspaceHosts,
  workspaceMachines,
  type BackendFilter,
  type FlatAgent,
  type HostFilter,
  type PaneFilter,
} from "./view.js";
import type { BackendKind, OverviewWorkspace } from "../shared/rpc.js";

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
      const tabPanes = countTabPanes(tab.agents);
      for (const agent of tab.agents) {
        const flat: FlatAgent = { agent, workspace: ws, tab: tabInfo, tabPanes };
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
