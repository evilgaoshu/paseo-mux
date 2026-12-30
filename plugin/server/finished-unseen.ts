import type { BackendKind } from "../shared/rpc.js";
import type { AgentSessionRef } from "./backend/protocol.js";
import { sameRef } from "./binding.js";
import {
  DEFAULT_VIEWER_LEASE_TTL_MS,
  MAX_FINISHED_UNSEEN_ENTRIES,
  backendKindOfTerminalId,
  entryContradicts,
  finiteOrNull,
  isLaterIso,
  kindsDiffer,
  paneSessionKey,
  remoteGroupOf,
  type AcquireViewingLeaseInput,
  type FinishedUnseenEntry,
  type FinishedUnseenStoreOptions,
  type LivePaneIdentity,
  type ObservePaneInput,
  type PaneBaseline,
  type SameSession,
  type SetViewingInput,
  type ViewingLeaseHandle,
} from "./finished-unseen-identity.js";
import { ViewerLeaseTracker, type ViewerSeqRecord } from "./finished-unseen-leases.js";
import { FinishedUnseenPersistence } from "./finished-unseen-persistence.js";
import { createLogger, extractErrorCode } from "./log.js";
import { observability, type UnseenTriggerKind } from "./observability.js";

const log = createLogger("unseen");

/**
 * Server-side store tracking background panes that finished a turn while unseen by the user.
 *
 * - Keyed by `(terminalId, sessionRef)` via {@link paneSessionKey}.
 * - Persists atomically to `filePath` when provided; stays strictly in-memory when omitted.
 * - Maintains short-lived per-viewer active-viewing leases so completions while a user is actively
 *   viewing a pane/chat are never marked unseen, without one viewer closing clobbering another.
 */
export class FinishedUnseenStore {
  private readonly now: () => number;
  private readonly same: SameSession;
  private readonly maxEntries: number;

  /** Unseen entries keyed by `paneSessionKey`, ordered oldest -> newest for eviction. */
  private readonly entries = new Map<string, FinishedUnseenEntry>();
  /** Per-terminal in-memory baseline for edge-triggered completion detection. */
  private readonly baselines = new Map<string, PaneBaseline>();
  /** Shared maps backed by `leases` (retained as fields for direct store state inspection in tests). */
  private readonly viewerLeases = new Map<string, Map<string, number>>();
  private readonly agentTerminalHint = new Map<string, string>();
  private readonly viewerSeqs = new Map<string, ViewerSeqRecord>();
  /** Listeners notified whenever `this.entries` changes. */
  private readonly changeListeners = new Set<() => void>();
  /** Listeners notified whenever an active-viewer lease is released, forgotten, or pruned. */
  private readonly viewerLeaseListeners = new Set<() => void>();

  private readonly persistence: FinishedUnseenPersistence;
  private readonly leases: ViewerLeaseTracker;

  constructor(options: FinishedUnseenStoreOptions = {}) {
    const filePath = options.filePath ?? null;
    this.now = options.now ?? Date.now;
    this.same = options.sameSession ?? sameRef;
    const viewerLeaseTtlMs = Math.max(1, options.viewerLeaseTtlMs ?? DEFAULT_VIEWER_LEASE_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_FINISHED_UNSEEN_ENTRIES);
    this.persistence = new FinishedUnseenPersistence({
      filePath,
      maxEntries: this.maxEntries,
      entries: this.entries,
      evictOverflow: () => this.evictOverflow(),
      notifyChange: () => this.notifyChange(),
    });
    this.leases = new ViewerLeaseTracker({
      now: this.now,
      viewerLeaseTtlMs,
      baselines: this.baselines,
      clearTerminal: (terminalId) => this.clearTerminal(terminalId),
      invalidateBaselineSignals: (terminalId) => this.invalidateBaselineSignals(terminalId),
      onLeaseRemoved: () => this.notifyViewerLeaseChange(),
      viewerLeases: this.viewerLeases,
      agentTerminalHint: this.agentTerminalHint,
      viewerSeqs: this.viewerSeqs,
      sameSession: this.same,
    });
  }

  /** Lazy one-time load from `filePath` (safe against symlinks, FIFOs, and corrupt JSON). */
  load(): Promise<void> {
    return this.persistence.load();
  }

  /** Wait for any pending load and serialized disk writes to settle (for deterministic tests). */
  flush(): Promise<void> {
    return this.persistence.flush();
  }

  /**
   * True if `(terminalId, sessionRef)` currently has a finished-unseen entry. A session-less entry left by one kind of
   * agent never matches a different `agentKind` now running in the pane.
   */
  isUnseen(terminalId: string, sessionRef: AgentSessionRef | null, agentKind?: string | null): boolean {
    const entry = this.entries.get(this.entryKey(terminalId, sessionRef));
    if (!entry) return false;
    return !(entry.sessionRef === null && kindsDiffer(entry.agentKind, agentKind));
  }

  /** Snapshot of currently unseen entries (for inspection/tests). */
  listEntries(): FinishedUnseenEntry[] {
    return [...this.entries.values()];
  }

  /** Subscribe to changes in unseen entries (`observePane`, `markTurnCompleted`, `clearTerminal`, `prune`, `dropSessionlessEntries`). */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Subscribe to viewer-lease removals (`setViewing({ viewing: false })`, `lease.release()`, terminal reset, or prune). */
  onViewerLeaseChange(listener: () => void): () => void {
    this.viewerLeaseListeners.add(listener);
    return () => {
      this.viewerLeaseListeners.delete(listener);
    };
  }

  /**
   * Observe one pane snapshot from either the background state loop or `mux.overview`.
   * Returns `true` if this observation newly marked the pane as finished-unseen.
   */
  observePane(input: ObservePaneInput): boolean {
    if (input.plain || !input.terminalId || input.stale) return false;
    const { terminalId, sessionRef, status, paseoAgentId } = input;
    const agentKind = input.agentKind || null;
    const stateChangeSeq = finiteOrNull(input.stateChangeSeq);
    const observedAt = finiteOrNull(input.observedAt);
    const incomingSeq: number | null | undefined =
      input.completionSeq === undefined
        ? undefined
        : typeof input.completionSeq === "number" && Number.isFinite(input.completionSeq)
          ? input.completionSeq
          : null;
    const incomingLastAssistantAt = input.lastAssistantAt;
    let prev = this.baselines.get(terminalId);

    // Back from plain: a long gap or a different session means a new agent, so earlier views no longer apply. Past the
    // grace the pane also starts over (first sight): the agent may have been replaced, and a session-less dot can't be
    // told apart from one left by the old agent, so it goes too. A dot tied to a session survives and is checked by ref.
    if (this.leases.consumePlainPane(terminalId, sessionRef, paseoAgentId ?? null)) {
      this.baselines.delete(terminalId);
      prev = undefined;
      this.dropSessionlessEntries(terminalId);
    }

    const fresh = (): PaneBaseline => ({
      sessionRef,
      agentKind,
      status,
      stateChangeSeq,
      observedAt,
      completionSeq: incomingSeq ?? null,
      lastAssistantAt: incomingLastAssistantAt,
      paseoAgentId: paseoAgentId ?? null,
    });

    // First sight of this terminal: record baseline only; never mark unseen on startup,
    // but clear any persisted unseen entry if the pane is actively working/blocked.
    if (!prev) {
      if (status === "working" || status === "blocked") {
        this.clearTerminal(terminalId);
      }
      this.baselines.set(terminalId, fresh());
      return false;
    }

    // Session switch (or another kind of agent in the pane): reset baseline (the old session's unseen entry stops
    // matching and will be pruned).
    if ((prev.sessionRef !== null && !this.same(prev.sessionRef, sessionRef)) || kindsDiffer(prev.agentKind, agentKind)) {
      this.leases.forgetTerminalViewers(terminalId, paseoAgentId !== undefined ? paseoAgentId : prev.paseoAgentId);
      if (status === "working" || status === "blocked") {
        this.clearTerminal(terminalId);
      }
      this.baselines.set(terminalId, fresh());
      return false;
    }

    // Out-of-order observation: the overview reads its listing, then awaits transcripts and probes before observing,
    // so the poll loop may already have applied a newer state of the same agent. An older listing (lower
    // `state_change_seq`, and requested earlier when both times are known) must not roll the baseline back, e.g.
    // replay `working` and clear the dot that the newer `idle` set.
    if (
      stateChangeSeq !== null &&
      prev.stateChangeSeq !== null &&
      stateChangeSeq < prev.stateChangeSeq &&
      (observedAt === null || prev.observedAt === null || observedAt < prev.observedAt)
    ) {
      return false;
    }

    // Lazy ref adoption (`null -> ref` on same terminal): preserve prior baseline signals and
    // migrate any pre-ref unseen entry `(terminalId, null)` to `(terminalId, sessionRef)`.
    if (prev.sessionRef === null && sessionRef !== null) {
      const oldKey = paneSessionKey(terminalId, null);
      const existing = this.entries.get(oldKey);
      if (existing) {
        this.entries.delete(oldKey);
        const newKey = paneSessionKey(terminalId, sessionRef);
        if (!this.entries.has(newKey)) {
          this.entries.set(newKey, { terminalId, sessionRef, finishedAt: existing.finishedAt });
          this.evictOverflow();
        }
        this.persistence.schedulePersist();
      }
    }

    const mergedSeq = incomingSeq !== undefined ? incomingSeq : prev.completionSeq;
    const mergedLastAssistantAt = incomingLastAssistantAt !== undefined ? incomingLastAssistantAt : prev.lastAssistantAt;
    const mergedAgentId = paseoAgentId !== undefined ? paseoAgentId : prev.paseoAgentId;
    const base = prev;
    const merged = (): PaneBaseline => ({
      sessionRef,
      agentKind: agentKind ?? base.agentKind,
      status,
      stateChangeSeq: stateChangeSeq ?? base.stateChangeSeq,
      observedAt: observedAt ?? base.observedAt,
      completionSeq: mergedSeq,
      lastAssistantAt: mergedLastAssistantAt,
      paseoAgentId: mergedAgentId,
    });

    // Active work clears any unseen state for this terminal and advances the baseline.
    if (status === "working" || status === "blocked") {
      this.clearTerminal(terminalId);
      this.baselines.set(terminalId, merged());
      return false;
    }

    let trigger: UnseenTriggerKind | null = null;
    if (status === "idle" || status === "done") {
      // Coordinator refinement: do NOT trigger on `blocked -> idle` alone without a completionSeq
      // or lastAssistantAt advance (avoids false positives when dismissing a trust/login prompt).
      const statusCompleted = prev.status === "working" || (prev.status === "blocked" && status === "done");
      const seqCompleted =
        incomingSeq !== undefined &&
        incomingSeq !== null &&
        prev.completionSeq !== undefined &&
        ((prev.completionSeq !== null && incomingSeq > prev.completionSeq) ||
          (prev.completionSeq === null && incomingSeq > 0));
      const assistantCompleted =
        incomingLastAssistantAt !== undefined &&
        incomingLastAssistantAt !== null &&
        prev.lastAssistantAt !== undefined &&
        isLaterIso(incomingLastAssistantAt, prev.lastAssistantAt);

      if (statusCompleted) trigger = "statusCompleted";
      else if (seqCompleted) trigger = "seqCompleted";
      else if (assistantCompleted) trigger = "assistantCompleted";
    }

    this.baselines.set(terminalId, merged());

    if (!trigger) return false;
    if (this.isViewing(terminalId, mergedAgentId)) {
      // A poll that did not read the transcript (e.g. sampleStates) suppressed this completion while viewing:
      // invalidate `lastAssistantAt` so a later overview after leaving won't compare against a pre-turn timestamp.
      if (incomingLastAssistantAt === undefined) {
        const current = this.baselines.get(terminalId);
        if (current) current.lastAssistantAt = undefined;
      }
      log.debug(
        "finished_unseen_suppressed",
        { terminalId, trigger, reason: "active_viewer" },
        { key: `suppressed:${terminalId}` },
      );
      return false;
    }
    observability.recordUnseenTrigger(trigger);
    log.info("finished_unseen_marked", { terminalId, trigger, status, prevStatus: prev.status });
    return this.markEntryUnseen(terminalId, sessionRef, this.baselines.get(terminalId)?.agentKind ?? null);
  }

  /**
   * Direct turn-completion signal from a live `MuxHarnessSession` (`effect.type === "turn", state === "completed"`).
   * Catches bound background chats even when the Mux screen is closed and state polling has stopped.
   */
  markTurnCompleted(
    terminalId: string,
    sessionRef: AgentSessionRef | null,
    paseoAgentId?: string | null,
  ): boolean {
    if (!terminalId) return false;
    // Advance in-memory baseline out of `working`/`blocked` and invalidate stale seq/timestamp baselines
    // so a later poll seeing this turn's completionSeq or lastAssistantAt does not re-trigger after clear/viewing.
    const prev = this.baselines.get(terminalId);
    if (prev) {
      if (prev.sessionRef === null && sessionRef !== null) {
        prev.sessionRef = sessionRef;
      }
      if (prev.status === "working" || prev.status === "blocked") {
        prev.status = "done";
      }
      prev.completionSeq = undefined;
      prev.lastAssistantAt = undefined;
      if (paseoAgentId !== undefined) {
        prev.paseoAgentId = paseoAgentId;
      }
    } else {
      this.baselines.set(terminalId, {
        sessionRef,
        agentKind: null,
        status: "done",
        stateChangeSeq: null,
        observedAt: null,
        completionSeq: undefined,
        lastAssistantAt: undefined,
        paseoAgentId: paseoAgentId ?? null,
      });
    }
    const effectiveAgentId = paseoAgentId ?? prev?.paseoAgentId ?? null;
    if (this.isViewing(terminalId, effectiveAgentId)) {
      log.debug(
        "finished_unseen_suppressed",
        { terminalId, trigger: "markTurnCompleted", reason: "active_viewer" },
        { key: `suppressed:${terminalId}` },
      );
      return false;
    }
    observability.recordUnseenTrigger("markTurnCompleted");
    log.info("finished_unseen_marked", { terminalId, trigger: "markTurnCompleted" });
    return this.markEntryUnseen(terminalId, sessionRef, prev?.agentKind ?? null);
  }

  /**
   * Update an active-viewer lease for a terminal and/or Paseo agent.
   * Setting `viewing: true` also clears unseen state for `terminalId` (if provided).
   * Setting `viewing: false` removes only `viewerId`'s lease, preserving other viewers.
   */
  setViewing(input: SetViewingInput): boolean {
    return this.leases.setViewing(input);
  }

  /**
   * Acquire a connection-bound active-viewer lease that stays active until `release()` is called (or the pane
   * dies / switches session). Clears existing unseen entries and supports late terminal attachment via
   * `attachTerminal()` when `agentId -> terminalId` resolves asynchronously.
   */
  acquireViewingLease(input: AcquireViewingLeaseInput): ViewingLeaseHandle {
    return this.leases.acquireViewingLease(input);
  }

  /** True if any unexpired viewer lease matches `terminalId` or `paseoAgentId`. */
  isViewing(terminalId: string, paseoAgentId?: string | null): boolean {
    return this.leases.isViewing(terminalId, paseoAgentId);
  }

  /** Strictly read-only check for whether any unexpired viewer lease matches `terminalId` or `paseoAgentId`. */
  hasActiveViewerLease(terminalId: string, paseoAgentId?: string | null): boolean {
    return this.leases.hasActiveViewerLease(terminalId, paseoAgentId);
  }

  /** Lightweight privacy-safe summary of active viewer leases and unseen entry count for diagnostics. */
  diagnosticsSummary(): {
    activeViewerLeases: number;
    activeSubscriptionLeases: number;
    unseenCount: number;
  } {
    const leases = this.leases.diagnosticsSummary();
    return {
      ...leases,
      unseenCount: this.entries.size,
    };
  }

  /** Clear all unseen entries for `terminalId`. Returns `true` if any entry was removed. */
  clearTerminal(terminalId: string): boolean {
    if (!terminalId) return false;
    this.invalidateBaselineSignals(terminalId);
    this.persistence.recordClearBeforeLoad(terminalId);
    let cleared = false;
    for (const [key, entry] of this.entries) {
      if (entry.terminalId === terminalId) {
        this.entries.delete(key);
        cleared = true;
      }
    }
    if (cleared) {
      log.debug("finished_unseen_cleared", { terminalId, cleared });
      this.persistence.schedulePersist();
      this.notifyChange();
    }
    return cleared;
  }

  /** Clear unseen entries for a Paseo agent by resolving its `terminalId`. */
  clearAgent(agentId: string, resolveTerminalId: (agentId: string) => string | null | undefined): boolean {
    if (!agentId) return false;
    const terminalId = resolveTerminalId(agentId) ?? this.leases.getHintedTerminal(agentId);
    return terminalId ? this.clearTerminal(terminalId) : false;
  }

  /**
   * Prune unseen entries, stale baselines, stale agent-terminal hints, and expired/dead viewer leases.
   * Terminal-scoped state is pruned ONLY for backends proven healthy; a partial backend outage or
   * disabled backend never wipes state belonging to that backend. A remote machine (`hc:<machine>/…`, `rex:<host>/…`)
   * with no pane in the listing counts as unreachable, so its state is kept too.
   *
   * An unseen entry or baseline goes only when its pane has left the listing, or the pane now runs a different session
   * (or, for a session-less entry, a different kind of agent). A pane listed without a detected agent (`plain`) keeps
   * them: its agent may have exited, but detection may as well have failed (a failed process scan, an offline remote).
   */
  prune(liveAgents: Iterable<LivePaneIdentity>, healthyBackends: ReadonlySet<BackendKind> | "all"): number {
    const currentNow = this.now();
    const liveWithAgent = new Map<string, LivePaneIdentity>();
    const allLiveTerminals = new Set<string>();
    const liveRemoteGroups = new Set<string>();
    for (const agent of liveAgents) {
      if (!agent.terminalId) continue;
      allLiveTerminals.add(agent.terminalId);
      const group = remoteGroupOf(agent.terminalId);
      if (group) liveRemoteGroups.add(group);
      if (agent.plain) {
        this.leases.recordPlainPane(agent.terminalId, currentNow, this.baselines.get(agent.terminalId)?.sessionRef ?? null);
        continue;
      }
      this.leases.clearPlainPane(agent.terminalId);
      liveWithAgent.set(agent.terminalId, agent);
    }

    const mayPrune = (terminalId: string): boolean => {
      if (healthyBackends !== "all") {
        const backend = backendKindOfTerminalId(terminalId);
        if (backend === undefined || !healthyBackends.has(backend)) return false;
      }
      const group = remoteGroupOf(terminalId);
      return group === null || liveRemoteGroups.has(group);
    };

    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (!mayPrune(entry.terminalId)) continue;
      const live = liveWithAgent.get(entry.terminalId);
      const gone = !allLiveTerminals.has(entry.terminalId);
      if (gone || (live !== undefined && entryContradicts(entry, live, this.same))) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    for (const terminalId of this.baselines.keys()) {
      if (mayPrune(terminalId) && !allLiveTerminals.has(terminalId)) {
        this.baselines.delete(terminalId);
      }
    }
    this.leases.pruneViewers({ currentNow, allLiveTerminals, liveWithAgent, mayPrune });
    if (removed > 0) {
      this.persistence.schedulePersist();
      this.notifyChange();
    }
    return removed;
  }

  /** Drop the session-less unseen entries of `terminalId`: nothing ties them to the agent that runs there now. */
  private dropSessionlessEntries(terminalId: string): void {
    let dropped = false;
    for (const [key, entry] of this.entries) {
      if (entry.terminalId === terminalId && entry.sessionRef === null) {
        this.entries.delete(key);
        dropped = true;
      }
    }
    if (dropped) {
      this.persistence.schedulePersist();
      this.notifyChange();
    }
  }

  private invalidateBaselineSignals(terminalId: string): void {
    const baseline = this.baselines.get(terminalId);
    if (!baseline) return;
    baseline.completionSeq = undefined;
    baseline.lastAssistantAt = undefined;
  }

  private notifyChange(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch (err) {
        // Never allow a listener error to disrupt unseen state mutations.
        const errorCode = extractErrorCode(err);
        log.warn("finished_unseen_notify_failed", { errorCode }, { key: `notify_failed:${errorCode}` });
      }
    }
  }

  private notifyViewerLeaseChange(): void {
    for (const listener of [...this.viewerLeaseListeners]) {
      try {
        listener();
      } catch (err) {
        // Never allow a listener error to disrupt viewer-lease state mutations.
        const errorCode = extractErrorCode(err);
        log.warn("finished_unseen_viewer_notify_failed", { errorCode }, { key: `viewer_notify_failed:${errorCode}` });
      }
    }
  }

  private markEntryUnseen(terminalId: string, sessionRef: AgentSessionRef | null, agentKind: string | null): boolean {
    const key = paneSessionKey(terminalId, sessionRef);
    const finishedAt = new Date(this.now()).toISOString();
    const known = this.entryKey(terminalId, sessionRef);
    const existing = this.entries.get(known);
    this.entries.delete(known);
    this.entries.set(key, agentKind ? { terminalId, sessionRef, finishedAt, agentKind } : { terminalId, sessionRef, finishedAt });
    const evicted = this.evictOverflow() > 0;
    if (!existing || existing.finishedAt !== finishedAt || existing.agentKind !== (agentKind ?? undefined)) {
      this.persistence.schedulePersist();
    }
    if (!existing || existing.agentKind !== (agentKind ?? undefined) || evicted) {
      this.notifyChange();
    }
    return true;
  }

  /** The key `(terminalId, sessionRef)` is stored under, which may write the same session another way. */
  private entryKey(terminalId: string, sessionRef: AgentSessionRef | null): string {
    const key = paneSessionKey(terminalId, sessionRef);
    if (this.entries.has(key)) return key;
    for (const [other, entry] of this.entries) {
      if (entry.terminalId === terminalId && this.same(entry.sessionRef, sessionRef)) return other;
    }
    return key;
  }

  private evictOverflow(): number {
    let evicted = 0;
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
      evicted += 1;
    }
    if (evicted > 0) {
      log.warn("finished_unseen_overflow_evicted", { count: evicted });
    }
    return evicted;
  }

  /** Test/cleanup helper: remove persisted file if present. */
  deleteFile(): Promise<void> {
    return this.persistence.deleteFile();
  }
}
