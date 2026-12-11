import {
  emptyPendingSteersSnapshot,
  type PendingSteersSnapshot,
} from "../shared/pending-steers.js";

export type PendingSteersListener = (snapshot: PendingSteersSnapshot) => void;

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
  };
}

function sameSnapshot(a: PendingSteersSnapshot, b: PendingSteersSnapshot): boolean {
  if (
    a.agentId !== b.agentId ||
    a.harness !== b.harness ||
    a.harnessLabel !== b.harnessLabel ||
    a.terminalEditHint !== b.terminalEditHint ||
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

  /** Current snapshot for `agentId`, or an empty default when nothing is queued. */
  get(agentId: string): PendingSteersSnapshot {
    const entry = this.entries.get(agentId);
    return entry ? cloneSnapshot(entry.snapshot) : emptyPendingSteersSnapshot(agentId);
  }

  /**
   * Store the latest snapshot for `agentId` and notify subscribers when it changed.
   * An empty `items` array clears the entry and notifies subscribers with the empty default.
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
      return;
    }
    this.entries.set(agentId, { snapshot: normalized, ...(owner !== undefined ? { owner } : {}) });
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
