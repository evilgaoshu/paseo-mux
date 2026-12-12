import type { OverviewWorkspace } from "../shared/rpc.js";
import { remoteHostOf } from "./helpers.js";
import { filterCounts, flattenOverview } from "./view.js";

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
