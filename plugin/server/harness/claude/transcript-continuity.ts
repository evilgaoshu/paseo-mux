import type { ClaudeEntry, Row } from "./transcript.js";

function asRecord(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isMainChainEntry(entry: ClaudeEntry): boolean {
  return entry.raw.isSidechain === undefined || entry.raw.isSidechain === false;
}

function isMainChainAwaySummary(entry: ClaudeEntry): boolean {
  return entry.type === "system" && asString(entry.raw.subtype) === "away_summary" && isMainChainEntry(entry);
}

/**
 * Defensive fallback when a manual `compact_boundary` has a missing or unpersisted `logicalParentUuid`.
 * Links ONLY with positive evidence: main chain (not sidechain), `parentUuid === null`, explicit
 * `compactMetadata.trigger === "manual"`, strict file order, and the exact same non-empty `sessionId`
 * on both the boundary and its immediately preceding entry. Never overrides a real parent in `byUuid`.
 *
 * Known synthetic-only limitation: Claude Code writes no conversational row for `/rewind` itself, so
 * a `/rewind` followed immediately by a manual `/compact` whose `logicalParentUuid` is missing produces
 * the exact same JSONL rows as a normal linear `/compact` with a missing `logicalParentUuid` and cannot
 * be distinguished from the rows alone.
 */
export function resolveManualCompactFallbackParent(
  node: ClaudeEntry,
  allNodes: readonly ClaudeEntry[],
  byUuid: ReadonlyMap<string, ClaudeEntry>,
  indexByEntry: ReadonlyMap<ClaudeEntry, number>,
  includeSidechain: boolean,
): string | undefined {
  if (includeSidechain) return undefined;
  if (!node.uuid || node.parentUuid !== null) return undefined;
  if (node.type !== "system" || asString(node.raw.subtype) !== "compact_boundary") return undefined;
  if (!isMainChainEntry(node)) return undefined;
  if (typeof node.logicalParentUuid === "string" && byUuid.has(node.logicalParentUuid)) return undefined;
  const meta = asRecord(node.raw.compactMetadata) ?? asRecord(node.raw.compact_metadata);
  if (asString(meta?.trigger) !== "manual") return undefined;
  const boundarySessionId = nonEmptyString(node.raw.sessionId);
  if (!boundarySessionId) return undefined;

  const nodeIdx = indexByEntry.get(node);
  if (nodeIdx === undefined || nodeIdx <= 0) return undefined;
  const prev = allNodes[nodeIdx - 1];
  if (!prev?.uuid || prev.uuid === node.uuid) return undefined;
  if (prev.lineIndex >= node.lineIndex) return undefined;
  if (!isMainChainEntry(prev)) return undefined;
  const prevSessionId = nonEmptyString(prev.raw.sessionId);
  if (!prevSessionId || prevSessionId !== boundarySessionId) return undefined;
  if (byUuid.get(prev.uuid) !== prev) return undefined;
  return prev.uuid;
}

export interface AutoCompactFallbackResult {
  readonly parentUuid: string;
  readonly anchorUuid: string;
  /** True while `anchorUuid` has not been flushed yet and only `boundary` (plus optional attachments) appeared so far. */
  readonly provisionalAnchor: boolean;
}

interface ParsedPreservedSegment {
  readonly headUuid: string;
  readonly tailUuid: string;
  readonly anchorUuid: string;
}

interface ParsedPreservedMessages {
  readonly anchorUuid: string;
  readonly uuids: readonly string[];
}

function parsePreservedSegment(rawValue: unknown): ParsedPreservedSegment | null {
  const obj = asRecord(rawValue);
  if (!obj) return null;
  const headUuid = nonEmptyString(obj.headUuid ?? obj.head_uuid);
  const tailUuid = nonEmptyString(obj.tailUuid ?? obj.tail_uuid);
  const anchorUuid = nonEmptyString(obj.anchorUuid ?? obj.anchor_uuid);
  if (!headUuid || !tailUuid || !anchorUuid) return null;
  return { headUuid, tailUuid, anchorUuid };
}

function parsePreservedMessages(rawValue: unknown): ParsedPreservedMessages | null {
  const obj = asRecord(rawValue);
  if (!obj) return null;
  const anchorUuid = nonEmptyString(obj.anchorUuid ?? obj.anchor_uuid);
  if (!anchorUuid || !Array.isArray(obj.uuids) || obj.uuids.length === 0) return null;
  const uuids: string[] = [];
  for (const item of obj.uuids) {
    const id = nonEmptyString(item);
    if (!id) return null;
    uuids.push(id);
  }
  return { anchorUuid, uuids };
}

/**
 * Extract any candidate `anchorUuid` values declared on an auto `compact_boundary` entry's
 * `preservedSegment` / `preservedMessages` metadata so incremental folding can track them
 * in `unresolvedParentUuids` and trigger a rebuild if the anchor arrives later.
 */
export function extractAutoCompactAnchorUuids(entry: ClaudeEntry): string[] {
  if (entry.type !== "system" || asString(entry.raw.subtype) !== "compact_boundary") return [];
  const meta = asRecord(entry.raw.compactMetadata) ?? asRecord(entry.raw.compact_metadata);
  if (asString(meta?.trigger) !== "auto") return [];
  const anchors = new Set<string>();
  const seg = parsePreservedSegment(meta?.preservedSegment ?? meta?.preserved_segment);
  if (seg) anchors.add(seg.anchorUuid);
  const msgs = parsePreservedMessages(meta?.preservedMessages ?? meta?.preserved_messages);
  if (msgs) anchors.add(msgs.anchorUuid);
  return [...anchors];
}

function isPreBoundaryAncestor(
  ancestorUuid: string,
  descendantUuid: string,
  boundaryLineIndex: number,
  sessionId: string,
  byUuid: ReadonlyMap<string, ClaudeEntry>,
): boolean {
  let cursor: string | null | undefined = descendantUuid;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor === ancestorUuid) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const entry = byUuid.get(cursor);
    if (!entry) return false;
    if (entry.lineIndex >= boundaryLineIndex) return false;
    if (!isMainChainEntry(entry)) return false;
    if (nonEmptyString(entry.raw.sessionId) !== sessionId) return false;
    cursor = entry.parentUuid ?? entry.logicalParentUuid;
  }
  return false;
}

function descendsFromBoundary(
  candidate: ClaudeEntry,
  boundary: ClaudeEntry,
  sessionId: string,
  byUuid: ReadonlyMap<string, ClaudeEntry>,
): boolean {
  if (!candidate.uuid || !boundary.uuid) return false;
  if (candidate.lineIndex <= boundary.lineIndex) return false;
  let cursor: string | null | undefined = candidate.uuid;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor === boundary.uuid) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const entry = byUuid.get(cursor);
    if (!entry) return false;
    if (entry.lineIndex <= boundary.lineIndex) return false;
    if (!isMainChainEntry(entry)) return false;
    if (nonEmptyString(entry.raw.sessionId) !== sessionId) return false;
    cursor = entry.parentUuid;
  }
  return false;
}

/**
 * Defensive fallback when an automatic `compact_boundary` has a missing or unpersisted `logicalParentUuid`
 * but carries positive, internally consistent `preservedSegment` / `preservedMessages` evidence linking
 * back to pre-boundary messages in the same session and main chain.
 *
 * Never overrides a real on-disk `logicalParentUuid`, never links bare `trigger: "auto"` boundaries without
 * preserved-segment metadata, and links to `tailUuid` (not blindly to the previous line) so abandoned
 * branches sitting right before the boundary are never pulled in.
 */
export function resolveAutoCompactFallbackParent(
  node: ClaudeEntry,
  allNodes: readonly ClaudeEntry[],
  byUuid: ReadonlyMap<string, ClaudeEntry>,
  indexByEntry: ReadonlyMap<ClaudeEntry, number>,
  activeUuids: ReadonlySet<string>,
  includeSidechain: boolean,
): AutoCompactFallbackResult | undefined {
  if (includeSidechain) return undefined;
  if (!node.uuid || node.parentUuid !== null) return undefined;
  if (node.type !== "system" || asString(node.raw.subtype) !== "compact_boundary") return undefined;
  if (!isMainChainEntry(node)) return undefined;
  if (typeof node.logicalParentUuid === "string" && byUuid.has(node.logicalParentUuid)) return undefined;
  const meta = asRecord(node.raw.compactMetadata) ?? asRecord(node.raw.compact_metadata);
  if (asString(meta?.trigger) !== "auto") return undefined;
  const boundarySessionId = nonEmptyString(node.raw.sessionId);
  if (!boundarySessionId) return undefined;

  const nodeIdx = indexByEntry.get(node);
  if (nodeIdx === undefined || nodeIdx <= 0) return undefined;

  const rawSegValue = meta?.preservedSegment ?? meta?.preserved_segment;
  const rawMsgsValue = meta?.preservedMessages ?? meta?.preserved_messages;
  if (rawSegValue === undefined && rawMsgsValue === undefined) return undefined;

  const seg = rawSegValue !== undefined ? parsePreservedSegment(rawSegValue) : undefined;
  if (rawSegValue !== undefined && !seg) return undefined;
  const msgs = rawMsgsValue !== undefined ? parsePreservedMessages(rawMsgsValue) : undefined;
  if (rawMsgsValue !== undefined && !msgs) return undefined;

  if (seg && msgs) {
    if (seg.anchorUuid !== msgs.anchorUuid) return undefined;
    const msgSet = new Set(msgs.uuids);
    if (!msgSet.has(seg.headUuid) || !msgSet.has(seg.tailUuid)) return undefined;
  }

  const anchorUuid = seg?.anchorUuid ?? msgs!.anchorUuid;
  const headUuid = seg?.headUuid ?? msgs!.uuids[0]!;
  const tailUuid = seg?.tailUuid ?? msgs!.uuids[msgs!.uuids.length - 1]!;
  const referencedUuids = msgs ? msgs.uuids : headUuid === tailUuid ? [headUuid] : [headUuid, tailUuid];

  for (const refUuid of referencedUuids) {
    if (refUuid === node.uuid) return undefined;
    const refNode = byUuid.get(refUuid);
    if (!refNode) return undefined;
    if (refNode.lineIndex >= node.lineIndex) return undefined;
    if (!isMainChainEntry(refNode)) return undefined;
    if (nonEmptyString(refNode.raw.sessionId) !== boundarySessionId) return undefined;
    if (!isPreBoundaryAncestor(headUuid, refUuid, node.lineIndex, boundarySessionId, byUuid)) return undefined;
  }

  if (anchorUuid === node.uuid) return undefined;
  const anchorNode = byUuid.get(anchorUuid);
  if (anchorNode) {
    if (!activeUuids.has(anchorUuid)) return undefined;
    if (!descendsFromBoundary(anchorNode, node, boundarySessionId, byUuid)) return undefined;
    return { parentUuid: tailUuid, anchorUuid, provisionalAnchor: false };
  }

  // `anchorUuid` is not on disk yet. Tolerate the brief mid-flush window where only `boundary`
  // (plus optional `attachment` children) has landed, and fail closed as soon as any non-attachment
  // entry descends from `boundary` (or appears active after `boundary`) without matching `anchorUuid`.
  for (let i = nodeIdx + 1; i < allNodes.length; i++) {
    const later = allNodes[i]!;
    if (later.type === "attachment") {
      if (
        later.uuid &&
        activeUuids.has(later.uuid) &&
        (!isMainChainEntry(later) || nonEmptyString(later.raw.sessionId) !== boundarySessionId)
      ) {
        return undefined;
      }
      continue;
    }
    if (!later.uuid || activeUuids.has(later.uuid)) return undefined;
    if (descendsFromBoundary(later, node, boundarySessionId, byUuid)) return undefined;
  }

  return { parentUuid: tailUuid, anchorUuid, provisionalAnchor: true };
}

/**
 * Positive-evidence predicate for Claude Code's synthetic resume assistant placeholder
 * (`model: "<synthetic>"`, text `"No response requested."`, `stop_reason: "stop_sequence"` / `"end_turn"`).
 */
function isSyntheticResumeAssistant(entry: ClaudeEntry): boolean {
  if (entry.type !== "assistant") return false;
  if (!isMainChainEntry(entry)) return false;
  if (entry.raw.isApiErrorMessage === true) return false;
  if (typeof entry.raw.error === "string" && entry.raw.error.trim().length > 0) return false;
  if (asRecord(entry.raw.error)) return false;
  const message = asRecord(entry.raw.message);
  if (!message) return false;
  if (asString(message.model) !== "<synthetic>") return false;
  const stopReason = asString(message.stop_reason);
  if (stopReason !== "stop_sequence" && stopReason !== "end_turn") return false;
  const content = message.content;
  if (typeof content === "string") {
    return content.trim() === "No response requested.";
  }
  if (!Array.isArray(content) || content.length === 0) return false;
  const parts: string[] = [];
  for (const block of content) {
    const part = asRecord(block);
    if (part?.type !== "text" || typeof part.text !== "string") return false;
    parts.push(part.text);
  }
  return parts.join("").trim() === "No response requested.";
}

/**
 * Identify main-chain leaf `system/away_summary` recap nodes (or pure leaf recap chains) that were
 * the active leaf immediately before a same-session synthetic resume assistant record attached
 * directly to the recap's active parent anchor. Starting strictly from the immediately preceding
 * UUID-bearing node prevents resurrecting superseded sibling recaps or pre-rewind recaps across
 * abandoned turns, while preserving exact prefix continuity for single and chained recaps.
 */
export function collectBypassedAwaySummaryUuids(
  allNodes: readonly ClaudeEntry[],
  byUuid: ReadonlyMap<string, ClaudeEntry>,
  activeUuids: ReadonlySet<string>,
  includeSidechain: boolean,
): string[] {
  if (includeSidechain) return [];

  const childrenByParent = new Map<string, ClaudeEntry[]>();
  const activeResumes: Array<{ readonly index: number; readonly entry: ClaudeEntry; readonly sessionId: string }> = [];

  for (let i = 0; i < allNodes.length; i++) {
    const entry = allNodes[i]!;
    if (typeof entry.parentUuid === "string") {
      let list = childrenByParent.get(entry.parentUuid);
      if (!list) {
        list = [];
        childrenByParent.set(entry.parentUuid, list);
      }
      list.push(entry);
    }
    if (typeof entry.logicalParentUuid === "string" && entry.logicalParentUuid !== entry.parentUuid) {
      let list = childrenByParent.get(entry.logicalParentUuid);
      if (!list) {
        list = [];
        childrenByParent.set(entry.logicalParentUuid, list);
      }
      list.push(entry);
    }

    if (!entry.uuid || !activeUuids.has(entry.uuid)) continue;
    if (byUuid.get(entry.uuid) !== entry) continue;
    if (typeof entry.parentUuid !== "string" || !activeUuids.has(entry.parentUuid)) continue;
    if (!isSyntheticResumeAssistant(entry)) continue;
    const resumeSessionId = nonEmptyString(entry.raw.sessionId);
    if (!resumeSessionId) continue;
    const anchor = byUuid.get(entry.parentUuid);
    if (!anchor || !isMainChainEntry(anchor) || nonEmptyString(anchor.raw.sessionId) !== resumeSessionId) continue;
    if (anchor.lineIndex >= entry.lineIndex) continue;

    activeResumes.push({ index: i, entry, sessionId: resumeSessionId });
  }

  if (activeResumes.length === 0) return [];

  const preserved: string[] = [];
  const preservedSet = new Set<string>();

  for (const { index, entry: resume, sessionId } of activeResumes) {
    // Match `reconstructClaudeBranch`'s leaf selection right before `resume` arrived:
    // the immediately preceding UUID-bearing node in `allNodes`.
    let tip: ClaudeEntry | undefined;
    for (let j = index - 1; j >= 0; j--) {
      const candidate = allNodes[j]!;
      if (candidate.uuid) {
        tip = candidate;
        break;
      }
    }
    if (!tip?.uuid || activeUuids.has(tip.uuid) || preservedSet.has(tip.uuid)) continue;
    if (byUuid.get(tip.uuid) !== tip) continue;
    if (!isMainChainAwaySummary(tip)) continue;
    if (tip.lineIndex >= resume.lineIndex) continue;
    if (nonEmptyString(tip.raw.sessionId) !== sessionId) continue;
    if ((childrenByParent.get(tip.uuid)?.length ?? 0) > 0) continue;

    const targetAnchorUuid = resume.parentUuid!;
    const chain: ClaudeEntry[] = [tip];
    const visited = new Set<string>([tip.uuid]);
    let matched = false;

    while (true) {
      const current = chain[chain.length - 1]!;
      const parentUuid = typeof current.parentUuid === "string" ? current.parentUuid : undefined;
      if (!parentUuid || visited.has(parentUuid)) break;
      const parent = byUuid.get(parentUuid);
      if (
        !parent ||
        parent.lineIndex >= current.lineIndex ||
        !isMainChainEntry(parent) ||
        nonEmptyString(parent.raw.sessionId) !== sessionId
      ) {
        break;
      }

      if (parentUuid === targetAnchorUuid) {
        matched = true;
        break;
      }

      if (
        !activeUuids.has(parentUuid) &&
        isMainChainAwaySummary(parent) &&
        byUuid.get(parentUuid) === parent &&
        (childrenByParent.get(parentUuid)?.length ?? 0) === 1
      ) {
        visited.add(parentUuid);
        chain.push(parent);
        continue;
      }
      break;
    }

    if (matched) {
      for (const recap of chain) {
        if (recap.uuid && !preservedSet.has(recap.uuid)) {
          preservedSet.add(recap.uuid);
          preserved.push(recap.uuid);
        }
      }
    }
  }

  return preserved;
}

/**
 * `/goal` run while a tool is running (Claude Code 2.1.353) writes its `goal_status` record as a child of the tool's
 * call, then the tool's result as another child of that call. A further `/goal` during the same tool writes its record
 * as a child of the one before. Nothing continues the last of them, so they fall off the active chain, which would read
 * as a rewritten history. Such a run is kept: `goal_status` records only, each the one child of the one before, the
 * first of them a child of a record on the chain.
 */
export function collectBypassedGoalStatusUuids(
  allNodes: readonly ClaudeEntry[],
  activeUuids: ReadonlySet<string>,
): string[] {
  const byUuid = new Map(allNodes.map((entry) => [entry.uuid, entry]));
  const children = new Map<unknown, number>();
  for (const { parentUuid } of allNodes) children.set(parentUuid, (children.get(parentUuid) ?? 0) + 1);
  return allNodes.flatMap((leaf) => {
    if (!leaf.uuid || children.has(leaf.uuid)) return [];
    const run: string[] = [];
    // The walk cannot loop: a cycle entered from a leaf has a record with two children.
    for (let entry: ClaudeEntry | undefined = leaf; entry?.uuid; entry = byUuid.get(entry.parentUuid ?? undefined)) {
      if (activeUuids.has(entry.uuid) || asRecord(entry.raw.attachment)?.type !== "goal_status") break;
      if (run.length > 0 && children.get(entry.uuid) !== 1) break;
      run.push(entry.uuid);
      if (typeof entry.parentUuid === "string" && activeUuids.has(entry.parentUuid)) return run;
    }
    return [];
  });
}
