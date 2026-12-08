import { posixSingleQuote } from "../backend/shell-quote.js";

export const TMUX_ID_PREFIX = "tmux:";
const TMUX_WORKSPACE_PREFIX = "tmux:ws:";
const TMUX_TAB_PREFIX = "tmux:tab:";

const RAW_PANE_RE = /^%\d+$/;
const RAW_WORKSPACE_RE = /^\$\d+$/;
const RAW_TAB_RE = /^@\d+$/;
const SAFE_SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** True when `id` belongs to the tmux backend (`tmux:...`). */
export function isTmuxId(id: string): boolean {
  return typeof id === "string" && id.startsWith(TMUX_ID_PREFIX);
}

/** Convert a raw tmux pane ID (`%3`) to its namespaced backend ID (`tmux:%3`). */
export function toTmuxPaneId(paneId: string): string {
  if (paneId.startsWith(TMUX_ID_PREFIX)) return paneId;
  return `${TMUX_ID_PREFIX}${paneId}`;
}

/** Extract and validate a raw tmux pane ID (`%3`) from a namespaced (`tmux:%3`) or raw ID. */
export function parseTmuxPaneId(terminalId: string): string | null {
  if (typeof terminalId !== "string") return null;
  const raw = terminalId.startsWith(TMUX_ID_PREFIX) ? terminalId.slice(TMUX_ID_PREFIX.length) : terminalId;
  return RAW_PANE_RE.test(raw) ? raw : null;
}

/** Convert a raw tmux session ID (`$0`) to its namespaced workspace ID (`tmux:ws:$0`). */
export function toTmuxWorkspaceId(sessionId: string): string {
  if (sessionId.startsWith(TMUX_WORKSPACE_PREFIX)) return sessionId;
  return `${TMUX_WORKSPACE_PREFIX}${sessionId}`;
}

/** Extract a raw tmux session ID (`$0`) or safe session name from a namespaced workspace ID. */
export function parseTmuxWorkspaceId(workspaceId: string): string | null {
  if (typeof workspaceId !== "string") return null;
  const raw = workspaceId.startsWith(TMUX_WORKSPACE_PREFIX)
    ? workspaceId.slice(TMUX_WORKSPACE_PREFIX.length)
    : workspaceId.startsWith(TMUX_ID_PREFIX)
      ? workspaceId.slice(TMUX_ID_PREFIX.length)
      : workspaceId;
  if (RAW_WORKSPACE_RE.test(raw) || SAFE_SESSION_NAME_RE.test(raw)) return raw;
  return null;
}

/** Convert a raw tmux window ID (`@0`) to its namespaced tab ID (`tmux:tab:@0`). */
export function toTmuxTabId(windowId: string): string {
  if (windowId.startsWith(TMUX_TAB_PREFIX)) return windowId;
  return `${TMUX_TAB_PREFIX}${windowId}`;
}

/** Extract and validate a raw tmux window ID (`@0`) from a namespaced tab ID. */
export function parseTmuxTabId(tabId: string): string | null {
  if (typeof tabId !== "string") return null;
  const raw = tabId.startsWith(TMUX_TAB_PREFIX)
    ? tabId.slice(TMUX_TAB_PREFIX.length)
    : tabId.startsWith(TMUX_ID_PREFIX)
      ? tabId.slice(TMUX_ID_PREFIX.length)
      : tabId;
  return RAW_TAB_RE.test(raw) ? raw : null;
}

/** Map a validated tmux pane ID (`%3`) to a filesystem-safe filename stem (`pane-3`). */
export function sanitizePaneFilename(rawPaneId: string): string | null {
  const parsed = parseTmuxPaneId(rawPaneId);
  if (!parsed) return null;
  return `pane-${parsed.slice(1)}`;
}

/** POSIX single-quote helper for safe display or shell command assembly. */
export const posixQuote = posixSingleQuote;

/**
 * Build safe `tmux` argv (no shell interpolation) to attach to the session and focus the target pane.
 * Throws if `terminalId` is not a valid tmux pane ID (`tmux:%N` or `%N`).
 */
export function tmuxAttachArgs(
  terminalId: string,
  pane?: { workspaceId?: string; tabId?: string; sessionName?: string },
): string[] {
  const rawPane = parseTmuxPaneId(terminalId);
  if (!rawPane) {
    throw new Error(`Invalid tmux pane id: ${terminalId}`);
  }
  const rawWorkspace = pane?.workspaceId ? parseTmuxWorkspaceId(pane.workspaceId) : null;
  const safeSessionName =
    pane?.sessionName && SAFE_SESSION_NAME_RE.test(pane.sessionName) ? pane.sessionName : null;
  const sessionTarget = rawWorkspace ?? safeSessionName ?? rawPane;
  const rawTab = pane?.tabId ? parseTmuxTabId(pane.tabId) : null;

  const args: string[] = ["attach-session", "-t", sessionTarget];
  if (rawTab) {
    args.push(";", "select-window", "-t", rawTab);
  }
  args.push(";", "select-pane", "-t", rawPane);
  return args;
}

/** Human-readable, shell-safe `tmux` attach command string for notices and copyable UI hints. */
export function tmuxAttachCommand(
  terminalId: string,
  pane?: { workspaceId?: string; tabId?: string; sessionName?: string },
): string {
  const args = tmuxAttachArgs(terminalId, pane);
  return [
    "tmux",
    ...args.map((arg) => (arg === ";" ? "\\;" : /^[A-Za-z0-9._:/-]+$/.test(arg) ? arg : posixQuote(arg))),
  ].join(" ");
}
