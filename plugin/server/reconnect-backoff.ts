/**
 * Reconnect retry backoff and connectivity-timer scheduling for `LiveSession`.
 *
 * When a terminal backend hiccups (e.g. a single 5 s RPC timeout while the event stream stays open),
 * retrying at 1 s -> 2 s -> 4 s before settling onto the steady-state 10 s interval lets transient
 * failures recover well inside `DEFAULT_TURN_THRESHOLDS.connectivityNoticeDelayMs` (15 s) without
 * emitting a spurious "Disconnected from <backend>" warning or blocking input for a full 10 s.
 */

/** Fallback reconcile interval when healthy-connected and event streams/file watchers are quiet. */
export const RECONCILE_FALLBACK_INTERVAL_MS = 30_000;

/** Fast initial retry delays (ms) used immediately after a disconnect before steady-state polling. */
export const RECONCILE_DISCONNECTED_BACKOFF_MS = [1_000, 2_000, 4_000] as const;

/** Steady-state retry reconcile interval (ms) while disconnected after the fast backoff steps. */
export const RECONCILE_DISCONNECTED_INTERVAL_MS = 10_000;

export interface ReconnectBackoff {
  /** Number of disconnected retry delays already consumed since the last reset. */
  readonly attempts: number;
  /** Return the next disconnected retry delay (ms) and advance the backoff counter. */
  nextDelayMs(): number;
  /** Reset the backoff counter back to the initial fast step (on recovery or stop). */
  reset(): void;
}

export function createReconnectBackoff(
  steps: readonly number[] = RECONCILE_DISCONNECTED_BACKOFF_MS,
  steadyIntervalMs: number = RECONCILE_DISCONNECTED_INTERVAL_MS,
): ReconnectBackoff {
  let attempt = 0;
  return {
    get attempts(): number {
      return attempt;
    },
    nextDelayMs(): number {
      const delay = attempt < steps.length ? steps[attempt]! : steadyIntervalMs;
      attempt += 1;
      return delay;
    },
    reset(): void {
      attempt = 0;
    },
  };
}

export interface ReconnectSchedulerDeps {
  readonly canRun: () => boolean;
  readonly canRunNotice: () => boolean;
  readonly isConnected: () => boolean;
  readonly nextNoticeDeadline: () => number | null;
  readonly onNoticeTick: () => void;
  readonly runReconcile: () => Promise<void>;
}

/**
 * Owns `LiveSession`'s fallback/reconnect reconcile timer and connectivity-notice/give-up timer.
 * Pure scheduling only: session connectivity state and safety checks stay in `LiveSession` / `MuxHarnessSession`.
 */
export class ReconnectScheduler {
  private readonly backoff = createReconnectBackoff();
  private fallbackTimer: NodeJS.Timeout | undefined;
  private noticeTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ReconnectSchedulerDeps) {}

  get hasNoticeTimer(): boolean {
    return this.noticeTimer !== undefined;
  }

  resetBackoff(): void {
    this.backoff.reset();
  }

  /** Arm (or re-arm) the fallback reconcile timer using 30 s when connected or fast backoff when disconnected. */
  armFallback(): void {
    clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
    if (!this.deps.canRun()) return;
    const delayMs = this.deps.isConnected()
      ? RECONCILE_FALLBACK_INTERVAL_MS
      : this.backoff.nextDelayMs();
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      if (!this.deps.canRun()) return;
      const rearm = () => {
        if (this.deps.canRun() && !this.fallbackTimer) this.armFallback();
      };
      try {
        void this.deps.runReconcile().then(rearm, rearm);
      } catch {
        rearm();
      }
    }, delayMs);
  }

  /** Arm (or clear) the connectivity timer from the tracker's next disconnect deadline (notice or turn give-up). */
  scheduleNotice(): void {
    clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    if (!this.deps.canRunNotice()) return;
    const deadline = this.deps.nextNoticeDeadline();
    if (deadline === null) return;
    const wait = Math.max(deadline - Date.now(), 0);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = undefined;
      if (!this.deps.canRunNotice()) return;
      this.deps.onNoticeTick();
      this.scheduleNotice();
    }, wait);
    this.noticeTimer.unref?.();
  }

  /** Transition timers after a disconnect observation; only starts fresh backoff on a connected -> disconnected edge. */
  onDisconnected(wasConnected: boolean): void {
    this.scheduleNotice();
    if (wasConnected) {
      this.backoff.reset();
      if (this.deps.canRun()) this.armFallback();
    }
  }

  /** Reset backoff and clear notice timer on successful validation; restores healthy cadence after a disconnect. */
  onConnected(wasConnected: boolean): void {
    this.backoff.reset();
    clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    if (!wasConnected && this.deps.canRun()) this.armFallback();
  }

  stop(): void {
    clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    this.backoff.reset();
  }
}
