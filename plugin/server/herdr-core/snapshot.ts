import { buildLocalProcessIdentity, buildRemoteProcessIdentity } from "../backend/process-identity.js";
import type { HookStatusResolution } from "../../shared/observability.js";
import { remoteHostOf } from "../../shared/remote.js";
import {
  HookStatusResolutionTracker,
  listHookEventFilesBoundedDetailed,
  observeHookStatusDecision,
  readLocalPaneHookStatusDetailed,
  resolveHookFirstStatusWithOutcome,
  type HookEventDirListing,
} from "../backend/hook-status.js";
import {
  detectScreenBlockedPrompt,
  isAuthBlockedReport,
  isScreenBlockedCandidateKind,
  type AuthScreen,
} from "../backend/screen-blocked.js";
import { blockedOnOfReport } from "../backend/osc-status.js";
import { rollupStatus, stripAnsi } from "../backend/shell-quote.js";
import { mapConcurrent, raceAbort } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { SnapshotCache } from "../backend/snapshot-cache.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
import { createLogger, extractErrorCode } from "../log.js";
import type {
  AgentInfo,
  AgentStatus,
  PaneInfo,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
  TabListResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import {
  hcMachineOfAddress,
  isRemoteHcAddress,
  parseHcPaneId,
  parseHcTabTarget,
  parseHcWorkspaceTarget,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
import { hcEventsStateDir, resolveHcSessionRef } from "./session-resolve.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, HC_ABORT_MESSAGE } from "./transport.js";
import {
  buildProcessInfo,
  classifyHcStatusState,
  cleanHcLabel,
  DEFAULT_SPACE_ID,
  DEFAULT_TAB_ID,
  detectHcAgentKind,
  folderLabelFromPanes,
  type HcSpaceDoc,
  type HcTerminal,
  type HerdrCoreSnapshot,
  isRawHcHashId,
  mapHcStatusState,
  parseHcWhereLabel,
  pickHcTitle,
} from "./parse.js";
import type { HcAddressState, HerdrCoreConfig } from "./core.js";
import type { HerdrCoreRpc } from "./rpc.js";
import { probeHcAuthScreen } from "./auth-screen.js";

/** Bounded concurrency when mapping terminals during a full snapshot (matches `tmux/snapshot.ts`). */
const SNAPSHOT_TERMINAL_CONCURRENCY = 8;
/** Bounded timeout for checking unreported local panes (`!term.reported && status === "unknown"`) for startup blocking dialogs. */
const UNREPORTED_SCREEN_PROBE_TIMEOUT_MS = 1_500;
const log = createLogger("backend");

/** Snapshot/spaces caching, terminal mapping and process identity of `HerdrCoreClient`. */
export class HerdrCoreSnapshots {
  private readonly config: HerdrCoreConfig;
  private readonly rpc: HerdrCoreRpc;
  private readonly addresses: HcAddressState;
  private readonly scope?: DisposeScope;
  private readonly snapshotCache: SnapshotCache<HerdrCoreSnapshot>;
  private readonly hookResolution = new HookStatusResolutionTracker();
  private spacesCache: { spaces: HcSpaceDoc[]; version: number | null; fetchedAt: number } | null = null;
  private spacesGeneration = 0;
  private spacesInFlight: Promise<HcSpaceDoc[]> | null = null;
  private spacesRpcInFlight = 0;
  private docSubActive = false;
  private ensureDocSubscription: (() => Promise<void>) | null = null;

  constructor(deps: { config: HerdrCoreConfig; rpc: HerdrCoreRpc; addresses: HcAddressState; scope?: DisposeScope }) {
    this.config = deps.config;
    this.rpc = deps.rpc;
    this.addresses = deps.addresses;
    this.scope = deps.scope;
    this.snapshotCache = new SnapshotCache({
      ttlMs: this.config.snapshotCacheTtlMs,
      now: () => this.config.now(),
      abortMessage: HC_ABORT_MESSAGE,
      canStore: () => !this.scope?.disposed,
    });
  }

  private abortError(signal?: AbortSignal): BackendError {
    if (this.scope) return this.scope.abortError(HC_ABORT_MESSAGE, signal);
    return signal?.reason instanceof BackendError ? signal.reason : new BackendError("aborted", HC_ABORT_MESSAGE);
  }

  /** Wire the lazy dedicated `events.subscribe({ docs: ["mux-app"] })` starter owned by `HerdrCoreObserver`. */
  setEnsureDocSubscription(fn: () => Promise<void>): void {
    this.ensureDocSubscription = fn;
  }

  /**
   * Drops the cached terminal snapshot. When the dedicated `mux-app` document subscription is active,
   * `spacesCache` stays valid across terminal events/mutations and is invalidated only by doc events,
   * `missed` notifications, or subscription disconnects.
   */
  invalidate(): void {
    this.snapshotCache.invalidate();
    if (!this.docSubActive) {
      this.invalidateSpaces();
    }
  }

  /** Drops both terminal snapshot and `mux-app` spaces caches (used on client dispose). */
  invalidateAll(): void {
    this.snapshotCache.invalidate();
    this.docSubActive = false;
    this.invalidateSpaces();
  }

  /** Drops the cached `mux-app` spaces document; bumps `spacesGeneration` so an in-flight fetch cannot cache stale data. */
  invalidateSpaces(): void {
    this.spacesGeneration++;
    this.spacesCache = null;
    this.spacesInFlight = null;
  }

  /** Track whether the dedicated `events.subscribe({ docs: ["mux-app"] })` stream is live. */
  setMuxAppDocSubscriptionActive(active: boolean): void {
    this.docSubActive = active;
    if (!active) {
      this.invalidateSpaces();
      return;
    }
    // If spaces were fetched (or a `doc.get` RPC was already in flight) before the doc subscription became
    // active (e.g. initial handshake lag or reconnect), invalidate once so missed updates cannot stay cached.
    if (this.spacesCache !== null || this.spacesRpcInFlight > 0) {
      this.invalidateSpaces();
    }
  }

  /** Handle a `doc` change event for `mux-app` from the dedicated doc subscription. */
  onMuxAppDocChanged(version: number | null): void {
    if (
      version !== null &&
      this.spacesCache &&
      this.spacesCache.version !== null &&
      version <= this.spacesCache.version &&
      this.spacesRpcInFlight === 0
    ) {
      return;
    }
    this.invalidateSpaces();
  }

  /** Return the cached snapshot if still within TTL, else `null`. */
  fresh(): HerdrCoreSnapshot | null {
    return this.snapshotCache.fresh();
  }

  /** Return the cached snapshot, fresh or stale, without issuing any RPC. */
  peek(): HerdrCoreSnapshot | null {
    return this.snapshotCache.peek();
  }

  /** Privacy-safe opt-in hook-first status resolution counters, or `null` before any evaluation. */
  getHookStatusResolution(): HookStatusResolution | null {
    return this.hookResolution.snapshot();
  }

  /**
   * Resolve a local terminal's TTY while preserving the last known TTY for the same `(address, pid)`
   * if `/proc/<pid>/fd/0` readlink transiently fails on Linux. Remote terminals never touch local `/proc`.
   */
  private async resolveTerminalTty(term: HcTerminal, requestedAddr?: string): Promise<string | null> {
    const addr = requestedAddr ?? term.address;
    const isRemote = addr.includes("/") || isRemoteHcAddress(term.address);
    if (isRemote || typeof term.pid !== "number" || term.pid <= 0) return null;
    const key = term.address || addr;
    const resolved = await this.config.resolveTty(term.pid).catch((err) => {
      const backendErrorCode = extractErrorCode(err);
      log.debug(
        "hc_tty_resolve_failed",
        { paneId: toHcPaneId(key), pid: term.pid, backendErrorCode },
        { key: `hc_tty_resolve_failed:${key}:${backendErrorCode}` },
      );
      return null;
    });
    const trimmed = resolved?.trim() || null;
    if (trimmed) {
      this.addresses.lastTtyByAddr.set(key, { pid: term.pid, tty: trimmed });
      return trimmed;
    }
    const prev = this.addresses.lastTtyByAddr.get(key);
    if (prev && prev.pid === term.pid) return prev.tty;
    if (prev) this.addresses.lastTtyByAddr.delete(key);
    return null;
  }

  private async processInfoFromSnapshot(
    snap: HerdrCoreSnapshot,
    nsPaneId: string,
    addr: string,
  ): Promise<PaneProcessInfo | null> {
    const cachedInfo = snap.processByPaneId.get(nsPaneId);
    if (cachedInfo) return cachedInfo;
    const term = snap.terminalsByPaneId.get(nsPaneId);
    if (!term) return null;
    const tty = await this.resolveTerminalTty(term, addr);
    const info = buildProcessInfo(term, tty);
    snap.processByPaneId.set(nsPaneId, info);
    return info;
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const [spaces, { panes, whereLabels }] = await Promise.all([this.fetchSpaces(options), this.buildSnapshot(options)]);
    const byWorkspaceId = new Map<
      string,
      { spaceId: string; explicitLabel?: string; tabIds: Set<string>; panes: PaneInfo[] }
    >();

    for (const space of spaces) {
      const wsId = toHcWorkspaceId(space.id);
      byWorkspaceId.set(wsId, {
        spaceId: space.id,
        explicitLabel: cleanHcLabel(space.name),
        tabIds: new Set((space.tabs ?? []).map((t) => toHcTabId(space.id, t.id))),
        panes: [],
      });
    }
    for (const pane of panes) {
      const parsed = parseHcWorkspaceTarget(pane.workspace_id);
      const spaceId = parsed?.spaceId ?? DEFAULT_SPACE_ID;
      const wsId = parsed ? toHcWorkspaceId(parsed.spaceId, parsed.machine) : toHcWorkspaceId(DEFAULT_SPACE_ID);
      let bucket = byWorkspaceId.get(wsId);
      if (!bucket) {
        bucket = { spaceId, explicitLabel: cleanHcLabel(spaceId), tabIds: new Set(), panes: [] };
        byWorkspaceId.set(wsId, bucket);
      }
      bucket.tabIds.add(pane.tab_id);
      bucket.panes.push(pane);
    }

    const workspaces = [...byWorkspaceId.entries()].map(([workspaceId, bucket], idx) => ({
      workspace_id: workspaceId,
      number: idx + 1,
      label:
        bucket.explicitLabel ??
        whereLabels.spaces.get(workspaceId) ??
        folderLabelFromPanes(bucket.panes) ??
        (isRawHcHashId(bucket.spaceId) ? "" : bucket.spaceId),
      focused: bucket.panes.some((p) => p.focused),
      pane_count: bucket.panes.length,
      tab_count: bucket.tabIds.size || 1,
      active_tab_id: bucket.panes[0]?.tab_id ?? [...bucket.tabIds][0] ?? null,
      agent_status: rollupStatus(bucket.panes.map((p) => p.agent_status)),
    }));
    return { type: "workspace_list", workspaces };
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const [spaces, { panes, whereLabels }] = await Promise.all([this.fetchSpaces(options), this.buildSnapshot(options)]);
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
        const parsed = parseHcTabTarget(pane.tab_id);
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

  async listPanes(options: RequestOptions = {}, fresh = false, paneId?: string): Promise<PaneListResult> {
    if (paneId !== undefined) {
      const addr = parseHcPaneId(paneId);
      if (!addr) return { type: "pane_list", panes: [] };
      let term: HcTerminal | null;
      try {
        term = (await this.rpc.rpcCall(
          "terminal.get",
          { terminal: addr },
          DEFAULT_REQUEST_TIMEOUT_MS,
          options.signal,
        )) as HcTerminal | null;
      } catch (err) {
        if (err instanceof BackendError && (err.code === "agent_not_found" || err.code === "pane_not_found")) {
          return { type: "pane_list", panes: [] };
        }
        throw err;
      }
      if (!term || typeof term !== "object" || typeof term.address !== "string" || !term.address || term.state === "finished") {
        return { type: "pane_list", panes: [] };
      }
      const nsPaneId = toHcPaneId(term.address);
      const machine = hcMachineOfAddress(term.address);
      const spaceId = term.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
      const tabRawId = term.labels?.["herdr.tab"]?.trim() || DEFAULT_TAB_ID;
      const cwd = term.cwd ?? null;
      const fgCwd = term.foreground?.cwd ?? cwd;
      const name = term.labels?.["paseo.name"]?.trim() || term.name?.trim() || null;
      const title = pickHcTitle(term, name);
      return {
        type: "pane_list",
        panes: [
          {
            pane_id: nsPaneId,
            terminal_id: nsPaneId,
            workspace_id: toHcWorkspaceId(spaceId, machine),
            tab_id: toHcTabId(spaceId, tabRawId, machine),
            focused: false,
            cwd,
            foreground_cwd: fgCwd,
            restore_error: null,
            label: name,
            agent: null,
            title,
            terminal_title: term.title ?? null,
            terminal_title_stripped: term.title ?? null,
            display_agent: null,
            agent_status: "unknown",
            state_labels: {},
            tokens: {},
            agent_session: null,
            scroll: null,
            revision: typeof term.turn === "number" ? term.turn : 0,
          },
        ],
      };
    }
    const { panes } = await this.buildSnapshot(options, fresh);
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
    if (cached && this.config.snapshotCacheTtlMs > 0) {
      const fresh = this.snapshotCache.fresh();
      if (fresh) {
        const hit = await this.processInfoFromSnapshot(fresh, nsPaneId, addr);
        if (hit) return { type: "pane_process_info", process_info: hit };
      } else {
        const hadInFlight = this.snapshotCache.hasInFlight();
        const snap = await this.buildSnapshot(options, false);
        const hit = await this.processInfoFromSnapshot(snap, nsPaneId, addr);
        if (hit) return { type: "pane_process_info", process_info: hit };
        if (!hadInFlight) throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
      }
    }
    const term = (await this.rpc.rpcCall(
      "terminal.get",
      { terminal: addr },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;
    const tty = await this.resolveTerminalTty(term, addr);
    return { type: "pane_process_info", process_info: buildProcessInfo(term, tty) };
  }

  async inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    const nsPaneId = toHcPaneId(addr);
    const remoteHost = remoteHostOf(nsPaneId);
    if (remoteHost !== null) {
      // Remote herdr-core terminal: NEVER read local `/proc`, run local `/bin/ps`, or call `resolveTty`.
      let term: HcTerminal | undefined;
      if (cached && this.config.snapshotCacheTtlMs > 0) {
        const fresh = this.snapshotCache.fresh();
        if (fresh) {
          term = fresh.terminalsByPaneId.get(nsPaneId);
        } else {
          const hadInFlight = this.snapshotCache.hasInFlight();
          const snap = await this.buildSnapshot(options, false);
          term = snap.terminalsByPaneId.get(nsPaneId);
          if (!term && !hadInFlight) {
            throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
          }
        }
      }
      if (!term) {
        term = (await this.rpc.rpcCall(
          "terminal.get",
          { terminal: addr },
          DEFAULT_REQUEST_TIMEOUT_MS,
          options.signal,
        )) as HcTerminal;
      }
      if (!cached && !term.foreground && term.state !== "finished") {
        throw new BackendError("unavailable", `Could not verify foreground process identity for herdr-core terminal ${paneId}`);
      }
      const pid = term.foreground?.pid ?? (cached ? term.pid : null) ?? null;
      return buildRemoteProcessIdentity({
        host: remoteHost,
        pid,
        tty: null,
        unsupportedReason: "herdr-core remote terminal API does not expose a foreground process start-time or instance identity",
      });
    }
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    if (!cached && proc.foreground_unknown) {
      throw new BackendError("unavailable", `Could not verify foreground process identity for herdr-core terminal ${paneId}`);
    }
    const pid = proc.foreground_process_group_id ?? (cached ? proc.shell_pid : null) ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.config.readProcessInstanceId,
    });
  }

  async buildSnapshot(options: RequestOptions, force = false): Promise<HerdrCoreSnapshot> {
    const effective = this.scope ? this.scope.effectiveSignal(options.signal) : options.signal;
    if (effective?.aborted) {
      throw this.abortError(effective);
    }
    // The shared fetch runs without a caller-specific signal so one caller aborting cannot cancel another.
    if (!force) return this.snapshotCache.get(() => this.captureSnapshot({}), effective);
    return this.snapshotCache.bypass(() => this.captureSnapshot(options), effective);
  }

  private async captureSnapshot(options: RequestOptions): Promise<HerdrCoreSnapshot> {
    const generation = this.snapshotCache.generation;
    const terminals = await this.fetchLiveTerminals(options);
    const liveAddrs = new Set(terminals.map((t) => t.address));
    const nowMs = this.config.now();
    for (const key of this.addresses.lastTtyByAddr.keys()) {
      if (!liveAddrs.has(key)) this.addresses.lastTtyByAddr.delete(key);
    }
    if (this.snapshotCache.generation === generation) {
      for (const key of this.addresses.revisionByAddr.keys()) {
        if (!liveAddrs.has(key)) this.addresses.revisionByAddr.delete(key);
      }
      for (const key of this.addresses.statusByAddr.keys()) {
        if (!liveAddrs.has(key)) this.addresses.statusByAddr.delete(key);
      }
      for (const [key, entry] of this.addresses.pendingLaunches) {
        if (!liveAddrs.has(key) || nowMs - entry.startedAt >= 60_000) {
          this.addresses.pendingLaunches.delete(key);
        }
      }
      this.addresses.pruneHookSettle(liveAddrs);
    }
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const spaces = new Map<string, string>();
    const tabs = new Map<string, string>();
    const terminalsByPaneId = new Map<string, HcTerminal>();
    const hookDirListing =
      this.config.preferHookStatus() && terminals.some((t) => !isRemoteHcAddress(t.address))
        ? await listHookEventFilesBoundedDetailed(
            hcEventsStateDir(this.config.sessionResolveOpts),
            this.config.hookStatusTimeoutMs,
          )
        : undefined;
    const mappedList = await mapConcurrent(terminals, SNAPSHOT_TERMINAL_CONCURRENCY, (term) =>
      this.mapTerminal(term, hookDirListing),
    );
    for (let i = 0; i < terminals.length; i++) {
      const term = terminals[i]!;
      const mapped = mappedList[i]!;
      panes.push(mapped.pane);
      terminalsByPaneId.set(mapped.pane.pane_id, term);
      if (mapped.agent) agents.push(mapped.agent);
      const parsedWhere = parseHcWhereLabel(term.labels?.where);
      if (parsedWhere.spaceLabel && !spaces.has(mapped.pane.workspace_id)) {
        spaces.set(mapped.pane.workspace_id, parsedWhere.spaceLabel);
      }
      if (parsedWhere.tabLabel && !tabs.has(mapped.pane.tab_id)) {
        tabs.set(mapped.pane.tab_id, parsedWhere.tabLabel);
      }
    }
    return {
      panes,
      agents,
      whereLabels: { spaces, tabs },
      terminalsByPaneId,
      processByPaneId: new Map(),
      fetchedAt: this.config.now(),
    };
  }

  /**
   * Narrow screen fallback for local terminals where an agent is running before its first OSC 7501 status
   * report (e.g. Claude Code's pre-boot Bypass Permissions confirmation dialog, where `reported: false`
   * and `status: null`). Only ever promotes `"unknown"` → `"blocked"`; any read error fails closed (`false`).
   */
  private async probeUnreportedScreenBlocked(addr: string, agentKind: string): Promise<boolean> {
    try {
      const reply = (await this.rpc.rpcCall(
        "terminal.read",
        { terminal: addr, lines: 0 },
        UNREPORTED_SCREEN_PROBE_TIMEOUT_MS,
      )) as { text?: string } | null;
      const rawText = typeof reply?.text === "string" ? reply.text : "";
      if (!rawText) return false;
      return detectScreenBlockedPrompt(agentKind, stripAnsi(rawText)) !== null;
    } catch {
      return false;
    }
  }

  async mapTerminal(
    term: HcTerminal,
    hookDirListing?: HookEventDirListing,
  ): Promise<{ pane: PaneInfo; agent: AgentInfo | null; authScreen?: AuthScreen | null }> {
    const paneId = toHcPaneId(term.address);
    const machine = hcMachineOfAddress(term.address);
    const spaceId = term.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
    const tabRawId = term.labels?.["herdr.tab"]?.trim() || DEFAULT_TAB_ID;
    const workspaceId = toHcWorkspaceId(spaceId, machine);
    const tabId = toHcTabId(spaceId, tabRawId, machine);

    const proc = buildProcessInfo(term, null);
    const probes = this.config.getProbes();
    const agentKind = detectHcAgentKind(term, proc, probes);
    const isRemote = isRemoteHcAddress(term.address);
    let fallbackStatus: AgentStatus = agentKind !== null ? mapHcStatusState(term.status) : "unknown";
    let authScreen: AuthScreen | null | undefined;
    if (
      agentKind !== null &&
      fallbackStatus === "unknown" &&
      term.reported !== true &&
      term.state !== "finished" &&
      !isRemote &&
      !proc.foreground_unknown &&
      isScreenBlockedCandidateKind(agentKind)
    ) {
      if (await this.probeUnreportedScreenBlocked(term.address, agentKind)) {
        fallbackStatus = "blocked";
      }
    } else if (
      agentKind !== null &&
      isAuthBlockedReport(term.status) &&
      term.state !== "finished" &&
      !isRemote &&
      !proc.foreground_unknown &&
      isScreenBlockedCandidateKind(agentKind)
    ) {
      // CLIs report `blocked`/`auth` while verifying saved credentials by themselves (`⣷ Signing in...`).
      authScreen = await probeHcAuthScreen(this.rpc, term.address, agentKind, UNREPORTED_SCREEN_PROBE_TIMEOUT_MS);
      if (authScreen === "in_progress") fallbackStatus = "working";
    }
    const turn = typeof term.turn === "number" && Number.isSafeInteger(term.turn) && term.turn >= 0 ? term.turn : 0;

    let sessionUnreadable = !isRemote && Boolean(proc.foreground_unknown);
    const agentSession = agentKind
      ? await resolveHcSessionRef(
          {
            address: term.address,
            agentKind,
            foregroundPid: isRemote ? null : (term.foreground?.pid ?? null),
            foregroundArgv: term.foreground?.argv,
          },
          { ...this.config.sessionResolveOpts, onUnreadable: () => { sessionUnreadable = true; } },
        )
      : null;

    let status: AgentStatus = fallbackStatus;
    const validTs = (value: unknown): number | null =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
    let statusChangedMs: number | null = validTs(term.status_ms);
    let stateChangeSeq = turn;
    // herdr-core counts a turn once its report leaves `working`, which is only when the last background shell exits.
    const endedTurns = classifyHcStatusState(term.status).rule === "osc_working_shells_only" ? turn + 1 : turn;
    let completionSeq: number | null = (status === "idle" || status === "done") && endedTurns > 0 ? endedTurns : null;
    let revision = this.addresses.revisionByAddr.get(term.address) ?? Math.max(1, turn + 1);

    const preferHook = this.config.preferHookStatus();
    if (preferHook && agentKind !== null) {
      const hookDecisionCtx = {
        paneId,
        backend: "herdr-core" as const,
        agent: agentKind,
        fallbackSource: "osc" as const,
      };
      if (isRemote || remoteHostOf(paneId) !== null) {
        this.addresses.clearHookSettleState(term.address);
        this.hookResolution.recordFallback("remotePane");
        observeHookStatusDecision(
          hookDecisionCtx,
          { status: fallbackStatus, source: "fallback", fallbackReason: "remotePane" },
          fallbackStatus,
        );
      } else if (proc.foreground_unknown) {
        this.addresses.clearHookSettleState(term.address);
        this.hookResolution.recordFallback("foregroundUnknown");
        observeHookStatusDecision(
          hookDecisionCtx,
          { status: fallbackStatus, source: "fallback", fallbackReason: "foregroundUnknown" },
          fallbackStatus,
        );
        const floored = this.addresses.syncFallbackStatus(term.address, fallbackStatus, turn);
        if (floored) {
          stateChangeSeq = floored.stateChangeSeq;
          completionSeq = floored.completionSeq;
        }
      } else {
        const expectedSessionId = agentSession?.kind === "id" ? agentSession.value : null;
        const hookResult = await readLocalPaneHookStatusDetailed({
          paneId,
          expectedAgent: agentKind,
          expectedSessionId,
          proc,
          eventsDir: hcEventsStateDir(this.config.sessionResolveOpts),
          home: this.config.sessionResolveOpts.home,
          env: this.config.sessionResolveOpts.env,
          dirListing: hookDirListing,
          readProcessStartTimeMs: this.config.readProcessStartTimeMs,
          now: this.config.now,
          timeoutMs: this.config.hookStatusTimeoutMs,
          getActiveHookPermission: this.config.getActiveHookPermission,
        });
        const fallbackPositiveIdle = this.addresses.evaluateFallbackPositiveIdle(
          term.address,
          hookResult.hook,
          fallbackStatus,
          turn,
          statusChangedMs,
        );
        const outcome = resolveHookFirstStatusWithOutcome(fallbackStatus, hookResult, {
          settleTracker: this.addresses.hookStaleSettle,
          paneId,
          fallbackPositiveIdle,
          nowMs: this.config.now(),
        });
        this.hookResolution.recordOutcome(outcome);
        observeHookStatusDecision(hookDecisionCtx, outcome, fallbackStatus, hookResult.hook);
        status = outcome.status;
        if (outcome.source === "hook") {
          statusChangedMs = validTs(hookResult.hook?.latestEventTs);
        }
        const tracked = this.addresses.observeStatus(term.address, status, turn, { fallbackStatus });
        stateChangeSeq = tracked.stateChangeSeq;
        completionSeq = tracked.completionSeq;
        if (tracked.statusChanged) {
          revision = Math.max(revision + 1, stateChangeSeq + 1);
          this.addresses.revisionByAddr.set(term.address, revision);
        }
      }
    } else if (agentKind !== null) {
      this.addresses.clearHookSettleState(term.address);
      // If hook-first status was previously active on this terminal and toggled back OFF, floor seqs so they never
      // regress and sync tracked status to `fallbackStatus` so re-enabling cannot spuriously bump `completion_seq`.
      const floored = this.addresses.syncFallbackStatus(term.address, fallbackStatus, turn);
      if (floored) {
        stateChangeSeq = floored.stateChangeSeq;
        completionSeq = floored.completionSeq;
      }
    } else {
      this.addresses.clearHookSettleState(term.address);
    }

    const name = term.labels?.["paseo.name"]?.trim() || term.name?.trim() || null;
    const title = pickHcTitle(term, name);
    const blockedOn = blockedOnOfReport(term.status);
    const cwd = term.cwd ?? null;
    const fgCwd = term.foreground?.cwd ?? cwd;

    const pane: PaneInfo = {
      pane_id: paneId,
      terminal_id: paneId,
      workspace_id: workspaceId,
      tab_id: tabId,
      focused: false,
      number: null,
      cwd,
      foreground_cwd: fgCwd,
      restore_error: null,
      label: name ?? title,
      agent: agentKind,
      title,
      terminal_title: term.title ?? null,
      terminal_title_stripped: term.title ?? null,
      display_agent: agentKind,
      agent_status: status,
      state_labels: {},
      tokens: {},
      agent_session: agentSession,
      scroll: null,
      revision,
    };

    if (agentKind !== null || term.state === "finished") {
      this.addresses.pendingLaunches.delete(term.address);
    }
    const rawPending = this.addresses.pendingLaunches.get(term.address);
    let pendingLaunch: typeof rawPending;
    if (rawPending && this.config.now() - rawPending.startedAt < 60_000) {
      pendingLaunch = rawPending;
    } else if (rawPending) {
      this.addresses.pendingLaunches.delete(term.address);
    }

    const agent: AgentInfo | null = agentKind
      ? {
          terminal_id: paneId,
          name,
          agent: agentKind,
          title,
          terminal_title: term.title ?? null,
          terminal_title_stripped: term.title ?? null,
          display_agent: agentKind,
          agent_status: status,
          status_changed_ms: statusChangedMs,
          screen_detection_skipped: term.reported === true,
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          ...(sessionUnreadable ? { agent_session_unreadable: true } : {}),
          ...(status === "blocked" && isAuthBlockedReport(term.status) && authScreen !== "prompt"
            ? { blocked_unconfirmed: true }
            : {}),
          ...(status === "blocked" && blockedOn ? { blocked_on: blockedOn } : {}),
          workspace_id: workspaceId,
          tab_id: tabId,
          pane_id: paneId,
          focused: false,
          launch_pending: false,
          interactive_ready: status === "idle" || status === "done",
          state_change_seq: stateChangeSeq,
          completion_seq: completionSeq,
          cwd,
          foreground_cwd: fgCwd,
          revision,
        }
      : pendingLaunch
        ? {
            terminal_id: paneId,
            name: name ?? pendingLaunch.name,
            agent: null,
            title: title ?? pendingLaunch.name,
            terminal_title: term.title ?? null,
            terminal_title_stripped: term.title ?? null,
            display_agent: pendingLaunch.kind,
            agent_status: "unknown",
            status_changed_ms: null,
            screen_detection_skipped: false,
            state_labels: {},
            tokens: {},
            agent_session: null,
            workspace_id: workspaceId,
            tab_id: tabId,
            pane_id: paneId,
            focused: false,
            launch_pending: true,
            interactive_ready: false,
            state_change_seq: turn,
            completion_seq: null,
            cwd,
            foreground_cwd: fgCwd,
            revision,
          }
        : null;

    return { pane, agent, ...(authScreen !== undefined ? { authScreen } : {}) };
  }

  async fetchLiveTerminals(options: RequestOptions): Promise<HcTerminal[]> {
    const res = (await this.rpc.rpcCall(
      "terminal.list",
      { all: false },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as { terminals?: HcTerminal[] };
    return (res?.terminals ?? []).filter((t) => t && t.state !== "finished");
  }

  private async fetchSpaces(options: RequestOptions): Promise<HcSpaceDoc[]> {
    const effective = this.scope ? this.scope.effectiveSignal(options.signal) : options.signal;
    if (effective?.aborted) {
      throw this.abortError(effective);
    }
    if (this.config.snapshotCacheTtlMs > 0 && this.spacesCache) {
      if (this.docSubActive) return this.spacesCache.spaces;
      const age = this.config.now() - this.spacesCache.fetchedAt;
      if (age >= 0 && age < this.config.snapshotCacheTtlMs) return this.spacesCache.spaces;
    }
    if (this.spacesInFlight) {
      return raceAbort(this.spacesInFlight, effective, HC_ABORT_MESSAGE);
    }
    const created = (async (): Promise<HcSpaceDoc[]> => {
      try {
        if (this.config.snapshotCacheTtlMs > 0 && this.ensureDocSubscription) {
          await this.ensureDocSubscription();
        }
        const generation = this.spacesGeneration;
        this.spacesRpcInFlight++;
        let res: { value?: { spaces?: HcSpaceDoc[] } | null; version?: unknown };
        try {
          res = (await this.rpc.rpcCall(
            "doc.get",
            { name: "mux-app" },
            DEFAULT_REQUEST_TIMEOUT_MS,
          )) as { value?: { spaces?: HcSpaceDoc[] } | null; version?: unknown };
        } finally {
          this.spacesRpcInFlight = Math.max(0, this.spacesRpcInFlight - 1);
        }
        const spaces = Array.isArray(res?.value?.spaces) ? res.value.spaces : [];
        const version =
          typeof res?.version === "number" && Number.isSafeInteger(res.version) && res.version >= 0
            ? res.version
            : null;
        if (!this.scope?.disposed && this.config.snapshotCacheTtlMs > 0 && this.spacesGeneration === generation) {
          this.spacesCache = { spaces, version, fetchedAt: this.config.now() };
        }
        return spaces;
      } catch (err) {
        if (!this.scope?.disposed) {
          const backendErrorCode = extractErrorCode(err);
          log.warn(
            "hc_spaces_fetch_failed",
            { backendErrorCode },
            { key: `hc_spaces_fetch_failed:${backendErrorCode}` },
          );
        }
        return [];
      }
    })().finally(() => {
      if (this.spacesInFlight === created) {
        this.spacesInFlight = null;
      }
    });
    created.catch(() => undefined);
    this.spacesInFlight = created;
    return raceAbort(created, effective, HC_ABORT_MESSAGE);
  }
}
