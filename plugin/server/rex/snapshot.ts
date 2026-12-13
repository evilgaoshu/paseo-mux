import { isAbortedOrRetiredError, type RequestOptions } from "../backend/types.js";
import type {
  AgentInfo,
  PaneInfo,
  PaneListResult,
  PaneProcessInfo,
  TabListResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { rollupStatus } from "../backend/shell-quote.js";
import { mapConcurrent, raceAbort } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { SnapshotCache } from "../backend/snapshot-cache.js";
import { isValidRexBlockId, isValidRexSessionId, isValidRexWindowId, toRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import type { RexIncrementalEventResult, RexObserverSnapshot } from "./observer.js";
import { isEnoentBinaryError, isRexServerUnreachable, MAX_REMOTE_STALE_FAILURES, REX_ABORT_MESSAGE } from "./transport.js";
import {
  asNumber,
  asRecord,
  asString,
  emptyHostSnapshot,
  type HostSnapshot,
  type ParsedRexEvent,
  parseJsonSafe,
  parseRexHostsJson,
  type RawRexBlock,
  type RawRexSession,
  type RawRexWindow,
  type RexBlockInspectState,
  type RexBlockRefreshRequest,
  type RexBlockRefreshScope,
} from "./parse.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { InspectedRexBlock, RexBlockEventPatchResult } from "./session-resolve.js";

export interface RexBlockInspectOptions {
  /** True for live validation/write checks: never preserve stale state, throw on probe failure. */
  live?: boolean;
  /** Previous known block inspect state for overview/observer fallback on transient probe failure. */
  prevState?: RexBlockInspectState;
  /** Prior host-level consecutive failure count coordinated with `MAX_REMOTE_STALE_FAILURES`. */
  hostFailures?: number;
}

/** Inspects one block into its pane, agent, process info, and raw inspect state (`RexInspector.inspectBlock`). */
export type RexBlockInspectFn = (
  block: RawRexBlock,
  options: RequestOptions,
  inspectOptions?: RexBlockInspectOptions,
) => Promise<InspectedRexBlock | null>;

function markHostSnapshotStale(snap: HostSnapshot, fetchedAt?: number): HostSnapshot {
  const panes = snap.panes.map((p) => (p.stale ? p : { ...p, stale: true }));
  const agents = snap.agents.map((a) => (a.stale ? a : { ...a, stale: true }));
  return {
    ...snap,
    panes,
    agents,
    stale: true,
    lastFreshAt: snap.lastFreshAt ?? snap.fetchedAt,
    ...(fetchedAt !== undefined ? { fetchedAt } : {}),
  };
}

export type RexBlockRefreshInspectFn = (
  block: RawRexBlock,
  options: RequestOptions,
) => Promise<InspectedRexBlock | null>;

export type RexBlockApplyEventFn = (
  state: RexBlockInspectState,
  event: ParsedRexEvent,
  options: RequestOptions,
) => Promise<RexBlockEventPatchResult>;

export type RexBlockRefreshStateFn = (
  state: RexBlockInspectState,
  scopes: ReadonlySet<RexBlockRefreshScope>,
  options: RequestOptions,
) => Promise<InspectedRexBlock | null>;

/** Host snapshot caching and raw `rex` list queries of `RexClient`. */
export class RexHostSnapshots {
  /**
   * One TTL + single-flight cache per host (`""` = local). Its generation is bumped by every write to the host so a
   * fetch that started before the write never caches its pre-write result.
   */
  private readonly hosts = new Map<string, SnapshotCache<HostSnapshot>>();
  /** Latest full/incrementally-maintained snapshot per host (`""` = local), retained even when TTL caching is 0. */
  private readonly observedState = new Map<string, HostSnapshot>();
  readonly remoteFailureCount = new Map<string, number>();
  cachedRemoteHosts: { hosts: string[]; fetchedAt: number } | null = null;
  remoteHostsInFlight: Promise<string[]> | null = null;
  private readonly config: RexCoreConfig;
  private readonly scope: DisposeScope;
  private readonly transport: RexTransport;
  private readonly blocks: RexBlockRegistry;
  private readonly inspectBlock: RexBlockInspectFn;
  private readonly inspectBlockForRefresh?: RexBlockRefreshInspectFn;
  private readonly applyBlockEvent?: RexBlockApplyEventFn;
  private readonly refreshBlockState?: RexBlockRefreshStateFn;

  constructor(deps: {
    config: RexCoreConfig;
    scope: DisposeScope;
    transport: RexTransport;
    blocks: RexBlockRegistry;
    /** Bound late: the inspector itself lists blocks through this class. */
    inspectBlock: RexBlockInspectFn;
    inspectBlockForRefresh?: RexBlockRefreshInspectFn;
    applyBlockEvent?: RexBlockApplyEventFn;
    refreshBlockState?: RexBlockRefreshStateFn;
  }) {
    this.config = deps.config;
    this.scope = deps.scope;
    this.transport = deps.transport;
    this.blocks = deps.blocks;
    this.inspectBlock = deps.inspectBlock;
    this.inspectBlockForRefresh = deps.inspectBlockForRefresh;
    this.applyBlockEvent = deps.applyBlockEvent;
    this.refreshBlockState = deps.refreshBlockState;
  }

  private hostCache(key: string): SnapshotCache<HostSnapshot> {
    let cache = this.hosts.get(key);
    if (!cache) {
      cache = new SnapshotCache<HostSnapshot>({
        ttlMs: key ? this.config.remoteCacheTtlMs : this.config.localCacheTtlMs,
        now: () => this.config.now(),
        abortMessage: REX_ABORT_MESSAGE,
        canStore: () => !this.scope.disposed,
      });
      this.hosts.set(key, cache);
    }
    return cache;
  }

  private isUsableRemoteStaleSnapshot(host: string, snap: HostSnapshot): boolean {
    if (this.config.remoteCacheTtlMs <= 0) return false;
    const failures = this.remoteFailureCount.get(host) ?? 0;
    if (failures >= MAX_REMOTE_STALE_FAILURES) return false;
    const maxAge = this.config.remoteMaxStaleMs;
    if (maxAge <= 0) return false;
    const origin = snap.lastFreshAt ?? snap.fetchedAt;
    if (origin <= 0) return false;
    const age = this.config.now() - origin;
    return age >= 0 && age < maxAge;
  }

  /** A host's (`""` = local) cached snapshot if it is still within that host's TTL. */
  freshHostSnapshot(key: string): HostSnapshot | null {
    return this.hosts.get(key)?.fresh() ?? null;
  }

  /**
   * Cached snapshot for overview / dedup read-only probes (`cached: true`).
   * - Returns the fresh snapshot when within TTL (bounded by max stale age/failures if failure-backed).
   * - For a remote host whose TTL has expired, returns the known stale snapshot while triggering a
   *   background refresh as long as it stays within `MAX_REMOTE_STALE_FAILURES` and `remoteMaxStaleMs`.
   * - Never used by live validation/write paths (`cached: false` / omitted).
   */
  cachedHostSnapshotForOverview(host: string | null): HostSnapshot | null {
    const key = host ?? "";
    const cache = this.hosts.get(key);
    if (!cache) return null;
    const fresh = cache.fresh();
    if (fresh) {
      if (!fresh.stale || host === null) return fresh;
      return this.isUsableRemoteStaleSnapshot(host, fresh) ? fresh : null;
    }
    if (host !== null) {
      const stale = cache.peek();
      if (stale && this.isUsableRemoteStaleSnapshot(host, stale)) {
        void this.startRemoteHostFetch(host);
        return stale;
      }
    }
    return null;
  }

  /** Every cached remote host snapshot, fresh or stale. */
  cachedRemoteSnapshots(): HostSnapshot[] {
    const out: HostSnapshot[] = [];
    for (const [key, cache] of this.hosts) {
      const snap = key ? cache.peek() : null;
      if (snap) out.push(snap);
    }
    return out;
  }

  invalidateHostCache(host: string | null, options: { structural?: boolean } = {}): void {
    // Callers arriving after a write must not join a fetch that started before it.
    const key = host ?? "";
    this.hostCache(key).invalidate();
    if (options.structural) {
      this.observedState.delete(key);
    }
    if (host) this.remoteFailureCount.delete(host);
  }

  generationOf(key: string): number {
    return this.hosts.get(key)?.generation ?? 0;
  }

  private pruneRemovedRemoteHosts(liveHosts: ReadonlySet<string>): void {
    for (const [key, cache] of this.hosts) {
      if (key && !liveHosts.has(key) && !cache.hasInFlight()) this.hosts.delete(key);
    }
    for (const key of this.observedState.keys()) {
      if (key && !liveHosts.has(key)) this.observedState.delete(key);
    }
    for (const key of this.remoteFailureCount.keys()) {
      if (key && !liveHosts.has(key)) this.remoteFailureCount.delete(key);
    }
    this.blocks.pruneRemovedHosts(liveHosts);
  }

  warmRemoteHostsInBackground(): void {
    if (this.scope.disposed || !this.config.includeRemoteHosts || this.config.remoteCacheTtlMs <= 0) return;
    void this.rawListRemoteHosts({ signal: this.scope.signal })
      .then((hosts) => {
        if (this.scope.disposed) return;
        for (const host of hosts) {
          if (!this.freshHostSnapshot(host)) void this.startRemoteHostFetch(host);
        }
      })
      .catch(() => undefined);
  }

  /** Dispose: drop every cached and in-flight host snapshot and the remote host list. */
  clear(): void {
    this.hosts.clear();
    this.observedState.clear();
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

  async listPanes(options: RequestOptions = {}, fresh = false): Promise<PaneListResult> {
    const { panes } = await this.snapshotState(options, fresh);
    return { type: "pane_list", panes };
  }

  /** Capture full pane + agent snapshot across local and configured remote Rex hosts. */
  async snapshotState(options: RequestOptions = {}, fresh = false): Promise<RexObserverSnapshot> {
    const snap = await this.fullSnapshot(options, fresh);
    return { panes: snap.panes, agents: snap.agents };
  }

  private async fullSnapshot(options: RequestOptions, fresh = false): Promise<HostSnapshot> {
    const localPromise = this.getHostSnapshot(null, options, fresh);
    // Prevent unhandled rejection if `rawListRemoteHosts` aborts/throws before `localPromise` is awaited below.
    localPromise.catch(() => undefined);
    const remoteHosts = this.config.includeRemoteHosts ? await this.rawListRemoteHosts(options) : [];
    const [localSnap, ...remoteSnaps] = await Promise.all([
      localPromise,
      ...remoteHosts.map((host) => this.getHostSnapshot(host, options, fresh)),
    ]);
    const sessions: RawRexSession[] = [];
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();
    const blockStateByPaneId = new Map<string, RexBlockInspectState>();
    for (const snap of [localSnap, ...remoteSnaps]) {
      sessions.push(...snap.sessions);
      windows.push(...snap.windows);
      blocks.push(...snap.blocks);
      panes.push(...snap.panes);
      agents.push(...snap.agents);
      for (const [k, v] of snap.processByPaneId) processByPaneId.set(k, v);
      for (const [k, v] of snap.blockStateByPaneId) blockStateByPaneId.set(k, v);
    }
    return {
      host: null,
      sessions,
      windows,
      blocks,
      panes,
      agents,
      processByPaneId,
      blockStateByPaneId,
      fetchedAt: this.config.now(),
    };
  }

  startRemoteHostFetch(host: string): Promise<HostSnapshot> {
    if (this.scope.disposed) return Promise.resolve(emptyHostSnapshot(host));
    const cache = this.hostCache(host);
    // A remote fetch never rejects: a failure resolves to the stale snapshot (until MAX_REMOTE_STALE_FAILURES
    // or remoteMaxStaleMs) or an empty one. The cache stores whichever it resolves to, unless the host was
    // written to (or the client disposed) since the fetch started, or a fetch that started later has stored
    // already: the fallback re-stamps `fetchedAt` for backoff while preserving `lastFreshAt` for age checks.
    return cache.join(() => {
      const generation = cache.generation;
      const current = () => !this.scope.disposed && cache.generation === generation;
      return this.fetchHostSnapshot(host, { signal: this.scope.signal }, { throwOnRemoteError: true })
        .then((snap) => {
          if (current()) {
            let maxBlockFailures = 0;
            for (const state of snap.blockStateByPaneId.values()) {
              if (state.stale) {
                maxBlockFailures = Math.max(maxBlockFailures, state.consecutiveFailures ?? 1);
              }
            }
            if (maxBlockFailures > 0) {
              this.remoteFailureCount.set(host, maxBlockFailures);
            } else {
              this.remoteFailureCount.delete(host);
            }
          }
          return snap;
        })
        .catch((): HostSnapshot => {
          const nowMs = this.config.now();
          if (!current()) return { ...emptyHostSnapshot(host), fetchedAt: nowMs, lastFreshAt: 0 };
          const failures = (this.remoteFailureCount.get(host) ?? 0) + 1;
          this.remoteFailureCount.set(host, failures);
          const prev = cache.peek();
          const origin = prev ? (prev.lastFreshAt ?? prev.fetchedAt) : 0;
          const age = origin > 0 ? nowMs - origin : Number.POSITIVE_INFINITY;
          const withinAge = this.config.remoteMaxStaleMs > 0 && age >= 0 && age < this.config.remoteMaxStaleMs;
          if (prev && failures < MAX_REMOTE_STALE_FAILURES && withinAge) {
            return markHostSnapshotStale(prev, nowMs);
          }
          return { ...emptyHostSnapshot(host), fetchedAt: nowMs, lastFreshAt: 0 };
        });
    });
  }

  private async getHostSnapshot(host: string | null, options: RequestOptions, fresh = false): Promise<HostSnapshot> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw this.scope.abortError(REX_ABORT_MESSAGE, effective);
    }
    const cache = this.hostCache(host ?? "");
    if (fresh) {
      if (host === null) {
        return cache.bypass(() => this.fetchHostSnapshot(null, options, { live: true }), effective);
      }
      return cache.bypass(
        () =>
          this.fetchHostSnapshot(host, options, { live: true, throwOnRemoteError: false }).catch(
            (): HostSnapshot => emptyHostSnapshot(host),
          ),
        effective,
      );
    }
    const freshSnap = cache.fresh();
    if (freshSnap) {
      if (!freshSnap.stale || host === null) return freshSnap;
      if (this.isUsableRemoteStaleSnapshot(host, freshSnap)) return freshSnap;
      return emptyHostSnapshot(host);
    }

    if (host !== null) {
      const cached = cache.peek();
      const promise = this.startRemoteHostFetch(host);
      // Warm cache: stale-while-revalidate immediately (within max stale age/failure bound) so remote SSH
      // latency never stalls overview polls, marking rows stale so they never trigger notifications or unseen dots.
      if (cached && this.isUsableRemoteStaleSnapshot(host, cached)) {
        return markHostSnapshotStale(cached);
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

    return cache.get(this.fetchLocalShared, effective);
  }

  /**
   * Live local snapshot for the push observer: always a new fetch (an in-flight one may predate the event being
   * handled), but published as the shared in-flight fetch and written to the TTL cache, so overview polls that
   * arrive meanwhile reuse it instead of running their own `rex` scan.
   */
  fetchLocalSnapshotLive(options: RequestOptions): Promise<HostSnapshot> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      return Promise.reject(this.scope.abortError(REX_ABORT_MESSAGE, effective));
    }
    return raceAbort(this.hostCache("").start(this.fetchLocalShared), effective, REX_ABORT_MESSAGE);
  }

  /**
   * Live snapshot for a push observer (local or remote): refreshes `observedState` and publishes into the host's
   * TTL cache so overview polls arriving right after reuse the fresh snapshot instead of re-scanning.
   */
  fetchObservedHostSnapshot(host: string | null, options: RequestOptions): Promise<HostSnapshot> {
    if (host === null) {
      return this.fetchLocalSnapshotLive(options);
    }
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      return Promise.reject(this.scope.abortError(REX_ABORT_MESSAGE, effective));
    }
    return this.hostCache(host).bypass(
      () => this.fetchHostSnapshot(host, { signal: effective }, { throwOnRemoteError: true }),
      effective,
    );
  }

  private replacePaneInSnapshot(
    snap: HostSnapshot,
    inspected: InspectedRexBlock,
    createdBlock?: RawRexBlock,
  ): HostSnapshot {
    const paneId = inspected.pane.pane_id;
    const blockId = inspected.state.block.id;

    let blocks = snap.blocks;
    if (createdBlock) {
      const existingIdx = snap.blocks.findIndex((b) => b.id === blockId);
      blocks =
        existingIdx >= 0
          ? snap.blocks.map((b, i) => (i === existingIdx ? inspected.state.block : b))
          : [...snap.blocks, inspected.state.block];
    } else {
      const existingIdx = snap.blocks.findIndex((b) => b.id === blockId);
      if (existingIdx >= 0 && snap.blocks[existingIdx] !== inspected.state.block) {
        blocks = snap.blocks.map((b, i) => (i === existingIdx ? inspected.state.block : b));
      }
    }

    const paneIdx = snap.panes.findIndex((p) => p.pane_id === paneId);
    const panes =
      paneIdx >= 0
        ? snap.panes.map((p, i) => (i === paneIdx ? inspected.pane : p))
        : [...snap.panes, inspected.pane];

    const agentIdx = snap.agents.findIndex((a) => a.pane_id === paneId);
    let agents: AgentInfo[];
    if (inspected.agent) {
      agents =
        agentIdx >= 0
          ? snap.agents.map((a, i) => (i === agentIdx ? inspected.agent! : a))
          : [...snap.agents, inspected.agent];
    } else {
      agents = agentIdx >= 0 ? snap.agents.filter((_, i) => i !== agentIdx) : snap.agents;
    }

    const processByPaneId = new Map(snap.processByPaneId);
    processByPaneId.set(paneId, inspected.proc);
    const blockStateByPaneId = new Map(snap.blockStateByPaneId);
    blockStateByPaneId.set(paneId, inspected.state);

    return {
      ...snap,
      blocks,
      panes,
      agents,
      processByPaneId,
      blockStateByPaneId,
      fetchedAt: this.config.now(),
      lastFreshAt: this.config.now(),
      stale: false,
    };
  }

  private removePaneFromSnapshot(snap: HostSnapshot, paneId: string, blockId: string): HostSnapshot {
    const processByPaneId = new Map(snap.processByPaneId);
    processByPaneId.delete(paneId);
    const blockStateByPaneId = new Map(snap.blockStateByPaneId);
    blockStateByPaneId.delete(paneId);
    return {
      ...snap,
      blocks: snap.blocks.filter((b) => b.id !== blockId),
      panes: snap.panes.filter((p) => p.pane_id !== paneId),
      agents: snap.agents.filter((a) => a.pane_id !== paneId),
      processByPaneId,
      blockStateByPaneId,
      fetchedAt: this.config.now(),
      lastFreshAt: this.config.now(),
      stale: false,
    };
  }

  private async publishObservedSnapshot(
    host: string | null,
    snap: HostSnapshot,
    expectedGeneration: number,
  ): Promise<void> {
    if (this.scope.disposed) return;
    const hostKey = host ?? "";
    this.observedState.set(hostKey, snap);
    if (this.generationOf(hostKey) === expectedGeneration) {
      await this.hostCache(hostKey).bypass(() => Promise.resolve(snap), undefined);
    }
  }

  /**
   * Apply a parsed Rex push event directly against the observed host snapshot (zero `rex` CLI subprocesses when
   * the event payload carries the state change), or return a targeted block refresh / full reconcile request.
   */
  async applyObservedEvent(
    host: string | null,
    event: ParsedRexEvent,
    options: RequestOptions,
  ): Promise<RexIncrementalEventResult> {
    if (event.kind === "ignore") return { kind: "noop" };
    if (event.kind === "resync" || event.kind === "full_reconcile") {
      return { kind: "full_reconcile" };
    }
    const hostKey = host ?? "";
    const currentSnap = this.observedState.get(hostKey);
    if (!currentSnap) {
      return { kind: "full_reconcile" };
    }

    if (event.kind === "block_closed") {
      const paneId = toRexPaneId(event.blockId, host);
      if (!currentSnap.blockStateByPaneId.has(paneId)) {
        return { kind: "noop" };
      }
      const startGen = this.generationOf(hostKey);
      const nextSnap = this.removePaneFromSnapshot(currentSnap, paneId, event.blockId);
      this.blocks.evictBlock(paneId);
      await this.publishObservedSnapshot(host, nextSnap, startGen);
      return { kind: "patched", snapshot: { panes: nextSnap.panes, agents: nextSnap.agents } };
    }

    if (event.kind === "block_created") {
      if (
        event.sessionId &&
        event.windowId &&
        currentSnap.sessions.some((s) => s.id === event.sessionId) &&
        currentSnap.windows.some((w) => w.id === event.windowId && w.sessionId === event.sessionId)
      ) {
        return {
          kind: "refresh_block",
          request: {
            blockId: event.blockId,
            sessionId: event.sessionId,
            scopes: new Set<RexBlockRefreshScope>(["all"]),
            created: { windowId: event.windowId, label: event.label, focused: event.focused },
          },
        };
      }
      return { kind: "full_reconcile" };
    }

    if (event.kind === "block_refresh") {
      const paneId = toRexPaneId(event.blockId, host);
      if (!currentSnap.blockStateByPaneId.has(paneId)) {
        return { kind: "full_reconcile" };
      }
      return {
        kind: "refresh_block",
        request: {
          blockId: event.blockId,
          sessionId: event.sessionId,
          scopes: new Set<RexBlockRefreshScope>([event.scope]),
        },
      };
    }

    if (!this.applyBlockEvent) {
      return { kind: "full_reconcile" };
    }

    const paneId = toRexPaneId(event.blockId, host);
    const blockState = currentSnap.blockStateByPaneId.get(paneId);
    if (!blockState) {
      return { kind: "full_reconcile" };
    }

    const startGen = this.generationOf(hostKey);
    const patch = await this.applyBlockEvent(blockState, event, options);
    if (patch.kind === "noop") return { kind: "noop" };
    if (patch.kind === "refresh") {
      return {
        kind: "refresh_block",
        request: {
          blockId: event.blockId,
          sessionId: event.sessionId ?? blockState.block.sessionId,
          scopes: new Set<RexBlockRefreshScope>([patch.scope]),
        },
      };
    }

    const latestSnap = this.observedState.get(hostKey);
    if (!latestSnap) {
      return { kind: "full_reconcile" };
    }
    const nextSnap = this.replacePaneInSnapshot(latestSnap, patch.inspected);
    await this.publishObservedSnapshot(host, nextSnap, startGen);
    return { kind: "patched", snapshot: { panes: nextSnap.panes, agents: nextSnap.agents } };
  }

  /**
   * Targeted single-block (or small batch) refresh: inspects only the changed block(s) without scanning
   * sessions, windows, or unchanged blocks. Returns `null` when any block is unknown/missing or host state
   * was structurally invalidated so the observer falls back to a full reconcile.
   */
  async refreshObservedBlocks(
    host: string | null,
    requests: readonly RexBlockRefreshRequest[],
    options: RequestOptions,
  ): Promise<RexObserverSnapshot | null> {
    if (!this.refreshBlockState) return null;
    const hostKey = host ?? "";
    const currentSnap = this.observedState.get(hostKey);
    if (!currentSnap || requests.length === 0) return null;
    const startGen = this.generationOf(hostKey);

    const results = await mapConcurrent(requests, host ? 2 : 8, async (req) => {
      if (this.scope.disposed || options.signal?.aborted) throw this.scope.abortError(REX_ABORT_MESSAGE, options.signal);
      const paneId = toRexPaneId(req.blockId, host);
      const existing = currentSnap.blockStateByPaneId.get(paneId);
      if (existing) {
        const refreshed = await this.refreshBlockState!(existing, req.scopes, options);
        return refreshed ? { inspected: refreshed, createdBlock: undefined } : null;
      }
      if (req.created && req.sessionId) {
        const hasSession = currentSnap.sessions.some((s) => s.id === req.sessionId);
        const hasWindow = currentSnap.windows.some(
          (w) => w.id === req.created!.windowId && w.sessionId === req.sessionId,
        );
        if (!hasSession || !hasWindow) return null;
        const winBlockCount = currentSnap.blocks.filter((b) => b.windowId === req.created!.windowId).length;
        const newBlock: RawRexBlock = {
          host,
          id: req.blockId,
          sessionId: req.sessionId,
          windowId: req.created.windowId,
          label: req.created.label,
          index: winBlockCount,
          focused: req.created.focused,
        };
        const inspected = this.inspectBlockForRefresh
          ? await this.inspectBlockForRefresh(newBlock, options)
          : await this.inspectBlock(newBlock, options);
        return inspected ? { inspected, createdBlock: newBlock } : null;
      }
      return null;
    });

    if (results.some((r) => r === null)) {
      return null;
    }

    let nextSnap = this.observedState.get(hostKey);
    if (!nextSnap) return null;
    for (const item of results) {
      if (item) {
        nextSnap = this.replacePaneInSnapshot(nextSnap, item.inspected, item.createdBlock);
      }
    }
    await this.publishObservedSnapshot(host, nextSnap, startGen);
    return { panes: nextSnap.panes, agents: nextSnap.agents };
  }

  /** Shared local fetch without a caller-specific signal, so one caller aborting cannot cancel another. */
  private readonly fetchLocalShared = (): Promise<HostSnapshot> =>
    this.fetchHostSnapshot(null, { signal: this.scope.signal });

  async fetchHostSnapshot(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean; live?: boolean } = {},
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

    const cachedSnap = this.hosts.get(hostKey)?.peek() ?? null;
    const observedSnap = this.observedState.get(hostKey) ?? null;
    const prevSnap = behavior.live
      ? undefined
      : cachedSnap && observedSnap
        ? (observedSnap.fetchedAt >= cachedSnap.fetchedAt ? observedSnap : cachedSnap)
        : (observedSnap ?? cachedSnap ?? undefined);
    const hostFailures = host ? (this.remoteFailureCount.get(host) ?? 0) : 0;

    const inspected = await mapConcurrent(blocks, host ? 2 : 8, async (block) => {
      if (this.scope.disposed || options.signal?.aborted) throw this.scope.abortError(REX_ABORT_MESSAGE, options.signal);
      const paneId = toRexPaneId(block.id, block.host);
      return this.inspectBlock(block, options, {
        live: Boolean(behavior.live),
        prevState: prevSnap?.blockStateByPaneId.get(paneId),
        hostFailures,
      });
    });

    const liveBlocks: RawRexBlock[] = [];
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();
    const blockStateByPaneId = new Map<string, RexBlockInspectState>();
    for (const item of inspected) {
      if (!item) continue;
      liveBlocks.push(item.state.block);
      panes.push(item.pane);
      if (item.agent) agents.push(item.agent);
      processByPaneId.set(item.pane.pane_id, item.proc);
      blockStateByPaneId.set(item.pane.pane_id, item.state);
    }
    const nowMs = this.config.now();
    const allBlocksStale = panes.length > 0 && panes.every((p) => p.stale);
    let lastFreshAt = nowMs;
    if (allBlocksStale) {
      let oldestOrigin = nowMs;
      for (const state of blockStateByPaneId.values()) {
        if (typeof state.lastFreshAt === "number" && state.lastFreshAt > 0) {
          oldestOrigin = Math.min(oldestOrigin, state.lastFreshAt);
        }
      }
      lastFreshAt = oldestOrigin;
    }
    const snap: HostSnapshot = {
      host,
      sessions,
      windows,
      blocks: liveBlocks,
      panes,
      agents,
      processByPaneId,
      blockStateByPaneId,
      fetchedAt: nowMs,
      lastFreshAt,
      ...(allBlocksStale ? { stale: true } : {}),
    };
    if (listingState.ok && this.generationOf(hostKey) === generation) {
      this.blocks.pruneHost(host, new Set(panes.map((p) => p.pane_id)));
      if (!this.scope.disposed) {
        this.observedState.set(hostKey, snap);
      }
    }
    return snap;
  }

  async rawListRemoteHosts(options: RequestOptions): Promise<string[]> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw this.scope.abortError(REX_ABORT_MESSAGE, effective);
    }
    if (this.cachedRemoteHosts && this.config.hostListCacheTtlMs > 0) {
      // A negative age (the clock stepped back) is stale, like the host snapshots.
      const age = this.config.now() - this.cachedRemoteHosts.fetchedAt;
      if (age >= 0 && age < this.config.hostListCacheTtlMs) return this.cachedRemoteHosts.hosts;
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
            this.cachedRemoteHosts = { hosts, fetchedAt: this.config.now() };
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
    return raceAbort(promise, effective, REX_ABORT_MESSAGE);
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
      if (isAbortedOrRetiredError(error)) throw error;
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
    if (this.scope.disposed || options.signal?.aborted) throw this.scope.abortError(REX_ABORT_MESSAGE, options.signal);
    try {
      const winRes = await this.transport.runServerFor(host, ["window", "ls", "-s", sessionId, "--json"], {
        signal: options.signal,
      }).catch((error) => {
        if (isAbortedOrRetiredError(error)) throw error;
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
      if (isAbortedOrRetiredError(error)) throw error;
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
      if (this.scope.disposed || options.signal?.aborted) throw this.scope.abortError(REX_ABORT_MESSAGE, options.signal);
      try {
        const { stdout } = await this.transport.runServerFor(host, ["window", "ls", "-s", session.id, "--json"], {
          signal: options.signal,
        });
        out.push(...this.parseWindowsAndEmbeddedBlocks(host, session.id, stdout).windows);
      } catch (error) {
        if (isAbortedOrRetiredError(error)) throw error;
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
