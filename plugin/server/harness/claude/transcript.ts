import { parseJsonlRecords } from "../jsonl-tail.js";
import type { NativeTurnEnd } from "../types.js";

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
  "permission-mode",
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
}

export interface ClaudeUsageSummary {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowUsedTokens?: number;
  contextWindowMaxTokens?: number;
}

/**
 * Context window max tokens for Claude Code models (`1M` for `[1m]`/`1m` variants, `200k` for standard Claude models).
 * Returns `undefined` for unknown/custom/proxy models rather than fabricating a 200k limit.
 */
export function claudeContextWindowMax(model: string | undefined): number | undefined {
  if (!model) return undefined;
  if (/\[1m\]|(?:^|[-_\s/])1m(?:$|[-_\s/])/i.test(model)) return 1_000_000;
  if (/claude|opus|sonnet|haiku/i.test(model)) return 200_000;
  return undefined;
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

function lookupModelContextWindow(
  model: string | undefined,
  windows: ReadonlyMap<string, number> | undefined,
): number | undefined {
  if (!model || !windows || windows.size === 0) return undefined;
  const exact = windows.get(model);
  if (exact !== undefined) return exact;
  const lower = model.toLowerCase();
  for (const [key, value] of windows) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

export interface ParsedClaudeTranscript {
  readonly branch: ClaudeEntry[];
  readonly title?: string;
  readonly fallbackModel?: string;
  readonly totalCostUsd?: number;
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
}

function reconstructClaudeBranch(
  allNodes: readonly ClaudeEntry[],
  byUuid: ReadonlyMap<string, ClaudeEntry>,
): ReconstructedClaudeBranch {
  const hasTreeLinks = allNodes.some((entry) => typeof entry.parentUuid === "string" && byUuid.has(entry.parentUuid));
  if (!hasTreeLinks) {
    return {
      branch: [...allNodes],
      hasTreeLinks: false,
      activeUuids: new Set(),
      activeMsgIds: new Set(),
      activeToolUseIds: new Set(),
      inactiveAssistantMsgIds: new Set(),
      inactiveToolResultIds: new Set(),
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
    };
  }

  const activeUuids = new Set<string>();
  const activeMsgIds = new Set<string>();
  const activeToolUseIds = new Set<string>();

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
      cursor = node.parentUuid ?? node.logicalParentUuid;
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
  };
}

/**
 * Parse raw Claude Code JSONL lines and reconstruct the active branch.
 * - Filters `isSidechain === true` and non-conversational noise entries.
 * - Reconstructs the active branch via `parentUuid` (and `logicalParentUuid` across compaction boundaries)
 *   whenever entries carry explicit tree links, pruning abandoned `/rewind` or forked branches.
 * - Falls back cleanly to linear order when entries omit `parentUuid`.
 */
export function parseClaudeTranscript(lines: readonly string[]): ParsedClaudeTranscript {
  const records = parseJsonlRecords(lines);
  let title: string | undefined;
  let fallbackModel: string | undefined;
  let totalCostUsd: number | undefined;
  const modelContextWindows = new Map<string, number>();

  const allNodes: ClaudeEntry[] = [];
  const byUuid = new Map<string, ClaudeEntry>();

  for (const { lineIndex, value } of records) {
    if (value.isSidechain === true) continue;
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
    if (NOISE_TYPES.has(type) || !CONVERSATIONAL_TYPES.has(type)) continue;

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
    };
    allNodes.push(entry);
    if (uuid) byUuid.set(uuid, entry);
  }

  const { branch } = reconstructClaudeBranch(allNodes, byUuid);
  return {
    branch,
    title,
    fallbackModel,
    totalCostUsd,
    ...(modelContextWindows.size > 0 ? { modelContextWindows } : {}),
  };
}

export interface ClaudeTranscriptState {
  title?: string;
  fallbackModel?: string;
  totalCostUsd?: number;
  modelContextWindows: Map<string, number>;
  allNodes: ClaudeEntry[];
  byUuid: Map<string, ClaudeEntry>;
  hasTreeLinks: boolean;
  lastLeafUuid?: string;
  activeUuids: Set<string>;
  activeMsgIds: Set<string>;
  activeToolUseIds: Set<string>;
  unresolvedParentUuids: Set<string>;
  inactiveAssistantMsgIds: Set<string>;
  inactiveToolResultIds: Set<string>;
  branch: ClaudeEntry[];
}

export function createClaudeTranscriptState(): ClaudeTranscriptState {
  return {
    modelContextWindows: new Map(),
    allNodes: [],
    byUuid: new Map(),
    hasTreeLinks: false,
    activeUuids: new Set(),
    activeMsgIds: new Set(),
    activeToolUseIds: new Set(),
    unresolvedParentUuids: new Set(),
    inactiveAssistantMsgIds: new Set(),
    inactiveToolResultIds: new Set(),
    branch: [],
  };
}

export type ClaudeFoldResult =
  | { kind: "noop" }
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
): ClaudeFoldResult {
  const records = parseJsonlRecords(newLines, startLineIndex);
  if (!records.length) return { kind: "noop" };

  let needsRebuild = false;
  const appended: ClaudeEntry[] = [];

  for (const { lineIndex, value } of records) {
    if (value.isSidechain === true) continue;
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
    if (NOISE_TYPES.has(type) || !CONVERSATIONAL_TYPES.has(type)) continue;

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
    };

    const duplicateUuid = Boolean(uuid && state.byUuid.has(uuid));
    const resolvesUnresolvedParent = Boolean(uuid && state.unresolvedParentUuids.has(uuid));
    if (duplicateUuid || resolvesUnresolvedParent) {
      needsRebuild = true;
    }

    state.allNodes.push(entry);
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

    const linksIntoTree = typeof parentUuid === "string" && state.byUuid.has(parentUuid);

    if (needsRebuild) continue;

    if (!state.hasTreeLinks) {
      if (linksIntoTree) {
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
    const rebuilt = reconstructClaudeBranch(state.allNodes, state.byUuid);
    state.hasTreeLinks = rebuilt.hasTreeLinks;
    state.lastLeafUuid = rebuilt.lastLeafUuid;
    state.activeUuids = rebuilt.activeUuids;
    state.activeMsgIds = rebuilt.activeMsgIds;
    state.activeToolUseIds = rebuilt.activeToolUseIds;
    state.inactiveAssistantMsgIds = rebuilt.inactiveAssistantMsgIds;
    state.inactiveToolResultIds = rebuilt.inactiveToolResultIds;
    state.branch = rebuilt.branch;
    return { kind: "rebuild", branch: state.branch };
  }

  if (!appended.length) return { kind: "noop" };
  return { kind: "append", entries: appended };
}

const SYNTHETIC_USER_PREFIX_RE =
  /^<(?:local-command-caveat|local-command-stdout|local-command-stderr|command-name|bash-input|bash-stdout|bash-stderr)(?:\s*\/?>|\s)/;

const INTERRUPT_ESC_TEXT = "[Request interrupted by user]";
const INTERRUPT_TOOL_USE_TEXT = "[Request interrupted by user for tool use]";

export type ClaudeInterruptKind = "esc" | "tool_use";

export interface ClaudeInterruptContext {
  readonly turnActive: boolean;
  readonly hasPendingTools: boolean;
  readonly prevWasRejectedToolResult: boolean;
}

/**
 * True when a `user` entry is purely a Claude CLI synthetic wrapper rather than an actual prompt.
 *
 * Local commands (`/cost`, `/context`, `/clear`, etc.) in older Claude Code write `<command-name>` first
 * (and newer Claude Code 2.1.332+ writes `system` `subtype: "local_command"`), while `!` bash mode writes
 * `<bash-input>` / `<bash-stdout>` / `<bash-stderr>`.
 *
 * IMPORTANT: `<command-message>` is intentionally NOT matched here because custom slash commands and skills
 * that DO start a real model turn emit `<command-message>name</command-message>\n<command-name>/name</command-name>`
 * with `<command-message>` first.
 */
export function isSyntheticUserText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return SYNTHETIC_USER_PREFIX_RE.test(trimmed);
}

/** True when a `user` entry carries a rejected or interrupted `tool_result` (e.g. Deny / Esc during tool use). */
export function isRejectedOrInterruptedToolResult(entry: ClaudeEntry): boolean {
  if (entry.type !== "user") return false;
  const toolUseResult = entry.raw.toolUseResult;
  if (record(toolUseResult)?.interrupted === true) return true;
  if (typeof toolUseResult === "string" && /\b(?:rejected|interrupted)\b/i.test(toolUseResult)) return true;
  const content = record(entry.raw.message)?.content;
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    const part = record(block);
    return part?.type === "tool_result" && part.is_error === true;
  });
}

function hasExplicitHumanPromptMarkers(raw: Row): boolean {
  if (typeof raw.promptSource === "string" && raw.promptSource.length > 0) return true;
  if (record(raw.origin)?.kind === "human") return true;
  if (raw.turnOrigin === "human") return true;
  if (typeof raw.rowSource === "string" && raw.rowSource !== "harness") return true;
  return false;
}

function hasExplicitHarnessInterruptMarkers(raw: Row): boolean {
  if (raw.rowSource === "harness") return true;
  if (typeof raw.interruptedMessageId === "string" && raw.interruptedMessageId.trim().length > 0) return true;
  return false;
}

/**
 * Classify a `user` entry as a Claude Code Esc / Deny interrupt marker (`"esc"` or `"tool_use"`),
 * or `null` when it is a normal user prompt or unrelated entry.
 *
 * Structural evidence is prioritized so a real user typing `[Request interrupted by user]` is NEVER
 * misclassified:
 * - Real typed prompts in Claude Code store `message.content` as a plain string and carry human-prompt
 *   markers (`promptSource`, `origin.kind === "human"`, `turnOrigin === "human"`).
 * - Claude Code interrupt markers store `message.content` as a block array containing a single exact
 *   interrupt text block (optionally alongside `tool_result` blocks) and, on Claude 2.1.332+, carry
 *   `rowSource: "harness"` (and `interruptedMessageId` when interrupting an assistant message).
 * - On older Claude Code builds without `rowSource`, a single-block array matching the exact interrupt
 *   text with no human-prompt markers is accepted only when contextual evidence confirms an active turn
 *   or a rejected/interrupted tool result.
 */
export function classifyClaudeInterruptEntry(
  entry: ClaudeEntry,
  context: ClaudeInterruptContext,
): ClaudeInterruptKind | null {
  if (entry.type !== "user") return null;
  if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return null;
  if (hasExplicitHumanPromptMarkers(entry.raw)) return null;

  const content = record(entry.raw.message)?.content;
  // Real typed prompts use string content; Claude Code's interrupt markers are always array text blocks.
  if (!Array.isArray(content) || content.length === 0) return null;

  let nonToolBlocks = 0;
  let interruptKind: ClaudeInterruptKind | null = null;
  let hasRejectedToolResultInSameEntry = false;
  for (const block of content) {
    const part = record(block);
    if (!part) return null;
    if (part.type === "tool_result") {
      if (part.is_error === true) hasRejectedToolResultInSameEntry = true;
      continue;
    }
    nonToolBlocks++;
    if (nonToolBlocks > 1 || part.type !== "text" || typeof part.text !== "string") return null;
    const trimmed = part.text.trim();
    if (trimmed === INTERRUPT_ESC_TEXT) interruptKind = "esc";
    else if (trimmed === INTERRUPT_TOOL_USE_TEXT) interruptKind = "tool_use";
    else return null;
  }
  if (!interruptKind) return null;

  if (hasExplicitHarnessInterruptMarkers(entry.raw)) return interruptKind;

  if (interruptKind === "tool_use") {
    const sameEntryInterrupted =
      hasRejectedToolResultInSameEntry ||
      record(entry.raw.toolUseResult)?.interrupted === true ||
      (typeof entry.raw.toolUseResult === "string" && /\b(?:rejected|interrupted)\b/i.test(entry.raw.toolUseResult));
    return sameEntryInterrupted || context.prevWasRejectedToolResult || context.hasPendingTools || context.turnActive
      ? "tool_use"
      : null;
  }

  return context.turnActive || context.hasPendingTools ? "esc" : null;
}

export function extractUserPromptText(entry: ClaudeEntry): string | undefined {
  if (entry.type === "attachment") {
    const attachment = record(entry.raw.attachment);
    if (attachment?.type === "queued_command" && attachment.commandMode === "prompt") {
      const text = string(attachment.prompt);
      return text && !isSyntheticUserText(text) ? text : undefined;
    }
    return undefined;
  }
  if (entry.type !== "user") return undefined;
  if (entry.raw.isMeta === true || entry.raw.isCompactSummary === true) return undefined;
  const message = record(entry.raw.message);
  if (!message) return undefined;
  const content = message.content;
  if (typeof content === "string") {
    return isSyntheticUserText(content) ? undefined : content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    let hasImage = false;
    for (const block of content) {
      const part = record(block);
      if (part?.type === "text" && typeof part.text === "string" && part.text) {
        parts.push(part.text);
      } else if (part?.type === "image") {
        hasImage = true;
      }
    }
    const joined = parts.join("\n");
    if (joined && !isSyntheticUserText(joined)) return joined;
    if (!joined && hasImage) return "[Image attached]";
  }
  return undefined;
}

export function hasToolResultBlocks(entry: ClaudeEntry): boolean {
  if (entry.type !== "user") return false;
  const content = record(entry.raw.message)?.content;
  return Array.isArray(content) && content.some((block) => record(block)?.type === "tool_result");
}

export interface ClaudeObservation {
  readonly model?: string;
  readonly thinkingLevel?: string | null;
  readonly usage?: ClaudeUsageSummary;
  readonly turnState: "idle" | "working" | "unknown";
  readonly lastTurnEnd?: NativeTurnEnd;
  readonly lastTurnEndId?: string;
}

export interface ClaudeObservationState {
  recordedModel?: string;
  thinkingLevel?: string | null;
  turnState: "idle" | "working" | "unknown";
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  pendingToolIds: Set<string>;
  lastEntryWasRejectedToolResult: boolean;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  sawAnyTokenUsage: boolean;
  latestContextUsed?: number;
  countedMessageIds: Set<string>;
}

export function createClaudeObservationState(): ClaudeObservationState {
  return {
    turnState: "idle",
    pendingToolIds: new Set(),
    lastEntryWasRejectedToolResult: false,
    totalInput: 0,
    totalOutput: 0,
    totalCacheRead: 0,
    sawAnyTokenUsage: false,
    countedMessageIds: new Set(),
  };
}

export function foldClaudeObservation(state: ClaudeObservationState, entries: readonly ClaudeEntry[]): void {
  for (const entry of entries) {
    if (entry.type === "attachment") {
      if (extractUserPromptText(entry)) {
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
        state.lastEntryWasRejectedToolResult = false;
      }
      continue;
    }

    if (entry.type === "user") {
      const message = record(entry.raw.message);
      const content = message?.content;
      let sawToolResult = false;
      if (Array.isArray(content)) {
        for (const block of content) {
          const part = record(block);
          if (part?.type === "tool_result" && typeof part.tool_use_id === "string") {
            state.pendingToolIds.delete(part.tool_use_id);
            sawToolResult = true;
          }
        }
      }
      const interruptKind = classifyClaudeInterruptEntry(entry, {
        turnActive: state.turnState === "working",
        hasPendingTools: state.pendingToolIds.size > 0,
        prevWasRejectedToolResult: state.lastEntryWasRejectedToolResult,
      });
      if (interruptKind !== null) {
        state.pendingToolIds.clear();
        state.turnState = "idle";
        state.lastTurnEnd = "aborted";
        state.lastTurnEndId = entry.id;
        state.lastEntryWasRejectedToolResult = false;
        continue;
      }
      if (sawToolResult) {
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
        state.lastEntryWasRejectedToolResult = isRejectedOrInterruptedToolResult(entry);
      } else if (extractUserPromptText(entry)) {
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
        state.lastEntryWasRejectedToolResult = false;
      }
      continue;
    }

    if (entry.type === "assistant") {
      state.lastEntryWasRejectedToolResult = false;
      const message = record(entry.raw.message);
      const recordedModel = string(message?.model);
      if (recordedModel) state.recordedModel = recordedModel;

      const effort = string(entry.raw.effort);
      if (effort) state.thinkingLevel = effort === "off" ? null : effort;

      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const block of blocks) {
        const part = record(block);
        if (part?.type === "tool_use" && typeof part.id === "string" && part.id) {
          state.pendingToolIds.add(part.id);
        }
      }

      // Claude 2.1.x often writes one line per content block sharing the same message.id;
      // avoid double-counting message.usage across sibling block lines.
      const msgId = string(message?.id);
      const rawUsage = record(message?.usage);
      if (rawUsage) {
        const turnInput = count(rawUsage.input_tokens) ?? 0;
        const turnOutput = count(rawUsage.output_tokens) ?? 0;
        const turnCacheRead = count(rawUsage.cache_read_input_tokens) ?? 0;
        const turnCacheWrite = count(rawUsage.cache_creation_input_tokens) ?? 0;
        const turnContextUsed = turnInput + turnCacheRead + turnCacheWrite;
        if (turnContextUsed > 0) state.latestContextUsed = turnContextUsed;
        if (!msgId || !state.countedMessageIds.has(msgId)) {
          if (msgId) state.countedMessageIds.add(msgId);
          state.sawAnyTokenUsage = true;
          state.totalInput += turnInput;
          state.totalOutput += turnOutput;
          state.totalCacheRead += turnCacheRead;
        }
      }

      if (entry.raw.isApiErrorMessage === true || (typeof entry.raw.error === "string" && entry.raw.error.trim())) {
        state.pendingToolIds.clear();
        state.turnState = "idle";
        state.lastTurnEnd = "error";
        state.lastTurnEndId = entry.id;
        continue;
      }

      const stopReason = string(message?.stop_reason);
      if (stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "max_tokens") {
        if (state.pendingToolIds.size === 0) {
          state.turnState = "idle";
          state.lastTurnEnd = "completed";
          state.lastTurnEndId = entry.id;
        } else {
          state.turnState = "working";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        }
      } else {
        // `stop_reason === "tool_use"` or `null` (intermediate per-block line) => still working.
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
      }
      continue;
    }

    if (entry.type === "system") {
      const subtype = string(entry.raw.subtype);
      if (subtype === "turn_duration") {
        state.pendingToolIds.clear();
        state.lastEntryWasRejectedToolResult = false;
        state.turnState = "idle";
        state.lastTurnEnd = state.lastTurnEnd ?? "completed";
        state.lastTurnEndId = entry.id;
      } else if (subtype === "api_error") {
        const isTransientRetry =
          entry.raw.isRetry === true ||
          (typeof entry.raw.retryAttempt === "number" &&
            typeof entry.raw.maxRetries === "number" &&
            entry.raw.retryAttempt < entry.raw.maxRetries);
        if (!isTransientRetry) {
          state.pendingToolIds.clear();
          state.lastEntryWasRejectedToolResult = false;
          state.turnState = "idle";
          state.lastTurnEnd = "error";
          state.lastTurnEndId = entry.id;
        }
      }
    }
  }
}

export function claudeObservationFromState(
  state: ClaudeObservationState,
  options: { fallbackModel?: string; totalCostUsd?: number; modelContextWindows?: ReadonlyMap<string, number> } = {},
): ClaudeObservation {
  const model = state.recordedModel ?? options.fallbackModel;
  const contextWindowMaxTokens =
    lookupModelContextWindow(model, options.modelContextWindows) ?? claudeContextWindowMax(model);
  const usage: ClaudeUsageSummary | undefined =
    state.sawAnyTokenUsage || options.totalCostUsd !== undefined
      ? {
          ...(state.sawAnyTokenUsage
            ? {
                inputTokens: state.totalInput,
                cachedInputTokens: state.totalCacheRead,
                outputTokens: state.totalOutput,
              }
            : {}),
          ...(options.totalCostUsd !== undefined ? { totalCostUsd: options.totalCostUsd } : {}),
          ...(state.latestContextUsed !== undefined ? { contextWindowUsedTokens: state.latestContextUsed } : {}),
          ...(state.latestContextUsed !== undefined && contextWindowMaxTokens !== undefined
            ? { contextWindowMaxTokens }
            : {}),
        }
      : undefined;

  return {
    model,
    thinkingLevel: state.thinkingLevel,
    ...(usage ? { usage } : {}),
    turnState: state.turnState,
    lastTurnEnd: state.lastTurnEnd,
    lastTurnEndId: state.lastTurnEndId,
  };
}

/**
 * Derive native turn state, model, effort/thinking level, and token usage from the active Claude Code branch.
 */
export function observeClaudeBranch(
  branch: readonly ClaudeEntry[],
  options: { fallbackModel?: string; totalCostUsd?: number; modelContextWindows?: ReadonlyMap<string, number> } = {},
): ClaudeObservation {
  const state = createClaudeObservationState();
  foldClaudeObservation(state, branch);
  return claudeObservationFromState(state, options);
}
