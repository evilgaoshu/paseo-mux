import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../shared/remote.js";
import type { DiscoveredSubagent, SubagentTerminalStatus, SubagentTurnState } from "./harness/subagent-types.js";
import type { TranscriptLocator, TranscriptSnapshot } from "./harness/types.js";
import type { MuxHarnessSession } from "./session.js";
import { seedTimeline, type TimelineRow } from "./timeline.js";

export const DEFAULT_MAX_SUBAGENTS = 32;
export const DEFAULT_MAX_SUBAGENT_ITEMS = 200;
export const DEFAULT_MAX_SUBAGENT_BYTES = 2 * 1024 * 1024;
export const MAX_SUBAGENT_DEPTH = 8;

const TRUNCATED_TEXT_SUFFIX = "… [truncated]";

function serializedItemBytes(item: ProviderTimelineItem): number {
  return Buffer.byteLength(JSON.stringify(item), "utf8");
}

function safePrefixEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.max(0, Math.min(end, text.length));
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** Fit one timeline row within `budgetBytes` (UTF-8-safe text truncation, or condensed info notice for non-text/tiny budgets). */
function fitRowToBudget(
  row: TimelineRow,
  budgetBytes: number,
  fallbackNoticeId: string,
): { row: TimelineRow; bytes: number; truncated: boolean } {
  const initialBytes = serializedItemBytes(row.item);
  if (initialBytes <= budgetBytes) return { row, bytes: initialBytes, truncated: false };

  if (
    row.item.type === "assistant_message" ||
    row.item.type === "user_message" ||
    row.item.type === "reasoning"
  ) {
    const fullText = row.item.text;
    for (const suffix of [TRUNCATED_TEXT_SUFFIX, "…"]) {
      const minCandidate = { ...row.item, text: suffix };
      if (serializedItemBytes(minCandidate) > budgetBytes) continue;
      let lo = 0;
      let hi = fullText.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        const end = safePrefixEnd(fullText, mid);
        const candidate = { ...row.item, text: `${fullText.slice(0, end)}${suffix}` };
        if (serializedItemBytes(candidate) <= budgetBytes) lo = mid;
        else hi = mid - 1;
      }
      const finalEnd = safePrefixEnd(fullText, lo);
      const fittedItem = { ...row.item, text: `${fullText.slice(0, finalEnd)}${suffix}` };
      return {
        row: { item: fittedItem, timestamp: row.timestamp },
        bytes: serializedItemBytes(fittedItem),
        truncated: true,
      };
    }
  }

  const sizeKiB = Math.max(1, Math.round(initialBytes / 1024));
  const label = row.item.type === "tool_call" ? `tool call (${row.item.name.slice(0, 64)})` : "timeline entry";
  const detailed: ProviderTimelineItem = {
    type: "notification",
    id: `${row.item.id}:oversized`,
    level: "info",
    message: `Oversized ${label} (${sizeKiB} KiB) omitted to stay within size limit.`,
  };
  const detailedBytes = serializedItemBytes(detailed);
  if (detailedBytes <= budgetBytes) {
    return { row: { item: detailed, timestamp: row.timestamp }, bytes: detailedBytes, truncated: true };
  }
  const compact: ProviderTimelineItem = {
    type: "notification",
    id: fallbackNoticeId,
    level: "info",
    message: "Oversized entry omitted (size limit).",
  };
  return { row: { item: compact, timestamp: row.timestamp }, bytes: serializedItemBytes(compact), truncated: true };
}

/**
 * Bound a child timeline to `maxItems` and `maxBytes` while preserving the initial task instruction,
 * the most recent items, and ALWAYS the final conclusion, inserting any omission notice at the exact omission site.
 */
export function selectBoundedChildRows(
  rows: readonly TimelineRow[],
  sessionId: string,
  maxItems: number,
  maxBytes: number,
): TimelineRow[] {
  const total = rows.length;
  if (total === 0) return [];
  const sizes = rows.map((row) => serializedItemBytes(row.item));
  let totalBytes = 0;
  for (const s of sizes) totalBytes += s;
  if (total <= maxItems && totalBytes <= maxBytes) return [...rows];

  if (total === 1 || maxItems === 1) {
    const fittedLast = fitRowToBudget(rows[total - 1]!, maxBytes, `${sessionId}:oversized:last`);
    const omitted = total - 1;
    const reason = omitted > 0 && maxItems === 1 ? "capped at 1 item" : "size limit reached";
    const message =
      omitted > 0
        ? `Omitted ${omitted} earlier ${omitted === 1 ? "entry" : "entries"} (${reason}); showing the most recent entry.`
        : `Sub-agent timeline ${reason}; entry was truncated to fit.`;
    return [
      { item: { type: "notification", id: `${sessionId}:truncated`, level: "info", message } },
      fittedLast.row,
    ];
  }

  // Keep the initial task instruction when budget allows leaving >= 75% of maxBytes for the recent tail & conclusion.
  let headRow: TimelineRow | null = null;
  let usedBytes = 0;
  const lastSize = sizes[total - 1]!;
  const headSize = sizes[0]!;
  if (headSize + lastSize <= maxBytes) {
    headRow = rows[0]!;
    usedBytes = headSize;
  } else {
    const headBudget = Math.floor(maxBytes / 4);
    if (maxBytes >= 512 && headBudget >= 128) {
      const fittedHead = fitRowToBudget(rows[0]!, headBudget, `${sessionId}:oversized:head`);
      if (fittedHead.bytes <= headBudget) {
        headRow = fittedHead.row;
        usedBytes = fittedHead.bytes;
      }
    }
  }

  const tailStartMin = headRow ? 1 : 0;
  const tailMaxItems = Math.max(1, maxItems - (headRow ? 1 : 0));
  const tailReversed: TimelineRow[] = [];
  let anyRowCondensed = headRow !== null && headRow !== rows[0];

  // Always preserve the final conclusion (fitting into remaining bytes if alone it exceeds the budget).
  const remainingForLast = Math.max(128, maxBytes - usedBytes);
  const fittedLast = fitRowToBudget(rows[total - 1]!, remainingForLast, `${sessionId}:oversized:last`);
  if (fittedLast.truncated) anyRowCondensed = true;
  tailReversed.push(fittedLast.row);
  usedBytes += fittedLast.bytes;

  for (let i = total - 2; i >= tailStartMin && tailReversed.length < tailMaxItems; i--) {
    const size = sizes[i]!;
    if (usedBytes + size > maxBytes) break;
    tailReversed.push(rows[i]!);
    usedBytes += size;
  }

  const tail = tailReversed.reverse();
  const keptCount = (headRow ? 1 : 0) + tail.length;
  const omittedCount = total - keptCount;
  const hitItemCap = omittedCount > 0 && keptCount >= maxItems;
  const reason = hitItemCap ? `capped at ${maxItems} items` : "size limit reached";

  let noticeMessage: string;
  if (omittedCount > 0) {
    const scope = headRow
      ? `showing the initial prompt and most recent ${tail.length} ${tail.length === 1 ? "entry" : "entries"}`
      : `showing the most recent ${tail.length} ${tail.length === 1 ? "entry" : "entries"}`;
    noticeMessage = `Omitted ${omittedCount} earlier ${omittedCount === 1 ? "entry" : "entries"} (${reason}); ${scope}.`;
  } else {
    noticeMessage = `Sub-agent timeline ${reason}; oversized content was truncated to fit.`;
  }

  const noticeRow: TimelineRow = {
    item: { type: "notification", id: `${sessionId}:truncated`, level: "info", message: noticeMessage },
  };
  if (omittedCount === 0 && !anyRowCondensed) return headRow ? [headRow, ...tail] : tail;
  return headRow ? [headRow, noticeRow, ...tail] : [noticeRow, ...tail];
}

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
  readonly toolCallId: string;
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
      if (!child.closed && !child.settled) {
        this.emitTerminalTurn(
          child.sessionId,
          `${child.sessionId}:turn:${child.turnNumber}`,
          "canceled",
          "Chat closed while sub-agent was still running.",
        );
      }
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

        const turnState = childSnapshot ? support.childTurnState({ discovered: child, childSnapshot, parentSpawn: spawnByToolId.get(child.toolCallId) }) : null;
        const node: PreparedSubsession = {
          sessionId, parentSessionId, discovered: child, depth, snapshot: childSnapshot, readFailed, turnState,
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
        this.active.set(node.sessionId, {
          sessionId: node.sessionId,
          toolCallId: node.discovered.toolCallId,
          turnNumber: 1,
          settled,
          closed: false,
        });
      }
    }

    if (batch.capped && !this.capNoticeEmitted) {
      this.capNoticeEmitted = true;
      this.session.emit({
        type: "session.notice", sessionId: this.session.sessionId,
        notice: { id: "subagent-count-capped", severity: "info", title: "Sub-agent limit reached",
          description: `Showing the most recent ${batch.maxSubagents} sub-agents for this conversation; earlier sub-agents are omitted.` },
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
    for (const row of selectBoundedChildRows(seeded.rows, node.sessionId, maxItems, maxBytes)) {
      this.session.emit({ type: "timeline.item", sessionId: node.sessionId, item: row.item, timestamp: row.timestamp });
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

  /** Settle unsettled active subsessions once the parent transcript records an explicit terminal outcome. */
  onParentSnapshot(snapshot: TranscriptSnapshot): void {
    if (this.closed || this.session.isAborted || this.session.state.outcome !== "active") return;
    if (this.active.size === 0 || snapshot.unreadable || !snapshot.subagentSpawns?.length) return;
    const outcomeByToolCallId = new Map<string, SubagentTerminalStatus>();
    for (const spawn of snapshot.subagentSpawns) {
      if (spawn.parentOutcome !== null) outcomeByToolCallId.set(spawn.toolCallId, spawn.parentOutcome);
    }
    if (outcomeByToolCallId.size === 0) return;
    for (const child of this.active.values()) {
      if (child.closed || child.settled) continue;
      const outcome = outcomeByToolCallId.get(child.toolCallId);
      if (!outcome) continue;
      child.settled = true;
      this.emitTerminalTurn(child.sessionId, `${child.sessionId}:turn:${child.turnNumber}`, outcome);
    }
  }

  onParentFreeze(message = "Parent session became read-only."): void { this.teardownActive(message); }
  onParentRebind(): void { this.discardPrepared(); this.teardownActive("Parent session switched to a new conversation."); this.capNoticeEmitted = false; }
  close(): void {
    if (this.closed) return;
    this.discardPrepared();
    this.teardownActive("Chat closed while sub-agent was still running.");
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
