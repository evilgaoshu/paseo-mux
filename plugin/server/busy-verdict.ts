import type { AgentStatus } from "./backend/protocol.js";
import type { TranscriptSnapshot, TurnEvidence } from "./harness/types.js";
import { isNativeTurnSettled } from "./timeline.js";

/** Maximum time a `staleWorking` guard with a matching `status_changed_ms` may suppress backend `working`. */
export const STALE_WORKING_EXPIRE_MS = 5_000;
/** Threshold above which `armedStatusMs` and local `armedAtMs` are treated as different clock domains. */
const STALE_WORKING_CLOCK_SKEW_MS = 60_000;

export const TURN_STATE_UNKNOWN_NOTICE_ID = "turn-state-unknown";
export const TURN_STATE_UNKNOWN_NOTICE_TITLE = "Turn state is unclear";

/** Matches trimmed steer text starting with a slash command (`/name` or `/name args`), never file paths like `/Users/a/b`. */
const SLASH_COMMAND_STEER_RE = /^\/[A-Za-z0-9][A-Za-z0-9._:-]*(?:\s|$)/;

export type BusyVerdictKind = "idle" | "busy" | "unknown";

export type BusyVerdictReason =
  | "idle"
  | "turn"
  | "status_working"
  | "status_blocked"
  | "status_unknown"
  | "transcript_working"
  | "transcript_unknown"
  | "transcript_unreadable";

export interface BusyVerdictInput {
  readonly trackerActive: boolean;
  readonly status: AgentStatus;
  readonly turnEvidence: TurnEvidence;
  readonly snapshot: TranscriptSnapshot | null;
  readonly settledWorkingHead: string | null;
  readonly transcriptReadFailed?: boolean;
}

export interface BusyVerdict {
  readonly kind: BusyVerdictKind;
  readonly reason: BusyVerdictReason;
  readonly backendBusy: boolean;
  readonly transcriptBusy: boolean;
  readonly disagreed: boolean;
}

export interface StaleWorkingGuard {
  endId: string | undefined;
  echoed: boolean;
  armedAtMs?: number;
  armedStatusMs?: number | null;
  suppressedCount?: number;
}

export interface StaleWorkingCheckInput {
  readonly guard: StaleWorkingGuard;
  readonly currentEndId: string | undefined;
  readonly statusChangedMs: number | null | undefined;
  readonly now: number;
}

export interface StaleWorkingDecision {
  readonly suppress: boolean;
  readonly clear: boolean;
}

/**
 * Single authoritative busy verdict shared by the prompt send gate, config gate, and live UI reconciliation.
 * Never treats unreadable, failed, or `unknown` evidence as `idle`.
 */
export function evaluateBusyVerdict(input: BusyVerdictInput): BusyVerdict {
  const { trackerActive, status, turnEvidence, snapshot, settledWorkingHead, transcriptReadFailed } = input;
  const backendBusy = status === "working" || status === "blocked";
  const transcriptMode = turnEvidence === "transcript";
  const transcriptBusy =
    transcriptMode &&
    snapshot !== null &&
    snapshot.turnState === "working" &&
    !isNativeTurnSettled(snapshot, settledWorkingHead);

  if (status === "blocked") {
    return { kind: "busy", reason: "status_blocked", backendBusy: true, transcriptBusy, disagreed: false };
  }
  if (trackerActive) {
    return { kind: "busy", reason: "turn", backendBusy, transcriptBusy, disagreed: false };
  }
  if (status === "working") {
    return { kind: "busy", reason: "status_working", backendBusy: true, transcriptBusy, disagreed: false };
  }
  if (status !== "idle" && status !== "done") {
    return { kind: "unknown", reason: "status_unknown", backendBusy: false, transcriptBusy, disagreed: false };
  }
  if (transcriptMode) {
    if (transcriptReadFailed || snapshot?.unreadable) {
      return { kind: "unknown", reason: "transcript_unreadable", backendBusy: false, transcriptBusy: false, disagreed: true };
    }
    if (snapshot !== null && snapshot.turnState === "unknown") {
      return { kind: "unknown", reason: "transcript_unknown", backendBusy: false, transcriptBusy: false, disagreed: true };
    }
    if (transcriptBusy) {
      return { kind: "unknown", reason: "transcript_working", backendBusy: false, transcriptBusy: true, disagreed: true };
    }
  }
  return { kind: "idle", reason: "idle", backendBusy: false, transcriptBusy: false, disagreed: false };
}

/**
 * Decide whether a backend `working` observation while no turn is active is a stale echo of an already-ended turn.
 * Bounded by `status_changed_ms` comparison + 5 s expiry when timestamps are available, or at most one echo otherwise.
 */
export function shouldSuppressStaleWorking(input: StaleWorkingCheckInput): StaleWorkingDecision {
  const { guard, currentEndId, statusChangedMs, now } = input;
  if (currentEndId !== guard.endId) {
    return { suppress: false, clear: true };
  }
  if (typeof statusChangedMs === "number") {
    const armedStatusMs = guard.armedStatusMs;
    const armedAtMs = guard.armedAtMs;
    const referenceMs =
      armedStatusMs != null &&
      (armedAtMs == null || Math.abs(armedStatusMs - armedAtMs) > STALE_WORKING_CLOCK_SKEW_MS)
        ? armedStatusMs
        : Math.max(armedAtMs ?? 0, armedStatusMs ?? 0);
    if (statusChangedMs > referenceMs) {
      return { suppress: false, clear: true };
    }
    if (armedAtMs != null && now - armedAtMs >= STALE_WORKING_EXPIRE_MS) {
      return { suppress: false, clear: true };
    }
    guard.echoed = true;
    guard.suppressedCount = (guard.suppressedCount ?? 0) + 1;
    return { suppress: true, clear: false };
  }
  const suppressed = guard.suppressedCount ?? (guard.echoed ? 1 : 0);
  if (suppressed === 0) {
    guard.echoed = true;
    guard.suppressedCount = 1;
    return { suppress: true, clear: false };
  }
  return { suppress: false, clear: true };
}

/** Whether `snapshot` is safe and unchanged enough to allow `checkEarlyAbort` to treat a missing user row as aborted. */
export function isEarlyAbortTranscriptSafe(input: {
  readonly transcriptReadFailed: boolean;
  readonly snapshot: TranscriptSnapshot | null;
  readonly baselineChainHead: string | null | undefined;
  readonly baselineTurnState: TranscriptSnapshot["turnState"] | null | undefined;
}): boolean {
  const { transcriptReadFailed, snapshot, baselineChainHead, baselineTurnState } = input;
  if (transcriptReadFailed || snapshot === null || snapshot.unreadable || snapshot.turnState === "unknown") {
    return false;
  }
  return (
    snapshot.turnState === "idle" ||
    (snapshot.chainHead === (baselineChainHead ?? null) && snapshot.turnState === (baselineTurnState ?? null))
  );
}

/** Whether trimmed steer text is a slash command (`/usage`, `/swarm board`) rather than a normal message or file path. */
export function isSlashCommandSteerText(text: string): boolean {
  return SLASH_COMMAND_STEER_RE.test(text.trim());
}

/** User-facing warning copy when backend and transcript disagree on turn state, or `null` when no notice is needed. */
export function describeUnknownBusyVerdict(verdict: BusyVerdict): string | null {
  if (verdict.kind !== "unknown" || !verdict.disagreed) return null;
  switch (verdict.reason) {
    case "transcript_working":
      return "The terminal reports idle, but the native transcript still shows an unfinished turn. Check the terminal or use Sync status.";
    case "transcript_unknown":
      return "The terminal reports idle, but the native transcript turn state is unknown. Check the terminal or use Sync status.";
    case "transcript_unreadable":
      return "The terminal reports idle, but the native transcript could not be read. Check the terminal or use Sync status.";
    default:
      return "The terminal and native transcript disagree on whether a turn is running. Check the terminal or use Sync status.";
  }
}

/** Emit or dismiss the deduped `turn-state-unknown` warning notice and return the updated tracked reason. */
export function syncUnknownTurnNotice(
  target: {
    readonly sessionId: string;
    readonly isAborted: boolean;
    readonly outcome: "active" | "readonly";
    emit(event: {
      type: "session.notice";
      sessionId: string;
      notice: { id: string; severity: "warning"; title: string; description?: string; dismissed?: boolean };
    }): void;
  },
  currentReason: string | null,
  verdict: BusyVerdict,
  forceDismiss = false,
): string | null {
  if (target.isAborted || target.outcome !== "active") return currentReason;
  const description = describeUnknownBusyVerdict(verdict);
  if (description !== null) {
    if (currentReason === verdict.reason) return currentReason;
    target.emit({
      type: "session.notice",
      sessionId: target.sessionId,
      notice: {
        id: TURN_STATE_UNKNOWN_NOTICE_ID,
        severity: "warning",
        title: TURN_STATE_UNKNOWN_NOTICE_TITLE,
        description,
      },
    });
    return verdict.reason;
  }
  if (verdict.kind !== "unknown" && (currentReason !== null || forceDismiss)) {
    target.emit({
      type: "session.notice",
      sessionId: target.sessionId,
      notice: {
        id: TURN_STATE_UNKNOWN_NOTICE_ID,
        severity: "warning",
        title: TURN_STATE_UNKNOWN_NOTICE_TITLE,
        dismissed: true,
      },
    });
    return null;
  }
  return currentReason;
}
