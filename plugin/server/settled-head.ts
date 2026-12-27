import type { TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";

/** A settled head is a fact about one conversation in one process: another ref or a restarted agent finds nothing. */
function storeKey(session: MuxHarnessSession): string | null {
  const { sessionRef, occupant } = session.state.binding;
  if (!session.adapter.durableChainHead || !sessionRef || !occupant?.instanceId) return null;
  return JSON.stringify([session.adapter.id, sessionRef.kind, sessionRef.value, occupant.instanceId]);
}

/**
 * The only writer of `state.settledWorkingHead`. The stored copy follows it at once, so a turn that ended without a
 * native end record stays ended after a plugin reload, and a cleared value cannot come back. A rebind must call this
 * while the binding still names the conversation it is leaving.
 */
export function setSettledWorkingHead(session: MuxHarnessSession, head: string | null): void {
  session.state.settledWorkingHead = head;
  const key = storeKey(session);
  if (key) session.deps.settledHeads?.set(key, head);
}

/**
 * Judge a head saved by an earlier run, on a fresh read after this run validated the occupant. It is taken over only
 * when the agent is positively idle and the transcript still ends on that head with its turn open. A read that cannot
 * say leaves it for a later one, and any other answer drops it.
 */
export function restoreSettledWorkingHead(session: MuxHarnessSession, snapshot: TranscriptSnapshot): void {
  const { state } = session;
  if (state.settledWorkingHead !== null) return;
  if (!state.process || state.status === "unknown" || snapshot.unreadable || snapshot.turnState === "unknown") return;
  const key = storeKey(session);
  const saved = key ? session.deps.settledHeads?.get(key) : null;
  if (!saved) return;
  const holds =
    (state.status === "idle" || state.status === "done") &&
    snapshot.turnState === "working" &&
    snapshot.chainHead === saved;
  setSettledWorkingHead(session, holds ? saved : null);
}
