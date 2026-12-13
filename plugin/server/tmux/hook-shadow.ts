import type { HookStatusComparison } from "../../shared/rpc.js";
import type { HookDerivedStatus } from "../backend/hook-events.js";
import type { AgentStatus } from "../backend/protocol.js";
import { createLogger, type Logger } from "../log.js";
import { observability } from "../observability.js";

/** Minimum consecutive polls with the same mismatch category before counting a sustained divergence. */
export const DEFAULT_MIN_SUSTAINED_POLLS = 2;
/** Minimum elapsed wall-clock ms across the streak before counting a sustained divergence (avoids back-to-back burst noise). */
export const DEFAULT_MIN_SUSTAINED_MS = 1500;
const SHADOW_LOG_RATE_WINDOW_MS = 60_000;

type DisagreementCategory =
  | "hookBlockedScreenIdle"
  | "hookWorkingScreenIdle"
  | "hookWorkingScreenBlocked"
  | "hookIdleScreenWorking"
  | "hookIdleScreenBlocked"
  | "other";

type DivergenceKind =
  | { group: "known"; key: "postApprovalRunning" }
  | { group: "disagreement"; key: DisagreementCategory };

interface PendingDivergence {
  kindKey: string;
  firstSeenAt: number;
  count: number;
  sustained: boolean;
}

export interface TmuxHookShadowTrackerOptions {
  minSustainedPolls?: number;
  minSustainedMs?: number;
}

function classifyDivergence(hook: HookDerivedStatus, screenStatus: AgentStatus): DivergenceKind {
  // Known normal divergence: Claude Code has no PermissionGranted hook, so after approving a long-running command
  // the dialog disappears (screen = working) while PostToolUse has not fired yet (hook = blocked).
  if (hook.status === "blocked" && hook.latestEvent === "PermissionRequest" && screenStatus === "working") {
    return { group: "known", key: "postApprovalRunning" };
  }
  const screenIdle = screenStatus === "idle" || screenStatus === "done";
  if (hook.status === "blocked" && screenIdle) {
    return { group: "disagreement", key: "hookBlockedScreenIdle" };
  }
  if (hook.status === "working" && screenIdle) {
    return { group: "disagreement", key: "hookWorkingScreenIdle" };
  }
  if (hook.status === "working" && screenStatus === "blocked") {
    return { group: "disagreement", key: "hookWorkingScreenBlocked" };
  }
  if (hook.status === "idle" && screenStatus === "working") {
    return { group: "disagreement", key: "hookIdleScreenWorking" };
  }
  if (hook.status === "idle" && screenStatus === "blocked") {
    return { group: "disagreement", key: "hookIdleScreenBlocked" };
  }
  return { group: "disagreement", key: "other" };
}

/**
 * Pure shadow-mode comparator between tmux screen-detected status and validated Claude lifecycle hook status.
 *
 * Strictly observation-only: never modifies `agent_status`, `state_change_seq`, `completion_seq`, turn detection,
 * or keystroke delivery. Produces privacy-safe integer counters only (zero commands, prompts, paths, or session IDs).
 */
export class TmuxHookShadowTracker {
  private readonly minSustainedPolls: number;
  private readonly minSustainedMs: number;
  private readonly pendingByPane = new Map<string, PendingDivergence>();
  private readonly log: Logger;
  private currentNowMs = Date.now();

  private totalObservations = 0;
  private agreements = 0;
  private noData = 0;
  private transientSkew = 0;
  private postApprovalRunning = 0;
  private readonly disagreements: Record<DisagreementCategory, number> = {
    hookBlockedScreenIdle: 0,
    hookWorkingScreenIdle: 0,
    hookWorkingScreenBlocked: 0,
    hookIdleScreenWorking: 0,
    hookIdleScreenBlocked: 0,
    other: 0,
  };

  constructor(options: TmuxHookShadowTrackerOptions = {}) {
    this.minSustainedPolls = Math.max(1, options.minSustainedPolls ?? DEFAULT_MIN_SUSTAINED_POLLS);
    this.minSustainedMs = Math.max(0, options.minSustainedMs ?? DEFAULT_MIN_SUSTAINED_MS);
    this.log = createLogger("hook-status", { now: () => this.currentNowMs });
  }

  observe(paneId: string, screenStatus: AgentStatus, hook: HookDerivedStatus, nowMs: number): void {
    this.currentNowMs = nowMs;
    this.totalObservations += 1;

    if (!hook.hasData || hook.status === "unknown") {
      this.clearPending(paneId, true);
      this.noData += 1;
      return;
    }

    const agrees =
      hook.status === screenStatus || (hook.status === "idle" && screenStatus === "done");
    if (agrees) {
      this.clearPending(paneId, true);
      this.agreements += 1;
      return;
    }

    const divergence = classifyDivergence(hook, screenStatus);
    const kindKey = `${divergence.group}:${divergence.key}`;
    const prev = this.pendingByPane.get(paneId);

    let streak: PendingDivergence;
    if (prev && prev.kindKey === kindKey) {
      prev.count += 1;
      streak = prev;
    } else {
      if (prev && !prev.sustained) {
        this.transientSkew += 1;
        this.log.debug(
          "shadow_transient_skew",
          { paneId, category: prev.kindKey, streakPolls: prev.count },
          { key: `skew:${paneId}:${prev.kindKey}`, windowMs: SHADOW_LOG_RATE_WINDOW_MS, maxInWindow: 2 },
        );
      }
      streak = { kindKey, firstSeenAt: nowMs, count: 1, sustained: false };
      this.pendingByPane.set(paneId, streak);
    }

    const elapsedMs = Math.max(0, nowMs - streak.firstSeenAt);
    if (streak.count >= this.minSustainedPolls && elapsedMs >= this.minSustainedMs) {
      streak.sustained = true;
      observability.recordHookSustainedDisagreement(divergence.key);
      if (divergence.group === "known") {
        this.postApprovalRunning += 1;
      } else {
        this.disagreements[divergence.key] += 1;
      }
      const fields = {
        paneId,
        group: divergence.group,
        category: divergence.key,
        hookStatus: hook.status,
        fallbackStatus: screenStatus,
        eventKind: hook.latestEvent ?? "none",
        streakPolls: streak.count,
        elapsedMs,
      };
      const rateLimit = {
        key: `shadow:${paneId}:${divergence.key}`,
        windowMs: SHADOW_LOG_RATE_WINDOW_MS,
        maxInWindow: 1,
      };
      if (divergence.group === "known") {
        this.log.info("shadow_sustained_disagreement", fields, rateLimit);
      } else {
        this.log.warn("shadow_sustained_disagreement", fields, rateLimit);
      }
    }
  }

  private clearPending(paneId: string, countTransient: boolean): void {
    const prev = this.pendingByPane.get(paneId);
    if (!prev) return;
    if (countTransient && !prev.sustained) {
      this.transientSkew += 1;
      this.log.debug(
        "shadow_transient_skew",
        { paneId, category: prev.kindKey, streakPolls: prev.count },
        { key: `skew:${paneId}:${prev.kindKey}`, windowMs: SHADOW_LOG_RATE_WINDOW_MS, maxInWindow: 2 },
      );
    }
    this.pendingByPane.delete(paneId);
  }

  /** Drop streak state for panes that have closed. */
  prune(livePaneIds: ReadonlySet<string>): void {
    for (const paneId of [...this.pendingByPane.keys()]) {
      if (!livePaneIds.has(paneId)) {
        this.pendingByPane.delete(paneId);
      }
    }
  }

  /** Privacy-safe integer counter snapshot, or `null` before any observation has been recorded. */
  snapshot(): HookStatusComparison | null {
    if (this.totalObservations === 0) return null;
    const totalDisagreements =
      this.disagreements.hookBlockedScreenIdle +
      this.disagreements.hookWorkingScreenIdle +
      this.disagreements.hookWorkingScreenBlocked +
      this.disagreements.hookIdleScreenWorking +
      this.disagreements.hookIdleScreenBlocked +
      this.disagreements.other;
    const comparedSamples = this.agreements + totalDisagreements;
    const agreementRateBps =
      comparedSamples > 0
        ? Number((BigInt(this.agreements) * 10_000n) / BigInt(comparedSamples))
        : undefined;
    const agreementRatePct =
      comparedSamples > 0
        ? Number((BigInt(this.agreements) * 100n) / BigInt(comparedSamples))
        : undefined;
    return {
      totalObservations: this.totalObservations,
      comparedSamples,
      ...(agreementRateBps !== undefined ? { agreementRateBps } : {}),
      ...(agreementRatePct !== undefined ? { agreementRatePct } : {}),
      agreements: this.agreements,
      noData: this.noData,
      transientSkew: this.transientSkew,
      knownDivergences: {
        postApprovalRunning: this.postApprovalRunning,
      },
      disagreements: {
        total: totalDisagreements,
        hookBlockedScreenIdle: this.disagreements.hookBlockedScreenIdle,
        hookWorkingScreenIdle: this.disagreements.hookWorkingScreenIdle,
        hookWorkingScreenBlocked: this.disagreements.hookWorkingScreenBlocked,
        hookIdleScreenWorking: this.disagreements.hookIdleScreenWorking,
        hookIdleScreenBlocked: this.disagreements.hookIdleScreenBlocked,
        other: this.disagreements.other,
      },
    };
  }
}
