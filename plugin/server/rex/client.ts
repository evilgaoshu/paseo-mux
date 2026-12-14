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
} from "../backend/pane-backend.js";
import { runBestEffortGuardedSendKeys } from "../backend/guarded-write.js";
import type { HookStatusResolution } from "../../shared/observability.js";
import { DisposeScope } from "../backend/dispose-scope.js";
import { mergeSubscriptions } from "../backend/observer.js";
import { SharedObserverHub } from "../backend/observer-hub.js";
import {
  BackendError,
  isAbortedOrRetiredError,
  type AgentPromptParams,
  type BackendProbeFailureReason,
  type BackendSubscription,
  type RequestOptions,
  type SubscriptionDescriptor,
  type SubscriptionEventEnvelope,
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
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { listHookIntegrations } from "../backend/hook-store.js";
import {
  clearRexSessionHook,
  readRexSessionHook,
  rexEventsStateDir,
  rexHookStateDir,
  rexSessionHookFilePath,
  writeRexSessionHook,
  type RexHookStoreOptions,
} from "./hooks.js";
import {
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
import {
  createRexObserver,
  DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS,
  DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS,
  type RexChildProcess,
  type RexObserverSnapshot,
  type RexSpawnFn,
} from "./observer.js";
import { isEnoentBinaryError, isRexServerUnreachable } from "./transport.js";
import {
  asNumber,
  asRecord,
  asString,
  parseJsonSafe,
  parseRexVersionJson,
  rexPaneWriteBlockReason,
} from "./parse.js";
import {
  parseRexServerRestoreDisabled,
  RexBlockRegistry,
  RexTransport,
  resolveRexCoreConfig,
  type RexClientOptions,
  type RexCoreConfig,
} from "./core.js";
import { RexHostSnapshots } from "./snapshot.js";
import { RexInspector } from "./session-resolve.js";
import { RexAgents } from "./agents.js";
export {
  REX_BLOCK_EVENT_ARGV_MAX_BYTES,
  REX_BLOB_READ_MAX_CHUNKS,
  REX_CAPTURE_TAIL_WINDOW_BYTES,
  REX_FORMAT_MAX_BYTES,
  REX_VISIBLE_TAIL_WINDOW_BYTES,
  DEFAULT_VISIBLE_MAX_LINES,
  isRexServerUnreachable,
  defaultRexCandidatePaths,
  resolveRexBin,
  type RexExecFn,
  type ResolveRexBinOptions,
} from "./transport.js";
export {
  parseRexVersionJson,
  parseRexHostsJson,
  parseRexFileUrl,
  parseRexFormatPayload,
  parseRexBlobReadPayload,
  parseRexSizePayload,
  parseRexModesPayload,
  parseRexInputModePayload,
  isRexPasswordInputMode,
  rexPaneWriteBlockReason,
  rexBlockLabelName,
  sliceTailLines,
  mapRexKeyName,
  type RexFormatPayload,
  type RexBlobReadPayload,
  type RexTerminalSize,
  type RexTerminalModes,
  type RexInputMode,
} from "./parse.js";
export { classifyRexProgramStatus, mapRexProgramStatus } from "./parse-inspect.js";
export type { RexClientOptions } from "./core.js";

export {
  clearRexSessionHook,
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
  readRexSessionHook,
  REX_ID_PREFIX,
  rexEventsStateDir,
  rexFocusArgs,
  rexFocusCommand,
  rexHookStateDir,
  rexSessionHookFilePath,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  writeRexSessionHook,
  type RexChildProcess,
  type RexHookStoreOptions,
  type RexSpawnFn,
  type RexTarget,
};

export interface RexStatusInfo {
  installed: boolean;
  running: boolean;
  version: string | null;
  /** Local Rex session count. */
  sessions: number;
  /** Local Rex block count. */
  blocks: number;
  /** Cached remote Rex session count across already-cached remote hosts; omitted when unknown. */
  remoteSessions?: number;
  /** Cached remote Rex block count across already-cached remote hosts; omitted when unknown. */
  remoteBlocks?: number;
  reason?: BackendProbeFailureReason;
  diagnostic?: string;
}

function emptySubscription(): BackendSubscription {
  const empty: AsyncIterator<SubscriptionEventEnvelope> = {
    next: () => Promise.resolve({ value: undefined, done: true }),
    return: () => Promise.resolve({ value: undefined, done: true }),
  };
  return { [Symbol.asyncIterator]: () => empty, close: () => {} };
}

/**
 * Superlogical `Rex` CLI backend implementing `PaneBackendClient`.
 * Enforces `--autostart=false` + `REX_AUTOSTART=0` on every call and validates `rex version --json`
 * so Debian/Fedora Perl `(R)?ex` is never misidentified as Superlogical Rex.
 *
 * A thin facade over injected collaborators: the resolved config, dispose scope, block registry and `rex` CLI
 * transport (`core.ts`), the host snapshot cache and raw listings (`snapshot.ts`), block inspection and process
 * identity (`session-resolve.ts`), and workspace/tab/pane writes and agent interaction (`agents.ts`).
 */
export class RexClient implements PaneBackend {
  private readonly config: RexCoreConfig;
  private readonly scope = new DisposeScope();
  private readonly blocks = new RexBlockRegistry();
  private readonly transport: RexTransport;
  private readonly snapshots: RexHostSnapshots;
  private readonly inspector: RexInspector;
  private readonly agents: RexAgents;
  private readonly activeSubscriptions = new Set<() => void>();
  private readonly observerHub = new SharedObserverHub();

  constructor(options: RexClientOptions = {}) {
    const config = resolveRexCoreConfig(options);
    this.config = config;
    this.transport = new RexTransport({ config, scope: this.scope });
    this.snapshots = new RexHostSnapshots({
      config,
      scope: this.scope,
      transport: this.transport,
      blocks: this.blocks,
      inspectBlock: (block, inspectOptions, extra) => this.inspector.inspectBlock(block, inspectOptions, extra),
      inspectBlockForRefresh: (block, inspectOptions) => this.inspector.inspectBlockForRefresh(block, inspectOptions),
      applyBlockEvent: (state, event, evOptions) => this.inspector.applyBlockEvent(state, event, evOptions),
      refreshBlockState: (state, scopes, refOptions) => this.inspector.refreshBlockState(state, scopes, refOptions),
    });
    this.inspector = new RexInspector({ config, transport: this.transport, snapshots: this.snapshots, blocks: this.blocks });
    this.agents = new RexAgents({
      config,
      transport: this.transport,
      snapshots: this.snapshots,
      inspector: this.inspector,
      blocks: this.blocks,
    });
  }

  capabilities(paneId?: string): BackendCapabilities {
    const target = paneId ? parseRexPaneTarget(paneId) : null;
    const hostKey = target?.host ?? "";
    const liveSessionRef = !(
      this.blocks.hostResumeUnsupported.has(hostKey) ||
      (hostKey === "" && this.blocks.localRestoreDisabled === true)
    );
    return {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      // Rex blocks are GUI-managed and have no interactive CLI attach command (`rpc-attach.ts` returns null).
      terminalAttach: false,
      // `com.superlogical.terminal.format` (`vt`, fallback `rex capture --format=vt`) preserves ANSI/VT attributes.
      ansiScreenRead: true,
      nativeInterrupt: false,
      liveSessionRef,
    };
  }

  /** Number of currently tracked active subscriptions. */
  get activeSubscriptionCount(): number {
    return this.activeSubscriptions.size;
  }

  /** Drop cached local snapshots so the next read observes updated runtime settings immediately. */
  invalidateSnapshots(): void {
    this.snapshots.invalidateHostCache(null);
  }

  /** Privacy-safe opt-in hook-first status resolution counters, or `null` before any evaluation. */
  getHookStatusResolution(): HookStatusResolution | null {
    return this.config.hookResolution.snapshot();
  }

  /** Terminate all active event subscriptions and abort any in-flight or background Rex commands. Idempotent. */
  dispose(reason?: BackendError): void {
    if (this.scope.disposed) return;
    this.scope.dispose(reason ?? new BackendError("aborted", "rex client disposed"));
    this.observerHub.dispose();
    for (const close of [...this.activeSubscriptions]) {
      close();
    }
    this.activeSubscriptions.clear();
    this.blocks.clear();
    this.snapshots.clear();
  }

  /** Probe Rex installation (rejecting Perl `(R)?ex`) and live server status without autostarting. */
  async rexStatus(options: RequestOptions = {}): Promise<RexStatusInfo> {
    const probed = await this.probeStatus(options, true);
    return { ...probed, blocks: probed.blocks ?? 0 };
  }

  private async probeStatus(
    options: RequestOptions,
    includeBlockCount: boolean,
  ): Promise<Omit<RexStatusInfo, "blocks"> & { blocks?: number }> {
    let version: string | null = null;
    try {
      const { stdout } = await this.transport.execRex(["--autostart=false", "version", "--json"], {
        signal: options.signal,
        env: this.config.baseEnv,
      });
      version = parseRexVersionJson(stdout);
      if (!version) {
        this.blocks.localRestoreDisabled = null;
        return {
          installed: false,
          running: false,
          version: null,
          sessions: 0,
          blocks: 0,
          reason: "failed",
          diagnostic: "Found non-Superlogical rex binary (expected JSON from 'rex version --json')",
        };
      }
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      this.blocks.localRestoreDisabled = null;
      const notInstalled = isEnoentBinaryError(error);
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        blocks: 0,
        reason: notInstalled ? "not_installed" : "failed",
        diagnostic: notInstalled
          ? "rex binary not found on PATH or standard install locations"
          : `rex version check failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    try {
      const { stdout } = await this.transport.runServerFor(null, ["server", "status", "--json"], { signal: options.signal });
      const statusObj = asRecord(parseJsonSafe(stdout));
      if (stdout.trim().length > 0 && statusObj === null) {
        this.blocks.localRestoreDisabled = null;
        return {
          installed: true,
          running: false,
          version,
          sessions: 0,
          blocks: 0,
          reason: "failed",
          diagnostic: "rex server status returned invalid JSON",
        };
      }
      const apiRevision = asNumber(statusObj?.api_revision);
      if (apiRevision !== undefined) {
        if (apiRevision < 24) this.blocks.hostResumeUnsupported.add("");
        else this.blocks.hostResumeUnsupported.delete("");
      }
      const serverPid = asNumber(statusObj?.pid);
      if (serverPid !== undefined && Number.isSafeInteger(serverPid) && serverPid > 0) {
        try {
          const serverArgv = await this.config.readProcArgv(serverPid);
          if (!this.scope.disposed) {
            this.blocks.localRestoreDisabled = parseRexServerRestoreDisabled(serverArgv);
          }
        } catch {
          if (!this.scope.disposed) {
            this.blocks.localRestoreDisabled = null;
          }
        }
      } else {
        this.blocks.localRestoreDisabled = null;
      }
      const reportedSessions = asNumber(statusObj?.sessions) ?? asNumber(statusObj?.session_count);
      const reportedBlocks = asNumber(statusObj?.blocks) ?? asNumber(statusObj?.block_count);
      const localSessions = reportedSessions === undefined ? (await this.snapshots.rawListSessionsFor(null, options).catch(() => [])).length : reportedSessions;
      let localBlocks: number | undefined;
      if (reportedBlocks !== undefined) {
        localBlocks = reportedBlocks;
      } else if (localSessions === 0) {
        localBlocks = 0;
      } else if (includeBlockCount) {
        localBlocks = (await this.snapshots.rawListBlocksFor(null, options).catch(() => [])).length;
      } else {
        localBlocks = this.snapshots.freshHostSnapshot("")?.blocks.length;
      }
      const remoteSnaps = this.snapshots.cachedRemoteSnapshots();
      let remoteSessions: number | undefined;
      let remoteBlocks: number | undefined;
      if (remoteSnaps.length > 0) {
        remoteSessions = 0;
        remoteBlocks = 0;
        for (const snap of remoteSnaps) {
          remoteSessions += snap.sessions.length;
          remoteBlocks += snap.blocks.length;
        }
      }
      this.snapshots.warmRemoteHostsInBackground();
      return {
        installed: true,
        running: true,
        version: asString(statusObj?.rex_version)?.trim() || asString(statusObj?.version)?.trim() || version,
        sessions: localSessions,
        ...(localBlocks !== undefined ? { blocks: localBlocks } : {}),
        ...(remoteSessions !== undefined ? { remoteSessions } : {}),
        ...(remoteBlocks !== undefined ? { remoteBlocks } : {}),
      };
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      this.blocks.localRestoreDisabled = null;
      if (isRexServerUnreachable(error)) {
        return {
          installed: true,
          running: false,
          version,
          sessions: 0,
          blocks: 0,
          reason: "not_running",
          diagnostic: "Rex installed (no active Rex server running)",
        };
      }
      return {
        installed: true,
        running: false,
        version,
        sessions: 0,
        blocks: 0,
        reason: "failed",
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/health probe. Throws `rex_unavailable` if Rex is not installed or stopped. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.probeStatus(options, false);
    if (!status.installed || !status.running) {
      throw new BackendError("rex_unavailable", status.diagnostic ?? "Rex server is unavailable", {
        healthReason: status.reason ?? "failed",
      });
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
        ...(status.blocks !== undefined ? { blocks: status.blocks } : {}),
        ...(status.remoteSessions !== undefined ? { remoteSessions: status.remoteSessions } : {}),
        ...(status.remoteBlocks !== undefined ? { remoteBlocks: status.remoteBlocks } : {}),
      },
    };
  }

  /** Report status of installed lightweight session hooks (Rex natively supports OSC 7501/7577 too). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listHookIntegrations("rex", {
      home: this.config.hookOpts.home,
      env: this.config.hookOpts.env,
    });
    return {
      type: "integration_list",
      integrations,
    };
  }

  /** Route a `BackendParams` request to the typed operations below. */
  request<M extends BackendMethod>(
    method: M,
    params?: BackendParams[M],
    options: RequestOptions = {},
  ): Promise<BackendResults[M]> {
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
    if (this.scope.disposed || options.signal?.aborted) {
      return emptySubscription();
    }
    const signal = this.scope.effectiveSignal(options.signal);
    if (signal.aborted) {
      return emptySubscription();
    }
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
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      this.activeSubscriptions.delete(close);
      merged.close();
    };
    this.activeSubscriptions.add(close);
    if (signal.aborted) {
      close();
    } else {
      signal.addEventListener("abort", close, { once: true });
    }
    const mergedIter = merged[Symbol.asyncIterator]();
    const iterator: AsyncIterator<SubscriptionEventEnvelope> = {
      async next() {
        try {
          const result = await mergedIter.next();
          if (result.done) close();
          return result;
        } catch (error) {
          close();
          throw error;
        }
      },
      async return(value?: unknown) {
        close();
        if (mergedIter.return) return mergedIter.return(value);
        return { value: undefined, done: true };
      },
      async throw(error?: unknown) {
        close();
        if (mergedIter.throw) return mergedIter.throw(error);
        throw error;
      },
    };
    return { [Symbol.asyncIterator]: () => iterator, close };
  }

  private observeHost(server: string | null, subscriptions: SubscriptionDescriptor[], signal?: AbortSignal): BackendSubscription {
    const key = server ? `host:${server}` : "local";
    const defaultReconcileIntervalMs = server
      ? Math.min(DEFAULT_REX_REMOTE_RECONCILE_INTERVAL_MS, this.config.remoteCacheTtlMs)
      : Math.min(DEFAULT_REX_MIN_RECONCILE_INTERVAL_MS, this.config.localCacheTtlMs);
    const minReconcileIntervalMs = this.config.minReconcileIntervalMs ?? defaultReconcileIntervalMs;
    return this.observerHub.subscribe(
      key,
      subscriptions,
      (upstreamSignal) =>
        createRexObserver({
          rexBin: this.config.explicitRexBin ?? "rex",
          resolveRexBin: this.config.spawnRex ? undefined : () => this.transport.resolveBin(),
          server,
          env: this.config.baseEnv,
          spawnRex: this.config.spawnRex,
          // Always fetch live for the observed host so pushed `rex events` never diff against a stale TTL cache.
          // Local and remote fetches also update the shared TTL cache so overview polls reuse them.
          snapshot: (snapSignal) =>
            this.snapshots
              .fetchObservedHostSnapshot(server, { signal: snapSignal })
              .then((snap) => ({ panes: snap.panes, agents: snap.agents })),
          applyEvent: (event, evSignal) =>
            this.snapshots.applyObservedEvent(server, event, { signal: evSignal }),
          refreshBlocks: (requests, refSignal) =>
            this.snapshots.refreshObservedBlocks(server, requests, { signal: refSignal }),
          signal: upstreamSignal,
          debounceMs: this.config.debounceMs,
          minReconcileIntervalMs,
          safetyReconcileIntervalMs: this.config.safetyReconcileIntervalMs,
        }),
      { signal },
    );
  }

  listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    return this.snapshots.listWorkspaces(options);
  }

  listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    return this.snapshots.listTabs(options);
  }

  listPanes(options: RequestOptions = {}, fresh = false, paneId?: string): Promise<PaneListResult> {
    return this.snapshots.listPanes(options, fresh, paneId);
  }

  /** Capture full pane + agent snapshot across local and configured remote Rex hosts. */
  snapshotState(options: RequestOptions = {}, fresh = false): Promise<RexObserverSnapshot> {
    return this.snapshots.snapshotState(options, fresh);
  }

  /**
   * Live by default: identity checks (validation, restart, launch) must not see a pid that outlived an agent restart
   * by a cache TTL. Only overview reads (`cached`, e.g. cross-backend dedup probes) may use the snapshot cache.
   */
  paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    return this.inspector.paneProcessInfo(paneId, options, cached);
  }

  inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    return this.inspector.inspectProcessIdentity(paneId, options, cached);
  }

  createWorkspace(params: { cwd?: string; label?: string }, options: RequestOptions = {}): Promise<WorkspaceCreatedResult> {
    return this.agents.createWorkspace(params, options);
  }

  closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return this.agents.closeWorkspace(workspaceId, options);
  }

  createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    return this.agents.createTab(params, options);
  }

  closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return this.agents.closeTab(tabId, options);
  }

  closePane(paneId: string, options: ClosePaneOptions = {}): Promise<{ type: "ok" }> {
    return this.agents.closePane(paneId, options);
  }

  readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    return this.agents.readPane(paneId, params, options);
  }

  paneSendKeys(paneId: string, keys: readonly string[], options: SendKeysOptions = {}): Promise<{ type: "ok" }> {
    return this.agents.paneSendKeys(paneId, keys, options);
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
    const target = parseRexPaneTarget(paneId);
    if (!target) {
      return {
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: `Invalid Rex pane_id: ${paneId}`,
      };
    }
    const reqOptions: RequestOptions = options.signal ? { signal: options.signal } : {};
    try {
      const block = await this.inspector.resolveBlockTarget(paneId, reqOptions);
      const inputMode = await this.inspector.inspectInputMode(block, reqOptions);
      const blockReason = rexPaneWriteBlockReason(toRexPaneId(block.id, block.host), inputMode);
      if (blockReason) {
        return {
          type: "rejected",
          mode: "best-effort",
          code: "unavailable",
          message: blockReason,
        };
      }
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
        message: `Could not verify Rex block state before sending keys: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const result = await runBestEffortGuardedSendKeys(this, paneId, expectedScreenHash, keys, options);
    if (result.type === "ok" && options.markPromptSubmitted) {
      // Same accounting as `agentPrompt` after its Enter: advance the pane's `state_change_seq` and write epoch
      // (without forging `working`) so turn accounting sees the submit and an in-flight inspection cannot undo it.
      // `paneSendKeys` already invalidated the host cache.
      this.blocks.blockStates.recordPromptSubmitted(toRexPaneId(target.id, target.host));
    }
    return result;
  }

  sendText(paneId: string, text: string, options: SendTextOptions = {}, bracketed = false): Promise<{ type: "ok" }> {
    return this.agents.sendText(paneId, text, options, bracketed);
  }

  /**
   * With `terminalId` (a session validating its bound pane) the list is read live from the pane's own host, bypassing
   * the overview cache. A remote host that cannot be reached throws instead of yielding an empty list: an outage must
   * surface as a disconnect, never as "agent unavailable".
   */
  agentList(options: RequestOptions = {}, terminalId?: string, paneOnly = false): Promise<AgentListResult> {
    return this.agents.agentList(options, terminalId, paneOnly);
  }

  agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    return this.agents.agentGet(target, options);
  }

  renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    return this.agents.renameAgent(target, name, options);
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
    return this.agents.startAgent(params, options);
  }

  agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    return this.agents.agentPrompt(params, options);
  }
}

/** Factory creating a `RexClient` implementing `PaneBackendClient` over Superlogical `rex`. */
export function createRexClient(options: RexClientOptions = {}): RexClient {
  return new RexClient(options);
}
