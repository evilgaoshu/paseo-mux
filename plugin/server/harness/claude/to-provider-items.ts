import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import {
  applyTaskCreate,
  applyTaskUpdate,
  classifyTodoTool,
  createClaudeTaskTracker,
  extractCreatedTaskId,
  parseTaskCreateInput,
  parseTaskUpdateInput,
  parseTodoWriteInput,
  serializeTrackedTasks,
  type ClaudeTaskTracker,
  type ParsedTaskCreate,
  type ParsedTaskUpdate,
} from "./todo-tools.js";
import { count, record, string, type ClaudeEntry, type Row } from "./transcript.js";
import {
  classifyClaudeInterruptEntry,
  extractUserPromptText,
  isRejectedOrInterruptedToolResult,
} from "./transcript-entry.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

function bounded(value: unknown, limit = 8192): string | undefined {
  const text = string(value);
  return text && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function contentText(content: unknown, limit = 8192): string | undefined {
  if (!Array.isArray(content)) return bounded(content, limit);
  let text = "";
  for (const block of content) {
    const value = record(block);
    if (value?.type !== "text" || typeof value.text !== "string" || !value.text) continue;
    if (text) text += "\n";
    text += bounded(value.text, Math.max(1, limit - text.length));
    if (text.length >= limit) break;
  }
  return bounded(text, limit) || undefined;
}

function genericInput(input: unknown): Json {
  const args = record(input);
  if (!args || args.type === "image") return null;
  const preview: Record<string, Json> = Object.create(null);
  let inspected = 0;
  for (const key in args) {
    if (++inspected > 16) break;
    if (/signature|deferred|base64|image|data|attachment|opaque/i.test(key)) continue;
    const value = args[key];
    if (typeof value === "string") preview[key.slice(0, 80)] = bounded(value, 256) ?? "";
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      preview[key.slice(0, 80)] = value;
    }
  }
  return preview;
}

function bashOutput(toolUseResult: Row | undefined, fallbackOutput: string | undefined): string | undefined {
  const stdout = bounded(toolUseResult?.stdout);
  const stderr = bounded(toolUseResult?.stderr);
  if (stdout && stderr) return bounded(`${stdout}\n${stderr}`);
  return stdout ?? stderr ?? fallbackOutput;
}

function extractToolDetail(
  name: string,
  input: unknown,
  resultBlock?: Row,
  toolUseResult?: Row,
): ProviderToolCallDetail {
  const args = record(input);
  const fallbackOutput = resultBlock ? contentText(resultBlock.content) : undefined;
  const fileInfo = record(toolUseResult?.file);

  switch (name) {
    case "Bash": {
      const command = bounded(args?.command);
      if (command !== undefined) {
        const exitCode = typeof toolUseResult?.exitCode === "number" && Number.isSafeInteger(toolUseResult.exitCode)
          ? toolUseResult.exitCode
          : undefined;
        return {
          type: "shell",
          command,
          ...(bounded(args?.cwd, 2048) ? { cwd: bounded(args?.cwd, 2048) } : {}),
          ...(bashOutput(toolUseResult, fallbackOutput) !== undefined
            ? { output: bashOutput(toolUseResult, fallbackOutput) }
            : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
      }
      break;
    }
    case "Read": {
      const filePath = bounded(args?.file_path ?? fileInfo?.filePath ?? toolUseResult?.filePath, 2048);
      if (filePath) {
        const readContent = bounded(fileInfo?.content) ?? fallbackOutput;
        return {
          type: "read",
          filePath,
          ...(readContent !== undefined ? { content: readContent } : {}),
          ...(count(args?.offset) !== undefined ? { offset: count(args?.offset) } : {}),
          ...(count(args?.limit) !== undefined ? { limit: count(args?.limit) } : {}),
        };
      }
      break;
    }
    case "Edit": {
      const filePath = bounded(args?.file_path ?? toolUseResult?.filePath, 2048);
      if (filePath) {
        const oldString = bounded(args?.old_string ?? toolUseResult?.oldString);
        const newString = bounded(args?.new_string ?? toolUseResult?.newString);
        return {
          type: "edit",
          filePath,
          ...(oldString !== undefined ? { oldString } : {}),
          ...(newString !== undefined ? { newString } : {}),
        };
      }
      break;
    }
    case "MultiEdit": {
      const filePath = bounded(args?.file_path ?? toolUseResult?.filePath, 2048);
      if (filePath) {
        const edits = Array.isArray(args?.edits) ? args.edits : [];
        const single = edits.length === 1 ? record(edits[0]) : undefined;
        const oldString = bounded(single?.old_string ?? toolUseResult?.oldString);
        const newString = bounded(single?.new_string ?? toolUseResult?.newString);
        return {
          type: "edit",
          filePath,
          ...(oldString !== undefined ? { oldString } : {}),
          ...(newString !== undefined ? { newString } : {}),
        };
      }
      break;
    }
    case "Write": {
      const filePath = bounded(args?.file_path ?? toolUseResult?.filePath, 2048);
      if (filePath) {
        const content = bounded(args?.content ?? toolUseResult?.content);
        return {
          type: "write",
          filePath,
          ...(content !== undefined ? { content } : {}),
        };
      }
      break;
    }
  }

  return { type: "unknown", input: genericInput(input), output: fallbackOutput ?? null };
}

function apiErrorMessage(entry: ClaudeEntry): string | undefined {
  const errObj = record(entry.raw.error);
  const msg =
    bounded(errObj?.formatted, 2000) ??
    bounded(errObj?.message, 2000) ??
    bounded(record(errObj?.error)?.message, 2000) ??
    bounded(entry.raw.error, 2000) ??
    bounded(entry.raw.message, 2000);
  return msg?.trim() || undefined;
}

export type PendingClaudeTool =
  | { kind: "tool_call"; position: number; name: string; input: unknown }
  | { kind: "todo_write"; position: number; itemId: string; name: string; input: unknown }
  | { kind: "task_create"; name: string; input: unknown; parsed: ParsedTaskCreate }
  | { kind: "task_update"; name: string; input: unknown; parsed: ParsedTaskUpdate }
  | { kind: "task_list"; name: string; input: unknown };

export interface ClaudeTimelineState {
  readonly namespace: string;
  items: ProviderTimelineItem[];
  timestamps: Record<string, string>;
  /** Full text of user rows longer than the display limit, by item id; absent = none was cut. */
  uncutUserText?: Record<string, string>;
  pending: Map<string, PendingClaudeTool>;
  tasks: ClaudeTaskTracker;
  turnActive: boolean;
  lastEntryWasRejectedToolResult: boolean;
}

export function createClaudeTimelineState(namespace: string): ClaudeTimelineState {
  return {
    namespace,
    items: [],
    timestamps: {},
    pending: new Map(),
    tasks: createClaudeTaskTracker(),
    turnActive: false,
    lastEntryWasRejectedToolResult: false,
  };
}

const USER_TEXT_LIMIT = 32_768;

export function foldClaudeTimeline(state: ClaudeTimelineState, entries: readonly ClaudeEntry[]): void {
  const { namespace, items, timestamps, pending } = state;

  for (const entry of entries) {
    const id = (kind: string, index = 0) => `${namespace}:${JSON.stringify([entry.id, kind, index])}`;
    const emit = (item: ProviderTimelineItem) => {
      if (entry.timestamp) timestamps[item.id] = entry.timestamp;
      items.push(item);
    };
    const emitUser = (itemId: string, messageId: string, text: string) => {
      if (text.length > USER_TEXT_LIMIT) (state.uncutUserText ??= {})[itemId] = text;
      emit({ type: "user_message", id: itemId, messageId, text: bounded(text, USER_TEXT_LIMIT)! });
    };

    if (entry.type === "system") {
      const subtype = string(entry.raw.subtype);
      if (subtype === "compact_boundary") {
        const meta = record(entry.raw.compactMetadata) ?? record(entry.raw.compact_metadata);
        const preTokens = count(meta?.preTokens ?? meta?.pre_tokens);
        const rawTrigger = string(meta?.trigger);
        const trigger = rawTrigger === "auto" || rawTrigger === "manual" ? rawTrigger : undefined;
        emit({
          type: "compaction",
          id: id("compaction"),
          status: "completed",
          ...(trigger ? { trigger } : {}),
          ...(preTokens !== undefined ? { preTokens } : {}),
        });
      } else if (subtype === "turn_duration") {
        state.turnActive = false;
        state.lastEntryWasRejectedToolResult = false;
      } else if (subtype === "api_error") {
        const message = apiErrorMessage(entry) ?? "Claude Code API error.";
        const isTransientRetry =
          entry.raw.isRetry === true ||
          (typeof entry.raw.retryAttempt === "number" &&
            typeof entry.raw.maxRetries === "number" &&
            entry.raw.retryAttempt < entry.raw.maxRetries);
        if (isTransientRetry) {
          emit({ type: "notification", id: id("api-retry"), level: "warning", message });
        } else {
          state.turnActive = false;
          state.lastEntryWasRejectedToolResult = false;
          emit({ type: "error", id: id("api-error"), message });
        }
      }
      continue;
    }

    if (entry.type === "attachment") {
      const text = extractUserPromptText(entry);
      if (text) {
        const attachment = record(entry.raw.attachment);
        const messageId = string(attachment?.source_uuid) ?? entry.id;
        emitUser(id("queued-user"), messageId, text);
        state.turnActive = true;
        state.lastEntryWasRejectedToolResult = false;
      }
      continue;
    }

    if (entry.type === "user") {
      const message = record(entry.raw.message);
      const content = message?.content;
      const toolUseResult = record(entry.raw.toolUseResult);
      let sawToolResult = false;

      // Process tool_result blocks first (even on meta/tool-result lines).
      if (Array.isArray(content)) {
        let toolResultCount = 0;
        for (const block of content) {
          if (record(block)?.type === "tool_result") toolResultCount++;
        }
        const blockToolUseResult = toolResultCount === 1 ? toolUseResult : undefined;

        content.forEach((block, index) => {
          const part = record(block);
          if (part?.type !== "tool_result") return;
          sawToolResult = true;
          const toolUseId = string(part.tool_use_id);
          const call = toolUseId ? pending.get(toolUseId) : undefined;
          if (toolUseId && call) pending.delete(toolUseId);

          if (call && call.kind !== "tool_call") {
            const isInterrupted = toolUseResult?.interrupted === true;
            const isError = !isInterrupted && part.is_error === true;
            if (isInterrupted || isError) {
              const itemId = id("tool-result", index);
              const detail = extractToolDetail(call.name, call.input, part, toolUseResult);
              const base = {
                type: "tool_call" as const,
                id: itemId,
                callId: toolUseId ?? itemId,
                name: bounded(call.name, 256) ?? "tool",
                detail,
              };
              const item: ToolItem = isInterrupted
                ? { ...base, status: "canceled", error: null }
                : { ...base, status: "failed", error: contentText(part.content, 2000) ?? "Tool failed." };
              if (call.kind === "todo_write") {
                items[call.position] = item;
                delete timestamps[call.itemId];
                if (entry.timestamp) timestamps[item.id] = entry.timestamp;
              } else {
                emit(item);
              }
              return;
            }

            if (call.kind === "task_create") {
              const canonicalId = extractCreatedTaskId(contentText(part.content, 2048), blockToolUseResult);
              applyTaskCreate(state.tasks, call.parsed, canonicalId, blockToolUseResult);
              emit({ type: "todo", id: id("todo", index), items: serializeTrackedTasks(state.tasks) });
            } else if (call.kind === "task_update") {
              if (applyTaskUpdate(state.tasks, call.parsed, blockToolUseResult)) {
                emit({ type: "todo", id: id("todo", index), items: serializeTrackedTasks(state.tasks) });
              }
            }
            return;
          }

          const name = call?.name ?? "tool";
          const itemId = call ? items[call.position]!.id : id("tool-result", index);
          const callId = toolUseId ?? itemId;
          const detail = extractToolDetail(name, call?.input, part, toolUseResult);
          const base = {
            type: "tool_call" as const,
            id: itemId,
            callId,
            name: bounded(name, 256) ?? "tool",
            detail,
          };
          let item: ToolItem;
          if (toolUseResult?.interrupted === true) {
            item = { ...base, status: "canceled", error: null };
          } else if (part.is_error === true) {
            item = { ...base, status: "failed", error: contentText(part.content, 2000) ?? "Tool failed." };
          } else {
            item = { ...base, status: "completed", error: null };
          }

          if (call) items[call.position] = item;
          else emit(item);
        });
      }

      const interruptKind = classifyClaudeInterruptEntry(entry, {
        turnActive: state.turnActive,
        hasPendingTools: pending.size > 0,
        prevWasRejectedToolResult: state.lastEntryWasRejectedToolResult,
      });
      if (interruptKind !== null) {
        // Mark any still-running tool calls from the interrupted turn as canceled, and do not
        // emit the synthetic interrupt marker as a user prompt row.
        for (const call of pending.values()) {
          if (call.kind !== "tool_call") continue;
          const existing = items[call.position];
          if (existing && existing.type === "tool_call" && existing.status === "running") {
            items[call.position] = { ...existing, status: "canceled", error: null };
          }
        }
        pending.clear();
        state.turnActive = false;
        state.lastEntryWasRejectedToolResult = false;
        continue;
      }

      if (sawToolResult) {
        state.turnActive = true;
        state.lastEntryWasRejectedToolResult = isRejectedOrInterruptedToolResult(entry);
      }

      const text = extractUserPromptText(entry);
      if (text) {
        emitUser(id("user"), entry.id, text);
        state.turnActive = true;
        state.lastEntryWasRejectedToolResult = false;
      }
      continue;
    }

    if (entry.type === "assistant") {
      state.lastEntryWasRejectedToolResult = false;
      const message = record(entry.raw.message);
      const blocks = Array.isArray(message?.content) ? message.content : [];
      blocks.forEach((block, index) => {
        const part = record(block);
        if (!part) return;
        if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking) {
          emit({ type: "reasoning", id: id("reasoning", index), text: part.thinking });
          return;
        }
        if (part.type === "text" && typeof part.text === "string" && part.text) {
          emit({ type: "assistant_message", id: id("assistant", index), text: part.text });
          return;
        }
        if (part.type === "tool_use" && typeof part.id === "string" && part.id && typeof part.name === "string" && part.name) {
          const todoKind = classifyTodoTool(part.name);
          if (todoKind === "todo_write") {
            const parsed = parseTodoWriteInput(part.input);
            if (parsed !== null) {
              const itemId = id("todo", index);
              pending.set(part.id, { kind: "todo_write", position: items.length, itemId, name: part.name, input: part.input });
              emit({ type: "todo", id: itemId, items: parsed });
              return;
            }
          } else if (todoKind === "task_create") {
            const parsed = parseTaskCreateInput(part.input);
            if (parsed !== null) {
              pending.set(part.id, { kind: "task_create", name: part.name, input: part.input, parsed });
              return;
            }
          } else if (todoKind === "task_update") {
            const parsed = parseTaskUpdateInput(part.input);
            if (parsed !== null) {
              pending.set(part.id, { kind: "task_update", name: part.name, input: part.input, parsed });
              return;
            }
          } else if (todoKind === "task_list") {
            pending.set(part.id, { kind: "task_list", name: part.name, input: part.input });
            return;
          }

          const itemId = id("tool", index);
          pending.set(part.id, { kind: "tool_call", position: items.length, name: part.name, input: part.input });
          emit({
            type: "tool_call",
            id: itemId,
            callId: part.id,
            name: bounded(part.name, 256)!,
            detail: extractToolDetail(part.name, part.input),
            status: "running",
            error: null,
          });
        }
      });

      if (entry.raw.isApiErrorMessage === true || (typeof entry.raw.error === "string" && entry.raw.error.trim())) {
        state.turnActive = false;
        const messageText =
          apiErrorMessage(entry) ??
          contentText(message?.content, 2000) ??
          "Claude Code returned an error.";
        emit({ type: "error", id: id("error"), message: messageText });
      } else {
        const stopReason = string(message?.stop_reason);
        if (stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "max_tokens") {
          state.turnActive = pending.size > 0;
        } else {
          state.turnActive = true;
        }
      }
    }
  }
}

/**
 * Map a reconstructed active Claude Code branch into stable Paseo `ProviderTimelineItem`s.
 * - Pairs `tool_use` and `tool_result` blocks in place by `tool_use_id`.
 * - Handles Claude 2.1.x multi-line assistant messages (one JSONL line per content block).
 */
export function mapClaudeBranchToProviderItems(branch: readonly ClaudeEntry[], namespace: string) {
  const state = createClaudeTimelineState(namespace);
  foldClaudeTimeline(state, branch);
  return {
    items: state.items,
    timestamps: state.timestamps,
    ...(state.uncutUserText ? { uncutUserText: state.uncutUserText } : {}),
  };
}
