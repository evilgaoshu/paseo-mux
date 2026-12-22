import {
  dispatchBackendRequest,
  type BackendCapabilities,
  type BackendMethod,
  type BackendParams,
  type BackendResults,
  type ClosePaneOptions,
  type GuardedSendKeysOptions,
  type InterruptPaneOptions,
  type PaneBackend,
  type SendKeysOptions,
  type SendTextOptions,
  type StartAgentParams,
} from "../backend/pane-backend.js";
import { runBestEffortGuardedSendKeys } from "../backend/guarded-write.js";
import type { HookStatusResolution } from "../../shared/observability.js";
import { DisposeScope } from "../backend/dispose-scope.js";
import { listHookIntegrations } from "../backend/hook-store.js";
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
  PaneInterruptResult,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfoResult,
  PaneReadResult,
  PaneStyledScreenResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import {
  hcAttachArgs,
  hcAttachCommand,
  HC_ID_PREFIX,
  hcMachineOfAddress,
  isHerdrCoreId,
  isRemoteHcAddress,
  isValidHcMachine,
  parseHcPaneId,
  parseHcTabId,
  parseHcTabTarget,
  parseHcWorkspaceId,
  parseHcWorkspaceTarget,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
  type HcTabTarget,
  type HcWorkspaceTarget,
} from "./ids.js";
import { renderHcPaint } from "./paint.js";
import type { HcTerminal } from "./parse.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, HC_OBSERVE_TIMEOUT_MS } from "./transport.js";
import { HcAddressState, resolveHerdrCoreConfig, type HerdrCoreClientOptions, type HerdrCoreConfig } from "./core.js";
import { HerdrCoreRpc } from "./rpc.js";
import { HerdrCoreSnapshots } from "./snapshot.js";
import { HerdrCoreObserver } from "./observer.js";
import { HerdrCoreAgents } from "./agents.js";
export type { HerdrCoreClientOptions } from "./core.js";

export {
  hcAttachArgs,
  hcAttachCommand,
  HC_ID_PREFIX,
  hcMachineOfAddress,
  isHerdrCoreId,
  isRemoteHcAddress,
  isValidHcMachine,
  parseHcPaneId,
  parseHcTabId,
  parseHcTabTarget,
  parseHcWorkspaceId,
  parseHcWorkspaceTarget,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
  type HcTabTarget,
  type HcWorkspaceTarget,
};

export interface HerdrCoreStatusInfo {
  available: boolean;
  socketPath: string;
  version: string | null;
  liveTerminals: number;
  /** Remote live terminal count from the already-cached snapshot, when available. */
  remoteTerminals?: number;
  reason?: BackendProbeFailureReason;
  diagnostic?: string;
}

function errnoCodeOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Native JSON-RPC 2.0 NDJSON client for `herdr-core` (`hc 0.1.x`).
 * Implements `PaneBackendClient` (`request`, `ping`, `integrationList`, `subscribe`) so `CompositeBackend`
 * can compose `herdr-core`, Rex and `tmux` simultaneously.
 *
 * A thin facade over injected collaborators: the resolved config and dispose scope (`core.ts`), the persistent
 * JSON-RPC connection (`rpc.ts`), the snapshot cache and process identity (`snapshot.ts`), the event observer
 * (`observer.ts`), and workspace/tab/pane writes and agent interaction (`agents.ts`).
 */
export class HerdrCoreClient implements PaneBackend {
  readonly socketPath: string;
  readonly bin: string;
  private readonly config: HerdrCoreConfig;
  private readonly scope = new DisposeScope();
  private readonly addresses = new HcAddressState();
  private readonly rpc: HerdrCoreRpc;
  private readonly snapshots: HerdrCoreSnapshots;
  private readonly observer: HerdrCoreObserver;
  private readonly agents: HerdrCoreAgents;

  constructor(options: HerdrCoreClientOptions = {}) {
    const config = resolveHerdrCoreConfig(options);
    this.config = config;
    this.socketPath = config.socketPath;
    this.bin = config.bin;
    this.rpc = new HerdrCoreRpc({ socketPath: config.socketPath, maxBufferBytes: config.maxBufferBytes, scope: this.scope });
    this.snapshots = new HerdrCoreSnapshots({ config, rpc: this.rpc, addresses: this.addresses, scope: this.scope });
    this.observer = new HerdrCoreObserver({ config, scope: this.scope, snapshots: this.snapshots, addresses: this.addresses });
    this.snapshots.setEnsureDocSubscription(() => this.observer.ensureMuxAppDocSubscription());
    this.agents = new HerdrCoreAgents({ config, rpc: this.rpc, snapshots: this.snapshots, addresses: this.addresses, scope: this.scope });
  }

  capabilities(paneId?: string): BackendCapabilities {
    return {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach: true,
      // `terminal.read` returns plain text without ANSI styling (#140), so herdr-core keeps its non-ANSI `agent.prompt` path.
      ansiScreenRead: false,
      // `terminal.attach` with `observe: true` does carry styling: enough to check one suspected suggestion.
      styledObservation: true,
      nativeInterrupt: true,
      resetTerminal: false,
      // Local `herdr-core` persists OSC 7577 resume records to `terminals.json`; remote panes have no RPC resume channel.
      liveSessionRef: paneId ? !isRemoteHcAddress(paneId) : true,
      requireRecognisedInputBox: true,
    };
  }

  /** Close overview-only resources (the `mux-app` doc subscription) while keeping pinned chat subscriptions alive. */
  retireOverviewResources(): void {
    this.observer.disposeMuxAppDocSubscription();
  }

  /** Drop cached snapshots so the next read observes updated runtime settings immediately. */
  invalidateSnapshots(): void {
    this.snapshots.invalidate();
  }

  /** Privacy-safe opt-in hook-first status resolution counters, or `null` before any evaluation. */
  getHookStatusResolution(): HookStatusResolution | null {
    return this.snapshots.getHookStatusResolution();
  }

  /** Close all active subscriptions, the persistent RPC socket, and abort any in-flight requests. Idempotent. */
  dispose(reason?: BackendError): void {
    if (this.scope.disposed) return;
    const disposeError = reason ?? new BackendError("aborted", "herdr-core client disposed");
    this.scope.dispose(disposeError);
    this.rpc.closeConnection(disposeError);
    this.observer.dispose();
    // Drop cached snapshots and spaces; the generation bump keeps a fetch already in flight from caching its result.
    this.snapshots.invalidateAll();
    this.addresses.clear();
  }

  /** Probe `herdr-core` daemon availability, version, and live terminal count. */
  async hcStatus(options: RequestOptions = {}): Promise<HerdrCoreStatusInfo> {
    try {
      const rawStatus = await this.rpc.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
      if (!rawStatus || typeof rawStatus !== "object" || Array.isArray(rawStatus)) {
        return {
          available: false,
          socketPath: this.socketPath,
          version: null,
          liveTerminals: 0,
          reason: "failed",
          diagnostic: "herdr-core server.status returned an unexpected response",
        };
      }
      const status = rawStatus as {
        version?: string;
        live?: number;
      };
      const cached = this.snapshots.peek();
      let remoteTerminals: number | undefined;
      if (cached !== null) {
        remoteTerminals = 0;
        for (const term of cached.terminalsByPaneId.values()) {
          if (isRemoteHcAddress(term.address)) remoteTerminals += 1;
        }
      }
      return {
        available: true,
        socketPath: this.socketPath,
        version: typeof status.version === "string" ? status.version : null,
        liveTerminals: typeof status.live === "number" ? status.live : 0,
        ...(remoteTerminals !== undefined ? { remoteTerminals } : {}),
      };
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      const errno = errnoCodeOf(error);
      return {
        available: false,
        socketPath: this.socketPath,
        version: null,
        liveTerminals: 0,
        reason: errno === "ENOENT" ? "not_running" : "failed",
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/protocol probe (`ping`). */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.hcStatus(options);
    if (!status.available) {
      throw new BackendError("hc_unavailable", status.diagnostic ?? `herdr-core unreachable at ${this.socketPath}`, {
        healthReason: status.reason ?? "failed",
      });
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: cleanVer,
      protocol: 1,
      capabilities: {
        backend: "herdr-core",
        hcVersion: status.version,
        liveTerminals: status.liveTerminals,
        ...(status.remoteTerminals !== undefined ? { remoteTerminals: status.remoteTerminals } : {}),
        socketPath: this.socketPath,
      },
    };
  }

  /** Report status of installed lightweight session hooks (`herdr-core` natively reports OSC 7501 status). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listHookIntegrations("herdr-core", {
      home: this.config.sessionResolveOpts.home,
      env: this.config.sessionResolveOpts.env,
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
    return dispatchBackendRequest(this, "herdr-core", method, params, options);
  }

  /**
   * Open (or join) the shared ref-counted JSON-RPC 2.0 `events.subscribe` stream on the `herdr-core` socket.
   * Translates `created`/`status`/`turn`/`title`/`labels`/`finished`/`removed`/`missed` notifications
   * into `SubscriptionEventEnvelope`s matching `SocketBackendClient.subscribe`.
   */
  subscribe(subscriptions: SubscriptionDescriptor[], options: { signal?: AbortSignal } = {}): BackendSubscription {
    return this.observer.subscribe(subscriptions, options);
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

  /**
   * Live by default (`terminal.get`) so validation, restart, and launch checks never see stale PIDs.
   * With `cached = true` (overview reads and cross-backend dedup), serves from the recent
   * `buildSnapshot()` cache keyed by host-qualified `pane_id`, avoiding per-pane UDS connections.
   */
  paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    return this.snapshots.paneProcessInfo(paneId, options, cached);
  }

  inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    return this.snapshots.inspectProcessIdentity(paneId, options, cached);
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

  /** Remote panes (`hc:box/t7`) are observed through the same local connection, addressed as `box/t7`. */
  async observeStyledScreen(paneId: string, options: RequestOptions = {}): Promise<PaneStyledScreenResult> {
    const unknown: PaneStyledScreenResult = { type: "pane_styled_screen", screen: null };
    const addr = parseHcPaneId(paneId);
    if (!addr) return unknown;
    try {
      const params = { terminal: addr };
      const term = (await this.rpc.rpcCall("terminal.get", params, HC_OBSERVE_TIMEOUT_MS, options.signal)) as HcTerminal;
      const { cols, rows } = term ?? {};
      if (!cols || !rows) return unknown;
      const paint = await this.rpc.observeFirstPaint(addr, { cols, rows }, HC_OBSERVE_TIMEOUT_MS, options.signal);
      return paint === null ? unknown : { type: "pane_styled_screen", screen: renderHcPaint(paint) };
    } catch {
      return unknown;
    }
  }

  paneSendKeys(paneId: string, keys: readonly string[], options: SendKeysOptions = {}): Promise<{ type: "ok" }> {
    return this.agents.paneSendKeys(paneId, keys, options);
  }

  interruptPane(paneId: string, options: InterruptPaneOptions = {}): Promise<PaneInterruptResult> {
    return this.agents.interruptPane(paneId, options);
  }

  guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options: GuardedSendKeysOptions = {},
  ): Promise<GuardedSendKeysResult> {
    return runBestEffortGuardedSendKeys(this, paneId, expectedScreenHash, keys, options);
  }

  sendText(paneId: string, text: string, options: SendTextOptions = {}, bracketed = false): Promise<{ type: "ok" }> {
    return this.agents.sendText(paneId, text, options, bracketed);
  }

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
    params: StartAgentParams,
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

/** Factory creating a `HerdrCoreClient` implementing `PaneBackendClient` over the local `herdr-core` socket. */
export function createHerdrCoreClient(options: HerdrCoreClientOptions = {}): HerdrCoreClient {
  return new HerdrCoreClient(options);
}
