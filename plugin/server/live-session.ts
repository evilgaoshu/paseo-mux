import { InputValidationFreezeError, type BackendSubscription, type SubscriptionEventEnvelope } from "./backend/types.js";
import type { TranscriptSnapshot } from "./harness/types.js";
import { unreadableTranscriptNotice } from "./harness/transcript-unreadable.js";
import { recordSubmittedMessage } from "./binding.js";
import { diffTimeline, type TimelineEntry } from "./timeline.js";
import type { MuxHarnessSession } from "./session.js";
import { ForkWatcher } from "./forks.js";
import { findSubmittedRow, matchSubmittedText, userRowsSince, type RecordedUserRow, type SubmittedPrompt } from "./submitted-prompt.js";
import { createLogger, extractErrorCode } from "./log.js";
import { observability } from "./observability.js";

const log = createLogger("session");
const transcriptLog = createLogger("transcript");

/**
 * Minimum gap between notification-driven reconciles. A burst collapses into one trailing refresh, so a fast-output
 * pane cannot outrun validation plus transcript reads; the first notification after a quiet spell still runs at once.
 */
const NOTIFY_MIN_INTERVAL_MS = 250;

/** Fallback reconcile interval when healthy-connected and event streams/file watchers are quiet. */
export const RECONCILE_FALLBACK_INTERVAL_MS = 30_000;

/** Retry reconcile interval while disconnected from the backend. */
export const RECONCILE_DISCONNECTED_INTERVAL_MS = 10_000;

const DEFAULT_TRANSCRIPT_IDLE_SETTLE_MS = 3000;
/**
 * Grace window after the session becomes cleanly idle (`!activeTurn && status in ["idle", "done"]`) before
 * unmatched `pendingSteers` are dropped. Preserves correlation when a queued steer drains right at a turn boundary.
 */
export const PENDING_STEER_IDLE_EXPIRE_MS = 5_000;

/**
 * Passive quota caches (e.g. Claude's statusLine file) change independently of this chat's transcript — after the
 * transcript write that ended a turn, or when another chat spends quota — so an unchanged snapshot still re-reads
 * quota at this cadence instead of never.
 */
export const IDLE_QUOTA_REFRESH_MS = 60_000;

/** Scheduling only: binding, turn, connectivity and transcript state live in SessionState. */
export class LiveSession {
  private running = false;
  /** At most one outstanding final screen; retries require a fresh read and never replay partial output. */
  private screenTurn: string | null = null;
  /** Pane-bound session whose initial screen was deferred until first validation; emit once when fresh. */
  private needsInitialScreen = false;

  observeTurn(turnId: string, state: string): void {
    if (state === "started") {
      this.screenTurn = null;
      for (const steer of this.session.state.pendingSteers) steer.idleSince = null;
      clearTimeout(this.pendingSteerExpireTimer);
      this.pendingSteerExpireTimer = undefined;
      this.scheduleConnectivityNotice();
    } else if (state === "completed" || state === "failed" || state === "canceled") {
      this.screenTurn = turnId;
      if (this.connectivityNoticeTimer) this.scheduleConnectivityNotice();
      this.reconcilePendingSteerExpiry();
    }
  }

  private timer: NodeJS.Timeout | undefined;
  private readerUnsubscribe: (() => void) | null = null;
  private streamController: AbortController | null = null;
  private streamEpoch = 0;
  private queue: Promise<void> = Promise.resolve();
  /** The one reconcile that is queued behind the running work and has not started yet. */
  private queuedReconcile: Promise<void> | null = null;
  private notifyTimer: NodeJS.Timeout | undefined;
  private lastNotifyAt = 0;
  /** Status-evidence mode: one reconcile timer armed for the tracker's next deadline. */
  private deadlineTimer: NodeJS.Timeout | undefined;
  /** Timer driving disconnect warning notices and in-flight turn give-up deadlines. */
  private connectivityNoticeTimer: NodeJS.Timeout | undefined;
  /** Transcript-mode idle-settle safety valve: prevents an active turn from spinning forever if the backend is idle/done without a trailing text turn-end. */
  private transcriptIdleSince: number | null = null;
  private transcriptSettleTimer: NodeJS.Timeout | undefined;
  private pendingSteerExpireTimer: NodeJS.Timeout | undefined;
  private activeCompletionBaseline: number | null = null;
  /** Last snapshot reference passed to `session.onSnapshot()` during this live run. */
  private lastTelemetrySnapshot: TranscriptSnapshot | null = null;
  private lastTelemetryAt = 0;
  private readonly forks: ForkWatcher;

  constructor(private readonly session: MuxHarnessSession) {
    this.forks = new ForkWatcher(session);
    // The session constructs the tracker before it is wired here; pin the adapter's evidence mode onto it.
    if (session.adapter.turnEvidence === "status") session.state.tracker.adoptEvidenceMode("status");
  }
  /** True while the tracker is running in status/process evidence mode rather than transcript evidence mode. */
  private get statusEvidence(): boolean {
    return this.session.state.tracker.evidenceMode !== "transcript";
  }
  private armFallbackTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.running || this.session.isAborted) return;
    const delayMs = this.session.state.connected
      ? RECONCILE_FALLBACK_INTERVAL_MS
      : RECONCILE_DISCONNECTED_INTERVAL_MS;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.running || this.session.isAborted) return;
      this.armFallbackTimer();
      void this.reconcile();
    }, delayMs);
  }
  start(options?: { initialDisconnectReason?: string; initialDisconnectReasonCode?: string }): void {
    if (this.running || this.session.isAborted) return;
    this.running = true;
    this.readerUnsubscribe = this.session.state.reader?.subscribe(() => { this.notify(); }) ?? null;
    this.subscribePane();
    this.armFallbackTimer();
    this.forks.start();
    if (!this.session.state.connected) {
      if (options?.initialDisconnectReasonCode) {
        const terminalId = this.session.state.binding.terminalId || "unknown";
        const paneId = this.session.state.paneId ?? terminalId;
        const reasonCode = options.initialDisconnectReasonCode;
        log.warn(
          "session_disconnected",
          {
            paneId,
            terminalId,
            adapter: this.session.adapter.id,
            reasonCode,
          },
          { key: `session_disconnected:${terminalId}:${reasonCode}` },
        );
      }
      observability.recordTransientDisconnect();
      this.session.state.tracker.observeConnectivityLost(options?.initialDisconnectReason);
      this.scheduleConnectivityNotice();
      return;
    }
    void this.reconcile();
  }
  stop(): void {
    this.running = false;
    this.needsInitialScreen = false;
    this.streamEpoch++;
    this.streamController?.abort();
    this.streamController = null;
    this.readerUnsubscribe?.();
    this.readerUnsubscribe = null;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.notifyTimer);
    this.notifyTimer = undefined;
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    clearTimeout(this.connectivityNoticeTimer);
    this.connectivityNoticeTimer = undefined;
    clearTimeout(this.transcriptSettleTimer);
    this.transcriptSettleTimer = undefined;
    clearTimeout(this.pendingSteerExpireTimer);
    this.pendingSteerExpireTimer = undefined;
    this.transcriptIdleSince = null;
    this.activeCompletionBaseline = null;
    this.lastTelemetrySnapshot = null;
    this.lastTelemetryAt = 0;
    clearTimeout(this.earlyAbortTimer);
    this.forks.stop();
  }
  paneChanged(): void { if (this.running) this.subscribePane(); }

  private subscribePane(): void {
    const session = this.session;
    const paneId = session.state.paneId;
    if (!paneId) return;
    this.streamController?.abort();
    const controller = new AbortController();
    this.streamController = controller;
    const epoch = ++this.streamEpoch;
    const abort = () => controller.abort();
    session.signal.addEventListener("abort", abort, { once: true });
    void (async () => {
      let handle: BackendSubscription | null = null;
      try {
        handle = await session.deps.subscribe([
          { type: "pane.agent_status_changed", pane_id: paneId },
          // Lifecycle events stay unscoped at the hub: a terminal can reappear under a new pane id (backend restart,
          // renumbering), and only shouldHandlePaneEvent can match it by terminal identity. It drops foreign panes.
          { type: "pane.updated" },
          { type: "pane.moved" },
          { type: "pane.agent_detected" },
        ], { signal: controller.signal });
        if (controller.signal.aborted || epoch !== this.streamEpoch) return;
        for await (const event of handle) {
          if (controller.signal.aborted || epoch !== this.streamEpoch) return;
          await this.onEvent(event, paneId);
        }
      } catch (error) {
        if (!controller.signal.aborted && epoch === this.streamEpoch) {
          this.disconnected(
            error instanceof Error ? error.message : String(error),
            extractErrorCode(error),
          );
        }
      } finally {
        handle?.close();
        session.signal.removeEventListener("abort", abort);
      }
    })();
  }

  /** Arm (or clear) the connectivity timer from the tracker's next disconnect deadline (notice or turn give-up). */
  scheduleConnectivityNotice(): void {
    clearTimeout(this.connectivityNoticeTimer);
    this.connectivityNoticeTimer = undefined;
    if (!this.running || this.session.isAborted || this.session.state.outcome !== "active") return;
    const deadline = this.session.state.tracker.nextConnectivityNoticeDeadline;
    if (deadline === null) return;
    const wait = Math.max(deadline - Date.now(), 0);
    this.connectivityNoticeTimer = setTimeout(() => {
      this.connectivityNoticeTimer = undefined;
      if (!this.running || this.session.isAborted || this.session.state.outcome !== "active") return;
      this.session.state.tracker.tickConnectivity();
      this.scheduleConnectivityNotice();
    }, wait);
    this.connectivityNoticeTimer.unref?.();
  }

  /** Record a transient disconnect from validation (e.g. repeated pane move) without freezing. */
  noteDisconnected(reason?: string, reasonCode = "unknown_error"): void {
    this.disconnected(reason, reasonCode);
  }

  private disconnected(reason?: string, reasonCode = "unknown_error"): void {
    if (this.session.isAborted || this.session.state.outcome !== "active") return;
    const wasConnected = this.session.state.connected;
    this.session.state.connected = false;
    const terminalId = this.session.state.binding.terminalId || "unknown";
    const paneId = this.session.state.paneId ?? terminalId;
    log.warn(
      "session_disconnected",
      {
        paneId,
        terminalId,
        adapter: this.session.adapter.id,
        reasonCode,
      },
      { key: `session_disconnected:${terminalId}:${reasonCode}` },
    );
    if (wasConnected) {
      observability.recordTransientDisconnect();
    }
    this.session.state.tracker.observeConnectivityLost(reason);
    this.scheduleConnectivityNotice();
    if (wasConnected && this.running) this.armFallbackTimer();
  }

  private async onEvent(event: SubscriptionEventEnvelope, subscribedPane: string): Promise<void> {
    if (event.event === "observer.disconnected" || event.eventsLost || event.event === "events_lost") {
      const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : undefined;
      const isEventsLost = Boolean(event.eventsLost || event.event === "events_lost");
      const reason = typeof data?.reason === "string"
        ? data.reason
        : isEventsLost
          ? "event stream fell behind"
          : undefined;
      const reasonCode = isEventsLost ? "events_lost" : "observer_disconnected";
      this.disconnected(reason, reasonCode);
      return;
    }
    // Even a valid socket acknowledgement is not a validated native session. A resync marker means notifications were
    // dropped locally (see the client's queue bounds): one fresh snapshot recovers whatever they carried.
    if (event.event === "observer.connected" || event.event === "observer.resync") {
      await this.reconcile();
      return;
    }
    if (!this.shouldHandlePaneEvent(event, subscribedPane)) return;
    // Lifecycle events are deliberately re-resolved by terminal identity. Never
    // mutate our native ref from a global event for another pane.
    this.notify();
  }

  /**
   * Drop pane lifecycle events that explicitly belong to another pane/terminal so one noisy pane cannot wake every
   * open session on the same backend. Events without any pane or terminal id (e.g. a bare `pane.moved`) still trigger
   * a full re-resolve defensively.
   */
  private shouldHandlePaneEvent(event: SubscriptionEventEnvelope, subscribedPane: string): boolean {
    const data = event.data && typeof event.data === "object"
      ? (event.data as Record<string, unknown>)
      : undefined;
    const ownPaneId = this.session.state.paneId;
    if (event.event === "pane.agent_status_changed" || event.event === "pane_agent_status_changed") {
      const paneId = typeof data?.pane_id === "string" ? data.pane_id : subscribedPane;
      return paneId === ownPaneId;
    }
    const paneObj = data?.pane && typeof data.pane === "object"
      ? (data.pane as Record<string, unknown>)
      : undefined;
    const paneIds: string[] = [];
    for (const candidate of [data?.pane_id, paneObj?.pane_id, data?.old_pane_id, data?.previous_pane_id]) {
      if (typeof candidate === "string" && candidate.length > 0) paneIds.push(candidate);
    }
    const terminalIds: string[] = [];
    for (const candidate of [data?.terminal_id, paneObj?.terminal_id]) {
      if (typeof candidate === "string" && candidate.length > 0) terminalIds.push(candidate);
    }
    const ownTerminalId = this.session.state.binding.terminalId;
    if (ownTerminalId && terminalIds.includes(ownTerminalId)) return true;
    if (paneIds.length > 0) return ownPaneId !== null && paneIds.includes(ownPaneId);
    if (terminalIds.length > 0) return false;
    return true;
  }

  private serialize(work: () => Promise<void>): Promise<void> {
    const next = this.queue.catch(() => {}).then(work);
    this.queue = next;
    return next;
  }
  readTranscript(): Promise<void> { return this.serialize(() => this.doReadTranscript()); }

  /** Ask for a refresh without waiting for it; bursts are spaced by NOTIFY_MIN_INTERVAL_MS. */
  private notify(): void {
    if (!this.running || this.notifyTimer) return;
    const now = Date.now();
    const wait = Math.min(NOTIFY_MIN_INTERVAL_MS, this.lastNotifyAt + NOTIFY_MIN_INTERVAL_MS - now);
    const run = () => {
      this.notifyTimer = undefined;
      if (!this.running) return;
      this.lastNotifyAt = Date.now();
      void this.reconcile();
    };
    if (wait <= 0) run();
    else this.notifyTimer = setTimeout(run, wait);
  }

  /**
   * At most one reconcile waits behind the running work. It reads the state when it starts, so a caller that joins it
   * observes state at least as new as its own call: the latest state wins and a burst never grows the queue.
   */
  reconcile(): Promise<void> {
    if (this.queuedReconcile) return this.queuedReconcile;
    const next = this.serialize(async () => {
      this.queuedReconcile = null;
      const session = this.session;
      if (session.isAborted || session.state.outcome !== "active") return;
      const generation = session.state.generation;
      const wasConnected = session.state.connected;
      try {
        const agent = await session.validateAgent();
        if (!agent || !session.current(generation)) return;
        const state = session.state;
        if (this.statusEvidence) {
          // Status evidence: the tracker owns turn starts and ends from the backend's counters alone; the transcript
          // echo bookkeeping (turn baseline, staleWorking, workingSeen) below is transcript-mode machinery.
          state.tracker.observeStatusEvidence({ status: agent.agent_status, stateChangeSeq: agent.state_change_seq, completionSeq: agent.completion_seq ?? null });
        } else {
          if (!state.tracker.activeTurn && (agent.agent_status === "working" || agent.agent_status === "blocked")) {
            state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? null;
          }
          const working = agent.agent_status === "working";
          const echo = state.staleWorking;
          const wasActive = state.tracker.isActive;
          if (!state.tracker.activeTurn && echo && working && state.snapshot?.lastTurnEndId === echo.endId) {
            // Late `working` for a turn the transcript already ended: no news, so no phantom turn.
            echo.echoed = true;
            state.tracker.observeStatus("idle");
          } else {
            if (echo?.echoed && !working) state.staleWorking = null;
            state.tracker.observeStatus(agent.agent_status);
            if (state.tracker.activeTurn && (working || agent.agent_status === "blocked")) state.workingSeen = true;
          }
          if (!wasActive && state.tracker.isActive) {
            this.activeCompletionBaseline = agent.completion_seq ?? null;
          }
          if (!state.tracker.isActive || working || agent.agent_status === "blocked") {
            this.clearTranscriptSettle();
            if (!state.tracker.isActive) this.activeCompletionBaseline = null;
          }
        }
        session.approvals.observeStatus(agent.agent_status);
        await this.attachDeferredReader(generation);
        if (!session.current(generation) || state.outcome !== "active") return;
        await this.doReadTranscript();
        if (!session.current(generation) || state.outcome !== "active") return;
        // Transcript-mode idle-settle safety valve: if the backend is idle/done after observed work (or completion_seq
        // advanced) and the transcript ended on a tool/GENERIC entry without a fresh lastTurnEndId, settle cleanly
        // after `transcriptIdleSettleMs` instead of spinning forever.
        if (!this.statusEvidence) {
          this.checkTranscriptIdleSettle(agent.completion_seq ?? null);
        }
        this.reconcilePendingSteerExpiry();
        // Deferred until after doReadTranscript so a lazy-ref Turn 1 that settles in the same tick as its transcript
        // arrival can still correlate `state.binding.submittedMessages[user.id] = pending.clientMessageId`.
        if (this.statusEvidence && state.pending && !state.tracker.activeTurn) state.pending = null;
        // Once a lazy-ref adapter has attached its transcript reader and no turn is in flight, graduate to its native evidence mode.
        if (session.lazySessionRef && state.reader && !state.tracker.activeTurn &&
            state.tracker.evidenceMode !== session.adapter.turnEvidence) {
          state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? null;
          state.tracker.setEvidenceMode(session.adapter.turnEvidence);
        }
        state.connected = true;
        if (!wasConnected) {
          const terminalId = state.binding.terminalId || "unknown";
          log.info("session_reconnected", {
            paneId: state.paneId ?? terminalId,
            terminalId,
            adapter: session.adapter.id,
          });
          if (this.running) this.armFallbackTimer();
        }
        clearTimeout(this.connectivityNoticeTimer);
        this.connectivityNoticeTimer = undefined;
        state.tracker.observeConnectivityRestored();
        if (!wasConnected) session.approvals.connectivityRestored();
        // Early abort is a transcript-evidence heuristic; in status mode the tracker's own end rules apply.
        if (this.statusEvidence) this.armDeadline();
        else this.checkEarlyAbort(generation);
        await session.completeInitialValidation(generation);
      } catch (error) {
        if (session.current(generation) && session.state.outcome === "active") {
          if (error instanceof InputValidationFreezeError) {
            session.freeze(error.title, error.message, { reason: error.reason });
          } else {
            this.disconnected(
              error instanceof Error ? error.message : String(error),
              extractErrorCode(error),
            );
          }
        }
      }
    });
    this.queuedReconcile = next;
    return next;
  }

  private clearTranscriptSettle(): void {
    this.transcriptIdleSince = null;
    clearTimeout(this.transcriptSettleTimer);
    this.transcriptSettleTimer = undefined;
  }

  private checkTranscriptIdleSettle(completionSeq: number | null): void {
    const state = this.session.state;
    if (!state.tracker.isActive || (state.status !== "idle" && state.status !== "done")) {
      this.clearTranscriptSettle();
      if (!state.tracker.isActive) this.activeCompletionBaseline = null;
      return;
    }
    const completionAdvanced =
      completionSeq !== null &&
      this.activeCompletionBaseline !== null &&
      completionSeq > this.activeCompletionBaseline;
    if (!state.workingSeen && !completionAdvanced) {
      this.clearTranscriptSettle();
      return;
    }
    const now = Date.now();
    this.transcriptIdleSince ??= now;
    const settleMs = this.session.deps.transcriptIdleSettleMs ?? DEFAULT_TRANSCRIPT_IDLE_SETTLE_MS;
    const remaining = settleMs - (now - this.transcriptIdleSince);
    if (remaining <= 0) {
      state.tracker.observeNativeTurnEnd("completed");
      state.workingSeen = false;
      state.pending = null;
      state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? state.turnBaselineEndId;
      this.activeCompletionBaseline = null;
      this.clearTranscriptSettle();
      return;
    }
    if (this.running && !this.transcriptSettleTimer) {
      this.transcriptSettleTimer = setTimeout(() => {
        this.transcriptSettleTimer = undefined;
        void this.reconcile();
      }, remaining);
    }
  }

  private earlyAbortTimer: NodeJS.Timeout | undefined;

  /**
   * Status-evidence mode: arm one reconcile timer for the tracker's next deadline (an idle-settle or
   * uncertain-settle boundary), so the deciding observation happens on the boundary instead of waiting for
   * the poll interval. Re-armed on every reconcile; cleared in stop().
   */
  private armDeadline(): void {
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = undefined;
    }
    if (!this.running) return;
    const deadline = this.session.state.tracker.nextDeadline;
    if (deadline === null) return;
    this.deadlineTimer = setTimeout(() => {
      this.deadlineTimer = undefined;
      void this.reconcile();
    }, Math.max(deadline - Date.now(), 0));
  }

  /**
   * A Stop that lands before the harness records the prompt leaves no transcript trace, so only the backend's idle status plus
   * the missing user entry can end the turn (see TurnTracker.observeEarlyAbort).
   */
  private checkEarlyAbort(generation: number): void {
    const session = this.session;
    const state = session.state;
    clearTimeout(this.earlyAbortTimer);
    const pending = state.pending;
    if (!pending || !state.tracker.isActive) return;
    const entryMissing = !state.snapshot?.items.some((item) => item.type === "user_message" && !pending.previousUserIds.has(item.id));
    const label = session.adapter.label;
    const verdict = state.tracker.observeEarlyAbort({ status: state.status, entryMissing },
      `Stopped before ${label} started this turn; nothing was sent to the model.`);
    if (verdict === "watching" && this.running) {
      this.earlyAbortTimer = setTimeout(() => { void this.reconcile(); }, 1100);
    } else if (verdict === "canceled") {
      state.pending = null;
      state.workingSeen = false;
      state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? null;
      // A late backend `working` for the aborted turn must not open a phantom turn that can never end.
      state.staleWorking = { endId: state.snapshot?.lastTurnEndId, echoed: false };
      void session.discardRestoredPrompt(pending.text, generation);
    }
  }

  /**
   * Attach a transcript reader that was deferred during `open()`:
   * - Pane-bound adapters (`binding: "pane"`): once `validateAgent` validates the pane (`state.paneId !== null`),
   *   resolve and open the pane reader (freezing `"History unavailable"` if a validated pane-bound adapter still
   *   returns no locator).
   * - Lazy-ref adapters (`sessionRefTiming: "lazy"`): once `validateAgent` adopts the first `agent_session`,
   *   resolve and attach the transcript reader lazily without freezing if the file is not yet on disk.
   */
  private async attachDeferredReader(generation: number): Promise<void> {
    const session = this.session;
    const state = session.state;
    if (state.reader || session.isAborted || state.outcome !== "active") return;
    if (session.adapter.binding === "pane") {
      if (!state.paneId) return;
      let locator;
      try {
        locator = await session.adapter.resolveTranscript(state.binding.sessionRef, {
          cwd: state.binding.cwd,
          pane: session.observation,
        });
      } catch (err) {
        if (!session.isAborted) {
          const backendErrorCode = extractErrorCode(err);
          observability.recordTranscriptEvent("deferred_attach_failed");
          transcriptLog.warn(
            "deferred_reader_attach_failed",
            {
              paneId: state.paneId,
              terminalId: state.binding.terminalId,
              adapter: session.adapter.id,
              mode: "pane",
              backendErrorCode,
            },
            { key: `deferred_attach:pane:${state.binding.terminalId}:${backendErrorCode}` },
          );
        }
        return;
      }
      if (!session.current(generation) || state.reader || state.outcome !== "active") return;
      if (!locator) {
        session.freeze(
          "History unavailable",
          "This agent has no readable native history; the conversation is read-only.",
          { reason: "transcript_unresolvable" },
        );
        return;
      }
      const reader = session.adapter.openTranscript(locator);
      state.reader = reader;
      if (!state.snapshot) this.needsInitialScreen = true;
      if (this.running) {
        this.readerUnsubscribe?.();
        this.readerUnsubscribe = reader.subscribe(() => { this.notify(); });
      }
      return;
    }
    if (!session.lazySessionRef || !state.binding.sessionRef) return;
    let locator;
    try {
      locator = await session.adapter.resolveTranscript(state.binding.sessionRef, { cwd: state.binding.cwd });
    } catch (err) {
      if (!session.isAborted) {
        const backendErrorCode = extractErrorCode(err);
        observability.recordTranscriptEvent("deferred_attach_failed");
        transcriptLog.warn(
          "deferred_reader_attach_failed",
          {
            paneId: state.paneId,
            terminalId: state.binding.terminalId,
            adapter: session.adapter.id,
            mode: "lazy_ref",
            backendErrorCode,
          },
          { key: `deferred_attach:lazy_ref:${state.binding.terminalId}:${backendErrorCode}` },
        );
      }
      return;
    }
    if (!locator || !session.current(generation) || state.reader || state.outcome !== "active") return;
    const reader = session.adapter.openTranscript(locator);
    state.reader = reader;
    if (this.running) {
      this.readerUnsubscribe?.();
      this.readerUnsubscribe = reader.subscribe(() => { this.notify(); });
    }
  }

  /** The row among `rows` that records `prompt` (see {@link findSubmittedRow}). */
  private findRow(rows: readonly RecordedUserRow[], prompt: SubmittedPrompt): RecordedUserRow | undefined {
    const { adapter, state } = this.session;
    const linked = state.binding.submittedMessages;
    // `pending` outlives its own match (until the turn ends), so it counts as waiting only while no row is linked to it.
    const { pending } = state;
    const waiting = pending && !Object.values(linked).includes(pending.clientMessageId) ? [pending] : [];
    return findSubmittedRow(rows, prompt, { adapter, linked, outstanding: [...waiting, ...state.pendingSteers] });
  }

  private correlatePendingSteers(snapshot: TranscriptSnapshot): void {
    const session = this.session;
    const state = session.state;
    if (state.pendingSteers.length === 0) return;
    let persistedSteer = false;
    const remainingSteers: typeof state.pendingSteers = [];
    for (const steer of state.pendingSteers) {
      const unlinked = userRowsSince(snapshot, steer).filter((row) => state.binding.submittedMessages[row.id] === undefined);
      const matched = this.findRow(unlinked, steer);
      if (matched) {
        recordSubmittedMessage(state.binding, matched.id, steer.clientMessageId);
        persistedSteer = true;
      } else {
        remainingSteers.push(steer);
      }
    }
    if (persistedSteer) {
      state.pendingSteers = remainingSteers;
      session.persist();
      session.publishPendingSteers();
      if (state.pendingSteers.length === 0) {
        clearTimeout(this.pendingSteerExpireTimer);
        this.pendingSteerExpireTimer = undefined;
      }
    }
  }

  /**
   * Drop unmatched `pendingSteers` only after the session has stayed cleanly idle
   * (`!activeTurn && (status === "idle" || status === "done")`) for the full grace window.
   * While a turn is active or the agent is working/blocked, reset `idleSince` so a queued steer
   * draining across a turn boundary keeps its `clientMessageId` correlation and live UI state.
   */
  private reconcilePendingSteerExpiry(): void {
    clearTimeout(this.pendingSteerExpireTimer);
    this.pendingSteerExpireTimer = undefined;
    const session = this.session;
    const state = session.state;
    if (state.pendingSteers.length === 0 || session.isAborted || state.outcome !== "active") return;
    const busy = Boolean(state.tracker.activeTurn) || state.status === "working" || state.status === "blocked";
    if (busy) {
      for (const steer of state.pendingSteers) steer.idleSince = null;
      return;
    }
    if (state.status !== "idle" && state.status !== "done") return;
    const now = session.now();
    const expireMs = session.deps.pendingSteerIdleExpireMs ?? PENDING_STEER_IDLE_EXPIRE_MS;
    let dropped = false;
    let minRemaining = Number.POSITIVE_INFINITY;
    const remainingSteers: typeof state.pendingSteers = [];
    for (const steer of state.pendingSteers) {
      steer.idleSince ??= now;
      const remaining = expireMs - (now - steer.idleSince);
      if (remaining <= 0) {
        dropped = true;
      } else {
        remainingSteers.push(steer);
        if (remaining < minRemaining) minRemaining = remaining;
      }
    }
    if (dropped) {
      state.pendingSteers = remainingSteers;
      session.publishPendingSteers();
    }
    if (state.pendingSteers.length > 0 && this.running && Number.isFinite(minRemaining)) {
      this.pendingSteerExpireTimer = setTimeout(() => {
        this.pendingSteerExpireTimer = undefined;
        if (!this.running || session.isAborted) return;
        void this.reconcile();
      }, Math.max(minRemaining, 0));
      this.pendingSteerExpireTimer.unref?.();
    }
  }

  private reconcilePending(snapshot: TranscriptSnapshot, previous: TranscriptSnapshot | null): void {
    const session = this.session;
    const state = session.state;
    const pending = state.pending;
    if (!pending) return;
    // Status evidence: rows are still diffed and emitted below, but turn ownership never comes from the
    // transcript — no terminal-turn synthesis from new user rows. For a lazy-ref transcript adapter still
    // finishing turn 1 in status mode, still correlate the pending Paseo prompt id to avoid duplicate user rows.
    if (this.statusEvidence) {
      if (session.adapter.turnEvidence === "transcript") {
        const user = this.findRow(userRowsSince(snapshot, pending), pending);
        if (user && recordSubmittedMessage(state.binding, user.id, pending.clientMessageId)) {
          session.persist();
        }
      }
      return;
    }
    const rows = userRowsSince(snapshot, pending);
    const user = this.findRow(rows, pending);
    if (user) {
      if (recordSubmittedMessage(state.binding, user.id, pending.clientMessageId)) {
        session.persist();
      }
      state.tracker.acceptPending();
    } else if (state.tracker.isUncertain) {
      // Only the transcript can prove an uncertain prompt arrived; status alone never settles it.
      const foreignUserEntry = rows.some((row) => matchSubmittedText(pending, row.text, session.adapter) === null);
      const nativeIdle = (state.status === "idle" || state.status === "done") && snapshot.turnState === "idle";
      if (state.tracker.settleUncertain({ nativeIdle, foreignUserEntry })) {
        state.pending = null;
        if (foreignUserEntry && !state.tracker.activeTurn) {
          state.turnBaselineEndId = previous?.lastTurnEndId ?? null;
          state.tracker.observeStatus("working");
          state.tracker.observeStatus(state.status);
        }
      }
    }
  }

  private observeNativeTurnEnd(snapshot: TranscriptSnapshot): void {
    const state = this.session.state;
    // The native-end block is transcript evidence; status-mode turns end inside observeStatusEvidence instead.
    if (!this.statusEvidence && state.tracker.isActive && (state.status === "idle" || state.status === "done") &&
        snapshot.turnState === "idle" && snapshot.lastTurnEndId && snapshot.lastTurnEndId !== state.turnBaselineEndId &&
        snapshot.lastTurnEnd && snapshot.lastTurnEnd !== "unknown") {
      state.tracker.observeNativeTurnEnd(snapshot.lastTurnEnd);
      state.staleWorking = state.workingSeen ? null : { endId: snapshot.lastTurnEndId, echoed: false };
      state.workingSeen = false;
      state.pending = null;
      state.turnBaselineEndId = snapshot.lastTurnEndId;
    }
  }

  private async doReadTranscript(): Promise<void> {
    const session = this.session;
    const state = session.state;
    const reader = state.reader;
    if (!reader || session.isAborted || state.outcome !== "active") return;
    const generation = state.generation;
    const snapshot = await reader.snapshot();
    if (!session.current(generation) || state.reader !== reader || state.outcome !== "active") return;
    const previous = state.snapshot;
    if (previous && snapshot === previous) {
      if (state.pendingSteers.length > 0) this.correlatePendingSteers(snapshot);
      if (state.pending) this.reconcilePending(snapshot, previous);
      const sampledScreen = snapshot.screen;
      const emitTurnScreen = Boolean(this.screenTurn && !state.tracker.activeTurn);
      if (sampledScreen?.fresh && (this.needsInitialScreen || emitTurnScreen)) {
        const screen = snapshot.items.find((item) => item.id === sampledScreen.itemId);
        if (screen) {
          session.emit({
            type: "timeline.item",
            sessionId: session.sessionId,
            item: { ...screen, id: emitTurnScreen ? `${screen.id}:turn:${this.screenTurn}` : screen.id },
            timestamp: snapshot.timestamps[screen.id],
          });
          this.needsInitialScreen = false;
          if (emitTurnScreen) this.screenTurn = null;
          state.tracker.noteConversationActivity();
        }
      }
      if (this.lastTelemetrySnapshot !== snapshot) {
        this.lastTelemetrySnapshot = snapshot;
        this.lastTelemetryAt = Date.now();
        session.onSnapshot(previous, snapshot);
      } else if (session.adapter.readQuota && Date.now() - this.lastTelemetryAt >= IDLE_QUOTA_REFRESH_MS) {
        this.lastTelemetryAt = Date.now();
        session.publishSnapshotTelemetry(snapshot);
      }
      this.observeNativeTurnEnd(snapshot);
      this.reconcilePendingSteerExpiry();
      return;
    }
    if (previous && !snapshot.extendsPrevious(previous)) {
      if (snapshot.unreadable) {
        // An oversized or unsafe file reads as an empty snapshot: that is not a branch, so name the real reason.
        const notice = unreadableTranscriptNotice(snapshot.unreadable, session.adapter.label);
        session.freeze(notice.title, notice.description, {
          reason: snapshot.unreadable === "oversized" ? "transcript_oversized" : "transcript_unsafe",
        });
        return;
      }
      session.freeze(
        "The native conversation branched",
        "The old timeline and identity are frozen. Use Import session with the Mux provider to import the current conversation separately; do not use the native provider on the same file.",
        { reason: "conversation_branched" },
      );
      return;
    }
    const oldUserIds = new Set(previous?.items.filter((item) => item.type === "user_message").map((item) => item.id) ?? []);
    const newUsers = snapshot.items.filter((item) => item.type === "user_message" && !oldUserIds.has(item.id));
    // Correlate any accepted mid-turn steers with newly arrived transcript user rows so Paseo deduplicates them.
    if (state.pendingSteers.length > 0) this.correlatePendingSteers(snapshot);
    if (state.pending) {
      this.reconcilePending(snapshot, previous);
    } else if (!this.statusEvidence && newUsers.length && !state.tracker.activeTurn) {
      state.turnBaselineEndId = previous?.lastTurnEndId ?? null;
      state.tracker.observeStatus("working");
      state.tracker.observeStatus(state.status);
    }
    const sampledScreen = snapshot.screen;
    const updatedEntries: Array<{ id: string; entry: TimelineEntry }> = [];
    const rows = diffTimeline(session.transformSnapshot(snapshot), state.timeline, state.binding.submittedMessages, {
      excludeId: sampledScreen?.itemId,
      onEntry: (id, entry) => { updatedEntries.push({ id, entry }); },
    });
    const emitTurnScreen = Boolean(this.screenTurn && !state.tracker.activeTurn);
    if (sampledScreen?.fresh && (this.needsInitialScreen || emitTurnScreen)) {
      const screen = snapshot.items.find((item) => item.id === sampledScreen.itemId);
      if (screen) {
        rows.push({
          item: { ...screen, id: emitTurnScreen ? `${screen.id}:turn:${this.screenTurn}` : screen.id },
          timestamp: snapshot.timestamps[screen.id],
        });
        this.needsInitialScreen = false;
        if (emitTurnScreen) this.screenTurn = null;
      }
    }
    for (const row of rows) {
      session.emit({ type: "timeline.item", sessionId: session.sessionId, item: row.item, timestamp: row.timestamp });
    }
    for (const { id, entry } of updatedEntries) {
      state.timeline.set(id, entry);
    }
    if (rows.length > 0) state.tracker.noteConversationActivity();
    state.snapshot = snapshot;
    if (!this.statusEvidence && state.staleWorking && snapshot.lastTurnEndId !== state.staleWorking.endId) state.staleWorking = null;
    this.lastTelemetrySnapshot = snapshot;
    this.lastTelemetryAt = Date.now();
    session.onSnapshot(previous, snapshot);
    this.observeNativeTurnEnd(snapshot);
    this.reconcilePendingSteerExpiry();
  }
}
