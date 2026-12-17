import { realpath as defaultRealpath } from "node:fs/promises";
import { normalize, sep } from "node:path";
import { isShellPs1Title } from "../../shared/labels.js";
import { sleep as defaultSleep } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import type { ClosePaneOptions } from "../backend/pane-backend.js";
import { BackendError, isAbortedOrRetiredError, type RequestOptions } from "../backend/types.js";
import type { PaneListResult, TabCreatedResult, TabListResult, WorkspaceCreatedResult, WorkspaceListResult } from "../backend/protocol.js";
import { rollupStatus } from "../backend/shell-quote.js";
import { parseTmuxPaneId, parseTmuxTabId, parseTmuxWorkspaceId, toTmuxPaneId, toTmuxTabId, toTmuxWorkspaceId } from "./ids.js";
import { isNoServerError, safeRawListPanes, safeRawListSessions, safeRawListWindows, TMUX_FIELD_SEP, type TmuxExecFn } from "./exec.js";
import type { TmuxPaneProcesses } from "./pane-process.js";
import type { TmuxSnapshotStore } from "./snapshot.js";

export const DEFAULT_SESSION_NAME = "paseo";
export const DEFAULT_TMUX_CWD_SETTLE_TIMEOUT_MS = 1_000;
export const DEFAULT_TMUX_CWD_POLL_INTERVAL_MS = 40;

function normalizePath(path: string): string {
  const normalized = normalize(path);
  return normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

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
  processes?: TmuxPaneProcesses;
  scope?: DisposeScope;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  realpath?: (path: string) => Promise<string>;
  cwdSettleTimeoutMs?: number;
  cwdPollIntervalMs?: number;
}

/** Workspaces (tmux sessions), tabs (windows) and the pane list: listing, creating and closing them. */
export class TmuxLayout {
  private readonly execTmux: TmuxExecFn;
  private readonly snapshots: TmuxSnapshotStore;
  private readonly processes?: TmuxPaneProcesses;
  private readonly scope?: DisposeScope;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly realpath: (path: string) => Promise<string>;
  private readonly cwdSettleTimeoutMs: number;
  private readonly cwdPollIntervalMs: number;

  constructor(deps: TmuxLayoutDeps) {
    this.execTmux = deps.execTmux;
    this.snapshots = deps.snapshots;
    this.processes = deps.processes;
    this.scope = deps.scope;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.realpath = deps.realpath ?? defaultRealpath;
    this.cwdSettleTimeoutMs = Math.max(0, deps.cwdSettleTimeoutMs ?? DEFAULT_TMUX_CWD_SETTLE_TIMEOUT_MS);
    this.cwdPollIntervalMs = Math.max(1, deps.cwdPollIntervalMs ?? DEFAULT_TMUX_CWD_POLL_INTERVAL_MS);
  }

  private abortError(fallbackMessage: string, signal?: AbortSignal): BackendError {
    if (this.scope) return this.scope.abortError(fallbackMessage, signal);
    return signal?.reason instanceof BackendError ? signal.reason : new BackendError("aborted", fallbackMessage);
  }

  /**
   * Observe the real working directory of a newly created pane via `#{pane_current_path}`.
   *
   * `#{session_path}` and `#{pane_start_path}` echo the requested `-c` path even when tmux's `chdir` failed and
   * silently fell back to `$HOME`, so they must never be returned as the observed cwd. Instead, if the initial
   * `-P` sample of `#{pane_current_path}` is empty or has not yet settled to `expectedCwd` (the Linux fork/chdir
   * race from #191), poll `display-message -p -t %N '#{pane_current_path}'` briefly until it matches
   * `expectedCwd` (realpath-normalized) or the settle window elapses, then return the last non-empty observed path.
   */
  private async observePaneCwd(
    rawPaneId: string,
    initialObserved: string | undefined,
    expectedCwd: string | undefined,
    options: RequestOptions,
  ): Promise<string | null> {
    let lastObserved = initialObserved && initialObserved.length > 0 ? initialObserved : null;
    const wanted = expectedCwd ? normalizePath(expectedCwd) : null;
    let wantedReal: Promise<string | null> | undefined;
    const realOf = async (path: string): Promise<string | null> => {
      try {
        return normalizePath(await this.realpath(path));
      } catch {
        return null;
      }
    };
    const matchesWanted = async (observed: string): Promise<boolean> => {
      if (!wanted) return true;
      if (normalizePath(observed) === wanted) return true;
      wantedReal ??= realOf(expectedCwd!);
      const [obsReal, expReal] = await Promise.all([realOf(observed), wantedReal]);
      return obsReal !== null && expReal !== null && obsReal === expReal;
    };

    if (lastObserved && (await matchesWanted(lastObserved))) {
      return lastObserved;
    }

    const deadline = this.now() + this.cwdSettleTimeoutMs;
    const maxPolls = Math.max(1, Math.ceil(this.cwdSettleTimeoutMs / this.cwdPollIntervalMs)) + 1;
    for (let poll = 0; poll < maxPolls; poll++) {
      const remaining = deadline - this.now();
      if (poll > 0 && remaining <= 0) break;
      if (poll > 0) {
        await this.sleep(Math.min(this.cwdPollIntervalMs, remaining), options.signal);
      }
      if (this.scope?.disposed || options.signal?.aborted) {
        throw this.abortError("tmux command aborted", options.signal);
      }
      let observed: string;
      try {
        const { stdout } = await this.execTmux(["display-message", "-p", "-t", rawPaneId, "#{pane_current_path}"], {
          signal: options.signal,
        });
        observed = stdout.replace(/\r?\n$/, "");
      } catch (error) {
        if (isAbortedOrRetiredError(error) || this.scope?.disposed || options.signal?.aborted) {
          throw isAbortedOrRetiredError(error) ? error : this.abortError("tmux command aborted", options.signal);
        }
        break;
      }
      if (observed.length > 0) {
        lastObserved = observed;
        if (await matchesWanted(observed)) {
          return observed;
        }
      }
    }
    return lastObserved;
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
        const cwd = await this.observePaneCwd(rawPaneId, reportedCwd, params.cwd || sessionPath || undefined, options);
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
    const cwd = await this.observePaneCwd(rawPaneId, reportedCwd, params.cwd || sessionPath || undefined, options);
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

  async listPanes(options: RequestOptions = {}, fresh = false, paneId?: string): Promise<PaneListResult> {
    if (paneId !== undefined) {
      const rawPaneId = parseTmuxPaneId(paneId);
      if (!rawPaneId) return { type: "pane_list", panes: [] };
      const rawPanes = await safeRawListPanes(this.execTmux, options);
      const raw = rawPanes.find((p) => p.id === rawPaneId);
      if (!raw) return { type: "pane_list", panes: [] };
      const nsPaneId = toTmuxPaneId(raw.id);
      const rawTitle = raw.title || null;
      const cleanPaneTitle = rawTitle && !isShellPs1Title(rawTitle) ? rawTitle : null;
      return {
        type: "pane_list",
        panes: [
          {
            pane_id: nsPaneId,
            terminal_id: nsPaneId,
            workspace_id: toTmuxWorkspaceId(raw.sessionId),
            tab_id: toTmuxTabId(raw.windowId),
            focused: raw.active,
            cwd: raw.cwd,
            foreground_cwd: raw.cwd,
            restore_error: null,
            label: cleanPaneTitle,
            agent: null,
            title: cleanPaneTitle,
            terminal_title: rawTitle,
            terminal_title_stripped: rawTitle,
            display_agent: null,
            agent_status: "unknown",
            state_labels: {},
            tokens: {},
            agent_session: null,
            scroll: null,
            revision: 1,
          },
        ],
      };
    }
    const { panes } = await this.snapshots.snapshotState(options, fresh);
    return { type: "pane_list", panes };
  }

  async closePane(paneId: string, options: ClosePaneOptions = {}): Promise<{ type: "ok" }> {
    const rawPaneId = parseTmuxPaneId(paneId);
    if (!rawPaneId) throw new BackendError("invalid_params", `Invalid tmux pane_id: ${paneId}`);
    if (options.expectedPid !== undefined) {
      if (!Number.isSafeInteger(options.expectedPid) || options.expectedPid <= 0) {
        throw new BackendError("invalid_params", `Invalid expected_pid: ${String(options.expectedPid)}`);
      }
      if (!this.processes) {
        throw new BackendError("unavailable", `Could not verify the foreground process for tmux pane ${paneId}`);
      }
      const proc = await this.processes.getProcessInfo(paneId, options);
      if (proc.foreground_unknown) {
        throw new BackendError("unavailable", `Could not verify the foreground process for tmux pane ${paneId}`);
      }
      if (proc.foreground_process_group_id !== options.expectedPid) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
    }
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
