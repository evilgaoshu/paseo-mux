import type { RequestOptions } from "../backend/types.js";
import type { PaneListResult, TabListResult, WorkspaceListResult } from "../backend/protocol.js";
import { mapConcurrent, raceAbort } from "../backend/async.js";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { listHookEventFilesBoundedDetailed, type HookEventDirListing } from "../backend/hook-status.js";
import type { PollObserverSnapshot } from "../backend/poll-observer.js";
import { SnapshotCache } from "../backend/snapshot-cache.js";
import { rexEventsStateDir } from "./hooks.js";
import { toRexPaneId, parseRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import { REX_ABORT_MESSAGE } from "./transport.js";
import {
  type HostSnapshot,
  rexBlockLabelName,
  type RawRexBlock,
  type RawRexSession,
  type RawRexWindow,
  type RexBlockInspectState,
} from "./parse.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { InspectedRexBlock } from "./session-resolve.js";
import {
  rawListBlocks as rawListBlocksImpl,
  rawListSessionLayout as rawListSessionLayoutImpl,
  rawListSessions as rawListSessionsImpl,
  rawListWindows as rawListWindowsImpl,
  type RexListingBehavior,
} from "./snapshot-listings.js";
import { buildHostSnapshot, projectTabs, projectWorkspaces } from "./snapshot-projection.js";

export interface RexBlockInspectOptions {
  /** True for live validation/write checks: never preserve stale state, throw on probe failure. */
  live?: boolean;
  /** Previous known block inspect state, reused (marked stale) after a transient probe failure. */
  prevState?: RexBlockInspectState;
  /** Pre-fetched `rex-events/` listing result shared across blocks in one snapshot. */
  hookDirListing?: HookEventDirListing;
}

/** Inspects one block into its pane, agent, process info, and raw inspect state (`RexInspector.inspectBlock`). */
export type RexBlockInspectFn = (
  block: RawRexBlock,
  options: RequestOptions,
  inspectOptions?: RexBlockInspectOptions,
) => Promise<InspectedRexBlock | null>;

/** Snapshot caching and raw `rex` list queries of `RexClient` (local Rex server only). */
export class RexHostSnapshots {
  /** TTL + single-flight cache; every write bumps its generation so a pre-write fetch never caches its result. */
  private readonly cache: SnapshotCache<HostSnapshot>;
  /** Block list alone (for resolving a pane id to its session), with the same TTL, single flight and invalidation. */
  private readonly blockList: SnapshotCache<{ fetchedAt: number; blocks: RawRexBlock[] }>;
  /** Latest full snapshot, retained even when TTL caching is 0 (prior block state for stale reuse). */
  private last: HostSnapshot | null = null;
  private readonly config: RexCoreConfig;
  private readonly scope: DisposeScope;
  private readonly transport: RexTransport;
  private readonly blocks: RexBlockRegistry;
  private readonly inspectBlock: RexBlockInspectFn;
  /** Fired on every write (cache invalidation) so a backed-off poll observer reacts to our own input at once. */
  private readonly activityListeners = new Set<() => void>();

  constructor(deps: {
    config: RexCoreConfig;
    scope: DisposeScope;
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
    const cacheOptions = {
      ttlMs: this.config.localCacheTtlMs,
      now: () => this.config.now(),
      abortMessage: REX_ABORT_MESSAGE,
      canStore: () => !this.scope.disposed,
    };
    this.cache = new SnapshotCache<HostSnapshot>(cacheOptions);
    this.blockList = new SnapshotCache(cacheOptions);
  }

  onActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  };

  private get listingDeps() {
    return { scope: this.scope, transport: this.transport };
  }

  /** The cached snapshot if it is still within the TTL (overview reads only, never live checks). */
  freshSnapshot(): HostSnapshot | null {
    return this.cache.fresh();
  }

  /** Wake a backed-off poll loop without dropping the cache. */
  wake(): void {
    for (const listener of this.activityListeners) listener();
  }

  /** Drop the cache after a write; `structural` (blocks created or closed) also drops the prior block state. */
  invalidate(options: { structural?: boolean } = {}): void {
    this.cache.invalidate();
    this.blockList.invalidate();
    if (options.structural) this.last = null;
    this.wake();
  }

  /** Dispose: drop the cached snapshot and the activity listeners. */
  clear(): void {
    this.cache.invalidate();
    this.blockList.invalidate();
    this.last = null;
    this.activityListeners.clear();
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    return projectWorkspaces(await this.getSnapshot(options));
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    return projectTabs(await this.getSnapshot(options));
  }

  async listPanes(options: RequestOptions = {}, fresh = false, paneId?: string): Promise<PaneListResult> {
    if (paneId !== undefined) {
      const blockId = parseRexPaneId(paneId);
      if (!blockId) return { type: "pane_list", panes: [] };
      const block = (await this.rawListBlocks(options)).find((b) => b.id === blockId);
      if (!block) return { type: "pane_list", panes: [] };
      const nsPaneId = toRexPaneId(block.id);
      return {
        type: "pane_list",
        panes: [
          {
            pane_id: nsPaneId,
            terminal_id: nsPaneId,
            workspace_id: toRexWorkspaceId(block.sessionId),
            tab_id: toRexTabId(block.windowId),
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

  /** Capture full pane + agent snapshot of the local Rex server. */
  async snapshotState(options: RequestOptions = {}, fresh = false): Promise<PollObserverSnapshot> {
    const snap = await this.getSnapshot(options, fresh);
    return { panes: snap.panes, agents: snap.agents };
  }

  private getSnapshot(options: RequestOptions, fresh = false): Promise<HostSnapshot> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) return Promise.reject(this.scope.abortError(REX_ABORT_MESSAGE, effective));
    if (fresh) return this.cache.bypass(() => this.fetchSnapshot(options, { live: true }), effective);
    return this.cache.get(this.fetchShared, effective);
  }

  /** Shared fetch without a caller-specific signal, so one caller aborting cannot cancel another. */
  private readonly fetchShared = (): Promise<HostSnapshot> => this.fetchSnapshot({ signal: this.scope.signal });

  async fetchSnapshot(options: RequestOptions, behavior: { live?: boolean } = {}): Promise<HostSnapshot> {
    const generation = this.cache.generation;
    const listingState = { ok: true };
    const sessions = await this.rawListSessions(options, { listingState });
    const layouts = await mapConcurrent(sessions, 6, (session) =>
      this.rawListSessionLayout(session.id, options, { listingState }),
    );
    const windows = layouts.flatMap((layout) => layout.windows);
    const blocks = layouts.flatMap((layout) => layout.blocks);
    const prevSnap = behavior.live ? null : this.last;
    const hookDirListing =
      this.config.preferHookStatus() && blocks.length > 0
        ? await listHookEventFilesBoundedDetailed(rexEventsStateDir(this.config.hookOpts), this.config.hookStatusTimeoutMs)
        : undefined;

    const inspected = await mapConcurrent(blocks, 8, async (block) => {
      if (this.scope.disposed || options.signal?.aborted) throw this.scope.abortError(REX_ABORT_MESSAGE, options.signal);
      return this.inspectBlock(block, options, {
        live: Boolean(behavior.live),
        prevState: prevSnap?.blockStateByPaneId.get(toRexPaneId(block.id)),
        ...(hookDirListing !== undefined ? { hookDirListing } : {}),
      });
    });

    const snap = buildHostSnapshot(sessions, windows, inspected, this.config.now());
    if (listingState.ok && this.cache.generation === generation && !this.scope.disposed) {
      this.blocks.prune(new Set(snap.panes.map((p) => p.pane_id)));
      this.last = snap;
    }
    return snap;
  }

  rawListSessions(options: RequestOptions, behavior: RexListingBehavior = {}): Promise<RawRexSession[]> {
    return rawListSessionsImpl(this.listingDeps, options, behavior);
  }

  rawListSessionLayout(
    sessionId: string,
    options: RequestOptions,
    behavior: RexListingBehavior = {},
  ): Promise<{ windows: RawRexWindow[]; blocks: RawRexBlock[] }> {
    return rawListSessionLayoutImpl(this.listingDeps, sessionId, options, behavior);
  }

  rawListWindows(options: RequestOptions): Promise<RawRexWindow[]> {
    return rawListWindowsImpl(this.listingDeps, options);
  }

  /**
   * All blocks. Live callers (`fresh`) only join a listing already in flight; overview callers may also reuse one
   * listed within the TTL. Either way a listing that started before a write is never reused after it.
   */
  async rawListBlocks(options: RequestOptions, fresh = true): Promise<RawRexBlock[]> {
    const effective = this.scope.effectiveSignal(options.signal);
    if (effective.aborted) throw this.scope.abortError(REX_ABORT_MESSAGE, effective);
    const fetch = async () => ({
      blocks: await rawListBlocksImpl(this.listingDeps, { signal: this.scope.signal }),
      fetchedAt: this.config.now(),
    });
    const listed = fresh
      ? await raceAbort(this.blockList.join(fetch), effective, REX_ABORT_MESSAGE)
      : await this.blockList.get(fetch, effective);
    return listed.blocks;
  }
}
