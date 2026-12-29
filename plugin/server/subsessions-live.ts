import { stat } from "node:fs/promises";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  type DiscoveredSubagent,
  findParentSpawnForDiscovered,
  groupParentSpawnsByToolCallId,
  type ParentSubagentSpawn,
  subagentSpawnKey,
  type SubagentTerminalStatus,
  type SubagentTurnState,
} from "./harness/subagent-types.js";
import type { TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { ChildRowBudget } from "./subsessions-bounds.js";
import { DismissedChildren, scopedKey } from "./subsessions-dismissed.js";
import { diffTimeline, emptyTimelineState, seedTimeline, type TimelineEntry, type TimelineRow, type TimelineState } from "./timeline.js";

export const DEFAULT_MAX_SUBAGENTS = 32;
export const DEFAULT_MAX_SUBAGENT_ITEMS = 200;
export const DEFAULT_MAX_SUBAGENT_BYTES = 2 * 1024 * 1024;
export const MAX_SUBAGENT_DEPTH = 8;

/**
 * Tracks admitted child session links per parent `timelineItemId`.
 * Because a `sub_agent` tool detail carries one scalar `childSessionId`, a timeline item links to a
 * child only when unambiguously backed by a single admitted child; once multiple children share the
 * same `timelineItemId`, the ambiguous scalar link is omitted/cleared.
 */
export class SubagentChildLinks {
  private readonly linkedByItem = new Map<string, Set<string>>();
  private readonly singleLinks = new Map<string, string>();

  get unambiguous(): ReadonlyMap<string, string> {
    return this.singleLinks;
  }

  /** Record `sessionId` for `timelineItemId`; returns true iff the unambiguous projection changed. */
  record(timelineItemId: string, sessionId: string): boolean {
    let set = this.linkedByItem.get(timelineItemId);
    if (!set) {
      set = new Set([sessionId]);
      this.linkedByItem.set(timelineItemId, set);
      this.singleLinks.set(timelineItemId, sessionId);
      return true;
    }
    if (set.has(sessionId)) return false;
    set.add(sessionId);
    if (set.size > 1) return this.singleLinks.delete(timelineItemId);
    this.singleLinks.set(timelineItemId, sessionId);
    return true;
  }

  clear(): void {
    this.linkedByItem.clear();
    this.singleLinks.clear();
  }
}

/** Pure pass attaching admitted `childSessionId` links onto matching `sub_agent` tool calls. */
export function annotateSubagentToolItems(
  snapshot: TranscriptSnapshot,
  childSessionIdsByToolItemId: ReadonlyMap<string, string>,
): TranscriptSnapshot {
  if (childSessionIdsByToolItemId.size === 0) return snapshot;
  let changed = false;
  const items = snapshot.items.map((item): ProviderTimelineItem => {
    if (item.type !== "tool_call" || item.detail.type !== "sub_agent") return item;
    const childSessionId = childSessionIdsByToolItemId.get(item.id);
    if (!childSessionId || item.detail.childSessionId === childSessionId) return item;
    changed = true;
    return { ...item, detail: { ...item.detail, childSessionId } };
  });
  return changed ? { ...snapshot, items } : snapshot;
}

export function unreadableChildMessage(snapshot: TranscriptSnapshot | null, readFailed: boolean): string {
  if (snapshot?.unreadable === "oversized") return "Sub-agent transcript is too large to display.";
  if (snapshot?.unreadable === "unsafe") return "Sub-agent transcript cannot be read safely.";
  return readFailed ? "Sub-agent transcript could not be read." : "Sub-agent transcript is unavailable.";
}

/** Identity of a transcript file's current content, or null when it cannot be checked. */
export async function transcriptFileKey(locator: TranscriptLocator): Promise<string | null> {
  const st = await stat(locator.path).catch(() => null);
  return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` : null;
}

const WATCH_DEBOUNCE_MS = 40;
const FINAL_FLUSH_MS = 250;
const READ_RETRY_MS = 250;
/** Failed reads in a row before the child is reported as unreadable; it is still retried on its next change. */
const MAX_READ_FAILURES = 3;

export interface LiveSubsessionSeed {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly discovered: DiscoveredSubagent;
  readonly depth: number;
  readonly canParentNested: boolean;
  readonly snapshot: TranscriptSnapshot | null;
  readonly readFailed: boolean;
  readonly fileKey: string | null;
  readonly timeline: TimelineState;
  readonly budget: ChildRowBudget;
  readonly settled: boolean;
  readonly outcome: SubagentTerminalStatus | null;
  readonly turnStarted: boolean;
  readonly cancelledWithParentTurn: boolean;
  readonly childLinks: SubagentChildLinks;
}

interface LiveSubsession {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly depth: number;
  readonly canParentNested: boolean;
  discovered: DiscoveredSubagent;
  reader: TranscriptReader | null;
  unsubscribe: (() => void) | null;
  /** Last readable snapshot, or null when none was read yet. */
  snapshot: TranscriptSnapshot | null;
  /** {@link transcriptFileKey} taken just before the last applied read. */
  fileKey: string | null;
  timeline: TimelineState;
  readonly budget: ChildRowBudget;
  turnNumber: number;
  turnStarted: boolean;
  settled: boolean;
  /** How the latest finished turn ended. */
  outcome: SubagentTerminalStatus | null;
  closed: boolean;
  /** No longer read for good: unsafe, oversized or branched. */
  stopped: boolean;
  readFailures: number;
  retryTimer: NodeJS.Timeout | undefined;
  /** Parent outcome already recorded when the current turn resumed; it describes an earlier turn. */
  staleParentOutcomeAt: string | null | undefined;
  cancelledWithParentTurn: boolean;
  pendingParentCancel: boolean;
  readonly childLinks: SubagentChildLinks;
  readInFlight: boolean;
  readQueued: boolean;
}

export type CapNoticeKind = "older-omitted" | "all-running";

export interface LiveRunnerHost {
  isLocalEligible(): boolean;
  allocateId(canonicalId: string, onClose: () => boolean): string;
  recordRootLink(timelineItemId: string, sessionId: string): boolean;
  emitCapNotice(maxSubagents: number, kind: CapNoticeKind): void;
  emitTerminalTurn(sessionId: string, turnId: string, state: SubagentTerminalStatus, message?: string): void;
}

export function isTerminal(state: SubagentTurnState): state is SubagentTerminalStatus {
  return state === "completed" || state === "failed" || state === "canceled";
}

/**
 * Agent-neutral live subsession runner: event-driven discovery via `watchForNewSubagents`,
 * incremental child `TranscriptReader` streaming, multi-turn resume, Stop & bounded freeze flush.
 */
export class LiveSubsessionRunner {
  private readonly byId = new Map<string, LiveSubsession>();
  private readonly byCanonical = new Map<string, LiveSubsession>();
  private readonly dismissed = new DismissedChildren();
  /** Finished spawns (scoped by parent + spawn key) a discovery pass found no child for; they do not re-trigger discovery. */
  private readonly childless = new Set<string>();
  private parentLocator: TranscriptLocator | null = null;
  private parentSnapshot: TranscriptSnapshot | null = null;
  private dirWatchStop: (() => void) | null = null;
  private watchLocatorPath: string | null = null;
  private discoverTimer: NodeJS.Timeout | undefined;
  private readonly pendingFlushes = new Set<{ timer: NodeJS.Timeout; children: readonly LiveSubsession[]; finish: () => void }>();
  private discoverInFlight = false;
  private discoverQueued = false;
  private blockedByCap = false;
  private closingOrFrozen = false;
  /** Bumped whenever the parent conversation ends, so discovery still awaiting the old one drops its result. */
  private epoch = 0;

  constructor(
    private readonly session: MuxHarnessSession,
    private readonly host: LiveRunnerHost,
  ) {}

  private get halted(): boolean { return this.closingOrFrozen || this.session.isAborted; }
  private isCurrent(epoch: number): boolean { return epoch === this.epoch && !this.halted; }
  private get maxSubagents(): number { return Math.max(1, this.session.deps.subsessionMaxCount ?? DEFAULT_MAX_SUBAGENTS); }

  newBudget(sessionId: string): ChildRowBudget {
    return new ChildRowBudget(
      sessionId,
      Math.max(1, this.session.deps.subsessionMaxItems ?? DEFAULT_MAX_SUBAGENT_ITEMS),
      Math.max(256, this.session.deps.subsessionMaxBytes ?? DEFAULT_MAX_SUBAGENT_BYTES),
    );
  }

  dismiss(parentSessionId: string, omitted: readonly DiscoveredSubagent[]): void {
    for (const child of omitted) this.dismissed.add(parentSessionId, child);
  }

  /** Adopt a replayed subsession from `SubsessionManager.emitPreparedReplay()` into live tracking. */
  adoptReplayed(seed: LiveSubsessionSeed, parentLocator: TranscriptLocator, parentSnapshot: TranscriptSnapshot | null): void {
    this.parentLocator = parentLocator;
    if (parentSnapshot) this.parentSnapshot = parentSnapshot;
    const { readFailed, snapshot, ...rest } = seed;
    const node = this.track({
      ...rest,
      snapshot: snapshot?.unreadable ? null : snapshot,
      stopped: Boolean(snapshot?.unreadable),
      readFailures: readFailed ? MAX_READ_FAILURES : 0,
    });
    if (!node.settled && !node.stopped) this.attachReader(node);
    this.syncWatcher();
    // The replay may have been held back for seconds: pick up what the child wrote since it was read.
    void this.follow(node);
  }

  private track(
    init: Omit<LiveSubsessionSeed, "readFailed"> & Pick<LiveSubsession, "stopped" | "readFailures">,
  ): LiveSubsession {
    const node: LiveSubsession = {
      ...init, reader: null, unsubscribe: null, turnNumber: 1, closed: false, retryTimer: undefined,
      staleParentOutcomeAt: null, pendingParentCancel: false, readInFlight: false, readQueued: false,
    };
    this.byId.set(node.sessionId, node);
    this.byCanonical.set(node.discovered.canonicalId, node);
    return node;
  }

  /** Handle an accepted parent snapshot update (no overhead without spawns, children or unannounced discovery). */
  onParentSnapshot(locator: TranscriptLocator | null, snapshot: TranscriptSnapshot): void {
    if (this.closingOrFrozen || !this.host.isLocalEligible()) return;
    if (locator) this.parentLocator = locator;
    if (!this.parentLocator) return;
    this.parentSnapshot = snapshot;
    if (!snapshot.subagentSpawns?.length && this.byId.size === 0 && !this.session.adapter.subagents?.discoversUnannounced) {
      this.stopDirWatch();
      return;
    }
    this.applySpawnUpdates(this.session.sessionId, snapshot.subagentSpawns);
    this.syncWatcher();
    if (this.needsDiscovery(this.session.sessionId, snapshot.subagentSpawns) || this.hasUnsettled()) this.scheduleDiscover();
    for (const node of this.byId.values()) if (node.settled && !node.stopped) void this.follow(node);
  }

  /** Carry what a parent (root or nested) transcript now says about its children over to the tracked ones. */
  private applySpawnUpdates(parentSessionId: string, spawns: readonly ParentSubagentSpawn[] | undefined): void {
    if (!spawns?.length) return;
    const spawnsByTool = groupParentSpawnsByToolCallId(spawns);
    for (const s of spawns) {
      const siblingCount = spawnsByTool.get(s.toolCallId)?.length ?? 1;
      const child = this.findBySpawn(parentSessionId, s, siblingCount);
      if (!child) continue;
      // An explicit "runs independently" (async launch, moved to the background) wins over what discovery assumed.
      if (s.cancelledWithParentTurn === false || (s.cancelledWithParentTurn && child.discovered.cancelledWithParentTurn === undefined)) {
        child.cancelledWithParentTurn = s.cancelledWithParentTurn;
      }
      if (!child.settled && s.parentOutcome !== null) void this.follow(child);
    }
  }

  /** Parent turn was canceled (Stop): cancel ONLY children with `cancelledWithParentTurn === true`. */
  onParentTurnCanceled(): void {
    if (this.closingOrFrozen) return;
    for (const child of this.byId.values()) {
      if (child.closed || child.settled || !child.cancelledWithParentTurn) continue;
      child.pendingParentCancel = true;
      void this.follow(child);
    }
  }

  /** Called when `SubsessionRegistry` handles an explicit `session.close` for one subsession. */
  handleExternalClose(sessionId: string): boolean {
    const child = this.byId.get(sessionId);
    if (!child) return false;
    const wasClosed = child.closed;
    if (!child.closed && !child.settled) {
      this.host.emitTerminalTurn(
        child.sessionId,
        `${child.sessionId}:turn:${child.turnNumber}`,
        "canceled",
        "Chat closed while sub-agent was still running.",
      );
    }
    child.closed = true;
    child.settled = true;
    this.detachReader(child);
    this.untrack(child);
    this.syncWatcher();
    return wasClosed;
  }

  private untrack(child: LiveSubsession): void {
    this.byId.delete(child.sessionId);
    this.byCanonical.delete(child.discovered.canonicalId);
    this.dismissed.add(child.parentSessionId, child.discovered);
  }

  /** Freeze/rebind teardown: snapshot old children synchronously, flush readable unsettled ones (≤ 250ms), never race with a new conversation. */
  teardownWithFinalFlush(cancelMessage: string, resetForRebind: boolean): void {
    if (!resetForRebind) this.closingOrFrozen = true;
    const oldChildren = this.endEpoch();
    if (resetForRebind) {
      this.parentLocator = null;
      this.parentSnapshot = null;
    }
    const toFlush = oldChildren.filter((c) => !c.closed && !c.settled && !c.stopped);
    if (toFlush.length === 0) {
      this.teardownChildren(oldChildren, cancelMessage);
      return;
    }
    let done = false;
    const entry: { timer: NodeJS.Timeout; children: readonly LiveSubsession[]; finish: () => void } = {
      timer: undefined as unknown as NodeJS.Timeout,
      children: oldChildren,
      finish: () => {
        if (done) return;
        done = true;
        clearTimeout(entry.timer);
        this.pendingFlushes.delete(entry);
        this.teardownChildren(oldChildren, cancelMessage);
      },
    };
    entry.timer = setTimeout(entry.finish, FINAL_FLUSH_MS);
    entry.timer.unref?.();
    this.pendingFlushes.add(entry);
    void Promise.all(toFlush.map((c) => this.flushOneBeforeFreeze(c))).finally(entry.finish);
  }

  /** Immediate synchronous teardown (used on `session.close()`). */
  close(): void {
    this.closingOrFrozen = true;
    for (const pf of [...this.pendingFlushes]) pf.finish();
    this.teardownChildren(this.endEpoch(), "Chat closed while sub-agent was still running.");
  }

  /** Stop watching, forget everything known about the current conversation and return the children it had. */
  private endEpoch(): LiveSubsession[] {
    this.epoch++;
    this.stopDirWatch();
    if (this.discoverTimer) { clearTimeout(this.discoverTimer); this.discoverTimer = undefined; }
    this.discoverInFlight = false;
    this.discoverQueued = false;
    this.blockedByCap = false;
    const children = [...this.byId.values()];
    this.byId.clear();
    this.byCanonical.clear();
    this.dismissed.clear();
    this.childless.clear();
    return children;
  }

  private hasUnsettled(): boolean {
    for (const c of this.byId.values()) if (!c.closed && !c.settled) return true;
    return false;
  }

  private findBySpawn(parentSessionId: string, spawn: ParentSubagentSpawn, siblingCount: number): LiveSubsession | undefined {
    if (spawn.linkedChildId !== undefined) {
      const byLinked = this.byCanonical.get(spawn.linkedChildId);
      if (byLinked && byLinked.parentSessionId === parentSessionId && byLinked.discovered.toolCallId === spawn.toolCallId) {
        return byLinked;
      }
      if (siblingCount === 1) {
        const byTool = this.byCanonical.get(spawn.toolCallId);
        if (
          byTool &&
          byTool.parentSessionId === parentSessionId &&
          byTool.discovered.toolCallId === spawn.toolCallId &&
          (byTool.discovered.childAgentId === undefined || byTool.discovered.childAgentId === spawn.linkedChildId)
        ) {
          return byTool;
        }
      }
      for (const candidate of this.byId.values()) {
        if (
          candidate.parentSessionId === parentSessionId &&
          candidate.discovered.toolCallId === spawn.toolCallId &&
          candidate.discovered.childAgentId === spawn.linkedChildId
        ) {
          return candidate;
        }
      }
      return undefined;
    }
    if (siblingCount !== 1) return undefined;
    const byTool = this.byCanonical.get(spawn.toolCallId);
    return byTool && byTool.parentSessionId === parentSessionId && byTool.discovered.toolCallId === spawn.toolCallId
      ? byTool
      : undefined;
  }

  private needsDiscovery(parentSessionId: string, spawns: readonly ParentSubagentSpawn[] | undefined): boolean {
    if (!spawns?.length) return false;
    const spawnsByTool = groupParentSpawnsByToolCallId(spawns);
    return spawns.some((s) => {
      const siblingCount = spawnsByTool.get(s.toolCallId)?.length ?? 1;
      return (
        !this.findBySpawn(parentSessionId, s, siblingCount) &&
        !this.dismissed.hasSpawn(parentSessionId, s, siblingCount) &&
        !this.childless.has(scopedKey(parentSessionId, subagentSpawnKey(s)))
      );
    });
  }

  private awaitsNewChild(): boolean {
    if (this.needsDiscovery(this.session.sessionId, this.parentSnapshot?.subagentSpawns)) return true;
    for (const c of this.byId.values()) {
      if (!c.closed && c.canParentNested && this.needsDiscovery(c.sessionId, c.snapshot?.subagentSpawns)) return true;
    }
    return false;
  }

  private syncWatcher(): void {
    if (this.closingOrFrozen || !this.parentLocator || !this.host.isLocalEligible()) {
      this.stopDirWatch();
      return;
    }
    const support = this.session.adapter.subagents;
    if (!support?.watchForNewSubagents) return;
    // A child without a spawn shows up in no transcript update, so the watch cannot wait for one.
    const needWatch =
      support.discoversUnannounced ||
      this.awaitsNewChild() ||
      this.hasUnsettled() ||
      (this.byId.size > 0 && this.parentSnapshot?.turnState === "working");
    if (!needWatch) {
      this.stopDirWatch();
      return;
    }
    if (this.dirWatchStop && this.watchLocatorPath === this.parentLocator.path) return;
    this.stopDirWatch();
    this.watchLocatorPath = this.parentLocator.path;
    this.dirWatchStop = support.watchForNewSubagents({
      parentLocator: this.parentLocator,
      cwd: this.session.state.binding.cwd,
      host: this.session.deps.host,
      onChange: () => this.scheduleDiscover(),
    });
  }

  private stopDirWatch(): void {
    this.dirWatchStop?.();
    this.dirWatchStop = null;
    this.watchLocatorPath = null;
  }

  private scheduleDiscover(): void {
    if (this.halted || this.discoverTimer) return;
    this.discoverTimer = setTimeout(() => {
      this.discoverTimer = undefined;
      // A settled child has no reader of its own: a directory change is what reveals that it was resumed.
      for (const node of this.byId.values()) if (node.settled && !node.stopped) void this.follow(node);
      void this.runDiscovery();
    }, WATCH_DEBOUNCE_MS);
    this.discoverTimer.unref?.();
  }

  private async runDiscovery(): Promise<void> {
    if (this.halted) return;
    if (this.discoverInFlight) { this.discoverQueued = true; return; }
    const epoch = this.epoch;
    this.discoverInFlight = true;
    try {
      do {
        this.discoverQueued = false;
        if (!this.parentLocator || !this.parentSnapshot) break;
        await this.discoverTree(epoch, this.parentLocator, this.parentSnapshot, null, 1);
      } while (this.isCurrent(epoch) && this.discoverQueued);
    } finally {
      if (epoch === this.epoch) {
        this.discoverInFlight = false;
        this.syncWatcher();
      }
    }
  }

  private async discoverTree(
    epoch: number, locator: TranscriptLocator, snapshot: TranscriptSnapshot, parent: LiveSubsession | null, depth: number,
  ): Promise<void> {
    const support = this.session.adapter.subagents;
    // Paseo drops the whole provider connection when a child names a closed parent, so re-check it after every await.
    const isStale = () => !this.isCurrent(epoch) || parent?.closed === true;
    const mayBeUnannounced = parent ? parent.discovered.hasUnannouncedChildren : support?.discoversUnannounced;
    if (!support || isStale() || depth > MAX_SUBAGENT_DEPTH || (!snapshot.subagentSpawns?.length && !mayBeUnannounced)) return;
    const discovered = await support.discover({
      parentLocator: locator, parentSnapshot: snapshot, parentCanonicalId: parent?.discovered.canonicalId ?? null,
      parentAgentId: parent?.discovered.childAgentId ?? null,
      cwd: this.session.state.binding.cwd, host: this.session.deps.host, signal: this.session.signal,
    }).catch(() => null);
    if (!discovered || isStale()) return;

    const { maxSubagents } = this;
    const parentSessionId = parent?.sessionId ?? this.session.sessionId;
    const spawnsByTool = groupParentSpawnsByToolCallId(snapshot.subagentSpawns);
    const unseen = discovered.filter((child) => !this.findTracked(child) && !this.dismissed.has(child));
    if (unseen.length > maxSubagents) {
      this.dismiss(parentSessionId, unseen.slice(0, unseen.length - maxSubagents));
      this.host.emitCapNotice(maxSubagents, "older-omitted");
    }

    for (const child of discovered) {
      if (isStale()) return;
      const existing = this.findTracked(child);
      if (existing) {
        const previous = existing.discovered;
        if (previous.canonicalId !== child.canonicalId) {
          // Same agent under another key: a spawn link appeared (take it over) or was lost (keep the one we had).
          if (!child.toolCallId || existing.parentSessionId !== parentSessionId) continue;
          this.byCanonical.delete(previous.canonicalId);
          this.byCanonical.set(child.canonicalId, existing);
          if (child.parentTimelineItemId) this.linkToParent(parent, child.parentTimelineItemId, existing.sessionId);
        }
        existing.discovered = child;
        if (child.cancelledWithParentTurn !== undefined) existing.cancelledWithParentTurn = child.cancelledWithParentTurn;
        if (!existing.settled && child.statusHint && (child.statusHint !== previous.statusHint || child.statusHintAtMs !== previous.statusHintAtMs)) {
          void this.follow(existing);
        }
        if (existing.canParentNested && existing.snapshot) await this.discoverTree(epoch, child.locator, existing.snapshot, existing, depth + 1);
        continue;
      }
      if (this.dismissed.has(child)) continue;
      if (!this.makeRoom(parent)) {
        this.blockedByCap = true;
        this.host.emitCapNotice(maxSubagents, "all-running");
        continue;
      }
      await this.admitLiveChild(
        epoch,
        child,
        parent,
        depth,
        findParentSpawnForDiscovered(spawnsByTool.get(child.toolCallId ?? ""), child),
      );
    }
    if (isStale()) return;
    const foundSpawns = new Set<string>();
    for (const child of discovered) {
      const matched = findParentSpawnForDiscovered(spawnsByTool.get(child.toolCallId ?? ""), child);
      if (matched) foundSpawns.add(subagentSpawnKey(matched));
    }
    for (const s of snapshot.subagentSpawns ?? []) {
      const spawnKey = subagentSpawnKey(s);
      if (s.parentOutcome !== null && !foundSpawns.has(spawnKey)) {
        this.childless.add(scopedKey(parentSessionId, spawnKey));
      }
    }
  }

  /** The open child for this discovery: by its key, else by agent id, which outlives a change of key. */
  private findTracked(child: DiscoveredSubagent): LiveSubsession | undefined {
    const byKey = this.byCanonical.get(child.canonicalId);
    if (byKey || !child.childAgentId) return byKey;
    for (const node of this.byId.values()) if (node.discovered.childAgentId === child.childAgentId) return node;
    return undefined;
  }

  /** Point the parent's `sub_agent` card at an already opened child session. */
  private linkToParent(parent: LiveSubsession | null, timelineItemId: string, sessionId: string): void {
    if (parent) {
      if (parent.childLinks.record(timelineItemId, sessionId) && parent.snapshot) {
        this.emitRows(parent, this.takeRows(parent, parent.snapshot, false));
      }
    } else if (this.host.recordRootLink(timelineItemId, sessionId)) {
      this.session.refreshParentSubagentItems();
    }
  }

  /** At the count cap, close the oldest finished child that no open child hangs from; false when all are still in use. */
  private makeRoom(parent: LiveSubsession | null): boolean {
    if (this.byId.size < this.maxSubagents) return true;
    const inUse = new Set<string>([...this.byId.values()].map((c) => c.parentSessionId));
    for (const node of this.byId.values()) {
      if (!node.settled || node === parent || inUse.has(node.sessionId)) continue;
      this.untrack(node);
      this.teardownChildren([node], undefined);
      this.host.emitCapNotice(this.maxSubagents, "older-omitted");
      return true;
    }
    return false;
  }

  private async admitLiveChild(
    epoch: number, discovered: DiscoveredSubagent, parent: LiveSubsession | null, depth: number, parentSpawn: ParentSubagentSpawn | undefined,
  ): Promise<void> {
    const support = this.session.adapter.subagents;
    if (!support) return;
    const fileKey = await transcriptFileKey(discovered.locator);
    if (!this.isCurrent(epoch)) return;
    const reader = support.openSubagentTranscript(discovered.locator);
    const snapshot = await reader.snapshot(this.session.signal).catch(() => null);
    if (!this.isCurrent(epoch) || parent?.closed) {
      reader.close();
      return;
    }

    // From here to `session.ready` there is no await: the parent cannot close in between.
    this.finishFlushOf(discovered.canonicalId);
    let sessionId = "";
    sessionId = this.host.allocateId(discovered.canonicalId, () => this.handleExternalClose(sessionId));
    const parentSessionId = parent?.sessionId ?? this.session.sessionId;
    const turnState = snapshot ? support.childTurnState({ discovered, childSnapshot: snapshot, parentSpawn }) : null;
    const settled = isTerminal(turnState);
    const hasNestedSpawns = Boolean(snapshot && !snapshot.unreadable && snapshot.subagentSpawns?.length);
    const canParentNested = depth < MAX_SUBAGENT_DEPTH && Boolean(support.supportsNesting) &&
      (!settled || hasNestedSpawns || Boolean(discovered.hasUnannouncedChildren));
    const node = this.track({
      sessionId, parentSessionId, depth, canParentNested, discovered, fileKey, settled, outcome: isTerminal(turnState) ? turnState : null,
      snapshot: null, timeline: emptyTimelineState(), budget: this.newBudget(sessionId), turnStarted: turnState === "running",
      cancelledWithParentTurn: discovered.cancelledWithParentTurn ?? parentSpawn?.cancelledWithParentTurn ?? false,
      childLinks: new SubagentChildLinks(), stopped: Boolean(snapshot?.unreadable), readFailures: snapshot ? 0 : 1,
    });

    this.session.emit({
      type: "session.opened", sessionId, parentSessionId,
      ...(discovered.toolCallId ? { toolCallId: discovered.toolCallId } : {}),
      capabilities: canParentNested ? ["session.subsession"] : [], restoration: "parent",
      ...(discovered.title ? { title: discovered.title } : {}),
      ...(discovered.description ? { description: discovered.description } : {}),
      cwd: discovered.cwd || this.session.state.binding.cwd || "/",
    });
    if (snapshot?.unreadable) this.emitNotification(node, "unreadable", "warning", unreadableChildMessage(snapshot, false));
    else if (snapshot) this.emitRows(node, this.takeRows(node, snapshot, settled));
    const turnId = `${sessionId}:turn:1`;
    if (isTerminal(turnState)) this.host.emitTerminalTurn(sessionId, turnId, turnState);
    else if (turnState === "running") this.session.emit({ type: "session.turn", sessionId, turnId, state: "started" });
    this.session.emit({ type: "session.ready", sessionId });

    // Link & upsert parent's `sub_agent` tool card AFTER child `session.opened` + `session.ready` (no dangling childSessionId).
    if (discovered.parentTimelineItemId) this.linkToParent(parent, discovered.parentTimelineItemId, sessionId);

    if (settled || node.stopped) {
      reader.close();
    } else {
      this.attachReader(node, reader);
      if (!snapshot) this.scheduleRetry(node);
    }
    if (canParentNested && node.snapshot) await this.discoverTree(epoch, discovered.locator, node.snapshot, node, depth + 1);
  }

  /** A child kept across a rebind (e.g. `/resume` of the same conversation) reuses its id: close the old one first. */
  private finishFlushOf(canonicalId: string): void {
    for (const pf of [...this.pendingFlushes]) if (pf.children.some((c) => c.discovered.canonicalId === canonicalId)) pf.finish();
  }

  private attachReader(node: LiveSubsession, opened?: TranscriptReader): void {
    const support = this.session.adapter.subagents;
    if (!support || node.reader || node.closed || this.closingOrFrozen) return;
    const reader = opened ?? support.openSubagentTranscript(node.discovered.locator);
    node.reader = reader;
    node.unsubscribe = reader.subscribe(() => { void this.follow(node); });
  }

  private detachReader(node: LiveSubsession): void {
    if (node.retryTimer) { clearTimeout(node.retryTimer); node.retryTimer = undefined; }
    node.unsubscribe?.();
    node.unsubscribe = null;
    node.reader?.close();
    node.reader = null;
  }

  private scheduleRetry(node: LiveSubsession): void {
    if (node.retryTimer || node.closed || this.halted) return;
    node.retryTimer = setTimeout(() => { node.retryTimer = undefined; void this.follow(node); }, READ_RETRY_MS);
    node.retryTimer.unref?.();
  }

  private parentSpawnFor(node: LiveSubsession): ParentSubagentSpawn | undefined {
    const parentSnap = node.parentSessionId === this.session.sessionId
      ? this.parentSnapshot
      : this.byId.get(node.parentSessionId)?.snapshot;
    return findParentSpawnForDiscovered(parentSnap?.subagentSpawns, node.discovered);
  }

  /** Catch up with a child's transcript: one read at a time, and a change during a read triggers another. */
  private async follow(node: LiveSubsession): Promise<void> {
    if (node.closed || this.halted) return;
    if (node.readInFlight) { node.readQueued = true; return; }
    node.readInFlight = true;
    try {
      do {
        node.readQueued = false;
        await (node.settled ? this.checkForResume(node) : this.readAndApplyChild(node));
      } while (node.readQueued && !node.closed && !this.halted);
    } finally {
      node.readInFlight = false;
    }
  }

  private async checkForResume(node: LiveSubsession): Promise<void> {
    const support = this.session.adapter.subagents;
    if (!support || node.stopped) return;
    const fileKey = await transcriptFileKey(node.discovered.locator);
    if (fileKey === null || fileKey === node.fileKey || node.closed || this.halted) return;
    const reader = support.openSubagentTranscript(node.discovered.locator);
    const snap = await reader.snapshot(this.session.signal).catch(() => null).finally(() => reader.close());
    if (!snap || snap.unreadable || node.closed || this.halted) return;
    node.fileKey = fileKey;
    if (node.snapshot && (snap.chainHead === node.snapshot.chainHead || !snap.extendsPrevious(node.snapshot))) return;

    const parentSpawn = this.parentSpawnFor(node);
    const nextState = support.childTurnState({ discovered: node.discovered, childSnapshot: snap, parentSpawn });
    const hasNewPrompt = node.snapshot !== null && snap.items.some((item) => item.type === "user_message" && !node.timeline.has(item.id));
    const rows = this.takeRows(node, snap, isTerminal(nextState));
    // Trailing lines of the turn that already ended are not a new turn. A resume prompt may be hidden, so a changed
    // outcome also proves one.
    if (isTerminal(nextState) && !hasNewPrompt && nextState === node.outcome) {
      this.emitRows(node, rows);
      this.emitConclusion(node);
      return;
    }
    node.turnNumber++;
    node.turnStarted = true;
    node.settled = false;
    node.pendingParentCancel = false;
    node.staleParentOutcomeAt = parentSpawn?.parentOutcomeAt;
    this.session.emit({ type: "session.turn", sessionId: node.sessionId, turnId: `${node.sessionId}:turn:${node.turnNumber}`, state: "started" });
    this.emitRows(node, rows);
    if (isTerminal(nextState)) {
      this.settleChild(node, nextState);
    } else {
      this.attachReader(node);
      this.syncWatcher();
      // Anything written before the new reader subscribed.
      node.readQueued = true;
    }
    if (node.canParentNested && this.needsDiscovery(node.sessionId, snap.subagentSpawns)) this.scheduleDiscover();
  }

  private async readAndApplyChild(node: LiveSubsession): Promise<void> {
    const support = this.session.adapter.subagents;
    if (!support || node.closed || this.session.isAborted) return;
    if (node.stopped) { this.settleWithoutTranscript(node); return; }
    const fileKey = await transcriptFileKey(node.discovered.locator);
    if (node.closed || node.settled || this.session.isAborted) return;
    const temporary = node.reader ? null : support.openSubagentTranscript(node.discovered.locator);
    const snap = await (node.reader ?? temporary!).snapshot(this.session.signal).catch(() => null);
    temporary?.close();
    if (node.closed || node.settled || this.session.isAborted) return;

    if (!snap) {
      // One failed read proves nothing about the child: retry before telling the user or settling without its last rows.
      node.readFailures++;
      if (node.readFailures < MAX_READ_FAILURES) { this.scheduleRetry(node); return; }
      if (node.readFailures === MAX_READ_FAILURES) this.emitNotification(node, "unreadable", "warning", unreadableChildMessage(null, true));
      this.settleWithoutTranscript(node);
      return;
    }
    if (snap.unreadable) {
      this.stopFollowing(node, "unreadable", unreadableChildMessage(snap, false));
      return;
    }
    if (node.snapshot && !snap.extendsPrevious(node.snapshot)) {
      this.stopFollowing(node, "branched", "Sub-agent transcript branched; live updates stopped.");
      return;
    }
    if (node.readFailures >= MAX_READ_FAILURES) this.emitNotification(node, "unreadable", "info", "Sub-agent transcript is readable again.");
    node.readFailures = 0;
    node.fileKey = fileKey;
    const turnState = support.childTurnState({ discovered: node.discovered, childSnapshot: snap, parentSpawn: this.parentSpawnFor(node) });
    this.emitRows(node, this.takeRows(node, snap, isTerminal(turnState)));
    this.applySpawnUpdates(node.sessionId, snap.subagentSpawns);

    if (isTerminal(turnState)) {
      this.settleChild(node, turnState);
    } else if (node.pendingParentCancel) {
      this.settleChild(node, "canceled", "Parent turn was stopped.");
    } else if (turnState === "running" && !node.turnStarted) {
      node.turnStarted = true;
      this.session.emit({ type: "session.turn", sessionId: node.sessionId, turnId: `${node.sessionId}:turn:${node.turnNumber}`, state: "started" });
    }
    // An unannounced child's outcome is recorded in this transcript only: look again once it has been read.
    if (node.canParentNested && (node.discovered.hasUnannouncedChildren || this.needsDiscovery(node.sessionId, snap.subagentSpawns))) {
      this.scheduleDiscover();
    }
  }

  private async flushOneBeforeFreeze(node: LiveSubsession): Promise<void> {
    if (node.closed || node.settled || this.session.isAborted) return;
    await this.readAndApplyChild(node);
  }

  private stopFollowing(node: LiveSubsession, idSuffix: string, message: string): void {
    node.stopped = true;
    this.emitNotification(node, idSuffix, "warning", message);
    this.detachReader(node);
    this.settleWithoutTranscript(node);
    this.syncWatcher();
  }

  /** The child cannot be read: only the parent's word about this turn, or a Stop, can end it. */
  private settleWithoutTranscript(node: LiveSubsession): void {
    const spawn = this.parentSpawnFor(node);
    if (spawn?.parentOutcome && spawn.parentOutcomeAt !== node.staleParentOutcomeAt) this.settleChild(node, spawn.parentOutcome);
    else if (node.pendingParentCancel) this.settleChild(node, "canceled", "Parent turn was stopped.");
  }

  private settleChild(node: LiveSubsession, state: SubagentTerminalStatus, message?: string): void {
    if (node.settled || node.closed) return;
    node.settled = true;
    node.outcome = state;
    this.emitConclusion(node);
    this.host.emitTerminalTurn(node.sessionId, `${node.sessionId}:turn:${node.turnNumber}`, state, message);
    this.detachReader(node);
    this.syncWatcher();
    if (this.blockedByCap) { this.blockedByCap = false; this.scheduleDiscover(); }
  }

  /** Make `snap` the child's current snapshot and return the rows to emit for it; `ended` matters on the first read only. */
  private takeRows(node: LiveSubsession, snap: TranscriptSnapshot, ended: boolean): TimelineRow[] {
    const isFirst = node.snapshot === null;
    node.snapshot = snap;
    const annotated = annotateSubagentToolItems(snap, node.childLinks.unambiguous);
    if (isFirst) {
      const seeded = seedTimeline(annotated);
      node.timeline = seeded.state;
      return node.budget.seed(seeded.rows, ended);
    }
    const updated: Array<[string, TimelineEntry]> = [];
    const rows = diffTimeline(annotated, node.timeline, {}, { onEntry: (id, entry) => { updated.push([id, entry]); } });
    for (const [id, entry] of updated) node.timeline.set(id, entry);
    return node.budget.admit(rows);
  }

  private emitRows(node: LiveSubsession, rows: readonly TimelineRow[]): void {
    for (const row of rows) this.session.emit({ type: "timeline.item", sessionId: node.sessionId, item: row.item, timestamp: row.timestamp });
  }

  private emitConclusion(node: LiveSubsession): void {
    if (node.snapshot) this.emitRows(node, node.budget.conclusion(node.snapshot.items, node.snapshot.timestamps));
  }

  private emitNotification(node: LiveSubsession, idSuffix: string, level: "info" | "warning", message: string): void {
    this.session.emit({
      type: "timeline.item", sessionId: node.sessionId,
      item: { type: "notification", id: `${node.sessionId}:${idSuffix}`, level, message },
    });
  }

  private teardownChildren(children: readonly LiveSubsession[], cancelMessage: string | undefined): void {
    for (const child of children) {
      this.detachReader(child);
      if (child.closed) continue;
      if (cancelMessage && !child.settled) {
        this.host.emitTerminalTurn(child.sessionId, `${child.sessionId}:turn:${child.turnNumber}`, "canceled", cancelMessage);
        child.settled = true;
      }
      child.closed = true;
      this.session.emit({ type: "session.closed", sessionId: child.sessionId });
      this.session.deps.subsessionRegistry?.release(child.sessionId);
    }
  }
}
