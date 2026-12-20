import { watch as fsWatch } from "node:fs";
import { basename, dirname } from "node:path";

/** Fallback `lstat` poll while `fs.watch` is not trusted, the file is missing, or the file changed recently. */
export const DEFAULT_FAST_POLL_MS = 2000;
/**
 * Fallback poll once a trusted watcher is quiet. The watcher delivers changes immediately; this poll only bounds how
 * long a change the watcher drops (and that nothing else reads) can stay unseen, and it detects that drop: see
 * {@link StatWatch}.
 */
export const DEFAULT_IDLE_POLL_MS = 15_000;
/** After any observed change the fast poll stays on this long, so the tail of an active turn keeps the 2s backstop. */
export const DEFAULT_HOT_WINDOW_MS = 30_000;
/** A new watcher is cross-checked by the fast poll this long before it is trusted (FSEvents starts asynchronously). */
export const DEFAULT_WATCH_WARMUP_MS = 10_000;

/** After this many consecutive quick watcher losses (before warm-up), pause re-attaching `fs.watch` and rely on `poll()`. */
const WATCH_FLAP_THRESHOLD = 3;
/** Upper bound on exponential backoff between re-attach attempts for a flapping watcher. */
const MAX_WATCH_BACKOFF_MS = 60_000;

/** What one fallback `lstat` poll saw; the poll notifies listeners itself when the file changed. */
export interface StatPollResult {
  /** The stat key differs from the last observed one (a first observation is not a change). */
  changed: boolean;
  /** The path is absent (or not a regular file where the caller treats that as absent). */
  missing: boolean;
}

export interface WatchHandle {
  close(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
}

export interface StatWatchDeps {
  /** Tests: replaces `fs.watch(dir, { persistent: false }, listener)`. */
  watch?: (dir: string, listener: (event: string, file: string | Buffer | null) => void) => WatchHandle;
  /** Tests: clock for the warm-up and hot window (default `Date.now`). */
  now?: () => number;
}

export interface StatWatchOptions {
  path: string;
  /** Poll interval whenever the watcher cannot be relied on (default {@link DEFAULT_FAST_POLL_MS}). */
  fastMs?: number;
  idleMs?: number;
  hotMs?: number;
  warmupMs?: number;
  /** Called on every watcher event for `path` (or an unnamed event). */
  notify: () => void;
  /** One fallback stat poll; `undefined` means it was skipped or failed transiently. */
  poll: () => Promise<StatPollResult | undefined>;
  deps?: StatWatchDeps;
}

type WatchFn = NonNullable<StatWatchDeps["watch"]>;

const defaultWatch: WatchFn = (dir, listener) => fsWatch(dir, { persistent: false }, listener);

interface DirWatcherSubscriber {
  readonly base: string;
  readonly wildcard?: boolean;
  onSharedEvent(entry: SharedDirWatcher, handle: WatchHandle): void;
  onWatcherReplaced(entry: SharedDirWatcher, handle: WatchHandle): void;
  onWatcherLost(entry: SharedDirWatcher): void;
}

/**
 * Active per-directory `fs.watch` entries, scoped by `watchFn`.
 *
 * Production instances share `defaultWatch` and therefore share a single OS watcher per parent directory.
 * Test instances sharing a `deps.watch` fake share within that fake; isolated test closures stay isolated
 * and are garbage-collected automatically.
 */
const watcherRegistries = new WeakMap<WatchFn, Map<string, SharedDirWatcher>>();

function getWatcherRegistry(watchFn: WatchFn): Map<string, SharedDirWatcher> {
  let registry = watcherRegistries.get(watchFn);
  if (!registry) {
    registry = new Map();
    watcherRegistries.set(watchFn, registry);
  }
  return registry;
}

/**
 * Reference-counted shared directory watcher backing all {@link StatWatch} instances in the same directory.
 *
 * Named events are dispatched in O(1) to only the subscriber(s) watching that basename, avoiding O(N^2)
 * fan-out across sibling sessions. Unnamed / directory-level events safely wake every subscriber in the dir.
 */
class SharedDirWatcher {
  private handle?: WatchHandle;
  private readonly all = new Set<DirWatcherSubscriber>();
  private readonly wildcards = new Set<DirWatcherSubscriber>();
  private readonly byBasename = new Map<string, Set<DirWatcherSubscriber>>();

  private constructor(
    private readonly registry: Map<string, SharedDirWatcher>,
    private readonly dir: string,
    private readonly watchFn: WatchFn,
  ) {}

  static acquire(
    watchFn: WatchFn,
    dir: string,
    subscriber: DirWatcherSubscriber,
  ): { entry: SharedDirWatcher; handle: WatchHandle } | undefined {
    const registry = getWatcherRegistry(watchFn);
    let entry = registry.get(dir);
    if (!entry) {
      entry = new SharedDirWatcher(registry, dir, watchFn);
      const opened = entry.openHandle();
      if (!opened) return undefined;
      registry.set(dir, entry);
    }
    const handle = entry.handle;
    if (!handle) return undefined;
    entry.add(subscriber);
    return { entry, handle };
  }

  private openHandle(): WatchHandle | undefined {
    let created: WatchHandle | undefined;
    try {
      created = this.watchFn(this.dir, (_event, file) => {
        if (created) this.dispatch(created, file);
      });
      const active = created;
      this.handle = active;
      active.on("error", () => this.evict(active));
      active.on("close", () => this.evict(active));
      return this.handle === active ? active : undefined;
    } catch {
      if (this.handle === created) this.handle = undefined;
      try {
        created?.close();
      } catch {
        // Ignore close errors on a partially initialized watcher.
      }
      return undefined;
    }
  }

  private add(subscriber: DirWatcherSubscriber): void {
    this.all.add(subscriber);
    if (subscriber.wildcard) {
      this.wildcards.add(subscriber);
      return;
    }
    let bucket = this.byBasename.get(subscriber.base);
    if (!bucket) {
      bucket = new Set();
      this.byBasename.set(subscriber.base, bucket);
    }
    bucket.add(subscriber);
  }

  release(subscriber: DirWatcherSubscriber): void {
    if (!this.all.delete(subscriber)) return;
    if (subscriber.wildcard) {
      this.wildcards.delete(subscriber);
    } else {
      const bucket = this.byBasename.get(subscriber.base);
      if (bucket) {
        bucket.delete(subscriber);
        if (bucket.size === 0) this.byBasename.delete(subscriber.base);
      }
    }
    if (this.all.size > 0) return;
    if (this.registry.get(this.dir) === this) {
      this.registry.delete(this.dir);
    }
    const handle = this.handle;
    this.handle = undefined;
    try {
      handle?.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }

  recreate(expectedHandle: WatchHandle): void {
    if (this.handle !== expectedHandle) return;
    const oldHandle = this.handle;
    this.handle = undefined;
    try {
      oldHandle.close();
    } catch {
      // Ignore close errors on a handle being replaced.
    }
    if (this.all.size === 0) {
      if (this.registry.get(this.dir) === this) this.registry.delete(this.dir);
      return;
    }
    const nextHandle = this.openHandle();
    if (!nextHandle) {
      if (this.registry.get(this.dir) === this) this.registry.delete(this.dir);
      const subscribers = [...this.all];
      this.all.clear();
      this.wildcards.clear();
      this.byBasename.clear();
      for (const subscriber of subscribers) {
        subscriber.onWatcherLost(this);
      }
      return;
    }
    const subscribers = [...this.all];
    for (const subscriber of subscribers) {
      subscriber.onWatcherReplaced(this, nextHandle);
    }
  }

  private evict(handle: WatchHandle): void {
    if (this.handle !== handle) return;
    this.handle = undefined;
    if (this.registry.get(this.dir) === this) {
      this.registry.delete(this.dir);
    }
    const subscribers = [...this.all];
    this.all.clear();
    this.wildcards.clear();
    this.byBasename.clear();
    try {
      handle.close();
    } catch {
      // Ignore close errors on a failed or already-closed watcher.
    }
    for (const subscriber of subscribers) {
      subscriber.onWatcherLost(this);
    }
  }

  private dispatch(handle: WatchHandle, file: string | Buffer | null): void {
    if (this.handle !== handle) return;
    const name = file == null ? "" : file.toString();
    let targets: DirWatcherSubscriber[];
    if (name.length > 0 && name !== ".") {
      const named = this.byBasename.get(name);
      if (!named?.size && this.wildcards.size === 0) return;
      targets = named?.size
        ? this.wildcards.size > 0
          ? [...named, ...this.wildcards]
          : [...named]
        : [...this.wildcards];
    } else {
      if (this.all.size === 0) return;
      targets = [...this.all];
    }
    let firstError: unknown;
    let hasError = false;
    for (const subscriber of targets) {
      try {
        subscriber.onSharedEvent(this, handle);
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) throw firstError;
  }
}

/**
 * Shared per-directory `fs.watch` plus an `lstat` fallback poll whose interval follows the watcher's health.
 *
 * All instances watching paths in the same parent directory share a single reference-counted `fs.watch`
 * handle and dispatch named events directly to the matching basename subscriber(s).
 *
 * The poll runs every `fastMs` (2s) whenever the watcher could be missing changes: no watcher (parent absent, watch
 * unsupported, errored or closed), a watcher younger than `warmupMs`, a missing file, a change within the last `hotMs`,
 * or a watcher that missed a change. Only a quiet file under a warmed-up watcher that has not missed anything relaxes to
 * `idleMs` (15s), which removes most of the background `lstat` wakeups of idle transcripts.
 *
 * Missed events are detected, not assumed away: a poll that sees a change no watcher event announced since the previous
 * poll marks the watcher untrusted and re-creates it (its directory may have been replaced). An untrusted watcher keeps
 * the 2s poll until it proves itself by delivering an event for the file. On macOS, where FSEvents can drop or coalesce
 * events around renames and atomic replaces, a dropped event therefore delays at most one update by `idleMs`, and only
 * when it comes after `hotMs` of quiet; every later change is polled at 2s again. The watch is on the parent directory,
 * so an atomic replace (rename over the path) is reported under the file's own name.
 */
export class StatWatch {
  private dirEntry?: SharedDirWatcher;
  private watcherHandle?: WatchHandle;
  private lastPollHandle?: WatchHandle;
  private watcherSince = 0;
  private trusted = true;
  private timer?: NodeJS.Timeout;
  private period = 0;
  private eventSinceTick = false;
  private lastActivityAt = Number.NEGATIVE_INFINITY;
  private consecutiveQuickLosses = 0;
  private watchRetryAfter = Number.NEGATIVE_INFINITY;
  private missing = true;
  private running = false;
  private ticking = false;
  private readonly dir: string;
  private readonly subscriber: DirWatcherSubscriber;
  private readonly fastMs: number;
  private readonly idleMs: number;
  private readonly hotMs: number;
  private readonly warmupMs: number;
  private readonly watchFn: WatchFn;
  private readonly now: () => number;

  constructor(private readonly options: StatWatchOptions) {
    this.dir = dirname(options.path);
    const base = basename(options.path);
    this.subscriber = {
      base,
      onSharedEvent: (entry, handle) => this.onEvent(entry, handle),
      onWatcherReplaced: (entry, handle) => this.onWatcherReplaced(entry, handle),
      onWatcherLost: (entry) => this.onWatcherLost(entry),
    };
    this.fastMs = options.fastMs ?? DEFAULT_FAST_POLL_MS;
    this.idleMs = Math.max(this.fastMs, options.idleMs ?? DEFAULT_IDLE_POLL_MS);
    this.hotMs = options.hotMs ?? DEFAULT_HOT_WINDOW_MS;
    this.warmupMs = options.warmupMs ?? DEFAULT_WATCH_WARMUP_MS;
    this.watchFn = options.deps?.watch ?? defaultWatch;
    this.now = options.deps?.now ?? (() => Date.now());
  }

  get active(): boolean {
    return this.running;
  }

  /** Current fallback poll interval in ms (0 while stopped). */
  get pollIntervalMs(): number {
    return this.period;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.missing = true;
    this.lastActivityAt = Number.NEGATIVE_INFINITY;
    this.consecutiveQuickLosses = 0;
    this.watchRetryAfter = Number.NEGATIVE_INFINITY;
    this.ensureWatcher();
    this.lastPollHandle = this.watcherHandle;
    this.reschedule();
  }

  stop(): void {
    this.running = false;
    this.closeWatcher();
    this.consecutiveQuickLosses = 0;
    this.watchRetryAfter = Number.NEGATIVE_INFINITY;
    clearInterval(this.timer);
    this.timer = undefined;
    this.period = 0;
  }

  private desiredPeriod(): number {
    const now = this.now();
    const relaxed =
      this.dirEntry !== undefined &&
      this.trusted &&
      !this.missing &&
      now - this.watcherSince >= this.warmupMs &&
      now - this.lastActivityAt >= this.hotMs;
    return relaxed ? this.idleMs : this.fastMs;
  }

  private reschedule(): void {
    if (!this.running) return;
    const period = this.desiredPeriod();
    if (this.timer && period === this.period) return;
    clearInterval(this.timer);
    this.period = period;
    this.timer = setInterval(() => this.tick(), period);
    this.timer.unref();
  }

  private tick(): void {
    if (!this.running) return;
    this.ensureWatcher();
    if (this.dirEntry && this.now() - this.watcherSince >= Math.max(this.warmupMs, this.fastMs)) {
      this.consecutiveQuickLosses = 0;
      this.watchRetryAfter = Number.NEGATIVE_INFINITY;
    }
    if (this.ticking) return;
    this.ticking = true;
    const announced = this.eventSinceTick;
    const polledEntry = this.dirEntry;
    const polledHandle = this.watcherHandle;
    const handleActiveSinceLastPoll = polledHandle !== undefined && this.lastPollHandle === polledHandle;
    this.eventSinceTick = false;
    void this.options.poll()
      .then((result) => {
        if (!this.running || !result) return;
        this.missing = result.missing;
        if (polledHandle && this.watcherHandle === polledHandle) {
          this.lastPollHandle = polledHandle;
        }
        if (result.changed) {
          this.lastActivityAt = this.now();
          if (!announced && !this.eventSinceTick && this.dirEntry && handleActiveSinceLastPoll) {
            // The poll saw a change the watcher never reported: stop relying on it until it proves itself again.
            this.trusted = false;
            if (polledEntry && polledHandle && this.dirEntry === polledEntry && this.watcherHandle === polledHandle) {
              polledEntry.recreate(polledHandle);
              this.lastPollHandle = this.watcherHandle;
            }
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        this.ticking = false;
        this.reschedule();
      });
  }

  private onEvent(entry: SharedDirWatcher, handle: WatchHandle): void {
    if (!this.running || this.dirEntry !== entry || this.watcherHandle !== handle) return;
    this.eventSinceTick = true;
    this.trusted = true;
    this.consecutiveQuickLosses = 0;
    this.watchRetryAfter = Number.NEGATIVE_INFINITY;
    this.lastActivityAt = this.now();
    this.reschedule();
    this.options.notify();
  }

  private onWatcherReplaced(entry: SharedDirWatcher, handle: WatchHandle): void {
    if (!this.running || this.dirEntry !== entry) return;
    this.watcherHandle = handle;
    // Leave `lastPollHandle` pointing at the previous handle so a sibling's first catch-up poll
    // does not blame the freshly recreated watcher for changes that predated it.
    this.watcherSince = this.now();
    this.reschedule();
  }

  private onWatcherLost(entry: SharedDirWatcher): void {
    if (this.dirEntry !== entry) return;
    const now = this.now();
    const quickLossWindowMs = Math.max(this.warmupMs, this.fastMs);
    if (now - this.watcherSince < quickLossWindowMs) {
      this.consecutiveQuickLosses++;
      if (this.consecutiveQuickLosses >= WATCH_FLAP_THRESHOLD) {
        const exponent = Math.min(this.consecutiveQuickLosses - WATCH_FLAP_THRESHOLD, 10);
        const delay = Math.min(quickLossWindowMs * 2 ** exponent, Math.max(quickLossWindowMs, MAX_WATCH_BACKOFF_MS));
        this.watchRetryAfter = now + delay;
      }
    } else {
      this.consecutiveQuickLosses = 0;
      this.watchRetryAfter = Number.NEGATIVE_INFINITY;
    }
    this.dirEntry = undefined;
    this.watcherHandle = undefined;
    this.lastPollHandle = undefined;
    this.reschedule();
  }

  private ensureWatcher(): void {
    if (!this.running || this.dirEntry) return;
    if (this.now() < this.watchRetryAfter) return;
    const acquired = SharedDirWatcher.acquire(this.watchFn, this.dir, this.subscriber);
    if (!acquired) return;
    this.dirEntry = acquired.entry;
    this.watcherHandle = acquired.handle;
    this.watcherSince = this.now();
  }

  private closeWatcher(): void {
    const entry = this.dirEntry;
    this.dirEntry = undefined;
    this.watcherHandle = undefined;
    this.lastPollHandle = undefined;
    entry?.release(this.subscriber);
  }
}

/**
 * Subscribe to any entry change inside `dir` using the shared reference-counted {@link SharedDirWatcher}.
 * Returns a disposer, or `null` if `fs.watch` cannot be opened on `dir`.
 */
export function watchDirectoryChanges(
  dir: string,
  onChange: () => void,
  deps?: StatWatchDeps,
): (() => void) | null {
  const watchFn = deps?.watch ?? defaultWatch;
  let closed = false;
  let entry: SharedDirWatcher | undefined;
  const subscriber: DirWatcherSubscriber = {
    base: "*",
    wildcard: true,
    onSharedEvent: () => {
      if (!closed) onChange();
    },
    onWatcherReplaced: () => {},
    onWatcherLost: (lost) => {
      if (entry === lost) entry = undefined;
    },
  };
  const acquired = SharedDirWatcher.acquire(watchFn, dir, subscriber);
  if (!acquired) return null;
  entry = acquired.entry;
  return () => {
    if (closed) return;
    closed = true;
    const active = entry;
    entry = undefined;
    active?.release(subscriber);
  };
}
