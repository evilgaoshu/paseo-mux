import type { NativeTurnEnd } from "../types.js";
import { count, record, string, type ClaudeEntry } from "./transcript.js";
import {
  classifyClaudeInterruptEntry,
  extractUserPromptText,
  isRejectedOrInterruptedToolResult,
} from "./transcript-entry.js";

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
