import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { record, string, type Row } from "./transcript.js";

export type TodoTimelineItem = Extract<ProviderTimelineItem, { type: "todo" }>;
export type TodoEntry = TodoTimelineItem["items"][number];
export type TodoStatus = "pending" | "in_progress" | "completed";
export type TodoToolKind = "todo_write" | "task_create" | "task_update" | "task_list";

export interface TrackedClaudeTask {
  readonly id: string;
  readonly text: string;
  readonly status: TodoStatus;
  readonly activeForm?: string;
}

export interface ClaudeTaskTracker {
  tasks: TrackedClaudeTask[];
  nextTaskSeq: number;
}

export interface ParsedTaskCreate {
  readonly text: string;
  readonly activeForm?: string;
}

export interface ParsedTaskUpdate {
  readonly taskId: string;
  readonly status?: TodoStatus | "deleted";
  readonly text?: string;
  /** `undefined` = unchanged, `null` = explicitly cleared, non-empty string = updated. */
  readonly activeForm?: string | null;
}

const TODO_TEXT_LIMIT = 2048;
const TODO_ACTIVE_FORM_LIMIT = 512;
const TODO_ID_LIMIT = 256;
const MAX_TODO_ITEMS = 200;

function boundedTrimmed(value: unknown, limit: number): string | undefined {
  const text = string(value)?.trim();
  if (!text) return undefined;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function taskIdValue(value: unknown): string | undefined {
  if (typeof value === "string") return boundedTrimmed(value, TODO_ID_LIMIT);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function normalizeTodoStatus(value: unknown): TodoStatus | undefined {
  return value === "pending" || value === "in_progress" || value === "completed" ? value : undefined;
}

function syncNextTaskSeq(tracker: ClaudeTaskTracker, taskId: string): void {
  if (!/^\d+$/.test(taskId)) return;
  const numeric = Number(taskId);
  if (Number.isSafeInteger(numeric) && numeric >= tracker.nextTaskSeq) {
    tracker.nextTaskSeq = numeric + 1;
  }
}

function allocateTaskId(tracker: ClaudeTaskTracker): string {
  const used = new Set(tracker.tasks.map((task) => task.id));
  while (used.has(String(tracker.nextTaskSeq))) {
    tracker.nextTaskSeq++;
  }
  const id = String(tracker.nextTaskSeq);
  tracker.nextTaskSeq++;
  return id;
}

export function createClaudeTaskTracker(): ClaudeTaskTracker {
  return {
    tasks: [],
    nextTaskSeq: 1,
  };
}

export function classifyTodoTool(name: string): TodoToolKind | null {
  switch (name.trim().replace(/[.\s-]+/g, "_").toLowerCase()) {
    case "todowrite":
    case "todo_write":
      return "todo_write";
    case "taskcreate":
    case "task_create":
      return "task_create";
    case "taskupdate":
    case "task_update":
      return "task_update";
    case "tasklist":
    case "task_list":
      return "task_list";
    default:
      return null;
  }
}

/**
 * Parse Claude Code's `TodoWrite` tool input (`{ todos: [...] }`) into Paseo `todo` entries.
 * Returns `null` when input is malformed so callers fall back to a regular `tool_call`.
 * An explicit empty `todos: []` returns `[]` so clearing the task list clears Paseo's composer pill.
 */
export function parseTodoWriteInput(input: unknown): TodoEntry[] | null {
  const args = record(input);
  if (!args || !Array.isArray(args.todos)) return null;
  if (args.todos.length === 0) return [];

  const items: TodoEntry[] = [];
  for (const rawEntry of args.todos) {
    if (items.length >= MAX_TODO_ITEMS) break;
    const entry = record(rawEntry);
    if (!entry) continue;
    const text = boundedTrimmed(entry.content ?? entry.text, TODO_TEXT_LIMIT);
    if (!text) continue;
    const status = normalizeTodoStatus(entry.status) ?? (entry.completed === true ? "completed" : "pending");
    const id = taskIdValue(entry.id);
    const activeForm = boundedTrimmed(entry.activeForm, TODO_ACTIVE_FORM_LIMIT);
    items.push({
      ...(id ? { id } : {}),
      text,
      completed: status === "completed",
      status,
      ...(activeForm ? { activeForm } : {}),
    });
  }

  return items.length > 0 ? items : null;
}

export function parseTaskCreateInput(input: unknown): ParsedTaskCreate | null {
  const args = record(input);
  if (!args) return null;
  const text = boundedTrimmed(args.subject ?? args.content, TODO_TEXT_LIMIT);
  if (!text) return null;
  const activeForm = boundedTrimmed(args.activeForm, TODO_ACTIVE_FORM_LIMIT);
  return {
    text,
    ...(activeForm ? { activeForm } : {}),
  };
}

export function parseTaskUpdateInput(input: unknown): ParsedTaskUpdate | null {
  const args = record(input);
  if (!args) return null;
  const taskId = taskIdValue(args.taskId ?? args.id);
  if (!taskId) return null;

  const rawStatus = args.status;
  const status = rawStatus === "deleted" ? "deleted" : normalizeTodoStatus(rawStatus);
  const text = boundedTrimmed(args.subject ?? args.content, TODO_TEXT_LIMIT);

  let activeForm: string | null | undefined;
  if ("activeForm" in args) {
    if (args.activeForm === null) {
      activeForm = null;
    } else if (typeof args.activeForm === "string") {
      activeForm = boundedTrimmed(args.activeForm, TODO_ACTIVE_FORM_LIMIT) ?? null;
    }
  }

  return {
    taskId,
    ...(status !== undefined ? { status } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(activeForm !== undefined ? { activeForm } : {}),
  };
}

function extractTaskIdFromResultText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = record(JSON.parse(trimmed));
      const jsonId = taskIdValue(record(parsed?.task)?.id ?? parsed?.taskId ?? parsed?.id);
      if (jsonId) return jsonId;
    } catch {
      // Fall through to plain-text patterns.
    }
  }

  const hashMatch = /^\s*Task\s+#([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\b/i.exec(trimmed)
    ?? /\bTask\s+#([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\b/i.exec(trimmed);
  if (hashMatch?.[1]) return taskIdValue(hashMatch[1]);

  const plainMatch = /^\s*Task\s+([0-9]+)\s+created\b/i.exec(trimmed)
    ?? /\bTask\s+([0-9]+)\s+created\b/i.exec(trimmed);
  if (plainMatch?.[1]) return taskIdValue(plainMatch[1]);

  return undefined;
}

/**
 * Extract the canonical task ID assigned by Claude Code's `TaskCreate` result.
 * Checks structured `toolUseResult` first, then `tool_result` content text/JSON.
 */
export function extractCreatedTaskId(
  resultText: string | undefined,
  toolUseResult: Row | undefined,
): string | undefined {
  const fromStructured = taskIdValue(
    record(toolUseResult?.task)?.id ?? toolUseResult?.taskId ?? toolUseResult?.id,
  );
  if (fromStructured) return fromStructured;
  return resultText ? extractTaskIdFromResultText(resultText) : undefined;
}

export function applyTaskCreate(
  tracker: ClaudeTaskTracker,
  parsed: ParsedTaskCreate,
  canonicalId: string | undefined,
  toolUseResult: Row | undefined,
): void {
  const taskId = canonicalId ?? allocateTaskId(tracker);
  syncNextTaskSeq(tracker, taskId);

  const resultTask = record(toolUseResult?.task);
  const status = normalizeTodoStatus(resultTask?.status) ?? "pending";
  const next: TrackedClaudeTask = {
    id: taskId,
    text: parsed.text,
    status,
    ...(parsed.activeForm ? { activeForm: parsed.activeForm } : {}),
  };

  const existingIdx = tracker.tasks.findIndex((task) => task.id === taskId);
  if (existingIdx !== -1) {
    tracker.tasks[existingIdx] = next;
  } else {
    tracker.tasks.push(next);
  }
}

/**
 * Apply a `TaskUpdate` to the tracked task list. Returns `true` when the visible
 * Paseo `todo` items changed (including becoming empty after deleting the last task).
 */
export function applyTaskUpdate(
  tracker: ClaudeTaskTracker,
  parsed: ParsedTaskUpdate,
  toolUseResult: Row | undefined,
): boolean {
  const existingIdx = tracker.tasks.findIndex((task) => task.id === parsed.taskId);

  if (parsed.status === "deleted") {
    if (existingIdx === -1) return false;
    tracker.tasks.splice(existingIdx, 1);
    return true;
  }

  if (existingIdx !== -1) {
    const existing = tracker.tasks[existingIdx]!;
    const nextText = parsed.text ?? existing.text;
    const nextStatus = parsed.status ?? existing.status;
    const nextActiveForm = parsed.activeForm === null ? undefined : (parsed.activeForm ?? existing.activeForm);
    if (
      nextText === existing.text &&
      nextStatus === existing.status &&
      nextActiveForm === existing.activeForm
    ) {
      return false;
    }
    tracker.tasks[existingIdx] = {
      id: existing.id,
      text: nextText,
      status: nextStatus,
      ...(nextActiveForm ? { activeForm: nextActiveForm } : {}),
    };
    return true;
  }

  // Task was created before our active branch (e.g. compaction): hydrate if subject is available.
  const resultTask = record(toolUseResult?.task);
  const hydratedText = parsed.text ?? boundedTrimmed(resultTask?.subject ?? resultTask?.content, TODO_TEXT_LIMIT);
  if (!hydratedText) return false;

  const hydratedStatus = parsed.status ?? normalizeTodoStatus(resultTask?.status) ?? "pending";
  const hydratedActiveForm =
    parsed.activeForm === null
      ? undefined
      : (parsed.activeForm ?? boundedTrimmed(resultTask?.activeForm, TODO_ACTIVE_FORM_LIMIT));

  syncNextTaskSeq(tracker, parsed.taskId);
  tracker.tasks.push({
    id: parsed.taskId,
    text: hydratedText,
    status: hydratedStatus,
    ...(hydratedActiveForm ? { activeForm: hydratedActiveForm } : {}),
  });
  return true;
}

export function serializeTrackedTasks(tracker: ClaudeTaskTracker): TodoEntry[] {
  const slice = tracker.tasks.length > MAX_TODO_ITEMS ? tracker.tasks.slice(-MAX_TODO_ITEMS) : tracker.tasks;
  return slice.map((task) => ({
    id: task.id,
    text: task.text,
    completed: task.status === "completed",
    status: task.status,
    ...(task.activeForm ? { activeForm: task.activeForm } : {}),
  }));
}
