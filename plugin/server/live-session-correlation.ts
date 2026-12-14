import { recordSubmittedMessage } from "./binding.js";
import type { TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import {
  correlateSubmittedQueue,
  findSubmittedRow,
  isSubmittedMessageLinked,
  matchSubmittedText,
  pruneIdleSubmittedQueue,
  userRowsSince,
  type RecordedUserRow,
  type SubmittedPrompt,
} from "./submitted-prompt.js";

/**
 * Grace window after the session becomes cleanly idle (`!activeTurn && status in ["idle", "done"]`) before
 * unmatched `pendingSteers` are dropped. Preserves correlation when a queued steer drains right at a turn boundary.
 */
export const PENDING_STEER_IDLE_EXPIRE_MS = 5_000;

/**
 * Grace window after the session becomes cleanly idle WITH a transcript snapshot before unmatched
 * settled prompts (`uncorrelatedPrompts`) are dropped. Keeps lazy-ref Turn-1 / idle-settle correlation
 * alive across late `sessionRef` resolution while preventing stale prompts from claiming later terminal input.
 */
export const UNCORRELATED_PROMPT_IDLE_EXPIRE_MS = 5_000;

const MAX_UNCORRELATED_PROMPTS = 16;

function waitingPending(session: MuxHarnessSession): SubmittedPrompt[] {
  const { pending, binding } = session.state;
  return pending && !isSubmittedMessageLinked(binding.submittedMessages, pending.clientMessageId) ? [pending] : [];
}

function findRow(
  session: MuxHarnessSession,
  rows: readonly RecordedUserRow[],
  prompt: SubmittedPrompt,
): RecordedUserRow | undefined {
  const { adapter, state } = session;
  return findSubmittedRow(rows, prompt, {
    adapter,
    linked: state.binding.submittedMessages,
    outstanding: [...state.uncorrelatedPrompts, ...waitingPending(session), ...state.pendingSteers],
  });
}

function correlateQueue<T extends SubmittedPrompt>(
  session: MuxHarnessSession,
  queue: readonly T[],
  snapshot: TranscriptSnapshot,
  otherOutstanding: readonly SubmittedPrompt[],
  applyRemaining: (remaining: T[]) => void,
): Set<string> {
  const state = session.state;
  const matchedIds = new Set<string>();
  if (queue.length === 0) return matchedIds;
  const { remaining, matches } = correlateSubmittedQueue(queue, snapshot, {
    adapter: session.adapter,
    linked: state.binding.submittedMessages,
    otherOutstanding,
  });
  let persisted = false;
  for (const match of matches) {
    if (recordSubmittedMessage(state.binding, match.nativeId, match.clientMessageId)) persisted = true;
    matchedIds.add(match.nativeId);
  }
  if (remaining.length !== queue.length) {
    applyRemaining(remaining);
    if (persisted) session.persist();
  }
  return matchedIds;
}

/**
 * Retain an accepted, not-yet-correlated prompt in FIFO order when its turn settles from backend status
 * (lazy-ref Turn 1 or `transcriptIdleSettleMs`) before its transcript user row is read.
 */
export function retainUncorrelatedPending(session: MuxHarnessSession): void {
  const { adapter, state } = session;
  const pending = state.pending;
  if (
    !pending?.accepted ||
    adapter.turnEvidence !== "transcript" ||
    !pending.clientMessageId ||
    isSubmittedMessageLinked(state.binding.submittedMessages, pending.clientMessageId)
  ) {
    return;
  }
  state.uncorrelatedPrompts.push({
    clientMessageId: pending.clientMessageId,
    text: pending.text,
    ...(pending.pastedImages !== undefined ? { pastedImages: pending.pastedImages } : {}),
    previousUserIds: pending.previousUserIds,
    idleSince: null,
  });
  if (state.uncorrelatedPrompts.length > MAX_UNCORRELATED_PROMPTS) {
    state.uncorrelatedPrompts.splice(0, state.uncorrelatedPrompts.length - MAX_UNCORRELATED_PROMPTS);
  }
}

/**
 * Correlate settled-but-unmatched prompts (oldest FIFO) and accepted mid-turn steers against `snapshot`.
 * Returns the native row IDs newly correlated to settled `uncorrelatedPrompts`.
 */
export function correlateQueuedPrompts(
  session: MuxHarnessSession,
  snapshot: TranscriptSnapshot,
): Set<string> {
  const state = session.state;
  const correlatedEarlierIds = correlateQueue(
    session,
    state.uncorrelatedPrompts,
    snapshot,
    [...waitingPending(session), ...state.pendingSteers],
    (remaining) => { state.uncorrelatedPrompts = remaining; },
  );
  correlateQueue(
    session,
    state.pendingSteers,
    snapshot,
    [...state.uncorrelatedPrompts, ...waitingPending(session)],
    (remaining) => {
      state.pendingSteers = remaining;
      session.publishPendingSteers();
    },
  );
  return correlatedEarlierIds;
}

/**
 * Correlate the active `state.pending` prompt with a transcript user row, or settle an uncertain
 * delivery once the transcript proves it never landed.
 */
export function reconcilePendingPrompt(
  session: MuxHarnessSession,
  snapshot: TranscriptSnapshot,
  previous: TranscriptSnapshot | null,
  statusEvidence: boolean,
): void {
  const state = session.state;
  const pending = state.pending;
  if (!pending) return;
  // Status evidence: rows are still diffed and emitted below, but turn ownership never comes from the
  // transcript — no terminal-turn synthesis from new user rows. For a lazy-ref transcript adapter still
  // finishing turn 1 in status mode, still correlate the pending Paseo prompt id to avoid duplicate user rows.
  if (statusEvidence) {
    if (session.adapter.turnEvidence === "transcript") {
      const user = findRow(session, userRowsSince(snapshot, pending), pending);
      if (user && recordSubmittedMessage(state.binding, user.id, pending.clientMessageId)) {
        session.persist();
      }
    }
    return;
  }
  const rows = userRowsSince(snapshot, pending);
  const user = findRow(session, rows, pending);
  if (user) {
    if (recordSubmittedMessage(state.binding, user.id, pending.clientMessageId)) {
      session.persist();
    }
    state.tracker.acceptPending();
  } else if (state.tracker.isUncertain) {
    // Only the transcript can prove an uncertain prompt arrived; status alone never settles it.
    const foreignUserEntry = rows.some(
      (row) =>
        state.binding.submittedMessages[row.id] === undefined &&
        matchSubmittedText(pending, row.text, session.adapter) === null,
    );
    const nativeIdle = (state.status === "idle" || state.status === "done") && snapshot.turnState === "idle";
    if (state.tracker.settleUncertain({ nativeIdle, foreignUserEntry })) {
      state.pending = null;
      if (foreignUserEntry && !state.tracker.activeTurn) {
        state.turnBaselineEndId = previous?.lastTurnEndId ?? null;
        state.tracker.observeStatus("working");
        state.tracker.observeStatus(state.status);
      }
    }
  }
}

/**
 * Expire unmatched `pendingSteers` and `uncorrelatedPrompts` once the session has remained cleanly idle
 * for their respective grace windows (`uncorrelatedPrompts` only once a transcript snapshot has been read).
 * Returns the shortest remaining ms until the next expiry, or `null` if no timer should be armed.
 */
export function pruneQueuedPromptExpiry(session: MuxHarnessSession): number | null {
  const state = session.state;
  if (
    (state.pendingSteers.length === 0 && state.uncorrelatedPrompts.length === 0) ||
    session.isAborted ||
    state.outcome !== "active"
  ) {
    return null;
  }
  const busy = Boolean(state.tracker.activeTurn) || state.status === "working" || state.status === "blocked";
  if (busy) {
    for (const steer of state.pendingSteers) steer.idleSince = null;
    for (const prompt of state.uncorrelatedPrompts) prompt.idleSince = null;
    return null;
  }
  if (state.status !== "idle" && state.status !== "done") return null;
  const now = session.now();
  let minRemaining = Number.POSITIVE_INFINITY;
  if (state.pendingSteers.length > 0) {
    const expireMs = session.deps.pendingSteerIdleExpireMs ?? PENDING_STEER_IDLE_EXPIRE_MS;
    const pruned = pruneIdleSubmittedQueue(state.pendingSteers, now, expireMs);
    if (pruned.dropped) {
      state.pendingSteers = pruned.remaining;
      session.publishPendingSteers();
    }
    if (pruned.minRemaining < minRemaining) minRemaining = pruned.minRemaining;
  }
  if (state.uncorrelatedPrompts.length > 0) {
    if (!state.reader || !state.snapshot) {
      for (const prompt of state.uncorrelatedPrompts) prompt.idleSince = null;
    } else {
      const expireMs = session.deps.uncorrelatedPromptIdleExpireMs ?? UNCORRELATED_PROMPT_IDLE_EXPIRE_MS;
      const pruned = pruneIdleSubmittedQueue(state.uncorrelatedPrompts, now, expireMs);
      if (pruned.dropped) state.uncorrelatedPrompts = pruned.remaining;
      if (pruned.minRemaining < minRemaining) minRemaining = pruned.minRemaining;
    }
  }
  return (state.pendingSteers.length > 0 || state.uncorrelatedPrompts.length > 0) && Number.isFinite(minRemaining)
    ? Math.max(minRemaining, 0)
    : null;
}
