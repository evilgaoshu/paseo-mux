import { parseJsonlRecords } from "../jsonl-tail.js";
import type { QueuedInputCounters } from "../queue-types.js";
import { normalizeClaudePermissionMode } from "./modes.js";
import {
  collectBypassedAwaySummaryUuids,
  collectBypassedGoalStatusUuids,
  extractAutoCompactAnchorUuids,
  resolveAutoCompactFallbackParent,
  resolveManualCompactFallbackParent,
} from "./transcript-continuity.js";
import { foldQueueOperation } from "./queued-input.js";
import { claudeGoalPrompt } from "./recorded-prompt.js";
import { foldSkillListing, type ListedSkill } from "./skill-listing.js";

export type Row = Record<string, unknown>;

export function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function iso(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Non-conversational Claude Code 2.1.x JSONL record types ignored for the active chat chain. */
const NOISE_TYPES = new Set([
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "api-request-route",
  "atis-latch",
  "cost-state",
  "mode",
  "file-history-snapshot",
  "last-prompt",
  "queue-operation",
  "tools-used",
  "progress",
  "pr-link",
  "summary",
  "custom-title",
]);

const CONVERSATIONAL_TYPES = new Set(["user", "assistant", "system", "attachment"]);

export interface ClaudeEntry {
  readonly lineIndex: number;
  readonly id: string;
  readonly uuid?: string;
  readonly parentUuid?: string | null;
  readonly logicalParentUuid?: string | null;
  readonly type: string;
  readonly timestamp?: string;
  readonly raw: Row;
  /** `/goal <condition>`, on the record of a command that set that goal (see `claudeGoalPrompt`). */
  readonly goalPrompt?: string;
}

function extractModelContextWindows(rawModelUsage: unknown, target: Map<string, number>): void {
  const usageMap = record(rawModelUsage);
  if (!usageMap) return;
  for (const [modelId, rawEntry] of Object.entries(usageMap)) {
    const trimmedId = modelId.trim();
    if (!trimmedId) continue;
    const entry = record(rawEntry);
    const cw = entry?.contextWindow ?? entry?.context_window;
    if (typeof cw === "number" && Number.isSafeInteger(cw) && cw > 0) {
      target.set(trimmedId, cw);
    }
  }
}

export interface ParsedClaudeTranscript {
  readonly branch: ClaudeEntry[];
  readonly title?: string;
  readonly fallbackModel?: string;
  readonly totalCostUsd?: number;
  readonly skills?: readonly ListedSkill[];
  readonly mode?: string | null;
  readonly modeRecords?: number;
  readonly modelContextWindows?: ReadonlyMap<string, number>;
}

function assistantMessageId(entry: ClaudeEntry): string | undefined {
  return entry.type === "assistant" ? string(record(entry.raw.message)?.id) : undefined;
}

function assistantToolUseIds(entry: ClaudeEntry): string[] {
  if (entry.type !== "assistant") return [];
  const content = record(entry.raw.message)?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (part?.type === "tool_use" && typeof part.id === "string" && part.id) {
      ids.push(part.id);
    }
  }
  return ids;
}

function toolResultOnlyIds(entry: ClaudeEntry): string[] | null {
  if (entry.type !== "user") return null;
  const content = record(entry.raw.message)?.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const ids: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (part?.type !== "tool_result") return null;
    if (typeof part.tool_use_id === "string" && part.tool_use_id) {
      ids.push(part.tool_use_id);
    }
  }
  return ids;
}

interface ReconstructedClaudeBranch {
  readonly branch: ClaudeEntry[];
  readonly hasTreeLinks: boolean;
  readonly lastLeafUuid?: string;
  readonly activeUuids: Set<string>;
  readonly activeMsgIds: Set<string>;
  readonly activeToolUseIds: Set<string>;
  readonly inactiveAssistantMsgIds: Set<string>;
  readonly inactiveToolResultIds: Set<string>;
  readonly syntheticCompactUuids: Set<string>;
  readonly provisionalAutoCompactUuids: Set<string>;
}

function isExplicitRoot(entry: ClaudeEntry): boolean {
  return Boolean(entry.uuid && entry.parentUuid === null);
}

function reconstructClaudeBranch(
  allNodes: readonly ClaudeEntry[],
  byUuid: ReadonlyMap<string, ClaudeEntry>,
  includeSidechain: boolean,
): ReconstructedClaudeBranch {
  let hasParentLink = false;
  let explicitRootCount = 0;
  for (const entry of allNodes) {
    if (typeof entry.parentUuid === "string" && byUuid.has(entry.parentUuid)) {
      hasParentLink = true;
      break;
    }
    if (isExplicitRoot(entry)) {
      explicitRootCount++;
      if (explicitRootCount >= 2) break;
    }
  }
  const hasTreeLinks = hasParentLink || explicitRootCount >= 2;
  if (!hasTreeLinks) {
    return {
      branch: [...allNodes],
      hasTreeLinks: false,
      activeUuids: new Set(),
      activeMsgIds: new Set(),
      activeToolUseIds: new Set(),
      inactiveAssistantMsgIds: new Set(),
      inactiveToolResultIds: new Set(),
      syntheticCompactUuids: new Set(),
      provisionalAutoCompactUuids: new Set(),
    };
  }

  let leaf: ClaudeEntry | undefined;
  for (let i = allNodes.length - 1; i >= 0; i--) {
    const candidate = allNodes[i];
    if (candidate.uuid) {
      leaf = candidate;
      break;
    }
  }
  if (!leaf?.uuid) {
    return {
      branch: [...allNodes],
      hasTreeLinks: true,
      activeUuids: new Set(),
      activeMsgIds: new Set(),
      activeToolUseIds: new Set(),
      inactiveAssistantMsgIds: new Set(),
      inactiveToolResultIds: new Set(),
      syntheticCompactUuids: new Set(),
      provisionalAutoCompactUuids: new Set(),
    };
  }

  const indexByEntry = new Map<ClaudeEntry, number>();
  for (let i = 0; i < allNodes.length; i++) {
    indexByEntry.set(allNodes[i]!, i);
  }

  const activeUuids = new Set<string>();
  const activeMsgIds = new Set<string>();
  const activeToolUseIds = new Set<string>();
  const syntheticCompactUuids = new Set<string>();
  const provisionalAutoCompactUuids = new Set<string>();

  const addWithAncestors = (startUuid: string | null | undefined): boolean => {
    let added = false;
    let cursor = startUuid;
    while (cursor && !activeUuids.has(cursor)) {
      const node = byUuid.get(cursor);
      if (!node) break;
      activeUuids.add(cursor);
      added = true;
      if (node.type === "assistant") {
        const msgId = assistantMessageId(node);
        if (msgId) activeMsgIds.add(msgId);
        for (const toolId of assistantToolUseIds(node)) activeToolUseIds.add(toolId);
      }
      let nextCursor = node.parentUuid ?? node.logicalParentUuid;
      if (!nextCursor || !byUuid.has(nextCursor)) {
        const manualFallback = resolveManualCompactFallbackParent(
          node,
          allNodes,
          byUuid,
          indexByEntry,
          includeSidechain,
        );
        if (manualFallback) {
          syntheticCompactUuids.add(cursor);
          nextCursor = manualFallback;
        } else {
          const autoFallback = resolveAutoCompactFallbackParent(
            node,
            allNodes,
            byUuid,
            indexByEntry,
            activeUuids,
            includeSidechain,
          );
          if (autoFallback) {
            syntheticCompactUuids.add(cursor);
            if (autoFallback.provisionalAnchor) {
              provisionalAutoCompactUuids.add(cursor);
            }
            nextCursor = autoFallback.parentUuid;
          }
        }
      }
      cursor = nextCursor;
    }
    return added;
  };

  addWithAncestors(leaf.uuid);

  // Claude Code 2.1.x writes parallel tool_use blocks as separate assistant lines sharing
  // `message.id`, and each parallel tool_result user line sets `parentUuid` directly to its own
  // tool_use line (forming a small fork/join DAG rather than a single linear chain). Expand the
  // active subgraph to a fixed point so parallel tool_use/tool_result siblings are preserved while
  // abandoned `/rewind` user-prompt branches are still pruned.
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of allNodes) {
      if (!entry.uuid || activeUuids.has(entry.uuid)) continue;
      if (entry.type === "assistant") {
        const msgId = assistantMessageId(entry);
        if (msgId && activeMsgIds.has(msgId)) {
          if (addWithAncestors(entry.uuid)) changed = true;
        }
        continue;
      }
      if (entry.type === "user") {
        const resultIds = toolResultOnlyIds(entry);
        if (!resultIds) continue;
        const parentActive = Boolean(entry.parentUuid && activeUuids.has(entry.parentUuid));
        const answersActiveTool = resultIds.some((id) => activeToolUseIds.has(id));
        if (parentActive || answersActiveTool) {
          if (addWithAncestors(entry.uuid)) changed = true;
        }
      }
    }
  }

  for (const recapUuid of collectBypassedAwaySummaryUuids(allNodes, byUuid, activeUuids, includeSidechain)) {
    activeUuids.add(recapUuid);
    syntheticCompactUuids.add(recapUuid);
  }

  for (const statusUuid of collectBypassedGoalStatusUuids(allNodes, activeUuids)) {
    activeUuids.add(statusUuid);
  }

  const branch: ClaudeEntry[] = [];
  const inactiveAssistantMsgIds = new Set<string>();
  const inactiveToolResultIds = new Set<string>();
  for (const entry of allNodes) {
    if (!entry.uuid || activeUuids.has(entry.uuid)) {
      branch.push(entry);
    } else if (entry.type === "assistant") {
      const msgId = assistantMessageId(entry);
      if (msgId) inactiveAssistantMsgIds.add(msgId);
    } else if (entry.type === "user") {
      const resultIds = toolResultOnlyIds(entry);
      if (resultIds) {
        for (const tid of resultIds) inactiveToolResultIds.add(tid);
      }
    }
  }

  return {
    branch,
    hasTreeLinks: true,
    lastLeafUuid: leaf.uuid,
    activeUuids,
    activeMsgIds,
    activeToolUseIds,
    inactiveAssistantMsgIds,
    inactiveToolResultIds,
    syntheticCompactUuids,
    provisionalAutoCompactUuids,
  };
}

export interface ClaudeTranscriptParseOptions {
  /** Include `isSidechain: true` entries (false for main sessions; true for sub-agent transcripts). */
  readonly includeSidechain?: boolean;
}

/**
 * Parse raw Claude Code JSONL lines and reconstruct the active branch.
 * - Filters `isSidechain === true` (unless `options.includeSidechain` is true) and non-conversational noise entries.
 * - Reconstructs the active branch via `parentUuid` (and `logicalParentUuid` across compaction boundaries)
 *   whenever entries carry explicit tree links, pruning abandoned `/rewind` or forked branches.
 * - Falls back cleanly to linear order when entries omit `parentUuid`.
 */
export function parseClaudeTranscript(
  lines: readonly string[],
  options?: ClaudeTranscriptParseOptions,
): ParsedClaudeTranscript {
  const includeSidechain = options?.includeSidechain === true;
  const records = parseJsonlRecords(lines);
  let title: string | undefined;
  let fallbackModel: string | undefined;
  let totalCostUsd: number | undefined;
  let mode: string | null | undefined;
  let modeRecords = 0;
  let skills: readonly ListedSkill[] | undefined;
  const modelContextWindows = new Map<string, number>();

  const allNodes: ClaudeEntry[] = [];
  const byUuid = new Map<string, ClaudeEntry>();

  for (const { lineIndex, value } of records) {
    if (!includeSidechain && value.isSidechain === true) continue;
    const type = string(value.type);
    if (!type) continue;

    if (type === "summary" || type === "custom-title") {
      const text = (string(value.summary) ?? string(value.customTitle) ?? string(value.title))?.trim();
      if (text) title = text.slice(0, 512);
      continue;
    }
    if (type === "api-request") {
      const model = string(record(value.params)?.model);
      if (model) fallbackModel = model;
      continue;
    }
    if (type === "cost-state") {
      if (typeof value.totalCostUSD === "number" && Number.isFinite(value.totalCostUSD) && value.totalCostUSD >= 0) {
        totalCostUsd = value.totalCostUSD;
      }
      extractModelContextWindows(value.modelUsage, modelContextWindows);
      continue;
    }
    if (type === "permission-mode") {
      mode = normalizeClaudePermissionMode(value.permissionMode);
      modeRecords += 1;
      continue;
    }
    if (NOISE_TYPES.has(type) || !CONVERSATIONAL_TYPES.has(type)) continue;
    if (type === "user" && value.permissionMode !== undefined) {
      mode = normalizeClaudePermissionMode(value.permissionMode);
      modeRecords += 1;
    }
    if (type === "attachment") skills = foldSkillListing(skills, value);

    const uuid = string(value.uuid);
    const parentUuid = value.parentUuid === null ? null : string(value.parentUuid);
    const logicalParentUuid = value.logicalParentUuid === null ? null : string(value.logicalParentUuid);
    const entry: ClaudeEntry = {
      lineIndex,
      id: uuid ?? `line-${lineIndex}`,
      uuid,
      parentUuid,
      logicalParentUuid,
      type,
      timestamp: iso(value.timestamp),
      raw: value,
      goalPrompt: claudeGoalPrompt(value, byUuid.get(parentUuid ?? "")?.raw),
    };
    allNodes.push(entry);
    if (uuid) byUuid.set(uuid, entry);
  }

  const { branch } = reconstructClaudeBranch(allNodes, byUuid, includeSidechain);
  return {
    branch,
    title,
    fallbackModel,
    totalCostUsd,
    ...(skills ? { skills } : {}),
    ...(modeRecords > 0 ? { modeRecords } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(modelContextWindows.size > 0 ? { modelContextWindows } : {}),
  };
}

export interface ClaudeTranscriptState {
  title?: string;
  fallbackModel?: string;
  totalCostUsd?: number;
  mode?: string | null;
  modeRecords?: number;
  modelContextWindows: Map<string, number>;
  queuedInput?: QueuedInputCounters;
  /** Skills the file's `skill_listing` records report, whatever branch they are on. */
  skills?: readonly ListedSkill[];
  allNodes: ClaudeEntry[];
  byUuid: Map<string, ClaudeEntry>;
  hasTreeLinks: boolean;
  explicitRootCount: number;
  lastLeafUuid?: string;
  activeUuids: Set<string>;
  activeMsgIds: Set<string>;
  activeToolUseIds: Set<string>;
  unresolvedParentUuids: Set<string>;
  inactiveAssistantMsgIds: Set<string>;
  inactiveToolResultIds: Set<string>;
  /** UUIDs linked or preserved via synthetic continuity fallbacks (compact boundaries & bypassed away_summary). */
  syntheticCompactUuids: Set<string>;
  provisionalAutoCompactUuids: Set<string>;
  branch: ClaudeEntry[];
}

export function createClaudeTranscriptState(): ClaudeTranscriptState {
  return {
    modelContextWindows: new Map(),
    allNodes: [],
    byUuid: new Map(),
    hasTreeLinks: false,
    explicitRootCount: 0,
    activeUuids: new Set(),
    activeMsgIds: new Set(),
    activeToolUseIds: new Set(),
    unresolvedParentUuids: new Set(),
    inactiveAssistantMsgIds: new Set(),
    inactiveToolResultIds: new Set(),
    syntheticCompactUuids: new Set(),
    provisionalAutoCompactUuids: new Set(),
    branch: [],
  };
}

export type ClaudeFoldResult =
  | { kind: "noop" }
  | { kind: "metadata" }
  | { kind: "append"; entries: ClaudeEntry[] }
  | { kind: "rebuild"; branch: ClaudeEntry[] };

/**
 * Incrementally fold newly appended Claude JSONL lines into `state`.
 * - Only calls `JSON.parse` on `newLines`.
 * - Returns `{ kind: "append", entries }` when the active branch extended linearly (O(delta)).
 * - Returns `{ kind: "rebuild", branch }` when a tree link, `/rewind`, or parallel tool fork
 *   altered earlier branch membership (still avoiding re-parsing earlier JSON lines).
 */
export function foldClaudeTranscriptLinesIncremental(
  state: ClaudeTranscriptState,
  newLines: readonly string[],
  startLineIndex: number,
  options?: ClaudeTranscriptParseOptions,
): ClaudeFoldResult {
  const includeSidechain = options?.includeSidechain === true;
  const records = parseJsonlRecords(newLines, startLineIndex);
  if (!records.length) return { kind: "noop" };

  let needsRebuild = false;
  const appended: ClaudeEntry[] = [];
  const prevMode = state.mode;

  for (const { lineIndex, value } of records) {
    if (!includeSidechain && value.isSidechain === true) continue;
    const type = string(value.type);
    if (!type) continue;

    if (type === "summary" || type === "custom-title") {
      const text = (string(value.summary) ?? string(value.customTitle) ?? string(value.title))?.trim();
      if (text) state.title = text.slice(0, 512);
      continue;
    }
    if (type === "api-request") {
      const model = string(record(value.params)?.model);
      if (model) state.fallbackModel = model;
      continue;
    }
    if (type === "cost-state") {
      if (typeof value.totalCostUSD === "number" && Number.isFinite(value.totalCostUSD) && value.totalCostUSD >= 0) {
        state.totalCostUsd = value.totalCostUSD;
      }
      extractModelContextWindows(value.modelUsage, state.modelContextWindows);
      continue;
    }
    if (type === "permission-mode") {
      state.mode = normalizeClaudePermissionMode(value.permissionMode);
      state.modeRecords = (state.modeRecords ?? 0) + 1;
      continue;
    }
    if (type === "queue-operation") {
      state.queuedInput = foldQueueOperation(state.queuedInput, value);
      continue;
    }
    if (NOISE_TYPES.has(type) || !CONVERSATIONAL_TYPES.has(type)) continue;
    if (type === "user" && value.permissionMode !== undefined) {
      state.mode = normalizeClaudePermissionMode(value.permissionMode);
      state.modeRecords = (state.modeRecords ?? 0) + 1;
    }
    if (type === "attachment") state.skills = foldSkillListing(state.skills, value);

    const uuid = string(value.uuid);
    const parentUuid = value.parentUuid === null ? null : string(value.parentUuid);
    const logicalParentUuid = value.logicalParentUuid === null ? null : string(value.logicalParentUuid);
    const entry: ClaudeEntry = {
      lineIndex,
      id: uuid ?? `line-${lineIndex}`,
      uuid,
      parentUuid,
      logicalParentUuid,
      type,
      timestamp: iso(value.timestamp),
      raw: value,
      goalPrompt: claudeGoalPrompt(value, state.byUuid.get(parentUuid ?? "")?.raw),
    };

    const duplicateUuid = Boolean(uuid && state.byUuid.has(uuid));
    const resolvesUnresolvedParent = Boolean(uuid && state.unresolvedParentUuids.has(uuid));
    if (duplicateUuid || resolvesUnresolvedParent || state.provisionalAutoCompactUuids.size > 0) {
      needsRebuild = true;
    }

    state.allNodes.push(entry);
    if (isExplicitRoot(entry)) {
      state.explicitRootCount++;
    }
    if (uuid) {
      state.byUuid.set(uuid, entry);
      state.unresolvedParentUuids.delete(uuid);
    }
    if (typeof parentUuid === "string" && !state.byUuid.has(parentUuid)) {
      state.unresolvedParentUuids.add(parentUuid);
    }
    if (typeof logicalParentUuid === "string" && !state.byUuid.has(logicalParentUuid)) {
      state.unresolvedParentUuids.add(logicalParentUuid);
    }
    for (const anchorUuid of extractAutoCompactAnchorUuids(entry)) {
      if (!state.byUuid.has(anchorUuid)) {
        state.unresolvedParentUuids.add(anchorUuid);
      }
    }

    const linksIntoTree = typeof parentUuid === "string" && state.byUuid.has(parentUuid);

    if (needsRebuild) continue;

    if (!state.hasTreeLinks) {
      if (linksIntoTree || state.explicitRootCount >= 2) {
        needsRebuild = true;
      } else {
        state.branch.push(entry);
        appended.push(entry);
      }
      continue;
    }

    if (!uuid) {
      state.branch.push(entry);
      appended.push(entry);
      continue;
    }

    const directParent = parentUuid ?? logicalParentUuid;
    const msgId = assistantMessageId(entry);
    const toolIds = assistantToolUseIds(entry);
    const pullsInactiveAssistant = Boolean(msgId && state.inactiveAssistantMsgIds.has(msgId));
    const pullsInactiveToolResult = toolIds.some((tid) => state.inactiveToolResultIds.has(tid));

    if (
      state.lastLeafUuid !== undefined &&
      directParent === state.lastLeafUuid &&
      !pullsInactiveAssistant &&
      !pullsInactiveToolResult
    ) {
      state.lastLeafUuid = uuid;
      state.activeUuids.add(uuid);
      if (msgId) state.activeMsgIds.add(msgId);
      for (const tid of toolIds) state.activeToolUseIds.add(tid);
      state.branch.push(entry);
      appended.push(entry);
    } else {
      needsRebuild = true;
    }
  }

  if (needsRebuild) {
    const rebuilt = reconstructClaudeBranch(state.allNodes, state.byUuid, includeSidechain);
    state.hasTreeLinks = rebuilt.hasTreeLinks;
    state.lastLeafUuid = rebuilt.lastLeafUuid;
    state.activeUuids = rebuilt.activeUuids;
    state.activeMsgIds = rebuilt.activeMsgIds;
    state.activeToolUseIds = rebuilt.activeToolUseIds;
    state.inactiveAssistantMsgIds = rebuilt.inactiveAssistantMsgIds;
    state.inactiveToolResultIds = rebuilt.inactiveToolResultIds;
    state.syntheticCompactUuids = rebuilt.syntheticCompactUuids;
    state.provisionalAutoCompactUuids = rebuilt.provisionalAutoCompactUuids;
    state.branch = rebuilt.branch;
    return { kind: "rebuild", branch: state.branch };
  }

  if (!appended.length) return state.mode !== prevMode ? { kind: "metadata" } : { kind: "noop" };
  return { kind: "append", entries: appended };
}
