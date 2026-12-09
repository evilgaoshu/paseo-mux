import {
  dispatchBackendRequest,
  type BackendCapabilities,
  type BackendMethod,
  type BackendParams,
  type BackendResults,
  type GuardedSendKeysOptions,
  type PaneBackend,
} from "../backend/pane-backend.js";
import { SharedObserverHub } from "../backend/observer-hub.js";
import { buildLocalProcessIdentity, type LocalProcessIdentityReader } from "../backend/process-identity.js";
import { runBestEffortGuardedSendKeys } from "../backend/guarded-write.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BackendError, type AgentPromptParams, type BackendSubscription, type RequestOptions, type SubscriptionDescriptor } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  GuardedSendKeysResult,
  IntegrationListResult,
  PaneInfo,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import { resolveLayeredSessionRef } from "../backend/session-ref.js";
import {
  mapAgentExecutable,
  posixSingleQuote,
  rollupStatus,
  sanitizeBracketedText,
  stripAnsi,
} from "../backend/shell-quote.js";
import { isShellForeground } from "../shell.js";
import { detectTmuxAgentKind, TmuxStateTracker } from "./detect.js";
import { listTmuxHookIntegrations, readTmuxSessionHook, type TmuxHookStoreOptions } from "./hooks.js";
import {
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
/** Default TTL (ms) for caching full `TmuxClient.snapshotState()` results and serving `pane.process_info({ cached: true })`. */
export const DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS = 1500;
const SNAPSHOT_PANE_CONCURRENCY = 8;
/** Tab delimiter used in `tmux -F` format strings (`tmux` octal-escapes non-tab C0 control chars like `\x1f`). */
export const TMUX_FIELD_SEP = "\t";
const DEFAULT_SESSION_NAME = "paseo";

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
  /** Injectable local process instance ID reader (default `/proc/<pid>/stat` or `/bin/ps`). */
  readProcessInstanceId?: LocalProcessIdentityReader;
  /** Partial deps forwarded to the default Linux `/proc` / `ps` inspector. */
  processDeps?: Partial<ProcessInspectDeps>;
  /** Options for locating the tmux session hook state dir and agent config dirs. */
  hookStore?: TmuxHookStoreOptions;
  /** Delay between typing literal prompt text and pressing Enter (default 120ms). */
  promptEnterDelayMs?: number;
  /** Observer poll interval in ms (default 1500ms). */
  observerPollMs?: number;
  /** TTL in ms for caching `snapshotState()` results (default 1500ms; `0` disables caching). */
  snapshotCacheTtlMs?: number;
  /** Clock in ms (for tests). Defaults to `Date.now`. */
  now?: () => number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Process/PID probe table injected from the harness registry (defaults to registered probes). */
  probes?: AgentProbeTable;
}

interface TmuxCachedSnapshot extends TmuxObserverSnapshot {
  processByPaneId: Map<string, PaneProcessInfo>;
  fetchedAt: number;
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

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new BackendError("aborted", "tmux request aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new BackendError("aborted", "tmux request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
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

function mapKeyToTmux(key: string): string {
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

/**
 * The backend-compatible client backed by local `tmux`.
 * Implements the exact JSON-RPC `request(method, params, options)` + `subscribe(...)` + typed
 * helper surface of `SocketBackendClient` so `CompositeBackend` can compose herdr-core, Rex and tmux side by side.
 */
export class TmuxClient implements PaneBackend {
  private readonly execTmux: TmuxExecFn;
  private readonly inspectProcess: (seed: TmuxPaneSeed) => Promise<PaneProcessInfo>;
  private readonly readProcessInstanceId?: LocalProcessIdentityReader;
  private readonly hookStore: TmuxHookStoreOptions;
  private readonly promptEnterDelayMs: number;
  private readonly observerPollMs: number;
  private readonly snapshotCacheTtlMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly explicitProbes?: AgentProbeTable;
  private readonly tracker = new TmuxStateTracker();
  private bufferSeq = 0;
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly observerHub = new SharedObserverHub();
  private snapshotCache: TmuxCachedSnapshot | null = null;
  private snapshotInFlight: Promise<TmuxCachedSnapshot> | null = null;
  private snapshotGeneration = 0;
  private readonly activityListeners = new Set<() => void>();

  constructor(options: TmuxClientOptions = {}) {
    const tmuxBin = options.tmuxBin ?? "tmux";
    const baseExec: TmuxExecFn =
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
    this.execTmux = (args, execOpts) => {
      const signal = this.effectiveSignal(execOpts?.signal);
      if (signal.aborted) {
        return Promise.reject(new BackendError("aborted", "tmux request aborted"));
      }
      return baseExec(args, { ...execOpts, signal });
    };
    this.inspectProcess =
      options.inspectProcess ?? createTmuxProcessInspector(options.processDeps);
    this.readProcessInstanceId = options.readProcessInstanceId;
    this.hookStore = options.hookStore ?? {};
    this.promptEnterDelayMs = options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS;
    this.observerPollMs = options.observerPollMs ?? DEFAULT_TMUX_POLL_MS;
    this.snapshotCacheTtlMs = Math.max(0, options.snapshotCacheTtlMs ?? DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.explicitProbes = options.probes;
  }

  private getProbes(): AgentProbeTable {
    return this.explicitProbes ?? getDefaultAgentProbes();
  }

  private effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  capabilities(_paneId?: string): BackendCapabilities {
    return {
      closePane: false,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
    };
  }

  /** Stop all active polling subscriptions and abort any in-flight tmux commands. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeController.abort(new BackendError("aborted", "tmux client disposed"));
    this.observerHub.dispose();
    // Drop cached snapshots; the generation bump keeps a fetch already in flight from caching its result.
    this.invalidateSnapshotCache();
  }

  /** Every tmux write goes through here, so it doubles as the activity signal that resets observer idle backoff. */
  private invalidateSnapshotCache(): void {
    this.snapshotGeneration++;
    this.snapshotCache = null;
    this.snapshotInFlight = null;
    for (const listener of this.activityListeners) listener();
  }

  private onActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  };

  private freshSnapshotCache(): TmuxCachedSnapshot | null {
    if (this.snapshotCacheTtlMs <= 0 || !this.snapshotCache) return null;
    const age = this.now() - this.snapshotCache.fetchedAt;
    return age >= 0 && age < this.snapshotCacheTtlMs ? this.snapshotCache : null;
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

  /** Version/protocol probe. Throws if `tmux` is not installed. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.tmuxStatus(options);
    if (!status.installed) {
      throw new BackendError("tmux_not_installed", status.diagnostic ?? "tmux is not installed");
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: cleanVer,
      protocol: 1,
      capabilities: {
        backend: "tmux",
        tmuxVersion: status.version,
        running: status.running,
        sessions: status.sessions,
      },
    };
  }

  /** Route a `BackendParams` request to the typed operations below. */
  request<M extends BackendMethod>(
    method: M,
    params?: BackendParams[M],
    options: RequestOptions = {},
  ): Promise<BackendResults[M]> {
    return dispatchBackendRequest(this, "tmux", method, params, options);
  }

  /** Subscribe to polling-based tmux pane/agent lifecycle events (ref-counted shared observer). */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal; pollMs?: number } = {},
  ): BackendSubscription {
    if (this.disposed) {
      const empty = (async function* () {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    }
    const pollMs = options.pollMs ?? this.observerPollMs;
    return this.observerHub.subscribe(
      "local",
      subscriptions,
      (upstreamSignal) =>
        createTmuxObserver(this, {
          signal: upstreamSignal,
          pollMs,
          onActivity: this.onActivity,
        }),
      { signal: this.effectiveSignal(options.signal) },
    );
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
        this.invalidateSnapshotCache();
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
      this.invalidateSnapshotCache();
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
    this.invalidateSnapshotCache();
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
      this.invalidateSnapshotCache();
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

  async agentList(options: RequestOptions = {}, terminalId?: string): Promise<AgentListResult> {
    const { agents } = await this.getSnapshot(options, Boolean(terminalId));
    return { type: "agent_list", agents };
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agents } = await this.getSnapshot(options, true);
    const found = this.resolveAgent(agents, target);
    if (!found) throw new BackendError("agent_not_found", `tmux agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  async renameAgent(
    target: string,
    name: string | null,
    options: RequestOptions = {},
  ): Promise<AgentInfoResult> {
    const { agents } = await this.getSnapshot(options, true);
    const found = this.resolveAgent(agents, target);
    if (!found) throw new BackendError("agent_not_found", `tmux agent not found: ${target}`);
    const rawPane = parseTmuxPaneId(found.pane_id);
    if (!rawPane) throw new BackendError("agent_not_found", `invalid tmux pane: ${found.pane_id}`);
    await this.execTmux(["select-pane", "-t", rawPane, "-T", name ?? ""], { signal: options.signal });
    this.tracker.setName(found.pane_id, name);
    this.invalidateSnapshotCache();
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

  /**
   * Live by default so validation, restart, and launch checks never see stale PIDs.
   * With `cached = true` (overview reads and cross-backend dedup), serves from the recent
   * `snapshotState()` cache (or coalesced snapshot) without spawning extra `list-panes` / process probes.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const nsPaneId = toTmuxPaneId(rawPane);
    if (cached && this.snapshotCacheTtlMs > 0) {
      const fresh = this.freshSnapshotCache();
      if (fresh) {
        const hit = fresh.processByPaneId.get(nsPaneId);
        if (hit) return { type: "pane_process_info", process_info: hit };
      } else {
        const hadInFlight = this.snapshotInFlight !== null;
        const snap = await this.getSnapshot(options, false);
        const hit = snap.processByPaneId.get(nsPaneId);
        if (hit) return { type: "pane_process_info", process_info: hit };
        if (!hadInFlight) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);
      }
    }
    const process_info = await this.getProcessInfo(paneId, options);
    return { type: "pane_process_info", process_info };
  }

  async inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    const pid = proc.foreground_process_group_id ?? proc.shell_pid ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.readProcessInstanceId,
    });
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const args = ["capture-pane", "-p", ...(params.stripAnsi === false ? ["-e"] : []), "-t", rawPane];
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
    const mapped = keys.map(mapKeyToTmux);
    await this.execTmux(["send-keys", "-t", rawPane, "--", ...mapped], { signal: options.signal });
    this.invalidateSnapshotCache();
    return { type: "ok" };
  }

  async guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options: GuardedSendKeysOptions = {},
  ): Promise<GuardedSendKeysResult> {
    const result = await runBestEffortGuardedSendKeys(this, paneId, expectedScreenHash, keys, options);
    if (result.type === "ok" && options.markPromptSubmitted) {
      this.tracker.markPromptSubmitted(paneId);
      this.invalidateSnapshotCache();
    }
    return result;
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
      const safeText = sanitizeBracketedText(text);
      if (!safeText) return { type: "ok" };
      const bufName = `p4h-${process.pid}-${++this.bufferSeq}`;
      await this.execTmux(["set-buffer", "-b", bufName, "--", safeText], { signal: options.signal });
      try {
        await this.execTmux(["paste-buffer", "-p", "-d", "-b", bufName, "-t", rawPane], { signal: options.signal });
      } catch (error) {
        await this.execTmux(["delete-buffer", "-b", bufName]).catch(() => undefined);
        throw error;
      }
      this.invalidateSnapshotCache();
      return { type: "ok" };
    }
    await this.execTmux(["send-keys", "-l", "-t", rawPane, "--", text], { signal: options.signal });
    this.invalidateSnapshotCache();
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
    const extraArgs = params.args ?? [];
    const argv = mapAgentExecutable(params.kind, extraArgs, { backendLabel: "tmux" });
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
    const probes = this.getProbes();
    if (detectTmuxAgentKind(proc, probes) !== null || (!isShellForeground(proc) && proc.foreground_processes.length > 0)) {
      throw new BackendError("agent_pane_busy", `tmux pane ${paneId} is not at an idle shell prompt`);
    }

    // Use `env` with a whole-token single-quoted assignment so non-POSIX shells (csh, tcsh, fish, nu, pwsh)
    // execute it cleanly without failing on POSIX `VAR=... cmd` syntax or keeping literal mid-token quotes.
    const commandLine = `env ${posixSingleQuote(`PASEO_MUX_TMUX_PANE=${rawPane}`)} ${argv.map(posixSingleQuote).join(" ")}`;
    const agentName = params.name ?? `${params.kind}-${rawPane.slice(1)}`;
    const nsPaneId = toTmuxPaneId(rawPane);

    const tracked = this.tracker.beginLaunch(nsPaneId, agentName, params.kind);
    await this.execTmux(["select-pane", "-t", rawPane, "-T", agentName], { signal: options.signal }).catch(
      () => undefined,
    );
    await this.execTmux(["send-keys", "-l", "-t", rawPane, "--", commandLine], { signal: options.signal });
    await this.execTmux(["send-keys", "-t", rawPane, "Enter"], { signal: options.signal });
    this.invalidateSnapshotCache();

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
   * Safe prompt delivery matching the backend's `agent.prompt` pre-write validation contract:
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
    const { agents } = await this.getSnapshot(options, true);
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
    const probes = this.getProbes();
    const proc = await this.getProcessInfo(agent.pane_id, options);
    const liveKind = detectTmuxAgentKind(proc, probes);
    if (!liveKind || liveKind !== agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }

    // Re-check live screen right before writing in case an approval dialog just appeared.
    const liveScreen = await this.readPane(agent.pane_id, { source: "visible", stripAnsi: true }, options).catch(
      () => null,
    );
    if (liveScreen && detectTmuxAgentKind(proc, probes) === agent.agent) {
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
    this.invalidateSnapshotCache();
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

  /** Capture full pane + detected-agent state in one coherent pass (short TTL + single-flight cached). */
  async snapshotState(options: RequestOptions = {}): Promise<TmuxObserverSnapshot> {
    const { panes, agents } = await this.getSnapshot(options, false);
    return { panes, agents };
  }

  private async getSnapshot(options: RequestOptions, force: boolean): Promise<TmuxCachedSnapshot> {
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "tmux request aborted");
    }
    if (!force) {
      const fresh = this.freshSnapshotCache();
      if (fresh) return fresh;

      if (this.snapshotInFlight) {
        return raceAbort(this.snapshotInFlight, options.signal);
      }
      const generation = this.snapshotGeneration;
      // Run shared in-flight fetch without a caller-specific signal so one caller aborting cannot cancel another.
      const created = this.captureSnapshot({})
        .then((snap) => {
          if (this.snapshotCacheTtlMs > 0 && this.snapshotGeneration === generation) {
            this.snapshotCache = snap;
          }
          return snap;
        })
        .finally(() => {
          if (this.snapshotInFlight === created) {
            this.snapshotInFlight = null;
          }
        });
      created.catch(() => undefined);
      this.snapshotInFlight = created;
      return raceAbort(created, options.signal);
    }

    const generation = this.snapshotGeneration;
    const snap = await this.captureSnapshot(options);
    if (this.snapshotCacheTtlMs > 0 && !options.signal?.aborted && this.snapshotGeneration === generation) {
      this.snapshotCache = snap;
    }
    return snap;
  }

  private async captureSnapshot(options: RequestOptions): Promise<TmuxCachedSnapshot> {
    const rawPanes = await this.safeRawListPanes(options);
    const liveIds = new Set(rawPanes.map((p) => toTmuxPaneId(p.id)));
    this.tracker.prune(liveIds);

    const probes = this.getProbes();

    // Inspect every pane's foreground processes first with bounded concurrency so all panes share
    // a single `/proc` or `ps` table scan before any `capture-pane` latency can age out the table TTL.
    const inspected = await mapWithConcurrency(rawPanes, SNAPSHOT_PANE_CONCURRENCY, async (raw) => {
      if (options.signal?.aborted) throw new BackendError("aborted", "tmux request aborted");
      const nsPaneId = toTmuxPaneId(raw.id);
      const proc = await this.inspectProcess({
        paneId: nsPaneId,
        panePid: raw.pid,
        paneTty: raw.tty,
        paneCurrentCommand: raw.command,
        paneCurrentPath: raw.cwd,
      });
      const detectedKind = detectTmuxAgentKind(proc, probes);
      return { raw, nsPaneId, proc, detectedKind };
    });

    const enriched = await mapWithConcurrency(inspected, SNAPSHOT_PANE_CONCURRENCY, async (entry) => {
      if (options.signal?.aborted) throw new BackendError("aborted", "tmux request aborted");
      const { raw, proc, detectedKind } = entry;
      if (detectedKind === null) {
        return { ...entry, screenText: null as string | null, agentSession: null };
      }
      const leaderProc =
        (proc.foreground_process_group_id != null
          ? proc.foreground_processes.find((p) => p.pid === proc.foreground_process_group_id)
          : undefined) ?? proc.foreground_processes[0];
      const [screenText, agentSession] = await Promise.all([
        this.execTmux(["capture-pane", "-p", "-t", raw.id], { signal: options.signal })
          .then(({ stdout }) => stdout)
          .catch(() => null),
        resolveLayeredSessionRef({
          agentKind: detectedKind,
          argvSourcePrefix: "tmux",
          isLocal: true,
          readHook: async () => {
            const hookSession = await readTmuxSessionHook(raw.id, this.hookStore);
            return hookSession && hookSession.agent === detectedKind ? hookSession : null;
          },
          foregroundArgv: leaderProc?.argv,
          proc,
          pidContext: { home: this.hookStore.home, env: this.hookStore.env },
          probes,
        }),
      ]);
      return { ...entry, screenText, agentSession };
    });

    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();

    for (const { raw, nsPaneId, proc, detectedKind, screenText, agentSession } of enriched) {
      const nsWorkspaceId = toTmuxWorkspaceId(raw.sessionId);
      const nsTabId = toTmuxTabId(raw.windowId);
      processByPaneId.set(nsPaneId, proc);

      const { state } = this.tracker.observe(nsPaneId, detectedKind, screenText);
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

    return { panes, agents, processByPaneId, fetchedAt: this.now() };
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

/** Factory creating a `TmuxClient` implementing the backend JSON-RPC + subscription surface over local `tmux`. */
export function createTmuxClient(options: TmuxClientOptions = {}): TmuxClient {
  return new TmuxClient(options);
}
