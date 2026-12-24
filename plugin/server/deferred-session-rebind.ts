import type { AgentInfo, AgentSessionRef } from "./backend/protocol.js";
import { sameRef, sessionRefOf } from "./binding.js";
import { adapterAcceptsKind } from "./harness/resolve.js";
import type { HarnessAdapter, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { emptyTimelineState } from "./timeline.js";

/**
 * Single-shot deferred rebind armed strictly after an `accepted` lazy-reset slash command
 * (declared via `HarnessAdapter.lazySessionResetCommands`) finishes its immediate poll still on
 * `fromRef` for the exact same verified occupant `(pid, tty, instanceId)`.
 *
 * Covers harnesses whose session-ref layer (e.g. a `SessionStart` hook firing lazily on the next
 * prompt, or a coarse-mtime lock tie) only surfaces the new session ref when the next turn starts.
 * Never armed on `uncertain`, `rejected`, or `written_not_submitted` deliveries, and disarmed
 * immediately if `fromRef`'s transcript advances (proving the reset was a no-op).
 */
export interface PendingSessionSwitch {
  readonly fromRef: AgentSessionRef;
  readonly pid: number;
  readonly tty: string | null;
  readonly instanceId: string;
  readonly baselineChainHead: string | null;
  readonly commandLabel: string;
}

/** True when `rawText` is an exact bare match for one of `adapter.lazySessionResetCommands`. */
export function matchesLazySessionResetCommand(
  adapter: Pick<HarnessAdapter, "lazySessionResetCommands">,
  rawText: string,
): boolean {
  const cmds = adapter.lazySessionResetCommands;
  if (!cmds || cmds.length === 0) return false;
  const trimmed = rawText.trim().toLowerCase();
  if (!trimmed) return false;
  return cmds.some((cmd) => cmd.trim().toLowerCase() === trimmed);
}

/**
 * Return the armed `PendingSessionSwitch` when `session` is a lazy-ref session still bound to
 * `fromRef` and the backend has now reported a distinct readable ref (or a clean `null` clear).
 * Returns `null` for any unrequested session change so `SessionValidator` still freezes it.
 */
export function canConsumeDeferredSessionSwitch(
  session: MuxHarnessSession,
  reportedRef: AgentSessionRef | null,
): PendingSessionSwitch | null {
  if (!session.lazySessionRef) return null;
  const pending = session.state.pendingSessionSwitch;
  if (!pending) return null;
  if (!sameRef(session.state.binding.sessionRef, pending.fromRef)) return null;
  if (reportedRef !== null && sameRef(reportedRef, pending.fromRef)) return null;
  return pending;
}

/** Require exact occupant identity (`pid`, `instanceId`, and non-conflicting `tty`) before consuming a deferred rebind. */
export function matchesPendingSessionSwitchOccupant(
  pending: PendingSessionSwitch,
  occupant: { readonly pid: number; readonly tty: string | null; readonly instanceId: string },
): boolean {
  if (occupant.pid !== pending.pid) return false;
  if (occupant.instanceId !== pending.instanceId) return false;
  if (pending.tty !== null && occupant.tty !== null && occupant.tty !== pending.tty) return false;
  return true;
}

/** Disarm any armed deferred reset as soon as `fromRef`'s transcript advances (reset did not take effect). */
export function disarmPendingSessionSwitchIfOldTranscriptAdvanced(
  session: MuxHarnessSession,
  snapshot: TranscriptSnapshot,
): void {
  const pending = session.state.pendingSessionSwitch;
  if (!pending) return;
  if (!sameRef(session.state.binding.sessionRef, pending.fromRef)) {
    session.state.pendingSessionSwitch = null;
    return;
  }
  if (snapshot.chainHead !== pending.baselineChainHead) {
    session.state.pendingSessionSwitch = null;
  }
}

/**
 * Consume `state.pendingSessionSwitch` (one-shot) and rebind `session` in place to `newRef`
 * while preserving any in-flight Turn 2 that triggered the lazy ref switch so `LiveSession`
 * attaches the new transcript reader and correlates the active prompt seamlessly.
 */
export function applyDeferredSessionRebind(
  session: MuxHarnessSession,
  newRef: AgentSessionRef | null,
): void {
  const state = session.state;
  state.pendingSessionSwitch = null;
  const prevReader = state.reader;
  state.reader = null;
  state.locator = null;
  prevReader?.close();
  session.live.onReaderReplaced();
  state.binding.sessionRef = newRef ? { kind: newRef.kind, value: newRef.value } : null;
  state.binding.submittedMessages = {};
  state.snapshot = null;
  state.timeline = emptyTimelineState();
  state.settledWorkingHead = null;
  state.staleWorking = null;
  state.turnBaselineEndId = null;
  state.uncorrelatedPrompts = [];
  session.clearPendingSteers();
  if (state.pending) {
    state.pending = {
      ...state.pending,
      previousUserIds: new Set<string>(),
      baselineChainHead: null,
      baselineTurnState: null,
    };
  }
  session.subsessions.onParentRebind();
  if (newRef === null && session.lazySessionRef) {
    state.tracker.setEvidenceMode("status");
  } else if (newRef !== null) {
    state.tracker.setEvidenceMode(session.adapter.turnEvidence);
  }
}

/**
 * After an `accepted` lazy-reset slash command finishes polling still on `oldRef`, re-verify live
 * agent & occupant identity once and arm a one-shot `pendingSessionSwitch`. Returns `"armed"`,
 * `"not_armed"`, or `"interrupted"` if the session generation/outcome changed mid-check.
 */
export async function tryArmDeferredLazyReset(params: {
  session: MuxHarnessSession;
  generation: number;
  rawText: string;
  commandLabel: string;
  oldRef: AgentSessionRef | null;
  occupantPid: number;
  verifySameOccupantPid: (
    session: MuxHarnessSession,
    updated: AgentInfo,
    expectedPid: number,
    ref: AgentSessionRef | null,
  ) => Promise<{ ok: true; refreshedInstanceId?: string } | { ok: false; changed?: boolean }>;
}): Promise<"armed" | "not_armed" | "interrupted"> {
  const { session, generation, rawText, commandLabel, oldRef, occupantPid, verifySameOccupantPid } = params;
  const state = session.state;
  if (oldRef === null || !session.lazySessionRef || !matchesLazySessionResetCommand(session.adapter, rawText)) {
    return "not_armed";
  }
  const agents = await session.deps
    .listAgents(session.signal, state.binding.terminalId || undefined)
    .catch(() => [] as AgentInfo[]);
  if (!session.current(generation) || state.outcome !== "active") return "interrupted";
  const updated = agents.find((candidate) => candidate.terminal_id === state.binding.terminalId);
  if (
    !updated ||
    !adapterAcceptsKind(session.adapter, updated.agent) ||
    updated.agent_session_unreadable === true ||
    !sameRef(sessionRefOf(updated), oldRef)
  ) {
    return "not_armed";
  }
  const pidCheck = await verifySameOccupantPid(session, updated, occupantPid, oldRef);
  if (!session.current(generation) || state.outcome !== "active") return "interrupted";
  if (!pidCheck.ok || !state.binding.occupant) return "not_armed";
  state.pendingSessionSwitch = {
    fromRef: { kind: oldRef.kind, value: oldRef.value },
    pid: occupantPid,
    tty: state.binding.occupant.tty,
    instanceId: pidCheck.refreshedInstanceId ?? state.binding.occupant.instanceId,
    baselineChainHead: state.snapshot?.chainHead ?? null,
    commandLabel,
  };
  return "armed";
}
