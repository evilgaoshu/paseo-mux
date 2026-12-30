import type { AgentInfo, AgentSessionRef } from "./backend/protocol.js";
import { sameSession, sessionRefOf } from "./binding.js";
import { adapterAcceptsKind } from "./harness/resolve.js";
import type { HarnessAdapter, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { setSettledWorkingHead } from "./settled-head.js";
import { emptyTimelineState } from "./timeline.js";

/**
 * Single-shot deferred rebind armed strictly after an `accepted` lazy-reset slash command
 * (declared via `HarnessAdapter.lazySessionReset`) finishes its immediate poll still on
 * `fromRef` for the exact same verified occupant `(pid, tty, instanceId)`.
 *
 * Covers harnesses whose session ref only surfaces when the next turn starts (e.g. a `SessionStart` hook that
 * fires lazily, or a transcript file created on the first message). Only a session created when the command ran is
 * adopted; any other one (`/resume`, a later `/new`, a sub-agent, an unknown creation time) still freezes the chat.
 * Never armed on `uncertain`, `rejected`, or `written_not_submitted` deliveries, and disarmed
 * immediately if `fromRef`'s transcript advances (proving the reset was a no-op).
 */
export interface PendingSessionSwitch {
  readonly fromRef: AgentSessionRef;
  readonly pid: number;
  readonly tty: string | null;
  readonly instanceId: string;
  readonly baselineChainHead: string | null;
  /** Wall-clock time right before the command was submitted. */
  readonly submittedAtMs: number;
  /** Wall-clock time when waiting for an immediate switch ended. The command's session was created before this. */
  readonly armedAtMs: number;
}

/** True when `rawText` is an exact bare match for one of `adapter.lazySessionReset.commands`. */
export function matchesLazySessionResetCommand(
  adapter: Pick<HarnessAdapter, "lazySessionReset">,
  rawText: string,
): boolean {
  const trimmed = rawText.trim().toLowerCase();
  return adapter.lazySessionReset?.commands.some((cmd) => cmd.toLowerCase() === trimmed) ?? false;
}

/**
 * Return the armed `PendingSessionSwitch` when `session` is still bound to `fromRef` and `reportedRef` is the session
 * the reset command created. Returns `null` for any other change, including a missing ref, so `SessionValidator`
 * still freezes it.
 */
export function canConsumeDeferredSessionSwitch(
  session: MuxHarnessSession,
  reportedRef: AgentSessionRef | null,
): PendingSessionSwitch | null {
  const pending = session.state.pendingSessionSwitch;
  if (!session.lazySessionRef || !pending || reportedRef === null) return null;
  const { adapter } = session;
  if (!sameSession(adapter, session.state.binding.sessionRef, pending.fromRef) || sameSession(adapter, reportedRef, pending.fromRef)) return null;
  const createdAtMs = session.adapter.lazySessionReset?.createdAtMs(reportedRef) ?? null;
  if (createdAtMs === null) return null;
  return createdAtMs >= pending.submittedAtMs && createdAtMs <= pending.armedAtMs ? pending : null;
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
  if (!sameSession(session.adapter, session.state.binding.sessionRef, pending.fromRef)) {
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
  newRef: AgentSessionRef,
): void {
  const state = session.state;
  state.pendingSessionSwitch = null;
  const prevReader = state.reader;
  state.reader = null;
  state.locator = null;
  prevReader?.close();
  session.live.onReaderReplaced();
  setSettledWorkingHead(session, null);
  state.binding.sessionRef = { kind: newRef.kind, value: newRef.value };
  state.binding.submittedMessages = {};
  state.snapshot = null;
  state.timeline = emptyTimelineState();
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
  state.tracker.setEvidenceMode(session.adapter.turnEvidence);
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
  submittedAtMs: number;
  oldRef: AgentSessionRef | null;
  occupantPid: number;
  verifySameOccupantPid: (
    session: MuxHarnessSession,
    updated: AgentInfo,
    expectedPid: number,
    ref: AgentSessionRef | null,
  ) => Promise<{ ok: true; refreshedInstanceId?: string } | { ok: false; changed?: boolean }>;
}): Promise<"armed" | "not_armed" | "interrupted"> {
  const { session, generation, rawText, submittedAtMs, oldRef, occupantPid, verifySameOccupantPid } = params;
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
    !sameSession(session.adapter, sessionRefOf(updated), oldRef)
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
    submittedAtMs,
    armedAtMs: session.now(),
  };
  return "armed";
}
