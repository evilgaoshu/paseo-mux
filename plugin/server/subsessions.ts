import { remoteHostOf } from "../shared/remote.js";
import {
  type DiscoveredSubagent,
  findParentSpawnForDiscovered,
  groupParentSpawnsByToolCallId,
  type SubagentTerminalStatus,
  type SubagentTurnState,
} from "./harness/subagent-types.js";
import type { TranscriptLocator, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { type ChildRowBudget, selectBoundedChildRows } from "./subsessions-bounds.js";
import {
  annotateSubagentToolItems,
  type CapNoticeKind,
  DEFAULT_MAX_SUBAGENT_BYTES,
  DEFAULT_MAX_SUBAGENT_ITEMS,
  DEFAULT_MAX_SUBAGENTS,
  isTerminal,
  LiveSubsessionRunner,
  MAX_SUBAGENT_DEPTH,
  SubagentChildLinks,
  transcriptFileKey,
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
  readonly fileKey: string | null;
  readonly turnState: SubagentTurnState;
  readonly cancelledWithParentTurn: boolean;
  hasDiscoveredChildren: boolean;
  childLinks: SubagentChildLinks;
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
  private readonly rootLinks = new SubagentChildLinks();
  private readonly live: LiveSubsessionRunner;
  /** Newest parent snapshot seen while a prepared replay is still held back (bind path). */
  private heldParent: { locator: TranscriptLocator | null; snapshot: TranscriptSnapshot } | null = null;
  private readonly capNotices = new Set<CapNoticeKind>();
  private closed = false;

  constructor(private readonly session: MuxHarnessSession) {
    this.live = new LiveSubsessionRunner(session, {
      isLocalEligible: () => this.isLocalEligible(),
      allocateId: (canonicalId, onClose) => this.allocateIdWithHandler(canonicalId, onClose),
      recordRootLink: (timelineItemId, sessionId) => this.rootLinks.record(timelineItemId, sessionId),
      emitCapNotice: (maxSubagents, kind) => this.emitCapNotice(maxSubagents, kind),
      emitTerminalTurn: (sessionId, turnId, state, message) => this.emitTerminalTurn(sessionId, turnId, state, message),
    });
  }
  get hasPreparedReplay(): boolean { return this.prepared !== null; }
  get rootChildLinks(): ReadonlyMap<string, string> { return this.rootLinks.unambiguous; }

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

  /**
   * Discover and snapshot confined sub-agents during open. No FS calls when unnegotiated or remote, or without spawns
   * for an adapter that only finds announced ones.
   */
  async prepareReplay(parentLocator: TranscriptLocator, parentSnapshot: TranscriptSnapshot): Promise<ReadonlyMap<string, string>> {
    this.discardPrepared();
    const support = this.session.adapter.subagents;
    if (!support || !this.isLocalEligible() || (!parentSnapshot.subagentSpawns?.length && !support.discoversUnannounced)) {
      return this.rootLinks.unambiguous;
    }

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
      parentLinksOut: SubagentChildLinks, parentNode: PreparedSubsession | null,
    ): Promise<PreparedSubsession[]> => {
      const mayBeUnannounced = parentNode ? parentNode.discovered.hasUnannouncedChildren : support.discoversUnannounced;
      if (this.closed || this.session.isAborted || depth > MAX_SUBAGENT_DEPTH || (!snapshot.subagentSpawns?.length && !mayBeUnannounced)) return [];
      const discovered = await support.discover({
        parentLocator: locator, parentSnapshot: snapshot, parentCanonicalId, parentAgentId, cwd, host, signal: this.session.signal,
      }).catch(() => [] as readonly DiscoveredSubagent[]);
      if (this.closed || this.session.isAborted) return [];

      const spawnsByToolId = groupParentSpawnsByToolCallId(snapshot.subagentSpawns);
      const subtreesNewestFirst: PreparedSubsession[][] = [];
      for (let i = discovered.length - 1; i >= 0; i--) {
        const child = discovered[i]!;
        if (this.closed || this.session.isAborted) return [];
        const keys = child.childAgentId ? [child.canonicalId, child.childAgentId] : [child.canonicalId];
        if (keys.some((key) => visited.has(key))) continue;
        if (totalSelected >= maxSubagents) {
          capped = true;
          // Live discovery must not bring these back in place of newer ones.
          this.live.dismiss(parentSessionId, discovered.slice(0, i + 1));
          break;
        }
        for (const key of keys) visited.add(key);
        totalSelected++;
        const sessionId = this.allocateId(child.canonicalId);
        allocatedIds.push(sessionId);
        let childSnapshot: TranscriptSnapshot | null = null;
        let readFailed = false;
        // Taken before the read, so a write that lands in between still looks like a change later.
        const fileKey = await transcriptFileKey(child.locator);
        const reader = support.openSubagentTranscript(child.locator);
        try { childSnapshot = await reader.snapshot(this.session.signal); } catch { readFailed = true; } finally { reader.close(); }
        if (this.closed || this.session.isAborted) return [];

        const parentSpawn = findParentSpawnForDiscovered(spawnsByToolId.get(child.toolCallId ?? ""), child);
        const turnState = childSnapshot ? support.childTurnState({ discovered: child, childSnapshot, parentSpawn }) : null;
        const node: PreparedSubsession = {
          sessionId, parentSessionId, discovered: child, depth, snapshot: childSnapshot, readFailed, fileKey, turnState,
          cancelledWithParentTurn: child.cancelledWithParentTurn ?? parentSpawn?.cancelledWithParentTurn ?? false,
          hasDiscoveredChildren: false, childLinks: new SubagentChildLinks(),
        };
        if (parentNode) parentNode.hasDiscoveredChildren = true;
        if (child.parentTimelineItemId) parentLinksOut.record(child.parentTimelineItemId, sessionId);
        let descendants: PreparedSubsession[] = [];
        if (support.supportsNesting && childSnapshot && !childSnapshot.unreadable && depth < MAX_SUBAGENT_DEPTH &&
          (childSnapshot.subagentSpawns?.length || child.hasUnannouncedChildren)) {
          descendants = await visit(child.locator, childSnapshot, child.canonicalId, child.childAgentId ?? null, sessionId, depth + 1, node.childLinks, node);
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
      return this.rootLinks.unambiguous;
    }
    if (nodes.length > 0 || capped) this.prepared = { parentLocator, parentSnapshot, nodes, capped, maxSubagents };
    return this.rootLinks.unambiguous;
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

      const { timeline, budget } = this.emitBoundedChildTimeline(node);

      const turnId = `${node.sessionId}:turn:1`;
      let settled = false;
      if (isTerminal(node.turnState)) {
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
        // A chat that later resumes its session must not open the sub-agents of the gone process again.
        this.live.dismiss(node.parentSessionId, [node.discovered]);
      } else {
        this.live.adoptReplayed(
          {
            sessionId: node.sessionId,
            parentSessionId: node.parentSessionId,
            discovered: node.discovered,
            depth: node.depth,
            canParentNested,
            snapshot: node.snapshot,
            readFailed: node.readFailed,
            fileKey: node.fileKey,
            timeline,
            budget,
            settled,
            outcome: node.turnState === "running" ? null : node.turnState,
            turnStarted: node.turnState === "running",
            cancelledWithParentTurn: node.cancelledWithParentTurn,
            childLinks: node.childLinks,
          },
          batch.parentLocator,
          batch.parentSnapshot,
        );
      }
    }

    if (batch.capped) this.emitCapNotice(batch.maxSubagents, "older-omitted");
    const held = this.heldParent;
    this.heldParent = null;
    if (held) this.onParentSnapshot(held.locator, held.snapshot);
  }

  private emitCapNotice(maxSubagents: number, kind: CapNoticeKind): void {
    if (this.capNotices.has(kind)) return;
    this.capNotices.add(kind);
    this.session.emit({
      type: "session.notice", sessionId: this.session.sessionId,
      notice: kind === "older-omitted"
        ? { id: "subagent-count-capped", severity: "info", title: "Sub-agent limit reached",
            description: `Showing the most recent ${maxSubagents} sub-agents for this conversation; earlier sub-agents are omitted.` }
        : { id: "subagent-count-running", severity: "info", title: "Sub-agent limit reached",
            description: `${maxSubagents} sub-agents are running, the most that can be shown at once; newer ones appear when one finishes.` },
    });
  }

  private emitBoundedChildTimeline(node: PreparedSubsession): { timeline: TimelineState; budget: ChildRowBudget } {
    const budget = this.live.newBudget(node.sessionId);
    if (node.readFailed || !node.snapshot || node.snapshot.unreadable) {
      this.session.emit({
        type: "timeline.item", sessionId: node.sessionId,
        item: { type: "notification", id: `${node.sessionId}:unreadable`, level: "warning", message: unreadableChildMessage(node.snapshot, node.readFailed) },
      });
      return { timeline: new Map(), budget };
    }
    const seeded = seedTimeline(annotateSubagentToolItems(node.snapshot, node.childLinks.unambiguous));
    // Only the child's own evidence counts as ended: one that a dead parent cut off keeps its recent steps.
    for (const row of budget.seed(seeded.rows, isTerminal(node.turnState))) {
      this.session.emit({ type: "timeline.item", sessionId: node.sessionId, item: row.item, timestamp: row.timestamp });
    }
    return { timeline: seeded.state, budget };
  }

  private emitTerminalTurn(sessionId: string, turnId: string, state: SubagentTerminalStatus, message?: string): void {
    const error = state === "failed" ? { message: message ?? "Sub-agent failed." } : state === "canceled" && message ? { message } : undefined;
    this.session.emit({ type: "session.turn", sessionId, turnId, state, ...(error ? { error } : {}) });
  }

  onParentSnapshot(locator: TranscriptLocator | null, snapshot: TranscriptSnapshot): void {
    if (this.closed || this.session.isAborted || this.session.state.outcome !== "active") return;
    // Live discovery would open the same children before the held replay does.
    if (this.prepared) { this.heldParent = { locator, snapshot }; return; }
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
    this.capNotices.clear();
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
    this.heldParent = null;
    this.rootLinks.clear();
  }
}
