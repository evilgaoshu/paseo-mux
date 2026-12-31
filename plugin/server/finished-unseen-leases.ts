import type { AgentSessionRef } from "./backend/protocol.js";
import { sameRef } from "./binding.js";
import {
  MAX_VIEWER_SEQS,
  PLAIN_PANE_VIEWER_GRACE_MS,
  VIEWER_SEQ_RETENTION_MS,
  type AcquireViewingLeaseInput,
  type LivePaneIdentity,
  type PaneBaseline,
  type SameSession,
  type SetViewingInput,
  type ViewingLeaseHandle,
} from "./finished-unseen-identity.js";

export interface PlainPaneRecord {
  since: number;
  sessionRef: AgentSessionRef | null;
}

export interface ViewerSeqRecord {
  seq: number;
  at: number;
}

export interface ViewerLeaseTrackerOptions {
  now: () => number;
  viewerLeaseTtlMs: number;
  baselines: ReadonlyMap<string, PaneBaseline>;
  clearTerminal: (terminalId: string) => boolean;
  invalidateBaselineSignals: (terminalId: string) => void;
  onLeaseRemoved?: () => void;
  viewerLeases?: Map<string, Map<string, number>>;
  subscriptionLeases?: Map<string, Set<string>>;
  agentTerminalHint?: Map<string, string>;
  plainSince?: Map<string, PlainPaneRecord>;
  detachedAgents?: Map<string, Set<string>>;
  viewerSeqs?: Map<string, ViewerSeqRecord>;
  /** Literal equality by default. */
  sameSession?: SameSession;
}

export interface PruneViewersInput {
  currentNow: number;
  allLiveTerminals: ReadonlySet<string>;
  liveWithAgent: ReadonlyMap<string, LivePaneIdentity>;
  mayPrune: (terminalId: string) => boolean;
}

/**
 * Tracks active-viewer leases (both TTL-based `setViewing` leases and connection-bound `acquireViewingLease` handles),
 * monotonic per-viewer sequence ordering, plain-pane grace periods, and agent-to-terminal reachability.
 */
export class ViewerLeaseTracker {
  private readonly now: () => number;
  private readonly viewerLeaseTtlMs: number;
  private readonly baselines: ReadonlyMap<string, PaneBaseline>;
  private readonly clearTerminal: (terminalId: string) => boolean;
  private readonly invalidateBaselineSignals: (terminalId: string) => void;
  private readonly onLeaseRemoved?: () => void;

  /** Active viewing leases: targetKey (`terminal:<id>` or `agent:<id>`) -> (viewerId -> expiresAtMs). */
  private readonly viewerLeases: Map<string, Map<string, number>>;
  /** Connection-bound active viewing leases: targetKey (`terminal:<id>` or `agent:<id>`) -> Set<leaseId>. */
  private readonly subscriptionLeases: Map<string, Set<string>>;
  /** Best-effort link from `agentId` to `terminalId` observed during `setViewing`, so release clears both targets. */
  private readonly agentTerminalHint: Map<string, string>;
  /** Live panes currently reported as plain: when they turned plain, and the session they last ran. */
  private readonly plainSince: Map<string, PlainPaneRecord>;
  /**
   * terminalId -> agent IDs whose views were dropped from that pane because its agent exited or its session changed.
   * Such an agent can't lease the pane again (its chat may still be bound there) unless it is again the pane's owner.
   */
  private readonly detachedAgents: Map<string, Set<string>>;
  /** viewerId -> the last applied `seq` and when it was applied (see {@link SetViewingInput.seq}). */
  private readonly viewerSeqs: Map<string, ViewerSeqRecord>;
  private readonly sameSession: SameSession;

  constructor(options: ViewerLeaseTrackerOptions) {
    this.now = options.now;
    this.viewerLeaseTtlMs = options.viewerLeaseTtlMs;
    this.baselines = options.baselines;
    this.clearTerminal = options.clearTerminal;
    this.invalidateBaselineSignals = options.invalidateBaselineSignals;
    this.onLeaseRemoved = options.onLeaseRemoved;
    this.viewerLeases = options.viewerLeases ?? new Map();
    this.subscriptionLeases = options.subscriptionLeases ?? new Map();
    this.agentTerminalHint = options.agentTerminalHint ?? new Map();
    this.plainSince = options.plainSince ?? new Map();
    this.detachedAgents = options.detachedAgents ?? new Map();
    this.viewerSeqs = options.viewerSeqs ?? new Map();
    this.sameSession = options.sameSession ?? sameRef;
  }

  /**
   * Update an active-viewer lease for a terminal and/or Paseo agent.
   * Setting `viewing: true` also clears unseen state for `terminalId` (if provided).
   * Setting `viewing: false` removes only `viewerId`'s lease, preserving other viewers.
   */
  setViewing(input: SetViewingInput): boolean {
    const vid = input.viewerId?.trim() || "default";
    const matchedTerminals = new Set<string>();
    const currentNow = this.now();
    if (input.viewerId && typeof input.seq === "number" && Number.isFinite(input.seq)) {
      const last = this.viewerSeqs.get(vid);
      if (last && input.seq <= last.seq) return false;
      this.viewerSeqs.delete(vid);
      this.viewerSeqs.set(vid, { seq: input.seq, at: currentNow });
      while (this.viewerSeqs.size > MAX_VIEWER_SEQS) {
        const oldest = this.viewerSeqs.keys().next().value;
        if (oldest === undefined) break;
        this.viewerSeqs.delete(oldest);
      }
    }
    const agentId = input.agentId;
    // An agent's view only reaches panes still running its session: not a pane plain past the grace, nor one whose
    // session changed under it (see `detachedAgents`).
    const reachable = (terminalId: string): boolean => !agentId || this.agentMayViewTerminal(agentId, terminalId, currentNow);
    if (input.terminalId && reachable(input.terminalId)) matchedTerminals.add(input.terminalId);
    if (agentId) {
      for (const tid of this.findTerminalIdsForAgent(agentId)) {
        if (reachable(tid)) matchedTerminals.add(tid);
      }
    }
    if (agentId && input.terminalId && matchedTerminals.has(input.terminalId)) {
      this.agentTerminalHint.set(agentId, input.terminalId);
    }

    const targetKeys: string[] = [];
    for (const tid of matchedTerminals) targetKeys.push(`terminal:${tid}`);
    if (input.agentId) targetKeys.push(`agent:${input.agentId}`);

    if (input.viewing) {
      const expiresAt = currentNow + this.viewerLeaseTtlMs;
      for (const target of targetKeys) {
        let viewers = this.viewerLeases.get(target);
        if (!viewers) {
          viewers = new Map();
          this.viewerLeases.set(target, viewers);
        }
        viewers.set(vid, expiresAt);
      }
      let cleared = false;
      for (const tid of matchedTerminals) {
        if (this.clearTerminal(tid)) cleared = true;
        if (input.settled) {
          const baseline = this.baselines.get(tid);
          if (baseline && (baseline.status === "working" || baseline.status === "blocked")) {
            baseline.status = "done";
          }
        }
      }
      return cleared;
    }

    let removed = false;
    for (const target of targetKeys) {
      const viewers = this.viewerLeases.get(target);
      if (!viewers) continue;
      if (viewers.delete(vid)) removed = true;
      if (viewers.size === 0) this.viewerLeases.delete(target);
    }
    // Invalidate stale seq/timestamp baselines so turns watched while viewing don't falsely trigger
    // on the next overview, while keeping `status` intact so leaving while still `working` still triggers later.
    for (const tid of matchedTerminals) {
      this.invalidateBaselineSignals(tid);
    }
    if (removed) this.onLeaseRemoved?.();
    return false;
  }

  /**
   * Acquire a connection-bound active-viewer lease that stays active until `release()` is called (or the pane
   * dies / switches session). Clears existing unseen entries and supports late terminal attachment via
   * `attachTerminal()` when `agentId -> terminalId` resolves asynchronously.
   */
  acquireViewingLease(input: AcquireViewingLeaseInput): ViewingLeaseHandle {
    const { terminalId, agentId, settled, leaseId } = input;
    const currentNow = this.now();
    const attachedKeys = new Set<string>();
    const attachedTerminals = new Set<string>();
    let released = false;

    const addLeaseKey = (key: string): void => {
      let leases = this.subscriptionLeases.get(key);
      if (!leases) {
        leases = new Set();
        this.subscriptionLeases.set(key, leases);
      }
      leases.add(leaseId);
      attachedKeys.add(key);
    };

    const advanceSettledBaseline = (tid: string): void => {
      const baseline = this.baselines.get(tid);
      if (baseline && (baseline.status === "working" || baseline.status === "blocked")) {
        baseline.status = "done";
      }
    };

    const matchedTerminals = new Set<string>();
    const reachable = (tid: string): boolean => !agentId || this.agentMayViewTerminal(agentId, tid, currentNow);
    if (terminalId && reachable(terminalId)) matchedTerminals.add(terminalId);
    if (agentId) {
      for (const tid of this.findTerminalIdsForAgent(agentId)) {
        if (reachable(tid)) matchedTerminals.add(tid);
      }
    }
    if (agentId && terminalId && matchedTerminals.has(terminalId)) {
      this.agentTerminalHint.set(agentId, terminalId);
    }

    if (agentId) {
      addLeaseKey(`agent:${agentId}`);
    }
    let cleared = false;
    for (const tid of matchedTerminals) {
      addLeaseKey(`terminal:${tid}`);
      attachedTerminals.add(tid);
      if (this.clearTerminal(tid)) cleared = true;
      if (settled) advanceSettledBaseline(tid);
    }

    const attachTerminal = (tid: string, options?: { settled?: boolean }): boolean => {
      if (released || !tid) return false;
      const attachNow = this.now();
      if (agentId && !this.agentMayViewTerminal(agentId, tid, attachNow)) return false;
      if (agentId) {
        this.agentTerminalHint.set(agentId, tid);
      }
      addLeaseKey(`terminal:${tid}`);
      attachedTerminals.add(tid);
      const didClear = this.clearTerminal(tid);
      if (options?.settled) advanceSettledBaseline(tid);
      return didClear;
    };

    const release = (): void => {
      if (released) return;
      released = true;
      const terminalsToInvalidate = new Set<string>();
      for (const tid of attachedTerminals) {
        if (this.subscriptionLeases.get(`terminal:${tid}`)?.has(leaseId)) {
          terminalsToInvalidate.add(tid);
        }
      }
      if (agentId) {
        const releaseNow = this.now();
        for (const tid of this.findTerminalIdsForAgent(agentId)) {
          if (this.agentMayViewTerminal(agentId, tid, releaseNow)) {
            terminalsToInvalidate.add(tid);
          }
        }
      }
      let removed = false;
      for (const key of attachedKeys) {
        const leases = this.subscriptionLeases.get(key);
        if (!leases) continue;
        if (leases.delete(leaseId)) removed = true;
        if (leases.size === 0) this.subscriptionLeases.delete(key);
      }
      for (const tid of terminalsToInvalidate) {
        this.invalidateBaselineSignals(tid);
      }
      if (removed) this.onLeaseRemoved?.();
    };

    return { cleared, attachTerminal, release };
  }

  /** True if any unexpired viewer lease matches `terminalId` or `paseoAgentId`. */
  isViewing(terminalId: string, paseoAgentId?: string | null): boolean {
    const currentNow = this.now();
    if (this.hasActiveLease(`terminal:${terminalId}`, currentNow)) return true;
    if (paseoAgentId && this.hasActiveLease(`agent:${paseoAgentId}`, currentNow)) return true;
    return false;
  }

  /**
   * Strictly read-only check for whether any unexpired viewer lease matches `terminalId` or `paseoAgentId`.
   * Never mutates lease maps (does not prune expired entries, create, or extend leases).
   */
  hasActiveViewerLease(terminalId: string, paseoAgentId?: string | null): boolean {
    const currentNow = this.now();
    if (terminalId && this.hasActiveLeaseReadOnly(`terminal:${terminalId}`, currentNow)) return true;
    if (paseoAgentId && this.hasActiveLeaseReadOnly(`agent:${paseoAgentId}`, currentNow)) return true;
    return false;
  }

  getHintedTerminal(agentId: string): string | undefined {
    return this.agentTerminalHint.get(agentId);
  }

  /** Lightweight privacy-safe lease counts for diagnostics; prunes expired TTL leases first. */
  diagnosticsSummary(): { activeViewerLeases: number; activeSubscriptionLeases: number } {
    const currentNow = this.now();
    let activeViewerLeases = 0;
    for (const [targetKey, viewers] of this.viewerLeases) {
      for (const [viewerId, expiresAt] of viewers) {
        if (expiresAt > currentNow) {
          activeViewerLeases += 1;
        } else {
          viewers.delete(viewerId);
        }
      }
      if (viewers.size === 0) {
        this.viewerLeases.delete(targetKey);
      }
    }
    const activeSubLeaseIds = new Set<string>();
    for (const [targetKey, leases] of this.subscriptionLeases) {
      if (leases.size === 0) {
        this.subscriptionLeases.delete(targetKey);
        continue;
      }
      for (const leaseId of leases) activeSubLeaseIds.add(leaseId);
    }
    return {
      activeViewerLeases,
      activeSubscriptionLeases: activeSubLeaseIds.size,
    };
  }

  /**
   * Consume any recorded plain-pane period when an agent reappears on `terminalId`.
   * Drops terminal viewers if the session changed or the grace elapsed; returns `true` when the grace elapsed.
   */
  consumePlainPane(terminalId: string, sessionRef: AgentSessionRef | null, ownerAgentId: string | null): boolean {
    const plain = this.plainSince.get(terminalId);
    if (!plain) return false;
    this.plainSince.delete(terminalId);
    const newSession = plain.sessionRef !== null && sessionRef !== null && !this.sameSession(plain.sessionRef, sessionRef);
    const stale = this.now() - plain.since >= PLAIN_PANE_VIEWER_GRACE_MS;
    if (newSession || stale) {
      this.forgetTerminalViewers(terminalId, ownerAgentId);
    }
    return stale;
  }

  recordPlainPane(terminalId: string, currentNow: number, sessionRef: AgentSessionRef | null): void {
    if (!this.plainSince.has(terminalId)) {
      this.plainSince.set(terminalId, { since: currentNow, sessionRef });
    }
  }

  clearPlainPane(terminalId: string): void {
    this.plainSince.delete(terminalId);
  }

  /**
   * The pane now runs a different agent/session: drop its `terminal:<id>` leases and every other agent's hint to it,
   * and detach those agents so their (still bound) chats can't lease it again. `ownerAgentId`, when known, keeps its
   * hint: its `agent:<id>` lease still covers the pane through the baseline's `paseoAgentId`.
   */
  forgetTerminalViewers(terminalId: string, ownerAgentId: string | null): void {
    const removedViewer = this.viewerLeases.delete(`terminal:${terminalId}`);
    const removedSub = this.subscriptionLeases.delete(`terminal:${terminalId}`);
    for (const [agentId, hinted] of this.agentTerminalHint) {
      if (hinted !== terminalId || agentId === ownerAgentId) continue;
      this.agentTerminalHint.delete(agentId);
      this.detachAgent(terminalId, agentId);
    }
    if (removedViewer || removedSub) this.onLeaseRemoved?.();
  }

  pruneViewers({ currentNow, allLiveTerminals, liveWithAgent, mayPrune }: PruneViewersInput): void {
    // Viewer state survives a pane that is live with an agent, or plain only briefly (a detection gap).
    const keepsViewers = (terminalId: string): boolean =>
      liveWithAgent.has(terminalId) || (allLiveTerminals.has(terminalId) && !this.isStalePlain(terminalId, currentNow));

    for (const terminalId of [...this.plainSince.keys(), ...this.detachedAgents.keys()]) {
      if (mayPrune(terminalId) && !allLiveTerminals.has(terminalId)) {
        this.plainSince.delete(terminalId);
        this.detachedAgents.delete(terminalId);
      }
    }
    for (const [agentId, terminalId] of this.agentTerminalHint) {
      if (mayPrune(terminalId) && !keepsViewers(terminalId)) {
        this.agentTerminalHint.delete(agentId);
        // Still live but plain past the grace: the agent exited, so its chat must not re-lease the pane.
        if (allLiveTerminals.has(terminalId)) this.detachAgent(terminalId, agentId);
      }
    }
    let removed = false;
    for (const [targetKey, viewers] of this.viewerLeases) {
      if (targetKey.startsWith("terminal:")) {
        const terminalId = targetKey.slice("terminal:".length);
        if (mayPrune(terminalId) && !keepsViewers(terminalId)) {
          this.viewerLeases.delete(targetKey);
          removed = true;
          continue;
        }
      }
      for (const [viewerId, expiresAt] of viewers) {
        if (expiresAt <= currentNow) {
          viewers.delete(viewerId);
          removed = true;
        }
      }
      if (viewers.size === 0) {
        this.viewerLeases.delete(targetKey);
      }
    }
    for (const targetKey of [...this.subscriptionLeases.keys()]) {
      if (!targetKey.startsWith("terminal:")) continue;
      const terminalId = targetKey.slice("terminal:".length);
      if (mayPrune(terminalId) && !keepsViewers(terminalId)) {
        this.subscriptionLeases.delete(targetKey);
        removed = true;
      }
    }
    for (const [viewerId, { at }] of this.viewerSeqs) {
      if (currentNow < at || currentNow - at >= VIEWER_SEQ_RETENTION_MS) this.viewerSeqs.delete(viewerId);
    }
    if (removed) this.onLeaseRemoved?.();
  }

  private isStalePlain(terminalId: string, currentNow: number): boolean {
    const plain = this.plainSince.get(terminalId);
    return plain !== undefined && currentNow - plain.since >= PLAIN_PANE_VIEWER_GRACE_MS;
  }

  private agentMayViewTerminal(agentId: string, terminalId: string, currentNow: number): boolean {
    if (this.isStalePlain(terminalId, currentNow)) return false;
    const detached = this.detachedAgents.get(terminalId);
    if (!detached?.has(agentId)) return true;
    // Re-attached once the pane's current session is reconciled to this agent again.
    if (this.baselines.get(terminalId)?.paseoAgentId !== agentId) return false;
    detached.delete(agentId);
    if (detached.size === 0) this.detachedAgents.delete(terminalId);
    return true;
  }

  private detachAgent(terminalId: string, agentId: string): void {
    let detached = this.detachedAgents.get(terminalId);
    if (!detached) {
      detached = new Set();
      this.detachedAgents.set(terminalId, detached);
    }
    detached.add(agentId);
  }

  private findTerminalIdsForAgent(agentId: string): string[] {
    const out = new Set<string>();
    const hinted = this.agentTerminalHint.get(agentId);
    if (hinted) out.add(hinted);
    for (const [terminalId, baseline] of this.baselines) {
      if (baseline.paseoAgentId === agentId) out.add(terminalId);
    }
    return [...out];
  }

  private hasActiveLease(targetKey: string, currentNow: number): boolean {
    const subLeases = this.subscriptionLeases.get(targetKey);
    if (subLeases && subLeases.size > 0) return true;
    const viewers = this.viewerLeases.get(targetKey);
    if (!viewers) return false;
    let active = false;
    for (const [viewerId, expiresAt] of viewers) {
      if (expiresAt > currentNow) {
        active = true;
      } else {
        viewers.delete(viewerId);
      }
    }
    if (viewers.size === 0) this.viewerLeases.delete(targetKey);
    return active;
  }

  private hasActiveLeaseReadOnly(targetKey: string, currentNow: number): boolean {
    const subLeases = this.subscriptionLeases.get(targetKey);
    if (subLeases && subLeases.size > 0) return true;
    const viewers = this.viewerLeases.get(targetKey);
    if (!viewers) return false;
    for (const expiresAt of viewers.values()) {
      if (expiresAt > currentNow) return true;
    }
    return false;
  }
}
