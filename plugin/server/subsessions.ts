import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../shared/remote.js";
import type { DiscoveredSubagent, SubagentTerminalStatus, SubagentTurnState } from "./harness/subagent-types.js";
import type { TranscriptLocator, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { seedTimeline } from "./timeline.js";

export const DEFAULT_MAX_SUBAGENTS = 32;
export const DEFAULT_MAX_SUBAGENT_ITEMS = 200;
export const DEFAULT_MAX_SUBAGENT_BYTES = 2 * 1024 * 1024;
export const MAX_SUBAGENT_DEPTH = 8;

interface PreparedSubsession {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly discovered: DiscoveredSubagent;
  readonly depth: number;
  readonly snapshot: TranscriptSnapshot | null;
  readonly readFailed: boolean;
  readonly turnState: SubagentTurnState;
  hasDiscoveredChildren: boolean;
  childIdsByToolItemId: Map<string, string>;
}

interface ActiveSubsession {
  readonly sessionId: string;
  turnNumber: number;
  settled: boolean;
  closed: boolean;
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

function unreadableChildMessage(snapshot: TranscriptSnapshot | null, readFailed: boolean): string {
  if (snapshot?.unreadable === "oversized") return "Sub-agent transcript is too large to display.";
  if (snapshot?.unreadable === "unsafe") return "Sub-agent transcript cannot be read safely.";
  return readFailed ? "Sub-agent transcript could not be read." : "Sub-agent transcript is unavailable.";
}

/** Read-only sub-agent subsession replay and teardown; isolated from parent turn, config, usage, and freeze state. */
export class SubsessionManager {
  private prepared: { nodes: PreparedSubsession[]; capped: boolean; maxSubagents: number } | null = null;
  private readonly rootLinks = new Map<string, string>();
  private readonly active = new Map<string, ActiveSubsession>();
  private capNoticeEmitted = false;
  private closed = false;

  constructor(private readonly session: MuxHarnessSession) {}
  get hasPreparedReplay(): boolean { return this.prepared !== null; }
  get rootChildLinks(): ReadonlyMap<string, string> { return this.rootLinks; }

  private isLocalEligible(): boolean {
    if (this.closed || this.session.isAborted || !this.session.adapter.subagents) return false;
    const activeCaps = this.session.deps.negotiatedCapabilities ?? this.session.capabilities;
    if (!activeCaps.includes("session.subsession")) return false;
    const { binding, paneId } = this.session.state;
    return remoteHostOf(binding.terminalId) === null && (paneId === null || remoteHostOf(paneId) === null);
  }

  private allocateId(canonicalId: string): string {
    const registry = this.session.deps.subsessionRegistry;
    if (!registry) return canonicalId;
    let id = "";
    id = registry.allocate(this.session.sessionId, canonicalId, () => {
      const child = this.active.get(id);
      if (!child) return false;
      const wasClosed = child.closed;
      child.closed = true;
      child.settled = true;
      this.active.delete(id);
      return wasClosed;
    }, this.session.deps.isMainSession);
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
    const visited = new Set<string>([parentLocator.nativeSessionKey]);
    let capped = false;

    const visit = async (
      locator: TranscriptLocator, snapshot: TranscriptSnapshot, parentCanonicalId: string | null,
      parentAgentId: string | null, parentSessionId: string, depth: number,
      parentLinksOut: Map<string, string>, parentNode: PreparedSubsession | null,
    ): Promise<void> => {
      if (this.closed || this.session.isAborted || depth > MAX_SUBAGENT_DEPTH || !snapshot.subagentSpawns?.length) return;
      const discovered = await support.discover({
        parentLocator: locator, parentSnapshot: snapshot, parentCanonicalId, parentAgentId, cwd, host, signal: this.session.signal,
      }).catch(() => [] as readonly DiscoveredSubagent[]);
      if (this.closed || this.session.isAborted) return;

      const spawnByToolId = new Map(snapshot.subagentSpawns.map((s) => [s.toolCallId, s]));
      for (const child of discovered) {
        if (this.closed || this.session.isAborted) return;
        if (visited.has(child.canonicalId)) continue;
        if (nodes.length >= maxSubagents) { capped = true; break; }
        visited.add(child.canonicalId);
        const sessionId = this.allocateId(child.canonicalId);
        let childSnapshot: TranscriptSnapshot | null = null;
        let readFailed = false;
        const reader = support.openSubagentTranscript(child.locator);
        try { childSnapshot = await reader.snapshot(this.session.signal); } catch { readFailed = true; } finally { reader.close(); }
        if (this.closed || this.session.isAborted) { this.session.deps.subsessionRegistry?.release(sessionId); return; }

        const turnState = childSnapshot ? support.childTurnState({ discovered: child, childSnapshot, parentSpawn: spawnByToolId.get(child.toolCallId) }) : null;
        const node: PreparedSubsession = {
          sessionId, parentSessionId, discovered: child, depth, snapshot: childSnapshot, readFailed, turnState,
          hasDiscoveredChildren: false, childIdsByToolItemId: new Map(),
        };
        nodes.push(node);
        if (parentNode) parentNode.hasDiscoveredChildren = true;
        if (child.parentTimelineItemId) parentLinksOut.set(child.parentTimelineItemId, sessionId);
        if (support.supportsNesting && childSnapshot && !childSnapshot.unreadable && childSnapshot.subagentSpawns?.length && depth < MAX_SUBAGENT_DEPTH) {
          await visit(child.locator, childSnapshot, child.canonicalId, child.childAgentId ?? null, sessionId, depth + 1, node.childIdsByToolItemId, node);
        }
      }
    };

    await visit(parentLocator, parentSnapshot, null, null, this.session.sessionId, 1, this.rootLinks, null);
    if (this.closed || this.session.isAborted) {
      for (const node of nodes) this.session.deps.subsessionRegistry?.release(node.sessionId);
      this.rootLinks.clear();
      return this.rootLinks;
    }
    if (nodes.length > 0 || capped) this.prepared = { nodes, capped, maxSubagents };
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

      this.emitBoundedChildTimeline(node, maxItems, maxBytes);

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
        this.active.set(node.sessionId, { sessionId: node.sessionId, turnNumber: 1, settled, closed: false });
      }
    }

    if (batch.capped && !this.capNoticeEmitted) {
      this.capNoticeEmitted = true;
      this.session.emit({
        type: "session.notice", sessionId: this.session.sessionId,
        notice: { id: "subagent-count-capped", severity: "info", title: "Sub-agent limit reached",
          description: `Showing the first ${batch.maxSubagents} sub-agents for this conversation; additional sub-agents are omitted.` },
      });
    }
  }

  private emitBoundedChildTimeline(node: PreparedSubsession, maxItems: number, maxBytes: number): void {
    if (node.readFailed || !node.snapshot || node.snapshot.unreadable) {
      this.session.emit({
        type: "timeline.item", sessionId: node.sessionId,
        item: { type: "notification", id: `${node.sessionId}:unreadable`, level: "warning", message: unreadableChildMessage(node.snapshot, node.readFailed) },
      });
      return;
    }
    const seeded = seedTimeline(annotateSubagentToolItems(node.snapshot, node.childIdsByToolItemId));
    let count = 0;
    let bytes = 0;
    let truncated = false;
    for (const row of seeded.rows) {
      const size = Buffer.byteLength(JSON.stringify(row.item), "utf8");
      if (count >= maxItems || bytes + size > maxBytes) { truncated = true; break; }
      count++;
      bytes += size;
      this.session.emit({ type: "timeline.item", sessionId: node.sessionId, item: row.item, timestamp: row.timestamp });
    }
    if (truncated) {
      const reason = count >= maxItems ? `capped at ${maxItems} items` : "size limit reached";
      this.session.emit({
        type: "timeline.item", sessionId: node.sessionId,
        item: { type: "notification", id: `${node.sessionId}:truncated`, level: "info", message: `Sub-agent timeline ${reason}; later entries are omitted.` },
      });
    }
  }

  private emitTerminalTurn(sessionId: string, turnId: string, state: SubagentTerminalStatus, message?: string): void {
    const error = state === "failed" ? { message: message ?? "Sub-agent failed." } : state === "canceled" && message ? { message } : undefined;
    this.session.emit({ type: "session.turn", sessionId, turnId, state, ...(error ? { error } : {}) });
  }

  private teardownActive(cancelMessage?: string): void {
    for (const child of this.active.values()) {
      if (child.closed) continue;
      if (cancelMessage && !child.settled) {
        this.emitTerminalTurn(child.sessionId, `${child.sessionId}:turn:${child.turnNumber}`, "canceled", cancelMessage);
        child.settled = true;
      }
      child.closed = true;
      this.session.emit({ type: "session.closed", sessionId: child.sessionId });
      this.session.deps.subsessionRegistry?.release(child.sessionId);
    }
    this.active.clear();
  }

  onParentFreeze(message = "Parent session became read-only."): void { this.teardownActive(message); }
  onParentRebind(): void { this.discardPrepared(); this.teardownActive("Parent session switched to a new conversation."); this.capNoticeEmitted = false; }
  close(): void { if (this.closed) return; this.discardPrepared(); this.teardownActive(); this.closed = true; }

  /** Release any prepared (not yet emitted) subsession registrations and root links. */
  discardPrepared(): void {
    if (this.prepared) {
      for (const node of this.prepared.nodes) this.session.deps.subsessionRegistry?.release(node.sessionId);
      this.prepared = null;
    }
    this.rootLinks.clear();
  }
}
