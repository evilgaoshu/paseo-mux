import { sleep as defaultSleep } from "./backend/async.js";
import type { AgentInfo } from "./backend/protocol.js";
import { sameRef } from "./binding.js";
import { evaluateBusyVerdict, type BusyVerdict } from "./busy-verdict.js";
import { unreadableTranscriptPromptError } from "./harness/transcript-unreadable.js";
import type { PromptErrorCode, TranscriptSnapshot } from "./harness/types.js";
import { createLogger } from "./log.js";
import type { MuxHarnessSession } from "./session.js";
import { terminalOverlayBlockMessage } from "./slash-commands.js";

const log = createLogger("prompt");

/** Bounded max wait (ms) for a just-launched session to settle from a transient startup `working` sample. */
export const DEFAULT_STARTUP_IDLE_TIMEOUT_MS = 1_500;
/** Poll cadence (ms) during the bounded startup idle re-check before the first write. */
export const DEFAULT_STARTUP_IDLE_POLL_MS = 150;
/** Max age (ms) after launch during which a zero-turn session is eligible for the startup idle re-check. */
export const DEFAULT_STARTUP_IDLE_WINDOW_MS = 15_000;

export type StartupIdleOutcome =
  | { readonly kind: "idle"; readonly agent: AgentInfo }
  | { readonly kind: "busy"; readonly agent: AgentInfo; readonly verdict: BusyVerdict }
  | { readonly kind: "fail"; readonly message: string; readonly reason: string }
  | { readonly kind: "aborted" };

export interface StartupIdleRecheckParams {
  readonly session: MuxHarnessSession;
  readonly generation: number;
  readonly initialAgent: AgentInfo;
  readonly initialVerdict: BusyVerdict;
  readonly isSteer: boolean;
  readonly cancelSignal: AbortSignal;
}

function hasTranscriptTurnHistory(snapshot: TranscriptSnapshot | null): boolean {
  return (
    snapshot !== null &&
    (Boolean(snapshot.lastTurnEndId) ||
      snapshot.items.some((item) => item.type === "user_message" || item.type === "assistant_message"))
  );
}

/**
 * True only when `session` is a just-launched, zero-turn session whose first prompt saw a bare
 * `status_working` busy verdict (never `blocked`, `turn`, `unknown`, `transcript_*`, `bind`/`reopen`,
 * or any session that already ran a turn or consumed this one-shot check).
 */
export function isEligibleForStartupIdleRecheck(
  session: MuxHarnessSession,
  verdict: BusyVerdict,
  isSteer: boolean,
): boolean {
  if (isSteer || verdict.reason !== "status_working") return false;
  const state = session.state;
  if (!session.isLaunchedHere || state.hasHadTurn || state.startupIdleChecked) return false;
  if (state.launchedAtMs === null) return false;
  const windowMs = Math.max(0, session.deps.startupIdleWindowMs ?? DEFAULT_STARTUP_IDLE_WINDOW_MS);
  if (windowMs === 0 || session.now() - state.launchedAtMs > windowMs) return false;
  if (state.outcome !== "active" || !state.connected || state.terminalOverlay !== "closed") return false;
  if (state.tracker.activeTurn !== null || state.tracker.isInterrupted) return false;
  if (state.pending !== null || state.uncorrelatedPrompts.length > 0 || state.pendingSteers.length > 0) return false;
  if (session.approvals.currentPendingDecision() !== null) return false;
  if (Object.keys(state.binding.submittedMessages).length > 0) return false;
  if (hasTranscriptTurnHistory(state.snapshot)) return false;
  return true;
}

/**
 * Bounded, strictly read-only re-check before the first terminal write of a just-launched zero-turn session
 * whose initial `validateAgent()` observed transient startup `working`.
 *
 * Writes zero bytes. Aborts immediately with zero writes on Stop/interrupt, session close/freeze/disconnect,
 * generation change, overlay open, pending approval, any non-`status_working` verdict (e.g. `blocked`), or
 * any change in pane, terminal, agent kind, foreground PID, `processInstanceId`, or `sessionRef`.
 */
export async function waitForStartupIdleBeforeFirstWrite(
  params: StartupIdleRecheckParams,
): Promise<StartupIdleOutcome> {
  const { session, generation, initialAgent, initialVerdict, isSteer, cancelSignal } = params;
  if (session.isAborted) return { kind: "aborted" };
  if (cancelSignal.aborted) {
    return {
      kind: "fail",
      message: "Stopped before the message was sent; input was not sent",
      reason: "startup_poll_interrupted",
    };
  }
  if (!isEligibleForStartupIdleRecheck(session, initialVerdict, isSteer)) {
    return { kind: "busy", agent: initialAgent, verdict: initialVerdict };
  }

  const state = session.state;
  const baselineOccupant = state.binding.occupant;
  const baselineProcess = state.process;
  if (
    !baselineOccupant ||
    !baselineProcess ||
    baselineProcess.foreground_unknown ||
    baselineProcess.foreground_process_group_id !== baselineOccupant.pid
  ) {
    return { kind: "busy", agent: initialAgent, verdict: initialVerdict };
  }

  const timeoutMs = Math.max(0, session.deps.startupIdleTimeoutMs ?? DEFAULT_STARTUP_IDLE_TIMEOUT_MS);
  if (timeoutMs === 0) {
    return { kind: "busy", agent: initialAgent, verdict: initialVerdict };
  }

  // One-shot latch: never poll more than once per session.
  state.startupIdleChecked = true;

  const baseline = {
    paneId: initialAgent.pane_id,
    terminalId: initialAgent.terminal_id,
    agentKind: initialAgent.agent ?? null,
    pid: baselineOccupant.pid,
    instanceId: baselineOccupant.instanceId,
    sessionRef: state.binding.sessionRef ? { ...state.binding.sessionRef } : null,
  };

  const pollMs = Math.max(1, session.deps.startupIdlePollMs ?? DEFAULT_STARTUP_IDLE_POLL_MS);
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / pollMs));
  const deadline = session.now() + timeoutMs;
  const sleepFn = session.deps.startupIdleSleep ?? defaultSleep;
  const pollSignal = AbortSignal.any([session.signal, cancelSignal]);

  let latestAgent = initialAgent;
  let latestVerdict = initialVerdict;

  const preCheckAbort = (): StartupIdleOutcome | null => {
    if (session.isAborted) return { kind: "aborted" };
    if (cancelSignal.aborted) {
      return {
        kind: "fail",
        message: "Stopped before the message was sent; input was not sent",
        reason: "startup_poll_interrupted",
      };
    }
    if (!session.current(generation) || state.outcome !== "active" || !state.connected) {
      return {
        kind: "fail",
        message: "The bound native agent is unavailable; input was not sent",
        reason: "agent_unavailable",
      };
    }
    const overlayMsg = terminalOverlayBlockMessage(state.terminalOverlay);
    if (overlayMsg) {
      return { kind: "fail", message: overlayMsg, reason: "terminal_overlay_open" };
    }
    if (session.approvals.currentPendingDecision() !== null) {
      return {
        kind: "fail",
        message: "Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.",
        reason: "agent_blocked",
      };
    }
    if (
      state.tracker.activeTurn !== null ||
      state.tracker.isInterrupted ||
      state.hasHadTurn ||
      hasTranscriptTurnHistory(state.snapshot)
    ) {
      return {
        kind: "fail",
        message: "The active conversation has an unfinished or unknown turn; finish it in the terminal",
        reason: "agent_busy",
      };
    }
    return null;
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const remaining = deadline - session.now();
    if (remaining <= 0) break;
    await sleepFn(Math.min(pollMs, remaining), pollSignal);

    const beforeValidate = preCheckAbort();
    if (beforeValidate) return beforeValidate;

    const nextAgent = await session.validateAgent();
    if (session.isAborted) return { kind: "aborted" };
    if (cancelSignal.aborted) {
      return {
        kind: "fail",
        message: "Stopped before the message was sent; input was not sent",
        reason: "startup_poll_interrupted",
      };
    }
    if (!session.current(generation) || !nextAgent || !state.connected || state.outcome !== "active") {
      return {
        kind: "fail",
        message: "The bound native agent is unavailable; input was not sent",
        reason: "agent_unavailable",
      };
    }

    const nextOccupant = state.binding.occupant;
    const nextProcess = state.process;
    if (
      nextAgent.pane_id !== baseline.paneId ||
      nextAgent.terminal_id !== baseline.terminalId ||
      (nextAgent.agent ?? null) !== baseline.agentKind ||
      !nextOccupant ||
      nextOccupant.pid !== baseline.pid ||
      nextOccupant.instanceId !== baseline.instanceId ||
      !nextProcess ||
      nextProcess.foreground_unknown ||
      nextProcess.foreground_process_group_id !== baseline.pid ||
      !sameRef(state.binding.sessionRef, baseline.sessionRef)
    ) {
      log.warn("startup_idle_poll_identity_changed", {
        paneId: baseline.paneId,
        terminalId: baseline.terminalId,
        adapter: session.adapter.id,
        attempt: attempt + 1,
      });
      return {
        kind: "fail",
        message: "The bound agent changed before delivery; input was not sent",
        reason: "occupant_changed",
      };
    }

    const afterValidate = preCheckAbort();
    if (afterValidate) return afterValidate;

    await session.live.readTranscript();
    const afterTranscript = preCheckAbort();
    if (afterTranscript) return afterTranscript;

    const nextVerdict = evaluateBusyVerdict({
      trackerActive: Boolean(state.tracker.activeTurn),
      status: nextAgent.agent_status,
      turnEvidence: session.adapter.turnEvidence,
      snapshot: state.snapshot,
      settledWorkingHead: state.settledWorkingHead,
      transcriptReadFailed: session.live.transcriptReadFailed,
    });
    latestAgent = nextAgent;
    latestVerdict = nextVerdict;

    if (nextVerdict.kind === "idle") {
      log.info("startup_idle_settled", {
        paneId: baseline.paneId,
        terminalId: baseline.terminalId,
        adapter: session.adapter.id,
        attempts: attempt + 1,
      });
      return { kind: "idle", agent: nextAgent };
    }
    if (nextVerdict.reason !== "status_working") {
      return { kind: "busy", agent: nextAgent, verdict: nextVerdict };
    }
  }

  return { kind: "busy", agent: latestAgent, verdict: latestVerdict };
}

/**
 * Apply side-effects (busy/blocked/unknown sync) and emit the matching `not_written` prompt failure
 * for a non-idle {@link BusyVerdict}.
 */
export function reportBusyVerdictFailure(
  session: MuxHarnessSession,
  agent: AgentInfo,
  snapshot: TranscriptSnapshot | null,
  verdict: BusyVerdict,
  fail: (message: string, code?: PromptErrorCode, reason?: string, backendErrorCode?: string) => void,
): void {
  if (verdict.reason === "status_working") {
    session.live.syncBusyFromValidation(agent);
  } else if (verdict.reason === "status_blocked") {
    session.approvals.observeStatus("blocked");
  } else if (verdict.kind === "unknown" && verdict.disagreed) {
    session.live.reportUnknownVerdict(verdict);
  }
  if (verdict.reason === "status_blocked") {
    fail("Waiting for approval — tap Allow or Deny on the permission prompt above, then resend.", "not_written", "agent_blocked");
    return;
  }
  if (verdict.reason === "transcript_unreadable") {
    fail(
      snapshot?.unreadable
        ? unreadableTranscriptPromptError(snapshot.unreadable, session.adapter.label)
        : "The native transcript could not be read; check the terminal before sending.",
      "not_written",
      snapshot?.unreadable === "oversized"
        ? "transcript_oversized"
        : snapshot?.unreadable === "unsafe"
          ? "transcript_unsafe"
          : "transcript_unreadable",
    );
    return;
  }
  fail("The active conversation has an unfinished or unknown turn; finish it in the terminal", "not_written", "agent_busy");
}
