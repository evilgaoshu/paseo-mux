import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { goalRowItem, type GoalState } from "../goal-types.js";
import { createCodexGoalState, foldCodexGoal, type CodexGoalState } from "./goal.js";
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
  applyCodexWebSearchCall,
  mapCodexExtensionWebSearchItem,
  mapCodexToolDetail,
  parseJsonObject,
} from "./tool-detail.js";
import { bounded, extractCodexErrorMessage, nonEmptyString, record } from "./values.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

export function turnBoundary(rec: JsonlRecord): boolean {
  const entry = rec.value;
  if (entry.type === "turn_context") return true;
  if (entry.type === "event_msg") {
    const pt = record(entry.payload)?.type;
    return pt === "task_started";
  }
  return false;
}

export interface MappedCodexTimeline {
  items: ProviderTimelineItem[];
  timestamps: Record<string, string>;
  hasPendingToolCalls: boolean;
  goal?: GoalState | null;
}

type EmittedMirrorKind = "user" | "assistant" | "reasoning" | "plan" | "proposed_plan";

interface EmittedMirrorEvent {
  slot: number;
  id: string;
  kind: EmittedMirrorKind;
  trimmedText: string;
}

export interface PendingCodexToolCall {
  position: number;
  name: string;
  input: unknown;
  kind?: "todo";
}

/**
 * Mark all remaining `running` tool calls in `pendingTools` as `"canceled"` and clear the map.
 * Called on terminal turn-end events (`turn_aborted`, `error`, `task_complete`) so an orphaned
 * tool call from an ended turn can neither stay spinning on the timeline nor leak
 * `hasPendingToolCalls` into subsequent completed turns.
 */
export function cancelPendingCodexTools(
  items: (ProviderTimelineItem | null)[],
  pendingTools: Map<string, PendingCodexToolCall[]>,
): void {
  for (const stack of pendingTools.values()) {
    for (const call of stack) {
      const existing = items[call.position];
      if (existing && existing.type === "tool_call" && existing.status === "running") {
        items[call.position] = { ...existing, status: "canceled", error: null };
      }
    }
  }
  pendingTools.clear();
}

export interface CodexTimelineState {
  readonly namespace: string;
  turnIdx: number;
  items: (ProviderTimelineItem | null)[];
  tombstoneCount: number;
  timestamps: Record<string, string>;
  pendingTools: Map<string, PendingCodexToolCall[]>;
  responseUserByTurn: Map<number, Set<string>>;
  responseAssistantByTurn: Map<number, Set<string>>;
  responseReasoningByTurn: Map<number, Set<string>>;
  responsePlanByTurn: Map<number, Set<string>>;
  responseProposedPlanByTurn: Map<number, Set<string>>;
  emittedMirrorsByTurn: Map<number, EmittedMirrorEvent[]>;
  emittedTurnErrors: Set<string>;
  emittedEventProposedPlans: Set<string>;
  goal: CodexGoalState;
}

export function createCodexTimelineState(namespace: string): CodexTimelineState {
  return {
    namespace,
    turnIdx: 0,
    items: [],
    tombstoneCount: 0,
    timestamps: {},
    pendingTools: new Map(),
    responseUserByTurn: new Map(),
    responseAssistantByTurn: new Map(),
    responseReasoningByTurn: new Map(),
    responsePlanByTurn: new Map(),
    responseProposedPlanByTurn: new Map(),
    emittedMirrorsByTurn: new Map(),
    emittedTurnErrors: new Set(),
    emittedEventProposedPlans: new Set(),
    goal: createCodexGoalState(),
  };
}

export function foldCodexTimeline(state: CodexTimelineState, records: readonly JsonlRecord[]): void {
  const { namespace, items, timestamps, pendingTools } = state;

  const addSeen = (map: Map<number, Set<string>>, turn: number, text: string) => {
    let set = map.get(turn);
    if (!set) {
      set = new Set();
      map.set(turn, set);
    }
    set.add(text.trim());
  };

  const hasNearbyResponse = (map: Map<number, Set<string>>, turn: number, text: string): boolean => {
    const trimmed = text.trim();
    return Boolean(
      map.get(turn)?.has(trimmed) ||
      map.get(turn - 1)?.has(trimmed) ||
      map.get(turn + 1)?.has(trimmed),
    );
  };

  const suppressMirrors = (kind: EmittedMirrorKind, turn: number, text: string) => {
    const trimmed = text.trim();
    const candidateTurns = kind === "proposed_plan" ? [turn] : [turn, turn - 1];
    for (const candidateTurn of candidateTurns) {
      const list = state.emittedMirrorsByTurn.get(candidateTurn);
      if (!list?.length) continue;
      let writeIdx = 0;
      for (let i = 0; i < list.length; i++) {
        const ev = list[i]!;
        if (ev.kind === kind && ev.trimmedText === trimmed) {
          if (items[ev.slot] !== null) {
            items[ev.slot] = null;
            state.tombstoneCount++;
            const idStillUsed = list.some(
              (other, idx) =>
                idx !== i && other.id === ev.id && !(other.kind === kind && other.trimmedText === trimmed),
            );
            if (!idStillUsed) delete timestamps[ev.id];
          }
        } else {
          list[writeIdx++] = ev;
        }
      }
      list.length = writeIdx;
      if (!list.length) state.emittedMirrorsByTurn.delete(candidateTurn);
    }
  };

  const recordEmittedMirror = (kind: EmittedMirrorKind, turn: number, slot: number, id: string, text: string) => {
    let list = state.emittedMirrorsByTurn.get(turn);
    if (!list) {
      list = [];
      state.emittedMirrorsByTurn.set(turn, list);
    }
    list.push({ slot, id, kind, trimmedText: text.trim() });
  };

  for (const rec of records) {
    if (turnBoundary(rec)) {
      const expiredTurn = state.turnIdx - 1;
      state.turnIdx++;
      state.emittedTurnErrors.clear();
      state.emittedEventProposedPlans.clear();
      if (expiredTurn >= 0) {
        state.responseUserByTurn.delete(expiredTurn);
        state.responseAssistantByTurn.delete(expiredTurn);
        state.responseReasoningByTurn.delete(expiredTurn);
        state.responsePlanByTurn.delete(expiredTurn);
        state.responseProposedPlanByTurn.delete(expiredTurn);
        state.emittedMirrorsByTurn.delete(expiredTurn);
      }
    }
    const turnIdx = state.turnIdx;
    const entry = rec.value;
    const timestamp = nonEmptyString(entry.timestamp);
    const ordinal = typeof entry.ordinal === "number" && Number.isSafeInteger(entry.ordinal) ? entry.ordinal : rec.lineIndex;
    const makeId = (kind: string, suffix?: string | number) =>
      `${namespace}:${JSON.stringify(suffix !== undefined ? [ordinal, kind, suffix] : [ordinal, kind])}`;
    const emit = (item: ProviderTimelineItem): number => {
      if (timestamp) timestamps[item.id] = timestamp;
      items.push(item);
      return items.length - 1;
    };

    if (entry.type === "compacted") {
      emit({ type: "compaction", id: makeId("compaction"), status: "completed" });
      continue;
    }

    const goalChange = foldCodexGoal(state.goal, rec);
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
            addSeen(state.responseUserByTurn, turnIdx, text);
            suppressMirrors("user", turnIdx, text);
            const id = makeId("user", nativeId);
            emit({ type: "user_message", id, messageId: nativeId ?? id, text });
          } else if (payload.role === "assistant") {
            const rawText = extractMessageText(payload.content, Number.MAX_SAFE_INTEGER);
            if (!rawText) break;
            const boundedRaw = bounded(rawText, 32_768);
            if (boundedRaw) {
              addSeen(state.responseAssistantByTurn, turnIdx, boundedRaw);
              suppressMirrors("assistant", turnIdx, boundedRaw);
            }
            const proposed = extractCodexProposedPlanFromText(rawText);
            if (proposed) {
              addSeen(state.responseProposedPlanByTurn, turnIdx, proposed.planText);
              suppressMirrors("proposed_plan", turnIdx, proposed.planText);
              if (proposed.proseText) {
                const prose = bounded(proposed.proseText, 32_768);
                if (prose) {
                  addSeen(state.responseAssistantByTurn, turnIdx, prose);
                  suppressMirrors("assistant", turnIdx, prose);
                  emit({ type: "assistant_message", id: makeId("assistant", nativeId), text: prose });
                }
              }
              emit(buildCodexPlanToolItem(makeId("plan", nativeId), proposed.planText));
            } else if (boundedRaw) {
              emit({ type: "assistant_message", id: makeId("assistant", nativeId), text: boundedRaw });
            }
          }
          break;
        }
        case "reasoning": {
          const text = extractReasoningText(payload);
          if (text) {
            addSeen(state.responseReasoningByTurn, turnIdx, text);
            suppressMirrors("reasoning", turnIdx, text);
            emit({ type: "reasoning", id: makeId("reasoning", nonEmptyString(payload.id)), text });
          }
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
              const sig = codexPlanSignature(planItems);
              addSeen(state.responsePlanByTurn, turnIdx, sig);
              suppressMirrors("plan", turnIdx, sig);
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
          if (hasNearbyResponse(state.responseUserByTurn, turnIdx, text)) break;
          const id = makeId("user-event");
          const slot = emit({ type: "user_message", id, messageId: id, text });
          recordEmittedMirror("user", turnIdx, slot, id, text);
          break;
        }
        case "agent_message": {
          const rawText = nonEmptyString(payload.message) ?? nonEmptyString(payload.text);
          if (!rawText) break;
          const text = bounded(rawText, 32_768);
          if (!text) break;
          if (hasNearbyResponse(state.responseAssistantByTurn, turnIdx, text)) break;
          const proposed = extractCodexProposedPlanFromText(rawText);
          if (proposed) {
            if (proposed.proseText) {
              const prose = bounded(proposed.proseText, 32_768);
              if (prose && !hasNearbyResponse(state.responseAssistantByTurn, turnIdx, prose)) {
                const id = makeId("assistant-event");
                const slot = emit({ type: "assistant_message", id, text: prose });
                recordEmittedMirror("assistant", turnIdx, slot, id, prose);
              }
            }
            if (
              !state.responseProposedPlanByTurn.get(turnIdx)?.has(proposed.planText) &&
              !state.emittedEventProposedPlans.has(proposed.planText)
            ) {
              state.emittedEventProposedPlans.add(proposed.planText);
              const planId = makeId("plan-event");
              const slot = emit(buildCodexPlanToolItem(planId, proposed.planText));
              recordEmittedMirror("proposed_plan", turnIdx, slot, planId, proposed.planText);
            }
            break;
          }
          const id = makeId("assistant-event");
          const slot = emit({ type: "assistant_message", id, text });
          recordEmittedMirror("assistant", turnIdx, slot, id, text);
          break;
        }
        case "agent_reasoning": {
          const text = bounded(payload.text ?? payload.message, 16_384);
          if (!text) break;
          if (hasNearbyResponse(state.responseReasoningByTurn, turnIdx, text)) break;
          const id = makeId("reasoning-event");
          const slot = emit({ type: "reasoning", id, text });
          recordEmittedMirror("reasoning", turnIdx, slot, id, text);
          break;
        }
        case "plan_update": {
          const planItems = extractCodexPlanItems(payload);
          if (!planItems) break;
          const sig = codexPlanSignature(planItems);
          if (hasNearbyResponse(state.responsePlanByTurn, turnIdx, sig)) break;
          const id = makeId("todo-event");
          const slot = emit({ type: "todo", id, items: planItems });
          recordEmittedMirror("plan", turnIdx, slot, id, sig);
          break;
        }
        case "turn_aborted": {
          cancelPendingCodexTools(items, pendingTools);
          state.emittedTurnErrors.clear();
          break;
        }
        case "context_compacted": {
          emit({ type: "compaction", id: makeId("compaction-event"), status: "completed" });
          break;
        }
        case "error": {
          const message = extractCodexErrorMessage(payload.message) ?? extractCodexErrorMessage(payload.error);
          if (message) {
            state.emittedTurnErrors.add(message.trim());
            emit({ type: "error", id: makeId("error"), message });
          }
          cancelPendingCodexTools(items, pendingTools);
          break;
        }
        case "task_complete": {
          const message = extractCodexErrorMessage(payload.error);
          if (message && !state.emittedTurnErrors.has(message.trim())) {
            emit({ type: "error", id: makeId("error"), message });
          }
          cancelPendingCodexTools(items, pendingTools);
          state.emittedTurnErrors.clear();
          break;
        }
        case "item_completed": {
          const completedPlan = extractCodexCompletedPlanItem(payload);
          if (completedPlan) {
            if (
              !state.responseProposedPlanByTurn.get(turnIdx)?.has(completedPlan.text) &&
              !state.emittedEventProposedPlans.has(completedPlan.text)
            ) {
              state.emittedEventProposedPlans.add(completedPlan.text);
              const id = makeId("plan-event", completedPlan.itemId);
              const slot = emit(buildCodexPlanToolItem(id, completedPlan.text));
              recordEmittedMirror("proposed_plan", turnIdx, slot, id, completedPlan.text);
            }
            break;
          }
          const webItem = mapCodexExtensionWebSearchItem(payload, ordinal, makeId);
          if (webItem) emit(webItem);
          break;
        }
      }
    }
  }
}

export function codexTimelineSnapshot(state: CodexTimelineState): MappedCodexTimeline {
  const items: ProviderTimelineItem[] =
    state.tombstoneCount === 0
      ? (state.items.slice() as ProviderTimelineItem[])
      : state.items.filter((item): item is ProviderTimelineItem => item !== null);
  return {
    items,
    timestamps: { ...state.timestamps },
    hasPendingToolCalls: state.pendingTools.size > 0,
    ...(state.goal.goal !== undefined ? { goal: state.goal.goal } : {}),
  };
}
