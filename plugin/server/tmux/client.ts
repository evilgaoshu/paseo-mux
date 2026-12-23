import {
  dispatchBackendRequest,
  type BackendCapabilities,
  type BackendMethod,
  type BackendParams,
  type BackendResults,
  type ClosePaneOptions,
  type GuardedSendKeysOptions,
  type PaneBackend,
  type SendKeysOptions,
  type SendTextOptions,
  type StartAgentParams,
} from "../backend/pane-backend.js";
import { sleep } from "../backend/async.js";
import { DisposeScope } from "../backend/dispose-scope.js";
import { SharedObserverHub } from "../backend/observer-hub.js";
import type { LocalProcessIdentityReader } from "../backend/process-identity.js";
import { runBestEffortGuardedSendKeys } from "../backend/guarded-write.js";
import {
  BackendError,
  isAbortedOrRetiredError,
  type AgentPromptParams,
  type BackendProbeFailureReason,
  type BackendSubscription,
  type RequestOptions,
  type SubscriptionDescriptor,
} from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  GuardedSendKeysResult,
  IntegrationListResult,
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
import type { HookStatusResolution } from "../../shared/observability.js";
import type { HookStatusComparison } from "../../shared/rpc.js";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import type { ActiveHookPermissionLookup } from "../backend/hook-status.js";
import { TmuxStateTracker } from "./detect.js";
import { readTtyInputMode, type TtyInputModeReader } from "./launch-settle.js";
import type { TmuxHookShadowTracker } from "./hook-shadow.js";
import { listTmuxHookIntegrations, type TmuxHookStoreOptions } from "./hooks.js";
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
import { createPollObserver, DEFAULT_POLL_MS, type PollObserverSnapshot } from "../backend/poll-observer.js";
import { createTmuxProcessInspector, type ProcessInspectDeps, type TmuxProcessInspector } from "./process.js";
import {
  createRawTmuxExec,
  createTmuxExec,
  isEnoentBinaryError,
  isNoServerError,
  rawListSessions,
  safeRawListPanes,
  tmuxPaneWriteBlockReason,
  type RawTmuxPane,
  type TmuxExecFn,
} from "./exec.js";
import { DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS, TmuxSnapshotStore } from "./snapshot.js";
import { TmuxPaneProcesses } from "./pane-process.js";
import { TmuxLayout } from "./layout.js";
import { deleteTmuxBuffer, TmuxPaneIo } from "./pane-io.js";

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
export { TMUX_FIELD_SEP, type TmuxExecFn } from "./exec.js";
export { DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS } from "./snapshot.js";

const DEFAULT_PROMPT_ENTER_DELAY_MS = 120;

export interface TmuxClientOptions {
  /** Path or name of the tmux executable (default `"tmux"`). */
  tmuxBin?: string;
  /** Injectable tmux command runner for deterministic offline tests. */
  execTmux?: TmuxExecFn;
  /** Injectable foreground process inspector for offline tests. */
  inspectProcess?: TmuxProcessInspector;
  /** Injectable local process instance ID reader (default `/proc/<pid>/stat` or `/bin/ps`). */
  readProcessInstanceId?: LocalProcessIdentityReader;
  /** Injectable local process start-time reader (ms since epoch) for tmux hook shadow validation. */
  readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  /** Injectable shadow-mode hook status comparator (for tests). */
  hookShadow?: TmuxHookShadowTracker;
  /** Experimental opt-in (default `false`): prefer validated local lifecycle hook events over screen detection for status. */
  preferHookStatus?: boolean | (() => boolean);
  /** Bounded timeout (ms) for hook-first status reads (default 500ms; `0` disables). */
  hookStatusTimeoutMs?: number;
  /** Optional agent-neutral lookup for active synchronous hook permission waits. */
  getActiveHookPermission?: ActiveHookPermissionLookup;
  /** Partial deps forwarded to the default Linux `/proc` / `ps` inspector. */
  processDeps?: Partial<ProcessInspectDeps>;
  /** Injectable terminal input mode reader (default `stty`), used while an agent is launching. */
  readTtyInputMode?: TtyInputModeReader;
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
  /** Injectable realpath for tests (used when comparing observed pane cwd against requested cwd). */
  realpath?: (path: string) => Promise<string>;
  /** Process/PID probe table injected from the harness registry (defaults to registered probes). */
  probes?: AgentProbeTable;
}

export interface TmuxStatusInfo {
  installed: boolean;
  running: boolean;
  version: string | null;
  sessions: number;
  reason?: BackendProbeFailureReason;
  diagnostic?: string;
}

/**
 * The backend-compatible client backed by local `tmux`.
 * Implements the exact JSON-RPC `request(method, params, options)` + `subscribe(...)` + typed
 * helper surface of `SocketBackendClient` so `CompositeBackend` can compose herdr-core, Rex and tmux side by side.
 *
 * A thin facade: command execution and `list-*` parsing live in `exec.ts`, the snapshot cache in `snapshot.ts`,
 * process info/identity in `pane-process.ts`, workspace/tab/pane layout in `layout.ts`, and pane I/O in `pane-io.ts`.
 */
export class TmuxClient implements PaneBackend {
  private readonly execTmux: TmuxExecFn;
  private readonly hookStore: TmuxHookStoreOptions;
  private readonly observerPollMs: number;
  private readonly explicitProbes?: AgentProbeTable;
  private readonly tracker = new TmuxStateTracker();
  private readonly scope = new DisposeScope();
  private readonly observerHub = new SharedObserverHub();
  private readonly snapshots: TmuxSnapshotStore;
  private readonly processes: TmuxPaneProcesses;
  private readonly layout: TmuxLayout;
  private readonly paneIo: TmuxPaneIo;

  constructor(options: TmuxClientOptions = {}) {
    const tmuxBin = options.tmuxBin ?? "tmux";
    const rawExecTmux = createRawTmuxExec({
      tmuxBin,
      execTmux: options.execTmux,
    });
    this.execTmux = createTmuxExec({
      tmuxBin,
      execTmux: rawExecTmux,
      effectiveSignal: (signal) => this.scope.effectiveSignal(signal),
      abortError: (fallbackMessage, signal) => this.scope.abortError(fallbackMessage, signal),
    });
    const inspectProcess = options.inspectProcess ?? createTmuxProcessInspector(options.processDeps);
    this.hookStore = options.hookStore ?? {};
    this.observerPollMs = options.observerPollMs ?? DEFAULT_POLL_MS;
    this.explicitProbes = options.probes;
    const getProbes = () => this.getProbes();
    this.snapshots = new TmuxSnapshotStore({
      execTmux: this.execTmux,
      tracker: this.tracker,
      inspectProcess,
      hookStore: this.hookStore,
      getProbes,
      readTtyInputMode: options.readTtyInputMode ?? readTtyInputMode,
      scope: this.scope,
      ttlMs: Math.max(0, options.snapshotCacheTtlMs ?? DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS),
      now: options.now ?? Date.now,
      readProcessStartTimeMs: options.readProcessStartTimeMs,
      hookShadow: options.hookShadow,
      preferHookStatus: options.preferHookStatus,
      hookStatusTimeoutMs: options.hookStatusTimeoutMs,
      getActiveHookPermission: options.getActiveHookPermission,
    });
    this.processes = new TmuxPaneProcesses({
      execTmux: this.execTmux,
      inspectProcess,
      readProcessInstanceId: options.readProcessInstanceId,
      snapshots: this.snapshots,
    });
    const sleepFn = options.sleep ?? sleep;
    this.layout = new TmuxLayout({
      execTmux: this.execTmux,
      snapshots: this.snapshots,
      processes: this.processes,
      scope: this.scope,
      now: options.now,
      sleep: (ms, signal) => sleepFn(ms, this.scope.effectiveSignal(signal)),
      realpath: options.realpath,
    });
    this.paneIo = new TmuxPaneIo({
      execTmux: this.execTmux,
      deleteBuffer: (bufName) => deleteTmuxBuffer(rawExecTmux, bufName),
      tracker: this.tracker,
      snapshots: this.snapshots,
      layout: this.layout,
      processes: this.processes,
      inspectProcess,
      getProbes,
      promptEnterDelayMs: options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS,
      sleep: sleepFn,
    });
  }

  private getProbes(): AgentProbeTable {
    return this.explicitProbes ?? getDefaultAgentProbes();
  }

  capabilities(_paneId?: string): BackendCapabilities {
    return {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach: true,
      ansiScreenRead: true,
      nativeInterrupt: false,
      resetTerminal: false,
      liveSessionRef: false,
      requireRecognisedInputBox: false,
    };
  }

  /** Drop cached snapshots so the next read observes updated runtime settings immediately. */
  invalidateSnapshots(): void {
    this.snapshots.invalidate();
  }

  /** Stop all active polling subscriptions and abort any in-flight tmux commands. Idempotent. */
  dispose(reason?: BackendError): void {
    if (this.scope.disposed) return;
    this.scope.dispose(reason ?? new BackendError("aborted", "tmux client disposed"));
    this.observerHub.dispose();
    // Drop cached snapshots; the generation bump keeps a fetch already in flight from caching its result.
    this.snapshots.invalidate();
  }

  /** Probe tmux installation and whether a tmux server currently has live sessions. */
  async tmuxStatus(options: RequestOptions = {}): Promise<TmuxStatusInfo> {
    let versionText: string;
    try {
      const { stdout } = await this.execTmux(["-V"], { signal: options.signal });
      versionText = stdout.trim();
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      const notInstalled = isEnoentBinaryError(error);
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        reason: notInstalled ? "not_installed" : "failed",
        diagnostic: notInstalled
          ? "tmux binary not found on PATH"
          : `tmux probe failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const headerMatch = /^tmux\s+(\S+)/i.exec(versionText);
    if (!headerMatch) {
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        reason: "failed",
        diagnostic: `tmux -V returned unexpected output${versionText ? `: ${versionText.slice(0, 120)}` : ""}`,
      };
    }
    const versionMatch = /tmux\s+([0-9][^\s]*)/i.exec(versionText);
    const version = versionMatch ? versionMatch[1]! : headerMatch[1]!;

    try {
      const sessions = await rawListSessions(this.execTmux, options);
      return { installed: true, running: sessions.length > 0, version, sessions: sessions.length };
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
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
        reason: "failed",
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Version/protocol probe. Throws if `tmux` is not installed or probe failed. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.tmuxStatus(options);
    if (!status.installed) {
      throw new BackendError(
        status.reason === "not_installed" ? "tmux_not_installed" : "tmux_unavailable",
        status.diagnostic ?? "tmux is not installed",
        { healthReason: status.reason ?? "failed" },
      );
    }
    if (status.reason === "failed") {
      throw new BackendError("tmux_unavailable", status.diagnostic ?? "tmux probe failed", {
        healthReason: "failed",
      });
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
    if (this.scope.disposed) {
      const empty = (async function* () {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    }
    const pollMs = options.pollMs ?? this.observerPollMs;
    return this.observerHub.subscribe(
      "local",
      subscriptions,
      (upstreamSignal) =>
        createPollObserver(this, {
          signal: upstreamSignal,
          pollMs,
          onActivity: this.snapshots.onActivity,
        }),
      { signal: this.scope.effectiveSignal(options.signal) },
    );
  }

  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listTmuxHookIntegrations(this.hookStore);
    return { type: "integration_list", integrations };
  }

  listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    return this.layout.listWorkspaces(options);
  }

  createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    return this.layout.createWorkspace(params, options);
  }

  closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return this.layout.closeWorkspace(workspaceId, options);
  }

  listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    return this.layout.listTabs(options);
  }

  createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    return this.layout.createTab(params, options);
  }

  closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return this.layout.closeTab(tabId, options);
  }

  listPanes(options: RequestOptions = {}, fresh = false, paneId?: string): Promise<PaneListResult> {
    return this.layout.listPanes(options, fresh, paneId);
  }

  closePane(paneId: string, options: ClosePaneOptions = {}): Promise<{ type: "ok" }> {
    return this.layout.closePane(paneId, options);
  }

  async agentList(options: RequestOptions = {}, terminalId?: string, paneOnly = false): Promise<AgentListResult> {
    if (paneOnly && terminalId) {
      const rawTarget = parseTmuxPaneId(terminalId);
      if (rawTarget) {
        const agent = await this.snapshots.getPaneAgent(rawTarget, options);
        return { type: "agent_list", agents: agent ? [agent] : [] };
      }
    }
    const snap = await this.snapshots.get(options, Boolean(terminalId));
    if (terminalId) {
      const rawTarget = parseTmuxPaneId(terminalId);
      if (rawTarget) {
        const nsTarget = toTmuxPaneId(rawTarget);
        const targetProc = snap.processByPaneId.get(nsTarget);
        const targetState = snap.paneStateByPaneId.get(nsTarget);
        const targetAgent = snap.agents.find((a) => a.pane_id === nsTarget);
        if (targetProc?.foreground_unknown && !targetState?.paneDead && (!targetAgent || targetAgent.stale)) {
          throw new BackendError("unavailable", `Could not inspect foreground process for tmux pane ${nsTarget}`);
        }
      }
    }
    return { type: "agent_list", agents: snap.agents };
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const found = await this.snapshots.getAgent(target, options);
    if (!found) throw new BackendError("agent_not_found", `tmux agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  renameAgent(
    target: string,
    name: string | null,
    options: RequestOptions = {},
  ): Promise<AgentInfoResult> {
    return this.paneIo.renameAgent(target, name, options);
  }

  getProcessInfo(paneId: string, options: RequestOptions = {}): Promise<PaneProcessInfo> {
    return this.processes.getProcessInfo(paneId, options);
  }

  /**
   * Live by default so validation, restart, and launch checks never see stale PIDs.
   * With `cached = true` (overview reads and cross-backend dedup), serves from the recent
   * `snapshotState()` cache (or coalesced snapshot) without spawning extra `list-panes` / process probes.
   */
  paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    return this.processes.paneProcessInfo(paneId, options, cached);
  }

  inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    return this.processes.inspectProcessIdentity(paneId, options, cached);
  }

  readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    return this.paneIo.readPane(paneId, params, options);
  }

  paneSendKeys(
    paneId: string,
    keys: readonly string[],
    options: SendKeysOptions = {},
  ): Promise<{ type: "ok" }> {
    return this.paneIo.paneSendKeys(paneId, keys, options);
  }

  async guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options: GuardedSendKeysOptions = {},
  ): Promise<GuardedSendKeysResult> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw this.scope.abortError("guardedSendKeys aborted before verification", effective);
    }
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: `Invalid tmux pane_id: ${paneId}`,
      };
    }
    const reqOptions: RequestOptions = options.signal ? { signal: options.signal } : {};
    let pane: RawTmuxPane | undefined;
    try {
      const rawPanes = await safeRawListPanes(this.execTmux, reqOptions);
      pane = rawPanes.find((p) => p.id === rawPane);
    } catch (error) {
      if (
        isAbortedOrRetiredError(error) ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw error;
      }
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: `Could not verify tmux pane state before sending keys: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!pane) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: `tmux pane not found: ${paneId}`,
      };
    }
    const blockReason = tmuxPaneWriteBlockReason(toTmuxPaneId(pane.id), pane);
    if (blockReason) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: blockReason,
      };
    }
    const result = await runBestEffortGuardedSendKeys(this, paneId, expectedScreenHash, keys, options);
    if (result.type === "ok" && options.markPromptSubmitted) {
      this.tracker.markPromptSubmitted(paneId);
      this.snapshots.invalidate();
    }
    return result;
  }

  sendText(
    paneId: string,
    text: string,
    options: SendTextOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    return this.paneIo.sendText(paneId, text, options, bracketed);
  }

  startAgent(
    params: StartAgentParams,
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    return this.paneIo.startAgent(params, options);
  }

  /** Safe prompt delivery matching the backend's `agent.prompt` pre-write validation contract (see `TmuxPaneIo.agentPrompt`). */
  agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    return this.paneIo.agentPrompt(params, options);
  }

  /** Capture full pane + detected-agent state in one coherent pass (short TTL + single-flight cached unless `fresh`). */
  snapshotState(options: RequestOptions = {}, fresh = false): Promise<PollObserverSnapshot> {
    return this.snapshots.snapshotState(options, fresh);
  }

  /** Privacy-safe tmux hook-vs-screen shadow comparison counters, or `null` before any observation. */
  getHookStatusComparison(): HookStatusComparison | null {
    return this.snapshots.getHookStatusComparison();
  }

  /** Privacy-safe opt-in hook-first status resolution counters, or `null` before any evaluation. */
  getHookStatusResolution(): HookStatusResolution | null {
    return this.snapshots.getHookStatusResolution();
  }
}

/** Factory creating a `TmuxClient` implementing the backend JSON-RPC + subscription surface over local `tmux`. */
export function createTmuxClient(options: TmuxClientOptions = {}): TmuxClient {
  return new TmuxClient(options);
}
