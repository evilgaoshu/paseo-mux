import { rm } from "node:fs/promises";
import type { BackendKind } from "../shared/rpc.js";
import type { AgentSessionRef, AgentStatus } from "./backend/protocol.js";
import { isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId } from "./backend/composite.js";
import { sameRef } from "./binding.js";
import { readSafeJsonFile, writeQuotaCacheAtomic } from "./quota.js";

export const FINISHED_UNSEEN_VERSION = 1;
export const DEFAULT_VIEWER_LEASE_TTL_MS = 45_000;
export const MAX_FINISHED_UNSEEN_ENTRIES = 256;
/**
 * How long a pane reported as plain (no agent detected) keeps the viewer state tied to it: its agent-terminal hints
 * and `terminal:<id>` leases. Covers a brief detection gap (launch_pending, a harness restart); past it the agent is
 * taken to have exited, so a later agent in the same pane is never treated as viewed by the old chat's viewer.
 */
export const PLAIN_PANE_VIEWER_GRACE_MS = 60_000;

export interface FinishedUnseenEntry {
  terminalId: string;
  sessionRef: AgentSessionRef | null;
  finishedAt: string;
}

export interface FinishedUnseenStoreOptions {
  /** Persisted JSON path (omit for in-memory only, e.g. in tests). */
  filePath?: string;
  /** Clock in ms (for tests); defaults to `Date.now`. */
  now?: () => number;
  /** Active-viewer lease TTL in ms; defaults to {@link DEFAULT_VIEWER_LEASE_TTL_MS}. */
  viewerLeaseTtlMs?: number;
  /** Maximum persisted entries before evicting the oldest; defaults to {@link MAX_FINISHED_UNSEEN_ENTRIES}. */
  maxEntries?: number;
}

export interface ObservePaneInput {
  terminalId: string;
  sessionRef: AgentSessionRef | null;
  status: AgentStatus;
  completionSeq?: number | null;
  /**
   * Newest assistant timestamp from the transcript.
   * `undefined` = transcript was not read on this call; `null` = transcript read with no assistant message.
   */
  lastAssistantAt?: string | null;
  paseoAgentId?: string | null;
  plain?: boolean;
}

export interface LivePaneIdentity {
  terminalId: string;
  sessionRef: AgentSessionRef | null;
  plain?: boolean;
}

export interface SetViewingInput {
  terminalId?: string;
  agentId?: string;
  viewing: boolean;
  viewerId?: string;
}

interface PaneBaseline {
  sessionRef: AgentSessionRef | null;
  status: AgentStatus;
  /** `undefined` = needs resync (adopt next observed value without triggering); `null` = observed with no completionSeq. */
  completionSeq: number | null | undefined;
  /** `undefined` = needs resync / transcript not read; `null` = transcript read with no assistant message. */
  lastAssistantAt: string | null | undefined;
  paseoAgentId: string | null;
}

interface PersistedPayload {
  version: 1;
  entries: FinishedUnseenEntry[];
}

/** Stable composite key identifying one `(terminalId, sessionRef)` pair. */
export function paneSessionKey(terminalId: string, sessionRef: AgentSessionRef | null): string {
  return sessionRef ? `${terminalId}\0${sessionRef.kind}:${sessionRef.value}` : terminalId;
}

/** Identify which terminal backend owns `terminalId`, or `undefined` for unprefixed test IDs. */
export function backendKindOfTerminalId(terminalId: string): BackendKind | undefined {
  if (isHerdrCoreBackendId(terminalId)) return "herdr-core";
  if (isRexBackendId(terminalId)) return "rex";
  if (isTmuxBackendId(terminalId)) return "tmux";
  return undefined;
}

function isLaterIso(next: string, prev: string | null): boolean {
  const nextMs = Date.parse(next);
  if (!Number.isFinite(nextMs)) return false;
  if (prev === null) return true;
  const prevMs = Date.parse(prev);
  if (!Number.isFinite(prevMs)) return true;
  return nextMs > prevMs;
}

function parseSessionRef(raw: unknown): AgentSessionRef | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if ((rec.kind !== "path" && rec.kind !== "id") || typeof rec.value !== "string" || !rec.value) {
    return undefined;
  }
  return { kind: rec.kind, value: rec.value };
}

function parsePersistedEntries(raw: Record<string, unknown> | null): { entries: FinishedUnseenEntry[]; clean: boolean } | null {
  if (!raw || raw.version !== FINISHED_UNSEEN_VERSION || !Array.isArray(raw.entries)) return null;
  const entries: FinishedUnseenEntry[] = [];
  let clean = true;
  for (const item of raw.entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      clean = false;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const terminalId = typeof rec.terminalId === "string" && rec.terminalId.length > 0 ? rec.terminalId : null;
    const sessionRef = parseSessionRef(rec.sessionRef);
    const finishedAt = typeof rec.finishedAt === "string" && Number.isFinite(Date.parse(rec.finishedAt)) ? rec.finishedAt : null;
    if (!terminalId || sessionRef === undefined || !finishedAt) {
      clean = false;
      continue;
    }
    entries.push({ terminalId, sessionRef, finishedAt });
  }
  return { entries, clean };
}

/**
 * Server-side store tracking background panes that finished a turn while unseen by the user.
 *
 * - Keyed by `(terminalId, sessionRef)` via {@link paneSessionKey}.
 * - Persists atomically to `filePath` when provided; stays strictly in-memory when omitted.
 * - Maintains short-lived per-viewer active-viewing leases so completions while a user is actively
 *   viewing a pane/chat are never marked unseen, without one viewer closing clobbering another.
 */
export class FinishedUnseenStore {
  private readonly filePath: string | null;
  private readonly now: () => number;
  private readonly viewerLeaseTtlMs: number;
  private readonly maxEntries: number;

  /** Unseen entries keyed by `paneSessionKey`, ordered oldest -> newest for eviction. */
  private readonly entries = new Map<string, FinishedUnseenEntry>();
  /** Per-terminal in-memory baseline for edge-triggered completion detection. */
  private readonly baselines = new Map<string, PaneBaseline>();
  /** Active viewing leases: targetKey (`terminal:<id>` or `agent:<id>`) -> (viewerId -> expiresAtMs). */
  private readonly viewerLeases = new Map<string, Map<string, number>>();
  /** Best-effort link from `agentId` to `terminalId` observed during `setViewing`, so release clears both targets. */
  private readonly agentTerminalHint = new Map<string, string>();
  /** Live panes currently reported as plain: when they turned plain, and the session they last ran. */
  private readonly plainSince = new Map<string, { since: number; sessionRef: AgentSessionRef | null }>();
  /**
   * terminalId -> agent IDs whose views were dropped from that pane because its agent exited or its session changed.
   * Such an agent can't lease the pane again (its chat may still be bound there) unless it is again the pane's owner.
   */
  private readonly detachedAgents = new Map<string, Set<string>>();

  private loaded: boolean;
  private loadPromise: Promise<void> | null = null;
  private readonly clearedTerminalsBeforeLoad = new Set<string>();
  private writeQueue: Promise<void> = Promise.resolve();
  private lastSavedJson: string | null = null;
  private persistScheduled = false;

  constructor(options: FinishedUnseenStoreOptions = {}) {
    this.filePath = options.filePath ?? null;
    this.now = options.now ?? Date.now;
    this.viewerLeaseTtlMs = Math.max(1, options.viewerLeaseTtlMs ?? DEFAULT_VIEWER_LEASE_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_FINISHED_UNSEEN_ENTRIES);
    this.loaded = this.filePath === null;
  }

  /** Lazy one-time load from `filePath` (safe against symlinks, FIFOs, and corrupt JSON). */
  async load(): Promise<void> {
    if (this.loaded || !this.filePath) return;
    if (this.loadPromise) return this.loadPromise;
    const filePath = this.filePath;
    this.loadPromise = (async () => {
      const raw = await readSafeJsonFile(filePath);
      const parsed = parsePersistedEntries(raw);
      if (parsed) {
        const sorted = [...parsed.entries].sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt));
        const capped = sorted.length > this.maxEntries ? sorted.slice(sorted.length - this.maxEntries) : sorted;
        // Merge persisted entries beneath any mutations that happened before load resolved.
        const preExisting = new Map(this.entries);
        let droppedByPreLoadClear = false;
        this.entries.clear();
        for (const entry of capped) {
          if (this.clearedTerminalsBeforeLoad.has(entry.terminalId)) {
            droppedByPreLoadClear = true;
            continue;
          }
          const key = paneSessionKey(entry.terminalId, entry.sessionRef);
          this.entries.set(key, entry);
        }
        for (const [key, entry] of preExisting) {
          this.entries.delete(key);
          this.entries.set(key, entry);
        }
        this.evictOverflow();
        const hadPreExisting = preExisting.size > 0 || droppedByPreLoadClear;
        if (parsed.clean && sorted.length <= this.maxEntries && !hadPreExisting) {
          this.lastSavedJson = this.serializeCurrent();
        }
        this.clearedTerminalsBeforeLoad.clear();
        this.loaded = true;
        if (droppedByPreLoadClear) {
          this.schedulePersist();
        }
      } else {
        // Missing, symlink, or corrupt file: treat disk as empty until a real state change occurs.
        this.lastSavedJson = JSON.stringify({ version: FINISHED_UNSEEN_VERSION, entries: [] } satisfies PersistedPayload);
        this.clearedTerminalsBeforeLoad.clear();
        this.loaded = true;
      }
    })().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  /** Wait for any pending load and serialized disk writes to settle (for deterministic tests). */
  async flush(): Promise<void> {
    if (this.loadPromise) await this.loadPromise;
    await this.writeQueue;
  }

  /** True if `(terminalId, sessionRef)` currently has a finished-unseen entry. */
  isUnseen(terminalId: string, sessionRef: AgentSessionRef | null): boolean {
    return this.entries.has(paneSessionKey(terminalId, sessionRef));
  }

  /** Snapshot of currently unseen entries (for inspection/tests). */
  listEntries(): FinishedUnseenEntry[] {
    return [...this.entries.values()];
  }

  /**
   * Observe one pane snapshot from either the background state loop or `mux.overview`.
   * Returns `true` if this observation newly marked the pane as finished-unseen.
   */
  observePane(input: ObservePaneInput): boolean {
    if (input.plain || !input.terminalId) return false;
    const { terminalId, sessionRef, status, paseoAgentId } = input;
    const incomingSeq: number | null | undefined =
      input.completionSeq === undefined
        ? undefined
        : typeof input.completionSeq === "number" && Number.isFinite(input.completionSeq)
          ? input.completionSeq
          : null;
    const incomingLastAssistantAt = input.lastAssistantAt;
    const prev = this.baselines.get(terminalId);

    // First sight of this terminal: record baseline only; never mark unseen on startup,
    // but clear any persisted unseen entry if the pane is actively working/blocked.
    if (!prev) {
      // Back from plain: a long gap or a different session means a new agent, so earlier views no longer apply.
      const plain = this.plainSince.get(terminalId);
      if (plain) {
        this.plainSince.delete(terminalId);
        const newSession = plain.sessionRef !== null && sessionRef !== null && !sameRef(plain.sessionRef, sessionRef);
        if (newSession || this.now() - plain.since >= PLAIN_PANE_VIEWER_GRACE_MS) {
          this.forgetTerminalViewers(terminalId, paseoAgentId ?? null);
        }
      }
      if (status === "working" || status === "blocked") {
        this.clearTerminal(terminalId);
      }
      this.baselines.set(terminalId, {
        sessionRef,
        status,
        completionSeq: incomingSeq ?? null,
        lastAssistantAt: incomingLastAssistantAt,
        paseoAgentId: paseoAgentId ?? null,
      });
      return false;
    }

    // Session switch: reset baseline (old session's unseen entry stops matching and will be pruned).
    if (prev.sessionRef !== null && !sameRef(prev.sessionRef, sessionRef)) {
      this.forgetTerminalViewers(terminalId, paseoAgentId !== undefined ? paseoAgentId : prev.paseoAgentId);
      if (status === "working" || status === "blocked") {
        this.clearTerminal(terminalId);
      }
      this.baselines.set(terminalId, {
        sessionRef,
        status,
        completionSeq: incomingSeq ?? null,
        lastAssistantAt: incomingLastAssistantAt,
        paseoAgentId: paseoAgentId ?? null,
      });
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
        this.schedulePersist();
      }
    }

    const mergedSeq = incomingSeq !== undefined ? incomingSeq : prev.completionSeq;
    const mergedLastAssistantAt = incomingLastAssistantAt !== undefined ? incomingLastAssistantAt : prev.lastAssistantAt;
    const mergedAgentId = paseoAgentId !== undefined ? paseoAgentId : prev.paseoAgentId;

    // Active work clears any unseen state for this terminal and advances the baseline.
    if (status === "working" || status === "blocked") {
      this.clearTerminal(terminalId);
      this.baselines.set(terminalId, {
        sessionRef,
        status,
        completionSeq: mergedSeq,
        lastAssistantAt: mergedLastAssistantAt,
        paseoAgentId: mergedAgentId,
      });
      return false;
    }

    let triggered = false;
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

      triggered = statusCompleted || seqCompleted || assistantCompleted;
    }

    this.baselines.set(terminalId, {
      sessionRef,
      status,
      completionSeq: mergedSeq,
      lastAssistantAt: mergedLastAssistantAt,
      paseoAgentId: mergedAgentId,
    });

    if (!triggered) return false;
    if (this.isViewing(terminalId, mergedAgentId)) {
      // A poll that did not read the transcript (e.g. sampleStates) suppressed this completion while viewing:
      // invalidate `lastAssistantAt` so a later overview after leaving won't compare against a pre-turn timestamp.
      if (incomingLastAssistantAt === undefined) {
        const current = this.baselines.get(terminalId);
        if (current) current.lastAssistantAt = undefined;
      }
      return false;
    }
    return this.markEntryUnseen(terminalId, sessionRef);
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
        status: "done",
        completionSeq: undefined,
        lastAssistantAt: undefined,
        paseoAgentId: paseoAgentId ?? null,
      });
    }
    const effectiveAgentId = paseoAgentId ?? prev?.paseoAgentId ?? null;
    if (this.isViewing(terminalId, effectiveAgentId)) return false;
    return this.markEntryUnseen(terminalId, sessionRef);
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
      }
      return cleared;
    }

    for (const target of targetKeys) {
      const viewers = this.viewerLeases.get(target);
      if (!viewers) continue;
      viewers.delete(vid);
      if (viewers.size === 0) this.viewerLeases.delete(target);
    }
    // Invalidate stale seq/timestamp baselines so turns watched while viewing don't falsely trigger
    // on the next overview, while keeping `status` intact so leaving while still `working` still triggers later.
    for (const tid of matchedTerminals) {
      this.invalidateBaselineSignals(tid);
    }
    return false;
  }

  /** True if any unexpired viewer lease matches `terminalId` or `paseoAgentId`. */
  isViewing(terminalId: string, paseoAgentId?: string | null): boolean {
    const currentNow = this.now();
    if (this.hasActiveLease(`terminal:${terminalId}`, currentNow)) return true;
    if (paseoAgentId && this.hasActiveLease(`agent:${paseoAgentId}`, currentNow)) return true;
    return false;
  }

  /** Clear all unseen entries for `terminalId`. Returns `true` if any entry was removed. */
  clearTerminal(terminalId: string): boolean {
    if (!terminalId) return false;
    this.invalidateBaselineSignals(terminalId);
    if (!this.loaded && this.filePath) {
      this.clearedTerminalsBeforeLoad.add(terminalId);
      void this.load();
    }
    let cleared = false;
    for (const [key, entry] of this.entries) {
      if (entry.terminalId === terminalId) {
        this.entries.delete(key);
        cleared = true;
      }
    }
    if (cleared) this.schedulePersist();
    return cleared;
  }

  /** Clear unseen entries for a Paseo agent by resolving its `terminalId`. */
  clearAgent(agentId: string, resolveTerminalId: (agentId: string) => string | null | undefined): boolean {
    if (!agentId) return false;
    const terminalId = resolveTerminalId(agentId) ?? this.agentTerminalHint.get(agentId);
    return terminalId ? this.clearTerminal(terminalId) : false;
  }

  /**
   * Prune unseen entries, stale baselines, stale agent-terminal hints, and expired/dead viewer leases.
   * Terminal-scoped state is pruned ONLY for backends proven healthy; a partial backend outage or
   * disabled backend never wipes state belonging to that backend.
   */
  prune(liveAgents: Iterable<LivePaneIdentity>, healthyBackends: ReadonlySet<BackendKind> | "all"): number {
    const currentNow = this.now();
    const liveKeys = new Set<string>();
    const liveTerminals = new Set<string>();
    const allLiveTerminals = new Set<string>();
    for (const agent of liveAgents) {
      if (!agent.terminalId) continue;
      allLiveTerminals.add(agent.terminalId);
      if (agent.plain) {
        if (!this.plainSince.has(agent.terminalId)) {
          // Read before the baseline is pruned below, so a return to a different session is recognisable.
          const sessionRef = this.baselines.get(agent.terminalId)?.sessionRef ?? null;
          this.plainSince.set(agent.terminalId, { since: currentNow, sessionRef });
        }
        continue;
      }
      this.plainSince.delete(agent.terminalId);
      liveKeys.add(paneSessionKey(agent.terminalId, agent.sessionRef));
      liveTerminals.add(agent.terminalId);
    }

    const isBackendHealthy = (terminalId: string): boolean => {
      if (healthyBackends === "all") return true;
      const backend = backendKindOfTerminalId(terminalId);
      return backend !== undefined && healthyBackends.has(backend);
    };
    // Viewer state survives a pane that is live with an agent, or plain only briefly (a detection gap).
    const keepsViewers = (terminalId: string): boolean =>
      liveTerminals.has(terminalId) || (allLiveTerminals.has(terminalId) && !this.isStalePlain(terminalId, currentNow));

    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (isBackendHealthy(entry.terminalId) && !liveKeys.has(key)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    for (const terminalId of this.baselines.keys()) {
      if (isBackendHealthy(terminalId) && !liveTerminals.has(terminalId)) {
        this.baselines.delete(terminalId);
      }
    }
    for (const terminalId of [...this.plainSince.keys(), ...this.detachedAgents.keys()]) {
      if (isBackendHealthy(terminalId) && !allLiveTerminals.has(terminalId)) {
        this.plainSince.delete(terminalId);
        this.detachedAgents.delete(terminalId);
      }
    }
    for (const [agentId, terminalId] of this.agentTerminalHint) {
      if (isBackendHealthy(terminalId) && !keepsViewers(terminalId)) {
        this.agentTerminalHint.delete(agentId);
        // Still live but plain past the grace: the agent exited, so its chat must not re-lease the pane.
        if (allLiveTerminals.has(terminalId)) this.detachAgent(terminalId, agentId);
      }
    }
    for (const [targetKey, viewers] of this.viewerLeases) {
      if (targetKey.startsWith("terminal:")) {
        const terminalId = targetKey.slice("terminal:".length);
        if (isBackendHealthy(terminalId) && !keepsViewers(terminalId)) {
          this.viewerLeases.delete(targetKey);
          continue;
        }
      }
      for (const [viewerId, expiresAt] of viewers) {
        if (expiresAt <= currentNow) {
          viewers.delete(viewerId);
        }
      }
      if (viewers.size === 0) {
        this.viewerLeases.delete(targetKey);
      }
    }
    if (removed > 0) this.schedulePersist();
    return removed;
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

  /**
   * The pane now runs a different agent/session: drop its `terminal:<id>` leases and every other agent's hint to it,
   * and detach those agents so their (still bound) chats can't lease it again. `ownerAgentId`, when known, keeps its
   * hint: its `agent:<id>` lease still covers the pane through the baseline's `paseoAgentId`.
   */
  private forgetTerminalViewers(terminalId: string, ownerAgentId: string | null): void {
    this.viewerLeases.delete(`terminal:${terminalId}`);
    for (const [agentId, hinted] of this.agentTerminalHint) {
      if (hinted !== terminalId || agentId === ownerAgentId) continue;
      this.agentTerminalHint.delete(agentId);
      this.detachAgent(terminalId, agentId);
    }
  }

  private invalidateBaselineSignals(terminalId: string): void {
    const baseline = this.baselines.get(terminalId);
    if (!baseline) return;
    baseline.completionSeq = undefined;
    baseline.lastAssistantAt = undefined;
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

  private markEntryUnseen(terminalId: string, sessionRef: AgentSessionRef | null): boolean {
    const key = paneSessionKey(terminalId, sessionRef);
    const finishedAt = new Date(this.now()).toISOString();
    const existing = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, { terminalId, sessionRef, finishedAt });
    this.evictOverflow();
    if (!existing || existing.finishedAt !== finishedAt) {
      this.schedulePersist();
    }
    return true;
  }

  private evictOverflow(): void {
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  private toPersistedData(): PersistedPayload {
    return {
      version: FINISHED_UNSEEN_VERSION,
      entries: [...this.entries.values()],
    };
  }

  private serializeCurrent(): string {
    return JSON.stringify(this.toPersistedData());
  }

  private schedulePersist(): void {
    if (!this.filePath || this.persistScheduled) return;
    this.persistScheduled = true;
    const filePath = this.filePath;
    this.writeQueue = this.writeQueue.then(async () => {
      this.persistScheduled = false;
      if (!this.loaded) {
        await this.load();
      }
      const payload = this.toPersistedData();
      const serialized = JSON.stringify(payload);
      if (serialized === this.lastSavedJson) return;
      try {
        await writeQuotaCacheAtomic(filePath, payload);
        this.lastSavedJson = serialized;
      } catch {
        // Persistence is best-effort; never crash RPCs or poison the write queue.
        // Leave `lastSavedJson` unchanged so a future mutation retries.
      }
    });
  }

  /** Test/cleanup helper: remove persisted file if present. */
  async deleteFile(): Promise<void> {
    if (!this.filePath) return;
    await this.flush();
    await rm(this.filePath, { force: true }).catch(() => undefined);
    this.lastSavedJson = null;
  }
}
