import { BackendError, type RequestOptions } from "../backend/types.js";
import type {
  AgentInfo,
  PaneInfo,
  PaneListResult,
  PaneProcessInfo,
  TabListResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { rollupStatus } from "../backend/shell-quote.js";
import { isValidRexBlockId, isValidRexSessionId, isValidRexWindowId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import type { RexObserverSnapshot } from "./observer.js";
import { isEnoentBinaryError, isRexServerUnreachable, mapConcurrent, MAX_REMOTE_STALE_FAILURES, raceAbort } from "./transport.js";
import {
  asNumber,
  asRecord,
  asString,
  emptyHostSnapshot,
  type HostSnapshot,
  parseJsonSafe,
  parseRexHostsJson,
  type RawRexBlock,
  type RawRexSession,
  type RawRexWindow,
} from "./parse.js";
import type { RexBlockRegistry, RexCoreConfig, RexDisposeScope, RexTransport } from "./core.js";

/** Inspects one block into its pane, agent and process info (`RexInspector.inspectBlock`). */
export type RexBlockInspectFn = (
  block: RawRexBlock,
  options: RequestOptions,
) => Promise<{ pane: PaneInfo; agent: AgentInfo | null; proc: PaneProcessInfo }>;

/** Host snapshot caching and raw `rex` list queries of `RexClient`. */
export class RexHostSnapshots {
  readonly hostSnapshots = new Map<string, HostSnapshot>();
  readonly hostInFlight = new Map<string, Promise<HostSnapshot>>();
  /** Bumped by every write to a host so a fetch that started before the write never caches its pre-write result. */
  readonly hostGeneration = new Map<string, number>();
  readonly remoteFailureCount = new Map<string, number>();
  cachedRemoteHosts: { hosts: string[]; fetchedAt: number } | null = null;
  remoteHostsInFlight: Promise<string[]> | null = null;
  private readonly config: RexCoreConfig;
  private readonly scope: RexDisposeScope;
  private readonly transport: RexTransport;
  private readonly blocks: RexBlockRegistry;
  private readonly inspectBlock: RexBlockInspectFn;

  constructor(deps: {
    config: RexCoreConfig;
    scope: RexDisposeScope;
    transport: RexTransport;
    blocks: RexBlockRegistry;
    /** Bound late: the inspector itself lists blocks through this class. */
    inspectBlock: RexBlockInspectFn;
  }) {
    this.config = deps.config;
    this.scope = deps.scope;
    this.transport = deps.transport;
    this.blocks = deps.blocks;
    this.inspectBlock = deps.inspectBlock;
  }

  invalidateHostCache(host: string | null): void {
    const key = host ?? "";
    this.hostSnapshots.delete(key);
    // Callers arriving after a write must not join a fetch that started before it.
    this.hostInFlight.delete(key);
    this.hostGeneration.set(key, this.generationOf(key) + 1);
    if (host) this.remoteFailureCount.delete(host);
  }

  generationOf(key: string): number {
    return this.hostGeneration.get(key) ?? 0;
  }

  private pruneRemovedRemoteHosts(liveHosts: ReadonlySet<string>): void {
    for (const key of this.hostSnapshots.keys()) {
      if (key && !liveHosts.has(key) && !this.hostInFlight.has(key)) this.hostSnapshots.delete(key);
    }
    for (const key of this.remoteFailureCount.keys()) {
      if (key && !liveHosts.has(key)) this.remoteFailureCount.delete(key);
    }
    for (const key of this.hostGeneration.keys()) {
      if (key && !liveHosts.has(key) && !this.hostInFlight.has(key)) this.hostGeneration.delete(key);
    }
    this.blocks.pruneRemovedHosts(liveHosts);
  }

  warmRemoteHostsInBackground(): void {
    if (this.scope.disposed || !this.config.includeRemoteHosts || this.config.remoteCacheTtlMs <= 0) return;
    void this.rawListRemoteHosts({ signal: this.scope.signal })
      .then((hosts) => {
        if (this.scope.disposed) return;
        for (const host of hosts) {
          const cached = this.hostSnapshots.get(host);
          if (!cached || Date.now() - cached.fetchedAt >= this.config.remoteCacheTtlMs) {
            void this.startRemoteHostFetch(host);
          }
        }
      })
      .catch(() => undefined);
  }

  /** Dispose: drop every cached and in-flight host snapshot and the remote host list. */
  clear(): void {
    this.hostSnapshots.clear();
    this.hostInFlight.clear();
    this.hostGeneration.clear();
    this.remoteFailureCount.clear();
    this.cachedRemoteHosts = null;
    this.remoteHostsInFlight = null;
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const snap = await this.fullSnapshot(options);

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

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const snap = await this.fullSnapshot(options);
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

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.snapshotState(options);
    return { type: "pane_list", panes };
  }

  /** Capture full pane + agent snapshot across local and configured remote Rex hosts. */
  async snapshotState(options: RequestOptions = {}): Promise<RexObserverSnapshot> {
    const snap = await this.fullSnapshot(options);
    return { panes: snap.panes, agents: snap.agents };
  }

  private async fullSnapshot(options: RequestOptions): Promise<HostSnapshot> {
    const localPromise = this.getHostSnapshot(null, options);
    // Prevent unhandled rejection if `rawListRemoteHosts` aborts/throws before `localPromise` is awaited below.
    localPromise.catch(() => undefined);
    const remoteHosts = this.config.includeRemoteHosts ? await this.rawListRemoteHosts(options) : [];
    const [localSnap, ...remoteSnaps] = await Promise.all([
      localPromise,
      ...remoteHosts.map((host) => this.getHostSnapshot(host, options)),
    ]);
    const sessions: RawRexSession[] = [];
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();
    for (const snap of [localSnap, ...remoteSnaps]) {
      sessions.push(...snap.sessions);
      windows.push(...snap.windows);
      blocks.push(...snap.blocks);
      panes.push(...snap.panes);
      agents.push(...snap.agents);
      for (const [k, v] of snap.processByPaneId) processByPaneId.set(k, v);
    }
    return {
      host: null,
      sessions,
      windows,
      blocks,
      panes,
      agents,
      processByPaneId,
      fetchedAt: Date.now(),
    };
  }

  startRemoteHostFetch(host: string): Promise<HostSnapshot> {
    if (this.scope.disposed) return Promise.resolve(emptyHostSnapshot(host));
    const existing = this.hostInFlight.get(host);
    if (existing) return existing;
    const generation = this.generationOf(host);
    const promise = this.fetchHostSnapshot(host, { signal: this.scope.signal }, { throwOnRemoteError: true })
      .then((snap) => {
        if (this.scope.disposed || this.generationOf(host) !== generation) return snap;
        this.remoteFailureCount.delete(host);
        if (this.config.remoteCacheTtlMs > 0) {
          this.hostSnapshots.set(host, snap);
        }
        return snap;
      })
      .catch(() => {
        if (this.scope.disposed || this.generationOf(host) !== generation) return { ...emptyHostSnapshot(host), fetchedAt: Date.now() };
        const failures = (this.remoteFailureCount.get(host) ?? 0) + 1;
        this.remoteFailureCount.set(host, failures);
        const prev = this.hostSnapshots.get(host);
        if (prev && failures < MAX_REMOTE_STALE_FAILURES) {
          const preserved: HostSnapshot = { ...prev, fetchedAt: Date.now() };
          if (this.config.remoteCacheTtlMs > 0) {
            this.hostSnapshots.set(host, preserved);
          }
          return preserved;
        }
        const empty: HostSnapshot = { ...emptyHostSnapshot(host), fetchedAt: Date.now() };
        if (this.config.remoteCacheTtlMs > 0) {
          this.hostSnapshots.set(host, empty);
        } else {
          this.hostSnapshots.delete(host);
        }
        return empty;
      })
      .finally(() => {
        if (this.hostInFlight.get(host) === promise) {
          this.hostInFlight.delete(host);
        }
      });
    this.hostInFlight.set(host, promise);
    return promise;
  }

  private async getHostSnapshot(host: string | null, options: RequestOptions): Promise<HostSnapshot> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw new BackendError("aborted", "rex request aborted");
    }
    const key = host ?? "";
    const ttl = host ? this.config.remoteCacheTtlMs : this.config.localCacheTtlMs;
    const cached = this.hostSnapshots.get(key);
    if (cached && ttl > 0 && Date.now() - cached.fetchedAt < ttl) {
      return cached;
    }

    if (host !== null) {
      const promise = this.startRemoteHostFetch(host);
      // Warm cache: stale-while-revalidate immediately so remote SSH latency never stalls overview polls.
      if (cached && ttl > 0) {
        return cached;
      }
      if (this.config.remoteColdWaitMs <= 0) {
        return emptyHostSnapshot(host);
      }
      // Cold cache: wait up to `remoteColdWaitMs` (or caller/dispose abort), while letting the background fetch finish warming.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<HostSnapshot>((resolveWait) => {
            timer = setTimeout(() => resolveWait(emptyHostSnapshot(host)), this.config.remoteColdWaitMs);
            timer.unref?.();
            if (effective.aborted) {
              resolveWait(emptyHostSnapshot(host));
              return;
            }
            onAbort = () => resolveWait(emptyHostSnapshot(host));
            effective.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (onAbort) effective.removeEventListener("abort", onAbort);
      }
    }

    return raceAbort(this.hostInFlight.get(key) ?? this.startLocalHostFetch(), effective);
  }

  /**
   * Live local snapshot for the push observer: always a new fetch (an in-flight one may predate the event being
   * handled), but published as the shared in-flight fetch and written to the TTL cache, so overview polls that
   * arrive meanwhile reuse it instead of running their own `rex` scan.
   */
  fetchLocalSnapshotLive(options: RequestOptions): Promise<HostSnapshot> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      return Promise.reject(new BackendError("aborted", "rex request aborted"));
    }
    return raceAbort(this.startLocalHostFetch(), effective);
  }

  /** Shared local fetch without a caller-specific signal, so one caller aborting cannot cancel another. */
  private startLocalHostFetch(): Promise<HostSnapshot> {
    const key = "";
    const generation = this.generationOf(key);
    const created: Promise<HostSnapshot> = this.fetchHostSnapshot(null, { signal: this.scope.signal })
      .then((snap) => {
        if (!this.scope.disposed && this.config.localCacheTtlMs > 0 && this.generationOf(key) === generation) {
          this.hostSnapshots.set(key, snap);
        }
        return snap;
      })
      .finally(() => {
        if (this.hostInFlight.get(key) === created) {
          this.hostInFlight.delete(key);
        }
      });
    this.hostInFlight.set(key, created);
    void created.catch(() => undefined);
    return created;
  }

  async fetchHostSnapshot(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<HostSnapshot> {
    const hostKey = host ?? "";
    const generation = this.generationOf(hostKey);
    const listingState = { ok: true };
    const sessions = await this.rawListSessionsFor(host, options, { ...behavior, listingState });
    const layouts = await mapConcurrent(sessions, host ? 2 : 6, (session) =>
      this.rawListSessionLayoutFor(host, session.id, options, { ...behavior, listingState }),
    );
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    for (const layout of layouts) {
      windows.push(...layout.windows);
      blocks.push(...layout.blocks);
    }

    const inspected = await mapConcurrent(blocks, host ? 2 : 8, async (block) => {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      return this.inspectBlock(block, options);
    });

    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();
    for (const item of inspected) {
      panes.push(item.pane);
      if (item.agent) agents.push(item.agent);
      processByPaneId.set(item.pane.pane_id, item.proc);
    }
    if (listingState.ok && this.generationOf(hostKey) === generation) {
      this.blocks.pruneHost(host, new Set(panes.map((p) => p.pane_id)));
    }
    return {
      host,
      sessions,
      windows,
      blocks,
      panes,
      agents,
      processByPaneId,
      fetchedAt: Date.now(),
    };
  }

  async rawListRemoteHosts(options: RequestOptions): Promise<string[]> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw new BackendError("aborted", "rex request aborted");
    }
    if (this.cachedRemoteHosts && this.config.hostListCacheTtlMs > 0 && Date.now() - this.cachedRemoteHosts.fetchedAt < this.config.hostListCacheTtlMs) {
      return this.cachedRemoteHosts.hosts;
    }
    let promise = this.remoteHostsInFlight;
    if (!promise) {
      // Run shared in-flight discovery without a caller-specific signal so one caller aborting cannot cancel another.
      const created = (async () => {
        try {
          const { stdout } = await this.transport.runServerFor(null, ["hosts", "list", "--json"], {
            signal: this.scope.signal,
          });
          const hosts = parseRexHostsJson(stdout);
          this.pruneRemovedRemoteHosts(new Set(hosts));
          if (!this.scope.disposed && this.config.hostListCacheTtlMs > 0) {
            this.cachedRemoteHosts = { hosts, fetchedAt: Date.now() };
          }
          return hosts;
        } catch {
          return this.cachedRemoteHosts?.hosts ?? [];
        }
      })().finally(() => {
        if (this.remoteHostsInFlight === created) {
          this.remoteHostsInFlight = null;
        }
      });
      this.remoteHostsInFlight = created;
      promise = created;
    }
    return raceAbort(promise, effective);
  }

  async rawListSessionsFor(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean; listingState?: { ok: boolean } } = {},
  ): Promise<RawRexSession[]> {
    try {
      const { stdout } = await this.transport.runServerFor(host, ["ls", "--json"], { signal: options.signal });
      const parsed = parseJsonSafe(stdout);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.sessions)
          ? (asRecord(parsed)!.sessions as unknown[])
          : [];
      const out: RawRexSession[] = [];
      for (const item of list) {
        const rec = asRecord(item);
        if (!rec) continue;
        const rawId = asString(rec.session_id) ?? asString(rec.id);
        if (!rawId) continue;
        const id = rawId.startsWith("session:") ? rawId : `session:${rawId}`;
        if (!isValidRexSessionId(id)) continue;
        out.push({ host, id, label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "" });
      }
      return out;
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (behavior.listingState) behavior.listingState.ok = false;
      if (host !== null) {
        if (behavior.throwOnRemoteError) throw error;
        return [];
      }
      if (isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      throw error;
    }
  }

  private parseWindowsAndEmbeddedBlocks(
    host: string | null,
    sessionId: string,
    stdout: string,
  ): { windows: RawRexWindow[]; blocks: RawRexBlock[]; hasEmbeddedLayers: boolean; focusedBlockIds: Set<string> } {
    const parsed = parseJsonSafe(stdout);
    const root = asRecord(parsed);
    const activeWindowId = asString(root?.active_window_id) ?? null;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(root?.windows)
        ? (root.windows as unknown[])
        : [];
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    const seenBlockIds = new Set<string>();
    const focusedBlockIds = new Set<string>();
    let hasEmbeddedLayers = false;

    for (let i = 0; i < list.length; i++) {
      const rec = asRecord(list[i]);
      if (!rec) continue;
      const rawId = asString(rec.window_id) ?? asString(rec.id);
      if (!rawId) continue;
      const id = rawId.startsWith("window:") ? rawId : `window:${rawId}`;
      if (!isValidRexWindowId(id)) continue;
      const focusedBlock = asString(rec.focused_block_id);
      if (focusedBlock && (!activeWindowId || id === activeWindowId)) {
        focusedBlockIds.add(focusedBlock);
      }
      windows.push({
        host,
        id,
        sessionId,
        label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "",
        index: asNumber(rec.index) ?? i,
        active: activeWindowId ? id === activeWindowId : (rec.active === true || rec.focused === true),
      });

      if (Array.isArray(rec.layers)) {
        hasEmbeddedLayers = true;
        let blockIdx = 0;
        for (const layer of rec.layers) {
          const layerRec = asRecord(layer);
          const layerBlocks = Array.isArray(layerRec?.blocks) ? (layerRec.blocks as unknown[]) : [];
          for (const item of layerBlocks) {
            const bRec = asRecord(item);
            if (!bRec) continue;
            const creator = asString(bRec.creator_name) ?? asString(bRec.creator);
            if (creator && creator !== "com.superlogical.terminal") continue;
            const rawBlockId = asString(bRec.block_id) ?? asString(bRec.id);
            if (!rawBlockId) continue;
            const blockId = rawBlockId.startsWith("block:") ? rawBlockId : `block:${rawBlockId}`;
            if (!isValidRexBlockId(blockId) || seenBlockIds.has(blockId)) continue;
            seenBlockIds.add(blockId);
            blocks.push({
              host,
              id: blockId,
              sessionId,
              windowId: id,
              label: asString(bRec.label)?.trim() ?? asString(bRec.title)?.trim() ?? "",
              index: asNumber(bRec.index) ?? blockIdx++,
              focused: focusedBlockIds.size > 0 ? focusedBlockIds.has(blockId) : (bRec.focused === true || bRec.active === true),
            });
          }
        }
      }
    }
    return { windows, blocks, hasEmbeddedLayers, focusedBlockIds };
  }

  async rawListSessionLayoutFor(
    host: string | null,
    sessionId: string,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean; listingState?: { ok: boolean } } = {},
  ): Promise<{ windows: RawRexWindow[]; blocks: RawRexBlock[] }> {
    if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
    try {
      const winRes = await this.transport.runServerFor(host, ["window", "ls", "-s", sessionId, "--json"], {
        signal: options.signal,
      }).catch((error) => {
        if (error instanceof BackendError && error.code === "aborted") throw error;
        if (behavior.listingState) behavior.listingState.ok = false;
        if (host !== null && behavior.throwOnRemoteError) throw error;
        return { stdout: "", stderr: "" };
      });
      const { windows, blocks, hasEmbeddedLayers, focusedBlockIds } = this.parseWindowsAndEmbeddedBlocks(
        host,
        sessionId,
        winRes.stdout,
      );
      if (hasEmbeddedLayers) {
        return { windows, blocks };
      }

      const blkRes = await this.transport.runServerFor(host, ["block", "ls", "-s", sessionId, "--json"], {
        signal: options.signal,
      });
      const parsed = parseJsonSafe(blkRes.stdout);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.blocks)
          ? (asRecord(parsed)!.blocks as unknown[])
          : [];
      const fallbackBlocks: RawRexBlock[] = [];
      for (let i = 0; i < list.length; i++) {
        const rec = asRecord(list[i]);
        if (!rec) continue;
        const creator = asString(rec.creator_name) ?? asString(rec.creator);
        if (creator && creator !== "com.superlogical.terminal") continue;
        const rawId = asString(rec.block_id) ?? asString(rec.id);
        const rawWid = asString(rec.window_id) ?? asString(rec.windowId);
        if (!rawId || !rawWid) continue;
        const id = rawId.startsWith("block:") ? rawId : `block:${rawId}`;
        const windowId = rawWid.startsWith("window:") ? rawWid : `window:${rawWid}`;
        if (!isValidRexBlockId(id) || !isValidRexWindowId(windowId)) continue;
        fallbackBlocks.push({
          host,
          id,
          sessionId,
          windowId,
          label: asString(rec.label)?.trim() ?? asString(rec.title)?.trim() ?? "",
          index: asNumber(rec.index) ?? i,
          focused: focusedBlockIds.size > 0 ? focusedBlockIds.has(id) : (rec.focused === true || rec.active === true),
        });
      }
      return { windows, blocks: fallbackBlocks };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (behavior.listingState) behavior.listingState.ok = false;
      if (host !== null && behavior.throwOnRemoteError) throw error;
      if (host !== null || isRexServerUnreachable(error) || isEnoentBinaryError(error)) {
        return { windows: [], blocks: [] };
      }
      return { windows: [], blocks: [] };
    }
  }

  async rawListWindowsFor(host: string | null, options: RequestOptions): Promise<RawRexWindow[]> {
    const sessions = await this.rawListSessionsFor(host, options);
    const out: RawRexWindow[] = [];
    for (const session of sessions) {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      try {
        const { stdout } = await this.transport.runServerFor(host, ["window", "ls", "-s", session.id, "--json"], {
          signal: options.signal,
        });
        out.push(...this.parseWindowsAndEmbeddedBlocks(host, session.id, stdout).windows);
      } catch (error) {
        if (error instanceof BackendError && error.code === "aborted") throw error;
        if (host !== null || isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      }
    }
    return out;
  }

  async rawListBlocksFor(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<RawRexBlock[]> {
    const sessions = await this.rawListSessionsFor(host, options, behavior);
    const layouts = await mapConcurrent(sessions, host ? 2 : 6, (session) =>
      this.rawListSessionLayoutFor(host, session.id, options, behavior),
    );
    return layouts.flatMap((layout) => layout.blocks);
  }
}
