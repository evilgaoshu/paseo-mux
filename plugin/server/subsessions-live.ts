import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { DiscoveredSubagent, ParentSubagentSpawn, SubagentTerminalStatus } from "./harness/subagent-types.js";
import type { TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { fitRowToBudget, selectBoundedChildRowsWithStats, serializedItemBytes } from "./subsessions-bounds.js";
import { diffTimeline, emptyTimelineState, seedTimeline, type TimelineState } from "./timeline.js";

export const DEFAULT_MAX_SUBAGENTS = 32;
export const DEFAULT_MAX_SUBAGENT_ITEMS = 200;
export const DEFAULT_MAX_SUBAGENT_BYTES = 2 * 1024 * 1024;
export const MAX_SUBAGENT_DEPTH = 8;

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

const WATCH_DEBOUNCE_MS = 40;
const FINAL_FLUSH_MS = 250;

export interface LiveSubsessionSeed {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly discovered: DiscoveredSubagent;
  readonly depth: number;
  readonly canParentNested: boolean;
  readonly snapshot: TranscriptSnapshot | null;
  readonly timeline: TimelineState;
  readonly emittedItems: number;
  readonly emittedBytes: number;
  readonly truncated: boolean;
  readonly turnNumber: number;
  readonly settled: boolean;
  readonly cancelledWithParentTurn: boolean;
  readonly hasDiscoveredChildren: boolean;
  readonly childLinks: Map<string, string>;
  readonly unreadableNotified: boolean;
}

interface LiveSubsession {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly depth: number;
  readonly canParentNested: boolean;
  discovered: DiscoveredSubagent;
  locator: TranscriptLocator;
  reader: TranscriptReader | null;
  unsubscribe: (() => void) | null;
  snapshot: TranscriptSnapshot | null;
  timeline: TimelineState;
  emittedItems: number;
  emittedBytes: number;
  truncated: boolean;
  turnNumber: number;
  settled: boolean;
  settledChainHead: string | null;
  closed: boolean;
  cancelledWithParentTurn: boolean;
  pendingParentCancel: boolean;
  hasDiscoveredChildren: boolean;
  readonly childLinks: Map<string, string>;
  unreadableNotified: boolean;
  readInFlight: boolean;
  readQueued: boolean;
}

export interface LiveRunnerHost {
  isLocalEligible(): boolean;
  allocateId(canonicalId: string, onClose: () => boolean): string;
  recordRootLink(timelineItemId: string, sessionId: string): boolean;
  emitCapNotice(maxSubagents: number): void;
  emitTerminalTurn(sessionId: string, turnId: string, state: SubagentTerminalStatus, message?: string): void;
}

/**
 * Agent-neutral live subsession runner: event-driven discovery via `watchForNewSubagents`,
 * incremental child `TranscriptReader` streaming, multi-turn resume, Stop & bounded freeze flush.
 */
export class LiveSubsessionRunner {
  private readonly byId = new Map<string, LiveSubsession>();
  private readonly byCanonical = new Map<string, LiveSubsession>();
  private parentLocator: TranscriptLocator | null = null;
  private parentSnapshot: TranscriptSnapshot | null = null;
  private dirWatchStop: (() => void) | null = null;
  private watchLocatorPath: string | null = null;
  private discoverTimer: NodeJS.Timeout | undefined;
  private readonly pendingFlushes = new Set<{ timer: NodeJS.Timeout; finish: () => void }>();
  private discoverInFlight = false;
  private discoverQueued = false;
  private closingOrFrozen = false;

  constructor(
    private readonly session: MuxHarnessSession,
    private readonly host: LiveRunnerHost,
  ) {}

  get activeCount(): number { return this.byId.size; }

  /** Adopt a replayed subsession from `SubsessionManager.emitPreparedReplay()` into live tracking. */
  adoptReplayed(seed: LiveSubsessionSeed, parentLocator: TranscriptLocator, parentSnapshot: TranscriptSnapshot | null): void {
    this.parentLocator = parentLocator;
    if (parentSnapshot) this.parentSnapshot = parentSnapshot;
    const node: LiveSubsession = {
      sessionId: seed.sessionId,
      parentSessionId: seed.parentSessionId,
      depth: seed.depth,
      canParentNested: seed.canParentNested,
      discovered: seed.discovered,
      locator: seed.discovered.locator,
      reader: null,
      unsubscribe: null,
      snapshot: seed.snapshot,
      timeline: seed.timeline,
      emittedItems: seed.emittedItems,
      emittedBytes: seed.emittedBytes,
      truncated: seed.truncated,
      turnNumber: seed.turnNumber,
      settled: seed.settled,
      settledChainHead: seed.settled ? (seed.snapshot?.chainHead ?? null) : null,
      closed: false,
      cancelledWithParentTurn: seed.cancelledWithParentTurn,
      pendingParentCancel: false,
      hasDiscoveredChildren: seed.hasDiscoveredChildren,
      childLinks: seed.childLinks,
      unreadableNotified: seed.unreadableNotified,
      readInFlight: false,
      readQueued: false,
    };
    this.byId.set(node.sessionId, node);
    this.byCanonical.set(node.discovered.canonicalId, node);
    if (!node.settled && !node.unreadableNotified) this.attachReader(node);
    this.syncWatcher();
  }

  /** Handle an accepted parent snapshot update (0 overhead when no spawns and no active subsessions). */
  onParentSnapshot(locator: TranscriptLocator | null, snapshot: TranscriptSnapshot): void {
    if (this.closingOrFrozen || !this.host.isLocalEligible()) return;
    if (locator) this.parentLocator = locator;
    if (!this.parentLocator) return;
    this.parentSnapshot = snapshot;
    const spawns = snapshot.subagentSpawns;
    if (!spawns?.length && this.byId.size === 0) {
      this.stopDirWatch();
      return;
    }

    let hasUnlinked = false;
    for (const s of spawns ?? []) {
      const existing = this.byCanonical.get(s.toolCallId);
      if (!existing) {
        hasUnlinked = true;
        continue;
      }
      if (s.cancelledWithParentTurn !== undefined && existing.discovered.cancelledWithParentTurn === undefined) {
        existing.cancelledWithParentTurn = s.cancelledWithParentTurn;
      }
      if (!existing.settled && s.parentOutcome !== null) {
        void this.pollChild(existing);
      }
    }

    this.syncWatcher();
    if (hasUnlinked || this.hasUnsettled()) this.scheduleDiscover();
  }

  /** Parent turn was canceled (Stop): cancel ONLY children with `cancelledWithParentTurn === true`. */
  onParentTurnCanceled(): void {
    if (this.closingOrFrozen) return;
    for (const child of this.byId.values()) {
      if (child.closed || child.settled || !child.cancelledWithParentTurn) continue;
      void this.pollChild(child, { settleOnParentCancel: true });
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
    this.byId.delete(sessionId);
    this.byCanonical.delete(child.discovered.canonicalId);
    this.syncWatcher();
    return wasClosed;
  }

  /** Freeze/rebind teardown: snapshot old children synchronously, flush readable unsettled ones (≤ 250ms), never race with a new conversation. */
  teardownWithFinalFlush(cancelMessage: string, resetForRebind: boolean): void {
    this.stopDirWatch();
    this.clearDiscoverTimer();
    if (!resetForRebind) this.closingOrFrozen = true;
    const oldChildren = [...this.byId.values()];
    this.byId.clear();
    this.byCanonical.clear();
    if (resetForRebind) {
      this.parentLocator = null;
      this.parentSnapshot = null;
    }
    const toFlush = oldChildren.filter((c) => !c.closed && !c.settled && !c.unreadableNotified);
    if (toFlush.length === 0) {
      this.teardownChildren(oldChildren, cancelMessage);
      return;
    }
    let done = false;
    const entry: { timer: NodeJS.Timeout; finish: () => void } = {
      timer: undefined as unknown as NodeJS.Timeout,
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
    this.stopDirWatch();
    this.clearDiscoverTimer();
    for (const pf of [...this.pendingFlushes]) pf.finish();
    const remaining = [...this.byId.values()];
    this.byId.clear();
    this.byCanonical.clear();
    this.teardownChildren(remaining, "Chat closed while sub-agent was still running.");
  }

  private hasUnsettled(): boolean {
    for (const c of this.byId.values()) if (!c.closed && !c.settled) return true;
    return false;
  }

  private hasUnlinkedSpawns(): boolean {
    const spawns = this.parentSnapshot?.subagentSpawns;
    if (spawns?.some((s) => !this.byCanonical.has(s.toolCallId))) return true;
    for (const c of this.byId.values()) {
      if (!c.closed && c.canParentNested && c.snapshot?.subagentSpawns?.some((s) => !this.byCanonical.has(s.toolCallId))) return true;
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
    const needWatch =
      this.hasUnlinkedSpawns() ||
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
      onChange: () => {
        this.scheduleDiscover();
        this.checkSettledForResume();
      },
    });
  }

  private stopDirWatch(): void {
    this.dirWatchStop?.();
    this.dirWatchStop = null;
    this.watchLocatorPath = null;
  }

  private clearDiscoverTimer(): void {
    if (this.discoverTimer) { clearTimeout(this.discoverTimer); this.discoverTimer = undefined; }
  }

  private scheduleDiscover(): void {
    if (this.closingOrFrozen || this.session.isAborted) return;
    if (this.discoverTimer) return;
    this.discoverTimer = setTimeout(() => {
      this.discoverTimer = undefined;
      void this.runDiscovery();
    }, WATCH_DEBOUNCE_MS);
    this.discoverTimer.unref?.();
  }

  private async runDiscovery(): Promise<void> {
    if (this.closingOrFrozen || this.session.isAborted || !this.parentLocator || !this.parentSnapshot) return;
    if (this.discoverInFlight) { this.discoverQueued = true; return; }
    this.discoverInFlight = true;
    try {
      do {
        this.discoverQueued = false;
        await this.discoverTree(this.parentLocator, this.parentSnapshot, null, null, this.session.sessionId, 1, null);
      } while (this.discoverQueued && !this.closingOrFrozen && !this.session.isAborted);
    } finally {
      this.discoverInFlight = false;
      this.syncWatcher();
    }
  }

  private async discoverTree(
    locator: TranscriptLocator, snapshot: TranscriptSnapshot, parentCanonicalId: string | null,
    parentAgentId: string | null, parentSessionId: string, depth: number, parentNode: LiveSubsession | null,
  ): Promise<void> {
    const support = this.session.adapter.subagents;
    if (!support || this.closingOrFrozen || this.session.isAborted || depth > MAX_SUBAGENT_DEPTH || !snapshot.subagentSpawns?.length) return;
    const discovered = await support.discover({
      parentLocator: locator, parentSnapshot: snapshot, parentCanonicalId, parentAgentId,
      cwd: this.session.state.binding.cwd, host: this.session.deps.host, signal: this.session.signal,
    }).catch(() => [] as readonly DiscoveredSubagent[]);
    if (this.closingOrFrozen || this.session.isAborted) return;

    const maxSubagents = Math.max(1, this.session.deps.subsessionMaxCount ?? DEFAULT_MAX_SUBAGENTS);
    const spawnByTool = new Map(snapshot.subagentSpawns.map((s) => [s.toolCallId, s]));

    for (const child of discovered) {
      if (this.closingOrFrozen || this.session.isAborted) return;
      const existing = this.byCanonical.get(child.canonicalId);
      if (existing) {
        const prevHint = existing.discovered.statusHint;
        existing.discovered = child;
        if (child.cancelledWithParentTurn !== undefined) existing.cancelledWithParentTurn = child.cancelledWithParentTurn;
        if (!existing.settled && child.statusHint && child.statusHint !== prevHint) {
          void this.pollChild(existing);
        }
        if (existing.canParentNested && existing.snapshot && !existing.snapshot.unreadable && existing.snapshot.subagentSpawns?.length && depth < MAX_SUBAGENT_DEPTH) {
          await this.discoverTree(existing.locator, existing.snapshot, existing.discovered.canonicalId, existing.discovered.childAgentId ?? null, existing.sessionId, depth + 1, existing);
        }
        continue;
      }

      if (this.byId.size >= maxSubagents) {
        this.host.emitCapNotice(maxSubagents);
        break;
      }
      await this.admitLiveChild(child, parentSessionId, depth, spawnByTool.get(child.toolCallId), parentNode);
    }
  }

  private async admitLiveChild(
    discovered: DiscoveredSubagent, parentSessionId: string, depth: number,
    parentSpawn: ParentSubagentSpawn | undefined, parentNode: LiveSubsession | null,
  ): Promise<void> {
    const support = this.session.adapter.subagents;
    if (!support || this.closingOrFrozen || this.session.isAborted) return;

    let sessionId = "";
    sessionId = this.host.allocateId(discovered.canonicalId, () => this.handleExternalClose(sessionId));
    const reader = support.openSubagentTranscript(discovered.locator);
    let childSnap: TranscriptSnapshot | null = null;
    let readFailed = false;
    try { childSnap = await reader.snapshot(this.session.signal); } catch { readFailed = true; }
    if (this.closingOrFrozen || this.session.isAborted) {
      reader.close();
      this.session.deps.subsessionRegistry?.release(sessionId);
      return;
    }

    const turnState = childSnap ? support.childTurnState({ discovered, childSnapshot: childSnap, parentSpawn }) : null;
    const isTerminal = turnState === "completed" || turnState === "failed" || turnState === "canceled";
    const hasNestedSpawns = Boolean(childSnap && !childSnap.unreadable && childSnap.subagentSpawns?.length);
    const canParentNested = depth < MAX_SUBAGENT_DEPTH && Boolean(support.supportsNesting) && (!isTerminal || hasNestedSpawns);

    const node: LiveSubsession = {
      sessionId, parentSessionId, depth, canParentNested, discovered, locator: discovered.locator,
      reader: null, unsubscribe: null, snapshot: childSnap, timeline: emptyTimelineState(),
      emittedItems: 0, emittedBytes: 0, truncated: false, turnNumber: 1,
      settled: isTerminal, settledChainHead: isTerminal ? (childSnap?.chainHead ?? null) : null,
      closed: false, cancelledWithParentTurn: discovered.cancelledWithParentTurn ?? parentSpawn?.cancelledWithParentTurn ?? false,
      pendingParentCancel: false, hasDiscoveredChildren: false, childLinks: new Map(), unreadableNotified: false,
      readInFlight: false, readQueued: false,
    };
    this.byId.set(sessionId, node);
    this.byCanonical.set(discovered.canonicalId, node);

    this.session.emit({
      type: "session.opened", sessionId, parentSessionId,
      ...(discovered.toolCallId ? { toolCallId: discovered.toolCallId } : {}),
      capabilities: canParentNested ? ["session.subsession"] : [], restoration: "parent",
      ...(discovered.title ? { title: discovered.title } : {}),
      ...(discovered.description ? { description: discovered.description } : {}),
      cwd: discovered.cwd || this.session.state.binding.cwd || "/",
    });

    this.emitInitialChildItems(node, readFailed);

    const turnId = `${sessionId}:turn:1`;
    if (isTerminal) {
      this.host.emitTerminalTurn(sessionId, turnId, turnState);
    } else if (turnState === "running") {
      this.session.emit({ type: "session.turn", sessionId, turnId, state: "started" });
    }
    this.session.emit({ type: "session.ready", sessionId });

    // Link & upsert parent's `sub_agent` tool card AFTER child `session.opened` + `session.ready` (no dangling childSessionId).
    if (discovered.parentTimelineItemId) {
      if (parentNode) {
        parentNode.hasDiscoveredChildren = true;
        parentNode.childLinks.set(discovered.parentTimelineItemId, sessionId);
        this.emitUpdatedChildLinks(parentNode);
      } else if (this.host.recordRootLink(discovered.parentTimelineItemId, sessionId)) {
        this.session.refreshParentSubagentItems();
      }
    }

    if (isTerminal || node.unreadableNotified) {
      reader.close();
    } else {
      node.reader = reader;
      node.unsubscribe = reader.subscribe(() => { void this.pollChild(node); });
    }

    if (node.canParentNested && childSnap && !childSnap.unreadable && childSnap.subagentSpawns?.length && depth < MAX_SUBAGENT_DEPTH) {
      await this.discoverTree(node.locator, childSnap, node.discovered.canonicalId, node.discovered.childAgentId ?? null, node.sessionId, depth + 1, node);
    }
  }

  private attachReader(node: LiveSubsession): void {
    const support = this.session.adapter.subagents;
    if (!support || node.reader || node.closed || this.closingOrFrozen) return;
    const reader = support.openSubagentTranscript(node.locator);
    node.reader = reader;
    node.unsubscribe = reader.subscribe(() => { void this.pollChild(node); });
  }

  private detachReader(node: LiveSubsession): void {
    node.unsubscribe?.();
    node.unsubscribe = null;
    node.reader?.close();
    node.reader = null;
  }

  private checkSettledForResume(): void {
    if (this.closingOrFrozen || this.session.isAborted) return;
    for (const node of this.byId.values()) {
      if (node.closed || !node.settled || node.unreadableNotified || node.readInFlight) continue;
      void this.probeSettledChild(node);
    }
  }

  private async probeSettledChild(node: LiveSubsession): Promise<void> {
    const support = this.session.adapter.subagents;
    if (!support || node.closed || !node.settled || this.closingOrFrozen || this.session.isAborted) return;
    node.readInFlight = true;
    const reader = support.openSubagentTranscript(node.locator);
    try {
      const snap = await reader.snapshot(this.session.signal).catch(() => null);
      if (!snap || snap.unreadable || node.closed || this.closingOrFrozen || this.session.isAborted) return;
      if (snap.chainHead === node.settledChainHead) return;
      if (node.snapshot && !snap.extendsPrevious(node.snapshot)) return;
      const parentSpawn = this.parentSpawnFor(node);
      const nextState = support.childTurnState({ discovered: node.discovered, childSnapshot: snap, parentSpawn });
      node.turnNumber++;
      const turnId = `${node.sessionId}:turn:${node.turnNumber}`;
      this.session.emit({ type: "session.turn", sessionId: node.sessionId, turnId, state: "started" });
      node.snapshot = snap;
      this.emitDiffedChildItems(node, snap);
      if (nextState === "completed" || nextState === "failed" || nextState === "canceled") {
        this.host.emitTerminalTurn(node.sessionId, turnId, nextState);
        node.settled = true;
        node.settledChainHead = snap.chainHead;
      } else {
        node.settled = false;
        node.settledChainHead = null;
        this.attachReader(node);
        this.syncWatcher();
      }
      if (node.canParentNested && snap.subagentSpawns?.length && node.depth < MAX_SUBAGENT_DEPTH) {
        this.scheduleDiscover();
      }
    } finally {
      reader.close();
      node.readInFlight = false;
    }
  }

  private parentSpawnFor(node: LiveSubsession): ParentSubagentSpawn | undefined {
    const parentSnap = node.parentSessionId === this.session.sessionId
      ? this.parentSnapshot
      : this.byId.get(node.parentSessionId)?.snapshot;
    return parentSnap?.subagentSpawns?.find((s) => s.toolCallId === node.discovered.toolCallId);
  }

  private async pollChild(node: LiveSubsession, opts?: { settleOnParentCancel?: boolean }): Promise<void> {
    if (node.closed || this.closingOrFrozen || this.session.isAborted) return;
    if (opts?.settleOnParentCancel) node.pendingParentCancel = true;
    if (node.readInFlight) { node.readQueued = true; return; }
    node.readInFlight = true;
    try {
      do {
        node.readQueued = false;
        await this.readAndApplyChild(node);
      } while (node.readQueued && !node.closed && !node.settled && !this.closingOrFrozen && !this.session.isAborted);
    } finally {
      node.readInFlight = false;
    }
  }

  private async readAndApplyChild(node: LiveSubsession): Promise<void> {
    const support = this.session.adapter.subagents;
    if (!support || node.closed || this.session.isAborted) return;
    const cancelIfUnsettled = node.pendingParentCancel;
    node.pendingParentCancel = false;
    let snap: TranscriptSnapshot | null = null;
    if (node.reader) {
      snap = await node.reader.snapshot(this.session.signal).catch(() => null);
    } else {
      const temp = support.openSubagentTranscript(node.locator);
      try { snap = await temp.snapshot(this.session.signal).catch(() => null); } finally { temp.close(); }
    }
    if (node.closed || this.session.isAborted) return;

    if (!snap || snap.unreadable) {
      if (!node.unreadableNotified) {
        node.unreadableNotified = true;
        this.session.emit({
          type: "timeline.item", sessionId: node.sessionId,
          item: { type: "notification", id: `${node.sessionId}:unreadable`, level: "warning", message: unreadableChildMessage(snap, snap === null) },
        });
      }
      if (snap?.unreadable) {
        this.detachReader(node);
        this.syncWatcher();
      }
      const parentOutcome = this.parentSpawnFor(node)?.parentOutcome;
      if (parentOutcome && !node.settled) {
        this.settleChild(node, parentOutcome);
      } else if (cancelIfUnsettled && !node.settled) {
        this.settleChild(node, "canceled", "Parent turn was stopped.");
      }
      return;
    }

    if (node.snapshot && !snap.extendsPrevious(node.snapshot)) {
      if (!node.unreadableNotified) {
        node.unreadableNotified = true;
        this.session.emit({
          type: "timeline.item", sessionId: node.sessionId,
          item: { type: "notification", id: `${node.sessionId}:branched`, level: "warning", message: "Sub-agent transcript branched; live updates stopped." },
        });
      }
      this.detachReader(node);
      this.syncWatcher();
      return;
    }

    node.snapshot = snap;
    this.emitDiffedChildItems(node, snap);

    const turnState = support.childTurnState({
      discovered: node.discovered,
      childSnapshot: snap,
      parentSpawn: this.parentSpawnFor(node),
    });
    if (turnState === "completed" || turnState === "failed" || turnState === "canceled") {
      this.settleChild(node, turnState);
    } else if (cancelIfUnsettled && !node.settled) {
      this.settleChild(node, "canceled", "Parent turn was stopped.");
    }

    if (node.canParentNested && snap.subagentSpawns?.length && node.depth < MAX_SUBAGENT_DEPTH) {
      this.scheduleDiscover();
    }
  }

  private async flushOneBeforeFreeze(node: LiveSubsession): Promise<void> {
    if (node.closed || node.settled || this.session.isAborted) return;
    await this.readAndApplyChild(node);
  }

  private settleChild(node: LiveSubsession, state: SubagentTerminalStatus, message?: string): void {
    if (node.settled || node.closed) return;
    node.settled = true;
    node.settledChainHead = node.snapshot?.chainHead ?? null;
    this.host.emitTerminalTurn(node.sessionId, `${node.sessionId}:turn:${node.turnNumber}`, state, message);
    this.detachReader(node);
    this.syncWatcher();
  }

  private emitInitialChildItems(node: LiveSubsession, readFailed: boolean): void {
    if (readFailed || !node.snapshot || node.snapshot.unreadable) {
      node.unreadableNotified = true;
      this.session.emit({
        type: "timeline.item", sessionId: node.sessionId,
        item: { type: "notification", id: `${node.sessionId}:unreadable`, level: "warning", message: unreadableChildMessage(node.snapshot, readFailed) },
      });
      return;
    }
    const maxItems = Math.max(1, this.session.deps.subsessionMaxItems ?? DEFAULT_MAX_SUBAGENT_ITEMS);
    const maxBytes = Math.max(256, this.session.deps.subsessionMaxBytes ?? DEFAULT_MAX_SUBAGENT_BYTES);
    const seeded = seedTimeline(annotateSubagentToolItems(node.snapshot, node.childLinks));
    node.timeline = seeded.state;
    const bounded = selectBoundedChildRowsWithStats(seeded.rows, node.sessionId, maxItems, maxBytes);
    node.emittedItems = bounded.contentItems;
    node.emittedBytes = bounded.contentBytes;
    node.truncated = bounded.truncated;
    for (const row of bounded.rows) {
      this.session.emit({ type: "timeline.item", sessionId: node.sessionId, item: row.item, timestamp: row.timestamp });
    }
  }

  private emitDiffedChildItems(node: LiveSubsession, snap: TranscriptSnapshot): void {
    const updated: Array<{ id: string; entry: ReturnType<TimelineState["get"]> }> = [];
    const rows = diffTimeline(annotateSubagentToolItems(snap, node.childLinks), node.timeline, {}, {
      onEntry: (id, entry) => { updated.push({ id, entry }); },
    });
    for (const { id, entry } of updated) if (entry) node.timeline.set(id, entry);
    this.emitRowsBounded(node, rows);
  }

  private emitUpdatedChildLinks(parentNode: LiveSubsession): void {
    if (!parentNode.snapshot || parentNode.snapshot.unreadable || parentNode.closed) return;
    this.emitDiffedChildItems(parentNode, parentNode.snapshot);
  }

  private emitRowsBounded(node: LiveSubsession, rows: readonly { item: ProviderTimelineItem; timestamp?: string }[]): void {
    const maxItems = Math.max(1, this.session.deps.subsessionMaxItems ?? DEFAULT_MAX_SUBAGENT_ITEMS);
    const maxBytes = Math.max(256, this.session.deps.subsessionMaxBytes ?? DEFAULT_MAX_SUBAGENT_BYTES);
    for (const row of rows) {
      if (node.truncated) break;
      const size = serializedItemBytes(row.item);
      if (node.emittedItems >= maxItems || node.emittedBytes + size > maxBytes) {
        if (node.emittedItems < maxItems && node.emittedBytes + size > maxBytes) {
          const remaining = maxBytes - node.emittedBytes;
          if (remaining >= 256 || node.emittedItems === 0) {
            const fitted = fitRowToBudget(row, Math.max(128, remaining), `${node.sessionId}:oversized:live`);
            node.emittedItems++;
            node.emittedBytes += fitted.bytes;
            this.session.emit({
              type: "timeline.item",
              sessionId: node.sessionId,
              item: fitted.row.item,
              timestamp: fitted.row.timestamp,
            });
          }
        }
        node.truncated = true;
        const reason = node.emittedItems >= maxItems ? `capped at ${maxItems} items` : "size limit reached";
        this.session.emit({
          type: "timeline.item", sessionId: node.sessionId,
          item: { type: "notification", id: `${node.sessionId}:truncated`, level: "info", message: `Sub-agent timeline ${reason}; further live entries are omitted until reopen.` },
        });
        break;
      }
      node.emittedItems++;
      node.emittedBytes += size;
      this.session.emit({ type: "timeline.item", sessionId: node.sessionId, item: row.item, timestamp: row.timestamp });
    }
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
