import type { DialogTruncationReason } from "./tui-approval-dialog.js";
import type { ApprovalAllowScope } from "./types.js";

/**
 * Consecutive polls observing the same replacement `dialog.key` required before replacing an
 * active screen-only `screen_cutoff` (Deny-only) card whose prompt shape (`title`, `titleLine`,
 * `optionsKey`) is unchanged. At steady 1 s polling this waits ~2 s of stability so live terminal
 * resizes or scrolling inside a clipped approval body do not flood the chat with Deny-only cards,
 * while a genuinely new static cut-off prompt still promotes promptly.
 */
export const CUTOFF_REPLACE_STABLE_POLLS = 3;

/**
 * Maximum consecutive polls a cut-off replacement may be deferred while the visible clipped body
 * keeps changing (~8 s at steady 1 s polling). Guarantees a bounded refresh even under continuous
 * churn so a stale card never pins indefinitely.
 */
export const CUTOFF_REPLACE_MAX_DEFERRED_POLLS = 8;

/**
 * Wall-clock upper bound (ms) for deferring a cut-off replacement, protecting irregular or slower
 * polling cadences so a continuously mutating pane still refreshes in bounded time.
 */
export const CUTOFF_REPLACE_MAX_DEFER_MS = 10_000;

export interface CutoffReplacementCandidate {
  /** Candidate `dialog.key` currently waiting to stabilize. */
  readonly key: string;
  /** Consecutive polls observing `key`. */
  readonly stablePolls: number;
  /** Total deferred polls since the screen first diverged from `active.key`. */
  readonly deferredPolls: number;
  /** Timestamp (ms) when deferral began for the current divergence episode. */
  readonly firstDeferredAtMs: number;
}

export interface CutoffStabilityActiveView {
  readonly key: string | null;
  readonly titleLine: string | null;
  readonly title: string;
  readonly optionsKey: string | null;
  readonly truncated: boolean;
  readonly truncationReason?: DialogTruncationReason;
  readonly allowScope: ApprovalAllowScope;
  readonly hasHookDetail: boolean;
}

export interface CutoffStabilityDialogView {
  readonly key: string | null;
  readonly titleLine: string | null;
  readonly title: string;
  readonly optionsKey: string | null;
  readonly truncated: boolean;
  readonly screenCutOff: boolean;
  readonly truncationReason?: DialogTruncationReason;
  readonly allowScope: ApprovalAllowScope;
}

export type CutoffReplacementStepResult =
  | { readonly action: "defer"; readonly next: CutoffReplacementCandidate }
  | { readonly action: "promote" };

/**
 * True ONLY when replacing an active screen-only `screen_cutoff` (Deny-only) card with another
 * `screen_cutoff` (Deny-only) dialog of the exact same outer prompt shape (`title`, `titleLine`,
 * and non-null `optionsKey`, which hashes indices, labels, scopes, workspace-trust flags, and
 * option truncation).
 *
 * Full dialogs, scope upgrades, hook-enriched cards, unparsed-option dialogs, and dialogs whose
 * question or options changed all fail closed to `false` so they emit immediately.
 */
export function isCutoffReplacementEligible(
  active: CutoffStabilityActiveView,
  dialog: CutoffStabilityDialogView,
): boolean {
  if (active.key === null || dialog.key === null || active.key === dialog.key) return false;
  if (active.hasHookDetail) return false;
  if (!active.truncated || active.truncationReason !== "screen_cutoff" || active.allowScope !== "none") {
    return false;
  }
  if (!dialog.truncated || !dialog.screenCutOff || dialog.truncationReason !== "screen_cutoff" || dialog.allowScope !== "none") {
    return false;
  }
  if (active.optionsKey === null || dialog.optionsKey === null || active.optionsKey !== dialog.optionsKey) {
    return false;
  }
  if (active.title !== dialog.title) return false;
  if (active.titleLine === null || dialog.titleLine === null || active.titleLine !== dialog.titleLine) {
    return false;
  }
  return true;
}

/**
 * Advance the bounded stability state machine for a candidate `screen_cutoff` replacement.
 * Returns `"promote"` once the candidate has held steady for {@link CUTOFF_REPLACE_STABLE_POLLS}
 * consecutive polls OR either upper bound ({@link CUTOFF_REPLACE_MAX_DEFERRED_POLLS} polls /
 * {@link CUTOFF_REPLACE_MAX_DEFER_MS} ms) is reached; otherwise returns `"defer"` with updated state.
 */
export function stepCutoffReplacement(
  prev: CutoffReplacementCandidate | null,
  candidateKey: string,
  nowMs: number,
): CutoffReplacementStepResult {
  const deferredPolls = (prev?.deferredPolls ?? 0) + 1;
  const firstDeferredAtMs = prev ? prev.firstDeferredAtMs : nowMs;
  const stablePolls = prev && prev.key === candidateKey ? prev.stablePolls + 1 : 1;
  const elapsedMs = Math.max(0, nowMs - firstDeferredAtMs);

  if (
    stablePolls >= CUTOFF_REPLACE_STABLE_POLLS ||
    deferredPolls >= CUTOFF_REPLACE_MAX_DEFERRED_POLLS ||
    elapsedMs >= CUTOFF_REPLACE_MAX_DEFER_MS
  ) {
    return { action: "promote" };
  }

  return {
    action: "defer",
    next: {
      key: candidateKey,
      stablePolls,
      deferredPolls,
      firstDeferredAtMs,
    },
  };
}

/**
 * Reset only `stablePolls` when an unrecognised frame (`dialog.key === null`) or failed screen
 * read interrupts deferral. Preserves `deferredPolls` and `firstDeferredAtMs` so alternating
 * unrecognised/failed frames cannot reset or defeat the poll and wall-clock upper bounds.
 */
export function resetCutoffCandidateStability(
  prev: CutoffReplacementCandidate | null,
): CutoffReplacementCandidate | null {
  return prev ? { ...prev, stablePolls: 0 } : null;
}
