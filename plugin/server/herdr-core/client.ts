import { homedir } from "node:os";
import { dispatchBackendRequest, type PaneBackend } from "../backend/pane-backend.js";
import { BackendError, type AgentPromptParams, type BackendSubscription, type RequestOptions, type SubscriptionDescriptor } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  IntegrationListResult,
  PaneInfo,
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
  hcAgentPrompt,
  hcCloseTab,
  hcCloseWorkspace,
  hcCreateTab,
  hcCreateWorkspace,
  hcPaneSendKeys,
  hcReadPane,
  hcRenameAgent,
  hcSendText,
  hcStartAgent,
  type HcActionsContext,
} from "./agents.js";
import {
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
import { createHerdrCoreSubscription } from "./observer.js";
import {
  buildProcessInfo,
  cleanHcLabel,
  DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS,
  DEFAULT_SPACE_ID,
  defaultResolveTty,
  folderLabelFromPanes,
  isRawHcHashId,
  rollupStatus,
  type HcTerminal,
  type HerdrCoreStatusInfo,
} from "./parse.js";
import type { HcSessionResolveOptions } from "./session-resolve.js";
import { HerdrCoreSnapshotStore } from "./snapshot.js";
import {
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  hcRpcCall,
  resolveHerdrCoreSocketPath,
  sendHcFramedBracketedPaste,
} from "./transport.js";

export {
  HC_ID_PREFIX,
  hcAttachArgs,
  hcAttachCommand,
  isHerdrCoreId,
  isRemoteHcAddress,
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
export {
  DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS,
  mapHcAppToAgentKind,
  mapHcStatusState,
  parseHcWhereLabel,
  type HerdrCoreStatusInfo,
} from "./parse.js";
export {
  encodeHcFrame,
  HC_FRAME_KIND,
  resolveHerdrCoreSocketPath,
} from "./transport.js";

export interface HerdrCoreClientOptions {
  /** Explicit Unix socket path (takes precedence over `HC_SOCKET` and `XDG_RUNTIME_DIR`). */
  socketPath?: string;
  /** `herdr-core` session name (default `process.env.HC_SESSION || "default"`). */
  session?: string;
  /** Binary name used for attach command hints (default `"herdr-core"`). */
  bin?: string;
  /** Override `~/.local/state/herdr-core/<session>` for read-only `terminals.json` fallback. */
  stateDir?: string;
  /** Override `~/.local/state/paseo-mux/hc-sessions` for session hooks. */
  hookStateDir?: string;
  /** Host home/env overrides (for tests). */
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Injectable TTY resolver for Linux `/proc/<pid>/fd/0` lookup (for deterministic tests). */
  resolveTty?: (pid: number) => Promise<string | null>;
  /** TTL in ms for caching `buildSnapshot()` results (default 1200ms; `0` disables caching). */
  snapshotCacheTtlMs?: number;
  /** Clock in ms (for tests). Defaults to `Date.now`. */
  now?: () => number;
  /** Subscription reconnect timing overrides (for tests). */
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

/**
 * Native JSON-RPC 2.0 NDJSON client for `herdr-core` (`hc 0.1.x`).
 * Implements `PaneBackendClient` (`request`, `ping`, `integrationList`, `subscribe`) so `CompositeBackend`
 * can compose `herdr-core`, Rex and `tmux` simultaneously.
 */
export class HerdrCoreClient implements PaneBackend {
  readonly socketPath: string;
  readonly bin: string;
  private readonly sessionResolveOpts: HcSessionResolveOptions;
  private readonly snapshotCacheTtlMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly activeSubscriptions = new Set<() => void>();
  private readonly snapshots: HerdrCoreSnapshotStore;
  private readonly actionsCtx: HcActionsContext;

  constructor(options: HerdrCoreClientOptions = {}) {
    const env = options.env ?? process.env;
    const home = options.home ?? homedir();
    this.socketPath = resolveHerdrCoreSocketPath({
      socketPath: options.socketPath,
      session: options.session,
      stateDir: options.stateDir,
      home,
      env,
    });
    this.bin = options.bin ?? "herdr-core";
    this.sessionResolveOpts = {
      home,
      env,
      hookStateDir: options.hookStateDir,
      hcStateDir: options.stateDir,
      session: options.session,
    };
    const resolveTty = options.resolveTty ?? defaultResolveTty;
    this.snapshotCacheTtlMs = Math.max(0, options.snapshotCacheTtlMs ?? DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS);
    const now = options.now ?? Date.now;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;

    const rpcCall = (
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
      signal?: AbortSignal,
    ) => hcRpcCall(this.socketPath, this.effectiveSignal(signal), method, params, timeoutMs);

    this.snapshots = new HerdrCoreSnapshotStore({
      rpcCall,
      sessionResolveOpts: this.sessionResolveOpts,
      resolveTty,
      snapshotCacheTtlMs: this.snapshotCacheTtlMs,
      now,
    });
    this.actionsCtx = {
      rpcCall,
      sendFramedBracketedPaste: (addr, text, timeoutMs, signal) =>
        sendHcFramedBracketedPaste(this.socketPath, this.effectiveSignal(signal), rpcCall, addr, text, timeoutMs),
      snapshots: this.snapshots,
      agentGet: (target, reqOpts) => this.agentGet(target, reqOpts),
    };
  }

  private effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  /** Close all active subscriptions and abort any in-flight socket requests. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeController.abort(new BackendError("aborted", "herdr-core client disposed"));
    for (const close of [...this.activeSubscriptions]) {
      close();
    }
    this.activeSubscriptions.clear();
    this.snapshots.dispose();
  }

  /** Probe `herdr-core` daemon availability, version, and live terminal count. */
  async hcStatus(options: RequestOptions = {}): Promise<HerdrCoreStatusInfo> {
    try {
      const status = (await this.actionsCtx.rpcCall(
        "server.status",
        {},
        DEFAULT_REQUEST_TIMEOUT_MS,
        options.signal,
      )) as {
        version?: string;
        live?: number;
      };
      return {
        available: true,
        socketPath: this.socketPath,
        version: typeof status?.version === "string" ? status.version : null,
        liveTerminals: typeof status?.live === "number" ? status.live : 0,
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        available: false,
        socketPath: this.socketPath,
        version: null,
        liveTerminals: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/protocol probe (`ping`). */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.hcStatus(options);
    if (!status.available) {
      throw new BackendError("hc_unavailable", status.diagnostic ?? `herdr-core unreachable at ${this.socketPath}`);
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
        socketPath: this.socketPath,
      },
    };
  }

  /** Report status of installed lightweight session hooks (`herdr-core` natively reports OSC 7501 status). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const hooks = await listTmuxHookIntegrations({
      home: this.sessionResolveOpts.home,
      env: this.sessionResolveOpts.env,
    });
    return {
      type: "integration_list",
      integrations: hooks.map((item) => ({
        ...item,
        label: item.label.replace("(tmux hook)", "(herdr-core)"),
      })),
    };
  }

  /** Route a `BackendParams` request to the typed operations below. */
  async request(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<unknown> {
    return dispatchBackendRequest(this, "herdr-core", method, params, options);
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const [spaces, { panes, whereLabels }] = await Promise.all([
      this.snapshots.fetchSpaces(options),
      this.snapshots.buildSnapshot(options),
    ]);
    const bySpaceId = new Map<string, { explicitLabel?: string; tabIds: Set<string>; panes: PaneInfo[] }>();

    for (const space of spaces) {
      bySpaceId.set(space.id, {
        explicitLabel: cleanHcLabel(space.name),
        tabIds: new Set((space.tabs ?? []).map((t) => toHcTabId(space.id, t.id))),
        panes: [],
      });
    }
    for (const pane of panes) {
      const spaceId = parseHcWorkspaceId(pane.workspace_id) ?? DEFAULT_SPACE_ID;
      let bucket = bySpaceId.get(spaceId);
      if (!bucket) {
        bucket = { explicitLabel: cleanHcLabel(spaceId), tabIds: new Set(), panes: [] };
        bySpaceId.set(spaceId, bucket);
      }
      bucket.tabIds.add(pane.tab_id);
      bucket.panes.push(pane);
    }

    const workspaces = [...bySpaceId.entries()].map(([spaceId, bucket], idx) => ({
      workspace_id: toHcWorkspaceId(spaceId),
      number: idx + 1,
      label:
        bucket.explicitLabel ??
        whereLabels.spaces.get(spaceId) ??
        folderLabelFromPanes(bucket.panes) ??
        (isRawHcHashId(spaceId) ? "" : spaceId),
      focused: bucket.panes.some((p) => p.focused),
      pane_count: bucket.panes.length,
      tab_count: bucket.tabIds.size || 1,
      active_tab_id: bucket.panes[0]?.tab_id ?? [...bucket.tabIds][0] ?? null,
      agent_status: rollupStatus(bucket.panes.map((p) => p.agent_status)),
    }));
    return { type: "workspace_list", workspaces };
  }

  createWorkspace(params: { cwd?: string; label?: string }, options: RequestOptions = {}): Promise<WorkspaceCreatedResult> {
    return hcCreateWorkspace(this.actionsCtx, params, options);
  }

  closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return hcCloseWorkspace(this.actionsCtx, workspaceId, options);
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const [spaces, { panes, whereLabels }] = await Promise.all([
      this.snapshots.fetchSpaces(options),
      this.snapshots.buildSnapshot(options),
    ]);
    const tabMeta = new Map<string, { workspaceId: string; rawTabId: string; explicitLabel?: string; panes: PaneInfo[] }>();

    for (const space of spaces) {
      const wsId = toHcWorkspaceId(space.id);
      for (const tab of space.tabs ?? []) {
        const fullTabId = toHcTabId(space.id, tab.id);
        tabMeta.set(fullTabId, { workspaceId: wsId, rawTabId: tab.id, explicitLabel: cleanHcLabel(tab.name), panes: [] });
      }
    }
    for (const pane of panes) {
      let bucket = tabMeta.get(pane.tab_id);
      if (!bucket) {
        const parsed = parseHcTabId(pane.tab_id);
        const rawTabId = parsed?.tabId ?? pane.tab_id;
        bucket = { workspaceId: pane.workspace_id, rawTabId, explicitLabel: cleanHcLabel(rawTabId), panes: [] };
        tabMeta.set(pane.tab_id, bucket);
      }
      bucket.panes.push(pane);
    }

    const tabs = [...tabMeta.entries()].map(([tabId, bucket], idx) => ({
      tab_id: tabId,
      workspace_id: bucket.workspaceId,
      number: idx + 1,
      label:
        bucket.explicitLabel ??
        whereLabels.tabs.get(tabId) ??
        (isRawHcHashId(bucket.rawTabId) ? "" : bucket.rawTabId),
      focused: bucket.panes.some((p) => p.focused),
      pane_count: bucket.panes.length,
      agent_status: rollupStatus(bucket.panes.map((p) => p.agent_status)),
    }));
    return { type: "tab_list", tabs };
  }

  createTab(params: { workspaceId?: string; cwd?: string; label?: string }, options: RequestOptions = {}): Promise<TabCreatedResult> {
    return hcCreateTab(this.actionsCtx, params, options);
  }

  closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return hcCloseTab(this.actionsCtx, tabId, options);
  }

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.snapshots.buildSnapshot(options);
    return { type: "pane_list", panes };
  }

  /**
   * Live by default (`terminal.get`) so validation, restart, and launch checks never see stale PIDs.
   * With `cached = true` (overview reads and cross-backend dedup), serves from the recent
   * `buildSnapshot()` cache keyed by host-qualified `pane_id`, avoiding per-pane UDS connections.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    const nsPaneId = toHcPaneId(addr);
    if (cached && this.snapshotCacheTtlMs > 0) {
      const fresh = this.snapshots.freshSnapshotCache();
      if (fresh) {
        const hit = await this.snapshots.processInfoFromSnapshot(fresh, nsPaneId, addr);
        if (hit) return { type: "pane_process_info", process_info: hit };
      } else {
        const hadInFlight = this.snapshots.hasSnapshotInFlight();
        const snap = await this.snapshots.buildSnapshot(options, false);
        const hit = await this.snapshots.processInfoFromSnapshot(snap, nsPaneId, addr);
        if (hit) return { type: "pane_process_info", process_info: hit };
        if (!hadInFlight) throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
      }
    }
    const term = (await this.actionsCtx.rpcCall(
      "terminal.get",
      { terminal: addr },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;
    const tty = await this.snapshots.resolveTerminalTty(term, addr);
    return { type: "pane_process_info", process_info: buildProcessInfo(term, tty) };
  }

  readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    return hcReadPane(this.actionsCtx, paneId, params, options);
  }

  paneSendKeys(paneId: string, keys: readonly string[], options: RequestOptions = {}): Promise<{ type: "ok" }> {
    return hcPaneSendKeys(this.actionsCtx, paneId, keys, options);
  }

  sendText(
    paneId: string,
    text: string,
    options: RequestOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    return hcSendText(this.actionsCtx, paneId, text, options, bracketed);
  }

  async agentList(options: RequestOptions = {}, terminalId?: string): Promise<AgentListResult> {
    const { agents } = await this.snapshots.buildSnapshot(options, Boolean(terminalId));
    return { type: "agent_list", agents };
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agents } = await this.snapshots.buildSnapshot(options, true);
    const addr = parseHcPaneId(target);
    const nsTarget = addr ? toHcPaneId(addr) : target;
    const found = agents.find(
      (a) => a.pane_id === nsTarget || a.terminal_id === nsTarget || a.name === target,
    );
    if (!found) throw new BackendError("agent_not_found", `herdr-core agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    return hcRenameAgent(this.actionsCtx, target, name, options);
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
    return hcStartAgent(this.actionsCtx, params, options);
  }

  agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    return hcAgentPrompt(this.actionsCtx, params, options);
  }

  /**
   * Open a long-lived JSON-RPC 2.0 `events.subscribe` stream on the `herdr-core` socket.
   * Translates `created`/`status`/`turn`/`title`/`labels`/`finished`/`removed`/`missed` notifications
   * into `SubscriptionEventEnvelope`s matching `SocketBackendClient.subscribe`.
   */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal } = {},
  ): BackendSubscription {
    return createHerdrCoreSubscription(
      {
        socketPath: this.socketPath,
        reconnectBaseDelayMs: this.reconnectBaseDelayMs,
        reconnectMaxDelayMs: this.reconnectMaxDelayMs,
        snapshots: this.snapshots,
        activeSubscriptions: this.activeSubscriptions,
        isDisposed: () => this.disposed,
      },
      subscriptions,
      options,
    );
  }
}

/** Factory creating a `HerdrCoreClient` implementing `PaneBackendClient` over the local `herdr-core` socket. */
export function createHerdrCoreClient(options: HerdrCoreClientOptions = {}): HerdrCoreClient {
  return new HerdrCoreClient(options);
}
