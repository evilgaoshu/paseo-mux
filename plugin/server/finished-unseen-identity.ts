import type { BackendKind } from "../shared/rpc.js";
import { remoteHostOf } from "../shared/remote.js";
import type { AgentInfo, AgentSessionRef, AgentStatus, PaneInfo } from "./backend/protocol.js";
import { isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId } from "./backend/composite.js";
import { sameRef, sessionRefOf } from "./binding.js";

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
  /** Literal equality by default. */
  sameSession?: SameSession;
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
 * One pane of the current listing, passed to `FinishedUnseenStore.prune`. The listing must name every pane the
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

/** Whether two refs name one session (`sessionMatcher`). */
export type SameSession = (a: AgentSessionRef | null, b: AgentSessionRef | null) => boolean;

export interface PaneBaseline {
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

export interface PersistedPayload {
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
export function remoteGroupOf(terminalId: string): string | null {
  if (remoteHostOf(terminalId) === null) return null;
  return terminalId.slice(0, terminalId.indexOf("/"));
}

export function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Two known agent kinds that differ (an unknown kind on either side never counts as a difference). */
export function kindsDiffer(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a) && Boolean(b) && a !== b;
}

export function isLaterIso(next: string, prev: string | null): boolean {
  const nextMs = Date.parse(next);
  if (!Number.isFinite(nextMs)) return false;
  if (prev === null) return true;
  const prevMs = Date.parse(prev);
  if (!Number.isFinite(prevMs)) return true;
  return nextMs > prevMs;
}

/**
 * The `FinishedUnseenStore.prune` listing for one sample: every `agent.list` entry, plus each `pane.list` pane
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
export function entryContradicts(entry: FinishedUnseenEntry, live: LivePaneIdentity, same: SameSession = sameRef): boolean {
  if (live.sessionRef === null) {
    // No session reported now (not resolved yet, or resolution failed): only a session-less entry can be checked.
    return entry.sessionRef === null && kindsDiffer(entry.agentKind, live.agentKind);
  }
  return entry.sessionRef === null || !same(entry.sessionRef, live.sessionRef);
}
