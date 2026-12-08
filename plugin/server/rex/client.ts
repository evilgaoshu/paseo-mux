import { homedir } from "node:os";
import { dispatchBackendRequest, type PaneBackend } from "../backend/pane-backend.js";
import { mergeSubscriptions } from "../backend/observer.js";
import { BackendError, type AgentPromptParams, type BackendSubscription, type RequestOptions, type SubscriptionDescriptor } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  IntegrationListResult,
  PaneListResult,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { listTmuxHookIntegrations } from "../tmux/hooks.js";
import {
  rexAgentPrompt,
  rexClosePane,
  rexCloseTab,
  rexCloseWorkspace,
  rexCreateTab,
  rexCreateWorkspace,
  rexPaneSendKeys,
  rexReadPane,
  rexRenameAgent,
  rexSendText,
  rexStartAgent,
  type RexActionsContext,
} from "./agents.js";
import type { RexHookStoreOptions } from "./hooks.js";
import {
  parseRexPaneTarget,
  parseRexWorkspaceTarget,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
} from "./ids.js";
import {
  createRexObserver,
  DEFAULT_REX_DEBOUNCE_MS,
  type RexObserverSnapshot,
  type RexSpawnFn,
} from "./observer.js";
import {
  asNumber,
  asRecord,
  asString,
  defaultReadProcArgv,
  parseJsonSafe,
  parseProcessPayload,
  parseRexVersionJson,
  rollupStatus,
  type RexPendingLaunch,
  type RexStatusInfo,
} from "./parse.js";
import {
  blockCallJson,
  blockCallPwd,
  enrichProcessArgv,
  type RexBlockInspectContext,
} from "./session-resolve.js";
import { RexSnapshotStore } from "./snapshot.js";
import {
  DEFAULT_HOST_LIST_CACHE_TTL_MS,
  DEFAULT_LOCAL_CACHE_TTL_MS,
  DEFAULT_PROMPT_ENTER_DELAY_MS,
  DEFAULT_REMOTE_CACHE_TTL_MS,
  DEFAULT_REMOTE_COLD_WAIT_MS,
  defaultExecRex,
  expandHomePath,
  isEnoentBinaryError,
  isRexServerUnreachable,
  REMOTE_REX_TIMEOUT_MS,
  resolveRexBin,
  runRexServerFor,
  type RexExecFn,
} from "./transport.js";

export {
  clearRexSessionHook,
  readRexSessionHook,
  rexHookStateDir,
  rexSessionHookFilePath,
  writeRexSessionHook,
  type RexHookStoreOptions,
} from "./hooks.js";
export {
  isRexId,
  isValidRexBlockId,
  isValidRexHost,
  isValidRexSessionId,
  isValidRexUuid,
  isValidRexWindowId,
  parseRexPaneId,
  parseRexPaneTarget,
  parseRexTabId,
  parseRexTabTarget,
  parseRexWorkspaceId,
  parseRexWorkspaceTarget,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  type RexTarget,
} from "./ids.js";
export type { RexChildProcess, RexSpawnFn } from "./observer.js";
export {
  mapRexProgramStatus,
  parseRexFileUrl,
  parseRexHostsJson,
  parseRexVersionJson,
  type RexStatusInfo,
} from "./parse.js";
export {
  defaultRexCandidatePaths,
  isRexServerUnreachable,
  mapRexKeyName,
  resolveRexBin,
  type ResolveRexBinOptions,
  type RexExecFn,
} from "./transport.js";

export interface RexClientOptions {
  /** Path or name of the Superlogical `rex` CLI binary (empty auto-discovers `PATH` and standard Rex install locations). */
  rexBin?: string;
  /** Injectable command runner for offline tests. */
  execRex?: RexExecFn;
  /** Injectable streaming event spawner for offline tests. */
  spawnRex?: RexSpawnFn;
  /** Override `~/.local/state/paseo-mux/rex-sessions` for `$REX_BLOCK` hooks. */
  hookStateDir?: string;
  /** Override home directory for tests. */
  home?: string;
  /** Override environment variables for tests. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Override platform for binary discovery tests. */
  platform?: NodeJS.Platform;
  /** Discover configured remote Rex hosts via `rex hosts list --json` (default `true`). */
  includeRemoteHosts?: boolean;
  /** Snapshot cache TTL for local host in ms (default 1500ms in production, 0ms with injected `execRex`). */
  localCacheTtlMs?: number;
  /** Snapshot cache TTL for remote hosts in ms (default 15000ms in production, 0ms with injected `execRex`). */
  remoteCacheTtlMs?: number;
  /** Max time a cold remote host refresh blocks the caller before returning cached/empty while warming in background. */
  remoteColdWaitMs?: number;
  /** Cache TTL for `rex hosts list --json` in ms (default 15000ms in production, 0ms with injected `execRex`). */
  hostListCacheTtlMs?: number;
  /** Event reconcile debounce in ms (default 80ms). */
  debounceMs?: number;
  /** Delay between paste event and Enter key on `agent.prompt` (default 80ms). */
  promptEnterDelayMs?: number;
  /** Optional `/proc/<pid>/cmdline` argv enricher (injectable for deterministic tests). */
  readProcArgv?: (pid: number) => Promise<string[] | null>;
}

/**
 * Superlogical `Rex` CLI backend implementing `PaneBackendClient`.
 * Enforces `--autostart=false` + `REX_AUTOSTART=0` on every call and validates `rex version --json`
 * so Debian/Fedora Perl `(R)?ex` is never misidentified as Superlogical Rex.
 */
export class RexClient implements PaneBackend {
  private readonly explicitRexBin: string | null;
  private resolvedRexBin: string | null = null;
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly execRex: RexExecFn;
  private readonly spawnRex?: RexSpawnFn;
  private readonly hookOpts: RexHookStoreOptions;
  private readonly debounceMs: number;
  private readonly readProcArgv: (pid: number) => Promise<string[] | null>;
  private readonly customNames = new Map<string, string | null>();
  private readonly revisionByBlock = new Map<string, number>();
  private readonly pendingLaunches = new Map<string, RexPendingLaunch>();
  private readonly inspectCtx: RexBlockInspectContext;
  private readonly snapshots: RexSnapshotStore;
  private readonly actionsCtx: RexActionsContext;
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly activeSubscriptions = new Set<() => void>();

  constructor(options: RexClientOptions = {}) {
    this.homeDir = options.home ?? homedir();
    this.platform = options.platform ?? process.platform;
    this.explicitRexBin = options.rexBin?.trim() ? expandHomePath(options.rexBin.trim(), this.homeDir) : null;
    this.baseEnv = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };
    const baseExec: RexExecFn =
      options.execRex ??
      defaultExecRex(
        () => this.resolveBin(),
        () => {
          if (!this.explicitRexBin) this.resolvedRexBin = null;
        },
        this.baseEnv,
      );
    this.execRex = (args, execOpts) => {
      const signal = this.effectiveSignal(execOpts?.signal);
      if (signal.aborted) {
        return Promise.reject(new BackendError("aborted", "rex request aborted"));
      }
      return baseExec(args, { ...execOpts, signal });
    };
    this.spawnRex = options.spawnRex;
    this.hookOpts = {
      hookStateDir: options.hookStateDir,
      home: options.home,
      env: options.env,
    };
    const injectedRunner = Boolean(options.execRex);
    const includeRemoteHosts = options.includeRemoteHosts ?? true;
    const localCacheTtlMs = options.localCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_LOCAL_CACHE_TTL_MS);
    const remoteCacheTtlMs = options.remoteCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_REMOTE_CACHE_TTL_MS);
    const remoteColdWaitMs = options.remoteColdWaitMs ?? (injectedRunner ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REMOTE_COLD_WAIT_MS);
    const hostListCacheTtlMs = options.hostListCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_HOST_LIST_CACHE_TTL_MS);
    this.debounceMs = options.debounceMs ?? DEFAULT_REX_DEBOUNCE_MS;
    const promptEnterDelayMs = options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS;
    this.readProcArgv = options.readProcArgv ?? (injectedRunner ? async () => null : defaultReadProcArgv);

    const runServerFor = (
      host: string | null,
      args: readonly string[],
      execOpts?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number },
    ) => runRexServerFor(this.execRex, this.baseEnv, host, args, execOpts);

    this.inspectCtx = {
      runServerFor,
      hookOpts: this.hookOpts,
      readProcArgv: this.readProcArgv,
      customNames: this.customNames,
      revisionByBlock: this.revisionByBlock,
      pendingLaunches: this.pendingLaunches,
    };
    this.snapshots = new RexSnapshotStore({
      inspectCtx: this.inspectCtx,
      runServerFor,
      effectiveSignal: (sig) => this.effectiveSignal(sig),
      disposeSignal: this.disposeController.signal,
      isDisposed: () => this.disposed,
      includeRemoteHosts,
      localCacheTtlMs,
      remoteCacheTtlMs,
      remoteColdWaitMs,
      hostListCacheTtlMs,
    });
    this.actionsCtx = {
      runServerFor,
      snapshots: this.snapshots,
      inspectCtx: this.inspectCtx,
      hookOpts: this.hookOpts,
      customNames: this.customNames,
      pendingLaunches: this.pendingLaunches,
      promptEnterDelayMs,
      nextRevision: (paneKey) => this.nextRevision(paneKey),
      agentGet: (target, reqOpts) => this.agentGet(target, reqOpts),
    };
  }

  private effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  /** Terminate all active event subscriptions and abort any in-flight or background Rex commands. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeController.abort(new BackendError("aborted", "rex client disposed"));
    for (const close of [...this.activeSubscriptions]) {
      close();
    }
    this.activeSubscriptions.clear();
    this.snapshots.clearCaches();
  }

  private async resolveBin(): Promise<string> {
    if (this.explicitRexBin) return this.explicitRexBin;
    if (this.resolvedRexBin) return this.resolvedRexBin;
    const found = await resolveRexBin({
      home: this.homeDir,
      env: this.baseEnv,
      platform: this.platform,
    });
    if (found) {
      this.resolvedRexBin = found;
      return found;
    }
    return "rex";
  }

  private nextRevision(paneKey: string): number {
    const next = (this.revisionByBlock.get(paneKey) ?? 0) + 1;
    this.revisionByBlock.set(paneKey, next);
    return next;
  }

  /** Probe Rex installation (rejecting Perl `(R)?ex`) and live server status without autostarting. */
  async rexStatus(options: RequestOptions = {}): Promise<RexStatusInfo> {
    let version: string | null = null;
    try {
      const { stdout } = await this.execRex(["version", "--json"], {
        signal: options.signal,
        env: this.baseEnv,
      });
      version = parseRexVersionJson(stdout);
      if (!version) {
        return {
          installed: false,
          running: false,
          version: null,
          sessions: 0,
          blocks: 0,
          diagnostic: "Found non-Superlogical rex binary (expected JSON from 'rex version --json')",
        };
      }
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        blocks: 0,
        diagnostic: isEnoentBinaryError(error)
          ? "rex binary not found on PATH or standard install locations"
          : `rex version check failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    try {
      const { stdout } = await this.inspectCtx.runServerFor(null, ["server", "status", "--json"], {
        signal: options.signal,
      });
      const statusObj = asRecord(parseJsonSafe(stdout));
      const reportedSessions = asNumber(statusObj?.sessions) ?? asNumber(statusObj?.session_count);
      const reportedBlocks = asNumber(statusObj?.blocks) ?? asNumber(statusObj?.block_count);
      const localSessions =
        reportedSessions === undefined
          ? (await this.snapshots.rawListSessionsFor(null, options).catch(() => [])).length
          : reportedSessions;
      const localBlocks =
        reportedBlocks === undefined
          ? (await this.snapshots.rawListBlocksFor(null, options).catch(() => [])).length
          : reportedBlocks;
      const cachedRemote = this.snapshots.cachedRemoteCounts();
      this.snapshots.warmRemoteHostsInBackground();
      return {
        installed: true,
        running: true,
        version: asString(statusObj?.rex_version)?.trim() || asString(statusObj?.version)?.trim() || version,
        sessions: localSessions + cachedRemote.sessions,
        blocks: localBlocks + cachedRemote.blocks,
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (isRexServerUnreachable(error)) {
        return {
          installed: true,
          running: false,
          version,
          sessions: 0,
          blocks: 0,
          diagnostic: "Rex installed (no active Rex server running)",
        };
      }
      return {
        installed: true,
        running: false,
        version,
        sessions: 0,
        blocks: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/health probe. Throws `rex_unavailable` if Rex is not installed or stopped. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.rexStatus(options);
    if (!status.installed || !status.running) {
      throw new BackendError("rex_unavailable", status.diagnostic ?? "Rex server is unavailable");
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: cleanVer,
      protocol: 1,
      capabilities: {
        backend: "rex",
        rexVersion: status.version,
        running: status.running,
        sessions: status.sessions,
        blocks: status.blocks,
      },
    };
  }

  /** Report status of installed lightweight session hooks (Rex natively supports OSC 7501/7577 too). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listTmuxHookIntegrations({
      home: this.hookOpts.home,
      env: this.hookOpts.env,
    });
    return {
      type: "integration_list",
      integrations: integrations.map((item) => ({
        ...item,
        label: item.label.replace("(tmux hook)", "(rex)"),
      })),
    };
  }

  /** Route a `BackendParams` request to the typed operations below. */
  async request(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<unknown> {
    return dispatchBackendRequest(this, "Rex", method, params, options);
  }

  /**
   * Push-based subscription backed by `rex --autostart=false events --all --json` (`-S <host>` for remote hosts).
   * Pane/workspace-scoped subscriptions run on their own host; unscoped ones (`pane.updated`, ...) follow every host the
   * scoped ones name, so a chat bound to a remote pane watches that host rather than the local server. With no scoped
   * subscription at all everything runs against the local server.
   */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal } = {},
  ): BackendSubscription {
    if (this.disposed) {
      const empty = (async function* () {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    }
    const signal = this.effectiveSignal(options.signal);
    const byHost = new Map<string | null, SubscriptionDescriptor[]>();
    const unscoped: SubscriptionDescriptor[] = [];
    for (const sub of subscriptions) {
      const parsed =
        (typeof sub.pane_id === "string" ? parseRexPaneTarget(sub.pane_id) : null) ??
        (typeof sub.workspace_id === "string" ? parseRexWorkspaceTarget(sub.workspace_id) : null);
      if (!parsed) {
        unscoped.push(sub);
        continue;
      }
      const list = byHost.get(parsed.host);
      if (list) list.push(sub);
      else byHost.set(parsed.host, [sub]);
    }
    if (byHost.size === 0) byHost.set(null, []);
    const streams = [...byHost].map(([server, scoped]) => this.observeHost(server, [...scoped, ...unscoped], signal));
    const merged = mergeSubscriptions(streams, signal);
    const close = () => {
      this.activeSubscriptions.delete(close);
      merged.close();
    };
    this.activeSubscriptions.add(close);
    const iterator = (async function* () {
      try {
        yield* merged;
      } finally {
        close();
      }
    })();
    return { [Symbol.asyncIterator]: () => iterator, close };
  }

  private observeHost(server: string | null, subscriptions: SubscriptionDescriptor[], signal?: AbortSignal): BackendSubscription {
    return createRexObserver({
      rexBin: this.explicitRexBin ?? "rex",
      resolveRexBin: this.spawnRex ? undefined : () => this.resolveBin(),
      server,
      env: this.baseEnv,
      spawnRex: this.spawnRex,
      snapshot: (snapSignal) =>
        server
          ? this.snapshots.fetchHostSnapshot(server, { signal: snapSignal }).then((snap) => ({ panes: snap.panes, agents: snap.agents }))
          : this.snapshotState({ signal: snapSignal }),
      subscriptions,
      signal,
      debounceMs: this.debounceMs,
    });
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const snap = await this.snapshots.fullSnapshot(options);

    const workspaces = snap.sessions.map((session, idx) => {
      const wsId = toRexWorkspaceId(session.id, session.host);
      const wsPanes = snap.panes.filter((p) => p.workspace_id === wsId);
      const wsWindows = snap.windows.filter((w) => w.host === session.host && w.sessionId === session.id);
      const activeWin = wsWindows.find((w) => w.active) ?? wsWindows[0];
      return {
        workspace_id: wsId,
        number: idx + 1,
        label: session.label || session.id.slice("session:".length),
        focused: wsPanes.some((p) => p.focused),
        pane_count: wsPanes.length,
        tab_count: wsWindows.length || 1,
        active_tab_id: activeWin ? toRexTabId(activeWin.id, session.host) : (wsPanes[0]?.tab_id ?? null),
        agent_status: rollupStatus(wsPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "workspace_list", workspaces };
  }

  createWorkspace(params: { cwd?: string; label?: string }, options: RequestOptions = {}): Promise<WorkspaceCreatedResult> {
    return rexCreateWorkspace(this.actionsCtx, params, options);
  }

  closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return rexCloseWorkspace(this.actionsCtx, workspaceId, options);
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const snap = await this.snapshots.fullSnapshot(options);
    const tabs = snap.windows.map((win) => {
      const wsId = toRexWorkspaceId(win.sessionId, win.host);
      const tabId = toRexTabId(win.id, win.host);
      const tabPanes = snap.panes.filter((p) => p.tab_id === tabId);
      return {
        tab_id: tabId,
        workspace_id: wsId,
        number: win.index + 1,
        label: win.label || `Window ${win.index + 1}`,
        focused: win.active || tabPanes.some((p) => p.focused),
        pane_count: tabPanes.length,
        agent_status: rollupStatus(tabPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "tab_list", tabs };
  }

  createTab(params: { workspaceId?: string; cwd?: string; label?: string }, options: RequestOptions = {}): Promise<TabCreatedResult> {
    return rexCreateTab(this.actionsCtx, params, options);
  }

  closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return rexCloseTab(this.actionsCtx, tabId, options);
  }

  closePane(paneId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return rexClosePane(this.actionsCtx, paneId, options);
  }

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.snapshotState(options);
    return { type: "pane_list", panes };
  }

  /**
   * Live by default: identity checks (validation, restart, launch) must not see a pid that outlived an agent restart
   * by a cache TTL. Only overview reads (`cached`, e.g. cross-backend dedup probes) may use the snapshot cache.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (cached) {
      const hit = this.snapshots.getCachedProcessInfo(paneId, target.host);
      if (hit) {
        return { type: "pane_process_info", process_info: hit };
      }
    }
    const block = await this.snapshots.resolveBlockTarget(paneId, options, !cached);
    const [procRaw, pwd] = await Promise.all([
      blockCallJson(this.inspectCtx.runServerFor, block.host, block.sessionId, block.id, "process", options),
      blockCallPwd(this.inspectCtx.runServerFor, block.host, block.sessionId, block.id, options),
    ]);
    const proc = parseProcessPayload(toRexPaneId(block.id, block.host), procRaw, pwd);
    if (!block.host) {
      await enrichProcessArgv(this.readProcArgv, proc);
    }
    return {
      type: "pane_process_info",
      process_info: proc,
    };
  }

  readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    return rexReadPane(this.actionsCtx, paneId, params, options);
  }

  paneSendKeys(paneId: string, keys: readonly string[], options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return rexPaneSendKeys(this.actionsCtx, paneId, keys, options);
  }

  sendText(
    paneId: string,
    text: string,
    options: RequestOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    return rexSendText(this.actionsCtx, paneId, text, options, bracketed);
  }

  /**
   * With `terminalId` (a session validating its bound pane) the list is read live from the pane's own host, bypassing
   * the overview cache, and a remote host that cannot be reached throws instead of yielding an empty list: an outage
   * must surface as a disconnect, never as "agent unavailable".
   */
  async agentList(options: RequestOptions = {}, terminalId?: string): Promise<AgentListResult> {
    const target = terminalId ? parseRexPaneTarget(terminalId) : null;
    if (target) return { type: "agent_list", agents: await this.snapshots.liveAgentsFor(target, options) };
    const { agents } = await this.snapshotState(options);
    return { type: "agent_list", agents };
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const parsed = parseRexPaneTarget(target);
    const nsTarget = parsed ? toRexPaneId(parsed.id, parsed.host) : target;
    // Prompt readiness checks (working/blocked) read live state, never the overview cache.
    const agents = parsed
      ? await this.snapshots.liveAgentsFor(parsed, options)
      : (await this.snapshotState(options)).agents;
    const found = agents.find(
      (a) => a.pane_id === nsTarget || a.terminal_id === nsTarget || a.name === target,
    );
    if (!found) throw new BackendError("agent_not_found", `Rex agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    return rexRenameAgent(this.actionsCtx, target, name, options);
  }

  startAgent(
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
    return rexStartAgent(this.actionsCtx, params, options);
  }

  agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    return rexAgentPrompt(this.actionsCtx, params, options);
  }

  /** Capture full pane + agent snapshot across local and configured remote Rex hosts. */
  async snapshotState(options: RequestOptions = {}): Promise<RexObserverSnapshot> {
    const snap = await this.snapshots.fullSnapshot(options);
    return { panes: snap.panes, agents: snap.agents };
  }
}

/** Factory creating a `RexClient` implementing `PaneBackendClient` over Superlogical `rex`. */
export function createRexClient(options: RexClientOptions = {}): RexClient {
  return new RexClient(options);
}
