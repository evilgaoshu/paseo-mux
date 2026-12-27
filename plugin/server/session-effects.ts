import { connectivityTargetLabel, fillAttachPlaceholder } from "./backend/attach.js";
import type { RestoredPromptOutcome } from "./harness/types.js";
import { retainUncorrelatedPending } from "./live-session-correlation.js";
import type { PromptResult } from "./prompt-idempotency.js";
import type { MuxHarnessSession } from "./session.js";
import { setSettledWorkingHead } from "./settled-head.js";
import { classifyInterruptedSettle, hashItem, type InterruptedSettleAction } from "./timeline.js";
import type { TurnEffect } from "./turns.js";

export interface TurnEffectHooks {
  noteTurnEnded(turnId: string, state: "completed" | "failed" | "canceled", error?: string): void;
  emitPromptResult(clientMessageId: string, result: PromptResult): void;
  emitUnresolvedSessionNotice(notice: { readonly title: string; readonly description: string }): void;
}

/** Apply a `TurnTracker` effect to a live session (provider events, unseen dots, prompt results, notices). */
export function applyTurnEffect(session: MuxHarnessSession, effect: TurnEffect, hooks: TurnEffectHooks): void {
  if (effect.type === "turn") {
    session.live.observeTurn(effect.turnId, effect.state);
    const { terminalId, sessionRef } = session.state.binding;
    if (terminalId) {
      if (effect.state === "completed") {
        session.deps.finishedUnseen?.markTurnCompleted(terminalId, sessionRef, session.paseoAgentId);
      } else if (effect.state === "started") {
        session.deps.finishedUnseen?.clearTerminal(terminalId);
      }
    }
    if (effect.state !== "started") hooks.noteTurnEnded(effect.turnId, effect.state, effect.error);
    session.emit({ type: "session.turn", sessionId: session.sessionId, turnId: effect.turnId, state: effect.state,
      ...(effect.error ? { error: { message: effect.error, ...(effect.code ? { code: effect.code } : {}) } } : {}) });
    if (effect.state === "canceled") session.subsessions.onParentTurnCanceled();
    if (
      effect.state === "completed" &&
      session.lazySessionRef &&
      sessionRef === null &&
      session.adapter.unresolvedSessionNotice
    ) {
      hooks.emitUnresolvedSessionNotice(session.adapter.unresolvedSessionNotice);
    }
  } else if (effect.type === "prompt_failed") {
    const code = effect.code ?? "delivery_uncertain";
    hooks.emitPromptResult(effect.clientMessageId, { type: "failed", error: { message: effect.message, code } });
  } else if (effect.type === "prompt_accepted" || effect.type === "prompt_uncertain") {
    hooks.emitPromptResult(effect.clientMessageId, { type: "turn", turnId: effect.turnId });
    if (effect.type === "prompt_uncertain") session.emit({ type: "session.notice", sessionId: session.sessionId,
      notice: { id: "prompt-uncertain", severity: "warning", title: "Prompt delivery is uncertain",
        description: `${effect.message ? `${effect.message}${/[.!?]$/.test(effect.message) ? "" : "."} ` : ""}The prompt may still reach the agent; it was not resubmitted. Check the attached terminal.` } });
  } else if (effect.type === "notice") {
    // With approvals on, the cards replace the "needs approval in the terminal" notice; dismissals always pass.
    if (effect.id === "blocked" && !effect.dismissed && session.approvals.enabled === "on") return;
    const { type: _type, reason, ...noticeBase } = effect;
    if (effect.id === "connectivity") {
      const title = `Disconnected from ${connectivityTargetLabel(session.state.binding.terminalId)}`;
      if (effect.dismissed) {
        session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
          id: effect.id, severity: effect.severity, title, dismissed: true,
        } });
        return;
      }
      const summary = summarizeDisconnectReason(reason);
      const description = summary
        ? `${summary}. Reconnecting automatically; input is paused until restored.`
        : "Reconnecting automatically; input is paused until restored.";
      session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
        id: effect.id, severity: effect.severity, title, description,
      } });
      return;
    }
    session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
      ...noticeBase, ...(effect.id === "blocked" ? { description: blockedDescription(session) } : {}),
    } });
  }
}

/** Resolve backend-aware attach instructions for the fallback blocked-approval notice. */
function blockedDescription(session: MuxHarnessSession): string {
  return fillAttachPlaceholder(session.adapter.blockedHint, session.state.binding.terminalId);
}

/**
 * Complete a transcript-mode idle-settle turn once `transcriptIdleSettleMs` has elapsed:
 * closes the tracker turn, updates transcript baseline / `settledWorkingHead`, and — when
 * interrupted — applies the notification and optional restored-prompt discard from `classifyInterruptedSettle`.
 */
export function settleTranscriptIdleTurn(
  session: MuxHarnessSession,
  transcriptReadFailed: boolean,
  generation: number,
): void {
  const state = session.state;
  const wasInterrupted = state.tracker.isInterrupted;
  const pending = state.pending;
  const action = wasInterrupted
    ? classifyInterruptedSettle({
        snapshot: state.snapshot,
        transcriptReadFailed,
        hasPendingPrompt: pending !== null,
        previousUserIds: pending?.previousUserIds,
        adapterLabel: session.adapter.label,
        adapterCanDiscardRestoredPrompt: Boolean(session.adapter.discardRestoredPrompt),
      })
    : null;
  state.tracker.observeNativeTurnEnd(wasInterrupted ? "aborted" : "completed");
  state.workingSeen = false;
  retainUncorrelatedPending(session);
  state.pending = null;
  state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? state.turnBaselineEndId;
  if (state.snapshot?.turnState === "working" && state.snapshot.chainHead !== null) {
    setSettledWorkingHead(session, state.snapshot.chainHead);
  }
  if (action) {
    applyInterruptedSettleEffects(session, action, pending?.text, generation);
  }
}

/**
 * Apply the timeline notification and optional restored-prompt discard decided by `classifyInterruptedSettle`.
 */
export function applyInterruptedSettleEffects(
  session: MuxHarnessSession,
  action: InterruptedSettleAction,
  pendingText: string | undefined,
  generation: number,
): void {
  const { timeline } = session.state;
  if (action.notification && !timeline.has(action.notification.id)) {
    const noteItem = {
      type: "notification" as const,
      id: action.notification.id,
      level: "info" as const,
      message: action.notification.message,
    };
    timeline.set(noteItem.id, { digest: hashItem(noteItem), item: noteItem });
    session.emit({ type: "timeline.item", sessionId: session.sessionId, item: noteItem });
  }
  if (action.discardRestoredPrompt && pendingText !== undefined) {
    void session.discardRestoredPrompt(pendingText, generation);
  }
}

/**
 * After an early-abort cancel the harness may have restored the prompt into its input box. Ask it once to drop that
 * text; keep anything else. Never retried; uncertainty is reported to the user rather than resolved by guessing.
 */
export async function discardRestoredPromptForSession(
  session: MuxHarnessSession,
  text: string,
  generation: number,
): Promise<void> {
  const occupant = session.state.binding.occupant;
  const ref = session.state.binding.sessionRef;
  const label = session.adapter.label;
  let outcome: RestoredPromptOutcome = "unsupported";
  try {
    if (session.adapter.discardRestoredPrompt && occupant && ref) {
      const { paneId, process } = session.state;
      outcome = await session.adapter.discardRestoredPrompt({ pid: occupant.pid, ref, instanceId: occupant.instanceId,
        ...(paneId && process ? { pane: { paneId, terminalId: session.state.binding.terminalId, process } } : {}) }, text, session.signal);
    }
  } catch { /* the adapter could not tell: same as unsupported */ }
  if (outcome === "cleared" || !session.current(generation)) return;
  if (!session.adapter.discardRestoredPrompt) {
    // This harness cannot discard text, and it submits by typing into the terminal: the message may have been typed and
    // may still be in the input box, or the harness may have recorded it late. Deny nothing.
    session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
      id: "restored-prompt", severity: "info",
      title: `${label} may not have received your message`,
      description: "The message may have been typed into the terminal and may still be in the input box. Check the terminal before sending it again.",
    } });
    return;
  }
  // "kept" is a companion's authenticated answer that the input box still holds text, which need not be ours;
  // anything else (unknown, unsupported, a throw) says nothing about the input box.
  const kept = outcome === "kept";
  session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
    id: "restored-prompt", severity: "info",
    title: kept ? `${label} kept text in its input box` : `${label} may have kept your message in its input box`,
    description: `${kept ? "The input box was not cleared, and the text in it may not be your message." : "If the message was not sent, it may still be in the input box."} To remove it, clear the input box in the terminal (Mux screen, then ⋯, then Open in terminal).`,
  } });
}

export function summarizeDisconnectReason(raw?: string | null): string | null {
  const cleaned = raw?.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (/timed?\s*out/i.test(cleaned)) return "Request timed out";
  if (/\bENOENT\b|socket .*not found|no such file/i.test(cleaned)) return "Backend socket unavailable";
  if (/\bECONNREFUSED\b|connection refused/i.test(cleaned)) return "Backend refused connection";
  if (/socket closed|\bECONNRESET\b|\bEPIPE\b|stream ended|exited/i.test(cleaned)) return "Connection closed";
  if (/events?_lost|fell behind/i.test(cleaned)) return "Event stream fell behind";
  const stripped = cleaned.replace(/^(?:herdr-core|rex|tmux)\s+/i, "").replace(/\.+$/, "");
  if (!stripped) return null;
  const capped = stripped.length > 96 ? `${stripped.slice(0, 95).trimEnd()}…` : stripped;
  return capped.charAt(0).toUpperCase() + capped.slice(1);
}
