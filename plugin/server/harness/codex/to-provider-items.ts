import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { goalRowItem } from "../goal-types.js";
import { createCodexGoalState, foldCodexGoal } from "./goal.js";
import type { JsonlRecord } from "../jsonl-tail.js";
import { extractCodexUserMessageText, extractMessageText, extractReasoningText, isCodexGoalContextOutput } from "./message-text.js";
import {
  buildCodexPlanToolItem,
  codexPlanSignature,
  extractCodexCompletedPlanItem,
  extractCodexPlanItems,
  extractCodexProposedPlanFromText,
  isCodexUpdatePlanTool,
} from "./plan.js";
import {
  cancelPendingCodexTools,
  turnBoundary,
  type MappedCodexTimeline,
  type PendingCodexToolCall,
} from "./timeline-fold.js";
import {
  applyCodexWebSearchCall,
  mapCodexExtensionWebSearchItem,
  mapCodexToolDetail,
  parseJsonObject,
} from "./tool-detail.js";
import { bounded, extractCodexErrorMessage, nonEmptyString, record } from "./values.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

/**
 * Map Codex rollout JSONL records into `ProviderTimelineItem`s while deduplicating
 * `event_msg` mirrors (`user_message`, `agent_message`, `agent_reasoning`, `plan_update`)
 * that also appear as authoritative `response_item` records within the same turn.
 */
export function mapCodexRecordsToProviderItems(records: readonly JsonlRecord[], namespace: string): MappedCodexTimeline {
  // Pass 1: record which (turnIdx, kind, trimmedText/signature) exist in primary `response_item` entries.
  const responseUserByTurn = new Map<number, Set<string>>();
  const responseAssistantByTurn = new Map<number, Set<string>>();
  const responseReasoningByTurn = new Map<number, Set<string>>();
  const responsePlanByTurn = new Map<number, Set<string>>();
  const responseProposedPlanByTurn = new Map<number, Set<string>>();
  const addSeen = (map: Map<number, Set<string>>, turn: number, text: string) => {
    let set = map.get(turn);
    if (!set) {
      set = new Set();
      map.set(turn, set);
    }
    set.add(text.trim());
  };

  let scanTurn = 0;
  for (const rec of records) {
    if (turnBoundary(rec)) scanTurn++;
    const entry = rec.value;
    if (entry.type !== "response_item") continue;
    const payload = record(entry.payload);
    if (!payload) continue;
    if (payload.type === "message") {
      if (payload.role === "user") {
        const text = extractCodexUserMessageText(payload.content, payload.internal_chat_message_metadata_passthrough);
        if (text) addSeen(responseUserByTurn, scanTurn, text);
      } else if (payload.role === "assistant") {
        const rawText = extractMessageText(payload.content, Number.MAX_SAFE_INTEGER);
        if (rawText) {
          const boundedRaw = bounded(rawText, 32_768);
          if (boundedRaw) addSeen(responseAssistantByTurn, scanTurn, boundedRaw);
          const proposed = extractCodexProposedPlanFromText(rawText);
          if (proposed) {
            addSeen(responseProposedPlanByTurn, scanTurn, proposed.planText);
            if (proposed.proseText) {
              const boundedProse = bounded(proposed.proseText, 32_768);
              if (boundedProse) addSeen(responseAssistantByTurn, scanTurn, boundedProse);
            }
          }
        }
      }
    } else if (payload.type === "reasoning") {
      const text = extractReasoningText(payload);
      if (text) addSeen(responseReasoningByTurn, scanTurn, text);
    } else if (payload.type === "function_call") {
      const name = nonEmptyString(payload.name);
      const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id);
      if (name && callId && isCodexUpdatePlanTool(name)) {
        const planItems = extractCodexPlanItems(parseJsonObject(payload.arguments));
        if (planItems) addSeen(responsePlanByTurn, scanTurn, codexPlanSignature(planItems));
      }
    }
  }

  // Pass 2: emit timeline items and pair tool calls with outputs by `call_id`.
  const items: ProviderTimelineItem[] = [];
  const timestamps: Record<string, string> = {};
  const pendingTools = new Map<string, PendingCodexToolCall[]>();
  const emittedTurnErrors = new Set<string>();
  const emittedEventProposedPlans = new Set<string>();

  const hasNearbyResponse = (map: Map<number, Set<string>>, turn: number, text: string): boolean => {
    const trimmed = text.trim();
    return Boolean(
      map.get(turn)?.has(trimmed) ||
      map.get(turn - 1)?.has(trimmed) ||
      map.get(turn + 1)?.has(trimmed),
    );
  };

  let turnIdx = 0;
  const goal = createCodexGoalState();
  for (const rec of records) {
    if (turnBoundary(rec)) {
      turnIdx++;
      emittedTurnErrors.clear();
      emittedEventProposedPlans.clear();
    }
    const entry = rec.value;
    const timestamp = nonEmptyString(entry.timestamp);
    const ordinal = typeof entry.ordinal === "number" && Number.isSafeInteger(entry.ordinal) ? entry.ordinal : rec.lineIndex;
    const makeId = (kind: string, suffix?: string | number) =>
      `${namespace}:${JSON.stringify(suffix !== undefined ? [ordinal, kind, suffix] : [ordinal, kind])}`;
    const emit = (item: ProviderTimelineItem) => {
      if (timestamp) timestamps[item.id] = timestamp;
      items.push(item);
    };

    if (entry.type === "compacted") {
      emit({ type: "compaction", id: makeId("compaction"), status: "completed" });
      continue;
    }

    const goalChange = foldCodexGoal(goal, rec);
    if (goalChange) emit(goalRowItem(makeId("goal"), goalChange));

    const payload = record(entry.payload);
    if (!payload) continue;

    if (entry.type === "response_item") {
      switch (payload.type) {
        case "message": {
          if (payload.role === "developer" || payload.role === "system") break;
          const nativeId = nonEmptyString(payload.id);
          if (payload.role === "user") {
            const text = extractCodexUserMessageText(payload.content, payload.internal_chat_message_metadata_passthrough);
            if (!text) break;
            const id = makeId("user", nativeId);
            emit({ type: "user_message", id, messageId: nativeId ?? id, text });
          } else if (payload.role === "assistant") {
            const rawText = extractMessageText(payload.content, Number.MAX_SAFE_INTEGER);
            if (!rawText) break;
            const proposed = extractCodexProposedPlanFromText(rawText);
            if (proposed) {
              if (proposed.proseText) {
                const prose = bounded(proposed.proseText, 32_768);
                if (prose) emit({ type: "assistant_message", id: makeId("assistant", nativeId), text: prose });
              }
              emit(buildCodexPlanToolItem(makeId("plan", nativeId), proposed.planText));
            } else {
              const text = bounded(rawText, 32_768);
              if (text) emit({ type: "assistant_message", id: makeId("assistant", nativeId), text });
            }
          }
          break;
        }
        case "reasoning": {
          const text = extractReasoningText(payload);
          if (text) emit({ type: "reasoning", id: makeId("reasoning", nonEmptyString(payload.id)), text });
          break;
        }
        case "function_call": {
          const name = nonEmptyString(payload.name);
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id);
          if (!name || !callId) break;
          const input = parseJsonObject(payload.arguments);
          if (isCodexUpdatePlanTool(name)) {
            const planItems = extractCodexPlanItems(input);
            if (planItems) {
              const itemId = makeId("todo", callId);
              const stack = pendingTools.get(callId) ?? [];
              stack.push({ position: items.length, name, input, kind: "todo" });
              pendingTools.set(callId, stack);
              emit({ type: "todo", id: itemId, items: planItems });
              break;
            }
          }
          const itemId = makeId("tool", callId);
          const { detail } = mapCodexToolDetail(name, input);
          const stack = pendingTools.get(callId) ?? [];
          stack.push({ position: items.length, name, input });
          pendingTools.set(callId, stack);
          emit({
            type: "tool_call",
            id: itemId,
            callId: itemId,
            name: bounded(name, 256) ?? name,
            detail,
            status: "running",
            error: null,
          });
          break;
        }
        case "custom_tool_call": {
          const name = nonEmptyString(payload.name);
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id);
          if (!name || !callId) break;
          const input = name.toLowerCase() === "apply_patch" ? payload.input : parseJsonObject(payload.input);
          const itemId = makeId("tool", callId);
          const { detail } = mapCodexToolDetail(name, input);
          const stack = pendingTools.get(callId) ?? [];
          stack.push({ position: items.length, name, input });
          pendingTools.set(callId, stack);
          emit({
            type: "tool_call",
            id: itemId,
            callId: itemId,
            name: bounded(name, 256) ?? name,
            detail,
            status: "running",
            error: null,
          });
          break;
        }
        case "function_call_output":
        case "custom_tool_call_output": {
          if (isCodexGoalContextOutput(payload)) break;
          const callId = nonEmptyString(payload.call_id);
          const stack = callId ? pendingTools.get(callId) : undefined;
          const call = stack?.pop();
          if (stack && !stack.length && callId) pendingTools.delete(callId);
          if (call?.kind === "todo") {
            const mapped = mapCodexToolDetail(call.name, call.input, payload.output);
            const outputFailed = mapped.failed || payload.is_error === true || payload.status === "failed";
            if (outputFailed) {
              const prevItem = items[call.position];
              const prevTimestamp = prevItem ? timestamps[prevItem.id] : undefined;
              if (prevItem) delete timestamps[prevItem.id];
              const errorId = makeId("tool-result", callId);
              const errorText =
                mapped.errorText ??
                (typeof payload.output === "string" ? bounded(payload.output) : undefined) ??
                "Tool failed.";
              items[call.position] = {
                type: "tool_call",
                id: errorId,
                callId: errorId,
                name: bounded(call.name, 256) ?? "tool",
                detail: mapped.detail,
                status: "failed",
                error: errorText,
              };
              const effectiveTs = timestamp ?? prevTimestamp;
              if (effectiveTs) timestamps[errorId] = effectiveTs;
            }
            break;
          }
          const name = call?.name ?? "tool";
          const itemId = call ? items[call.position]!.id : makeId("tool-result", callId);
          const mapped = mapCodexToolDetail(name, call?.input, payload.output);
          const outputFailed = mapped.failed || payload.is_error === true || payload.status === "failed";
          const row: ToolItem = outputFailed
            ? {
                type: "tool_call",
                id: itemId,
                callId: itemId,
                name: bounded(name, 256) ?? "tool",
                detail: mapped.detail,
                status: "failed",
                error:
                  mapped.errorText ??
                  extractCodexErrorMessage(payload.error) ??
                  (typeof payload.output === "string" ? bounded(payload.output) : undefined) ??
                  (mapped.detail.type === "shell" ? "Command failed." : "Tool failed."),
              }
            : {
                type: "tool_call",
                id: itemId,
                callId: itemId,
                name: bounded(name, 256) ?? "tool",
                detail: mapped.detail,
                status: "completed",
                error: null,
              };
          if (call) items[call.position] = row;
          else emit(row);
          break;
        }
        case "local_shell_call": {
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id) ?? String(ordinal);
          const action = record(payload.action);
          const itemId = makeId("shell", callId);
          const { detail } = mapCodexToolDetail("shell", action);
          const statusRaw = nonEmptyString(payload.status);
          const status = statusRaw === "completed" ? "completed" : statusRaw === "failed" ? "failed" : "running";
          const stack = status !== "running" ? pendingTools.get(callId) : undefined;
          const existingCall = stack?.pop();
          if (stack && !stack.length) pendingTools.delete(callId);
          if (status === "running") {
            const pendingStack = pendingTools.get(callId) ?? [];
            pendingStack.push({ position: items.length, name: "shell", input: action });
            pendingTools.set(callId, pendingStack);
          }
          const resolvedId = existingCall ? items[existingCall.position]!.id : itemId;
          const baseShell = {
            type: "tool_call" as const,
            id: resolvedId,
            callId: resolvedId,
            name: "shell",
            detail,
          };
          const row: ToolItem =
            status === "failed"
              ? { ...baseShell, status: "failed", error: "Command failed." }
              : { ...baseShell, status, error: null };
          if (existingCall) items[existingCall.position] = row;
          else emit(row);
          break;
        }
        case "web_search_call": {
          applyCodexWebSearchCall({ payload, ordinal, makeId, items, pendingTools, emit });
          break;
        }
      }
      continue;
    }

    if (entry.type === "event_msg") {
      switch (payload.type) {
        case "user_message": {
          const text = bounded(payload.message ?? payload.text, 32_768);
          if (!text) break;
          if (hasNearbyResponse(responseUserByTurn, turnIdx, text)) break;
          const id = makeId("user-event");
          emit({ type: "user_message", id, messageId: id, text });
          break;
        }
        case "agent_message": {
          const rawText = nonEmptyString(payload.message) ?? nonEmptyString(payload.text);
          if (!rawText) break;
          const text = bounded(rawText, 32_768);
          if (!text) break;
          if (hasNearbyResponse(responseAssistantByTurn, turnIdx, text)) break;
          const proposed = extractCodexProposedPlanFromText(rawText);
          if (proposed) {
            if (proposed.proseText) {
              const prose = bounded(proposed.proseText, 32_768);
              if (prose && !hasNearbyResponse(responseAssistantByTurn, turnIdx, prose)) {
                emit({ type: "assistant_message", id: makeId("assistant-event"), text: prose });
              }
            }
            if (!responseProposedPlanByTurn.get(turnIdx)?.has(proposed.planText) && !emittedEventProposedPlans.has(proposed.planText)) {
              emittedEventProposedPlans.add(proposed.planText);
              emit(buildCodexPlanToolItem(makeId("plan-event"), proposed.planText));
            }
            break;
          }
          emit({ type: "assistant_message", id: makeId("assistant-event"), text });
          break;
        }
        case "agent_reasoning": {
          const text = bounded(payload.text ?? payload.message, 16_384);
          if (!text) break;
          if (hasNearbyResponse(responseReasoningByTurn, turnIdx, text)) break;
          emit({ type: "reasoning", id: makeId("reasoning-event"), text });
          break;
        }
        case "plan_update": {
          const planItems = extractCodexPlanItems(payload);
          if (!planItems) break;
          if (hasNearbyResponse(responsePlanByTurn, turnIdx, codexPlanSignature(planItems))) break;
          emit({ type: "todo", id: makeId("todo-event"), items: planItems });
          break;
        }
        case "turn_aborted": {
          cancelPendingCodexTools(items, pendingTools);
          emittedTurnErrors.clear();
          break;
        }
        case "context_compacted": {
          emit({ type: "compaction", id: makeId("compaction-event"), status: "completed" });
          break;
        }
        case "error": {
          const message = extractCodexErrorMessage(payload.message) ?? extractCodexErrorMessage(payload.error);
          if (message) {
            emittedTurnErrors.add(message.trim());
            emit({ type: "error", id: makeId("error"), message });
          }
          cancelPendingCodexTools(items, pendingTools);
          break;
        }
        case "task_complete": {
          const message = extractCodexErrorMessage(payload.error);
          if (message && !emittedTurnErrors.has(message.trim())) {
            emit({ type: "error", id: makeId("error"), message });
          }
          cancelPendingCodexTools(items, pendingTools);
          emittedTurnErrors.clear();
          break;
        }
        case "item_completed": {
          const completedPlan = extractCodexCompletedPlanItem(payload);
          if (completedPlan) {
            if (
              !responseProposedPlanByTurn.get(turnIdx)?.has(completedPlan.text) &&
              !emittedEventProposedPlans.has(completedPlan.text)
            ) {
              emittedEventProposedPlans.add(completedPlan.text);
              emit(buildCodexPlanToolItem(makeId("plan-event", completedPlan.itemId), completedPlan.text));
            }
            break;
          }
          const webItem = mapCodexExtensionWebSearchItem(payload, ordinal, makeId);
          if (webItem) emit(webItem);
          break;
        }
        // Other `item_completed` payloads mirror `response_item:message`/shell; `task_started`,
        // `task_complete` (without `error`), `token_count`, `thread_settings_applied` affect turn state/metadata only.
      }
    }
  }

  return { items, timestamps, hasPendingToolCalls: pendingTools.size > 0, ...(goal.goal !== undefined ? { goal: goal.goal } : {}) };
}
