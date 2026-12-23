import { remoteHostOf } from "../shared/remote.js";
import type { AgentInfo } from "./backend/protocol.js";
import { InputValidationFreezeError, type SubscriptionEventEnvelope } from "./backend/types.js";
import { recordSubmittedMessage } from "./binding.js";
import { isSlashCommandSteerText, type BusyVerdict } from "./busy-verdict.js";
import type { TranscriptReader, TranscriptSnapshot } from "./harness/types.js";
import { createLogger, extractErrorCode } from "./log.js";
import { observability } from "./observability.js";
import type { PendingSteer } from "./session-types.js";
import type { MuxHarnessSession } from "./session.js";
import { reconcileTerminalOverlay } from "./slash-commands.js";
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

const transcriptLog = createLogger("transcript");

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
  const alreadyLinked = isSubmittedMessageLinked(state.binding.submittedMessages, pending.clientMessageId);
  const user = alreadyLinked ? undefined : findRow(session, rows, pending);
  if (user && recordSubmittedMessage(state.binding, user.id, pending.clientMessageId)) {
    session.persist();
  }
  if (alreadyLinked || user) {
    // Wait until `admitAndDeliver` finishes post-Enter verification and clears `state.admitting`
    // before emitting `prompt_accepted` + `turn started`, so an immediate mid-turn steer after
    // `sendMessage` resolves never races `state.admitting === true` (`already_admitting`).
    if (!state.admitting) {
      state.tracker.acceptPending();
    }
  } else if (!state.admitting && state.tracker.isUncertain) {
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

/**
 * Drop unmatched slash-command steers queued during `turnId` when that turn ends so TUI-only commands
 * (e.g. `/usage`, `/swarm board`) that never echo into the native transcript do not linger in the queue.
 * Regular non-slash steers keep their 5 s idle grace window.
 */
export function dropUnmatchedSlashSteers(session: MuxHarnessSession, turnId: string): void {
  const state = session.state;
  if (session.isAborted || state.outcome !== "active" || state.pendingSteers.length === 0) return;
  const dropped: PendingSteer[] = [];
  const remaining: PendingSteer[] = [];
  for (const steer of state.pendingSteers) {
    const isSlash =
      (steer.pastedImages ?? 0) === 0 &&
      isSlashCommandSteerText(steer.text) &&
      (steer.queuedTurnId === undefined || steer.queuedTurnId === turnId);
    if (isSlash) dropped.push(steer);
    else remaining.push(steer);
  }
  if (dropped.length === 0) return;
  state.pendingSteers = remaining;
  session.publishPendingSteers();
  const labels = dropped.map((steer) => {
    const trimmed = steer.text.trim();
    return trimmed.length > 60 ? `${trimmed.slice(0, 59)}…` : trimmed;
  });
  const list = labels.map((label) => `\`${label}\``).join(", ");
  session.emit({
    type: "session.notice",
    sessionId: session.sessionId,
    notice: {
      id: "slash-steer-dropped",
      severity: "info",
      title: "Command sent to terminal",
      description:
        dropped.length === 1
          ? `${list} was typed into the terminal while the turn was running and cleared from the queue when the turn ended.`
          : `${list} were typed into the terminal while the turn was running and cleared from the queue when the turn ended.`,
    },
  });
}

/**
 * Drop pane lifecycle events that explicitly belong to another pane/terminal so one noisy pane cannot wake every
 * open session on the same backend. Events without any pane or terminal id (e.g. a bare `pane.moved`) still trigger
 * a full re-resolve defensively.
 */
export function matchesSessionPaneEvent(
  session: MuxHarnessSession,
  event: SubscriptionEventEnvelope,
  subscribedPane: string,
): boolean {
  const data = event.data && typeof event.data === "object"
    ? (event.data as Record<string, unknown>)
    : undefined;
  const ownPaneId = session.state.paneId;
  if (event.event === "pane.agent_status_changed" || event.event === "pane_agent_status_changed") {
    const paneId = typeof data?.pane_id === "string" ? data.pane_id : subscribedPane;
    return paneId === ownPaneId;
  }
  const paneObj = data?.pane && typeof data.pane === "object"
    ? (data.pane as Record<string, unknown>)
    : undefined;
  const paneIds: string[] = [];
  for (const candidate of [data?.pane_id, paneObj?.pane_id, data?.old_pane_id, data?.previous_pane_id]) {
    if (typeof candidate === "string" && candidate.length > 0) paneIds.push(candidate);
  }
  const terminalIds: string[] = [];
  for (const candidate of [data?.terminal_id, paneObj?.terminal_id]) {
    if (typeof candidate === "string" && candidate.length > 0) terminalIds.push(candidate);
  }
  const ownTerminalId = session.state.binding.terminalId;
  if (ownTerminalId && terminalIds.includes(ownTerminalId)) return true;
  if (paneIds.length > 0) return ownPaneId !== null && paneIds.includes(ownPaneId);
  if (terminalIds.length > 0) return false;
  return true;
}

/**
 * Attach a transcript reader that was deferred during `open()` (pane-bound or lazy-ref adapters).
 * Returns the newly opened reader and whether an initial screen should be emitted, or `null`.
 */
export async function attachDeferredTranscriptReader(
  session: MuxHarnessSession,
  generation: number,
): Promise<{ reader: TranscriptReader; needsInitialScreen: boolean } | null> {
  const state = session.state;
  if (state.reader || session.isAborted || state.outcome !== "active") return null;
  if (session.adapter.binding === "pane") {
    if (!state.paneId) return null;
    let locator;
    try {
      locator = await session.adapter.resolveTranscript(state.binding.sessionRef, {
        cwd: state.binding.cwd,
        pane: session.observation,
        remote: remoteHostOf(state.paneId) !== null || remoteHostOf(state.binding.terminalId) !== null,
      });
    } catch (err) {
      if (!session.isAborted) {
        const backendErrorCode = extractErrorCode(err);
        observability.recordTranscriptEvent("deferred_attach_failed");
        transcriptLog.warn(
          "deferred_reader_attach_failed",
          {
            paneId: state.paneId,
            terminalId: state.binding.terminalId,
            adapter: session.adapter.id,
            mode: "pane",
            backendErrorCode,
          },
          { key: `deferred_attach:pane:${state.binding.terminalId}:${backendErrorCode}` },
        );
      }
      return null;
    }
    if (!session.current(generation) || state.reader || state.outcome !== "active") return null;
    if (!locator) {
      session.freeze(
        "History unavailable",
        "This agent has no readable native history; the conversation is read-only.",
        { reason: "transcript_unresolvable" },
      );
      return null;
    }
    const reader = session.adapter.openTranscript(locator);
    state.locator = locator;
    state.reader = reader;
    return { reader, needsInitialScreen: !state.snapshot };
  }
  if (!session.lazySessionRef || !state.binding.sessionRef) return null;
  let locator;
  try {
    locator = await session.adapter.resolveTranscript(state.binding.sessionRef, {
      cwd: state.binding.cwd,
      remote: (state.paneId !== null && remoteHostOf(state.paneId) !== null) || remoteHostOf(state.binding.terminalId) !== null,
    });
  } catch (err) {
    if (!session.isAborted) {
      const backendErrorCode = extractErrorCode(err);
      observability.recordTranscriptEvent("deferred_attach_failed");
      transcriptLog.warn(
        "deferred_reader_attach_failed",
        {
          paneId: state.paneId,
          terminalId: state.binding.terminalId,
          adapter: session.adapter.id,
          mode: "lazy_ref",
          backendErrorCode,
        },
        { key: `deferred_attach:lazy_ref:${state.binding.terminalId}:${backendErrorCode}` },
      );
    }
    return null;
  }
  if (!locator || !session.current(generation) || state.reader || state.outcome !== "active") return null;
  const reader = session.adapter.openTranscript(locator);
  state.locator = locator;
  state.reader = reader;
  return { reader, needsInitialScreen: false };
}

export interface ResyncOutcome {
  readonly status: "idle" | "busy" | "unknown" | "readonly";
  readonly reason: string;
  readonly hasPendingApproval: boolean;
  readonly activeTurn: string | null;
}

export interface ResyncHooks {
  readonly statusEvidence: () => boolean;
  clearHeuristics(): void;
  attachDeferredReader(generation: number): Promise<void>;
  readTranscript(): Promise<void>;
  markTranscriptReadFailed(): void;
  driveTranscriptStatus(agent: AgentInfo): void;
  observeNativeTurnEnd(snapshot: TranscriptSnapshot): void;
  reconcileQueuedPromptExpiry(): void;
  restoreConnected(wasConnected: boolean): void;
  evaluateVerdict(status: AgentInfo["agent_status"]): BusyVerdict;
  updateUnknownNotice(verdict: BusyVerdict): void;
}

/** Manual status resync body serialized inside `LiveSession.resync()`. Never reports `idle` on a failed read. */
export async function executeLiveResync(session: MuxHarnessSession, hooks: ResyncHooks): Promise<ResyncOutcome> {
  const state = session.state;
  if (session.isAborted || state.outcome !== "active") {
    return { status: "readonly", reason: "session_readonly", hasPendingApproval: false, activeTurn: null };
  }
  if (state.switchingSession || state.configuring) {
    return {
      status: "unknown",
      reason: "session_switching",
      hasPendingApproval: session.approvals.currentPendingDecision() !== null,
      activeTurn: state.tracker.activeTurn,
    };
  }
  const generation = state.generation;
  const wasConnected = state.connected;
  hooks.clearHeuristics();

  const isReadonly = (): boolean => session.state.outcome === "readonly";

  let agent: AgentInfo | null;
  try {
    agent = await session.validateAgent();
  } catch (error) {
    if (error instanceof InputValidationFreezeError && session.current(generation) && !isReadonly()) {
      session.freeze(error.title, error.message, { reason: error.reason });
    }
    return {
      status: isReadonly() ? "readonly" : "unknown",
      reason: "validation_failed",
      hasPendingApproval: session.approvals.currentPendingDecision() !== null,
      activeTurn: state.tracker.activeTurn,
    };
  }
  if (!agent || !session.current(generation) || isReadonly()) {
    return {
      status: isReadonly() ? "readonly" : "unknown",
      reason: "validation_failed",
      hasPendingApproval: session.approvals.currentPendingDecision() !== null,
      activeTurn: state.tracker.activeTurn,
    };
  }
  await hooks.attachDeferredReader(generation);
  if (!session.current(generation) || state.outcome !== "active") {
    return { status: "readonly", reason: "session_readonly", hasPendingApproval: false, activeTurn: null };
  }
  try {
    await hooks.readTranscript();
  } catch {
    hooks.markTranscriptReadFailed();
    return {
      status: "unknown",
      reason: "transcript_unreadable",
      hasPendingApproval: session.approvals.currentPendingDecision() !== null,
      activeTurn: state.tracker.activeTurn,
    };
  }
  if (!session.current(generation) || state.outcome !== "active") {
    return { status: "readonly", reason: "session_readonly", hasPendingApproval: false, activeTurn: null };
  }
  if (hooks.statusEvidence()) {
    state.tracker.observeStatusEvidence({
      status: agent.agent_status,
      stateChangeSeq: agent.state_change_seq,
      completionSeq: agent.completion_seq ?? null,
    });
    if (state.pending && !state.tracker.activeTurn) {
      retainUncorrelatedPending(session);
      state.pending = null;
    }
  } else {
    hooks.driveTranscriptStatus(agent);
    if (state.snapshot) hooks.observeNativeTurnEnd(state.snapshot);
  }
  session.approvals.observeStatus(agent.agent_status);
  hooks.reconcileQueuedPromptExpiry();
  if (
    session.lazySessionRef &&
    state.reader &&
    !state.tracker.activeTurn &&
    state.tracker.evidenceMode !== session.adapter.turnEvidence
  ) {
    state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? null;
    state.tracker.setEvidenceMode(session.adapter.turnEvidence);
  }
  hooks.restoreConnected(wasConnected);
  if (agent.agent_status === "idle" || agent.agent_status === "done") {
    await reconcileTerminalOverlay(session, agent, generation, { manualResync: true });
    if (!session.current(generation) || state.outcome !== "active") {
      return { status: "readonly", reason: "session_readonly", hasPendingApproval: false, activeTurn: null };
    }
    await session.config.refreshScreenConfigIfIdle(agent, generation, { force: true });
    if (!session.current(generation) || state.outcome !== "active") {
      return { status: "readonly", reason: "session_readonly", hasPendingApproval: false, activeTurn: null };
    }
  }
  const verdict = hooks.evaluateVerdict(agent.agent_status);
  hooks.updateUnknownNotice(verdict);
  return {
    status: verdict.kind,
    reason: verdict.reason,
    hasPendingApproval: session.approvals.currentPendingDecision() !== null,
    activeTurn: state.tracker.activeTurn,
  };
}
