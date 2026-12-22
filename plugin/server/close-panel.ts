import type { ChatClosePanelOutput } from "../shared/close-panel.js";
import { remoteHostOf } from "../shared/remote.js";
import { processInstanceId, type ProcessIdentityReadOptions } from "./backend/process-instance.js";
import {
  type AgentInfo,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
} from "./backend/protocol.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS, InputValidationFreezeError } from "./backend/types.js";
import type { TerminalOverlayState } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { isPlainShellForeground } from "./shell.js";
import {
  applyTerminalOverlayState,
  inspectOverlayOnce,
  markOverlayCloseNoticeEmitted,
} from "./slash-commands.js";

/** Brief settle delay (ms) after sending Esc before re-inspecting the terminal overlay once. */
export const DEFAULT_CLOSE_PANEL_SETTLE_MS = 250;

const CLOSE_PANEL_STILL_OPEN_REASON =
  "Sent Esc, but the panel is still open. Click Close panel again if it needs another Esc, or close it in the terminal.";
const CLOSE_PANEL_UNKNOWN_SCREEN_REASON =
  "Sent Esc, but the terminal screen could not be read; check the terminal.";
const CLOSE_PANEL_UNCERTAIN_SEND_REASON =
  "Esc was sent, but delivery could not be confirmed; check the terminal.";
const CLOSE_PANEL_PROCESS_CHANGED_REASON =
  "The foreground process in the terminal changed; close the panel in the terminal.";

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type LiveOccupantVerification =
  | { readonly ok: true; readonly pid: number }
  | { readonly ok: false; readonly code: "unavailable" | "process_changed" | "stale"; readonly message: string };

/**
 * Re-verify the live foreground process (never cached), bare-shell guard, adapter occupant check,
 * TTY, and process instance identity immediately before sending Esc. Never reads the local process
 * table for a remote pane.
 */
async function verifyLiveOverlayOccupant(
  session: MuxHarnessSession,
  agent: AgentInfo,
  generation: number,
  onPhase?: (phase: "process_info" | "send_keys") => void,
): Promise<LiveOccupantVerification> {
  const state = session.state;
  const occupant = state.binding.occupant;
  const expectedPid = occupant?.pid ?? state.process?.foreground_process_group_id ?? undefined;
  onPhase?.("process_info");
  let rawProc: unknown;
  try {
    rawProc = await session.deps.request(
      "pane.process_info",
      { pane_id: agent.pane_id },
      { signal: session.signal },
    );
  } catch (error) {
    return {
      ok: false,
      code: "unavailable",
      message: error instanceof Error ? error.message : "Could not verify the foreground process before closing panel",
    };
  }
  if (!session.current(generation) || state.outcome !== "active") {
    return { ok: false, code: "stale", message: "The conversation changed before closing panel" };
  }
  const parsedProc = PaneProcessInfoResultSchema.safeParse(rawProc);
  if (!parsedProc.success || parsedProc.data.process_info.foreground_unknown) {
    return {
      ok: false,
      code: "unavailable",
      message: "Could not verify the foreground process before closing panel",
    };
  }
  const liveProc = parsedProc.data.process_info;
  const livePid = liveProc.foreground_process_group_id;
  if (
    liveProc.pane_id !== agent.pane_id ||
    typeof livePid !== "number" ||
    !Number.isSafeInteger(livePid) ||
    livePid <= 0 ||
    (typeof expectedPid === "number" && Number.isFinite(expectedPid) && expectedPid > 0 && livePid !== expectedPid) ||
    isPlainShellForeground(liveProc) ||
    !session.adapter.isOccupant(liveProc)
  ) {
    return {
      ok: false,
      code: "process_changed",
      message: "The foreground process in the terminal changed",
    };
  }
  const oldTty = occupant?.tty?.trim() || null;
  const liveTty = liveProc.tty?.trim() || null;
  if (oldTty !== null && liveTty !== null && oldTty !== liveTty) {
    return {
      ok: false,
      code: "process_changed",
      message: "The foreground process in the terminal changed",
    };
  }
  if (occupant?.instanceId) {
    const isRemote =
      remoteHostOf(agent.pane_id) !== null ||
      remoteHostOf(agent.terminal_id) !== null ||
      remoteHostOf(state.binding.terminalId) !== null ||
      occupant.instanceId.startsWith("remote:") ||
      occupant.instanceId.startsWith("backend:remote:");
    const caps = session.deps.capabilities?.(agent.pane_id);
    if (isRemote) {
      if (caps?.processIdentity.remote) {
        let rawIdentity: unknown;
        try {
          rawIdentity = await session.deps.request(
            "pane.process_identity",
            { pane_id: agent.pane_id },
            { signal: session.signal },
          );
        } catch {
          return {
            ok: false,
            code: "unavailable",
            message: "Could not verify the foreground process before closing panel",
          };
        }
        if (!session.current(generation) || state.outcome !== "active") {
          return { ok: false, code: "stale", message: "The conversation changed before closing panel" };
        }
        const parsedIdentity = PaneProcessIdentityResultSchema.safeParse(rawIdentity);
        if (
          !parsedIdentity.success ||
          !parsedIdentity.data.supported ||
          !parsedIdentity.data.remote ||
          !parsedIdentity.data.instanceId
        ) {
          return {
            ok: false,
            code: "unavailable",
            message: "Could not verify the foreground process before closing panel",
          };
        }
        const idTty = parsedIdentity.data.tty?.trim() || null;
        if (oldTty !== null && idTty !== null && oldTty !== idTty) {
          return {
            ok: false,
            code: "process_changed",
            message: "The foreground process in the terminal changed",
          };
        }
        const expectedRemoteId = occupant.instanceId.startsWith("backend:")
          ? occupant.instanceId.slice("backend:".length)
          : occupant.instanceId;
        if (parsedIdentity.data.pid !== livePid || parsedIdentity.data.instanceId !== expectedRemoteId) {
          return {
            ok: false,
            code: "process_changed",
            message: "The foreground process in the terminal changed",
          };
        }
      }
    } else {
      // Local pane: always read fresh OS process start-time identity (never a cached `ps` table),
      // verify against the bound occupant's process part, and pass it into `inspectInput` so adapters
      // never fall back to a cached `processInstanceId(pid)` read before writing Esc.
      const readInstanceId =
        session.deps.readProcessInstanceId ??
        ((pid: number, opts?: ProcessIdentityReadOptions) => processInstanceId(pid, opts));
      let liveProcessId: string;
      try {
        liveProcessId = await readInstanceId(livePid, { fresh: true });
      } catch {
        return {
          ok: false,
          code: "unavailable",
          message: "Could not verify the foreground process before closing panel",
        };
      }
      if (!session.current(generation) || state.outcome !== "active") {
        return { ok: false, code: "stale", message: "The conversation changed before closing panel" };
      }
      const expectedLocalId = occupant.instanceId.startsWith("backend:")
        ? occupant.instanceId.slice("backend:".length)
        : occupant.instanceId.includes("|")
          ? occupant.instanceId.slice(0, occupant.instanceId.lastIndexOf("|"))
          : occupant.instanceId;
      if (liveProcessId !== expectedLocalId) {
        return {
          ok: false,
          code: "process_changed",
          message: "The foreground process in the terminal changed",
        };
      }
      if (typeof session.adapter.inspectInput === "function") {
        const freshLocalIdentity = {
          type: "pane_process_identity" as const,
          supported: true,
          remote: false,
          host: null,
          pid: livePid,
          instanceId: liveProcessId,
          tty: liveTty,
        };
        let inspected: { pid: number; instanceId: string };
        try {
          inspected = await session.adapter.inspectInput(
            {
              pid: livePid,
              ref: state.binding.sessionRef,
              pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process: liveProc },
              processIdentity: freshLocalIdentity,
              ...(caps ? { capabilities: caps } : {}),
            },
            session.signal,
          );
        } catch (error) {
          if (error instanceof InputValidationFreezeError) {
            return {
              ok: false,
              code: "process_changed",
              message: "The foreground process in the terminal changed",
            };
          }
          return {
            ok: false,
            code: "unavailable",
            message: "Could not verify the foreground process before closing panel",
          };
        }
        if (!session.current(generation) || state.outcome !== "active") {
          return { ok: false, code: "stale", message: "The conversation changed before closing panel" };
        }
        if (inspected.pid !== livePid || inspected.instanceId !== occupant.instanceId) {
          return {
            ok: false,
            code: "process_changed",
            message: "The foreground process in the terminal changed",
          };
        }
      }
    }
  }
  return { ok: true, pid: livePid };
}

type GuardedEscapeOutcome =
  | { readonly kind: "refused"; readonly code: string; readonly message: string }
  | { readonly kind: "send_uncertain"; readonly error: unknown; readonly message: string }
  | { readonly kind: "stale" }
  | { readonly kind: "sent"; readonly observed: TerminalOverlayState | null };

/**
 * Shared single-Esc close-panel primitive used by both `mux.chat.close-panel` (primary path)
 * and `closeTerminalOverlayOnStop` (Stop fallback):
 * verifies live occupant identity right before writing, sends at most one `["escape"]` with
 * `expected_pid`, emits the `"terminal-overlay-close"` notice, and re-inspects the overlay once.
 */
async function sendGuardedEscapeForOverlay(
  session: MuxHarnessSession,
  agent: AgentInfo,
  generation: number,
  options?: {
    onPhase?: (phase: "process_info" | "send_keys") => void;
    settleMs?: number;
  },
): Promise<GuardedEscapeOutcome> {
  const verified = await verifyLiveOverlayOccupant(session, agent, generation, options?.onPhase);
  if (!verified.ok) {
    if (verified.code === "stale") return { kind: "stale" };
    return { kind: "refused", code: verified.code, message: verified.message };
  }
  options?.onPhase?.("send_keys");
  try {
    await session.deps.request(
      "pane.send_keys",
      {
        pane_id: agent.pane_id,
        keys: ["escape"],
        check_writable: true,
        expected_pid: verified.pid,
      },
      { signal: session.signal },
    );
  } catch (error) {
    if (error instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(error.code)) {
      return { kind: "refused", code: error.code, message: error.message };
    }
    return { kind: "send_uncertain", error, message: CLOSE_PANEL_UNCERTAIN_SEND_REASON };
  }
  if (!session.current(generation) || session.state.outcome !== "active") {
    return { kind: "stale" };
  }
  markOverlayCloseNoticeEmitted(session);
  session.emit({
    type: "session.notice",
    sessionId: session.sessionId,
    notice: {
      id: "terminal-overlay-close",
      severity: "info",
      title: "Close panel",
      description: "Sent Esc to close the panel in the terminal.",
    },
  });
  const settleMs = Math.max(0, options?.settleMs ?? 0);
  if (settleMs > 0) {
    await sleepAbortable(settleMs, session.signal);
    if (!session.current(generation) || session.state.outcome !== "active") {
      return { kind: "stale" };
    }
  }
  const observed = await inspectOverlayOnce(session, agent);
  if (!session.current(generation) || session.state.outcome !== "active") {
    return { kind: "stale" };
  }
  return { kind: "sent", observed };
}

/**
 * Fallback Stop handler while a terminal overlay is open (or unknown).
 * The **Close panel** button (`mux.chat.close-panel`) is the primary path; this keeps Stop working
 * when Paseo calls `interrupt` directly. Never calls `tracker.interruptRequested()` or ends a turn.
 */
export async function closeTerminalOverlayOnStop(
  session: MuxHarnessSession,
  agent: AgentInfo,
  generation: number,
  onPhase?: (phase: "process_info" | "send_keys") => void,
): Promise<void> {
  const outcome = await sendGuardedEscapeForOverlay(session, agent, generation, {
    onPhase,
    settleMs: 0,
  });
  if (outcome.kind === "stale") return;
  if (outcome.kind === "refused") {
    throw new BackendError(outcome.code, outcome.message);
  }
  if (outcome.kind === "send_uncertain") {
    throw outcome.error;
  }
  // Unreadable screen (or adapter without overlay inspection): stay "unknown", never "closed".
  applyTerminalOverlayState(session, outcome.observed ?? "unknown");
}

/**
 * Primary **Close panel** action (`mux.chat.close-panel`):
 * serialized with reconcile/resync and prompt admission, acts ONLY when `terminalOverlay` is
 * `"open"` or `"unknown"` and the agent is `idle`/`done`, sends at most one guarded Esc with
 * `expected_pid`, re-inspects once, and never marks an unreadable screen `"closed"`.
 */
export async function closeTerminalOverlayForSession(
  session: MuxHarnessSession,
): Promise<ChatClosePanelOutput> {
  if (session.isAborted) {
    return { result: "refused", reason: "The conversation was closed." };
  }
  // Wait for any in-flight prompt outside `live.runSerialized` so we never deadlock with `readTranscript`.
  await session.waitForInFlightPrompt();
  if (session.isAborted) {
    return { result: "refused", reason: "The conversation was closed." };
  }
  return session.live.runSerialized(async (): Promise<ChatClosePanelOutput> => {
    const state = session.state;
    if (session.isAborted) {
      return { result: "refused", reason: "The conversation was closed." };
    }
    if (state.outcome !== "active") {
      return { result: "refused", reason: "This conversation is read-only." };
    }
    if (!state.connected) {
      return { result: "refused", reason: "The terminal backend is not connected; check the terminal." };
    }
    if (state.admitting || state.switchingSession) {
      return { result: "refused", reason: "Another operation is already in progress in this chat." };
    }
    if (state.terminalOverlay === "closed") {
      await session.flushAgentMetadata();
      return { result: "not_open", reason: "No panel is currently open in the terminal." };
    }
    if (session.approvals.currentPendingDecision() !== null) {
      return {
        result: "refused",
        reason: "An approval prompt is open; use Allow or Deny instead of Close panel.",
      };
    }
    if (state.tracker.isActive || state.tracker.isUncertain) {
      return {
        result: "refused",
        reason: "The agent is currently working; wait for the turn to finish or use Stop.",
      };
    }

    state.admitting = true;
    const generation = state.generation;
    try {
      let agent: AgentInfo | null;
      try {
        agent = await session.validateAgent();
      } catch (error) {
        return {
          result: "refused",
          reason:
            error instanceof Error && error.message
              ? error.message
              : "Could not verify the terminal agent before closing panel.",
        };
      }
      if (!session.current(generation) || state.outcome !== "active") {
        return { result: "refused", reason: "The bound conversation is no longer active." };
      }
      if (!agent || !state.connected) {
        return { result: "refused", reason: "The bound terminal agent could not be validated." };
      }
      const currentOverlay: TerminalOverlayState = session.state.terminalOverlay;
      if (currentOverlay === "closed") {
        await session.flushAgentMetadata();
        return { result: "not_open", reason: "No panel is currently open in the terminal." };
      }
      if (agent.agent_status === "blocked" || session.approvals.currentPendingDecision() !== null) {
        return {
          result: "refused",
          reason: "An approval prompt is open; use Allow or Deny instead of Close panel.",
        };
      }
      if (agent.agent_status === "working" || state.tracker.isActive || state.tracker.isUncertain) {
        return {
          result: "refused",
          reason: "The agent is currently working; wait for the turn to finish or use Stop.",
        };
      }
      if (agent.agent_status !== "idle" && agent.agent_status !== "done") {
        return {
          result: "refused",
          reason: "Agent status could not be confirmed as idle; close the panel in the terminal.",
        };
      }

      const settleMs = session.deps.closePanelSettleMs ?? DEFAULT_CLOSE_PANEL_SETTLE_MS;
      const outcome = await sendGuardedEscapeForOverlay(session, agent, generation, { settleMs });
      if (outcome.kind === "stale") {
        return { result: "refused", reason: "The conversation changed while closing the panel." };
      }
      if (outcome.kind === "refused") {
        const reason =
          outcome.code === "process_changed"
            ? CLOSE_PANEL_PROCESS_CHANGED_REASON
            : outcome.message.endsWith(".")
              ? outcome.message
              : `${outcome.message}.`;
        return { result: "refused", reason };
      }
      if (outcome.kind === "send_uncertain") {
        return { result: "unknown", reason: outcome.message };
      }
      if (outcome.observed === "closed") {
        applyTerminalOverlayState(session, "closed");
        await session.flushAgentMetadata();
        return { result: "closed" };
      }
      if (outcome.observed === "open") {
        applyTerminalOverlayState(session, "open");
        await session.flushAgentMetadata();
        return { result: "still_open", reason: CLOSE_PANEL_STILL_OPEN_REASON };
      }
      // Unreadable screen (or adapter without overlay inspection): stay "unknown", never "closed".
      applyTerminalOverlayState(session, "unknown");
      await session.flushAgentMetadata();
      return { result: "unknown", reason: CLOSE_PANEL_UNKNOWN_SCREEN_REASON };
    } finally {
      state.admitting = false;
    }
  });
}
