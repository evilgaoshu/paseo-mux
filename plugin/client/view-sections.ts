import type { HarnessBadgeSpec } from "./helpers.js";
import {
  BACKEND_FILTERS,
  DEFAULT_OVERVIEW_SORT,
  defaultSortDirection,
  LOCAL_HOST,
  type BackendFilter,
  type FlatAgent,
  type HostFilter,
  type OverviewGroupBy,
  type PaneFilter,
  type SortDirection,
  type StatusSectionBucket,
} from "./view.js";
import {
  compareGroupDescriptors,
  compareGroupPanes,
  compareText,
  groupDescriptorForPane,
  type GroupDescriptor,
} from "./view-grouping.js";
import {
  dedupedPanesOf,
  indexOverview,
  matchingPanesOf,
  type IndexedPane,
  type IndexedWorkspace,
  type OverviewIndex,
  type ScopedIndexedPane,
} from "./view-index.js";
import type { BackendKind, OverviewWorkspace } from "../shared/rpc.js";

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

export interface GroupSectionsOptions {
  /** Reference timestamp (ms) for activity recency buckets (derived from `serverNow` / `dataUpdatedAt`; never `Date.now()` on ticks). */
  referenceNowMs?: number;
  /** Remote machine names whose panes are currently unmatched to any Paseo host (pushed below local/matched sections in default project sort). */
  unmatchedHosts?: ReadonlySet<string>;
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
