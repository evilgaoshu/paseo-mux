/** Races a promise against a caller's abort signal. Each backend passes its own (they differ only in error text). */
export type SnapshotRaceAbort = <V>(promise: Promise<V>, signal: AbortSignal | undefined) => Promise<V>;

export interface SnapshotCacheOptions {
  /** Freshness window in ms. `<= 0` disables caching: nothing is stored, but concurrent fetches still coalesce. */
  ttlMs: number;
  now: () => number;
  raceAbort: SnapshotRaceAbort;
  /** Extra guard checked before a finished fetch is stored (rex: the client is not disposed). */
  canStore?: () => boolean;
  /**
   * Whether a snapshot with a negative age (the clock stepped back past `fetchedAt`) still counts as fresh.
   * tmux and herdr-core treat it as stale; rex has always treated it as fresh.
   */
  negativeAgeIsFresh?: boolean;
}

/**
 * One backend snapshot behind a short TTL and a single shared in-flight fetch.
 *
 * - The shared fetch never sees a caller's signal: each caller only races its own signal against it, so one caller
 *   aborting cannot cancel the fetch for the others.
 * - Errors are never cached: a failed shared fetch rejects every caller waiting on it and frees the slot.
 * - `invalidate()` bumps a generation, drops the cached value and forgets the in-flight fetch, so callers arriving after
 *   a write never join a fetch that started before it and that fetch can never store its pre-write result.
 */
export class SnapshotCache<T extends { readonly fetchedAt: number }> {
  private readonly options: SnapshotCacheOptions;
  private value: T | null = null;
  private inFlight: Promise<T> | null = null;
  private gen = 0;

  constructor(options: SnapshotCacheOptions) {
    this.options = options;
  }

  /** Bumped by every `invalidate()`; a fetch only stores its result if the generation it started in is still current. */
  get generation(): number {
    return this.gen;
  }

  /** The stored snapshot, fresh or stale. */
  peek(): T | null {
    return this.value;
  }

  /** The stored snapshot if it is still within the TTL. */
  fresh(): T | null {
    const { ttlMs, now, negativeAgeIsFresh } = this.options;
    if (ttlMs <= 0 || !this.value) return null;
    const age = now() - this.value.fetchedAt;
    return (age >= 0 || negativeAgeIsFresh === true) && age < ttlMs ? this.value : null;
  }

  /** Whether a shared fetch is currently running. */
  hasInFlight(): boolean {
    return this.inFlight !== null;
  }

  invalidate(): void {
    this.gen++;
    this.value = null;
    this.inFlight = null;
  }

  /** The fresh snapshot, else the shared fetch (joined, or started with `fetch`) raced against the caller's `signal`. */
  get(fetch: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    const fresh = this.fresh();
    if (fresh) return Promise.resolve(fresh);
    return this.options.raceAbort(this.join(fetch), signal);
  }

  /** The running shared fetch, or a new one started with `fetch`. No freshness check and no abort race. */
  join(fetch: () => Promise<T>): Promise<T> {
    return this.inFlight ?? this.start(fetch);
  }

  /**
   * Start a new shared fetch even if one is running, and publish it as the one later callers join. The fetch it
   * replaces still finishes (and may still store, if no invalidation happened since it started).
   */
  start(fetch: () => Promise<T>): Promise<T> {
    const generation = this.gen;
    const created: Promise<T> = fetch()
      .then((snap) => {
        this.store(snap, generation);
        return snap;
      })
      .finally(() => {
        if (this.inFlight === created) this.inFlight = null;
      });
    created.catch(() => undefined);
    this.inFlight = created;
    return created;
  }

  /**
   * A caller-owned fetch outside the single flight (a forced live read with the caller's own signal): neither joins
   * nor publishes an in-flight fetch, and stores its result unless the caller aborted or the generation moved on.
   */
  async bypass(fetch: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    const generation = this.gen;
    const snap = await fetch();
    if (!signal?.aborted) this.store(snap, generation);
    return snap;
  }

  private store(snap: T, generation: number): void {
    if (this.options.ttlMs > 0 && this.gen === generation && (this.options.canStore?.() ?? true)) {
      this.value = snap;
    }
  }
}
