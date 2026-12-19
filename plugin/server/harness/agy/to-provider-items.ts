import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import {
  asCount,
  asNonEmptyString,
  asRecord,
  formatAgyStepId,
  isAgyCanceledStatus,
  nextAgyStepOccurrence,
  PendingAgyToolQueue,
  type AgyEntry,
  type AgyToolCall,
} from "./transcript.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type TodoItem = Extract<ProviderTimelineItem, { type: "todo" }>;
type TodoEntry = TodoItem["items"][number];
type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

const TEXT_LIMIT = 32_768;
const OUTPUT_LIMIT = 8_192;
const ERROR_LIMIT = 2_000;
const PATH_LIMIT = 2_048;
const TOOL_SUMMARY_LIMIT = 160;
const TODO_TEXT_LIMIT = 512;
const AGY_TODO_TOOL_NAME = "update_steps";

function parseAgyTodoSteps(rawSteps: unknown): TodoEntry[] | null {
  let rawList: readonly unknown[];
  if (Array.isArray(rawSteps)) {
    rawList = rawSteps;
  } else if (typeof rawSteps === "string") {
    const trimmed = rawSteps.trim();
    if (!trimmed) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    rawList = parsed;
  } else {
    return null;
  }

  const items: TodoEntry[] = [];
  for (let index = 0; index < rawList.length; index++) {
    const step = asRecord(rawList[index]);
    if (!step) continue;
    const rawTitle = asNonEmptyString(step.title)?.replace(/\s+/g, " ").trim();
    if (!rawTitle) continue;

    const rawStatus = typeof step.status === "string" ? step.status.trim().toLowerCase() : "";
    let status: "pending" | "in_progress" | "completed";
    let completed: boolean;
    let suffix = "";
    switch (rawStatus) {
      case "done":
      case "completed":
        status = "completed";
        completed = true;
        break;
      case "in_progress":
        status = "in_progress";
        completed = false;
        break;
      case "skipped":
        status = "completed";
        completed = true;
        suffix = /\(skipped\)$/i.test(rawTitle) ? "" : " (skipped)";
        break;
      case "failed":
        status = "pending";
        completed = false;
        suffix = /\(failed\)$/i.test(rawTitle) ? "" : " (failed)";
        break;
      default:
        status = "pending";
        completed = false;
        break;
    }

    const maxTitleLen = TODO_TEXT_LIMIT - suffix.length;
    const title = rawTitle.length > maxTitleLen ? `${rawTitle.slice(0, maxTitleLen - 1)}…` : rawTitle;
    items.push({
      id: String(index),
      text: `${title}${suffix}`,
      status,
      completed,
    });
  }

  return items.length > 0 ? items : null;
}

function mapAgyToolMetadata(call: AgyToolCall): Record<string, string> | undefined {
  if (call.name !== "run_command") return undefined;
  const toolSummary = bounded(call.args.toolSummary, TOOL_SUMMARY_LIMIT);
  return toolSummary ? { toolSummary } : undefined;
}

function bounded(value: unknown, limit = OUTPUT_LIMIT): string | undefined {
  const text = asNonEmptyString(value);
  return text && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function genericInput(args: Record<string, unknown>): Json {
  const preview: Record<string, Json> = Object.create(null);
  let inspected = 0;
  for (const key in args) {
    if (++inspected > 16) break;
    if (/signature|deferred|base64|image|data|attachment|opaque|token|secret|password/i.test(key)) continue;
    const value = args[key];
    if (typeof value === "string") preview[key.slice(0, 80)] = bounded(value, 256) ?? "";
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      preview[key.slice(0, 80)] = value;
    }
  }
  return preview;
}

function extractEditFields(args: Record<string, unknown>): { oldString?: string; newString?: string } {
  const directOld = bounded(args.Target ?? args.TargetContent);
  const directNew = bounded(args.Replacement ?? args.ReplacementContent);
  if (directOld !== undefined || directNew !== undefined) {
    return { oldString: directOld, newString: directNew };
  }
  const edits = Array.isArray(args.Edits) ? args.Edits : Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : undefined;
  if (edits && edits.length === 1) {
    const single = asRecord(edits[0]);
    if (single) {
      return {
        oldString: bounded(single.Target ?? single.TargetContent),
        newString: bounded(single.Replacement ?? single.ReplacementContent),
      };
    }
  }
  return {};
}

export function mapAgyToolDetail(
  name: string,
  args: Record<string, unknown>,
  output?: string,
): ProviderToolCallDetail {
  const boundedOutput = bounded(output, OUTPUT_LIMIT);

  switch (name) {
    case "run_command": {
      const command = bounded(args.CommandLine, OUTPUT_LIMIT);
      if (command !== undefined) {
        const cwd = bounded(args.Cwd, PATH_LIMIT);
        return {
          type: "shell",
          command,
          ...(cwd ? { cwd } : {}),
          ...(boundedOutput !== undefined ? { output: boundedOutput } : {}),
        };
      }
      break;
    }
    case "read_file":
    case "view_file": {
      const filePath = bounded(args.Path ?? args.AbsolutePath, PATH_LIMIT);
      if (filePath) {
        const startLine = asCount(args.StartLine);
        const endLine = asCount(args.EndLine);
        const limit =
          startLine !== undefined && endLine !== undefined && endLine >= startLine
            ? endLine - startLine + 1
            : endLine;
        return {
          type: "read",
          filePath,
          ...(boundedOutput !== undefined ? { content: boundedOutput } : {}),
          ...(startLine !== undefined ? { offset: startLine } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
      }
      break;
    }
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const filePath = bounded(args.Path ?? args.TargetFile, PATH_LIMIT);
      if (filePath) {
        const { oldString, newString } = extractEditFields(args);
        return {
          type: "edit",
          filePath,
          ...(oldString !== undefined ? { oldString } : {}),
          ...(newString !== undefined ? { newString } : {}),
        };
      }
      break;
    }
    case "write_file":
    case "write_to_file": {
      const filePath = bounded(args.Path ?? args.TargetFile, PATH_LIMIT);
      if (filePath) {
        const content = bounded(args.Content ?? args.CodeContent, OUTPUT_LIMIT);
        return {
          type: "write",
          filePath,
          ...(content !== undefined ? { content } : {}),
        };
      }
      break;
    }
  }

  return {
    type: "unknown",
    input: genericInput(args),
    output: boundedOutput ?? null,
  };
}

const USER_REQUEST_TAG = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;
const STRIPPED_USER_ENVELOPE = /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/g;
const BACKGROUND_TASK_ID_RE = /^Tool is running as a background task with task id:\s*(\S+)/m;

function extractBackgroundTaskId(content: string | undefined): string | undefined {
  if (!content) return undefined;
  const match = BACKGROUND_TASK_ID_RE.exec(content);
  return match?.[1]?.trim() || undefined;
}

/**
 * Strip Antigravity's internal `<USER_REQUEST>`, `<ADDITIONAL_METADATA>`, and `<USER_SETTINGS_CHANGE>`
 * XML wrappers from `USER_INPUT.content` so chat timelines show only the user's actual prompt text.
 */
export function cleanAgyUserContent(content: string): string {
  const requests = [...content.matchAll(USER_REQUEST_TAG)];
  if (requests.length > 0) {
    return requests
      .map((match) => (match[1] ?? "").trim())
      .filter((part) => part.length > 0)
      .join("\n\n");
  }
  return content.replace(STRIPPED_USER_ENVELOPE, "").trim();
}

interface PendingAgyToolCall {
  kind: "tool";
  position: number;
  itemId: string;
  call: AgyToolCall;
}

interface PendingAgyTodoCall {
  kind: "todo";
  itemId: string;
  call: AgyToolCall;
}

type PendingAgyTool = PendingAgyToolCall | PendingAgyTodoCall;

export interface AgyTimelineState {
  readonly namespace: string;
  items: ProviderTimelineItem[];
  timestamps: Record<string, string>;
  readonly pendingQueue: PendingAgyToolQueue<PendingAgyTool>;
  readonly backgroundTasks: Map<string, PendingAgyToolCall>;
  readonly stepOccurrences: Map<number, number>;
}

export function createAgyTimelineState(namespace: string): AgyTimelineState {
  return {
    namespace,
    items: [],
    timestamps: {},
    pendingQueue: new PendingAgyToolQueue<PendingAgyTool>(),
    backgroundTasks: new Map<string, PendingAgyToolCall>(),
    stepOccurrences: new Map(),
  };
}

export function foldAgyTimeline(state: AgyTimelineState, entries: readonly AgyEntry[]): void {
  const { namespace, items, timestamps, pendingQueue, backgroundTasks } = state;
  for (const entry of entries) {
    if (entry.type === "BACKGROUND_TASK_RESULT") {
      const tracked = backgroundTasks.get(entry.taskId);
      if (!tracked) continue;
      backgroundTasks.delete(entry.taskId);
      const metadata = mapAgyToolMetadata(tracked.call);
      const base = {
        type: "tool_call" as const,
        id: tracked.itemId,
        callId: tracked.itemId,
        name: bounded(tracked.call.name, 256) ?? "tool",
        detail: mapAgyToolDetail(tracked.call.name, tracked.call.args, entry.output),
        ...(metadata ? { metadata } : {}),
      };
      const updated: ToolItem =
        entry.outcome === "failed"
          ? {
              ...base,
              status: "failed",
              error: bounded(entry.error ?? entry.output, ERROR_LIMIT) ?? "Tool failed.",
            }
          : entry.outcome === "canceled"
            ? { ...base, status: "canceled", error: null }
            : { ...base, status: "completed", error: null };
      items[tracked.position] = updated;
      continue;
    }

    const occurrence = nextAgyStepOccurrence(state.stepOccurrences, entry.stepIndex);
    const stepId = formatAgyStepId(entry.stepIndex, occurrence);
    const idSuffix = occurrence === 0 ? "" : `#${occurrence}`;
    const id = (kind: string, index?: number) =>
      index === undefined
        ? `${namespace}:${JSON.stringify([entry.stepIndex, kind])}${idSuffix}`
        : `${namespace}:${JSON.stringify([entry.stepIndex, kind, index])}${idSuffix}`;

    const emit = (item: ProviderTimelineItem) => {
      if (entry.createdAt) timestamps[item.id] = entry.createdAt;
      items.push(item);
    };

    switch (entry.type) {
      case "USER_INPUT": {
        pendingQueue.clear();
        const cleaned = cleanAgyUserContent(entry.content);
        const mediaFallback =
          !cleaned && entry.media?.length
            ? entry.media.length === 1
              ? "[Attached image]"
              : `[Attached ${entry.media.length} images]`
            : undefined;
        const text = bounded(cleaned || mediaFallback, TEXT_LIMIT);
        if (text) {
          emit({
            type: "user_message",
            id: id("user"),
            messageId: stepId,
            text,
          });
        }
        break;
      }
      case "PLANNER_RESPONSE": {
        if (entry.thinking) {
          const text = bounded(entry.thinking, TEXT_LIMIT);
          if (text) emit({ type: "reasoning", id: id("thinking"), text });
        }
        if (entry.content) {
          const text = bounded(entry.content, TEXT_LIMIT);
          if (text) {
            emit({
              type: "assistant_message",
              id: id("text"),
              messageId: stepId,
              text,
            });
          }
        }
        const plannerCanceled = isAgyCanceledStatus(entry.status);
        const plannerFailed = !plannerCanceled && (entry.status === "ERROR" || Boolean(entry.error));
        const plannerErrorText = plannerFailed ? (bounded(entry.error, ERROR_LIMIT) ?? "Tool failed.") : null;
        entry.toolCalls.forEach((call, idx) => {
          if (call.name === AGY_TODO_TOOL_NAME) {
            if (plannerCanceled || plannerFailed) return;
            const itemId = id("todo", idx);
            pendingQueue.push({ kind: "todo", itemId, call }, call.id);
            const todoItems = parseAgyTodoSteps(call.args.steps);
            if (todoItems) {
              emit({ type: "todo", id: itemId, items: todoItems });
            }
            return;
          }
          const itemId = id("tool", idx);
          const position = items.length;
          const metadata = mapAgyToolMetadata(call);
          const base = {
            type: "tool_call" as const,
            id: itemId,
            callId: itemId,
            name: bounded(call.name, 256) ?? "tool",
            detail: mapAgyToolDetail(call.name, call.args),
            ...(metadata ? { metadata } : {}),
          };
          if (plannerCanceled) {
            emit({ ...base, status: "canceled", error: null });
          } else if (plannerFailed) {
            emit({ ...base, status: "failed", error: plannerErrorText });
          } else {
            pendingQueue.push({ kind: "tool", position, itemId, call }, call.id);
            emit({ ...base, status: "running", error: null });
          }
        });
        if (entry.error) {
          const message = bounded(entry.error, ERROR_LIMIT);
          if (message) emit({ type: "error", id: id("error"), message });
        }
        break;
      }
      case "GENERIC": {
        const pending = pendingQueue.take(entry.toolCallId);
        const isCanceled = isAgyCanceledStatus(entry.status);
        const isFailed = !isCanceled && (entry.status === "ERROR" || entry.status === "INVALID" || Boolean(entry.error));
        const isRunning = !isCanceled && !isFailed && entry.status === "RUNNING";
        const errorText = isFailed ? (bounded(entry.error ?? entry.content, ERROR_LIMIT) ?? "Tool failed.") : null;

        if (pending) {
          if (pending.kind === "todo") {
            if (isFailed) {
              const itemId = id("tool-result");
              emit({
                type: "tool_call",
                id: itemId,
                callId: itemId,
                name: bounded(pending.call.name, 256) ?? AGY_TODO_TOOL_NAME,
                detail: mapAgyToolDetail(pending.call.name, pending.call.args, entry.content),
                status: "failed",
                error: errorText,
              });
            }
            break;
          }
          const metadata = mapAgyToolMetadata(pending.call);
          const base = {
            type: "tool_call" as const,
            id: pending.itemId,
            callId: pending.itemId,
            name: bounded(pending.call.name, 256) ?? "tool",
            detail: mapAgyToolDetail(pending.call.name, pending.call.args, entry.content),
            ...(metadata ? { metadata } : {}),
          };
          const updated: ToolItem = isCanceled
            ? { ...base, status: "canceled", error: null }
            : isFailed
              ? { ...base, status: "failed", error: errorText }
              : isRunning
                ? { ...base, status: "running", error: null }
                : { ...base, status: "completed", error: null };
          items[pending.position] = updated;
          if (isRunning) {
            const taskId = extractBackgroundTaskId(entry.content);
            if (taskId) backgroundTasks.set(taskId, pending);
          }
        } else {
          // Orphan GENERIC result (e.g. truncated head): preserve defensively without crashing.
          const itemId = id("tool-result");
          const position = items.length;
          const base = {
            type: "tool_call" as const,
            id: itemId,
            callId: itemId,
            name: "tool",
            detail: { type: "unknown" as const, input: null, output: bounded(entry.content, OUTPUT_LIMIT) ?? null },
          };
          const item: ToolItem = isCanceled
            ? { ...base, status: "canceled", error: null }
            : isFailed
              ? { ...base, status: "failed", error: errorText }
              : isRunning
                ? { ...base, status: "running", error: null }
                : { ...base, status: "completed", error: null };
          emit(item);
          if (isRunning) {
            const taskId = extractBackgroundTaskId(entry.content);
            if (taskId) backgroundTasks.set(taskId, { kind: "tool", position, itemId, call: { name: "tool", args: {} } });
          }
        }
        break;
      }
      case "ERROR_MESSAGE": {
        pendingQueue.clear();
        const message = bounded(entry.error, ERROR_LIMIT);
        if (message) emit({ type: "error", id: id("error"), message });
        break;
      }
    }
  }
}

/**
 * Convert parsed Antigravity entries into Paseo `ProviderTimelineItem`s.
 *
 * Pairing rule:
 * `PLANNER_RESPONSE` emits `N` `tool_calls` and subsequent `GENERIC` entries carry their execution
 * results (with intervening `SYSTEM_MESSAGE` entries already filtered out by `parseAgyEntries`).
 * Results are matched to pending tool calls by tool call ID when present, falling back to FIFO
 * order when IDs are absent on either side.
 */
export function mapAgyEntriesToProviderItems(
  entries: readonly AgyEntry[],
  namespace: string,
): { items: ProviderTimelineItem[]; timestamps: Record<string, string> } {
  const state = createAgyTimelineState(namespace);
  foldAgyTimeline(state, entries);
  return { items: state.items, timestamps: state.timestamps };
}
