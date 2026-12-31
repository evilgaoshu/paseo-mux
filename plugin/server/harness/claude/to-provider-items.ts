import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { goalRowItem, type GoalState } from "../goal-types.js";
import { foldClaudeGoal, foldClaudeGoalPause, resumeClaudeGoal } from "./goal.js";
import {
  advanceCollapsedRetry,
  canMergeCollapsedRetry,
  formatCollapsedRetryMessage,
  normalizeRetryErrorKey,
  type CollapsedRetryRun,
} from "../kit/retry-collapse.js";
import type { ChildAgentOutcome, ParentSubagentSpawn, SubagentTerminalStatus } from "../subagent-types.js";
import {
  buildClaudePlanToolItem,
  extractClaudePlanFilePath,
  extractClaudePlanText,
  isClaudeExitPlanModeTool,
  type UnresolvedClaudePlanFile,
} from "./plan-tools.js";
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
import { bounded, contentText, extractToolDetail } from "./tool-detail.js";
import { count, record, string, type ClaudeEntry } from "./transcript.js";
import {
  classifyClaudeInterruptEntry,
  claudePromptContent,
  claudeRecordedCommand,
  extractUserPromptText,
  isClaudeSystemTurnEntry,
  isRejectedOrInterruptedToolResult,
} from "./transcript-entry.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

const CLAUDE_SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
const TASK_NOTIF_BLOCK_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
const TASK_NOTIF_TOOL_ID_RE = /<tool-use-id>\s*([^\s<]+)\s*<\/tool-use-id>/;
const TASK_NOTIF_TASK_ID_RE = /<task-id>\s*([^\s<]+)\s*<\/task-id>/;
const TASK_NOTIF_STATUS_RE = /<status>\s*([^\s<]+)\s*<\/status>/i;

interface MutableSubagentSpawn {
  readonly toolCallId: string;
  readonly timelineItemId: string;
  readonly title?: string;
  readonly description?: string;
  cancelledWithParentTurn: boolean;
  parentOutcome: SubagentTerminalStatus | null;
  parentOutcomeAt?: string;
  linkedChildId?: string;
}

function recordSpawnOutcome(spawn: MutableSubagentSpawn, outcome: SubagentTerminalStatus, at: string | undefined): void {
  spawn.parentOutcome = outcome;
  spawn.parentOutcomeAt = at;
}

function mapTaskNotificationStatus(raw: string | undefined): SubagentTerminalStatus | null {
  const lower = raw?.toLowerCase();
  if (lower === "completed" || lower === "done") return "completed";
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "killed" || lower === "canceled" || lower === "cancelled" || lower === "stopped") return "canceled";
  return null;
}

function applyTaskNotificationText(state: ClaudeTimelineState, text: string | undefined, at: string | undefined): void {
  if (!text?.includes("<task-notification>")) return;
  const spawns = state.subagentSpawns;
  for (const match of text.matchAll(TASK_NOTIF_BLOCK_RE)) {
    const block = match[1];
    if (!block) continue;
    const status = mapTaskNotificationStatus(TASK_NOTIF_STATUS_RE.exec(block)?.[1]);
    if (!status) continue;
    const toolUseId = TASK_NOTIF_TOOL_ID_RE.exec(block)?.[1]?.trim();
    const taskId = TASK_NOTIF_TASK_ID_RE.exec(block)?.[1]?.trim();
    // Also kept by agent id: an agent launched without an `Agent` call has no spawn to carry it.
    if (taskId) state.childAgentOutcomes.set(taskId, { outcome: status, ...(at ? { at } : {}) });
    // A resumed agent's notification names the `SendMessage` call that resumed it, so fall back to the agent id.
    const target =
      (toolUseId ? spawns.get(toolUseId) : undefined) ??
      (taskId ? [...spawns.values()].find((s) => s.linkedChildId === taskId) : undefined);
    if (!target) continue;
    recordSpawnOutcome(target, status, at);
    if (taskId && !target.linkedChildId) target.linkedChildId = taskId;
  }
}

export function serializeSubagentSpawns(spawns: ReadonlyMap<string, MutableSubagentSpawn>): ParentSubagentSpawn[] | undefined {
  if (spawns.size === 0) return undefined;
  return [...spawns.values()].map((s) => ({
    toolCallId: s.toolCallId,
    timelineItemId: s.timelineItemId,
    ...(s.title ? { title: s.title } : {}),
    ...(s.description ? { description: s.description } : {}),
    cancelledWithParentTurn: s.cancelledWithParentTurn,
    parentOutcome: s.parentOutcome,
    ...(s.parentOutcomeAt ? { parentOutcomeAt: s.parentOutcomeAt } : {}),
    ...(s.linkedChildId ? { linkedChildId: s.linkedChildId } : {}),
  }));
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
  | {
      kind: "exit_plan_mode";
      position: number;
      itemId: string;
      name: string;
      input: unknown;
      planText?: string;
      planFilePath?: string;
    }
  | { kind: "todo_write"; position: number; itemId: string; name: string; input: unknown }
  | { kind: "task_create"; name: string; input: unknown; parsed: ParsedTaskCreate }
  | { kind: "task_update"; name: string; input: unknown; parsed: ParsedTaskUpdate }
  | { kind: "task_list"; name: string; input: unknown }
  | {
      kind: "subagent_handback";
      itemId: string;
      name: string;
      input: unknown;
      message: string;
      timestamp?: string;
    };

export interface ClaudeTimelineState {
  readonly namespace: string;
  readonly isSubagent: boolean;
  items: ProviderTimelineItem[];
  timestamps: Record<string, string>;
  /** Full text of user rows longer than the display limit, by item id; absent = none was cut. */
  uncutUserText?: Record<string, string>;
  /** The recorded command name of each user row that records a command or skill, by item id. */
  userCommands?: Record<string, string>;
  /**
   * `ExitPlanMode` calls that carried no inline `input.plan` / `toolUseResult.plan` but named a
   * session-owned `planFilePath`, eligible for strictly confined local fallback reading.
   */
  unresolvedPlanFiles?: Map<string, UnresolvedClaudePlanFile>;
  pending: Map<string, PendingClaudeTool>;
  subagentSpawns: Map<string, MutableSubagentSpawn>;
  /** Latest `<task-notification>` outcome by task id. */
  childAgentOutcomes: Map<string, ChildAgentOutcome>;
  goal?: GoalState | null;
  /** Whether the last entry, attachments aside, is Claude's: then a `/goal` was run while it was working. */
  afterReply?: boolean;
  /** No reply from Claude since the last compaction. */
  compacted?: boolean;
  tasks: ClaudeTaskTracker;
  turnActive: boolean;
  lastEntryWasRejectedToolResult: boolean;
  lastApiRetry?: CollapsedRetryRun;
}

export function createClaudeTimelineState(
  namespace: string,
  options?: { isSubagent?: boolean },
): ClaudeTimelineState {
  return {
    namespace,
    isSubagent: options?.isSubagent === true,
    items: [],
    timestamps: {},
    pending: new Map(),
    subagentSpawns: new Map(),
    childAgentOutcomes: new Map(),
    tasks: createClaudeTaskTracker(),
    turnActive: false,
    lastEntryWasRejectedToolResult: false,
  };
}

const USER_TEXT_LIMIT = 32_768;
/** Terminal-only hint that Claude Code appends to some recaps. */
const RECAP_CONFIG_HINT_RE = /\s*\(turn off recaps in \/config\)\s*$/;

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

    if (entry.type !== "attachment") state.afterReply = entry.type === "assistant";
    if (entry.type === "assistant") {
      state.compacted = false;
      state.goal = resumeClaudeGoal(state.goal, entry.raw);
    }

    if (entry.type === "system") {
      const subtype = string(entry.raw.subtype);
      const paused = foldClaudeGoalPause(state.goal, entry.raw);
      if (paused) {
        state.goal = paused.goal;
        emit(goalRowItem(id("goal"), paused.row));
      } else if (subtype === "compact_boundary") {
        state.compacted = true;
        state.lastApiRetry = undefined;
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
      } else if (subtype === "away_summary") {
        state.lastApiRetry = undefined;
        // Written between turns while the user is away: display only, it neither starts nor ends a turn.
        const recap = bounded(string(entry.raw.content)?.replace(RECAP_CONFIG_HINT_RE, ""), 2000)?.trim();
        if (recap) emit({ type: "notification", id: id("recap"), level: "info", message: `Recap: ${recap}` });
      } else if (subtype === "turn_duration") {
        state.lastApiRetry = undefined;
        state.turnActive = false;
        state.lastEntryWasRejectedToolResult = false;
      } else if (subtype === "api_error") {
        const message = apiErrorMessage(entry) ?? "Claude Code API error.";
        const rawRetryAttempt = typeof entry.raw.retryAttempt === "number" ? entry.raw.retryAttempt : undefined;
        const rawMaxRetries = typeof entry.raw.maxRetries === "number" ? entry.raw.maxRetries : undefined;
        const isTransientRetry =
          entry.raw.isRetry === true ||
          (rawRetryAttempt !== undefined && rawMaxRetries !== undefined && rawRetryAttempt < rawMaxRetries);
        const retryAttempt =
          rawRetryAttempt !== undefined && Number.isSafeInteger(rawRetryAttempt) && rawRetryAttempt >= 1
            ? rawRetryAttempt
            : undefined;
        const maxRetries =
          rawMaxRetries !== undefined && Number.isSafeInteger(rawMaxRetries) && rawMaxRetries >= 1
            ? rawMaxRetries
            : undefined;
        if (isTransientRetry) {
          const compareKey = normalizeRetryErrorKey(message);
          if (canMergeCollapsedRetry(state.lastApiRetry, items.length - 1, compareKey, retryAttempt)) {
            advanceCollapsedRetry(state.lastApiRetry, retryAttempt, maxRetries);
            const collapsed = bounded(
              formatCollapsedRetryMessage("API retry", state.lastApiRetry, message),
              2000,
            );
            if (collapsed) {
              items[state.lastApiRetry.position] = {
                type: "notification",
                id: state.lastApiRetry.id,
                level: "warning",
                message: collapsed,
              };
            }
          } else {
            const itemId = id("api-retry");
            const position = items.length;
            emit({ type: "notification", id: itemId, level: "warning", message });
            state.lastApiRetry = {
              position,
              id: itemId,
              compareKey,
              ...(retryAttempt !== undefined ? { startAttempt: retryAttempt, endAttempt: retryAttempt } : {}),
              ...(maxRetries !== undefined ? { maxRetries } : {}),
              count: 1,
            };
          }
        } else {
          state.lastApiRetry = undefined;
          state.turnActive = false;
          state.lastEntryWasRejectedToolResult = false;
          emit({ type: "error", id: id("api-error"), message });
        }
      }
      continue;
    }

    if (entry.type === "attachment") {
      const attachment = record(entry.raw.attachment);
      if (attachment?.type === "goal_status") {
        // Also between a reply that ended and the check of the goal. Run while idle, `/goal` follows a system record.
        const change = foldClaudeGoal(state.goal, attachment, {
          midTurn: state.turnActive || state.afterReply === true,
          compacted: state.compacted === true,
        });
        if (change) state.goal = change.goal;
        if (change?.row) emit(goalRowItem(id("goal"), change.row));
        continue;
      }
      if (attachment?.type === "queued_command") {
        applyTaskNotificationText(state, claudePromptContent(attachment.prompt)?.text, entry.timestamp);
      }
      const text = extractUserPromptText(entry);
      if (text) {
        state.lastApiRetry = undefined;
        const messageId = string(attachment?.source_uuid) ?? entry.id;
        emitUser(id("queued-user"), messageId, text);
        state.turnActive = true;
        state.lastEntryWasRejectedToolResult = false;
      } else if (isClaudeSystemTurnEntry(entry)) {
        state.lastApiRetry = undefined;
        state.turnActive = true;
        state.lastEntryWasRejectedToolResult = false;
      }
      continue;
    }

    if (entry.type === "user") {
      state.lastApiRetry = undefined;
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

          if (call && call.kind === "exit_plan_mode") {
            const isInterrupted =
              toolUseResult?.interrupted === true || entry.raw.toolCallEnded === "stopped_during_run";
            const planText = call.planText ?? extractClaudePlanText(call.input, blockToolUseResult);
            const callId = toolUseId ?? call.itemId;
            const resolvedStatus = isInterrupted ? "canceled" : "completed";
            const approved = isInterrupted ? undefined : part.is_error !== true;
            if (planText !== undefined) {
              state.unresolvedPlanFiles?.delete(call.itemId);
              items[call.position] = buildClaudePlanToolItem({
                id: call.itemId,
                callId,
                text: planText,
                status: resolvedStatus,
                ...(approved !== undefined ? { approved } : {}),
              });
              return;
            }
            const planFilePath = call.planFilePath ?? extractClaudePlanFilePath(call.input, blockToolUseResult);
            if (planFilePath !== undefined) {
              (state.unresolvedPlanFiles ??= new Map()).set(call.itemId, {
                position: call.position,
                itemId: call.itemId,
                callId,
                planFilePath,
                status: resolvedStatus,
                ...(approved !== undefined ? { approved } : {}),
              });
            }
          }

          if (call && call.kind !== "tool_call" && call.kind !== "exit_plan_mode") {
            const isInterrupted =
              toolUseResult?.interrupted === true || entry.raw.toolCallEnded === "stopped_during_run";
            const isError = !isInterrupted && part.is_error === true;
            if (isInterrupted || isError) {
              const itemId = id("tool-result", index);
              const detail = extractToolDetail(call.name, call.input, part, blockToolUseResult, { interrupted: isInterrupted });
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
            } else if (call.kind === "subagent_handback") {
              const ts = call.timestamp ?? entry.timestamp;
              if (ts) timestamps[call.itemId] = ts;
              items.push({ type: "assistant_message", id: call.itemId, text: call.message });
            }
            return;
          }

          const name = call?.name ?? "tool";
          const itemId = call ? items[call.position]!.id : id("tool-result", index);
          const callId = toolUseId ?? itemId;
          const isInterrupted =
            toolUseResult?.interrupted === true || entry.raw.toolCallEnded === "stopped_during_run";
          const detail = extractToolDetail(name, call?.input, part, blockToolUseResult, { interrupted: isInterrupted });
          const base = {
            type: "tool_call" as const,
            id: itemId,
            callId,
            name: bounded(name, 256) ?? "tool",
            detail,
          };
          let item: ToolItem;
          if (isInterrupted) {
            item = { ...base, status: "canceled", error: null };
          } else if (part.is_error === true) {
            item = { ...base, status: "failed", error: contentText(part.content, 2000) ?? "Tool failed." };
          } else {
            item = { ...base, status: "completed", error: null };
          }

          if (call) items[call.position] = item;
          else emit(item);

          const spawn = toolUseId ? state.subagentSpawns.get(toolUseId) : undefined;
          if (spawn) {
            const linkedAgentId = string(blockToolUseResult?.agentId)?.trim();
            if (linkedAgentId) spawn.linkedChildId = linkedAgentId;
            const isAsyncLaunch =
              blockToolUseResult?.isAsync === true || blockToolUseResult?.status === "async_launched";
            if (isAsyncLaunch) {
              // Async launch acknowledgement is NOT completion; agent keeps running independently of parent Esc.
              spawn.cancelledWithParentTurn = false;
            } else {
              recordSpawnOutcome(spawn, isInterrupted ? "canceled" : part.is_error === true ? "failed" : "completed", entry.timestamp);
            }
          }
        });
      }

      const originKind = string(record(entry.raw.origin)?.kind);
      const turnOrigin = string(entry.raw.turnOrigin);
      const isExplicitTaskNotif = originKind === "task-notification" || turnOrigin === "task_notification";
      const isExplicitHuman = originKind === "human" || turnOrigin === "human";
      // Never truncate: the closing tag and any later blocks follow the full sub-agent result.
      const rawNotifText = contentText(content, Number.MAX_SAFE_INTEGER);
      if (rawNotifText && (isExplicitTaskNotif || (!isExplicitHuman && rawNotifText.trimStart().startsWith("<task-notification>")))) {
        applyTaskNotificationText(state, rawNotifText, entry.timestamp);
      }

      const interruptKind = classifyClaudeInterruptEntry(entry, {
        turnActive: state.turnActive,
        hasPendingTools: pending.size > 0,
        prevWasRejectedToolResult: state.lastEntryWasRejectedToolResult,
      });
      if (interruptKind !== null) {
        // Mark any still-running tool calls from the interrupted turn as canceled, and do not
        // emit the synthetic interrupt marker as a user prompt row.
        for (const [toolId, call] of pending.entries()) {
          if (call.kind !== "tool_call" && call.kind !== "exit_plan_mode") continue;
          const existing = items[call.position];
          if (existing && existing.type === "tool_call" && existing.status === "running") {
            items[call.position] = { ...existing, status: "canceled", error: null };
          }
          if (call.kind === "exit_plan_mode") {
            const unresolved = state.unresolvedPlanFiles?.get(call.itemId);
            if (unresolved && unresolved.status === "running") {
              state.unresolvedPlanFiles!.set(call.itemId, { ...unresolved, status: "canceled", approved: undefined });
            }
          } else {
            const spawn = state.subagentSpawns.get(toolId);
            if (spawn && spawn.parentOutcome === null && spawn.cancelledWithParentTurn) {
              recordSpawnOutcome(spawn, "canceled", entry.timestamp);
            }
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
        const command = claudeRecordedCommand(entry);
        if (command) (state.userCommands ??= {})[id("user")] = command.name;
        emitUser(id("user"), entry.id, text);
        state.turnActive = true;
        state.lastEntryWasRejectedToolResult = false;
      } else if (!sawToolResult && isClaudeSystemTurnEntry(entry)) {
        state.turnActive = true;
        state.lastEntryWasRejectedToolResult = false;
      }
      continue;
    }

    if (entry.type === "assistant") {
      state.lastApiRetry = undefined;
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

          const isSubagentEntry = state.isSubagent || entry.raw.isSidechain === true;
          if (isSubagentEntry && part.name === "SubagentHandback") {
            const handbackMessage = string(record(part.input)?.message);
            if (handbackMessage && handbackMessage.trim().length > 0) {
              pending.set(part.id, {
                kind: "subagent_handback",
                itemId: id("assistant", index),
                name: part.name,
                input: part.input,
                message: handbackMessage,
                timestamp: entry.timestamp,
              });
              return;
            }
          }

          if (isClaudeExitPlanModeTool(part.name)) {
            const itemId = id("tool", index);
            const planText = extractClaudePlanText(part.input);
            const planFilePath = planText === undefined ? extractClaudePlanFilePath(part.input) : undefined;
            const position = items.length;
            pending.set(part.id, {
              kind: "exit_plan_mode",
              position,
              itemId,
              name: part.name,
              input: part.input,
              ...(planText !== undefined ? { planText } : {}),
              ...(planFilePath !== undefined ? { planFilePath } : {}),
            });
            if (planText !== undefined) {
              emit(buildClaudePlanToolItem({ id: itemId, callId: part.id, text: planText, status: "running" }));
              return;
            }
            if (planFilePath !== undefined) {
              (state.unresolvedPlanFiles ??= new Map()).set(itemId, {
                position,
                itemId,
                callId: part.id,
                planFilePath,
                status: "running",
              });
            }
            emit({
              type: "tool_call",
              id: itemId,
              callId: part.id,
              name: bounded(part.name, 256)!,
              detail: extractToolDetail(part.name, part.input),
              status: "running",
              error: null,
            });
            return;
          }

          const itemId = id("tool", index);
          pending.set(part.id, { kind: "tool_call", position: items.length, name: part.name, input: part.input });
          if (CLAUDE_SUBAGENT_TOOLS.has(part.name)) {
            const args = record(part.input);
            const title = bounded(args?.subagent_type ?? args?.name, 256)?.trim() || undefined;
            const description = bounded(args?.description ?? args?.prompt, 2048)?.trim() || undefined;
            state.subagentSpawns.set(part.id, {
              toolCallId: part.id,
              timelineItemId: itemId,
              ...(title ? { title } : {}),
              ...(description ? { description } : {}),
              cancelledWithParentTurn: args?.run_in_background !== true,
              parentOutcome: null,
            });
          }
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
export function mapClaudeBranchToProviderItems(
  branch: readonly ClaudeEntry[],
  namespace: string,
  options?: { isSubagent?: boolean },
) {
  const state = createClaudeTimelineState(namespace, options);
  foldClaudeTimeline(state, branch);
  return {
    items: state.items,
    timestamps: state.timestamps,
    ...(state.uncutUserText ? { uncutUserText: state.uncutUserText } : {}),
    ...(state.userCommands ? { userCommands: state.userCommands } : {}),
    ...(state.subagentSpawns.size > 0 ? { subagentSpawns: serializeSubagentSpawns(state.subagentSpawns) } : {}),
    ...(state.childAgentOutcomes.size > 0 ? { childAgentOutcomes: state.childAgentOutcomes } : {}),
    ...(state.goal !== undefined ? { goal: state.goal } : {}),
  };
}
