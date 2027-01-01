import type { AgentInfo } from "./backend/protocol.js";
import type { MuxHarnessSession } from "./session.js";

/** Default dwell time a fresh `status_changed_ms`-stamped idle->working pulse must persist before opening a terminal turn. */
export const DEFAULT_WORKING_PULSE_SETTLE_MS = 100;
/** How long a local command may take to start its work, or to finish, before the status held back is read again. */
const TYPED_COMMAND_RECHECK_MS = 500;

const workingPulseStates = new WeakMap<
  MuxHarnessSession,
  { statusMs: number; seenAtMs: number; timer?: NodeJS.Timeout }
>();
/** Sessions in which a local command is being typed right now. */
const typedCommands = new WeakMap<MuxHarnessSession, { sawWorking: boolean }>();

/**
 * Hold back `working` while `deliver` types a local command. A screen-polling backend reads the command's own text as
 * work; a turn opened from that would start before the command's result, and Paseo, which takes the result for the end
 * of the work, would show the chat as idle throughout a `/compact` (#693). Polling reports a status only once, so a
 * status held back is read again afterwards.
 */
export async function holdWorkingWhileTyping<T>(session: MuxHarnessSession, deliver: () => Promise<T>): Promise<T> {
  const typing = { sawWorking: false };
  typedCommands.set(session, typing);
  try {
    return await deliver();
  } finally {
    typedCommands.delete(session);
    if (typing.sawWorking) {
      const timer = setTimeout(() => {
        if (!session.isAborted && session.state.outcome === "active") void session.live.reconcile();
      }, TYPED_COMMAND_RECHECK_MS);
      timer.unref?.();
    }
  }
}

/** Clear any pending working-pulse dwell timer/state for `session`. */
export function clearWorkingPulseTimer(session: MuxHarnessSession): void {
  const existing = workingPulseStates.get(session);
  if (existing?.timer !== undefined) clearTimeout(existing.timer);
  workingPulseStates.delete(session);
}

/**
 * Guard passive idle->working detection against brief OSC 7501 `working -> idle` pulses (~7 ms on local/panel
 * commands that bump `status_changed_ms` without running a turn). While `agent.status_changed_ms` is present and
 * fresher than `workingPulseSettleMs`, defer opening a terminal-origin turn and re-reconcile after the dwell window.
 */
export function shouldDeferWorkingPulse(session: MuxHarnessSession, agent: AgentInfo): boolean {
  const state = session.state;
  const typing = typedCommands.get(session);
  if (typing && state.tracker.activeTurn === null && agent.agent_status === "working") {
    typing.sawWorking = true;
    return true;
  }
  if (
    state.tracker.activeTurn !== null ||
    state.staleWorking !== null ||
    agent.agent_status !== "working" ||
    typeof agent.status_changed_ms !== "number" ||
    !Number.isFinite(agent.status_changed_ms)
  ) {
    clearWorkingPulseTimer(session);
    return false;
  }
  const settleMs = Math.max(0, session.deps.workingPulseSettleMs ?? DEFAULT_WORKING_PULSE_SETTLE_MS);
  if (settleMs === 0) {
    clearWorkingPulseTimer(session);
    return false;
  }
  const now = session.now();
  let entry = workingPulseStates.get(session);
  if (!entry || entry.statusMs !== agent.status_changed_ms) {
    if (entry?.timer !== undefined) clearTimeout(entry.timer);
    entry = { statusMs: agent.status_changed_ms, seenAtMs: now };
    workingPulseStates.set(session, entry);
  }
  const dwellMs = Math.max(Math.max(0, now - agent.status_changed_ms), Math.max(0, now - entry.seenAtMs));
  const remaining = settleMs - dwellMs;
  if (remaining <= 0) {
    clearWorkingPulseTimer(session);
    return false;
  }
  if (entry.timer === undefined && !session.isAborted && state.outcome === "active") {
    const timer = setTimeout(() => {
      const current = workingPulseStates.get(session);
      if (current) current.timer = undefined;
      if (session.isAborted || session.state.outcome !== "active") return;
      void session.live.reconcile();
    }, remaining);
    timer.unref?.();
    entry.timer = timer;
  }
  return true;
}
