import { BackendError, type RequestOptions } from "../backend/types.js";
import type { PaneListResult, TabCreatedResult, TabListResult, WorkspaceCreatedResult, WorkspaceListResult } from "../backend/protocol.js";
import { rollupStatus } from "../backend/shell-quote.js";
import { parseTmuxPaneId, parseTmuxTabId, parseTmuxWorkspaceId, toTmuxPaneId, toTmuxTabId, toTmuxWorkspaceId } from "./ids.js";
import { isNoServerError, safeRawListSessions, safeRawListWindows, TMUX_FIELD_SEP, type TmuxExecFn } from "./exec.js";
import type { TmuxSnapshotStore } from "./snapshot.js";

export const DEFAULT_SESSION_NAME = "paseo";

export function sanitizeSessionLabel(label: string | undefined): string {
  const cleaned = (label ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || DEFAULT_SESSION_NAME;
}

export interface TmuxLayoutDeps {
  execTmux: TmuxExecFn;
  snapshots: TmuxSnapshotStore;
}

/** Workspaces (tmux sessions), tabs (windows) and the pane list: listing, creating and closing them. */
export class TmuxLayout {
  private readonly execTmux: TmuxExecFn;
  private readonly snapshots: TmuxSnapshotStore;

  constructor(deps: TmuxLayoutDeps) {
    this.execTmux = deps.execTmux;
    this.snapshots = deps.snapshots;
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const [sessions, windows, { panes }] = await Promise.all([
      safeRawListSessions(this.execTmux, options),
      safeRawListWindows(this.execTmux, options),
      this.snapshots.snapshotState(options),
    ]);
    const workspaces = sessions.map((session, idx) => {
      const wsId = toTmuxWorkspaceId(session.id);
      const wsWindows = windows.filter((w) => w.sessionId === session.id);
      const wsPanes = panes.filter((p) => p.workspace_id === wsId);
      const activeWin = wsWindows.find((w) => w.active);
      return {
        workspace_id: wsId,
        number: idx + 1,
        label: session.name,
        focused: session.attached,
        pane_count: wsPanes.length,
        tab_count: wsWindows.length || session.windows,
        active_tab_id: activeWin ? toTmuxTabId(activeWin.id) : null,
        agent_status: rollupStatus(wsPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "workspace_list", workspaces };
  }

  async createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    const baseName = sanitizeSessionLabel(params.label);
    const fmt = [
      "#{session_id}",
      "#{window_id}",
      "#{pane_id}",
      "#{pane_current_path}",
      "#{session_path}",
    ].join(TMUX_FIELD_SEP);

    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      const sessionName = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
      const args = ["new-session", "-d", "-P", "-F", fmt, "-s", sessionName];
      if (params.cwd) args.push("-c", params.cwd);
      try {
        const { stdout } = await this.execTmux(args, { signal: options.signal });
        const [sessionId, windowId, rawPaneId, reportedCwd, sessionPath] = stdout.replace(/\r?\n$/, "").split(TMUX_FIELD_SEP);
        if (!sessionId || !windowId || !rawPaneId) {
          throw new BackendError("tmux_error", `Unexpected tmux new-session output: ${stdout.trim()}`);
        }
        const workspaceId = toTmuxWorkspaceId(sessionId);
        const tabId = toTmuxTabId(windowId);
        const paneId = toTmuxPaneId(rawPaneId);
        // `pane_current_path` in `-P` output can be sampled before the newly forked pane shell completes `chdir`,
        // returning the tmux server's own cwd (or empty). Prefer `session_path`, which tmux sets synchronously on
        // the new session, while falling back to `reportedCwd` for 4-field outputs and fallback stubs.
        const cwd = sessionPath || reportedCwd || params.cwd || null;
        this.snapshots.invalidate();
        return {
          type: "workspace_created",
          workspace: { workspace_id: workspaceId },
          tab: { tab_id: tabId },
          root_pane: {
            pane_id: paneId,
            terminal_id: paneId,
            workspace_id: workspaceId,
            tab_id: tabId,
            cwd,
            foreground_cwd: cwd,
          },
        };
      } catch (error) {
        lastError = error;
        const text = `${(error as { stderr?: string })?.stderr ?? ""} ${(error as Error)?.message ?? ""}`.toLowerCase();
        if (text.includes("duplicate session")) continue;
        throw error;
      }
    }
    throw new BackendError(
      "workspace_create_failed",
      `Could not create tmux session: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  async closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const raw = parseTmuxWorkspaceId(workspaceId);
    if (!raw) throw new BackendError("invalid_params", `Invalid tmux workspace_id: ${workspaceId}`);
    try {
      await this.execTmux(["kill-session", "-t", raw], { signal: options.signal });
      this.snapshots.invalidate();
      return { type: "ok" };
    } catch (error) {
      if (isNoServerError(error)) throw new BackendError("not_found", `tmux workspace not found: ${workspaceId}`);
      throw error;
    }
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const [windows, { panes }] = await Promise.all([
      safeRawListWindows(this.execTmux, options),
      this.snapshots.snapshotState(options),
    ]);
    const tabs = windows.map((win) => {
      const tabId = toTmuxTabId(win.id);
      const wsId = toTmuxWorkspaceId(win.sessionId);
      const tabPanes = panes.filter((p) => p.tab_id === tabId);
      return {
        tab_id: tabId,
        workspace_id: wsId,
        number: win.index,
        label: win.name,
        focused: win.active,
        pane_count: tabPanes.length || win.panes,
        agent_status: rollupStatus(tabPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "tab_list", tabs };
  }

  async createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    let rawSession = params.workspaceId ? parseTmuxWorkspaceId(params.workspaceId) : null;
    if (params.workspaceId && !rawSession) {
      throw new BackendError("invalid_params", `Invalid tmux workspace_id: ${params.workspaceId}`);
    }
    if (!rawSession) {
      const sessions = await safeRawListSessions(this.execTmux, options);
      if (sessions.length === 0) {
        const created = await this.createWorkspace({ cwd: params.cwd, label: DEFAULT_SESSION_NAME }, options);
        return {
          type: "tab_created",
          tab: { tab_id: created.tab.tab_id, workspace_id: created.workspace.workspace_id },
          root_pane: created.root_pane,
        };
      }
      rawSession = sessions[0]!.id;
    }

    const fmt = ["#{session_id}", "#{window_id}", "#{pane_id}", "#{pane_current_path}", "#{session_path}"].join(TMUX_FIELD_SEP);
    // Without -c, tmux roots the window in the *calling client's* cwd (the Paseo daemon's), not the session's:
    // default to the session's start directory so a new tab opens in its workspace.
    const args = ["new-window", "-d", "-P", "-F", fmt, "-t", rawSession, "-c", params.cwd || "#{session_path}"];
    if (params.label?.trim()) args.push("-n", sanitizeSessionLabel(params.label));

    const { stdout } = await this.execTmux(args, { signal: options.signal });
    const [sessionId, windowId, rawPaneId, reportedCwd, sessionPath] = stdout.replace(/\r?\n$/, "").split(TMUX_FIELD_SEP);
    if (!sessionId || !windowId || !rawPaneId) {
      throw new BackendError("tmux_error", `Unexpected tmux new-window output: ${stdout.trim()}`);
    }
    const workspaceId = toTmuxWorkspaceId(sessionId);
    const tabId = toTmuxTabId(windowId);
    const paneId = toTmuxPaneId(rawPaneId);
    // `pane_current_path` is read before the new shell has changed directory, so it reports tmux's own cwd (or
    // nothing): the start directory just passed with -c is the truth.
    const cwd = params.cwd || sessionPath || reportedCwd || null;
    this.snapshots.invalidate();
    return {
      type: "tab_created",
      tab: { tab_id: tabId, workspace_id: workspaceId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: workspaceId,
        tab_id: tabId,
        cwd,
        foreground_cwd: cwd,
      },
    };
  }

  async closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const raw = parseTmuxTabId(tabId);
    if (!raw) throw new BackendError("invalid_params", `Invalid tmux tab_id: ${tabId}`);
    try {
      await this.execTmux(["kill-window", "-t", raw], { signal: options.signal });
      this.snapshots.invalidate();
      return { type: "ok" };
    } catch (error) {
      if (isNoServerError(error)) throw new BackendError("not_found", `tmux tab not found: ${tabId}`);
      throw error;
    }
  }

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.snapshots.snapshotState(options);
    return { type: "pane_list", panes };
  }

  async closePane(paneId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const rawPaneId = parseTmuxPaneId(paneId);
    if (!rawPaneId) throw new BackendError("invalid_params", `Invalid tmux pane_id: ${paneId}`);
    try {
      await this.execTmux(["kill-pane", "-t", rawPaneId], { signal: options.signal });
      this.snapshots.invalidate();
      return { type: "ok" };
    } catch (error) {
      if (isNoServerError(error)) throw new BackendError("not_found", `tmux pane not found: ${paneId}`);
      throw error;
    }
  }
}
