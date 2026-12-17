import type { HookDerivedStatus } from "./hook-events.js";
import type { AgentStatus } from "./protocol.js";

/** Default minimum age (ms) since `hook.latestEventTs` before a stale working/blocked hook may fall back to idle. */
export const DEFAULT_HOOK_STALE_GRACE_MS = 10_000;
/** Default minimum continuous positive-idle observation span (ms) for the same `(hook.status, hook.latestEventTs)`. */
export const DEFAULT_HOOK_STALE_SETTLE_MS = 5_000;
/** Default minimum consecutive fresh positive-idle samples required before falling back to idle. */
export const DEFAULT_HOOK_STALE_MIN_SAMPLES = 2;
const DEFAULT_MAX_TRACKED_PANES = 512;

export type HookStaleFallbackReason = "staleWorkingFallbackIdle" | "staleBlockedFallbackIdle";

export interface HookStaleStatusSettleOptions {
  /** Minimum elapsed ms after `hook.latestEventTs` before falling back (default 10_000). */
  graceMs?: number;
  /** Minimum continuous positive-idle observation window in ms across samples (default 5_000). */
  settleMs?: number;
  /** Minimum consecutive fresh positive-idle samples required (default 2). */
  minSamples?: number;
  /** Bounded LRU cap on tracked panes (default 512). */
  maxPanes?: number;
}

export interface HookStaleStatusObserveInput {
  paneId: string;
  nowMs: number;
  fallbackStatus: AgentStatus;
  /**
   * Caller-verified positive idle proof. Must be strictly `false` on any failed/missing/stale read,
   * `"unknown"` fallback, active screen change, or OSC-only idle lacking post-hook transition proof.
   */
  fallbackPositiveIdle: boolean;
  hook: HookDerivedStatus | null | undefined;
}

interface StaleSettleEntry {
  hookStatus: "working" | "blocked";
  hookEventTs: number;
  firstIdleAtMs: number;
  sampleCount: number;
}

function isValidEventTs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Bounded, agent-neutral fail-closed guard that prevents stale disk-backed `"working"` or `"blocked"`
 * lifecycle hook events from pinning a pane forever when the agent already returned to idle without
 * emitting `Stop` / `Interrupt` (e.g. early `Esc` on older CLIs, `PostToolUseFailure` without `Stop`,
 * or terminal `Esc`/Deny leaving an unpruned disk `PermissionRequest` file).
 *
 * Fail-closed invariants:
 * - Never expires a live synchronous broker permission wait (`hook.liveBrokerPermission === true`).
 * - Never triggers when `fallbackStatus` is `"unknown"`, `"working"`, or `"blocked"`, or when
 *   `fallbackPositiveIdle !== true` ("a failed or missing read is `unknown`, never `idle`").
 * - Requires ALL of: eligible hook status, valid `latestEventTs` aged `>= graceMs`, positive
 *   `idle`/`done` fallback, and continuous positive idle for the exact same `(hook.status, latestEventTs)`
 *   across `>= minSamples` fresh samples spanning `>= settleMs`.
 * - Immediately resets the pane's streak on any interruption, status/timestamp change, live broker
 *   permission, backward clock jump, or pane removal.
 */
export class HookStaleStatusSettleTracker {
  readonly graceMs: number;
  readonly settleMs: number;
  readonly minSamples: number;
  private readonly maxPanes: number;
  private readonly entries = new Map<string, StaleSettleEntry>();

  constructor(options: HookStaleStatusSettleOptions = {}) {
    this.graceMs =
      typeof options.graceMs === "number" && Number.isFinite(options.graceMs) && options.graceMs >= 0
        ? options.graceMs
        : DEFAULT_HOOK_STALE_GRACE_MS;
    this.settleMs =
      typeof options.settleMs === "number" && Number.isFinite(options.settleMs) && options.settleMs >= 0
        ? options.settleMs
        : DEFAULT_HOOK_STALE_SETTLE_MS;
    this.minSamples =
      typeof options.minSamples === "number" && Number.isSafeInteger(options.minSamples) && options.minSamples >= 1
        ? options.minSamples
        : DEFAULT_HOOK_STALE_MIN_SAMPLES;
    this.maxPanes =
      typeof options.maxPanes === "number" && Number.isSafeInteger(options.maxPanes) && options.maxPanes >= 1
        ? options.maxPanes
        : DEFAULT_MAX_TRACKED_PANES;
  }

  private setBounded(paneId: string, entry: StaleSettleEntry): void {
    if (this.entries.has(paneId)) {
      this.entries.delete(paneId);
    } else if (this.entries.size >= this.maxPanes) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(paneId, entry);
  }

  /**
   * Observe one fresh poll for `paneId` and return the allowlisted stale-hook fallback reason
   * only when every fail-closed settle condition holds; otherwise returns `null`.
   */
  observe(input: HookStaleStatusObserveInput): HookStaleFallbackReason | null {
    const { paneId, nowMs, fallbackStatus, fallbackPositiveIdle, hook } = input;
    if (!paneId) return null;

    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
      this.entries.delete(paneId);
      return null;
    }

    if (!hook?.hasData || hook.liveBrokerPermission === true) {
      this.entries.delete(paneId);
      return null;
    }

    const hookStatus = hook.status === "working" || hook.status === "blocked" ? hook.status : null;
    if (hookStatus === null || !isValidEventTs(hook.latestEventTs)) {
      this.entries.delete(paneId);
      return null;
    }

    if (
      (fallbackStatus !== "idle" && fallbackStatus !== "done") ||
      fallbackPositiveIdle !== true ||
      nowMs < hook.latestEventTs
    ) {
      this.entries.delete(paneId);
      return null;
    }

    const hookEventTs = hook.latestEventTs;
    const prev = this.entries.get(paneId);
    let next: StaleSettleEntry;
    if (
      !prev ||
      prev.hookStatus !== hookStatus ||
      prev.hookEventTs !== hookEventTs ||
      nowMs < prev.firstIdleAtMs
    ) {
      next = {
        hookStatus,
        hookEventTs,
        firstIdleAtMs: nowMs,
        sampleCount: 1,
      };
    } else {
      next = {
        hookStatus,
        hookEventTs,
        firstIdleAtMs: prev.firstIdleAtMs,
        sampleCount: prev.sampleCount + 1,
      };
    }
    this.setBounded(paneId, next);

    if (
      nowMs - hookEventTs >= this.graceMs &&
      next.sampleCount >= this.minSamples &&
      nowMs - next.firstIdleAtMs >= this.settleMs
    ) {
      return hookStatus === "working" ? "staleWorkingFallbackIdle" : "staleBlockedFallbackIdle";
    }
    return null;
  }

  delete(paneId: string): void {
    this.entries.delete(paneId);
  }

  prune(livePaneIds: ReadonlySet<string>): void {
    for (const id of [...this.entries.keys()]) {
      if (!livePaneIds.has(id)) this.entries.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  /** Number of panes currently tracked (for diagnostics/tests). */
  get size(): number {
    return this.entries.size;
  }
}
