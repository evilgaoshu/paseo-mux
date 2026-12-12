import type { OverviewWorkspace } from "../shared/rpc.js";
import { remoteHostOf } from "./helpers.js";
import { bucketOf, filterCounts, flattenOverview } from "./view.js";

/** Pure attention count helpers for sidebar & workspace row badges (zero RN dependencies). */

export interface AttentionCounts {
  readonly blocked: number;
  readonly finished: number;
}

const ZERO_COUNTS: AttentionCounts = { blocked: 0, finished: 0 };

/**
 * Global attention counts across all Mux workspaces, computed directly via `filterCounts(flattenOverview(...))`
 * so the sidebar badge is guaranteed to match the Mux overview's counts.
 */
export function overviewAttentionCounts(workspaces: readonly OverviewWorkspace[]): AttentionCounts {
  const counts = filterCounts(flattenOverview(workspaces));
  return { blocked: counts.blocked, finished: counts.finished };
}

/**
 * Normalizes a filesystem directory path for prefix comparisons:
 * trims whitespace, converts `\` to `/`, and strips trailing slashes while preserving `/` and Windows drive roots (`C:/`).
 */
export function normalizeDirPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  const slashed = trimmed.replace(/\\/g, "/");
  if (/^\/+$/.test(slashed)) return "/";
  if (/^[a-zA-Z]:\/+$/.test(slashed)) return `${slashed.slice(0, 2)}/`;
  return slashed.replace(/\/+$/, "");
}

/**
 * Returns true when `paneDir` is equal to `wsDir` or is a subdirectory of `wsDir` that does not cross a
 * `.worktrees` path segment below `wsDir` (so worktree checkouts never bleed into their parent repo workspace,
 * while a workspace whose own directory is inside `.worktrees/<name>` still matches its own subdirectories).
 */
function dirMatchesWorkspace(paneDir: string, wsDir: string): boolean {
  if (paneDir === wsDir) return true;
  const prefix = wsDir.endsWith("/") ? wsDir : `${wsDir}/`;
  if (!paneDir.startsWith(prefix)) return false;
  const remainder = paneDir.slice(prefix.length);
  if (!remainder) return true;
  return !remainder.split("/").some((segment) => segment.toLowerCase() === ".worktrees");
}

/**
 * Computes `{ blocked, finished }` for LOCAL Mux panes belonging to `workspaceDirectory`.
 *
 * - Remote panes (`remoteHostOf(terminalId) !== null`) are always excluded, even if their cwd matches.
 * - When `allWorkspaceDirectories` is provided, uses longest-prefix matching across all normalized workspace
 *   directories (without crossing `.worktrees`) so every local pane belongs to at most one Paseo workspace.
 * - When `allWorkspaceDirectories` is omitted, matches exact normalized path or non-`.worktrees` subdirectories
 *   of `workspaceDirectory`.
 * - Counts are computed via `filterCounts` so they strictly follow the same `bucketOf` rules as the overview.
 */
export function workspaceAttentionCounts(
  workspaces: readonly OverviewWorkspace[],
  workspaceDirectory: string | null | undefined,
  allWorkspaceDirectories?: readonly string[],
): AttentionCounts {
  const targetDir = normalizeDirPath(workspaceDirectory);
  if (!targetDir) return ZERO_COUNTS;

  let candidates: string[] | null = null;
  if (allWorkspaceDirectories !== undefined) {
    const unique = new Set<string>();
    for (const raw of allWorkspaceDirectories) {
      const normalized = normalizeDirPath(raw);
      if (normalized) unique.add(normalized);
    }
    unique.add(targetDir);
    candidates = [...unique];
  }

  const matched = flattenOverview(workspaces).filter((item) => {
    if (remoteHostOf(item.agent.terminalId) !== null) return false;
    const paneDir = normalizeDirPath(item.agent.cwd ?? item.workspace.cwd);
    if (!paneDir) return false;
    if (!candidates) {
      return dirMatchesWorkspace(paneDir, targetDir);
    }
    let best: string | null = null;
    for (const candidate of candidates) {
      if (!dirMatchesWorkspace(paneDir, candidate)) continue;
      if (best === null || candidate.length > best.length) {
        best = candidate;
      }
    }
    return best === targetDir;
  });

  if (matched.length === 0) return ZERO_COUNTS;
  const counts = filterCounts(matched);
  return { blocked: counts.blocked, finished: counts.finished };
}

const EMPTY_COUNTS_MAP: ReadonlyMap<string, AttentionCounts> = new Map();

/**
 * Computes `{ blocked, finished }` for every directory in `allWorkspaceDirectories` in a single pass over
 * `workspaces`, with exact parity to `workspaceAttentionCounts` (longest-prefix matching, `.worktrees`
 * isolation, remote pane exclusion, and `bucketOf` rules).
 */
export function workspaceAttentionCountsByDirectory(
  workspaces: readonly OverviewWorkspace[],
  allWorkspaceDirectories: readonly string[],
): ReadonlyMap<string, AttentionCounts> {
  const unique = new Set<string>();
  for (const raw of allWorkspaceDirectories) {
    const normalized = normalizeDirPath(raw);
    if (normalized) unique.add(normalized);
  }
  if (unique.size === 0 || workspaces.length === 0) return EMPTY_COUNTS_MAP;
  const candidates = [...unique];

  const counts = new Map<string, { blocked: number; finished: number }>();
  for (const workspace of workspaces) {
    for (const tab of workspace.tabs) {
      for (const agent of tab.agents) {
        const bucket = bucketOf(agent);
        if (bucket !== "blocked" && bucket !== "finished") continue;
        if (remoteHostOf(agent.terminalId) !== null) continue;
        const paneDir = normalizeDirPath(agent.cwd ?? workspace.cwd);
        if (!paneDir) continue;
        let best: string | null = null;
        for (const candidate of candidates) {
          if (!dirMatchesWorkspace(paneDir, candidate)) continue;
          if (best === null || candidate.length > best.length) {
            best = candidate;
          }
        }
        if (best === null) continue;
        let entry = counts.get(best);
        if (!entry) {
          entry = { blocked: 0, finished: 0 };
          counts.set(best, entry);
        }
        if (bucket === "blocked") entry.blocked += 1;
        else entry.finished += 1;
      }
    }
  }
  return counts;
}

interface NormalizedDirListInfo {
  readonly key: string;
  readonly unique: readonly string[];
  readonly set: ReadonlySet<string>;
}

const normalizedDirListCache = new WeakMap<readonly string[], NormalizedDirListInfo>();
const snapshotAttentionCache = new WeakMap<
  readonly OverviewWorkspace[],
  Map<string, ReadonlyMap<string, AttentionCounts>>
>();

function getNormalizedDirInfo(allWorkspaceDirectories: readonly string[]): NormalizedDirListInfo {
  const cached = normalizedDirListCache.get(allWorkspaceDirectories);
  if (cached) return cached;
  const set = new Set<string>();
  for (const raw of allWorkspaceDirectories) {
    const normalized = normalizeDirPath(raw);
    if (normalized) set.add(normalized);
  }
  const unique = [...set].sort();
  const info: NormalizedDirListInfo = { key: unique.join("\0"), unique, set };
  normalizedDirListCache.set(allWorkspaceDirectories, info);
  return info;
}

/**
 * Shared per-overview-snapshot attention lookup for `MuxWorkspaceRowBadge`: aggregates every workspace in
 * `allWorkspaceDirectories` once per `(workspaces, normalizedDirectorySet)` snapshot and serves each row in O(1),
 * matching `workspaceAttentionCounts` identically (including fallback when `allWorkspaceDirectories` is omitted
 * or does not yet include `workspaceDirectory`).
 */
export function cachedWorkspaceAttentionCounts(
  workspaces: readonly OverviewWorkspace[],
  workspaceDirectory: string | null | undefined,
  allWorkspaceDirectories?: readonly string[],
): AttentionCounts {
  const targetDir = normalizeDirPath(workspaceDirectory);
  if (!targetDir || workspaces.length === 0) return ZERO_COUNTS;
  if (allWorkspaceDirectories === undefined) {
    return workspaceAttentionCounts(workspaces, targetDir);
  }
  const dirInfo = getNormalizedDirInfo(allWorkspaceDirectories);
  if (!dirInfo.set.has(targetDir)) {
    return workspaceAttentionCounts(workspaces, targetDir, dirInfo.unique);
  }
  let byDirKey = snapshotAttentionCache.get(workspaces);
  if (!byDirKey) {
    byDirKey = new Map();
    snapshotAttentionCache.set(workspaces, byDirKey);
  }
  let countsByDir = byDirKey.get(dirInfo.key);
  if (!countsByDir) {
    countsByDir = workspaceAttentionCountsByDirectory(workspaces, dirInfo.unique);
    byDirKey.set(dirInfo.key, countsByDir);
  }
  return countsByDir.get(targetDir) ?? ZERO_COUNTS;
}
