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
  /** Called on every watcher event for `path` (or an unnamed event) and when a watcher attaches late. */
  notify: () => void;
  /** One fallback stat poll; `undefined` means it was skipped or failed transiently. */
  poll: () => Promise<StatPollResult | undefined>;
  deps?: StatWatchDeps;
}

const defaultWatch: NonNullable<StatWatchDeps["watch"]> = (dir, listener) => fsWatch(dir, { persistent: false }, listener);

/**
 * Directory `fs.watch` plus an `lstat` fallback poll whose interval follows the watcher's health.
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
  private watcher?: WatchHandle;
  private watcherSince = 0;
  private trusted = true;
  private timer?: NodeJS.Timeout;
  private period = 0;
  private eventSinceTick = false;
  private lastActivityAt = Number.NEGATIVE_INFINITY;
  private missing = true;
  private running = false;
  private ticking = false;
  private readonly fastMs: number;
  private readonly idleMs: number;
  private readonly hotMs: number;
  private readonly warmupMs: number;
  private readonly watchFn: NonNullable<StatWatchDeps["watch"]>;
  private readonly now: () => number;

  constructor(private readonly options: StatWatchOptions) {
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
    this.ensureWatcher();
    this.reschedule();
  }

  stop(): void {
    this.running = false;
    this.closeWatcher();
    clearInterval(this.timer);
    this.timer = undefined;
    this.period = 0;
  }

  private desiredPeriod(): number {
    const now = this.now();
    const relaxed =
      this.watcher !== undefined &&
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
    const hadWatcher = this.watcher !== undefined;
    this.ensureWatcher();
    if (!hadWatcher && this.watcher) {
      // The parent appeared (or watching recovered): the file may have been created while nothing watched it.
      this.lastActivityAt = this.now();
      this.options.notify();
      this.reschedule();
      return;
    }
    if (this.ticking) return;
    this.ticking = true;
    const announced = this.eventSinceTick;
    this.eventSinceTick = false;
    void this.options.poll()
      .then((result) => {
        if (!this.running || !result) return;
        this.missing = result.missing;
        if (result.changed) {
          this.lastActivityAt = this.now();
          if (!announced && !this.eventSinceTick && this.watcher) {
            // The poll saw a change the watcher never reported: stop relying on it until it proves itself again.
            this.trusted = false;
            this.closeWatcher();
            this.ensureWatcher();
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        this.ticking = false;
        this.reschedule();
      });
  }

  private onEvent(handle: WatchHandle, file: string | Buffer | null): void {
    if (!this.running || this.watcher !== handle) return;
    if (file && file.toString() !== basename(this.options.path)) return;
    this.eventSinceTick = true;
    this.trusted = true;
    this.lastActivityAt = this.now();
    this.reschedule();
    this.options.notify();
  }

  private ensureWatcher(): void {
    if (!this.running || this.watcher) return;
    try {
      const handle = this.watchFn(dirname(this.options.path), (_event, file) => this.onEvent(handle, file));
      handle.on("error", () => {
        handle.close();
        if (this.watcher !== handle) return;
        this.watcher = undefined;
        this.reschedule();
      });
      this.watcher = handle;
      this.watcherSince = this.now();
    } catch {
      // Polling stays at the fast interval while the parent is absent or this filesystem cannot watch.
    }
  }

  private closeWatcher(): void {
    const handle = this.watcher;
    this.watcher = undefined;
    handle?.close();
  }
}
