import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { GOAL_CONDITION_MAX_CHARS, GOAL_REASON_MAX_CHARS, type GoalStatus } from "../../shared/goal.js";

/** Goal mode: a condition the agent keeps working towards, turn after turn, until it is met or cleared. */
export interface GoalState {
  readonly status: GoalStatus;
  readonly condition: string;
  readonly reason?: string;
  readonly checks?: number;
}

export interface GoalSnapshot {
  /** `undefined`: the transcript says nothing about a goal. `null`: there is none. */
  readonly goal?: GoalState | null;
}

export interface GoalSupport {
  /** Optional: this agent has a goal mode Mux shows. */
  readonly goal?: {
    readonly clearCommand: string;
    /** After a Stop the goal stays active, so the next message makes the agent work towards it again. */
    readonly staysActiveAfterStop: boolean;
  };
}

/** A timeline row for a goal change. Display only: it neither starts nor ends a turn. */
export interface GoalRow {
  readonly level: "info" | "warning";
  readonly message: string;
}

const ROW_MAX_CHARS = 300;
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const boundGoalCondition = (text: string): string => cut(text, GOAL_CONDITION_MAX_CHARS);
export const boundGoalReason = (text: string): string => cut(text, GOAL_REASON_MAX_CHARS);

/** `label`, then `detail` on the same line. */
export function goalRow(label: string, detail?: string, level: GoalRow["level"] = "info"): GoalRow {
  const line = detail?.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return { level, message: cut(line ? `${label}: ${line}` : label, ROW_MAX_CHARS) };
}

export const goalRowItem = (id: string, row: GoalRow): ProviderTimelineItem => ({ type: "notification", id, ...row });
