import {
  emptyPendingSteersSnapshot,
  type PendingSteersSnapshot,
} from "../shared/pending-steers.js";

export type PendingSteersListener = (snapshot: PendingSteersSnapshot) => void;

/**
 * Default generous soft cap on retained `agentId` entries in {@link PendingSteerStore}.
 * Active sessions are never evicted; when the cap is exceeded, only stale/inactive entries
 * are evicted oldest-first and their subscribers are notified with an empty snapshot.
 */
export const MAX_PENDING_STEER_ENTRIES = 256;

export interface PendingSteerStoreOptions {
  /** Soft cap on retained `agentId` entries (defaults to {@link MAX_PENDING_STEER_ENTRIES}). */
  maxEntries?: number;
  /**
   * Predicate returning whether `(agentId, owner)` still belongs to an active session.
   * Entries where this returns `true` (or throws) are never evicted by cap enforcement.
   * When omitted, entries have no active-session protection and are eligible for oldest-first eviction.
   */
  isActive?: (agentId: string, owner?: object) => boolean;
}

interface StoredEntry {
  snapshot: PendingSteersSnapshot;
  owner?: object;
}

function cloneSnapshot(snapshot: PendingSteersSnapshot): PendingSteersSnapshot {
  return {
    agentId: snapshot.agentId,
    harness: snapshot.harness,
    harnessLabel: snapshot.harnessLabel,
    items: snapshot.items.map((item) => ({
      id: item.id,
      text: item.text,
      queuedAt: item.queuedAt,
    })),
    terminalEditHint: snapshot.terminalEditHint,
    ...(snapshot.canSendNow ? { canSendNow: true } : {}),
  };
}

function sameSnapshot(a: PendingSteersSnapshot, b: PendingSteersSnapshot): boolean {
  if (
    a.agentId !== b.agentId ||
    a.harness !== b.harness ||
    a.harnessLabel !== b.harnessLabel ||
    a.terminalEditHint !== b.terminalEditHint ||
    a.canSendNow !== b.canSendNow ||
    a.items.length !== b.items.length
  ) {
    return false;
  }
  for (let i = 0; i < a.items.length; i++) {
    const left = a.items[i]!;
    const right = b.items[i]!;
    if (left.id !== right.id || left.text !== right.text || left.queuedAt !== right.queuedAt) {
      return false;
    }
  }
  return true;
}

/**
 * In-memory pub/sub store of live, unconsumed mid-turn steers per Paseo `agentId`.
 * Drives both `mux.steers.get` and `mux.steers.subscribe`.
 */
export class PendingSteerStore {
  private readonly entries = new Map<string, StoredEntry>();
  private readonly listeners = new Map<string, Set<PendingSteersListener>>();
  private readonly maxEntries: number;
  private readonly isActive?: (agentId: string, owner?: object) => boolean;

  constructor(options?: PendingSteerStoreOptions) {
    const rawMax = options?.maxEntries ?? MAX_PENDING_STEER_ENTRIES;
    this.maxEntries = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : MAX_PENDING_STEER_ENTRIES;
    this.isActive = options?.isActive;
  }

  /** Number of `agentId` entries currently retained in the store. */
  get size(): number {
    return this.entries.size;
  }

  /** Current snapshot for `agentId`, or an empty default when nothing is queued. */
  get(agentId: string): PendingSteersSnapshot {
    const entry = this.entries.get(agentId);
    return entry ? cloneSnapshot(entry.snapshot) : emptyPendingSteersSnapshot(agentId);
  }

  /**
   * Store the latest snapshot for `agentId` and notify subscribers when it changed.
   * An empty `items` array clears the entry and notifies subscribers with the empty default.
   * When retaining this entry exceeds `maxEntries`, oldest stale/inactive entries are evicted
   * and their subscribers are notified; active sessions are never evicted.
   */
  set(agentId: string, snapshot: PendingSteersSnapshot, owner?: object): void {
    if (snapshot.items.length === 0) {
      this.clear(agentId, owner);
      return;
    }
    const normalized = cloneSnapshot({ ...snapshot, agentId });
    const prev = this.entries.get(agentId);
    if (prev && sameSnapshot(prev.snapshot, normalized)) {
      if (owner !== undefined) prev.owner = owner;
      // Refresh insertion order so recently touched entries stay newest.
      this.entries.delete(agentId);
      this.entries.set(agentId, prev);
      const evicted = this.evictStaleEntries(agentId);
      for (const evictedId of evicted) {
        this.notify(evictedId, emptyPendingSteersSnapshot(evictedId));
      }
      return;
    }
    if (prev) this.entries.delete(agentId);
    this.entries.set(agentId, { snapshot: normalized, ...(owner !== undefined ? { owner } : {}) });
    const evicted = this.evictStaleEntries(agentId);
    for (const evictedId of evicted) {
      this.notify(evictedId, emptyPendingSteersSnapshot(evictedId));
    }
    this.notify(agentId, normalized);
  }

  /**
   * Clear pending steers for `agentId` and notify subscribers with an empty snapshot.
   * When `owner` is supplied, a stale session closing after a newer session took over `agentId`
   * will not wipe the newer session's queued steers.
   */
  clear(agentId: string, owner?: object): void {
    const prev = this.entries.get(agentId);
    if (!prev) return;
    if (owner !== undefined && prev.owner !== undefined && prev.owner !== owner) return;
    this.entries.delete(agentId);
    this.notify(agentId, emptyPendingSteersSnapshot(agentId));
  }

  /** Subscribe to snapshot changes for `agentId`. Returns an idempotent unsubscribe callback. */
  subscribe(agentId: string, listener: PendingSteersListener): () => void {
    let set = this.listeners.get(agentId);
    if (!set) {
      set = new Set();
      this.listeners.set(agentId, set);
    }
    set.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.listeners.get(agentId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(agentId);
    };
  }

  private isEntryActive(agentId: string, owner?: object): boolean {
    if (!this.isActive) return false;
    try {
      return Boolean(this.isActive(agentId, owner));
    } catch {
      // Fail-safe: never drop a session's queued steers if the liveness predicate throws.
      return true;
    }
  }

  /**
   * Enforce `maxEntries` by evicting oldest inactive/orphaned entries.
   * Active sessions and the just-written `excludeAgentId` are never evicted.
   */
  private evictStaleEntries(excludeAgentId: string): string[] {
    if (this.entries.size <= this.maxEntries) return [];
    const evicted: string[] = [];
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (id === excludeAgentId) continue;
      if (this.isEntryActive(id, entry.owner)) continue;
      this.entries.delete(id);
      evicted.push(id);
    }
    return evicted;
  }

  private notify(agentId: string, snapshot: PendingSteersSnapshot): void {
    const set = this.listeners.get(agentId);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(cloneSnapshot(snapshot));
      } catch {
        // Isolate subscriber failures so one broken listener cannot disrupt other subscribers or session updates.
      }
    }
  }
}
