import { agentLabel, backendOf, isFinishedUnseen, remoteHostOf, paneText, tabText, workspaceText } from "./helpers.js";
import { clockTextMs } from "./time.js";
import type { RemoteHostResolution } from "../shared/remote.js";
import type { BackendKind, BackendsHealth, OverviewAgent, OverviewWorkspace, PaneAgentStatus } from "../shared/rpc.js";

/**
 * What the Mux screen shows, as pure functions of the overview: the panes flattened with their place, the filter chips and
 * their counts, the search, and the workspace sections. Nothing here reads the clock, so rows only move when new data
 * arrives, never on a timer tick, and they keep the backend's own order (workspace, tab, pane) so they stay where you saw them.
 */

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

/** Case-insensitive match on what a row shows or could be looked up by: names, host, backend, place, harness, program, folder, pane id. */
export function matchesQuery(item: FlatAgent, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const { agent } = item;
  return [
    workspaceText(item.workspace),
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

/** One pane with what the filters test, worked out once per overview. */
export interface IndexedPane {
  item: FlatAgent;
  host: string;
  backend: BackendKind | null;
  bucket: PaneFilter | null;
}

/** One workspace with its panes in the backend's order and what its section header and the filters need. */
export interface IndexedWorkspace {
  workspace: FlatAgent["workspace"];
  panes: IndexedPane[];
  remoteMachines: string[];
  hosts: string[];
  backends: BackendKind[];
  /** No tab holds a pane, so the `all` filter with no search still lists it (it can offer "+"). */
  isEmpty: boolean;
}

/**
 * The overview flattened, sorted and grouped once per data change, in section order: workspaces with a local pane above
 * purely remote ones, then by backend number. `paneSectionsOf` and `chipCounts` only filter it, so a refetch, a chip tap
 * or a keystroke never re-flattens, re-sorts or re-groups the panes.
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
    const pane: IndexedPane = { item, host: paneHost(item.agent), backend: paneBackend(item.agent, item.workspace), bucket: bucketOf(item.agent) };
    const own = byWorkspace.get(item.workspace.id);
    if (own) own.push(pane);
    else byWorkspace.set(item.workspace.id, [pane]);
  }
  const indexed = workspaces.map((workspace): IndexedWorkspace => ({
    workspace: {
      id: workspace.workspaceId,
      number: workspace.number,
      label: workspace.label,
      cwd: workspace.cwd,
      ...(workspace.backend ? { backend: workspace.backend } : {}),
    },
    panes: byWorkspace.get(workspace.workspaceId) ?? [],
    remoteMachines: workspaceMachines(workspace),
    hosts: workspaceHosts(workspace),
    backends: workspaceBackends(workspace),
    isEmpty: workspace.tabs.every((tab) => tab.agents.length === 0),
  }));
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

/**
 * One section per workspace, in the index's order, holding the panes that pass the status filter, host filter, backend
 * filter, and search. With the `all` filter and no search every matching empty workspace is still listed (so it can still
 * offer "+"), and a workspace whose matching panes are all plain terminals lists those; otherwise a workspace with nothing
 * to show is left out.
 */
export function paneSectionsOf(
  index: OverviewIndex,
  filter: PaneFilter,
  query: string,
  hostFilter: HostFilter = "all",
  backendFilter: BackendFilter = "all",
): PaneSection[] {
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
): PaneSection[] {
  return paneSectionsOf(indexOverview(workspaces), filter, query, hostFilter, backendFilter);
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
