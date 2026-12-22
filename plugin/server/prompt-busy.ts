import type { BusyVerdict } from "./busy-verdict.js";
import { unreadableTranscriptPromptError } from "./harness/transcript-unreadable.js";
import type { TranscriptSnapshot } from "./harness/types.js";

/** User-facing refusal when an agent is working or another prompt is being delivered and no Stop is in progress. */
export const AGENT_BUSY_MESSAGE = "Agent is already working";

/** User-facing refusal when a new message arrives while a Stop for the active turn is still finishing. */
export const STOP_PENDING_BUSY_MESSAGE =
  "Stop is still finishing for the current turn; nothing was sent. Try again in a moment.";

/** User-facing refusal when live validation reports an unfinished or unknown turn with no Stop in progress. */
export const UNFINISHED_TURN_BUSY_MESSAGE =
  "The active conversation has an unfinished or unknown turn; finish it in the terminal";

export interface PromptBusyRefusal {
  readonly message: string;
  readonly reason: string;
}

/**
 * Classify a fast-fail admission refusal for a non-steer (`auto`) prompt.
 * Returns `null` when neither admission nor an active turn blocks the prompt.
 */
export function classifyAdmitBusyRefusal(input: {
  readonly admitting: boolean;
  readonly activeTurn: string | null;
  readonly stopPending: boolean;
}): PromptBusyRefusal | null {
  if (!input.admitting && input.activeTurn === null) return null;
  if (input.activeTurn !== null && input.stopPending) {
    return { message: STOP_PENDING_BUSY_MESSAGE, reason: "agent_busy" };
  }
  return { message: AGENT_BUSY_MESSAGE, reason: "agent_busy" };
}

/**
 * Classify a non-idle `evaluateBusyVerdict` outcome into the exact user-facing refusal message and log reason.
 * Preserves approval-blocked and unreadable-transcript precedence; uses the Stop-pending copy when the active
 * turn is currently stopping.
 */
export function classifyVerdictBusyRefusal(input: {
  readonly verdict: BusyVerdict;
  readonly stopPending: boolean;
  readonly snapshot: TranscriptSnapshot | null;
  readonly adapterLabel: string;
}): PromptBusyRefusal | null {
  const { verdict, stopPending, snapshot, adapterLabel } = input;
  if (verdict.kind === "idle") return null;
  if (verdict.reason === "status_blocked") {
    return {
      message: "Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.",
      reason: "agent_blocked",
    };
  }
  if (verdict.reason === "transcript_unreadable") {
    return {
      message: snapshot?.unreadable
        ? unreadableTranscriptPromptError(snapshot.unreadable, adapterLabel)
        : "The native transcript could not be read; check the terminal before sending.",
      reason:
        snapshot?.unreadable === "oversized"
          ? "transcript_oversized"
          : snapshot?.unreadable === "unsafe"
            ? "transcript_unsafe"
            : "transcript_unreadable",
    };
  }
  if (verdict.reason === "turn" && stopPending) {
    return { message: STOP_PENDING_BUSY_MESSAGE, reason: "agent_busy" };
  }
  return { message: UNFINISHED_TURN_BUSY_MESSAGE, reason: "agent_busy" };
}

/** Classify a pre-reservation active-turn collision right before `reservePending`. */
export function classifyPreReserveTurnBusy(activeTurn: string | null, stopPending: boolean): PromptBusyRefusal | null {
  if (activeTurn === null) return null;
  return {
    message: stopPending ? STOP_PENDING_BUSY_MESSAGE : UNFINISHED_TURN_BUSY_MESSAGE,
    reason: "agent_busy",
  };
}
