import { remoteHostOf } from "../shared/remote.js";
import type { GoalDetail, GoalStatus } from "../shared/goal.js";
import type { MuxHarnessSession } from "./session.js";

const NOTICE_ID = "goal-still-active";

/**
 * The goal of one chat: the status mirrored to the composer pill, the detail behind it and the notice after a Stop.
 * The condition and reason are chat content, so nothing here logs or mirrors them.
 */
export class GoalMode {
  private stopping = false;
  private mirrored: GoalStatus | null = null;

  constructor(private readonly session: MuxHarnessSession, private readonly mirror: () => void) {}

  private get goal() {
    const { adapter, state } = this.session;
    const remote = remoteHostOf(state.paneId ?? "") !== null || remoteHostOf(state.binding.terminalId) !== null;
    return adapter.goal && state.outcome === "active" && !remote ? (state.snapshot?.goal ?? null) : null;
  }

  /** `agent.metadata.mux.goalStatus`: absent for an agent without goal support. */
  get metadata(): { goalStatus?: GoalStatus | null } {
    if (!this.session.adapter.goal) return {};
    // Whoever syncs the metadata writes this value, so remember it: `sync` must see it change from here.
    this.mirrored = this.goal?.status ?? null;
    return { goalStatus: this.mirrored };
  }

  /** After a new transcript snapshot, or once the chat became read-only. */
  sync(): void {
    const status = this.goal?.status ?? null;
    if (status === this.mirrored) return;
    this.mirrored = status;
    this.mirror();
  }

  /** Runs a Stop from Paseo, remembering it for the turn that is running or being delivered. */
  stop(interrupt: () => Promise<void>): Promise<void> {
    const { state } = this.session;
    if (state.tracker.activeTurn !== null || state.admitting) this.stopping = true;
    return interrupt().finally(() => {
      // A Stop that was refused, or found no turn to stop, must not speak for a later turn.
      if (!state.tracker.isInterrupted || state.tracker.activeTurn === null) this.stopping = false;
    });
  }

  onTurn(turn: "started" | "completed" | "failed" | "canceled"): void {
    if (turn === "started") return;
    // Not only "canceled": herdr-core can report the stopped agent idle before the interrupt call returns.
    const stopped = this.stopping && (turn === "canceled" || turn === "completed");
    this.stopping = false;
    if (!stopped || !this.session.adapter.goal?.staysActiveAfterStop || this.goal?.status !== "active") return;
    // Paseo keeps this line in the history and ignores a dismissal, so it is worded to stay true.
    this.session.emit({ type: "session.notice", sessionId: this.session.sessionId, notice: {
      id: NOTICE_ID, severity: "info", title: "Stopped, but the goal is still active",
      description: `While a goal is set, the next message makes ${this.session.adapter.label} continue towards it. Clear goal, or ${this.session.adapter.goal.clearCommand}, ends it.`,
    } });
  }

  /** `mux.goal.get`: null when there is no goal to show. */
  detail(): GoalDetail | null {
    const goal = this.goal;
    const support = this.session.adapter.goal;
    if (!goal || !support) return null;
    const { state, approvals } = this.session;
    const unavailable = !state.connected
      ? "This chat is not connected to its terminal."
      : approvals.hasOpenCards()
        ? "A question or approval is waiting."
        : state.terminalOverlay !== "closed"
          ? "A panel may be open in the terminal."
          : undefined;
    return { ...goal, clearCommand: support.clearCommand, ...(unavailable ? { unavailable } : {}) };
  }
}
