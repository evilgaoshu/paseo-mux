import { remoteHostOf } from "../shared/remote.js";
import type { DiscoveredSubagent, SubagentTerminalStatus, SubagentTurnState } from "./harness/subagent-types.js";
import type { TranscriptLocator, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { selectBoundedChildRows, selectBoundedChildRowsWithStats } from "./subsessions-bounds.js";
import {
  annotateSubagentToolItems,
  DEFAULT_MAX_SUBAGENT_BYTES,
  DEFAULT_MAX_SUBAGENT_ITEMS,
  DEFAULT_MAX_SUBAGENTS,
  LiveSubsessionRunner,
  MAX_SUBAGENT_DEPTH,
  unreadableChildMessage,
} from "./subsessions-live.js";
import { seedTimeline, type TimelineState } from "./timeline.js";

export {
  annotateSubagentToolItems,
  DEFAULT_MAX_SUBAGENT_BYTES,
  DEFAULT_MAX_SUBAGENT_ITEMS,
  DEFAULT_MAX_SUBAGENTS,
  MAX_SUBAGENT_DEPTH,
  selectBoundedChildRows,
  unreadableChildMessage,
};

interface PreparedSubsession {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly discovered: DiscoveredSubagent;
  readonly depth: number;
  readonly snapshot: TranscriptSnapshot | null;
  readonly readFailed: boolean;
  readonly turnState: SubagentTurnState;
  readonly cancelledWithParentTurn: boolean;
  hasDiscoveredChildren: boolean;
  childIdsByToolItemId: Map<string, string>;
}

/** Read-only sub-agent subsession replay and teardown; isolated from parent turn, config, usage, and freeze state. */
export class SubsessionManager {
  private prepared: {
    parentLocator: TranscriptLocator;
    parentSnapshot: TranscriptSnapshot;
    nodes: PreparedSubsession[];
    capped: boolean;
    maxSubagents: number;
  } | null = null;
  private readonly rootLinks = new Map<string, string>();
  private readonly live: LiveSubsessionRunner;
  private capNoticeEmitted = false;
  private closed = false;

  constructor(private readonly session: MuxHarnessSession) {
    this.live = new LiveSubsessionRunner(session, {
      isLocalEligible: () => this.isLocalEligible(),
      allocateId: (canonicalId, onClose) => this.allocateIdWithHandler(canonicalId, onClose),
      recordRootLink: (timelineItemId, sessionId) => {
        if (this.rootLinks.get(timelineItemId) === sessionId) return false;
        this.rootLinks.set(timelineItemId, sessionId);
        return true;
      },
      emitCapNotice: (maxSubagents) => this.emitCapNotice(maxSubagents),
      emitTerminalTurn: (sessionId, turnId, state, message) => this.emitTerminalTurn(sessionId, turnId, state, message),
    });
  }
  get hasPreparedReplay(): boolean { return this.prepared !== null; }
  get rootChildLinks(): ReadonlyMap<string, string> { return this.rootLinks; }

  private isLocalEligible(): boolean {
    if (this.closed || this.session.isAborted || !this.session.adapter.subagents) return false;
    const activeCaps = this.session.deps.negotiatedCapabilities ?? this.session.capabilities;
    if (!activeCaps.includes("session.subsession")) return false;
    const { binding, paneId } = this.session.state;
    return remoteHostOf(binding.terminalId) === null && (paneId === null || remoteHostOf(paneId) === null);
  }

  private allocateIdWithHandler(canonicalId: string, onClose: () => boolean): string {
    const registry = this.session.deps.subsessionRegistry;
    if (!registry) return canonicalId;
    return registry.allocate(this.session.sessionId, canonicalId, onClose, this.session.deps.isMainSession);
  }

  private allocateId(canonicalId: string): string {
    let id = "";
    id = this.allocateIdWithHandler(canonicalId, () => this.live.handleExternalClose(id));
    return id;
  }

  /** Discover and snapshot confined, evidence-linked sub-agents during open (0 FS calls when none, unnegotiated, or remote). */
  async prepareReplay(parentLocator: TranscriptLocator, parentSnapshot: TranscriptSnapshot): Promise<ReadonlyMap<string, string>> {
    this.discardPrepared();
    const support = this.session.adapter.subagents;
    if (!support || !this.isLocalEligible() || !parentSnapshot.subagentSpawns?.length) return this.rootLinks;

    const maxSubagents = Math.max(1, this.session.deps.subsessionMaxCount ?? DEFAULT_MAX_SUBAGENTS);
    const { cwd } = this.session.state.binding;
    const host = this.session.deps.host;
    const nodes: PreparedSubsession[] = [];
    const allocatedIds: string[] = [];
    const visited = new Set<string>([parentLocator.nativeSessionKey]);
    let totalSelected = 0;
    let capped = false;

    const visit = async (
      locator: TranscriptLocator, snapshot: TranscriptSnapshot, parentCanonicalId: string | null,
      parentAgentId: string | null, parentSessionId: string, depth: number,
      parentLinksOut: Map<string, string>, parentNode: PreparedSubsession | null,
    ): Promise<PreparedSubsession[]> => {
      if (this.closed || this.session.isAborted || depth > MAX_SUBAGENT_DEPTH || !snapshot.subagentSpawns?.length) return [];
      const discovered = await support.discover({
        parentLocator: locator, parentSnapshot: snapshot, parentCanonicalId, parentAgentId, cwd, host, signal: this.session.signal,
      }).catch(() => [] as readonly DiscoveredSubagent[]);
      if (this.closed || this.session.isAborted) return [];

      const spawnByToolId = new Map(snapshot.subagentSpawns.map((s) => [s.toolCallId, s]));
      const subtreesNewestFirst: PreparedSubsession[][] = [];
      for (let i = discovered.length - 1; i >= 0; i--) {
        const child = discovered[i]!;
        if (this.closed || this.session.isAborted) return [];
        if (visited.has(child.canonicalId)) continue;
        if (totalSelected >= maxSubagents) { capped = true; break; }
        visited.add(child.canonicalId);
        totalSelected++;
        const sessionId = this.allocateId(child.canonicalId);
        allocatedIds.push(sessionId);
        let childSnapshot: TranscriptSnapshot | null = null;
        let readFailed = false;
        const reader = support.openSubagentTranscript(child.locator);
        try { childSnapshot = await reader.snapshot(this.session.signal); } catch { readFailed = true; } finally { reader.close(); }
        if (this.closed || this.session.isAborted) return [];

        const parentSpawn = spawnByToolId.get(child.toolCallId);
        const turnState = childSnapshot ? support.childTurnState({ discovered: child, childSnapshot, parentSpawn }) : null;
        const node: PreparedSubsession = {
          sessionId, parentSessionId, discovered: child, depth, snapshot: childSnapshot, readFailed, turnState,
          cancelledWithParentTurn: child.cancelledWithParentTurn ?? parentSpawn?.cancelledWithParentTurn ?? false,
          hasDiscoveredChildren: false, childIdsByToolItemId: new Map(),
        };
        if (parentNode) parentNode.hasDiscoveredChildren = true;
        if (child.parentTimelineItemId) parentLinksOut.set(child.parentTimelineItemId, sessionId);
        let descendants: PreparedSubsession[] = [];
        if (support.supportsNesting && childSnapshot && !childSnapshot.unreadable && childSnapshot.subagentSpawns?.length && depth < MAX_SUBAGENT_DEPTH) {
          descendants = await visit(child.locator, childSnapshot, child.canonicalId, child.childAgentId ?? null, sessionId, depth + 1, node.childIdsByToolItemId, node);
        }
        if (this.closed || this.session.isAborted) return [];
        subtreesNewestFirst.push([node, ...descendants]);
      }
      // Emit retained subtrees in chronological order while preserving parent-before-child inside each subtree.
      const ordered: PreparedSubsession[] = [];
      for (let i = subtreesNewestFirst.length - 1; i >= 0; i--) {
        ordered.push(...subtreesNewestFirst[i]!);
      }
      return ordered;
    };

    nodes.push(...(await visit(parentLocator, parentSnapshot, null, null, this.session.sessionId, 1, this.rootLinks, null)));
    if (this.closed || this.session.isAborted) {
      for (const id of allocatedIds) this.session.deps.subsessionRegistry?.release(id);
      this.rootLinks.clear();
      return this.rootLinks;
    }
    if (nodes.length > 0 || capped) this.prepared = { parentLocator, parentSnapshot, nodes, capped, maxSubagents };
    return this.rootLinks;
  }

  /**
   * Emit prepared historical subsessions:
   * - Alive parent (`active`): finished emit terminal `session.turn`; running emit `started`; unreadable emit warning without `completed`.
   * - Dead/frozen parent (`readonly`): unfinished/unreadable settle as `canceled` (never `completed`) and emit `session.closed`.
   */
  emitPreparedReplay(): void {
    const batch = this.prepared;
    this.prepared = null;
    if (!batch || this.closed || this.session.isAborted) return;

    const support = this.session.adapter.subagents;
    const parentAlive = this.session.state.outcome === "active";
    const maxItems = Math.max(1, this.session.deps.subsessionMaxItems ?? DEFAULT_MAX_SUBAGENT_ITEMS);
    const maxBytes = Math.max(256, this.session.deps.subsessionMaxBytes ?? DEFAULT_MAX_SUBAGENT_BYTES);
    const fallbackCwd = this.session.state.binding.cwd || "/";

    for (const node of batch.nodes) {
      // Option B (maintainer decision): Paseo kills the connection if a `capabilities: []` session is used as `parentSessionId`.
      // Advertise ONLY `"session.subsession"` when a child has (or while alive may spawn) nested children; never any write capability.
      const canParentNested = node.depth < MAX_SUBAGENT_DEPTH &&
        (node.hasDiscoveredChildren || (Boolean(support?.supportsNesting) && parentAlive && node.turnState === "running"));
      this.session.emit({
        type: "session.opened", sessionId: node.sessionId, parentSessionId: node.parentSessionId,
        ...(node.discovered.toolCallId ? { toolCallId: node.discovered.toolCallId } : {}),
        capabilities: canParentNested ? ["session.subsession"] : [], restoration: "parent",
        ...(node.discovered.title ? { title: node.discovered.title } : {}),
        ...(node.discovered.description ? { description: node.discovered.description } : {}),
        cwd: node.discovered.cwd || fallbackCwd,
      });

      const emitStats = this.emitBoundedChildTimeline(node, maxItems, maxBytes);

      const turnId = `${node.sessionId}:turn:1`;
      let settled = false;
      if (node.turnState === "completed" || node.turnState === "failed" || node.turnState === "canceled") {
        settled = true;
        this.emitTerminalTurn(node.sessionId, turnId, node.turnState);
      } else if (node.turnState === "running" && parentAlive) {
        this.session.emit({ type: "session.turn", sessionId: node.sessionId, turnId, state: "started" });
      } else if (!parentAlive) {
        settled = true;
        this.emitTerminalTurn(node.sessionId, turnId, "canceled",
          node.turnState === "running" ? "Parent agent is no longer running." : "Sub-agent transcript could not be read and parent agent is no longer running.");
      }

      this.session.emit({ type: "session.ready", sessionId: node.sessionId });
      if (!parentAlive) {
        this.session.emit({ type: "session.closed", sessionId: node.sessionId });
        this.session.deps.subsessionRegistry?.release(node.sessionId);
      } else {
        this.live.adoptReplayed(
          {
            sessionId: node.sessionId,
            parentSessionId: node.parentSessionId,
            discovered: node.discovered,
            depth: node.depth,
            canParentNested,
            snapshot: node.snapshot,
            timeline: emitStats.timeline,
            emittedItems: emitStats.count,
            emittedBytes: emitStats.bytes,
            truncated: emitStats.truncated,
            turnNumber: 1,
            settled,
            cancelledWithParentTurn: node.cancelledWithParentTurn,
            hasDiscoveredChildren: node.hasDiscoveredChildren,
            childLinks: node.childIdsByToolItemId,
            unreadableNotified: emitStats.unreadableNotified,
          },
          batch.parentLocator,
          batch.parentSnapshot,
        );
      }
    }

    if (batch.capped) this.emitCapNotice(batch.maxSubagents);
  }

  private emitCapNotice(maxSubagents: number): void {
    if (this.capNoticeEmitted) return;
    this.capNoticeEmitted = true;
    this.session.emit({
      type: "session.notice", sessionId: this.session.sessionId,
      notice: { id: "subagent-count-capped", severity: "info", title: "Sub-agent limit reached",
        description: `Showing the most recent ${maxSubagents} sub-agents for this conversation; earlier sub-agents are omitted.` },
    });
  }

  private emitBoundedChildTimeline(node: PreparedSubsession, maxItems: number, maxBytes: number): {
    timeline: TimelineState; count: number; bytes: number; truncated: boolean; unreadableNotified: boolean;
  } {
    if (node.readFailed || !node.snapshot || node.snapshot.unreadable) {
      this.session.emit({
        type: "timeline.item", sessionId: node.sessionId,
        item: { type: "notification", id: `${node.sessionId}:unreadable`, level: "warning", message: unreadableChildMessage(node.snapshot, node.readFailed) },
      });
      return { timeline: new Map(), count: 0, bytes: 0, truncated: false, unreadableNotified: true };
    }
    const seeded = seedTimeline(annotateSubagentToolItems(node.snapshot, node.childIdsByToolItemId));
    const bounded = selectBoundedChildRowsWithStats(seeded.rows, node.sessionId, maxItems, maxBytes);
    for (const row of bounded.rows) {
      this.session.emit({ type: "timeline.item", sessionId: node.sessionId, item: row.item, timestamp: row.timestamp });
    }
    return {
      timeline: seeded.state,
      count: bounded.contentItems,
      bytes: bounded.contentBytes,
      truncated: bounded.truncated,
      unreadableNotified: false,
    };
  }

  private emitTerminalTurn(sessionId: string, turnId: string, state: SubagentTerminalStatus, message?: string): void {
    const error = state === "failed" ? { message: message ?? "Sub-agent failed." } : state === "canceled" && message ? { message } : undefined;
    this.session.emit({ type: "session.turn", sessionId, turnId, state, ...(error ? { error } : {}) });
  }

  onParentSnapshot(locator: TranscriptLocator | null, snapshot: TranscriptSnapshot): void {
    if (this.closed || this.session.isAborted || this.session.state.outcome !== "active") return;
    this.live.onParentSnapshot(locator, snapshot);
  }

  onParentTurnCanceled(): void {
    if (this.closed || this.session.isAborted) return;
    this.live.onParentTurnCanceled();
  }

  onParentFreeze(message = "Parent session became read-only."): void {
    this.live.teardownWithFinalFlush(message, false);
  }

  onParentRebind(): void {
    this.discardPrepared();
    this.live.teardownWithFinalFlush("Parent session switched to a new conversation.", true);
    this.capNoticeEmitted = false;
  }

  close(): void {
    if (this.closed) return;
    this.discardPrepared();
    this.live.close();
    this.closed = true;
  }

  /** Release any prepared (not yet emitted) subsession registrations and root links. */
  discardPrepared(): void {
    if (this.prepared) {
      for (const node of this.prepared.nodes) this.session.deps.subsessionRegistry?.release(node.sessionId);
      this.prepared = null;
    }
    this.rootLinks.clear();
  }
}
