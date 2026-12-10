import { buildLocalProcessIdentity, buildRemoteProcessIdentity } from "../backend/process-identity.js";
import { remoteHostOf } from "../../shared/remote.js";
import { rollupStatus } from "../backend/shell-quote.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
import type {
  AgentInfo,
  PaneInfo,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
  TabListResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import {
  isRemoteHcAddress,
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
import { resolveHcSessionRef } from "./session-resolve.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, raceAbort } from "./transport.js";
import {
  buildProcessInfo,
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

/** Snapshot/spaces caching, terminal mapping and process identity of `HerdrCoreClient`. */
export class HerdrCoreSnapshots {
  private readonly config: HerdrCoreConfig;
  private readonly rpc: HerdrCoreRpc;
  private readonly addresses: HcAddressState;
  private snapshotCache: HerdrCoreSnapshot | null = null;
  private snapshotInFlight: Promise<HerdrCoreSnapshot> | null = null;
  private spacesCache: { spaces: HcSpaceDoc[]; fetchedAt: number } | null = null;
  private spacesInFlight: Promise<HcSpaceDoc[]> | null = null;
  private snapshotGeneration = 0;

  constructor(deps: { config: HerdrCoreConfig; rpc: HerdrCoreRpc; addresses: HcAddressState }) {
    this.config = deps.config;
    this.rpc = deps.rpc;
    this.addresses = deps.addresses;
  }

  /** Drops the cached snapshot and spaces; the generation bump keeps a fetch already in flight from caching its result. */
  invalidate(): void {
    this.snapshotGeneration++;
    this.snapshotCache = null;
    this.snapshotInFlight = null;
    this.spacesCache = null;
    this.spacesInFlight = null;
  }

  private freshSnapshotCache(): HerdrCoreSnapshot | null {
    if (this.config.snapshotCacheTtlMs <= 0 || !this.snapshotCache) return null;
    const age = this.config.now() - this.snapshotCache.fetchedAt;
    return age >= 0 && age < this.config.snapshotCacheTtlMs ? this.snapshotCache : null;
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
    const resolved = await this.config.resolveTty(term.pid).catch(() => null);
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

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.buildSnapshot(options);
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
      const fresh = this.freshSnapshotCache();
      if (fresh) {
        const hit = await this.processInfoFromSnapshot(fresh, nsPaneId, addr);
        if (hit) return { type: "pane_process_info", process_info: hit };
      } else {
        const hadInFlight = this.snapshotInFlight !== null;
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
        const fresh = this.freshSnapshotCache();
        if (fresh) {
          term = fresh.terminalsByPaneId.get(nsPaneId);
        } else {
          const hadInFlight = this.snapshotInFlight !== null;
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
      const pid = term.foreground?.pid ?? term.pid ?? null;
      return buildRemoteProcessIdentity({
        host: remoteHost,
        pid,
        tty: null,
        unsupportedReason: "herdr-core remote terminal API does not expose a foreground process start-time or instance identity",
      });
    }
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    const pid = proc.foreground_process_group_id ?? proc.shell_pid ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.config.readProcessInstanceId,
    });
  }

  async buildSnapshot(options: RequestOptions, force = false): Promise<HerdrCoreSnapshot> {
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "herdr-core request aborted");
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
          if (this.config.snapshotCacheTtlMs > 0 && this.snapshotGeneration === generation) {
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
    if (this.config.snapshotCacheTtlMs > 0 && !options.signal?.aborted && this.snapshotGeneration === generation) {
      this.snapshotCache = snap;
    }
    return snap;
  }

  private async captureSnapshot(options: RequestOptions): Promise<HerdrCoreSnapshot> {
    const generation = this.snapshotGeneration;
    const terminals = await this.fetchLiveTerminals(options);
    const liveAddrs = new Set(terminals.map((t) => t.address));
    const nowMs = this.config.now();
    for (const key of this.addresses.lastTtyByAddr.keys()) {
      if (!liveAddrs.has(key)) this.addresses.lastTtyByAddr.delete(key);
    }
    if (this.snapshotGeneration === generation) {
      for (const key of this.addresses.revisionByAddr.keys()) {
        if (!liveAddrs.has(key)) this.addresses.revisionByAddr.delete(key);
      }
      for (const [key, entry] of this.addresses.pendingLaunches) {
        if (!liveAddrs.has(key) || nowMs - entry.startedAt >= 60_000) {
          this.addresses.pendingLaunches.delete(key);
        }
      }
    }
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const spaces = new Map<string, string>();
    const tabs = new Map<string, string>();
    const terminalsByPaneId = new Map<string, HcTerminal>();
    for (const term of terminals) {
      const mapped = await this.mapTerminal(term);
      panes.push(mapped.pane);
      terminalsByPaneId.set(mapped.pane.pane_id, term);
      if (mapped.agent) agents.push(mapped.agent);
      const parsedWhere = parseHcWhereLabel(term.labels?.where);
      const spaceId = term.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
      if (parsedWhere.spaceLabel && !spaces.has(spaceId)) {
        spaces.set(spaceId, parsedWhere.spaceLabel);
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

  async mapTerminal(term: HcTerminal): Promise<{ pane: PaneInfo; agent: AgentInfo | null }> {
    const paneId = toHcPaneId(term.address);
    const spaceId = term.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
    const tabRawId = term.labels?.["herdr.tab"]?.trim() || DEFAULT_TAB_ID;
    const workspaceId = toHcWorkspaceId(spaceId);
    const tabId = toHcTabId(spaceId, tabRawId);

    const proc = buildProcessInfo(term, null);
    const probes = this.config.getProbes();
    const agentKind = detectHcAgentKind(term, proc, probes);
    const status = mapHcStatusState(term.status);
    const turn = typeof term.turn === "number" && Number.isSafeInteger(term.turn) && term.turn >= 0 ? term.turn : 0;
    const completionSeq = (status === "idle" || status === "done") && turn > 0 ? turn : null;

    const isRemote = isRemoteHcAddress(term.address);
    const agentSession = agentKind
      ? await resolveHcSessionRef(
          {
            address: term.address,
            agentKind,
            foregroundPid: isRemote ? null : (term.foreground?.pid ?? null),
            foregroundArgv: term.foreground?.argv,
          },
          this.config.sessionResolveOpts,
        )
      : null;

    const name = term.labels?.["paseo.name"]?.trim() || term.name?.trim() || null;
    const title = pickHcTitle(term, name);
    const cwd = term.cwd ?? null;
    const fgCwd = term.foreground?.cwd ?? cwd;
    const revision = this.addresses.revisionByAddr.get(term.address) ?? Math.max(1, turn + 1);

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
    const pendingLaunch =
      rawPending && this.config.now() - rawPending.startedAt < 60_000
        ? rawPending
        : (rawPending ? (this.addresses.pendingLaunches.delete(term.address), undefined) : undefined);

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
          screen_detection_skipped: term.reported === true,
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          workspace_id: workspaceId,
          tab_id: tabId,
          pane_id: paneId,
          focused: false,
          launch_pending: false,
          interactive_ready: status === "idle" || status === "done",
          state_change_seq: turn,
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

    return { pane, agent };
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
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "herdr-core request aborted");
    }
    if (this.config.snapshotCacheTtlMs > 0 && this.spacesCache) {
      const age = this.config.now() - this.spacesCache.fetchedAt;
      if (age >= 0 && age < this.config.snapshotCacheTtlMs) return this.spacesCache.spaces;
    }
    if (this.spacesInFlight) {
      return raceAbort(this.spacesInFlight, options.signal);
    }
    const generation = this.snapshotGeneration;
    const created = (async (): Promise<HcSpaceDoc[]> => {
      try {
        const res = (await this.rpc.rpcCall(
          "doc.get",
          { name: "mux-app" },
          DEFAULT_REQUEST_TIMEOUT_MS,
        )) as { value?: { spaces?: HcSpaceDoc[] } | null };
        const spaces = Array.isArray(res?.value?.spaces) ? res.value.spaces : [];
        if (this.config.snapshotCacheTtlMs > 0 && this.snapshotGeneration === generation) {
          this.spacesCache = { spaces, fetchedAt: this.config.now() };
        }
        return spaces;
      } catch {
        return [];
      }
    })().finally(() => {
      if (this.spacesInFlight === created) {
        this.spacesInFlight = null;
      }
    });
    created.catch(() => undefined);
    this.spacesInFlight = created;
    return raceAbort(created, options.signal);
  }
}
