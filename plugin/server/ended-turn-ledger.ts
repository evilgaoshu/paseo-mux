/**
 * How the last turns of a session ended, so a `steer` prompt that reaches a turn which has just ended can tell
 * Paseo "delivered once" instead of refusing a message that was never written.
 *
 * Paseo asks for a steer while its own view still shows turn X as running. It accepts only a `steer` result that
 * names X; every other result (a refusal, a new `turn`) is `unavailable` to it, and it then throws "Active turn
 * changed before steering could be delivered" or sends the message again. The provider protocol does not tell the
 * plugin which turn Paseo means, so the ended turn is named only when it is unambiguous:
 * - it ended `completed` (never `canceled` after a Stop, `failed`, or lost with the binding),
 * - it ended within {@link ENDED_STEER_MAX_AGE_MS} (Paseo is only that far behind), and
 * - no other turn ended within {@link ENDED_STEER_PRIOR_QUIET_MS} before it. Paseo means a different turn than the one
 *   named only if it is a whole turn behind: it had not yet seen the earlier turn end when it sent the steer, and the
 *   named turn then started and ended before the steer arrived, all inside one round trip plus Paseo's own event lag.
 */
import type { PromptResult } from "./prompt-idempotency.js";

export const ENDED_STEER_MAX_AGE_MS = 2_000;
export const ENDED_STEER_PRIOR_QUIET_MS = 250;

interface EndedTurn {
  readonly turnId: string;
  readonly state: "completed" | "failed" | "canceled";
  readonly at: number;
  /** When the turn before this one ended, or `null` if none did in this session. */
  readonly priorAt: number | null;
}

export class EndedTurnLedger {
  private last: EndedTurn | null = null;

  note(turnId: string, state: EndedTurn["state"], now: number): void {
    this.last = { turnId, state, at: now, priorAt: this.last?.at ?? null };
  }

  /**
   * The turn a steer may be answered for, or `null`. `expected` pins the turn the steer was admitted against; without
   * it the most recent turn counts. The caller still has to find the session idle with nothing pending.
   */
  steerTarget(now: number, expected?: string): string | null {
    const last = this.last;
    if (last?.state !== "completed") return null;
    if (expected !== undefined && last.turnId !== expected) return null;
    if (now - last.at > ENDED_STEER_MAX_AGE_MS) return null;
    if (last.priorAt !== null && last.at - last.priorAt < ENDED_STEER_PRIOR_QUIET_MS) return null;
    return last.turnId;
  }
}

/**
 * The answer to Paseo for a steer that was delivered as the new turn `started`, and what a duplicate of it is later
 * answered from (the new turn, so it replays as that turn ends). An uncertain delivery is never reported as accepted.
 */
export function answerEndedSteer(
  started: Extract<PromptResult, { type: "turn" }>,
  endedTurnId: string,
  uncertain: boolean,
): { result: PromptResult; recordAs: PromptResult } {
  if (uncertain) {
    const result: PromptResult = { type: "failed", error: { message: "Steer delivery could not be confirmed after the turn ended", code: "delivery_uncertain" } };
    return { result, recordAs: result };
  }
  return { result: { type: "steer", turnId: endedTurnId }, recordAs: { type: "steer", turnId: started.turnId } };
}
