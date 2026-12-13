import { rm } from "node:fs/promises";
import type { BackendKind } from "../shared/rpc.js";
import { remoteHostOf } from "../shared/remote.js";
import type { AgentInfo, AgentSessionRef, AgentStatus, PaneInfo } from "./backend/protocol.js";
import { isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId } from "./backend/composite.js";
import { sameRef, sessionRefOf } from "./binding.js";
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
/** How long the last `seq` of a viewer is remembered for ordering its lease messages (see {@link SetViewingInput.seq}). */
export const VIEWER_SEQ_RETENTION_MS = 10 * 60_000;
/** Maximum number of viewers whose last `seq` is remembered. */
export const MAX_VIEWER_SEQS = 1024;

export interface FinishedUnseenEntry {
  terminalId: string;
  sessionRef: AgentSessionRef | null;
  finishedAt: string;
  /**
   * Backend agent kind (`claude`, `codex`, …) that finished, when known. Only consulted for a session-less entry
   * (`sessionRef: null`), so a different kind of agent started later in the same pane doesn't inherit the dot.
   */
  agentKind?: string;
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
  /** Backend agent kind (`AgentInfo.agent`); a change of kind in the same pane counts as a new agent. */
  agentKind?: string | null;
  /** The backend's `state_change_seq` for this pane: an observation below the baseline's is an older listing. */
  stateChangeSeq?: number | null;
  /** When the listing behind this observation was requested (ms); orders observations from the overview and the poll loop. */
  observedAt?: number;
  /** True when the observation comes from stale/preserved overview data; must never trigger or mutate unseen state. */
  stale?: boolean;
}

/**
 * One pane of the current listing, passed to {@link FinishedUnseenStore.prune}. The listing must name every pane the
 * backend's `pane.list` returned, including panes `agent.list` left out (as `plain: true`, see `mergePlainPanes`):
 * only a pane missing from it counts as gone.
 */
export interface LivePaneIdentity {
  terminalId: string;
  sessionRef: AgentSessionRef | null;
  /** No agent detected in this pane; its agent may have exited, or detection failed (e.g. a failed process scan). */
  plain?: boolean;
  agentKind?: string | null;
  /** True when the entry came from stale/preserved data rather than a fresh backend sample. */
  stale?: boolean;
}

export interface SetViewingInput {
  terminalId?: string;
  agentId?: string;
  viewing: boolean;
  viewerId?: string;
  /**
   * Per-viewer message counter, increasing with every message the viewer sends. A message whose `seq` is not above the
   * last one applied for the same `viewerId` is stale (delivered or handled out of order) and ignored, so a late release
   * can't drop a newer acquire and a late acquire can't revive a released lease.
   */
  seq?: number;
  /**
   * When `viewing: true` and `settled: true`, advances a stale `working`/`blocked` baseline on matched terminals to
   * `done` so returning after an observer daemon's `statePoll` paused during a remote chat does not raise a false dot.
   */
  settled?: boolean;
}

export interface AcquireViewingLeaseInput {
  terminalId?: string;
  agentId?: string;
  settled?: boolean;
  leaseId: string;
}

export interface ViewingLeaseHandle {
  /** Whether acquiring the lease cleared any existing finished-unseen entry. */
  readonly cleared: boolean;
  /**
   * Attaches a resolved `terminalId` after an initial `agent:<agentId>` lease was acquired synchronously.
   * No-op (returns `false`) if the lease has already been released or the agent may not view this terminal.
   */
  attachTerminal(terminalId: string, options?: { settled?: boolean }): boolean;
  /** Idempotent release: removes this lease and invalidates baseline signals on attached terminals. */
  release(): void;
}

interface PaneBaseline {
  sessionRef: AgentSessionRef | null;
  agentKind: string | null;
  status: AgentStatus;
  /** Last applied `state_change_seq` (`null` = not reported). */
  stateChangeSeq: number | null;
  /** When the last applied observation's listing was requested (`null` = unknown). */
  observedAt: number | null;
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

/** `hc:<machine>` / `rex:<host>` for a remote pane (the group an unreachable machine drops at once), else `null`. */
function remoteGroupOf(terminalId: string): string | null {
  if (remoteHostOf(terminalId) === null) return null;
  return terminalId.slice(0, terminalId.indexOf("/"));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Two known agent kinds that differ (an unknown kind on either side never counts as a difference). */
function kindsDiffer(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a) && Boolean(b) && a !== b;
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
    const agentKind = typeof rec.agentKind === "string" && rec.agentKind.length > 0 ? rec.agentKind : null;
    entries.push(agentKind ? { terminalId, sessionRef, finishedAt, agentKind } : { terminalId, sessionRef, finishedAt });
  }
  return { entries, clean };
}

/**
 * The {@link FinishedUnseenStore.prune} listing for one sample: every `agent.list` entry, plus each `pane.list` pane
 * that `agent.list` left out, as plain (no agent detected, which may be a failed detection rather than an exit).
 */
export function livePaneIdentities(agents: readonly AgentInfo[], panes: readonly PaneInfo[]): LivePaneIdentity[] {
  const out: LivePaneIdentity[] = agents.map((agent) => ({
    terminalId: agent.terminal_id,
    sessionRef: sessionRefOf(agent),
    plain: !agent.agent,
    agentKind: agent.agent ?? null,
    ...(agent.stale ? { stale: true } : {}),
  }));
  const listed = new Set(agents.map((agent) => agent.terminal_id));
  for (const pane of panes) {
    if (listed.has(pane.terminal_id)) continue;
    listed.add(pane.terminal_id);
    out.push({
      terminalId: pane.terminal_id,
      sessionRef: null,
      plain: true,
      ...(pane.stale ? { stale: true } : {}),
    });
  }
  return out;
}

/** The pane's current agent is provably not the one that left `entry`: another session, or another kind of agent. */
function entryContradicts(entry: FinishedUnseenEntry, live: LivePaneIdentity): boolean {
  if (live.sessionRef === null) {
    // No session reported now (not resolved yet, or resolution failed): only a session-less entry can be checked.
    return entry.sessionRef === null && kindsDiffer(entry.agentKind, live.agentKind);
  }
  return entry.sessionRef === null || !sameRef(entry.sessionRef, live.sessionRef);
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
  /** Connection-bound active viewing leases: targetKey (`terminal:<id>` or `agent:<id>`) -> Set<leaseId>. */
  private readonly subscriptionLeases = new Map<string, Set<string>>();
  /** Listeners notified whenever `this.entries` changes. */
  private readonly changeListeners = new Set<() => void>();
  /** Best-effort link from `agentId` to `terminalId` observed during `setViewing`, so release clears both targets. */
  private readonly agentTerminalHint = new Map<string, string>();
  /** Live panes currently reported as plain: when they turned plain, and the session they last ran. */
  private readonly plainSince = new Map<string, { since: number; sessionRef: AgentSessionRef | null }>();
  /**
   * terminalId -> agent IDs whose views were dropped from that pane because its agent exited or its session changed.
   * Such an agent can't lease the pane again (its chat may still be bound there) unless it is again the pane's owner.
   */
  private readonly detachedAgents = new Map<string, Set<string>>();
  /** viewerId -> the last applied `seq` and when it was applied (see {@link SetViewingInput.seq}). */
  private readonly viewerSeqs = new Map<string, { seq: number; at: number }>();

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
        let loadedNewEntry = false;
        this.entries.clear();
        for (const entry of capped) {
          if (this.clearedTerminalsBeforeLoad.has(entry.terminalId)) {
            droppedByPreLoadClear = true;
            continue;
          }
          const key = paneSessionKey(entry.terminalId, entry.sessionRef);
          if (!preExisting.has(key)) loadedNewEntry = true;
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
        if (loadedNewEntry) {
          this.notifyChange();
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

  /**
   * True if `(terminalId, sessionRef)` currently has a finished-unseen entry. A session-less entry left by one kind of
   * agent never matches a different `agentKind` now running in the pane.
   */
  isUnseen(terminalId: string, sessionRef: AgentSessionRef | null, agentKind?: string | null): boolean {
    const entry = this.entries.get(paneSessionKey(terminalId, sessionRef));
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
    const plain = this.plainSince.get(terminalId);
    if (plain) {
      this.plainSince.delete(terminalId);
      const newSession = plain.sessionRef !== null && sessionRef !== null && !sameRef(plain.sessionRef, sessionRef);
      const stale = this.now() - plain.since >= PLAIN_PANE_VIEWER_GRACE_MS;
      if (newSession || stale) {
        this.forgetTerminalViewers(terminalId, paseoAgentId ?? null);
      }
      if (stale) {
        this.baselines.delete(terminalId);
        prev = undefined;
        this.dropSessionlessEntries(terminalId);
      }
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
    if ((prev.sessionRef !== null && !sameRef(prev.sessionRef, sessionRef)) || kindsDiffer(prev.agentKind, agentKind)) {
      this.forgetTerminalViewers(terminalId, paseoAgentId !== undefined ? paseoAgentId : prev.paseoAgentId);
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
        this.schedulePersist();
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

    this.baselines.set(terminalId, merged());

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
    if (this.isViewing(terminalId, effectiveAgentId)) return false;
    return this.markEntryUnseen(terminalId, sessionRef, prev?.agentKind ?? null);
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
      for (const key of attachedKeys) {
        const leases = this.subscriptionLeases.get(key);
        if (!leases) continue;
        leases.delete(leaseId);
        if (leases.size === 0) this.subscriptionLeases.delete(key);
      }
      for (const tid of terminalsToInvalidate) {
        this.invalidateBaselineSignals(tid);
      }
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
    if (cleared) {
      this.schedulePersist();
      this.notifyChange();
    }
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
        if (!this.plainSince.has(agent.terminalId)) {
          const sessionRef = this.baselines.get(agent.terminalId)?.sessionRef ?? null;
          this.plainSince.set(agent.terminalId, { since: currentNow, sessionRef });
        }
        continue;
      }
      this.plainSince.delete(agent.terminalId);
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
    // Viewer state survives a pane that is live with an agent, or plain only briefly (a detection gap).
    const keepsViewers = (terminalId: string): boolean =>
      liveWithAgent.has(terminalId) || (allLiveTerminals.has(terminalId) && !this.isStalePlain(terminalId, currentNow));

    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (!mayPrune(entry.terminalId)) continue;
      const live = liveWithAgent.get(entry.terminalId);
      const gone = !allLiveTerminals.has(entry.terminalId);
      if (gone || (live !== undefined && entryContradicts(entry, live))) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    for (const terminalId of this.baselines.keys()) {
      if (mayPrune(terminalId) && !allLiveTerminals.has(terminalId)) {
        this.baselines.delete(terminalId);
      }
    }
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
    for (const [targetKey, viewers] of this.viewerLeases) {
      if (targetKey.startsWith("terminal:")) {
        const terminalId = targetKey.slice("terminal:".length);
        if (mayPrune(terminalId) && !keepsViewers(terminalId)) {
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
    for (const targetKey of [...this.subscriptionLeases.keys()]) {
      if (!targetKey.startsWith("terminal:")) continue;
      const terminalId = targetKey.slice("terminal:".length);
      if (mayPrune(terminalId) && !keepsViewers(terminalId)) {
        this.subscriptionLeases.delete(targetKey);
      }
    }
    for (const [viewerId, { at }] of this.viewerSeqs) {
      if (currentNow < at || currentNow - at >= VIEWER_SEQ_RETENTION_MS) this.viewerSeqs.delete(viewerId);
    }
    if (removed > 0) {
      this.schedulePersist();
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
      this.schedulePersist();
      this.notifyChange();
    }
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
    this.subscriptionLeases.delete(`terminal:${terminalId}`);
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

  private notifyChange(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch {
        // Never allow a listener error to disrupt unseen state mutations.
      }
    }
  }

  private markEntryUnseen(terminalId: string, sessionRef: AgentSessionRef | null, agentKind: string | null): boolean {
    const key = paneSessionKey(terminalId, sessionRef);
    const finishedAt = new Date(this.now()).toISOString();
    const existing = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, agentKind ? { terminalId, sessionRef, finishedAt, agentKind } : { terminalId, sessionRef, finishedAt });
    const evicted = this.evictOverflow() > 0;
    if (!existing || existing.finishedAt !== finishedAt || existing.agentKind !== (agentKind ?? undefined)) {
      this.schedulePersist();
    }
    if (!existing || existing.agentKind !== (agentKind ?? undefined) || evicted) {
      this.notifyChange();
    }
    return true;
  }

  private evictOverflow(): number {
    let evicted = 0;
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
      evicted += 1;
    }
    return evicted;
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
