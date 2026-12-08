import { BackendError, type RequestOptions } from "../backend/types.js";
import type { AgentInfo, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { isValidRexBlockId, isValidRexSessionId, isValidRexWindowId, parseRexPaneTarget } from "./ids.js";
import {
  asNumber,
  asRecord,
  asString,
  emptyHostSnapshot,
  parseJsonSafe,
  parseRexHostsJson,
  parseWindowsAndEmbeddedBlocks,
  type HostSnapshot,
  type RawRexBlock,
  type RawRexSession,
  type RawRexWindow,
} from "./parse.js";
import { inspectBlock, type RexBlockInspectContext } from "./session-resolve.js";
import {
  isEnoentBinaryError,
  isRexServerUnreachable,
  MAX_REMOTE_STALE_FAILURES,
  mapConcurrent,
  raceAbort,
  type RexRunServerForFn,
} from "./transport.js";

export interface RexSnapshotStoreOptions {
  readonly inspectCtx: RexBlockInspectContext;
  readonly runServerFor: RexRunServerForFn;
  readonly effectiveSignal: (signal?: AbortSignal) => AbortSignal;
  readonly disposeSignal: AbortSignal;
  readonly isDisposed: () => boolean;
  readonly includeRemoteHosts: boolean;
  readonly localCacheTtlMs: number;
  readonly remoteCacheTtlMs: number;
  readonly remoteColdWaitMs: number;
  readonly hostListCacheTtlMs: number;
}

export class RexSnapshotStore {
  private readonly hostSnapshots = new Map<string, HostSnapshot>();
  private readonly hostInFlight = new Map<string, Promise<HostSnapshot>>();
  /** Bumped by every write to a host so a fetch that started before the write never caches its pre-write result. */
  private readonly hostGeneration = new Map<string, number>();
  private readonly remoteFailureCount = new Map<string, number>();
  private cachedRemoteHosts: { hosts: string[]; fetchedAt: number } | null = null;
  private remoteHostsInFlight: Promise<string[]> | null = null;

  constructor(private readonly opts: RexSnapshotStoreOptions) {}

  clearCaches(): void {
    this.hostSnapshots.clear();
    this.hostInFlight.clear();
    this.cachedRemoteHosts = null;
    this.remoteHostsInFlight = null;
  }

  invalidateHostCache(host: string | null): void {
    const key = host ?? "";
    this.hostSnapshots.delete(key);
    // Callers arriving after a write must not join a fetch that started before it.
    this.hostInFlight.delete(key);
    this.hostGeneration.set(key, this.generationOf(key) + 1);
    if (host) this.remoteFailureCount.delete(host);
  }

  private generationOf(key: string): number {
    return this.hostGeneration.get(key) ?? 0;
  }

  cachedRemoteCounts(): { sessions: number; blocks: number } {
    let sessions = 0;
    let blocks = 0;
    for (const [key, snap] of this.hostSnapshots) {
      if (!key) continue;
      sessions += snap.sessions.length;
      blocks += snap.blocks.length;
    }
    return { sessions, blocks };
  }

  getCachedProcessInfo(paneId: string, host: string | null): PaneProcessInfo | null {
    const key = host ?? "";
    const ttl = host ? this.opts.remoteCacheTtlMs : this.opts.localCacheTtlMs;
    const cached = this.hostSnapshots.get(key);
    if (cached && ttl > 0 && Date.now() - cached.fetchedAt < ttl) {
      return cached.processByPaneId.get(paneId) ?? null;
    }
    return null;
  }

  warmRemoteHostsInBackground(): void {
    if (this.opts.isDisposed() || !this.opts.includeRemoteHosts || this.opts.remoteCacheTtlMs <= 0) return;
    void this.rawListRemoteHosts({ signal: this.opts.disposeSignal })
      .then((hosts) => {
        if (this.opts.isDisposed()) return;
        for (const host of hosts) {
          const cached = this.hostSnapshots.get(host);
          if (!cached || Date.now() - cached.fetchedAt >= this.opts.remoteCacheTtlMs) {
            void this.startRemoteHostFetch(host);
          }
        }
      })
      .catch(() => undefined);
  }

  async fullSnapshot(options: RequestOptions): Promise<HostSnapshot> {
    const localPromise = this.getHostSnapshot(null, options);
    // Prevent unhandled rejection if `rawListRemoteHosts` aborts/throws before `localPromise` is awaited below.
    localPromise.catch(() => undefined);
    const remoteHosts = this.opts.includeRemoteHosts ? await this.rawListRemoteHosts(options) : [];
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

  /**
   * Live agents for a validation or prompt check: the target block alone when it still holds an agent, otherwise the
   * whole host (so a moved or restarted agent can be recovered by its native ref). Never served from the cache.
   */
  async liveAgentsFor(target: { id: string; host: string | null }, options: RequestOptions): Promise<AgentInfo[]> {
    const strict = { throwOnRemoteError: true };
    const blocks = await this.rawListBlocksFor(target.host, options, strict);
    const block = blocks.find((b) => b.id === target.id);
    if (block) {
      const item = await inspectBlock(this.opts.inspectCtx, block, options);
      if (item.agent) return [item.agent];
    }
    return (await this.fetchHostSnapshot(target.host, options, strict)).agents;
  }

  private startRemoteHostFetch(host: string): Promise<HostSnapshot> {
    if (this.opts.isDisposed()) return Promise.resolve(emptyHostSnapshot(host));
    const existing = this.hostInFlight.get(host);
    if (existing) return existing;
    const generation = this.generationOf(host);
    const promise = this.fetchHostSnapshot(host, { signal: this.opts.disposeSignal }, { throwOnRemoteError: true })
      .then((snap) => {
        if (this.opts.isDisposed() || this.generationOf(host) !== generation) return snap;
        this.remoteFailureCount.delete(host);
        if (this.opts.remoteCacheTtlMs > 0) {
          this.hostSnapshots.set(host, snap);
        }
        return snap;
      })
      .catch(() => {
        if (this.opts.isDisposed() || this.generationOf(host) !== generation) return { ...emptyHostSnapshot(host), fetchedAt: Date.now() };
        const failures = (this.remoteFailureCount.get(host) ?? 0) + 1;
        this.remoteFailureCount.set(host, failures);
        const prev = this.hostSnapshots.get(host);
        if (prev && failures < MAX_REMOTE_STALE_FAILURES) {
          const preserved: HostSnapshot = { ...prev, fetchedAt: Date.now() };
          if (this.opts.remoteCacheTtlMs > 0) {
            this.hostSnapshots.set(host, preserved);
          }
          return preserved;
        }
        const empty: HostSnapshot = { ...emptyHostSnapshot(host), fetchedAt: Date.now() };
        if (this.opts.remoteCacheTtlMs > 0) {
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
    const effective = this.opts.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw new BackendError("aborted", "rex request aborted");
    }
    const key = host ?? "";
    const ttl = host ? this.opts.remoteCacheTtlMs : this.opts.localCacheTtlMs;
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
      if (this.opts.remoteColdWaitMs <= 0) {
        return emptyHostSnapshot(host);
      }
      // Cold cache: wait up to `remoteColdWaitMs` (or caller/dispose abort), while letting the background fetch finish warming.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<HostSnapshot>((resolveWait) => {
            timer = setTimeout(() => resolveWait(emptyHostSnapshot(host)), this.opts.remoteColdWaitMs);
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

    let promise = this.hostInFlight.get(key);
    if (!promise) {
      // Run shared in-flight fetch without a caller-specific signal so one caller aborting cannot cancel another.
      const generation = this.generationOf(key);
      const created = this.fetchHostSnapshot(null, { signal: this.opts.disposeSignal })
        .then((snap) => {
          if (!this.opts.isDisposed() && this.opts.localCacheTtlMs > 0 && this.generationOf(key) === generation) {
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
      promise = created;
    }
    return raceAbort(promise, effective);
  }

  async fetchHostSnapshot(
    host: string | null,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<HostSnapshot> {
    const sessions = await this.rawListSessionsFor(host, options, behavior);
    const layouts = await mapConcurrent(sessions, host ? 2 : 6, (session) =>
      this.rawListSessionLayoutFor(host, session.id, options, behavior),
    );
    const windows: RawRexWindow[] = [];
    const blocks: RawRexBlock[] = [];
    for (const layout of layouts) {
      windows.push(...layout.windows);
      blocks.push(...layout.blocks);
    }

    const inspected = await mapConcurrent(blocks, host ? 2 : 8, async (block) => {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      return inspectBlock(this.opts.inspectCtx, block, options);
    });

    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const processByPaneId = new Map<string, PaneProcessInfo>();
    for (const item of inspected) {
      panes.push(item.pane);
      if (item.agent) agents.push(item.agent);
      processByPaneId.set(item.pane.pane_id, item.proc);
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

  async resolveBlockTarget(paneId: string, options: RequestOptions, fresh = false): Promise<RawRexBlock> {
    const target = parseRexPaneTarget(paneId);
    if (!target) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    if (!fresh) {
      const key = target.host ?? "";
      const ttl = target.host ? this.opts.remoteCacheTtlMs : this.opts.localCacheTtlMs;
      const cached = this.hostSnapshots.get(key);
      if (cached && ttl > 0 && Date.now() - cached.fetchedAt < ttl) {
        const hit = cached.blocks.find((b) => b.id === target.id);
        if (hit) return hit;
      }
    }
    const blocks = await this.rawListBlocksFor(target.host, options, { throwOnRemoteError: fresh });
    const match = blocks.find((b) => b.id === target.id);
    if (!match) throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    return match;
  }

  private async rawListRemoteHosts(options: RequestOptions): Promise<string[]> {
    const effective = this.opts.effectiveSignal(options.signal);
    if (effective.aborted) {
      throw new BackendError("aborted", "rex request aborted");
    }
    if (
      this.cachedRemoteHosts &&
      this.opts.hostListCacheTtlMs > 0 &&
      Date.now() - this.cachedRemoteHosts.fetchedAt < this.opts.hostListCacheTtlMs
    ) {
      return this.cachedRemoteHosts.hosts;
    }
    let promise = this.remoteHostsInFlight;
    if (!promise) {
      // Run shared in-flight discovery without a caller-specific signal so one caller aborting cannot cancel another.
      const created = (async () => {
        try {
          const { stdout } = await this.opts.runServerFor(null, ["hosts", "list", "--json"], {
            signal: this.opts.disposeSignal,
          });
          const hosts = parseRexHostsJson(stdout);
          if (!this.opts.isDisposed() && this.opts.hostListCacheTtlMs > 0) {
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
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<RawRexSession[]> {
    try {
      const { stdout } = await this.opts.runServerFor(host, ["ls", "--json"], { signal: options.signal });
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
      if (host !== null) {
        if (behavior.throwOnRemoteError) throw error;
        return [];
      }
      if (isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      throw error;
    }
  }

  async rawListSessionLayoutFor(
    host: string | null,
    sessionId: string,
    options: RequestOptions,
    behavior: { throwOnRemoteError?: boolean } = {},
  ): Promise<{ windows: RawRexWindow[]; blocks: RawRexBlock[] }> {
    if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
    try {
      const winRes = await this.opts.runServerFor(host, ["window", "ls", "-s", sessionId, "--json"], {
        signal: options.signal,
      }).catch((error) => {
        if (error instanceof BackendError && error.code === "aborted") throw error;
        if (host !== null && behavior.throwOnRemoteError) throw error;
        return { stdout: "", stderr: "" };
      });
      const { windows, blocks, hasEmbeddedLayers, focusedBlockIds } = parseWindowsAndEmbeddedBlocks(
        host,
        sessionId,
        winRes.stdout,
      );
      if (hasEmbeddedLayers) {
        return { windows, blocks };
      }

      const blkRes = await this.opts.runServerFor(host, ["block", "ls", "-s", sessionId, "--json"], {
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
        const { stdout } = await this.opts.runServerFor(host, ["window", "ls", "-s", session.id, "--json"], {
          signal: options.signal,
        });
        out.push(...parseWindowsAndEmbeddedBlocks(host, session.id, stdout).windows);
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
