import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BackendError, type AgentPromptParams, type BackendSubscription, type RequestOptions, type SubscriptionDescriptor } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  AgentStatus,
  IntegrationListResult,
  PaneInfo,
  PaneListResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { readAgyPidSessionId } from "../harness/agy/paths.js";
import { readClaudePidSessionId } from "../harness/claude/paths.js";
import { detectTmuxAgentKind, stripAnsi, TmuxStateTracker, type TmuxDetectedAgentKind } from "./detect.js";
import { listTmuxHookIntegrations, readTmuxSessionHook, type TmuxHookStoreOptions } from "./hooks.js";
import {
  isTmuxId,
  parseTmuxPaneId,
  parseTmuxTabId,
  parseTmuxWorkspaceId,
  posixQuote,
  TMUX_ID_PREFIX,
  tmuxAttachArgs,
  tmuxAttachCommand,
  toTmuxPaneId,
  toTmuxTabId,
  toTmuxWorkspaceId,
} from "./ids.js";
import { createTmuxObserver, DEFAULT_TMUX_POLL_MS, type TmuxObserverSnapshot } from "./observer.js";
import { createTmuxProcessInspector, type ProcessInspectDeps, type TmuxPaneSeed } from "./process.js";

export {
  isTmuxId,
  parseTmuxPaneId,
  parseTmuxTabId,
  parseTmuxWorkspaceId,
  TMUX_ID_PREFIX,
  tmuxAttachArgs,
  tmuxAttachCommand,
  toTmuxPaneId,
  toTmuxTabId,
  toTmuxWorkspaceId,
};

const execFileAsync = promisify(execFile);
const DEFAULT_TMUX_TIMEOUT_MS = 5000;
const DEFAULT_PROMPT_ENTER_DELAY_MS = 120;
/** Tab delimiter used in `tmux -F` format strings (`tmux` octal-escapes non-tab C0 control chars like `\x1f`). */
export const TMUX_FIELD_SEP = "\t";
const DEFAULT_SESSION_NAME = "paseo";

const AGENT_EXECUTABLE: Record<TmuxDetectedAgentKind, string> = {
  claude: "claude",
  codex: "codex",
  agy: "agy",
  pi: "pi",
};

const COMMAND_SHELLS = new Set([
  "bash",
  "zsh",
  "fish",
  "sh",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "nu",
  "pwsh",
  "xonsh",
  "elvish",
]);

export type TmuxExecFn = (
  args: readonly string[],
  options?: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface TmuxClientOptions {
  /** Path or name of the tmux executable (default `"tmux"`). */
  tmuxBin?: string;
  /** Injectable tmux command runner for deterministic offline tests. */
  execTmux?: TmuxExecFn;
  /** Injectable foreground process inspector for offline tests. */
  inspectProcess?: (seed: TmuxPaneSeed) => Promise<PaneProcessInfo>;
  /** Partial deps forwarded to the default Linux `/proc` / `ps` inspector. */
  processDeps?: Partial<ProcessInspectDeps>;
  /** Options for locating the tmux session hook state dir and agent config dirs. */
  hookStore?: TmuxHookStoreOptions;
  /** Delay between typing literal prompt text and pressing Enter (default 120ms). */
  promptEnterDelayMs?: number;
  /** Observer poll interval in ms (default 1500ms). */
  observerPollMs?: number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface TmuxStatusInfo {
  installed: boolean;
  running: boolean;
  version: string | null;
  sessions: number;
  diagnostic?: string;
}

interface RawTmuxSession {
  id: string;
  name: string;
  attached: boolean;
  windows: number;
}

interface RawTmuxWindow {
  id: string;
  sessionId: string;
  index: number;
  name: string;
  active: boolean;
  panes: number;
}

interface RawTmuxPane {
  id: string;
  sessionId: string;
  sessionName: string;
  windowId: string;
  windowName: string;
  index: number;
  active: boolean;
  cwd: string;
  pid: number;
  tty: string;
  command: string;
  title: string;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}

function isNoServerError(error: unknown): boolean {
  const err = error as { stderr?: string; message?: string; code?: unknown } | null;
  const text = `${err?.stderr ?? ""} ${err?.message ?? ""}`.toLowerCase();
  return (
    text.includes("no server running") ||
    text.includes("failed to connect to server") ||
    text.includes("error connecting to") ||
    text.includes("no such file or directory") ||
    text.includes("no sessions")
  );
}

function isEnoentBinaryError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | null;
  return err?.code === "ENOENT";
}

function sanitizeSessionLabel(label: string | undefined): string {
  const cleaned = (label ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || DEFAULT_SESSION_NAME;
}

function mapHerdrKeyToTmux(key: string): string {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  switch (lower) {
    case "esc":
    case "escape":
      return "Escape";
    case "enter":
    case "return":
      return "Enter";
    case "tab":
      return "Tab";
    case "shift+tab":
      return "BTab";
    case "space":
      return "Space";
    case "backspace":
      return "BSpace";
    case "delete":
    case "del":
      return "DC";
    case "up":
      return "Up";
    case "down":
      return "Down";
    case "left":
      return "Left";
    case "right":
      return "Right";
    case "home":
      return "Home";
    case "end":
      return "End";
    case "pageup":
    case "pgup":
      return "PPage";
    case "pagedown":
    case "pgdn":
      return "NPage";
    case "minus":
      return "-";
    case "plus":
      return "+";
  }
  const ctrlMatch = /^(?:ctrl|control)\+(.+)$/i.exec(trimmed);
  if (ctrlMatch) return `C-${ctrlMatch[1]}`;
  const altMatch = /^(?:alt|meta)\+(.+)$/i.exec(trimmed);
  if (altMatch) return `M-${altMatch[1]}`;
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

function rollupAgentStatus(statuses: readonly AgentStatus[]): AgentStatus {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("working")) return "working";
  if (statuses.includes("done")) return "done";
  if (statuses.includes("idle")) return "idle";
  return "unknown";
}

function isKnownAgentKind(kind: string): kind is TmuxDetectedAgentKind {
  return kind === "claude" || kind === "codex" || kind === "agy" || kind === "pi";
}

function isShellForeground(proc: PaneProcessInfo): boolean {
  const pgid = proc.foreground_process_group_id;
  if (!pgid) return false;
  const leader = proc.foreground_processes.find((p) => p.pid === pgid);
  if (!leader) return false;
  const base = leader.name.replace(/^.*\//, "").replace(/^-/, "");
  return COMMAND_SHELLS.has(base);
}

/**
 * Herdr-compatible client backed by local `tmux`.
 * Implements the exact JSON-RPC `request(method, params, options)` + `subscribe(...)` + typed
 * helper surface of `HerdrClient` so `CompositeBackend` can compose Herdr and tmux side by side.
 */
export class TmuxClient {
  private readonly execTmux: TmuxExecFn;
  private readonly inspectProcess: (seed: TmuxPaneSeed) => Promise<PaneProcessInfo>;
  private readonly hookStore: TmuxHookStoreOptions;
  private readonly promptEnterDelayMs: number;
  private readonly observerPollMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly tracker = new TmuxStateTracker();
  private bufferSeq = 0;

  constructor(options: TmuxClientOptions = {}) {
    const tmuxBin = options.tmuxBin ?? "tmux";
    this.execTmux =
      options.execTmux ??
      (async (args, execOpts) => {
        if (execOpts?.signal?.aborted) {
          throw new BackendError("aborted", "tmux request aborted");
        }
        try {
          const { stdout, stderr } = await execFileAsync(tmuxBin, [...args], {
            encoding: "utf8",
            timeout: execOpts?.timeoutMs ?? DEFAULT_TMUX_TIMEOUT_MS,
            signal: execOpts?.signal,
            maxBuffer: 4 * 1024 * 1024,
          });
          return { stdout: stdout ?? "", stderr: stderr ?? "" };
        } catch (error) {
          if (isAbortError(error)) throw new BackendError("aborted", "tmux request aborted");
          throw error;
        }
      });
    this.inspectProcess =
      options.inspectProcess ?? createTmuxProcessInspector(options.processDeps);
    this.hookStore = options.hookStore ?? {};
    this.promptEnterDelayMs = options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS;
    this.observerPollMs = options.observerPollMs ?? DEFAULT_TMUX_POLL_MS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Probe tmux installation and whether a tmux server currently has live sessions. */
  async tmuxStatus(options: RequestOptions = {}): Promise<TmuxStatusInfo> {
    let versionText: string;
    try {
      const { stdout } = await this.execTmux(["-V"], { signal: options.signal });
      versionText = stdout.trim();
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        diagnostic: isEnoentBinaryError(error)
          ? "tmux binary not found on PATH"
          : `tmux probe failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const versionMatch = /tmux\s+([0-9][^\s]*)/i.exec(versionText);
    const version = versionMatch ? versionMatch[1]! : versionText || "unknown";

    try {
      const sessions = await this.rawListSessions(options);
      return { installed: true, running: sessions.length > 0, version, sessions: sessions.length };
    } catch (error) {
      if (isNoServerError(error)) {
        return {
          installed: true,
          running: false,
          version,
          sessions: 0,
          diagnostic: "tmux installed (no active tmux sessions yet)",
        };
      }
      return {
        installed: true,
        running: false,
        version,
        sessions: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Herdr-compatible version/protocol probe. Throws if `tmux` is not installed. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.tmuxStatus(options);
    if (!status.installed) {
      throw new BackendError("tmux_not_installed", status.diagnostic ?? "tmux is not installed");
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      // Compatible with `parseVersion` (>= 0.9.3) while explicitly identifying the tmux backend.
      version: `0.9.5+tmux.${cleanVer}`,
      protocol: 1,
      capabilities: {
        backend: "tmux",
        tmuxVersion: status.version,
        running: status.running,
        sessions: status.sessions,
      },
    };
  }

  /** Unified JSON-RPC dispatch matching `HerdrClient.request`. */
  async request(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<unknown> {
    switch (method) {
      case "ping":
        return this.ping(options);
      case "integration.list":
        return this.integrationList(options);
      case "workspace.list":
        return this.listWorkspaces(options);
      case "workspace.create":
        return this.createWorkspace(
          {
            cwd: typeof params.cwd === "string" ? params.cwd : undefined,
            label: typeof params.label === "string" ? params.label : undefined,
          },
          options,
        );
      case "workspace.close":
        return this.closeWorkspace(String(params.workspace_id ?? ""), options);
      case "tab.list":
        return this.listTabs(options);
      case "tab.create":
        return this.createTab(
          {
            workspaceId: typeof params.workspace_id === "string" ? params.workspace_id : undefined,
            cwd: typeof params.cwd === "string" ? params.cwd : undefined,
            label: typeof params.label === "string" ? params.label : undefined,
          },
          options,
        );
      case "tab.close":
        return this.closeTab(String(params.tab_id ?? ""), options);
      case "pane.list":
        return this.listPanes(options);
      case "pane.process_info":
        return this.paneProcessInfo(String(params.pane_id ?? ""), options);
      case "pane.read":
        return this.readPane(
          String(params.pane_id ?? ""),
          {
            source: typeof params.source === "string" ? params.source : undefined,
            lines: typeof params.lines === "number" ? params.lines : undefined,
            stripAnsi: typeof params.strip_ansi === "boolean" ? params.strip_ansi : true,
          },
          options,
        );
      case "pane.send_keys":
        return this.paneSendKeys(
          String(params.pane_id ?? ""),
          Array.isArray(params.keys) ? params.keys.map(String) : [],
          options,
        );
      case "pane.send_text":
        return this.sendText(
          String(params.pane_id ?? ""),
          String(params.text ?? ""),
          options,
          params.bracketed === true,
        );
      case "agent.list":
        return this.agentList(options);
      case "agent.get":
        return this.agentGet(String(params.target ?? ""), options);
      case "agent.rename":
        return this.renameAgent(
          String(params.target ?? ""),
          typeof params.name === "string" ? params.name : null,
          options,
        );
      case "agent.start":
        return this.startAgent(
          {
            name: typeof params.name === "string" ? params.name : undefined,
            kind: String(params.kind ?? ""),
            paneId: typeof params.pane_id === "string" ? params.pane_id : undefined,
            workspaceId: typeof params.workspace_id === "string" ? params.workspace_id : undefined,
            tabId: typeof params.tab_id === "string" ? params.tab_id : undefined,
            cwd: typeof params.cwd === "string" ? params.cwd : undefined,
            args: Array.isArray(params.args) ? params.args.map(String) : [],
          },
          options,
        );
      case "agent.prompt":
        return this.agentPrompt(
          {
            target: String(params.target ?? ""),
            text: String(params.text ?? ""),
            ...(params.allowWorking === true ? { allowWorking: true } : {}),
          },
          options,
        );
      default:
        throw new BackendError("unknown_method", `tmux backend does not implement method: ${method}`);
    }
  }

  /** Subscribe to polling-based tmux pane/agent lifecycle events. */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal; pollMs?: number } = {},
  ): BackendSubscription {
    return createTmuxObserver(this, {
      subscriptions,
      signal: options.signal,
      pollMs: options.pollMs ?? this.observerPollMs,
    });
  }

  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listTmuxHookIntegrations(this.hookStore);
    return { type: "integration_list", integrations };
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const [sessions, windows, { panes }] = await Promise.all([
      this.safeRawListSessions(options),
      this.safeRawListWindows(options),
      this.snapshotState(options),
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
        agent_status: rollupAgentStatus(wsPanes.map((p) => p.agent_status)),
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
    ].join(TMUX_FIELD_SEP);

    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      const sessionName = attempt === 0 ? baseName : `${baseName}-${attempt + 1}`;
      const args = ["new-session", "-d", "-P", "-F", fmt, "-s", sessionName];
      if (params.cwd) args.push("-c", params.cwd);
      try {
        const { stdout } = await this.execTmux(args, { signal: options.signal });
        const [sessionId, windowId, rawPaneId, reportedCwd] = stdout.replace(/\r?\n$/, "").split(TMUX_FIELD_SEP);
        if (!sessionId || !windowId || !rawPaneId) {
          throw new BackendError("tmux_error", `Unexpected tmux new-session output: ${stdout.trim()}`);
        }
        const workspaceId = toTmuxWorkspaceId(sessionId);
        const tabId = toTmuxTabId(windowId);
        const paneId = toTmuxPaneId(rawPaneId);
        const cwd = reportedCwd || params.cwd || null;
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
      return { type: "ok" };
    } catch (error) {
      if (isNoServerError(error)) throw new BackendError("not_found", `tmux workspace not found: ${workspaceId}`);
      throw error;
    }
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const [windows, { panes }] = await Promise.all([
      this.safeRawListWindows(options),
      this.snapshotState(options),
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
        agent_status: rollupAgentStatus(tabPanes.map((p) => p.agent_status)),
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
      const sessions = await this.safeRawListSessions(options);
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

    const fmt = ["#{session_id}", "#{window_id}", "#{pane_id}", "#{pane_current_path}"].join(TMUX_FIELD_SEP);
    const args = ["new-window", "-d", "-P", "-F", fmt, "-t", rawSession];
    if (params.cwd) args.push("-c", params.cwd);
    if (params.label?.trim()) args.push("-n", sanitizeSessionLabel(params.label));

    const { stdout } = await this.execTmux(args, { signal: options.signal });
    const [sessionId, windowId, rawPaneId, reportedCwd] = stdout.replace(/\r?\n$/, "").split(TMUX_FIELD_SEP);
    if (!sessionId || !windowId || !rawPaneId) {
      throw new BackendError("tmux_error", `Unexpected tmux new-window output: ${stdout.trim()}`);
    }
    const workspaceId = toTmuxWorkspaceId(sessionId);
    const tabId = toTmuxTabId(windowId);
    const paneId = toTmuxPaneId(rawPaneId);
    const cwd = reportedCwd || params.cwd || null;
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
      return { type: "ok" };
    } catch (error) {
      if (isNoServerError(error)) throw new BackendError("not_found", `tmux tab not found: ${tabId}`);
      throw error;
    }
  }

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.snapshotState(options);
    return { type: "pane_list", panes };
  }

  async agentList(options: RequestOptions = {}): Promise<AgentListResult> {
    const { agents } = await this.snapshotState(options);
    return { type: "agent_list", agents };
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agents } = await this.snapshotState(options);
    const found = this.resolveAgent(agents, target);
    if (!found) throw new BackendError("agent_not_found", `tmux agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  async renameAgent(
    target: string,
    name: string | null,
    options: RequestOptions = {},
  ): Promise<AgentInfoResult> {
    const { agents } = await this.snapshotState(options);
    const found = this.resolveAgent(agents, target);
    if (!found) throw new BackendError("agent_not_found", `tmux agent not found: ${target}`);
    const rawPane = parseTmuxPaneId(found.pane_id);
    if (!rawPane) throw new BackendError("agent_not_found", `invalid tmux pane: ${found.pane_id}`);
    await this.execTmux(["select-pane", "-t", rawPane, "-T", name ?? ""], { signal: options.signal });
    this.tracker.setName(found.pane_id, name);
    return {
      type: "agent_info",
      agent: { ...found, name, revision: found.revision + 1 },
    };
  }

  async getProcessInfo(paneId: string, options: RequestOptions = {}): Promise<PaneProcessInfo> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const rawPanes = await this.safeRawListPanes(options);
    const match = rawPanes.find((p) => p.id === rawPane);
    if (!match) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);
    return this.inspectProcess({
      paneId: toTmuxPaneId(match.id),
      panePid: match.pid,
      paneTty: match.tty,
      paneCurrentCommand: match.command,
      paneCurrentPath: match.cwd,
    });
  }

  async paneProcessInfo(paneId: string, options: RequestOptions = {}): Promise<PaneProcessInfoResult> {
    const process_info = await this.getProcessInfo(paneId, options);
    return { type: "pane_process_info", process_info };
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const args = ["capture-pane", "-p", "-t", rawPane];
    if (params.source === "recent" || params.source === "recent-unwrapped") {
      const lineCount = Math.max(1, Math.min(params.lines ?? 80, 2000));
      args.push("-S", `-${lineCount}`);
      if (params.source === "recent-unwrapped") args.push("-J");
    }
    try {
      const { stdout } = await this.execTmux(args, { signal: options.signal });
      const text = params.stripAnsi === false ? stdout : stripAnsi(stdout);
      return { type: "pane_read", read: { pane_id: toTmuxPaneId(rawPane), text } };
    } catch (error) {
      if (isNoServerError(error)) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);
      throw error;
    }
  }

  async paneSendKeys(
    paneId: string,
    keys: readonly string[],
    options: RequestOptions = {},
  ): Promise<{ type: "ok" }> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    if (!keys.length) return { type: "ok" };
    const mapped = keys.map(mapHerdrKeyToTmux);
    await this.execTmux(["send-keys", "-t", rawPane, ...mapped], { signal: options.signal });
    return { type: "ok" };
  }

  async sendText(
    paneId: string,
    text: string,
    options: RequestOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    if (!text) return { type: "ok" };
    if (bracketed) {
      const safeText = text.replace(/\x1b\[20[01]~|\0/g, "");
      if (!safeText) return { type: "ok" };
      const bufName = `p4h-${process.pid}-${++this.bufferSeq}`;
      await this.execTmux(["set-buffer", "-b", bufName, "--", safeText], { signal: options.signal });
      try {
        await this.execTmux(["paste-buffer", "-p", "-d", "-b", bufName, "-t", rawPane], { signal: options.signal });
      } catch (error) {
        await this.execTmux(["delete-buffer", "-b", bufName]).catch(() => undefined);
        throw error;
      }
      return { type: "ok" };
    }
    await this.execTmux(["send-keys", "-l", "-t", rawPane, "--", text], { signal: options.signal });
    return { type: "ok" };
  }

  async startAgent(
    params: {
      name?: string;
      kind: string;
      paneId?: string;
      workspaceId?: string;
      tabId?: string;
      cwd?: string;
      args?: readonly string[];
    },
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    if (!isKnownAgentKind(params.kind)) {
      throw new BackendError("unsupported_agent_kind", `Unsupported tmux agent kind: ${params.kind}`);
    }
    const extraArgs = params.args ?? [];
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f]/.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }

    let paneId = params.paneId;
    if (!paneId) {
      const created = await this.createTab(
        { workspaceId: params.workspaceId, cwd: params.cwd, label: params.name ?? params.kind },
        options,
      );
      paneId = created.root_pane.pane_id;
    }

    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const rawPanes = await this.safeRawListPanes(options);
    const pane = rawPanes.find((p) => p.id === rawPane);
    if (!pane) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);

    const proc = await this.inspectProcess({
      paneId: toTmuxPaneId(pane.id),
      panePid: pane.pid,
      paneTty: pane.tty,
      paneCurrentCommand: pane.command,
      paneCurrentPath: pane.cwd,
    });
    if (detectTmuxAgentKind(proc) !== null || (!isShellForeground(proc) && proc.foreground_processes.length > 0)) {
      throw new BackendError("target_busy", `tmux pane ${paneId} is not at an idle shell prompt`);
    }

    const executable = AGENT_EXECUTABLE[params.kind];
    const argv = [executable, ...extraArgs];
    const commandLine = `PASEO4HERDR_TMUX_PANE=${posixQuote(rawPane)} ${argv.map(posixQuote).join(" ")}`;
    const agentName = params.name ?? `${params.kind}-${rawPane.slice(1)}`;
    const nsPaneId = toTmuxPaneId(rawPane);

    const tracked = this.tracker.beginLaunch(nsPaneId, agentName, params.kind);
    await this.execTmux(["select-pane", "-t", rawPane, "-T", agentName], { signal: options.signal }).catch(
      () => undefined,
    );
    await this.execTmux(["send-keys", "-l", "-t", rawPane, "--", commandLine], { signal: options.signal });
    await this.execTmux(["send-keys", "-t", rawPane, "Enter"], { signal: options.signal });

    const agent: AgentInfo = {
      terminal_id: nsPaneId,
      name: agentName,
      agent: null,
      title: agentName,
      terminal_title: agentName,
      terminal_title_stripped: agentName,
      display_agent: params.kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: toTmuxWorkspaceId(pane.sessionId),
      tab_id: toTmuxTabId(pane.windowId),
      pane_id: nsPaneId,
      focused: pane.active,
      launch_pending: tracked.launchPending,
      interactive_ready: false,
      state_change_seq: tracked.stateChangeSeq,
      completion_seq: tracked.completionSeq,
      cwd: pane.cwd || params.cwd || null,
      foreground_cwd: pane.cwd || params.cwd || null,
      revision: tracked.revision,
    };

    return { type: "agent_started", agent };
  }

  /**
   * Safe prompt delivery matching Herdr's `agent.prompt` pre-write validation contract:
   * - Rejects empty prompt (`empty_agent_prompt`)
   * - Rejects missing target (`agent_not_found`)
   * - Rejects blocked dialog (`agent_blocked`) BEFORE sending any keystrokes (both cached and live screen check)
   * - Rejects pane whose foreground process is a shell or non-agent (`agent_not_ready`)
   * - Accepts `allowWorking: true` for mid-turn steering while `agent_status === "working"` (still refusing `blocked` and shells)
   * - Sends single-line text via `send-keys -l -- <text>` and multi-line text as one bracketed paste
   *   (`paste-buffer -p`), waits settle delay, then presses `Enter` once.
   */
  async agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    if (!params.text) {
      throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
    }
    const { agents } = await this.snapshotState(options);
    const agent = this.resolveAgent(agents, params.target);
    if (!agent) {
      throw new BackendError("agent_not_found", `tmux agent not found: ${params.target}`);
    }
    const rawPane = parseTmuxPaneId(agent.pane_id);
    if (!rawPane) {
      throw new BackendError("agent_not_found", `invalid tmux pane: ${agent.pane_id}`);
    }
    if (agent.agent_status === "blocked") {
      throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
    }
    if (agent.launch_pending || !agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is not ready for input`);
    }

    // Re-verify foreground occupant right before writing so we never type a prompt into a shell.
    const proc = await this.getProcessInfo(agent.pane_id, options);
    const liveKind = detectTmuxAgentKind(proc);
    if (!liveKind || liveKind !== agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }

    // Re-check live screen right before writing in case an approval dialog just appeared.
    const liveScreen = await this.readPane(agent.pane_id, { source: "visible", stripAnsi: true }, options).catch(
      () => null,
    );
    if (liveScreen && detectTmuxAgentKind(proc) === agent.agent) {
      const liveStatus = this.tracker.observe(agent.pane_id, liveKind, liveScreen.read.text).state.status;
      if (liveStatus === "blocked") {
        throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
      }
    }

    // A literal newline typed into a TUI is Enter, which would submit the first line on its own:
    // multi-line prompts go in as one bracketed paste, then a single Enter submits them.
    if (/[\r\n]/.test(params.text)) {
      await this.sendText(agent.pane_id, params.text, options, true);
    } else {
      await this.execTmux(["send-keys", "-l", "-t", rawPane, "--", params.text], { signal: options.signal });
    }
    if (this.promptEnterDelayMs > 0) {
      await this.sleep(this.promptEnterDelayMs, options.signal);
    }
    await this.execTmux(["send-keys", "-t", rawPane, "Enter"], { signal: options.signal });

    this.tracker.markPromptSubmitted(agent.pane_id);
    const updated = this.tracker.get(agent.pane_id);
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: updated?.status ?? "working",
        state_change_seq: updated?.stateChangeSeq ?? agent.state_change_seq + 1,
        revision: updated?.revision ?? agent.revision + 1,
      },
    };
  }

  /** Capture full pane + detected-agent state in one coherent pass (used by listings and `TmuxObserver`). */
  async snapshotState(options: RequestOptions = {}): Promise<TmuxObserverSnapshot> {
    const rawPanes = await this.safeRawListPanes(options);
    const liveIds = new Set(rawPanes.map((p) => toTmuxPaneId(p.id)));
    this.tracker.prune(liveIds);

    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];

    for (const raw of rawPanes) {
      if (options.signal?.aborted) throw new BackendError("aborted", "tmux request aborted");
      const nsPaneId = toTmuxPaneId(raw.id);
      const nsWorkspaceId = toTmuxWorkspaceId(raw.sessionId);
      const nsTabId = toTmuxTabId(raw.windowId);

      const proc = await this.inspectProcess({
        paneId: nsPaneId,
        panePid: raw.pid,
        paneTty: raw.tty,
        paneCurrentCommand: raw.command,
        paneCurrentPath: raw.cwd,
      });
      const detectedKind = detectTmuxAgentKind(proc);

      let screenText: string | null = null;
      if (detectedKind !== null) {
        screenText = await this.execTmux(["capture-pane", "-p", "-t", raw.id], { signal: options.signal })
          .then(({ stdout }) => stdout)
          .catch(() => null);
      }

      const { state } = this.tracker.observe(nsPaneId, detectedKind, screenText);
      const hookSession = detectedKind !== null ? await readTmuxSessionHook(raw.id, this.hookStore) : null;
      let agentSession = hookSession && hookSession.agent === detectedKind ? hookSession : null;
      if (!agentSession && detectedKind === "claude") {
        const fgPid = proc.foreground_process_group_id ?? proc.foreground_processes[0]?.pid ?? null;
        if (fgPid !== null) {
          const pidSessionId = await readClaudePidSessionId(fgPid, {
            home: this.hookStore.home,
            env: this.hookStore.env,
          });
          if (pidSessionId) {
            agentSession = { source: "tmux:claude-pid", agent: "claude", kind: "id", value: pidSessionId };
          }
        }
      }
      if (!agentSession && detectedKind === "agy") {
        const fgPid = proc.foreground_processes[0]?.pid ?? proc.foreground_process_group_id ?? null;
        if (fgPid !== null) {
          const pidSessionId = await readAgyPidSessionId(fgPid, {
            home: this.hookStore.home,
            env: this.hookStore.env,
          });
          if (pidSessionId) {
            agentSession = { source: "tmux:agy-pid", agent: "agy", kind: "id", value: pidSessionId };
          }
        }
      }
      const fgCwd = proc.foreground_processes[0]?.cwd ?? raw.cwd ?? null;
      const title = raw.title || raw.windowName || null;

      const paneInfo: PaneInfo = {
        pane_id: nsPaneId,
        terminal_id: nsPaneId,
        workspace_id: nsWorkspaceId,
        tab_id: nsTabId,
        focused: raw.active,
        number: raw.index + 1,
        cwd: raw.cwd || null,
        foreground_cwd: fgCwd,
        restore_error: null,
        label: raw.title || raw.windowName || null,
        agent: detectedKind,
        title,
        terminal_title: title,
        terminal_title_stripped: title,
        display_agent: detectedKind,
        agent_status: state.status,
        state_labels: {},
        tokens: {},
        agent_session: agentSession,
        scroll: null,
        revision: state.revision,
      };
      panes.push(paneInfo);

      if (detectedKind !== null || state.launchPending) {
        agents.push({
          terminal_id: nsPaneId,
          name: state.name ?? (raw.title && /^[a-z][a-z0-9_-]{0,31}$/.test(raw.title) ? raw.title : null),
          agent: detectedKind,
          title,
          terminal_title: title,
          terminal_title_stripped: title,
          display_agent: detectedKind ?? state.launchKind,
          agent_status: state.status,
          screen_detection_skipped: false,
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          workspace_id: nsWorkspaceId,
          tab_id: nsTabId,
          pane_id: nsPaneId,
          focused: raw.active,
          launch_pending: state.launchPending,
          interactive_ready: !state.launchPending && (state.status === "idle" || state.status === "done"),
          state_change_seq: state.stateChangeSeq,
          completion_seq: state.completionSeq,
          cwd: raw.cwd || null,
          foreground_cwd: fgCwd,
          revision: state.revision,
        });
      }
    }

    return { panes, agents };
  }

  private resolveAgent(agents: readonly AgentInfo[], target: string): AgentInfo | undefined {
    const rawTarget = parseTmuxPaneId(target);
    const nsTarget = rawTarget ? toTmuxPaneId(rawTarget) : target;
    return agents.find(
      (agent) => agent.pane_id === nsTarget || agent.terminal_id === nsTarget || agent.name === target,
    );
  }

  private async rawListSessions(options: RequestOptions): Promise<RawTmuxSession[]> {
    const fmt = ["#{session_id}", "#{session_name}", "#{session_attached}", "#{session_windows}"].join(TMUX_FIELD_SEP);
    const { stdout } = await this.execTmux(["list-sessions", "-F", fmt], { signal: options.signal });
    const out: RawTmuxSession[] = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      const [id, name, attached, windows] = line.split(TMUX_FIELD_SEP);
      if (!id || !name) continue;
      out.push({
        id,
        name,
        attached: attached === "1" || Number(attached) > 0,
        windows: Number.parseInt(windows ?? "0", 10) || 0,
      });
    }
    return out;
  }

  private async safeRawListSessions(options: RequestOptions): Promise<RawTmuxSession[]> {
    try {
      return await this.rawListSessions(options);
    } catch (error) {
      if (isNoServerError(error)) return [];
      throw error;
    }
  }

  private async safeRawListWindows(options: RequestOptions): Promise<RawTmuxWindow[]> {
    const fmt = [
      "#{window_id}",
      "#{session_id}",
      "#{window_index}",
      "#{window_name}",
      "#{window_active}",
      "#{window_panes}",
    ].join(TMUX_FIELD_SEP);
    try {
      const { stdout } = await this.execTmux(["list-windows", "-a", "-F", fmt], { signal: options.signal });
      const out: RawTmuxWindow[] = [];
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const [id, sessionId, index, name, active, panes] = line.split(TMUX_FIELD_SEP);
        if (!id || !sessionId) continue;
        out.push({
          id,
          sessionId,
          index: Number.parseInt(index ?? "0", 10) || 0,
          name: name ?? "",
          active: active === "1",
          panes: Number.parseInt(panes ?? "0", 10) || 0,
        });
      }
      return out;
    } catch (error) {
      if (isNoServerError(error)) return [];
      throw error;
    }
  }

  private async safeRawListPanes(options: RequestOptions): Promise<RawTmuxPane[]> {
    const fmt = [
      "#{pane_id}",
      "#{session_id}",
      "#{session_name}",
      "#{window_id}",
      "#{window_name}",
      "#{pane_index}",
      "#{pane_active}",
      "#{pane_current_path}",
      "#{pane_pid}",
      "#{pane_tty}",
      "#{pane_current_command}",
      "#{pane_title}",
    ].join(TMUX_FIELD_SEP);
    try {
      const { stdout } = await this.execTmux(["list-panes", "-a", "-F", fmt], { signal: options.signal });
      const out: RawTmuxPane[] = [];
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const parts = line.split(TMUX_FIELD_SEP);
        if (parts.length < 12) continue;
        const [id, sessionId, sessionName, windowId, windowName, index, active, cwd, pid, tty, command, ...titleParts] = parts;
        const title = titleParts.join(TMUX_FIELD_SEP);
        if (!id || !sessionId || !windowId) continue;
        out.push({
          id,
          sessionId,
          sessionName: sessionName ?? "",
          windowId,
          windowName: windowName ?? "",
          index: Number.parseInt(index ?? "0", 10) || 0,
          active: active === "1",
          cwd: cwd ?? "",
          pid: Number.parseInt(pid ?? "0", 10) || 0,
          tty: tty ?? "",
          command: command ?? "",
          title,
        });
      }
      return out;
    } catch (error) {
      if (isNoServerError(error)) return [];
      throw error;
    }
  }
}

/** Factory creating a `TmuxClient` implementing the Herdr JSON-RPC + subscription surface over local `tmux`. */
export function createTmuxClient(options: TmuxClientOptions = {}): TmuxClient {
  return new TmuxClient(options);
}
