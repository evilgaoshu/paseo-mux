import type { BackendRequestFn } from "./backend/pane-backend.js";
import {
  PaneInterruptResultSchema,
  PaneProcessInfoResultSchema,
} from "./backend/protocol.js";
import {
  BackendError,
  DEFINITE_PRE_WRITE_ERRORS,
  InputValidationFreezeError,
  isPreWriteBackendError,
} from "./backend/types.js";
import { createLogger, extractErrorCode } from "./log.js";
import { isPlainShellForeground } from "./shell.js";
import { closeTerminalOverlayOnStop } from "./close-panel.js";
import type { MuxHarnessSession } from "./session.js";

const log = createLogger("prompt");

/**
 * Bounded observation window (ms) after sending interrupt keys on backends without `nativeInterrupt`
 * (aligned with the 3 s native interrupt watch). Emits `still_working` warning if the turn stays active;
 * never auto-resends keys.
 */
export const DEFAULT_FALLBACK_INTERRUPT_CONFIRM_MS = 3_000;
export const DEFAULT_FALLBACK_INTERRUPT_POLL_MS = 500;
/** Bounded budget (ms) for an optional read-only adapter hint when Stop leaves the agent still working. */
export const DEFAULT_STILL_WORKING_HINT_TIMEOUT_MS = 1_500;
/** Bounded suppression window (ms) after a hook interrupt write (`interrupted` or `uncertain`) on the same turn. */
export const DEFAULT_HOOK_INTERRUPT_SUPPRESS_MS = 15_000;

function defaultStillWorkingDescription(keyLabel: string): string {
  return `Sent ${keyLabel}, but the agent is still working; check the attached terminal.`;
}

export class PromptInterruptController {
  private interruptWatchTimer: ReturnType<typeof setTimeout> | null = null;
  private interruptWatchSeq = 0;
  /** Reference counts of in-flight `interrupt()` calls per active turn id. */
  private readonly stoppingTurns = new Map<string, number>();
  /** Count of `interrupt()` calls waiting on an in-flight prompt delivery before arming a turn stop. */
  private awaitingInFlightStops = 0;
  /** Every `interrupt()` waiting on a delivery, armed or not: a delivery must not send again under any of them. */
  private stopsWaitingOnDelivery = 0;
  /** Turn-scoped latch armed after a hook interrupt write (`interrupted` or `uncertain`) so repeat Stop sends no keys. */
  private hookInterruptLatch: {
    readonly turnId: string;
    readonly outcome: "interrupted" | "uncertain";
    readonly untilMs: number;
  } | null = null;

  constructor(private readonly session: MuxHarnessSession) {}

  /**
   * `request` for one delivery: a backend that sends a prompt again after a refusal that typed nothing is told not
   * to once Stop was pressed, or the chat closed, turned read-only, disconnected or moved to another conversation.
   */
  gateResend(request: BackendRequestFn, generation: number): BackendRequestFn {
    const mayResend = () =>
      this.stopsWaitingOnDelivery === 0 &&
      // A freeze or a close fails `current`; a lost backend only clears `connected`.
      this.session.current(generation) &&
      this.session.state.connected;
    return (method, params, options) =>
      request(method, params, method === "agent.prompt" ? { ...options, mayResend } : options);
  }

  /** True while an `interrupt()` call is actively in flight for `turnId`. */
  isStoppingTurn(turnId: string | null): boolean {
    return turnId !== null && (this.stoppingTurns.get(turnId) ?? 0) > 0;
  }

  /** True while an `interrupt()` call is waiting on an in-flight prompt delivery to settle. */
  get isAwaitingInFlightStop(): boolean {
    return this.awaitingInFlightStops > 0;
  }

  /** Stop any active confirmation watch and clear in-flight stop markers on session close. */
  close(): void {
    this.cancelWatch();
    this.stoppingTurns.clear();
    this.awaitingInFlightStops = 0;
    this.hookInterruptLatch = null;
  }

  /** Return the active hook-interrupt latch if it still matches the current turn and bounded time window. */
  private activeHookInterruptLatch(): { readonly outcome: "interrupted" | "uncertain" } | null {
    const latch = this.hookInterruptLatch;
    if (!latch) return null;
    if (this.session.state.tracker.activeTurn !== latch.turnId || this.session.now() >= latch.untilMs) {
      this.hookInterruptLatch = null;
      return null;
    }
    return latch;
  }

  /** Stop any active post-interrupt confirmation watch without clearing prompt idempotency records. */
  cancelWatch(): void {
    this.interruptWatchSeq++;
    if (this.interruptWatchTimer !== null) {
      clearTimeout(this.interruptWatchTimer);
      this.interruptWatchTimer = null;
    }
  }

  /**
   * Ask the adapter (read-only, bounded timeout) for a more specific `still_working` hint,
   * falling back to the standard message on absence, empty result, timeout, or error.
   */
  private async resolveStillWorkingDescription(paneId: string | null, keyLabel: string): Promise<string> {
    const fallback = defaultStillWorkingDescription(keyLabel);
    const describe = this.session.adapter.describeInterruptStillWorking;
    if (!describe || !paneId || this.session.isAborted) return fallback;

    const controller = new AbortController();
    const onSessionAbort = () => controller.abort();
    if (this.session.signal.aborted) {
      controller.abort();
    } else {
      this.session.signal.addEventListener("abort", onSessionAbort, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await new Promise<string | null | undefined>((resolve) => {
        let settled = false;
        const finish = (value: string | null | undefined) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        timer = setTimeout(() => {
          controller.abort();
          finish(undefined);
        }, DEFAULT_STILL_WORKING_HINT_TIMEOUT_MS);
        timer.unref?.();
        Promise.resolve()
          .then(() =>
            describe({
              paneId,
              keyLabel,
              snapshot: this.session.state.snapshot,
              request: this.session.deps.request,
              signal: controller.signal,
            }),
          )
          .then(
            (text) => finish(text),
            () => finish(undefined),
          );
      });
      const trimmed = typeof result === "string" ? result.trim() : "";
      return trimmed.length > 0 ? trimmed : fallback;
    } catch {
      return fallback;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.session.signal.removeEventListener("abort", onSessionAbort);
    }
  }

  /**
   * Observe a non-`nativeInterrupt` Stop for a bounded window without ever resending keys.
   * Reconciles live state until either the turn ends (`!active()`) or the window expires —
   * emitting the same `still_working` warning as native interrupt if the agent is still working/blocked.
   */
  private watchFallbackInterrupt(generation: number, turnId: string, keyLabel: string): void {
    this.cancelWatch();
    const session = this.session;
    const state = session.state;
    const seq = this.interruptWatchSeq;
    const confirmMs = Math.max(0, session.deps.interruptConfirmMs ?? DEFAULT_FALLBACK_INTERRUPT_CONFIRM_MS);
    const pollMs = Math.max(10, session.deps.interruptPollMs ?? DEFAULT_FALLBACK_INTERRUPT_POLL_MS);
    const maxPolls = Math.max(1, Math.ceil(confirmMs / pollMs) + 2);
    const startedAt = session.now();
    let polls = 0;

    const active = (): boolean =>
      this.interruptWatchSeq === seq &&
      session.current(generation) &&
      state.outcome === "active" &&
      state.connected &&
      state.tracker.activeTurn === turnId &&
      (state.tracker.isActive || state.tracker.isUncertain);

    const scheduleNext = (): void => {
      if (!active()) return;
      const remaining = confirmMs - (session.now() - startedAt);
      const delay = remaining <= 0 ? 0 : Math.min(pollMs, remaining);
      const timer = setTimeout(() => {
        if (this.interruptWatchTimer === timer) this.interruptWatchTimer = null;
        void tick();
      }, delay);
      timer.unref?.();
      this.interruptWatchTimer = timer;
    };

    const tick = async (): Promise<void> => {
      if (!active()) return;
      polls++;
      try {
        await session.live.reconcile();
      } catch (err) {
        log.debug("interrupt_watch_reconcile_failed", {
          paneId: state.paneId ?? undefined,
          terminalId: state.binding.terminalId || undefined,
          adapter: session.adapter.id,
          turnId,
          backendErrorCode: extractErrorCode(err),
        });
        return;
      }
      if (!active()) return;
      const elapsed = session.now() - startedAt;
      if (elapsed >= confirmMs) {
        if (state.status === "working" || state.status === "blocked") {
          const description = await this.resolveStillWorkingDescription(state.paneId, keyLabel);
          if (!active() || (state.status !== "working" && state.status !== "blocked")) return;
          log.warn("interrupt_still_working", {
            paneId: state.paneId ?? undefined,
            terminalId: state.binding.terminalId || undefined,
            adapter: session.adapter.id,
            turnId,
            status: state.status,
            mode: "fallback",
          });
          session.emit({
            type: "session.notice",
            sessionId: session.sessionId,
            notice: {
              id: "interrupt-pending",
              severity: "warning",
              title: "Interrupt has not ended the turn",
              description,
            },
          });
          state.tracker.interruptRequested({ noticed: true });
        }
        return;
      }
      if (polls >= maxPolls) return;
      scheduleNext();
    };

    scheduleNext();
  }

  async interrupt(requestId: string, inFlight: Promise<void> | null): Promise<void> {
    const session = this.session;
    const state = session.state;
    let completed = false;
    const done = () => {
      if (completed || session.isAborted) return;
      completed = true;
      session.emit({ type: "request.completed", requestId });
    };
    if (session.isAborted) return;
    let armedAwaiting = false;
    const clearAwaiting = () => {
      if (!armedAwaiting) return;
      armedAwaiting = false;
      this.awaitingInFlightStops = Math.max(0, this.awaitingInFlightStops - 1);
    };
    // A Stop pressed while the prompt is still being delivered applies to that turn once it starts;
    // a rejected delivery has no turn to stop, an uncertain one is handled below.
    if (inFlight) {
      if (state.outcome === "active" && state.connected && state.terminalOverlay === "closed") {
        armedAwaiting = true;
        this.awaitingInFlightStops += 1;
      }
      this.stopsWaitingOnDelivery += 1;
      await inFlight.catch(() => undefined);
      this.stopsWaitingOnDelivery -= 1;
    }
    if (session.isAborted) { clearAwaiting(); return; }
    const stoppable = () => state.tracker.isActive || state.tracker.isUncertain;
    const overlayOpen = () => state.terminalOverlay !== "closed";
    if (state.outcome !== "active" || !state.connected || (!stoppable() && !overlayOpen())) { clearAwaiting(); done(); return; }
    const generation = state.generation;
    let phase: "validate_agent" | "adapter_interrupt" | "native_interrupt" | "process_info" | "send_keys" = "validate_agent";
    let closingOverlay = false;
    let paneId = state.paneId ?? undefined;
    let armedTurnId: string | null = null;
    const armStopping = () => {
      if (armedTurnId !== null || !stoppable()) return;
      const turnId = state.tracker.activeTurn;
      if (turnId === null) return;
      armedTurnId = turnId;
      this.stoppingTurns.set(turnId, (this.stoppingTurns.get(turnId) ?? 0) + 1);
    };
    const clearStopping = () => {
      if (armedTurnId === null) return;
      const count = (this.stoppingTurns.get(armedTurnId) ?? 0) - 1;
      if (count > 0) this.stoppingTurns.set(armedTurnId, count);
      else this.stoppingTurns.delete(armedTurnId);
      armedTurnId = null;
    };
    if (!overlayOpen()) armStopping();
    clearAwaiting();
    try {
      const agent = await session.validateAgent();
      if (!session.current(generation) || !agent || !state.connected || (!stoppable() && !overlayOpen())) return;
      paneId = agent.pane_id;
      const hookInterrupt = await session.approvals.interruptPendingHook();
      if (!session.current(generation)) return;
      if (hookInterrupt.type === "interrupted" || hookInterrupt.type === "uncertain") {
        const turnId = state.tracker.activeTurn;
        if (turnId !== null) {
          this.hookInterruptLatch = {
            turnId,
            outcome: hookInterrupt.type,
            untilMs: session.now() + DEFAULT_HOOK_INTERRUPT_SUPPRESS_MS,
          };
        }
      }
      if (hookInterrupt.type === "interrupted") {
        state.tracker.interruptRequested();
        return;
      }
      if (hookInterrupt.type === "uncertain") {
        session.emit({
          type: "session.notice",
          sessionId: session.sessionId,
          notice: {
            id: "interrupt-failed",
            severity: "error",
            title: "Interrupt could not be confirmed",
            description: hookInterrupt.message,
          },
        });
        state.tracker.interruptRequested();
        return;
      }
      if (hookInterrupt.type === "pending") {
        session.emit({
          type: "session.notice",
          sessionId: session.sessionId,
          notice: {
            id: "interrupt-pending",
            severity: "warning",
            title: "Interrupt was not sent",
            description: hookInterrupt.message,
          },
        });
        return;
      }
      const latched = this.activeHookInterruptLatch();
      if (latched !== null) {
        session.emit({
          type: "session.notice",
          sessionId: session.sessionId,
          notice: {
            id: "interrupt-pending",
            severity: "warning",
            title: "Interrupt was not sent",
            description:
              latched.outcome === "uncertain"
                ? "A previous hook interrupt for this turn could not be confirmed; no interrupt key was sent. Check the terminal and try Stop again if needed."
                : "A hook interrupt was already sent for this turn; no interrupt key was sent. Check the terminal and try Stop again if needed.",
          },
        });
        return;
      }
      const canCloseOverlay =
        state.terminalOverlay !== "closed" &&
        agent.agent_status !== "blocked" &&
        session.approvals.currentPendingDecision() === null;
      if (canCloseOverlay) {
        closingOverlay = true;
        await closeTerminalOverlayOnStop(session, agent, generation, (nextPhase) => { phase = nextPhase; });
        return;
      }
      if (!stoppable()) return;
      armStopping();
      if (state.tracker.isUncertain && agent.agent_status !== "working" && agent.agent_status !== "blocked") {
        // Paseo never learned whether the prompt arrived, and the backend shows the pane idle: send no key (a bare ctrl+c
        // can exit some harnesses), never resubmit, and release the reservation so the next prompt is admitted.
        if (agent.agent_status === "idle" || agent.agent_status === "done") {
          if (state.tracker.cancelUncertain("Stopped. Paseo could not confirm delivery; nothing was resent.")) {
            state.pending = null;
            state.workingSeen = false;
          }
        }
        return;
      }
      let fallbackKeys: readonly string[] | undefined;
      if (session.adapter.interrupt) {
        const occupant = state.binding.occupant;
        if (!occupant) {
          session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
            id: "interrupt-unavailable", severity: "warning", title: "Stop is not available for this agent",
            description: "Paseo has not verified a running agent instance for this chat yet; nothing was sent. Stop it in the terminal.",
          } });
          return;
        }
        phase = "adapter_interrupt";
        const result = await session.adapter.interrupt({ pid: occupant.pid, ref: state.binding.sessionRef,
          instanceId: occupant.instanceId, agentKind: agent.agent ?? null }, session.signal);
        if (!session.current(generation)) return;
        if (result.type === "fallback") {
          fallbackKeys = result.keys;
        } else {
          if (result.type === "rejected" || result.type === "uncertain") {
            log.warn("interrupt_adapter_outcome", {
              paneId,
              terminalId: state.binding.terminalId || undefined,
              adapter: session.adapter.id,
              outcome: result.type,
            });
            session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
              id: "interrupt-failed", severity: "error",
              title: result.type === "rejected" ? "Interrupt could not be delivered" : "Interrupt could not be confirmed",
              description: result.message,
            } });
          }
          if (result.type === "stopped") {
            state.workingSeen = true;
          }
          // An uncertain Stop may have landed. In status mode "idle" ran nothing, so the turn's own end is not
          // relabelled; in transcript mode a natural end still wins in observeNativeTurnEnd, while arming the
          // interrupt lets early-abort / unanswered-tail settlement clear a turn whose idle arrived with no end row.
          if (result.type !== "rejected" && (result.type !== "idle" || state.tracker.evidenceMode === "transcript")) {
            state.tracker.interruptRequested();
          }
          if (result.type === "stopped" || result.type === "idle") {
            void session.live.reconcile();
          }
          return;
        }
      }
      const keys = fallbackKeys ?? session.adapter.interruptKeys;
      if (!keys.length) {
        session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
          id: "interrupt-unavailable", severity: "warning", title: "Stop is not available for this agent",
          description: "Paseo has no safe interrupt key for this agent; no key was sent. Stop it in the terminal.",
        } });
        return;
      }
      const expectedPid = state.binding.occupant?.pid ?? state.process?.foreground_process_group_id ?? undefined;
      if (session.deps.capabilities?.(agent.pane_id)?.nativeInterrupt) {
        let nativeSupported = true;
        let rawResult: unknown;
        phase = "native_interrupt";
        try {
          rawResult = await session.deps.request(
            "pane.interrupt",
            {
              pane_id: agent.pane_id,
              ...(typeof expectedPid === "number" && Number.isFinite(expectedPid) && expectedPid > 0
                ? { expected_pid: expectedPid }
                : {}),
            },
            { signal: session.signal },
          );
        } catch (error) {
          if (error instanceof BackendError && error.code === "unknown_method") {
            log.info("native_interrupt_downgraded", {
              paneId: agent.pane_id,
              terminalId: state.binding.terminalId || undefined,
              adapter: session.adapter.id,
              backendErrorCode: error.code,
            });
            nativeSupported = false;
          } else {
            throw error;
          }
        }
        if (!session.current(generation)) return;
        if (nativeSupported) {
          const parsed = PaneInterruptResultSchema.safeParse(rawResult);
          if (!parsed.success) {
            log.warn("native_interrupt_reply_invalid", {
              paneId: agent.pane_id,
              terminalId: state.binding.terminalId || undefined,
              adapter: session.adapter.id,
              reason: "schema_invalid",
            });
            session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
              id: "interrupt-failed", severity: "error", title: "Interrupt could not be confirmed",
              description: "The backend interrupt response could not be confirmed; check the attached terminal.",
            } });
            state.tracker.interruptRequested();
          } else if (parsed.data.outcome === "still_working") {
            const keyLabel = parsed.data.key || "interrupt";
            const description = await this.resolveStillWorkingDescription(agent.pane_id, keyLabel);
            if (!session.current(generation) || !stoppable()) return;
            log.warn("interrupt_still_working", {
              paneId: agent.pane_id,
              terminalId: state.binding.terminalId || undefined,
              adapter: session.adapter.id,
              mode: "native",
            });
            session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
              id: "interrupt-pending", severity: "warning", title: "Interrupt has not ended the turn",
              description,
            } });
            state.tracker.interruptRequested({ noticed: true });
          } else {
            if (parsed.data.outcome === "stopped") {
              state.workingSeen = true;
            }
            state.tracker.interruptRequested();
            if (parsed.data.outcome === "stopped" || parsed.data.outcome === "exited") {
              void session.live.reconcile();
            }
          }
          return;
        }
      }
      // Backends without `nativeInterrupt` (or an older backend returning `unknown_method`):
      // re-verify the live foreground process and occupant immediately before sending keys
      // (never cached), send interrupt keys ONCE (never auto-resend), and observe for a bounded window.
      phase = "process_info";
      const rawProc = await session.deps.request(
        "pane.process_info",
        { pane_id: agent.pane_id },
        { signal: session.signal },
      );
      if (!session.current(generation)) return;
      const parsedProc = PaneProcessInfoResultSchema.safeParse(rawProc);
      if (!parsedProc.success) {
        throw new BackendError("unavailable", "Could not verify the foreground process before sending interrupt");
      }
      const liveProc = parsedProc.data.process_info;
      if (liveProc.foreground_unknown) {
        throw new BackendError("unavailable", "Could not verify the foreground process before sending interrupt");
      }
      if (
        liveProc.pane_id !== agent.pane_id ||
        !liveProc.foreground_process_group_id ||
        (typeof expectedPid === "number" && Number.isFinite(expectedPid) && expectedPid > 0 &&
          liveProc.foreground_process_group_id !== expectedPid) ||
        isPlainShellForeground(liveProc) ||
        !session.adapter.isOccupant(liveProc)
      ) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
      phase = "send_keys";
      await session.deps.request(
        "pane.send_keys",
        {
          pane_id: agent.pane_id,
          keys: [...keys],
          check_writable: true,
          expected_pid: liveProc.foreground_process_group_id,
        },
        { signal: session.signal },
      );
      if (!session.current(generation)) return;
      state.tracker.interruptRequested();
      const interruptedTurnId = state.tracker.activeTurn;
      if (interruptedTurnId) {
        this.watchFallbackInterrupt(generation, interruptedTurnId, keys.join("+") || "interrupt");
      }
    } catch (error) {
      if (session.isAborted) return;
      log.warn("interrupt_failed", {
        paneId,
        terminalId: state.binding.terminalId || undefined,
        adapter: session.adapter.id,
        phase,
        backendErrorCode: extractErrorCode(error),
        ...(error instanceof InputValidationFreezeError ? { reason: error.reason } : {}),
      });
      if (error instanceof InputValidationFreezeError && session.current(generation) && state.outcome === "active") {
        session.freeze(error.title, error.message);
      }
      const mayHaveWritten =
        (phase === "send_keys" || phase === "native_interrupt") &&
        !(
          error instanceof BackendError &&
          (isPreWriteBackendError(error) || DEFINITE_PRE_WRITE_ERRORS.has(error.code))
        );
      session.emit({ type: "session.notice", sessionId: session.sessionId, notice: {
        id: "interrupt-failed", severity: "error",
        title: mayHaveWritten ? "Interrupt could not be confirmed" : "Interrupt could not be delivered",
        description: error instanceof Error ? error.message : String(error),
      } });
      if (mayHaveWritten && !closingOverlay && session.current(generation)) {
        state.tracker.interruptRequested();
      }
    } finally {
      clearAwaiting();
      clearStopping();
      done();
    }
  }
}
