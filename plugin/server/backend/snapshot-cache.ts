/** Races a promise against a caller's abort signal. Each backend passes its own (they differ only in error text). */
export type SnapshotRaceAbort = <V>(promise: Promise<V>, signal: AbortSignal | undefined) => Promise<V>;

export interface SnapshotCacheOptions {
  /** Freshness window in ms. `<= 0` disables caching: nothing is stored, but concurrent fetches still coalesce. */
  ttlMs: number;
  now: () => number;
  raceAbort: SnapshotRaceAbort;
  /** Extra guard checked before a finished fetch is stored (rex: the client is not disposed). */
  canStore?: () => boolean;
}

/**
 * One backend snapshot behind a short TTL and a single shared in-flight fetch.
 *
 * - The shared fetch never sees a caller's signal: each caller only races its own signal against it, so one caller
 *   aborting cannot cancel the fetch for the others.
 * - Errors are never cached: a failed shared fetch rejects every caller waiting on it and frees the slot.
 * - `invalidate()` bumps a generation, drops the cached value and forgets the in-flight fetch, so callers arriving after
 *   a write never join a fetch that started before it and that fetch can never store its pre-write result.
 * - Stores are ordered by when a fetch *started*, not when it finished: each fetch takes a sequence number as it starts
 *   and only stores if no fetch that started later has stored already, so an older shared fetch that finishes after a
 *   newer `start` or `bypass` fetch cannot roll the cache back. `fetchedAt` is not used for ordering: it is stamped when
 *   a fetch finishes (rex's remote fallback even re-stamps an old snapshot), and the wall clock behind it can step.
 * - Freshness is `0 <= now() - fetchedAt < ttlMs`. A negative age (the clock stepped back past `fetchedAt`) is stale,
 *   so a backward clock step costs one refetch instead of keeping a snapshot fresh until the clock catches up.
 */
export class SnapshotCache<T extends { readonly fetchedAt: number }> {
  private readonly options: SnapshotCacheOptions;
  private value: T | null = null;
  private inFlight: Promise<T> | null = null;
  private gen = 0;
  /** Sequence number of the last fetch started, and of the fetch whose result is stored (0: none). */
  private startedSeq = 0;
  private storedSeq = 0;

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
    const { ttlMs, now } = this.options;
    if (ttlMs <= 0 || !this.value) return null;
    const age = now() - this.value.fetchedAt;
    return age >= 0 && age < ttlMs ? this.value : null;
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
   * replaces still finishes, but its result is no longer stored once this newer one has stored.
   */
  start(fetch: () => Promise<T>): Promise<T> {
    const ticket = this.ticket();
    const created: Promise<T> = fetch()
      .then((snap) => {
        this.store(snap, ticket);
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
   * nor publishes an in-flight fetch, and stores its result unless the caller aborted, the generation moved on, or a
   * fetch that started later has stored already.
   */
  async bypass(fetch: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    const ticket = this.ticket();
    const snap = await fetch();
    if (!signal?.aborted) this.store(snap, ticket);
    return snap;
  }

  /** Taken synchronously as a fetch starts: the generation it belongs to and its place in start order. */
  private ticket(): FetchTicket {
    return { generation: this.gen, seq: ++this.startedSeq };
  }

  private store(snap: T, ticket: FetchTicket): void {
    if (
      this.options.ttlMs > 0 &&
      this.gen === ticket.generation &&
      ticket.seq > this.storedSeq &&
      (this.options.canStore?.() ?? true)
    ) {
      this.value = snap;
      this.storedSeq = ticket.seq;
    }
  }
}

interface FetchTicket {
  readonly generation: number;
  readonly seq: number;
}
