import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { ParentSubagentSpawn, SubagentTerminalStatus } from "../subagent-types.js";
import { sanitizeAgySessionId } from "./paths.js";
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
const MAX_SEARCH_WEB_RESULTS = 50;
const WEB_RESULT_TITLE_LIMIT = 512;
const AGY_TODO_TOOL_NAME = "update_steps";

const AGY_SEARCH_ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const AGY_SEARCH_SUMMARY_HEADER_RE = /^The search for .+ returned the following summary:\s*$/;
const AGY_SEARCH_SOURCE_LINE_RE = /^\[\d+\]\s+\[([^\]]*)\]\((\S+)\)\s*$/;
const AGY_SEARCH_NOTE_FOOTER_RE = /^Note:\s+Source URLs\b/i;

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

function boundedTrimmed(value: unknown, limit = OUTPUT_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

function parseAgyWebSearchOutput(output: string): {
  content?: string;
  webResults?: Array<{ title: string; url: string }>;
  durationMs?: number;
} {
  const lines = output.split(/\r?\n/);
  let start = 0;

  let createdMs: number | undefined;
  let completedMs: number | undefined;

  if (start < lines.length && lines[start]!.startsWith("Created At:")) {
    const raw = lines[start]!.slice("Created At:".length).trim();
    if (AGY_SEARCH_ISO_RE.test(raw)) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) createdMs = parsed;
    }
    start++;
  }
  if (start < lines.length && lines[start]!.startsWith("Completed At:")) {
    const raw = lines[start]!.slice("Completed At:".length).trim();
    if (AGY_SEARCH_ISO_RE.test(raw)) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) completedMs = parsed;
    }
    start++;
  }
  if (start < lines.length && AGY_SEARCH_SUMMARY_HEADER_RE.test(lines[start]!)) {
    start++;
  }

  let durationMs: number | undefined;
  if (createdMs !== undefined && completedMs !== undefined && completedMs >= createdMs) {
    const delta = Math.round(completedMs - createdMs);
    if (Number.isFinite(delta) && delta >= 0) durationMs = delta;
  }

  let end = lines.length;
  while (end > start && lines[end - 1]!.trim().length === 0) end--;

  let noteEnd = end;
  if (noteEnd > start && AGY_SEARCH_NOTE_FOOTER_RE.test(lines[noteEnd - 1]!.trim())) {
    noteEnd--;
    while (noteEnd > start && lines[noteEnd - 1]!.trim().length === 0) noteEnd--;
  }

  let sourcesIdx = -1;
  for (let i = noteEnd - 1; i >= start; i--) {
    if (lines[i]!.trim() === "Sources:") {
      sourcesIdx = i;
      break;
    }
  }

  let webResults: Array<{ title: string; url: string }> | undefined;
  if (sourcesIdx !== -1) {
    const candidateLines = lines
      .slice(sourcesIdx + 1, noteEnd)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (candidateLines.length > 0 && candidateLines.every((line) => AGY_SEARCH_SOURCE_LINE_RE.test(line))) {
      end = sourcesIdx;
      const seenUrls = new Set<string>();
      const parsedResults: Array<{ title: string; url: string }> = [];
      for (const line of candidateLines) {
        if (parsedResults.length >= MAX_SEARCH_WEB_RESULTS) break;
        const match = AGY_SEARCH_SOURCE_LINE_RE.exec(line);
        if (!match) continue;
        const rawTitle = match[1]!.trim();
        const rawUrl = match[2]!.trim();
        if (!/^https?:\/\//i.test(rawUrl)) continue;
        const url = bounded(rawUrl, PATH_LIMIT);
        if (!url || seenUrls.has(url)) continue;
        seenUrls.add(url);
        const title = bounded(rawTitle || url, WEB_RESULT_TITLE_LIMIT) ?? url;
        parsedResults.push({ title, url });
      }
      if (parsedResults.length > 0) webResults = parsedResults;
    }
  }

  const body = lines.slice(start, end).join("\n").trim();
  const content = body.length > 0 ? bounded(body, OUTPUT_LIMIT) : undefined;

  return {
    ...(content !== undefined ? { content } : {}),
    ...(webResults !== undefined ? { webResults } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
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
  status?: ToolItem["status"],
): ProviderToolCallDetail {
  const boundedOutput = bounded(output, OUTPUT_LIMIT);

  switch (name) {
    case "search_web": {
      const query = boundedTrimmed(args.query, OUTPUT_LIMIT);
      if (query === undefined) break;
      const domain = boundedTrimmed(args.domain, PATH_LIMIT);
      const annotations = domain ? [domain] : undefined;
      const shouldParseOutput =
        output !== undefined && (status === undefined || status === "completed");
      const parsed = shouldParseOutput ? parseAgyWebSearchOutput(output) : {};
      return {
        type: "search",
        toolName: "web_search",
        query,
        ...(annotations ? { annotations } : {}),
        ...parsed,
      };
    }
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
    case "invoke_subagent": {
      const subAgentType = boundedTrimmed(args.TypeName ?? args.typeName ?? args.Role ?? args.role, 256);
      const description = boundedTrimmed(args.Role ?? args.role ?? args.Prompt ?? args.prompt, 2048);
      return {
        type: "sub_agent",
        ...(subAgentType ? { subAgentType } : {}),
        ...(description ? { description } : {}),
        log: boundedOutput ?? "",
      };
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
const CREATED_SUBAGENT_MARKER = "Created the following subagent:";

export interface AgyParentSubagentSpawn extends ParentSubagentSpawn {
  readonly genericStepIndex: number;
}

interface MutableAgySubagentSpawn {
  readonly toolCallId: string;
  readonly timelineItemId: string;
  readonly linkedChildId: string;
  readonly genericStepIndex: number;
  readonly title?: string;
  readonly description?: string;
  parentOutcome: SubagentTerminalStatus | null;
  parentOutcomeAt?: string;
}

/** Extract sanitized `conversationId` from an `invoke_subagent` `GENERIC` result (never trusts `logAbsoluteUri`). */
export function parseCreatedAgySubagentId(content: string | undefined): string | null {
  if (!content) return null;
  const idx = content.indexOf(CREATED_SUBAGENT_MARKER);
  if (idx === -1) return null;
  const start = content.indexOf("{", idx + CREATED_SUBAGENT_MARKER.length);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < content.length; i++) {
    const ch = content[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end === -1) return null;
  try {
    const parsed = asRecord(JSON.parse(content.slice(start, end + 1)));
    const rawId = asNonEmptyString(parsed?.conversationId ?? parsed?.conversation_id);
    return rawId ? sanitizeAgySessionId(rawId) : null;
  } catch {
    return null;
  }
}

function applyManageSubagentsResult(
  spawns: Map<string, MutableAgySubagentSpawn>,
  args: Record<string, unknown>,
  createdAt?: string,
): void {
  const rawAction = asNonEmptyString(args.Action ?? args.action)?.trim().toLowerCase();
  if (rawAction === "kill_all") {
    for (const spawn of spawns.values()) {
      if (spawn.parentOutcome === null) {
        spawn.parentOutcome = "canceled";
        if (createdAt) spawn.parentOutcomeAt = createdAt;
      }
    }
    return;
  }
  if (rawAction === "kill") {
    const ids: string[] = [];
    for (const key of ["ConversationId", "conversationId", "SubagentId", "subagentId", "TargetId", "targetId", "Id", "id"]) {
      const val = asNonEmptyString(args[key]);
      if (val) ids.push(val.trim());
    }
    for (const key of ["ConversationIds", "conversationIds", "SubagentIds", "subagentIds", "Ids", "ids"]) {
      const arr = args[key];
      if (Array.isArray(arr)) {
        for (const el of arr) {
          const val = asNonEmptyString(el);
          if (val) ids.push(val.trim());
        }
      }
    }
    for (const id of ids) {
      const hit = spawns.get(id);
      if (hit) {
        hit.parentOutcome = "canceled";
        if (createdAt) hit.parentOutcomeAt = createdAt;
      }
    }
  }
}

export function serializeAgySubagentSpawns(
  spawns: ReadonlyMap<string, MutableAgySubagentSpawn>,
): AgyParentSubagentSpawn[] | undefined {
  if (spawns.size === 0) return undefined;
  return [...spawns.values()].map((s) => ({
    toolCallId: s.toolCallId,
    timelineItemId: s.timelineItemId,
    linkedChildId: s.linkedChildId,
    genericStepIndex: s.genericStepIndex,
    ...(s.title ? { title: s.title } : {}),
    ...(s.description ? { description: s.description } : {}),
    // Empirically verified: Escape in agy interrupts the parent WITHOUT stopping running sub-agents.
    cancelledWithParentTurn: false,
    parentOutcome: s.parentOutcome,
    ...(s.parentOutcomeAt ? { parentOutcomeAt: s.parentOutcomeAt } : {}),
  }));
}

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
  readonly subagentSpawns: Map<string, MutableAgySubagentSpawn>;
  readonly stepOccurrences: Map<number, number>;
}

export function createAgyTimelineState(namespace: string): AgyTimelineState {
  return {
    namespace,
    items: [],
    timestamps: {},
    pendingQueue: new PendingAgyToolQueue<PendingAgyTool>(),
    backgroundTasks: new Map<string, PendingAgyToolCall>(),
    subagentSpawns: new Map(),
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
        detail: mapAgyToolDetail(tracked.call.name, tracked.call.args, entry.output, entry.outcome),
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
          const status: ToolItem["status"] = plannerCanceled ? "canceled" : plannerFailed ? "failed" : "running";
          const base = {
            type: "tool_call" as const,
            id: itemId,
            callId: itemId,
            name: bounded(call.name, 256) ?? "tool",
            detail: mapAgyToolDetail(call.name, call.args, undefined, status),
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
                detail: mapAgyToolDetail(pending.call.name, pending.call.args, entry.content, "failed"),
                status: "failed",
                error: errorText,
              });
            }
            break;
          }
          const metadata = mapAgyToolMetadata(pending.call);
          const status: ToolItem["status"] = isCanceled
            ? "canceled"
            : isFailed
              ? "failed"
              : isRunning
                ? "running"
                : "completed";
          const base = {
            type: "tool_call" as const,
            id: pending.itemId,
            callId: pending.itemId,
            name: bounded(pending.call.name, 256) ?? "tool",
            detail: mapAgyToolDetail(pending.call.name, pending.call.args, entry.content, status),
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
          } else if (!isFailed && !isCanceled) {
            if (pending.call.name === "invoke_subagent") {
              const childId = parseCreatedAgySubagentId(entry.content);
              if (childId && !state.subagentSpawns.has(childId)) {
                const title = boundedTrimmed(pending.call.args.TypeName ?? pending.call.args.typeName ?? pending.call.args.Role ?? pending.call.args.role, 256);
                const description = boundedTrimmed(pending.call.args.Role ?? pending.call.args.role ?? pending.call.args.Prompt ?? pending.call.args.prompt, 2048);
                state.subagentSpawns.set(childId, {
                  toolCallId: pending.itemId,
                  timelineItemId: pending.itemId,
                  linkedChildId: childId,
                  genericStepIndex: entry.stepIndex,
                  ...(title ? { title } : {}),
                  ...(description ? { description } : {}),
                  parentOutcome: null,
                });
              }
            } else if (pending.call.name === "manage_subagents") {
              applyManageSubagentsResult(state.subagentSpawns, pending.call.args, entry.createdAt);
            }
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
