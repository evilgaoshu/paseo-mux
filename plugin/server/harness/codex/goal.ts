import type { GoalStatus } from "../../../shared/goal.js";
import type { JsonlRecord } from "../jsonl-tail.js";
import { boundGoalCondition, goalRow, type GoalRow, type GoalState } from "../goal-types.js";
import { nonEmptyString, record } from "./values.js";

export interface CodexGoalState {
  /** `undefined`: no evidence yet. `null`: no goal. */
  goal?: GoalState | null;
  /** `goals.create_goal` and `goals.update_goal` calls whose output has not been read. */
  readonly calls: Set<string>;
}

export const createCodexGoalState = (): CodexGoalState => ({ calls: new Set() });

const USER_GOAL_RE = /^<codex_internal_context source="user_goal">\n([\s\S]*?)\n<\/codex_internal_context>$/;
const STATUSES: Readonly<Record<string, GoalStatus | "complete">> = {
  active: "active",
  paused: "paused",
  blocked: "blocked",
  usageLimited: "limited",
  budgetLimited: "limited",
  complete: "complete",
};

interface GoalUpdate {
  readonly objective?: unknown;
  readonly status?: unknown;
}

function json(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Apply a set or status change. Returns a row only for a real change, so records that repeat each other give one. */
function apply(state: CodexGoalState, update: GoalUpdate | undefined): GoalRow | undefined {
  const status = typeof update?.status === "string" ? STATUSES[update.status] : undefined;
  if (!status) return undefined;
  const previous = state.goal;
  if (status === "complete") {
    state.goal = null;
    return previous === null ? undefined : goalRow("Goal complete");
  }
  const objective = nonEmptyString(update?.objective);
  const condition = objective ? boundGoalCondition(objective) : previous?.condition;
  // A status for a goal whose objective is not known yet: the event that follows names it.
  if (!condition) return undefined;
  state.goal = { status, condition };
  if (previous?.condition !== condition) return goalRow("Goal set", condition);
  if (previous.status === status) return undefined;
  if (status === "active") return goalRow("Goal resumed");
  if (status === "paused") return goalRow("Goal paused");
  return goalRow(status === "blocked" ? "Goal blocked" : "Goal limit reached", undefined, "warning");
}

/**
 * The `user_goal` message Codex records for a change the user made. It counts only with the host's own annotation
 * (or, without any annotation, as the whole wrapped text): the same words typed by a user are never a goal change.
 */
function userGoalBody(payload: Record<string, unknown>): string | undefined {
  const kinds = record(payload.internal_chat_message_metadata_passthrough)?.content_item_kinds;
  if (Array.isArray(kinds) && !(kinds.length === 1 && String(kinds[0]).startsWith("user.goal"))) return undefined;
  const content = payload.content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  return USER_GOAL_RE.exec(String(record(content[0])?.text ?? ""))?.[1];
}

function applyUserGoal(state: CodexGoalState, body: string): GoalRow | undefined {
  if (body === "User cleared the goal.") {
    // Recorded even when there was no goal, so it is a change only if one was seen.
    const had = Boolean(state.goal);
    state.goal = null;
    return had ? goalRow("Goal cleared") : undefined;
  }
  const set = /^User set the goal: (.*)$/m.exec(body)?.[1];
  const objective = set === undefined ? undefined : json(set);
  // An objective too long for this record is omitted here and named by the event that follows.
  if (set !== undefined && typeof objective !== "string") return undefined;
  return apply(state, { objective, status: json(/^User set goal status: (".*")\.$/m.exec(body)?.[1]) });
}

/**
 * Fold one rollout record. What the model does itself (a goal it creates, completes or finds blocked) is recorded only as
 * its `goals.create_goal` and `goals.update_goal` calls and their outputs.
 */
export function foldCodexGoal(state: CodexGoalState, rec: JsonlRecord): GoalRow | undefined {
  const entry = rec.value;
  const payload = record(entry.payload);
  if (!payload) return undefined;
  if (entry.type === "event_msg") {
    return payload.type === "thread_goal_updated" ? apply(state, record(payload.goal)) : undefined;
  }
  if (entry.type !== "response_item") return undefined;
  if (payload.type === "message" && payload.role === "user") {
    const body = userGoalBody(payload);
    return body === undefined ? undefined : applyUserGoal(state, body);
  }
  const callId = nonEmptyString(payload.call_id);
  if (!callId) return undefined;
  if (payload.type === "function_call" && payload.namespace === "goals" && (payload.name === "create_goal" || payload.name === "update_goal")) {
    state.calls.add(callId);
  } else if (payload.type === "function_call_output" && state.calls.delete(callId)) {
    return apply(state, record(record(json(payload.output))?.goal));
  }
  return undefined;
}
