/** Pure workspace, project, tab, pane, plain-terminal, and folder/path formatting helpers. */

const RAW_HASH_ID_RE = /^(?:sp|tb|hc:(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?(?:ws:sp|tab:))[0-9a-f]{12,}$/i;

/**
 * The workspace as the backend names it; its number when it has no human name (or only a raw hash id). A bare number
 * is an automatic name (tmux's sessions `0`, `1`…), so it reads `workspace 0`, not a lone `0`.
 */
export function workspaceText(workspace: { number: number; label: string }): string {
  const label = workspace.label.trim();
  if (!label || RAW_HASH_ID_RE.test(label)) return `workspace ${workspace.number}`;
  return /^\d+$/.test(label) ? `workspace ${label}` : label;
}

/**
 * True when `label` is a human-chosen workspace name rather than empty, `"default"` (case-insensitive),
 * an automatic bare number (`"0"`, `"1"`), or a raw backend hash id.
 */
export function isMeaningfulWorkspaceLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === "default") return false;
  if (/^\d+$/.test(trimmed)) return false;
  if (RAW_HASH_ID_RE.test(trimmed)) return false;
  return true;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:$/;

/**
 * Derive a repository/project name from a working directory path:
 * - normalizes both `/` and `\` and strips trailing slashes;
 * - if a `.worktrees` segment is present (e.g. `/repo/paseo-mux/.worktrees/fix-x/...`), extracts the parent repo directory name (`paseo-mux`);
 * - otherwise uses the final path segment;
 * - returns null for empty paths, filesystem roots (`/` or `C:\`), `.`/`..`, or raw backend hash ids.
 */
export function projectNameFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const worktreesIndex = parts.findIndex((segment) => segment.toLowerCase() === ".worktrees");
  const candidate = worktreesIndex === -1 ? parts[parts.length - 1] : worktreesIndex > 0 ? parts[worktreesIndex - 1] : null;
  if (!candidate) return null;
  if (WINDOWS_DRIVE_RE.test(candidate) || candidate === "." || candidate === ".." || RAW_HASH_ID_RE.test(candidate)) {
    return null;
  }
  return candidate;
}

export interface DerivedProject {
  /** Normalized merge key distinguishing named projects (`named:…`) from generic fallbacks (`fallback:…`). */
  key: string;
  /** Human-readable project name displayed in section headers and row project tags. */
  name: string;
  /** True when no explicit workspace label or usable cwd was available, so the group sorts last. */
  isFallback: boolean;
}

/**
 * Derive a pane's (or workspace's) project identity for dynamic Project grouping:
 * 1. Meaningful explicit `workspace.label` wins directly (so multiple workspaces named e.g. `paseo-mux` merge).
 * 2. Otherwise derive from `agentCwd` (falling back to `workspace.cwd`), normalizing `.worktrees` paths.
 * 3. Otherwise fall back to `workspaceText(workspace)` marked `isFallback: true`.
 */
export function deriveProject(
  workspace: { number: number; label: string; cwd?: string | null },
  agentCwd?: string | null,
): DerivedProject {
  const trimmed = workspace.label.trim();
  if (isMeaningfulWorkspaceLabel(trimmed)) {
    return { key: `named:${trimmed.toLowerCase()}`, name: trimmed, isFallback: false };
  }
  const fromPath = projectNameFromPath(agentCwd) ?? projectNameFromPath(workspace.cwd);
  if (fromPath) {
    return { key: `named:${fromPath.toLowerCase()}`, name: fromPath, isFallback: false };
  }
  const fallback = workspaceText(workspace);
  return { key: `fallback:${fallback.toLowerCase()}`, name: fallback, isFallback: true };
}

/** The tab as the backend names it. Auto numeric names and raw hash ids render as `tab N`. */
export function tabText(tab: { number: number; label: string }): string {
  const label = tab.label.trim();
  return !label || label === String(tab.number) || RAW_HASH_ID_RE.test(label) ? `tab ${tab.number}` : label;
}

/**
 * The pane's own name when the backend user set one. Without one, a pane is told apart by its number (`pane 2`) only when its
 * tab holds more than one pane, because only then are two rows otherwise indistinguishable.
 */
export function paneText(agent: { paneLabel: string | null; paneNumber: number | null }, tabPanes: number): string {
  const label = agent.paneLabel?.trim();
  if (label) return label;
  return tabPanes > 1 && agent.paneNumber !== null ? `pane ${agent.paneNumber}` : "";
}

/** What a pane with no agent is doing, in the backend's terms: `Shell`, or the program in the foreground. */
export function plainState(agent: { isShell: boolean; program: string | null }): string {
  return agent.isShell ? "Shell" : agent.program ?? "Terminal";
}

/**
 * What a plain row shows next to its `$` glyph. When the pane's name is just the program (`vim`, `zsh`) the name is
 * the title and the state word is dropped, so the row reads "$ vim", not "$ vim vim" or "$ Shell zsh".
 */
export function plainRowTitle(agent: { isShell: boolean; program: string | null }, label: string): { state: string; name: string | null } {
  const state = plainState(agent);
  const same = (a: string | null) => a !== null && a.trim().toLowerCase() === label.trim().toLowerCase();
  if (same(agent.program) || same(state)) return { state: agent.program ?? state, name: null };
  return { state, name: label };
}

/** The last two segments of a path with a leading ellipsis, so a long absolute folder stays useful in a narrow line. */
export function shortPath(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}

/** Shortens `/Users/<name>/…` or `/home/<name>/…` to `~/…` for compact UI hints. */
export function compactHomePath(fullPath: string | undefined): string | null {
  if (!fullPath) return null;
  return fullPath.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

/** Returns an error for an unusable folder path, else null. The server validates authoritatively (and expands a leading `~`). */
export function validateFolder(path: string): string | null {
  return path.trim() ? null : "Enter a folder path";
}

/** The value a picked suggestion puts in the field: the path plus "/" so the user can keep drilling down. */
export function folderFieldValue(path: string): string {
  return path.endsWith("/") ? path : `${path}/`;
}

/** True when the daemon must expand the text (`~`, `~/x`) before it can be used as an absolute path. */
export function needsHomeExpansion(folder: string): boolean {
  const trimmed = folder.trim();
  return trimmed === "~" || trimmed.startsWith("~/");
}

export const FOLDER_SOURCE_LABELS = { backend: "Terminal", paseo: "Paseo", filesystem: "" } as const;
export const FOLDER_SUGGEST_DEBOUNCE_MS = 150;
export const folderSuggestKey = (query: string) => ["mux", "folders", query] as const;
