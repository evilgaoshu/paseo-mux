import { BackendError, type RequestOptions } from "../backend/types.js";
import type { AgentInfo, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { isRemoteHcAddress, toHcPaneId, toHcTabId, toHcWorkspaceId } from "./ids.js";
import {
  buildProcessInfo,
  DEFAULT_SPACE_ID,
  DEFAULT_TAB_ID,
  detectHcAgentKind,
  mapHcStatusState,
  parseHcWhereLabel,
  pickHcTitle,
  type HcPendingLaunch,
  type HcSpaceDoc,
  type HcTerminal,
  type HerdrCoreSnapshot,
} from "./parse.js";
import { resolveHcSessionRef, type HcSessionResolveOptions } from "./session-resolve.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, raceAbort, type HcRpcCallFn } from "./transport.js";

export interface HerdrCoreSnapshotStoreOptions {
  readonly rpcCall: HcRpcCallFn;
  readonly sessionResolveOpts: HcSessionResolveOptions;
  readonly resolveTty: (pid: number) => Promise<string | null>;
  readonly snapshotCacheTtlMs: number;
  readonly now: () => number;
}

export class HerdrCoreSnapshotStore {
  readonly revisionByAddr = new Map<string, number>();
  readonly pendingLaunches = new Map<string, HcPendingLaunch>();
  private readonly lastTtyByAddr = new Map<string, { pid: number; tty: string }>();
  private snapshotCache: HerdrCoreSnapshot | null = null;
  private snapshotInFlight: Promise<HerdrCoreSnapshot> | null = null;
  private spacesCache: { spaces: HcSpaceDoc[]; fetchedAt: number } | null = null;
  private spacesInFlight: Promise<HcSpaceDoc[]> | null = null;
  private snapshotGeneration = 0;

  constructor(private readonly opts: HerdrCoreSnapshotStoreOptions) {}

  invalidate(): void {
    this.snapshotGeneration++;
    this.snapshotCache = null;
    this.snapshotInFlight = null;
    this.spacesCache = null;
    this.spacesInFlight = null;
  }

  dispose(): void {
    // Drop cached snapshots; the generation bump keeps a fetch already in flight from caching its result.
    this.invalidate();
    this.lastTtyByAddr.clear();
  }

  freshSnapshotCache(): HerdrCoreSnapshot | null {
    if (this.opts.snapshotCacheTtlMs <= 0 || !this.snapshotCache) return null;
    const age = this.opts.now() - this.snapshotCache.fetchedAt;
    return age >= 0 && age < this.opts.snapshotCacheTtlMs ? this.snapshotCache : null;
  }

  hasSnapshotInFlight(): boolean {
    return this.snapshotInFlight !== null;
  }

  nextRevision(address: string): number {
    const next = (this.revisionByAddr.get(address) ?? 1) + 1;
    this.revisionByAddr.set(address, next);
    return next;
  }

  /**
   * Resolve a local terminal's TTY while preserving the last known TTY for the same `(address, pid)`
   * if `/proc/<pid>/fd/0` readlink transiently fails on Linux. Remote terminals never touch local `/proc`.
   */
  async resolveTerminalTty(term: HcTerminal, requestedAddr?: string): Promise<string | null> {
    const addr = requestedAddr ?? term.address;
    const isRemote = addr.includes("/") || isRemoteHcAddress(term.address);
    if (isRemote || typeof term.pid !== "number" || term.pid <= 0) return null;
    const key = term.address || addr;
    const resolved = await this.opts.resolveTty(term.pid).catch(() => null);
    const trimmed = resolved?.trim() || null;
    if (trimmed) {
      this.lastTtyByAddr.set(key, { pid: term.pid, tty: trimmed });
      return trimmed;
    }
    const prev = this.lastTtyByAddr.get(key);
    if (prev && prev.pid === term.pid) return prev.tty;
    if (prev) this.lastTtyByAddr.delete(key);
    return null;
  }

  async processInfoFromSnapshot(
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
          if (this.opts.snapshotCacheTtlMs > 0 && this.snapshotGeneration === generation) {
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
    if (this.opts.snapshotCacheTtlMs > 0 && !options.signal?.aborted && this.snapshotGeneration === generation) {
      this.snapshotCache = snap;
    }
    return snap;
  }

  private async captureSnapshot(options: RequestOptions): Promise<HerdrCoreSnapshot> {
    const terminals = await this.fetchLiveTerminals(options);
    const liveAddrs = new Set(terminals.map((t) => t.address));
    for (const key of this.lastTtyByAddr.keys()) {
      if (!liveAddrs.has(key)) this.lastTtyByAddr.delete(key);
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
      fetchedAt: this.opts.now(),
    };
  }

  async mapTerminal(term: HcTerminal): Promise<{ pane: PaneInfo; agent: AgentInfo | null }> {
    const paneId = toHcPaneId(term.address);
    const spaceId = term.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
    const tabRawId = term.labels?.["herdr.tab"]?.trim() || DEFAULT_TAB_ID;
    const workspaceId = toHcWorkspaceId(spaceId);
    const tabId = toHcTabId(spaceId, tabRawId);

    const proc = buildProcessInfo(term, null);
    const agentKind = detectHcAgentKind(term, proc);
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
          this.opts.sessionResolveOpts,
        )
      : null;

    const name = term.labels?.["paseo.name"]?.trim() || term.name?.trim() || null;
    const title = pickHcTitle(term, name);
    const cwd = term.cwd ?? null;
    const fgCwd = term.foreground?.cwd ?? cwd;
    const revision = this.revisionByAddr.get(term.address) ?? Math.max(1, turn + 1);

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
      this.pendingLaunches.delete(term.address);
    }
    const rawPending = this.pendingLaunches.get(term.address);
    const pendingLaunch =
      rawPending && Date.now() - rawPending.startedAt < 60_000
        ? rawPending
        : (rawPending ? (this.pendingLaunches.delete(term.address), undefined) : undefined);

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
    const res = (await this.opts.rpcCall(
      "terminal.list",
      { all: false },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as { terminals?: HcTerminal[] };
    return (res?.terminals ?? []).filter((t) => t && t.state !== "finished");
  }

  async fetchSpaces(options: RequestOptions): Promise<HcSpaceDoc[]> {
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "herdr-core request aborted");
    }
    if (this.opts.snapshotCacheTtlMs > 0 && this.spacesCache) {
      const age = this.opts.now() - this.spacesCache.fetchedAt;
      if (age >= 0 && age < this.opts.snapshotCacheTtlMs) return this.spacesCache.spaces;
    }
    if (this.spacesInFlight) {
      return raceAbort(this.spacesInFlight, options.signal);
    }
    const generation = this.snapshotGeneration;
    const created = (async (): Promise<HcSpaceDoc[]> => {
      try {
        const res = (await this.opts.rpcCall(
          "doc.get",
          { name: "mux-app" },
          DEFAULT_REQUEST_TIMEOUT_MS,
        )) as { value?: { spaces?: HcSpaceDoc[] } | null };
        const spaces = Array.isArray(res?.value?.spaces) ? res.value.spaces : [];
        if (this.opts.snapshotCacheTtlMs > 0 && this.snapshotGeneration === generation) {
          this.spacesCache = { spaces, fetchedAt: this.opts.now() };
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
