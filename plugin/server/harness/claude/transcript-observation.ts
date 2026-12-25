import type { NativeTurnEnd } from "../types.js";
import { claudeEffectiveContextWindow, type ClaudeWindowSettings } from "./context-window.js";
import { count, record, string, type ClaudeEntry } from "./transcript.js";
import {
  claudeModelSwitchReceipt,
  classifyClaudeInterruptEntry,
  classifyClaudeNonSuccessCompactReceipt,
  extractUserPromptText,
  hasToolResultBlocks,
  isClaudeManualCompactCommandEntry,
  isClaudeSuccessfulCompactStdoutEntry,
  isClaudeTaskNotificationEntry,
  isRejectedOrInterruptedToolResult,
} from "./transcript-entry.js";

export interface ClaudeUsageSummary {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowUsedTokens?: number;
  contextWindowUsedEstimated?: boolean;
  contextWindowMaxTokens?: number;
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

export interface ClaudeObservation {
  readonly model?: string;
  readonly thinkingLevel?: string | null;
  readonly usage?: ClaudeUsageSummary;
  readonly turnState: "idle" | "working" | "unknown";
  readonly lastTurnEnd?: NativeTurnEnd;
  readonly lastTurnEndId?: string;
  readonly lastSystemTurnStartId?: string;
}

export interface ClaudeObservationState {
  recordedModel?: string;
  /** Claude Code version that wrote the latest assistant entry. */
  cliVersion?: string;
  thinkingLevel?: string | null;
  turnState: "idle" | "working" | "unknown";
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  lastSystemTurnStartId?: string;
  pendingToolIds: Set<string>;
  /** UUIDs of observed `/compact` command entries whose direct local-command receipt child ends the turn. */
  compactCommandUuids: Set<string>;
  lastEntryWasRejectedToolResult: boolean;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  sawAnyTokenUsage: boolean;
  latestContextUsed?: number;
  /** `latestContextUsed` is an estimate made at a compaction, until the next reply reports real usage. */
  contextUsedEstimated: boolean;
  /** Context of the session's first request: mostly the system prompt and tool definitions. */
  firstContextUsed?: number;
  countedMessageIds: Set<string>;
}

export function createClaudeObservationState(): ClaudeObservationState {
  return {
    turnState: "idle",
    pendingToolIds: new Set(),
    compactCommandUuids: new Set(),
    lastEntryWasRejectedToolResult: false,
    totalInput: 0,
    totalOutput: 0,
    totalCacheRead: 0,
    sawAnyTokenUsage: false,
    contextUsedEstimated: false,
    countedMessageIds: new Set(),
  };
}

/**
 * Context size right after a compaction. Claude Code records no usage until the next reply, and its `postTokens` counts
 * only the kept messages, so the session's first request stands in for the system prompt and tools. Unknown if either is
 * missing: the size from before the compaction no longer applies.
 */
function contextUsedAfterCompaction(state: ClaudeObservationState, entry: ClaudeEntry): number | undefined {
  const meta = record(entry.raw.compactMetadata) ?? record(entry.raw.compact_metadata);
  const postTokens = count(meta?.postTokens ?? meta?.post_tokens);
  if (!postTokens || state.firstContextUsed === undefined || state.latestContextUsed === undefined) return undefined;
  return Math.min(postTokens + state.firstContextUsed, state.latestContextUsed);
}

function resolveClaudeCompactReceiptEnd(entry: ClaudeEntry): "completed" | "error" | null {
  if (isClaudeSuccessfulCompactStdoutEntry(entry)) return "completed";
  const nonSuccess = classifyClaudeNonSuccessCompactReceipt(entry);
  if (nonSuccess === "noop") return "completed";
  if (nonSuccess === "failed") return "error";
  return null;
}

function applyClaudeCompactReceiptEnd(
  state: ClaudeObservationState,
  entry: ClaudeEntry,
  end: "completed" | "error",
): void {
  if (typeof entry.parentUuid !== "string" || !state.compactCommandUuids.has(entry.parentUuid)) return;
  state.compactCommandUuids.delete(entry.parentUuid);
  state.pendingToolIds.clear();
  state.turnState = "idle";
  state.lastTurnEnd = end;
  state.lastTurnEndId = entry.id;
  state.lastEntryWasRejectedToolResult = false;
}

export function foldClaudeObservation(state: ClaudeObservationState, entries: readonly ClaudeEntry[]): void {
  for (const entry of entries) {
    const switched = claudeModelSwitchReceipt(entry);
    if (switched?.modelId) state.recordedModel = switched.modelId;
    if (switched?.effort) state.thinkingLevel = switched.effort;

    if (entry.type === "attachment") {
      if (extractUserPromptText(entry)) {
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
        state.lastEntryWasRejectedToolResult = false;
      } else if (isClaudeTaskNotificationEntry(entry)) {
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
        state.lastEntryWasRejectedToolResult = false;
        state.lastSystemTurnStartId = entry.id;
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
      if (!sawToolResult && isClaudeManualCompactCommandEntry(entry)) {
        if (entry.uuid) state.compactCommandUuids.add(entry.uuid);
        continue;
      }
      if (!sawToolResult) {
        const compactEnd = resolveClaudeCompactReceiptEnd(entry);
        if (compactEnd !== null) {
          applyClaudeCompactReceiptEnd(state, entry, compactEnd);
          continue;
        }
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
      } else if (isClaudeTaskNotificationEntry(entry)) {
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
        state.lastEntryWasRejectedToolResult = false;
        state.lastSystemTurnStartId = entry.id;
      }
      continue;
    }

    if (entry.type === "assistant") {
      state.lastEntryWasRejectedToolResult = false;
      const message = record(entry.raw.message);
      const recordedModel = string(message?.model);
      if (recordedModel) state.recordedModel = recordedModel;
      state.cliVersion = string(entry.raw.version) ?? state.cliVersion;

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
        if (turnContextUsed > 0) {
          state.latestContextUsed = turnContextUsed;
          state.contextUsedEstimated = false;
          state.firstContextUsed ??= turnContextUsed;
        }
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
      } else if (subtype === "compact_boundary") {
        state.latestContextUsed = contextUsedAfterCompaction(state, entry);
        state.contextUsedEstimated = state.latestContextUsed !== undefined;
      } else if (subtype === "local_command") {
        if (isClaudeManualCompactCommandEntry(entry)) {
          if (entry.uuid) state.compactCommandUuids.add(entry.uuid);
        } else {
          const compactEnd = resolveClaudeCompactReceiptEnd(entry);
          if (compactEnd !== null) {
            applyClaudeCompactReceiptEnd(state, entry, compactEnd);
          }
        }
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

export interface ClaudeObservationOptions {
  readonly fallbackModel?: string;
  readonly totalCostUsd?: number;
  readonly modelContextWindows?: ReadonlyMap<string, number>;
  readonly windowSettings?: ClaudeWindowSettings;
}

export function claudeObservationFromState(
  state: ClaudeObservationState,
  options: ClaudeObservationOptions = {},
): ClaudeObservation {
  const model = state.recordedModel ?? options.fallbackModel;
  const contextWindowMaxTokens = claudeEffectiveContextWindow({
    model,
    cliVersion: state.cliVersion,
    reportedWindow: lookupModelContextWindow(model, options.modelContextWindows),
    usedTokens: state.latestContextUsed,
    settings: options.windowSettings,
  });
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
          ...(state.contextUsedEstimated ? { contextWindowUsedEstimated: true } : {}),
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
    ...(state.lastSystemTurnStartId ? { lastSystemTurnStartId: state.lastSystemTurnStartId } : {}),
  };
}

/**
 * Derive native turn state, model, effort/thinking level, and token usage from the active Claude Code branch.
 */
export function observeClaudeBranch(
  branch: readonly ClaudeEntry[],
  options: ClaudeObservationOptions = {},
): ClaudeObservation {
  const state = createClaudeObservationState();
  foldClaudeObservation(state, branch);
  return claudeObservationFromState(state, options);
}

/**
 * Metadata describing an unanswered trailing conversational user prompt at the end of a Claude branch
 * (e.g. after an early Stop before Claude emitted any assistant reply).
 */
export interface TrailingUnansweredUser {
  readonly prefixLength: number;
  readonly userUuid: string;
  readonly parentUuid: string | null;
  readonly droppedUuids: ReadonlySet<string>;
}

/**
 * Identify a trailing unanswered conversational user prompt at the end of `branch`.
 * Returns `null` unless `turnState === "working"` and the tail of `branch` consists strictly of one
 * conversational user prompt (with explicit `uuid` and explicit `parentUuid` — string or `null`, never
 * legacy linkless `undefined`) followed optionally by non-prompt `attachment` or `isMeta: true` children
 * descending from that prompt, with zero assistant, tool_result, or system records after it.
 */
export function findTrailingUnansweredUser(
  branch: readonly ClaudeEntry[],
  turnState: "idle" | "working" | "unknown",
): TrailingUnansweredUser | null {
  if (turnState !== "working" || branch.length === 0) return null;

  let userIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry.uuid) return null;
    if (entry.type === "attachment") {
      if (extractUserPromptText(entry) !== undefined || isClaudeTaskNotificationEntry(entry)) return null;
      continue;
    }
    if (entry.type === "user") {
      if (hasToolResultBlocks(entry)) return null;
      if (entry.raw.isMeta === true) continue;
      if (extractUserPromptText(entry) === undefined) return null;
      userIdx = i;
      break;
    }
    return null;
  }
  if (userIdx < 0) return null;

  const userEntry = branch[userIdx];
  if (!userEntry.uuid) return null;
  if (userEntry.parentUuid === undefined && userEntry.logicalParentUuid === undefined) return null;
  const parentUuid = userEntry.parentUuid ?? userEntry.logicalParentUuid ?? null;

  const droppedUuids = new Set<string>([userEntry.uuid]);
  for (let i = userIdx + 1; i < branch.length; i++) {
    const child = branch[i];
    if (!child.uuid) return null;
    const childParent = child.parentUuid ?? child.logicalParentUuid;
    if (!childParent || !droppedUuids.has(childParent)) return null;
    droppedUuids.add(child.uuid);
  }

  return {
    prefixLength: userIdx,
    userUuid: userEntry.uuid,
    parentUuid,
    droppedUuids,
  };
}

/**
 * Narrow continuation check for early-stopped Claude prompts: returns `true` ONLY when the sole
 * divergence from `earlier` is replacing its trailing unanswered user prompt (and any non-prompt
 * attachment/isMeta children) with a new conversational user prompt sharing the exact same parent,
 * AND the dropped user prompt never received an assistant reply, tool_result, turn_duration, or
 * compact_boundary descendant anywhere in `current.allNodes`.
 */
export function isUnansweredTailUserReplacement(
  earlier: {
    readonly chainIds: readonly string[];
    readonly trailingUnanswered: TrailingUnansweredUser | null;
  },
  current: {
    readonly chainIds: readonly string[];
    readonly branch: readonly ClaudeEntry[];
    readonly allNodes: readonly ClaudeEntry[];
    readonly allNodesLength: number;
  },
): boolean {
  const tu = earlier.trailingUnanswered;
  if (!tu) return false;
  if (current.chainIds.length <= tu.prefixLength) return false;
  for (let i = 0; i < tu.prefixLength; i++) {
    if (current.chainIds[i] !== earlier.chainIds[i]) return false;
  }

  const replacement = current.branch[tu.prefixLength];
  if (!replacement?.uuid || replacement.uuid === tu.userUuid) return false;
  if (replacement.type !== "user" || replacement.raw.isMeta === true || hasToolResultBlocks(replacement)) {
    return false;
  }
  if (extractUserPromptText(replacement) === undefined) return false;
  if (replacement.parentUuid === undefined && replacement.logicalParentUuid === undefined) return false;
  const replacementParent = replacement.parentUuid ?? replacement.logicalParentUuid ?? null;
  if (replacementParent !== tu.parentUuid) return false;

  // Strict allowlist for descendants of the dropped prompt: only non-prompt attachments and
  // non-tool-result `isMeta: true` companions are tolerated; any assistant reply, tool_result,
  // system record, interrupt marker, or chained prompt proves the dropped turn progressed.
  const descendants = new Set<string>(tu.droppedUuids);
  const limit = Math.min(current.allNodesLength, current.allNodes.length);
  for (let i = 0; i < limit; i++) {
    const node = current.allNodes[i];
    if (node.uuid && tu.droppedUuids.has(node.uuid)) continue;
    const nodeParent = node.parentUuid ?? node.logicalParentUuid;
    if (!nodeParent || !descendants.has(nodeParent)) continue;
    const allowedAttachment =
      node.type === "attachment" && extractUserPromptText(node) === undefined && !isClaudeTaskNotificationEntry(node);
    const allowedMeta = node.type === "user" && node.raw.isMeta === true && !hasToolResultBlocks(node);
    if (!allowedAttachment && !allowedMeta) return false;
    if (node.uuid) descendants.add(node.uuid);
  }
  return true;
}
