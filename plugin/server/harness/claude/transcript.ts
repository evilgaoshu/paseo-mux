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

/** Context window max tokens for Claude Code models (`1M` for `[1m]`/`1m` variants, `200k` for standard Claude models). */
export function claudeContextWindowMax(model: string | undefined): number | undefined {
  if (!model) return undefined;
  if (/\[1m\]|(?:^|[-_\s/])1m(?:$|[-_\s/])/i.test(model)) return 1_000_000;
  if (/claude|opus|sonnet|haiku/i.test(model)) return 200_000;
  return undefined;
}

export interface ParsedClaudeTranscript {
  readonly branch: ClaudeEntry[];
  readonly title?: string;
  readonly fallbackModel?: string;
  readonly totalCostUsd?: number;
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

  // Reconstruct active branch if the transcript carries parentUuid links.
  const hasTreeLinks = allNodes.some((entry) => typeof entry.parentUuid === "string" && byUuid.has(entry.parentUuid));
  if (!hasTreeLinks) {
    return { branch: allNodes, title, fallbackModel, totalCostUsd };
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
    return { branch: allNodes, title, fallbackModel, totalCostUsd };
  }

  const assistantMessageId = (entry: ClaudeEntry): string | undefined =>
    entry.type === "assistant" ? string(record(entry.raw.message)?.id) : undefined;

  const assistantToolUseIds = (entry: ClaudeEntry): string[] => {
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
  };

  const toolResultOnlyIds = (entry: ClaudeEntry): string[] | null => {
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
  };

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

  const branch = allNodes.filter((entry) => !entry.uuid || activeUuids.has(entry.uuid));
  return { branch, title, fallbackModel, totalCostUsd };
}

/** True when a `user` entry is purely a Claude CLI synthetic wrapper rather than an actual prompt. */
export function isSyntheticUserText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return (
    trimmed.startsWith("<local-command-caveat>") ||
    trimmed.startsWith("<local-command-stdout>") ||
    trimmed.startsWith("<command-name>")
  );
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

/**
 * Derive native turn state, model, effort/thinking level, and token usage from the active Claude Code branch.
 */
export function observeClaudeBranch(
  branch: readonly ClaudeEntry[],
  options: { fallbackModel?: string; totalCostUsd?: number } = {},
): ClaudeObservation {
  let model: string | undefined = options.fallbackModel;
  let thinkingLevel: string | null | undefined;
  let turnState: "idle" | "working" | "unknown" = "idle";
  let lastTurnEnd: NativeTurnEnd | undefined;
  let lastTurnEndId: string | undefined;

  const pendingToolIds = new Set<string>();
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let sawAnyTokenUsage = false;
  let latestContextUsed: number | undefined;
  const countedMessageIds = new Set<string>();

  for (const entry of branch) {
    if (entry.type === "attachment") {
      if (extractUserPromptText(entry)) {
        turnState = "working";
        lastTurnEnd = undefined;
        lastTurnEndId = undefined;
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
            pendingToolIds.delete(part.tool_use_id);
            sawToolResult = true;
          }
        }
      }
      if (sawToolResult || extractUserPromptText(entry)) {
        turnState = "working";
        lastTurnEnd = undefined;
        lastTurnEndId = undefined;
      }
      continue;
    }

    if (entry.type === "assistant") {
      const message = record(entry.raw.message);
      const recordedModel = string(message?.model);
      if (recordedModel) model = recordedModel;

      const effort = string(entry.raw.effort);
      if (effort) thinkingLevel = effort === "off" ? null : effort;

      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const block of blocks) {
        const part = record(block);
        if (part?.type === "tool_use" && typeof part.id === "string" && part.id) {
          pendingToolIds.add(part.id);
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
        if (turnContextUsed > 0) latestContextUsed = turnContextUsed;
        if (!msgId || !countedMessageIds.has(msgId)) {
          if (msgId) countedMessageIds.add(msgId);
          sawAnyTokenUsage = true;
          totalInput += turnInput;
          totalOutput += turnOutput;
          totalCacheRead += turnCacheRead;
        }
      }

      if (entry.raw.isApiErrorMessage === true || (typeof entry.raw.error === "string" && entry.raw.error.trim())) {
        turnState = "idle";
        lastTurnEnd = "error";
        lastTurnEndId = entry.id;
        continue;
      }

      const stopReason = string(message?.stop_reason);
      if (stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "max_tokens") {
        if (pendingToolIds.size === 0) {
          turnState = "idle";
          lastTurnEnd = "completed";
          lastTurnEndId = entry.id;
        } else {
          turnState = "working";
          lastTurnEnd = undefined;
          lastTurnEndId = undefined;
        }
      } else {
        // `stop_reason === "tool_use"` or `null` (intermediate per-block line) => still working.
        turnState = "working";
        lastTurnEnd = undefined;
        lastTurnEndId = undefined;
      }
      continue;
    }

    if (entry.type === "system") {
      const subtype = string(entry.raw.subtype);
      if (subtype === "turn_duration") {
        pendingToolIds.clear();
        turnState = "idle";
        lastTurnEnd = lastTurnEnd ?? "completed";
        lastTurnEndId = entry.id;
      } else if (subtype === "api_error") {
        const isTransientRetry =
          entry.raw.isRetry === true ||
          (typeof entry.raw.retryAttempt === "number" &&
            typeof entry.raw.maxRetries === "number" &&
            entry.raw.retryAttempt < entry.raw.maxRetries);
        if (!isTransientRetry) {
          turnState = "idle";
          lastTurnEnd = "error";
          lastTurnEndId = entry.id;
        }
      }
    }
  }

  const contextWindowMaxTokens = claudeContextWindowMax(model);
  const usage: ClaudeUsageSummary | undefined =
    sawAnyTokenUsage || options.totalCostUsd !== undefined
      ? {
          ...(sawAnyTokenUsage
            ? {
                inputTokens: totalInput,
                cachedInputTokens: totalCacheRead,
                outputTokens: totalOutput,
              }
            : {}),
          ...(options.totalCostUsd !== undefined ? { totalCostUsd: options.totalCostUsd } : {}),
          ...(latestContextUsed !== undefined ? { contextWindowUsedTokens: latestContextUsed } : {}),
          ...(latestContextUsed !== undefined && contextWindowMaxTokens !== undefined
            ? { contextWindowMaxTokens }
            : {}),
        }
      : undefined;

  return { model, thinkingLevel, ...(usage ? { usage } : {}), turnState, lastTurnEnd, lastTurnEndId };
}
