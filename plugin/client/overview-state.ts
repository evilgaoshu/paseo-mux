import type { BackendKind } from "../shared/rpc.js";
import {
  BACKEND_FILTERS,
  DEFAULT_OVERVIEW_SORT,
  defaultOverviewSort,
  defaultSortDirection,
  OVERVIEW_GROUP_OPTIONS,
  PANE_FILTERS,
  type BackendFilter,
  type HostFilter,
  type OverviewGroupBy,
  type OverviewSort,
  type PaneFilter,
  type SortDirection,
} from "./view.js";

/**
 * In-memory per-host persistence for Mux Overview controls (`filter`, `hostFilter`, `backendFilter`, `search`, `sort`,
 * `sortExplicit`, `idleExpanded`) across client navigation within the current session. Keyed by `hostId ?? "__default__"`.
 */
export interface OverviewPersistedState {
  filter: PaneFilter;
  hostFilter: HostFilter;
  backendFilter: BackendFilter;
  search: string;
  sort: OverviewSort;
  /** True once the user explicitly selected a sort/group option in this host's session; otherwise layout default applies. */
  sortExplicit?: boolean;
  /** Session-local expansion state for the Idle section under status grouping (collapsed by default). */
  idleExpanded?: boolean;
}

export const DEFAULT_OVERVIEW_STATE: OverviewPersistedState = Object.freeze({
  filter: "all",
  hostFilter: "all",
  backendFilter: "all",
  search: "",
  sort: Object.freeze({ ...DEFAULT_OVERVIEW_SORT }),
});

/** Resolve the active sort for `compact` vs wide layouts while respecting any explicit user choice in this session. */
export function effectiveOverviewSort(
  state: Pick<OverviewPersistedState, "sort" | "sortExplicit">,
  compact: boolean,
): OverviewSort {
  return state.sortExplicit ? state.sort : defaultOverviewSort(compact);
}

const DEFAULT_HOST_KEY = "__default__";
const VALID_FILTERS = new Set<string>(PANE_FILTERS.map((entry) => entry.id));
const VALID_GROUP_BY = new Set<string>(OVERVIEW_GROUP_OPTIONS.map((entry) => entry.id));
const VALID_BACKENDS = new Set<string>(BACKEND_FILTERS.map((entry) => entry.id));

const stateByHost = new Map<string, OverviewPersistedState>();

function hostKey(hostId?: string | null): string {
  return hostId ?? DEFAULT_HOST_KEY;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseValidSort(raw: unknown): OverviewSort | null {
  if (!isPlainRecord(raw)) return null;
  const rawBy = raw.by;
  if (typeof rawBy !== "string" || !VALID_GROUP_BY.has(rawBy)) {
    return null;
  }
  const by = rawBy as OverviewGroupBy;
  const rawDir = raw.dir;
  const dir: SortDirection = rawDir === "asc" || rawDir === "desc" ? rawDir : defaultSortDirection(by);
  return { by, dir };
}

/** Validate and normalize arbitrary input into a safe `OverviewPersistedState`. */
export function sanitizeOverviewState(raw: unknown): OverviewPersistedState {
  if (!isPlainRecord(raw)) {
    return { ...DEFAULT_OVERVIEW_STATE, sort: { ...DEFAULT_OVERVIEW_SORT } };
  }
  const filter: PaneFilter = typeof raw.filter === "string" && VALID_FILTERS.has(raw.filter) ? (raw.filter as PaneFilter) : "all";
  const hostFilter: HostFilter =
    typeof raw.hostFilter === "string" && raw.hostFilter.trim().length > 0 ? raw.hostFilter : "all";
  const backendFilter: BackendFilter =
    typeof raw.backendFilter === "string" && (raw.backendFilter === "all" || VALID_BACKENDS.has(raw.backendFilter))
      ? (raw.backendFilter as BackendFilter)
      : "all";
  const search = typeof raw.search === "string" ? raw.search : "";
  const validSort = parseValidSort(raw.sort);
  const sort = validSort ?? { ...DEFAULT_OVERVIEW_SORT };
  const sortExplicit = raw.sortExplicit === true && validSort !== null;
  const idleExpanded = raw.idleExpanded === true;
  return {
    filter,
    hostFilter,
    backendFilter,
    search,
    sort,
    ...(sortExplicit ? { sortExplicit: true } : {}),
    ...(idleExpanded ? { idleExpanded: true } : {}),
  };
}

/**
 * Reset `hostFilter` or `backendFilter` back to `"all"` when the previously selected host or backend is no longer
 * present in the latest overview. Returns the exact same object reference when nothing changes.
 */
export function reconcileOverviewState(
  state: OverviewPersistedState,
  hosts: readonly string[],
  backends: readonly BackendKind[],
): OverviewPersistedState {
  const nextHostFilter: HostFilter = state.hostFilter === "all" || hosts.includes(state.hostFilter) ? state.hostFilter : "all";
  const nextBackendFilter: BackendFilter =
    state.backendFilter === "all" || backends.includes(state.backendFilter) ? state.backendFilter : "all";
  if (nextHostFilter === state.hostFilter && nextBackendFilter === state.backendFilter) {
    return state;
  }
  return {
    ...state,
    hostFilter: nextHostFilter,
    backendFilter: nextBackendFilter,
  };
}

function sameState(a: OverviewPersistedState, b: OverviewPersistedState): boolean {
  return (
    a.filter === b.filter &&
    a.hostFilter === b.hostFilter &&
    a.backendFilter === b.backendFilter &&
    a.search === b.search &&
    a.sort.by === b.sort.by &&
    a.sort.dir === b.sort.dir &&
    Boolean(a.sortExplicit) === Boolean(b.sortExplicit) &&
    Boolean(a.idleExpanded) === Boolean(b.idleExpanded)
  );
}

/** Read the persisted overview state for `hostId` (or `DEFAULT_OVERVIEW_STATE` if unset). */
export function getOverviewState(hostId?: string | null): OverviewPersistedState {
  return stateByHost.get(hostKey(hostId)) ?? DEFAULT_OVERVIEW_STATE;
}

/** Merge `patch` into the persisted overview state for `hostId`, sanitizing the result. */
export function setOverviewState(
  hostId: string | null | undefined,
  patch: Partial<OverviewPersistedState>,
): OverviewPersistedState {
  const key = hostKey(hostId);
  const prev = stateByHost.get(key) ?? DEFAULT_OVERVIEW_STATE;
  const sortPatched = patch.sort !== undefined;
  const merged = {
    filter: patch.filter !== undefined ? patch.filter : prev.filter,
    hostFilter: patch.hostFilter !== undefined ? patch.hostFilter : prev.hostFilter,
    backendFilter: patch.backendFilter !== undefined ? patch.backendFilter : prev.backendFilter,
    search: patch.search !== undefined ? patch.search : prev.search,
    sort: sortPatched ? patch.sort : prev.sort,
    sortExplicit: patch.sortExplicit !== undefined ? patch.sortExplicit : sortPatched ? true : prev.sortExplicit,
    idleExpanded: patch.idleExpanded !== undefined ? patch.idleExpanded : prev.idleExpanded,
  };
  const next = sanitizeOverviewState(merged);
  if (sameState(prev, next)) return prev;
  const frozen: OverviewPersistedState = Object.freeze({ ...next, sort: Object.freeze({ ...next.sort }) });
  stateByHost.set(key, frozen);
  return frozen;
}

/** Clear persisted overview state for one host (`hostId`) or all hosts when omitted. */
export function resetOverviewState(hostId?: string | null): void {
  if (hostId === undefined) {
    stateByHost.clear();
    return;
  }
  stateByHost.delete(hostKey(hostId));
}
