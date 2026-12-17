import { randomUUID } from "node:crypto";
import type { AgentInfo } from "./backend/protocol.js";
import { InputValidationFreezeError, type BackendSubscription, type SubscriptionEventEnvelope } from "./backend/types.js";
import {
  evaluateBusyVerdict,
  isEarlyAbortTranscriptSafe,
  shouldSuppressStaleWorking,
  syncUnknownTurnNotice,
  type BusyVerdict,
} from "./busy-verdict.js";
import type { TranscriptSnapshot } from "./harness/types.js";
import { unreadableTranscriptNotice } from "./harness/transcript-unreadable.js";
import { diffTimeline, hashItem, trailingUnansweredUserItem, type TimelineEntry } from "./timeline.js";
import type { MuxHarnessSession } from "./session.js";
import { ForkWatcher } from "./forks.js";
import {
  attachDeferredTranscriptReader,
  correlateQueuedPrompts,
  dropUnmatchedSlashSteers,
  executeLiveResync,
  matchesSessionPaneEvent,
  PENDING_STEER_IDLE_EXPIRE_MS,
  pruneQueuedPromptExpiry,
  reconcilePendingPrompt,
  retainUncorrelatedPending,
  UNCORRELATED_PROMPT_IDLE_EXPIRE_MS,
} from "./live-session-correlation.js";
import { createLogger, extractErrorCode } from "./log.js";
import { observability } from "./observability.js";
import {
  checkSoftSlashSettle,
  clearSoftSlashTimer,
  clearWorkingPulseTimer,
  reconcileTerminalOverlay,
  shouldDeferWorkingPulse,
} from "./slash-commands.js";

export { PENDING_STEER_IDLE_EXPIRE_MS, UNCORRELATED_PROMPT_IDLE_EXPIRE_MS };

const log = createLogger("session");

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
 * Passive quota caches (e.g. Claude's statusLine file) change independently of this chat's transcript — after the
 * transcript write that ended a turn, or when another chat spends quota — so an unchanged snapshot still re-reads
 * quota at this cadence instead of never.
 */
export const IDLE_QUOTA_REFRESH_MS = 60_000;

export interface LiveResyncResult {
  readonly status: "idle" | "busy" | "unknown" | "readonly";
  readonly reason: string;
  readonly hasPendingApproval: boolean;
  readonly activeTurn: string | null;
}

/** Scheduling only: binding, turn, connectivity and transcript state live in SessionState. */
export class LiveSession {
  private running = false;
  /** At most one outstanding final screen; retries require a fresh read and never replay partial output. */
  private screenTurn: string | null = null;
  /** Pane-bound session whose initial screen was deferred until first validation; emit once when fresh. */
  private needsInitialScreen = false;
  /** True when the most recent `reader.snapshot()` call threw (cleared on the next successful read). */
  private lastTranscriptReadFailed = false;
  /** Reason of the currently active `turn-state-unknown` warning notice, or `null` when none is shown. */
  private unknownNoticeReason: string | null = null;

  get transcriptReadFailed(): boolean { return this.lastTranscriptReadFailed; }

  observeTurn(turnId: string, state: string): void {
    if (state === "started") {
      this.screenTurn = null;
      if (this.session.state.pending) this.session.state.pending.accepted = true;
      for (const steer of this.session.state.pendingSteers) steer.idleSince = null;
      for (const prompt of this.session.state.uncorrelatedPrompts) prompt.idleSince = null;
      clearTimeout(this.pendingQueueExpireTimer);
      this.pendingQueueExpireTimer = undefined;
      this.scheduleConnectivityNotice();
    } else if (state === "completed" || state === "failed" || state === "canceled") {
      this.screenTurn = turnId;
      clearSoftSlashTimer(this.session);
      clearWorkingPulseTimer(this.session);
      if (this.connectivityNoticeTimer) this.scheduleConnectivityNotice();
      dropUnmatchedSlashSteers(this.session, turnId);
      this.reconcileQueuedPromptExpiry();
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
  private pendingQueueExpireTimer: NodeJS.Timeout | undefined;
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
    clearTimeout(this.pendingQueueExpireTimer);
    this.pendingQueueExpireTimer = undefined;
    this.transcriptIdleSince = null;
    this.activeCompletionBaseline = null;
    this.lastTelemetrySnapshot = null;
    this.lastTelemetryAt = 0;
    this.lastTranscriptReadFailed = false;
    this.unknownNoticeReason = null;
    clearTimeout(this.earlyAbortTimer);
    clearSoftSlashTimer(this.session);
    clearWorkingPulseTimer(this.session);
    this.forks.stop();
  }
  paneChanged(): void { if (this.running) this.subscribePane(); }
  onReaderReplaced(): void {
    this.readerUnsubscribe?.();
    this.readerUnsubscribe = this.running ? (this.session.state.reader?.subscribe(() => { this.notify(); }) ?? null) : null;
    this.lastTelemetrySnapshot = null;
  }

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
    if (!matchesSessionPaneEvent(this.session, event, subscribedPane)) return;
    // Lifecycle events are deliberately re-resolved by terminal identity. Never
    // mutate our native ref from a global event for another pane.
    this.notify();
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(work);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }
  drain(): Promise<void> { return this.serialize(async () => {}); }
  runSerialized<T>(work: () => Promise<T>): Promise<T> { return this.serialize(work); }
  readTranscript(): Promise<void> { return this.serialize(() => this.doReadTranscript()); }

  /** Immediately reconcile tracker state when a prompt gate sees live backend `working` with no active turn. */
  syncBusyFromValidation(agent: AgentInfo): void {
    const state = this.session.state;
    if (this.session.isAborted || state.outcome !== "active" || state.tracker.activeTurn) return;
    if (agent.agent_status !== "working" && agent.agent_status !== "blocked") return;
    if (this.statusEvidence) {
      state.tracker.observeStatusEvidence({
        status: agent.agent_status,
        stateChangeSeq: agent.state_change_seq,
        completionSeq: agent.completion_seq ?? null,
      });
      this.session.approvals.observeStatus(agent.agent_status);
      return;
    }
    this.driveTranscriptStatus(agent, false);
    this.session.approvals.observeStatus(agent.agent_status);
  }

  /** Surface or dismiss the `turn-state-unknown` warning notice when a send gate sees a live verdict. */
  reportUnknownVerdict(verdict: BusyVerdict): void {
    this.updateUnknownNotice(verdict);
  }

  /** Clear Paseo's `error` status after a clean idle resync by emitting a synthetic canceled turn event. */
  clearPaseoErrorIfIdle(): boolean {
    const { session } = this;
    if (
      session.isAborted ||
      session.state.outcome !== "active" ||
      session.state.tracker.activeTurn !== null ||
      session.approvals.currentPendingDecision() !== null
    ) {
      return false;
    }
    session.emit({
      type: "session.turn",
      sessionId: session.sessionId,
      turnId: `resync-${randomUUID()}`,
      state: "canceled",
    });
    return true;
  }

  /** Manual status resync: drop heuristic suppressions, re-read live backend + transcript, and return the verdict. */
  resync(): Promise<LiveResyncResult> {
    return this.serialize(() =>
      executeLiveResync(this.session, {
        statusEvidence: () => this.statusEvidence,
        clearHeuristics: () => {
          const state = this.session.state;
          state.staleWorking = null;
          state.tracker.clearEarlyAbort();
          clearTimeout(this.earlyAbortTimer);
          this.earlyAbortTimer = undefined;
          this.clearTranscriptSettle();
        },
        attachDeferredReader: (generation) => this.attachDeferredReader(generation),
        readTranscript: () => this.doReadTranscript(),
        markTranscriptReadFailed: () => { this.lastTranscriptReadFailed = true; },
        driveTranscriptStatus: (agent) => { this.driveTranscriptStatus(agent, false); },
        observeNativeTurnEnd: (snapshot) => { this.observeNativeTurnEnd(snapshot); },
        reconcileQueuedPromptExpiry: () => { this.reconcileQueuedPromptExpiry(); },
        restoreConnected: (wasConnected) => {
          this.session.state.connected = true;
          if (!wasConnected && this.running) this.armFallbackTimer();
          clearTimeout(this.connectivityNoticeTimer);
          this.connectivityNoticeTimer = undefined;
          this.session.state.tracker.observeConnectivityRestored();
          if (!wasConnected) this.session.approvals.connectivityRestored();
        },
        evaluateVerdict: (status) => this.evaluateVerdict(status),
        updateUnknownNotice: (verdict) => { this.updateUnknownNotice(verdict); },
      }),
    );
  }

  private evaluateVerdict(status: AgentInfo["agent_status"]): BusyVerdict {
    const state = this.session.state;
    return evaluateBusyVerdict({
      trackerActive: Boolean(state.tracker.activeTurn),
      status,
      turnEvidence: this.session.adapter.turnEvidence,
      snapshot: state.snapshot,
      settledWorkingHead: state.settledWorkingHead,
      transcriptReadFailed: this.lastTranscriptReadFailed,
    });
  }

  private updateUnknownNotice(verdict: BusyVerdict, forceDismiss = false): void {
    const session = this.session;
    this.unknownNoticeReason = syncUnknownTurnNotice(
      {
        sessionId: session.sessionId,
        isAborted: session.isAborted,
        outcome: session.state.outcome,
        emit: (event) => session.emit(event),
      },
      this.unknownNoticeReason,
      verdict,
      forceDismiss,
    );
  }

  private driveTranscriptStatus(agent: AgentInfo, allowStaleSuppress: boolean): boolean {
    const state = this.session.state;
    const working = agent.agent_status === "working";
    const blocked = agent.agent_status === "blocked";
    if (!state.tracker.activeTurn && (working || blocked)) {
      state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? null;
    }
    const echo = state.staleWorking;
    const wasActive = state.tracker.isActive;
    if (allowStaleSuppress && !state.tracker.activeTurn && echo && working) {
      const check = shouldSuppressStaleWorking({
        guard: echo,
        currentEndId: state.snapshot?.lastTurnEndId,
        statusChangedMs: agent.status_changed_ms ?? null,
        now: this.session.now(),
      });
      if (check.clear) state.staleWorking = null;
      if (check.suppress) {
        state.tracker.observeStatus("idle");
        this.clearTranscriptSettle();
        this.activeCompletionBaseline = null;
        return true;
      }
    } else if ((echo?.echoed && !working) || blocked || (!allowStaleSuppress && working)) {
      state.staleWorking = null;
    }
    state.tracker.observeStatus(agent.agent_status);
    if (state.tracker.activeTurn && (blocked || (working && !state.pending?.softSlashCommand))) state.workingSeen = true;
    if (!wasActive && state.tracker.isActive) this.activeCompletionBaseline = agent.completion_seq ?? null;
    if (!state.tracker.isActive || working || blocked) {
      this.clearTranscriptSettle();
      if (!state.tracker.isActive) this.activeCompletionBaseline = null;
    }
    if (working || blocked) state.settledWorkingHead = null;
    return false;
  }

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
  reconcile(options?: { skipOverlay?: boolean }): Promise<void> {
    if (this.queuedReconcile) return this.queuedReconcile;
    const skipOverlay = options?.skipOverlay === true;
    const next = this.serialize(async () => {
      this.queuedReconcile = null;
      const session = this.session;
      if (session.isAborted || session.state.outcome !== "active" || session.state.switchingSession) return;
      const generation = session.state.generation;
      const wasConnected = session.state.connected;
      try {
        const agent = await session.validateAgent();
        if (!agent || !session.current(generation)) return;
        const state = session.state;
        const softBefore = Boolean(state.pending?.softSlashCommand);
        const deferPulse = !softBefore && shouldDeferWorkingPulse(session, agent);
        if (this.statusEvidence) {
          // Status evidence: the tracker owns turn starts and ends from the backend's counters alone; while a
          // soft-slash command is settling or a fresh status_ms working pulse is dwelling, hold turn updates.
          if (!softBefore && !deferPulse) {
            state.tracker.observeStatusEvidence({ status: agent.agent_status, stateChangeSeq: agent.state_change_seq, completionSeq: agent.completion_seq ?? null });
          }
        } else if (!deferPulse) {
          this.driveTranscriptStatus(agent, true);
        }
        session.approvals.observeStatus(agent.agent_status);
        await this.attachDeferredReader(generation);
        if (!session.current(generation) || state.outcome !== "active") return;
        await this.doReadTranscript();
        if (!session.current(generation) || state.outcome !== "active") return;
        const overlayChecked = await checkSoftSlashSettle(session, agent, generation);
        if (!session.current(generation) || state.outcome !== "active") return;
        if (this.statusEvidence && softBefore && !state.pending?.softSlashCommand && state.tracker.isActive) {
          state.tracker.observeStatusEvidence({ status: agent.agent_status, stateChangeSeq: agent.state_change_seq, completionSeq: agent.completion_seq ?? null });
        }
        // Transcript-mode idle-settle safety valve: if the backend is idle/done after observed work (or completion_seq
        // advanced) and the transcript ended on a tool/GENERIC entry without a fresh lastTurnEndId, settle cleanly
        // after `transcriptIdleSettleMs` instead of spinning forever.
        if (!this.statusEvidence && !state.pending?.softSlashCommand) {
          this.checkTranscriptIdleSettle(agent.completion_seq ?? null, generation);
        }
        // Deferred until after doReadTranscript so a lazy-ref Turn 1 that settles in the same tick as its transcript
        // arrival can still correlate `state.binding.submittedMessages[user.id] = pending.clientMessageId`.
        // If the turn settled before `sessionRef` / transcript arrived, retain the accepted prompt in FIFO order
        // so the delayed user row still carries its `clientMessageId` and Paseo deduplicates its optimistic bubble.
        if (this.statusEvidence && state.pending && !state.tracker.activeTurn) {
          retainUncorrelatedPending(session);
          state.pending = null;
        }
        this.reconcileQueuedPromptExpiry();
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
        this.updateUnknownNotice(this.evaluateVerdict(agent.agent_status));
        if (!overlayChecked && !skipOverlay) await reconcileTerminalOverlay(session, agent, generation);
        if (!session.current(generation) || state.outcome !== "active") return;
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

  private checkTranscriptIdleSettle(completionSeq: number | null, generation: number): void {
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
    const unansweredUser = trailingUnansweredUserItem(state.snapshot);
    const isNewUnansweredUser =
      unansweredUser !== null && !state.pending?.previousUserIds.has(unansweredUser.id);
    const interruptedUnanswered = state.tracker.isInterrupted && isNewUnansweredUser;
    if (!state.workingSeen && !completionAdvanced && !interruptedUnanswered) {
      this.clearTranscriptSettle();
      return;
    }
    const now = Date.now();
    this.transcriptIdleSince ??= now;
    const settleMs = this.session.deps.transcriptIdleSettleMs ?? DEFAULT_TRANSCRIPT_IDLE_SETTLE_MS;
    const remaining = settleMs - (now - this.transcriptIdleSince);
    if (remaining <= 0) {
      const wasInterrupted = state.tracker.isInterrupted;
      const pendingText = state.pending?.text;
      state.tracker.observeNativeTurnEnd(wasInterrupted ? "aborted" : "completed");
      state.workingSeen = false;
      retainUncorrelatedPending(this.session);
      state.pending = null;
      state.turnBaselineEndId = state.snapshot?.lastTurnEndId ?? state.turnBaselineEndId;
      if (state.snapshot?.turnState === "working" && state.snapshot.chainHead !== null) {
        state.settledWorkingHead = state.snapshot.chainHead;
      }
      if (unansweredUser !== null && isNewUnansweredUser && wasInterrupted) {
        const noteId = `${unansweredUser.id}:interrupted`;
        if (!state.timeline.has(noteId)) {
          const noteItem = {
            type: "notification" as const,
            id: noteId,
            level: "info" as const,
            message: `Stopped before ${this.session.adapter.label} replied — this prompt was interrupted and may still be in the terminal input box.`,
          };
          state.timeline.set(noteId, { digest: hashItem(noteItem), item: noteItem });
          this.session.emit({ type: "timeline.item", sessionId: this.session.sessionId, item: noteItem });
        }
      }
      if (wasInterrupted && pendingText !== undefined && (!isNewUnansweredUser || this.session.adapter.discardRestoredPrompt)) {
        void this.session.discardRestoredPrompt(pendingText, generation);
      }
      this.activeCompletionBaseline = null;
      this.clearTranscriptSettle();
      this.reconcileQueuedPromptExpiry();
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
    const snap = state.snapshot;
    const transcriptSafe = isEarlyAbortTranscriptSafe({
      transcriptReadFailed: this.lastTranscriptReadFailed,
      snapshot: snap,
      baselineChainHead: pending.baselineChainHead,
      baselineTurnState: pending.baselineTurnState,
    });
    const entryMissing =
      transcriptSafe &&
      !snap!.items.some((item) => item.type === "user_message" && !pending.previousUserIds.has(item.id));
    const label = session.adapter.label;
    const verdict = state.tracker.observeEarlyAbort({ status: state.status, entryMissing },
      `Stopped before ${label} started this turn; nothing was sent to the model.`);
    if (verdict === "watching" && this.running) {
      this.earlyAbortTimer = setTimeout(() => { void this.reconcile(); }, 1100);
    } else if (verdict === "canceled") {
      state.pending = null;
      state.workingSeen = false;
      state.turnBaselineEndId = snap?.lastTurnEndId ?? null;
      // A late backend `working` for the aborted turn must not open a phantom turn that can never end.
      state.staleWorking = {
        endId: snap?.lastTurnEndId,
        echoed: false,
        armedAtMs: session.now(),
        armedStatusMs: state.statusChangedMs ?? null,
        suppressedCount: 0,
      };
      void session.discardRestoredPrompt(pending.text, generation);
    }
  }

  private async attachDeferredReader(generation: number): Promise<void> {
    const attached = await attachDeferredTranscriptReader(this.session, generation);
    if (!attached) return;
    if (attached.needsInitialScreen) this.needsInitialScreen = true;
    if (this.running) {
      this.readerUnsubscribe?.();
      this.readerUnsubscribe = attached.reader.subscribe(() => { this.notify(); });
    }
  }

  private correlateQueuedPrompts(snapshot: TranscriptSnapshot): Set<string> {
    const correlatedEarlierIds = correlateQueuedPrompts(this.session, snapshot);
    const state = this.session.state;
    if (state.uncorrelatedPrompts.length === 0 && state.pendingSteers.length === 0) {
      clearTimeout(this.pendingQueueExpireTimer);
      this.pendingQueueExpireTimer = undefined;
    }
    return correlatedEarlierIds;
  }

  private reconcileQueuedPromptExpiry(): void {
    clearTimeout(this.pendingQueueExpireTimer);
    this.pendingQueueExpireTimer = undefined;
    const nextDelayMs = pruneQueuedPromptExpiry(this.session);
    if (nextDelayMs !== null && this.running) {
      this.pendingQueueExpireTimer = setTimeout(() => {
        this.pendingQueueExpireTimer = undefined;
        if (!this.running || this.session.isAborted) return;
        void this.reconcile();
      }, nextDelayMs);
      this.pendingQueueExpireTimer.unref?.();
    }
  }

  private reconcilePending(snapshot: TranscriptSnapshot, previous: TranscriptSnapshot | null): void {
    reconcilePendingPrompt(this.session, snapshot, previous, this.statusEvidence);
  }

  private observeNativeTurnEnd(snapshot: TranscriptSnapshot): void {
    const state = this.session.state;
    // The native-end block is transcript evidence; status-mode turns end inside observeStatusEvidence instead.
    if (!this.statusEvidence && state.tracker.isActive && (state.status === "idle" || state.status === "done") &&
        snapshot.turnState === "idle" && snapshot.lastTurnEndId && snapshot.lastTurnEndId !== state.turnBaselineEndId &&
        snapshot.lastTurnEnd && snapshot.lastTurnEnd !== "unknown") {
      state.tracker.observeNativeTurnEnd(snapshot.lastTurnEnd);
      state.staleWorking = state.workingSeen
        ? null
        : {
            endId: snapshot.lastTurnEndId,
            echoed: false,
            armedAtMs: this.session.now(),
            armedStatusMs: state.statusChangedMs ?? null,
            suppressedCount: 0,
          };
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
    let snapshot: TranscriptSnapshot;
    try {
      snapshot = await reader.snapshot();
    } catch (error) {
      this.lastTranscriptReadFailed = true;
      throw error;
    }
    this.lastTranscriptReadFailed = false;
    if (!session.current(generation) || state.reader !== reader || state.outcome !== "active") return;
    const previous = state.snapshot;
    if (previous && snapshot === previous) {
      if (state.uncorrelatedPrompts.length > 0 || state.pendingSteers.length > 0) this.correlateQueuedPrompts(snapshot);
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
      this.reconcileQueuedPromptExpiry();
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
    // Correlate settled-but-unmatched prompts first (oldest FIFO), then mid-turn steers and the active prompt.
    const correlatedEarlierIds = state.uncorrelatedPrompts.length > 0 || state.pendingSteers.length > 0
      ? this.correlateQueuedPrompts(snapshot)
      : null;
    if (state.pending) {
      this.reconcilePending(snapshot, previous);
    } else if (
      !this.statusEvidence &&
      !state.tracker.activeTurn &&
      newUsers.some((item) => !correlatedEarlierIds?.has(item.id))
    ) {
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
    if (state.settledWorkingHead !== null && (snapshot.chainHead !== state.settledWorkingHead || snapshot.turnState !== "working")) {
      state.settledWorkingHead = null;
    }
    if (!this.statusEvidence && state.staleWorking && snapshot.lastTurnEndId !== state.staleWorking.endId) state.staleWorking = null;
    this.lastTelemetrySnapshot = snapshot;
    this.lastTelemetryAt = Date.now();
    session.onSnapshot(previous, snapshot);
    this.observeNativeTurnEnd(snapshot);
    this.reconcileQueuedPromptExpiry();
  }
}
