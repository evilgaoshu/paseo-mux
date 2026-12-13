import type { RequestOptions } from "../backend/types.js";
import type {
  PaneListResult,
  TabListResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { mapConcurrent, raceAbort } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { listHookEventFilesBoundedDetailed, type HookEventDirListing } from "../backend/hook-status.js";
import { SnapshotCache } from "../backend/snapshot-cache.js";
import { rexEventsStateDir } from "./hooks.js";
import { createLogger, extractErrorCode } from "../log.js";
import { observability } from "../observability.js";
import { parseRexPaneTarget, toRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import type { RexIncrementalEventResult, RexObserverSnapshot } from "./observer.js";
import { MAX_REMOTE_STALE_FAILURES, REX_ABORT_MESSAGE } from "./transport.js";
import {
  emptyHostSnapshot,
  type HostSnapshot,
  parseRexHostsJson,
  rexBlockLabelName,
  type RawRexBlock,
  type RawRexSession,
  type RawRexWindow,
  type RexBlockInspectState,
} from "./parse.js";
import type { ParsedRexEvent, RexBlockRefreshRequest, RexBlockRefreshScope } from "./parse-events.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { InspectedRexBlock, RexBlockEventPatchResult } from "./session-resolve.js";
import {
  rawListBlocksFor as rawListBlocksForImpl,
  rawListSessionLayoutFor as rawListSessionLayoutForImpl,
  rawListSessionsFor as rawListSessionsForImpl,
  rawListWindowsFor as rawListWindowsForImpl,
  type RexListingBehavior,
} from "./snapshot-listings.js";
import {
  applyObservedEvent as applyObservedEventImpl,
  refreshObservedBlocks as refreshObservedBlocksImpl,
  type RexObservedContext,
} from "./snapshot-observed.js";
import {
  buildHostSnapshot,
  markHostSnapshotStale,
  mergeHostSnapshots,
  projectTabs,
  projectWorkspaces,
} from "./snapshot-projection.js";

export interface RexBlockInspectOptions {
  /** True for live validation/write checks: never preserve stale state, throw on probe failure. */
  live?: boolean;
  /** Previous known block inspect state for overview/observer fallback on transient probe failure. */
  prevState?: RexBlockInspectState;
  /** Prior host-level consecutive failure count coordinated with `MAX_REMOTE_STALE_FAILURES`. */
  hostFailures?: number;
  /** Pre-fetched `rex-events/` listing result shared across local blocks in one snapshot (always `undefined` for remote hosts). */
  hookDirListing?: HookEventDirListing;
}

/** Inspects one block into its pane, agent, process info, and raw inspect state (`RexInspector.inspectBlock`). */
export type RexBlockInspectFn = (
  block: RawRexBlock,
  options: RequestOptions,
  inspectOptions?: RexBlockInspectOptions,
) => Promise<InspectedRexBlock | null>;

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

const log = createLogger("backend");

/** Host snapshot caching and raw `rex` list queries of `RexClient`. */
export class RexHostSnapshots {
  /**
   * One TTL + single-flight cache per host (`""` = local). Its generation is bumped by every write to the host so a
   * fetch that started before the write never caches its pre-write result.
   */
  private readonly hosts = new Map<string, SnapshotCache<HostSnapshot>>();
  /** Latest full/incrementally-maintained snapshot per host (`""` = local), retained even when TTL caching is 0. */
  private readonly observedState = new Map<string, HostSnapshot>();
  /** In-flight single-flight coalescing for concurrent `rawListBlocksFor` calls on the same host & generation. */
  private readonly blockListInFlight = new Map<string, { generation: number; promise: Promise<RawRexBlock[]> }>();
  /** Recently resolved `RawRexBlock` targets keyed by namespaced `pane_id` (bounded by host TTL, cleared on structural writes). */
  private readonly knownBlocks = new Map<string, { hostKey: string; block: RawRexBlock; at: number }>();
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

  private get listingDeps() {
    return { scope: this.scope, transport: this.transport };
  }

  private get observedContext(): RexObservedContext {
    return {
      config: this.config,
      scope: this.scope,
      blocks: this.blocks,
      observedState: this.observedState,
      inspectBlock: this.inspectBlock,
      inspectBlockForRefresh: this.inspectBlockForRefresh,
      applyBlockEvent: this.applyBlockEvent,
      refreshBlockState: this.refreshBlockState,
      generationOf: (hostKey) => this.generationOf(hostKey),
      publishObservedSnapshot: (host, snap, expectedGeneration) =>
        this.publishObservedSnapshot(host, snap, expectedGeneration),
    };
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
    for (const k of this.blockListInFlight.keys()) {
      if (k.startsWith(`${key}:`)) this.blockListInFlight.delete(k);
    }
    if (options.structural) {
      this.observedState.delete(key);
      for (const [paneId, entry] of this.knownBlocks) {
        if (entry.hostKey === key) this.knownBlocks.delete(paneId);
      }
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
    for (const key of this.blockListInFlight.keys()) {
      const hostKey = key.slice(0, key.lastIndexOf(":"));
      if (hostKey && !liveHosts.has(hostKey)) this.blockListInFlight.delete(key);
    }
    for (const [paneId, entry] of this.knownBlocks) {
      if (entry.hostKey && !liveHosts.has(entry.hostKey)) this.knownBlocks.delete(paneId);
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
    this.blockListInFlight.clear();
    this.knownBlocks.clear();
    this.remoteFailureCount.clear();
    this.cachedRemoteHosts = null;
    this.remoteHostsInFlight = null;
  }

  /** Record live block targets for a host so immediate follow-ups (e.g. `closePane` right after `pane.list`) reuse immutable `sessionId` mappings. */
  private recordKnownBlocks(host: string | null, blocks: readonly RawRexBlock[]): void {
    const hostKey = host ?? "";
    const ttlMs = host ? this.config.remoteCacheTtlMs : this.config.localCacheTtlMs;
    if (ttlMs <= 0 || this.scope.disposed) return;
    const nowMs = this.config.now();
    for (const [paneId, entry] of this.knownBlocks) {
      if (entry.hostKey === hostKey) this.knownBlocks.delete(paneId);
    }
    for (const block of blocks) {
      this.knownBlocks.set(toRexPaneId(block.id, block.host), { hostKey, block, at: nowMs });
    }
  }

  /** Recently observed `RawRexBlock` metadata within that host's TTL (or `null` when TTL is disabled/expired). */
  knownBlockTarget(paneId: string, host: string | null): RawRexBlock | null {
    const ttlMs = host ? this.config.remoteCacheTtlMs : this.config.localCacheTtlMs;
    if (ttlMs <= 0) return null;
    const entry = this.knownBlocks.get(paneId);
    if (!entry) return null;
    const age = this.config.now() - entry.at;
    if (age >= 0 && age < ttlMs) return entry.block;
    this.knownBlocks.delete(paneId);
    return null;
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    return projectWorkspaces(await this.fullSnapshot(options));
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    return projectTabs(await this.fullSnapshot(options));
  }

  async listPanes(options: RequestOptions = {}, fresh = false, paneId?: string): Promise<PaneListResult> {
    if (paneId !== undefined) {
      const target = parseRexPaneTarget(paneId);
      if (!target) return { type: "pane_list", panes: [] };
      const blocks = await this.rawListBlocksFor(target.host, options, { throwOnRemoteError: true });
      const block = blocks.find((b) => b.id === target.id);
      if (!block) return { type: "pane_list", panes: [] };
      const nsPaneId = toRexPaneId(block.id, block.host);
      return {
        type: "pane_list",
        panes: [
          {
            pane_id: nsPaneId,
            terminal_id: nsPaneId,
            workspace_id: toRexWorkspaceId(block.sessionId, block.host),
            tab_id: toRexTabId(block.windowId, block.host),
            focused: block.focused,
            number: block.index + 1,
            cwd: null,
            foreground_cwd: null,
            restore_error: null,
            label: rexBlockLabelName(block.label, block.id) ?? (block.label || null),
            agent: null,
            title: block.label || null,
            terminal_title: null,
            terminal_title_stripped: null,
            display_agent: null,
            agent_status: "unknown",
            state_labels: {},
            tokens: {},
            agent_session: null,
            scroll: null,
            revision: this.blocks.revisionByBlock.get(nsPaneId) ?? 1,
          },
        ],
      };
    }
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
    const snaps = await Promise.all([
      localPromise,
      ...remoteHosts.map((host) => this.getHostSnapshot(host, options, fresh)),
    ]);
    return mergeHostSnapshots(snaps, this.config.now());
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
        .catch((err): HostSnapshot => {
          const nowMs = this.config.now();
          if (!current()) return { ...emptyHostSnapshot(host), fetchedAt: nowMs, lastFreshAt: 0 };
          const failures = (this.remoteFailureCount.get(host) ?? 0) + 1;
          this.remoteFailureCount.set(host, failures);
          const prev = cache.peek();
          const origin = prev ? (prev.lastFreshAt ?? prev.fetchedAt) : 0;
          const hadLiveSnapshot = prev !== null && origin > 0;
          const age = origin > 0 ? nowMs - origin : Number.POSITIVE_INFINITY;
          const ageMs = Number.isFinite(age) ? Math.max(0, Math.round(age)) : null;
          const withinAge = this.config.remoteMaxStaleMs > 0 && age >= 0 && age < this.config.remoteMaxStaleMs;
          const keepStale = prev !== null && failures < MAX_REMOTE_STALE_FAILURES && withinAge;
          const evicted = hadLiveSnapshot && !keepStale;
          const backendErrorCode = extractErrorCode(err);
          log.warn(
            "rex_remote_fetch_failed",
            { host, failures, ageMs, evicted, backendErrorCode },
            { key: `rex_remote_fetch_failed:${host}:${backendErrorCode}` },
          );
          if (keepStale) {
            return markHostSnapshotStale(prev, nowMs);
          }
          if (evicted) {
            observability.recordRexRemoteEviction();
            log.warn(
              "rex_remote_evicted",
              { host, failures, ageMs, backendErrorCode },
              { key: `rex_remote_evicted:${host}` },
            );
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
            (err): HostSnapshot => {
              if (!this.scope.disposed && !effective.aborted) {
                const backendErrorCode = extractErrorCode(err);
                log.warn(
                  "rex_remote_snapshot_error",
                  { host, reason: "fresh_fetch_failed", backendErrorCode },
                  { key: `rex_remote_snapshot_error:${host}:fresh_fetch_failed:${backendErrorCode}` },
                );
              }
              return emptyHostSnapshot(host);
            },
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
            timer = setTimeout(() => {
              if (!this.scope.disposed && !effective.aborted) {
                log.warn(
                  "rex_remote_snapshot_error",
                  { host, reason: "cold_wait_timeout", backendErrorCode: "timeout" },
                  { key: `rex_remote_snapshot_error:${host}:cold_wait_timeout` },
                );
              }
              resolveWait(emptyHostSnapshot(host));
            }, this.config.remoteColdWaitMs);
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
  applyObservedEvent(
    host: string | null,
    event: ParsedRexEvent,
    options: RequestOptions,
  ): Promise<RexIncrementalEventResult> {
    return applyObservedEventImpl(this.observedContext, host, event, options);
  }

  /**
   * Targeted single-block (or small batch) refresh: inspects only the changed block(s) without scanning
   * sessions, windows, or unchanged blocks. Returns `null` when any block is unknown/missing or host state
   * was structurally invalidated so the observer falls back to a full reconcile.
   */
  refreshObservedBlocks(
    host: string | null,
    requests: readonly RexBlockRefreshRequest[],
    options: RequestOptions,
  ): Promise<RexObserverSnapshot | null> {
    return refreshObservedBlocksImpl(this.observedContext, host, requests, options);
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
    const hookDirListing =
      host === null && this.config.preferHookStatus() && blocks.length > 0
        ? await listHookEventFilesBoundedDetailed(
            rexEventsStateDir(this.config.hookOpts),
            this.config.hookStatusTimeoutMs,
          )
        : undefined;

    const inspected = await mapConcurrent(blocks, host ? 2 : 8, async (block) => {
      if (this.scope.disposed || options.signal?.aborted) throw this.scope.abortError(REX_ABORT_MESSAGE, options.signal);
      const paneId = toRexPaneId(block.id, block.host);
      return this.inspectBlock(block, options, {
        live: Boolean(behavior.live),
        prevState: prevSnap?.blockStateByPaneId.get(paneId),
        hostFailures,
        ...(hookDirListing !== undefined ? { hookDirListing } : {}),
      });
    });

    const snap = buildHostSnapshot(host, sessions, windows, inspected, this.config.now());
    if (listingState.ok && this.generationOf(hostKey) === generation) {
      this.recordKnownBlocks(host, blocks);
      this.blocks.pruneHost(host, new Set(snap.panes.map((p) => p.pane_id)));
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
        } catch (err) {
          if (!this.scope.disposed) {
            const backendErrorCode = extractErrorCode(err);
            log.warn(
              "rex_remote_snapshot_error",
              { host: "local", reason: "hosts_list_failed", backendErrorCode },
              { key: `rex_remote_snapshot_error:hosts_list_failed:${backendErrorCode}` },
            );
          }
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

  rawListSessionsFor(
    host: string | null,
    options: RequestOptions,
    behavior: RexListingBehavior = {},
  ): Promise<RawRexSession[]> {
    return rawListSessionsForImpl(this.listingDeps, host, options, behavior);
  }

  rawListSessionLayoutFor(
    host: string | null,
    sessionId: string,
    options: RequestOptions,
    behavior: RexListingBehavior = {},
  ): Promise<{ windows: RawRexWindow[]; blocks: RawRexBlock[] }> {
    return rawListSessionLayoutForImpl(this.listingDeps, host, sessionId, options, behavior);
  }

  rawListWindowsFor(host: string | null, options: RequestOptions): Promise<RawRexWindow[]> {
    return rawListWindowsForImpl(this.listingDeps, host, options);
  }

  rawListBlocksFor(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<RawRexBlock[]> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) {
      return Promise.reject(this.scope.abortError(REX_ABORT_MESSAGE, effective));
    }
    const hostKey = host ?? "";
    const key = `${hostKey}:${behavior.throwOnRemoteError ? "strict" : "soft"}`;
    const generation = this.generationOf(hostKey);
    const existing = this.blockListInFlight.get(key);
    if (existing && existing.generation === generation) {
      return raceAbort(existing.promise, effective, REX_ABORT_MESSAGE);
    }
    const promise = rawListBlocksForImpl(this.listingDeps, host, { signal: this.scope.signal }, behavior)
      .then((blocks) => {
        if (!this.scope.disposed && this.generationOf(hostKey) === generation) {
          this.recordKnownBlocks(host, blocks);
        }
        return blocks;
      })
      .finally(() => {
        if (this.blockListInFlight.get(key)?.promise === promise) {
          this.blockListInFlight.delete(key);
        }
      });
    promise.catch(() => undefined);
    this.blockListInFlight.set(key, { generation, promise });
    return raceAbort(promise, effective, REX_ABORT_MESSAGE);
  }
}
