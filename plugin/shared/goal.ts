import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** `limited`: the agent stopped at a usage or budget limit. No goal is `null`, never a status. */
export const goalStatusSchema = z.enum(["active", "paused", "blocked", "limited"]);
export type GoalStatus = z.infer<typeof goalStatusSchema>;

export const GOAL_CONDITION_MAX_CHARS = 4000;
export const GOAL_REASON_MAX_CHARS = 2000;

export const goalDetailSchema = z.object({
  status: goalStatusSchema,
  condition: z.string().max(GOAL_CONDITION_MAX_CHARS),
  /** Why the last check did not pass. */
  reason: z.string().max(GOAL_REASON_MAX_CHARS).optional(),
  checks: z.number().int().min(0).optional(),
  /** Sent as an ordinary message to clear the goal. */
  clearCommand: z.string(),
  /** Why clearing cannot be sent right now; never contains condition or reason text. */
  unavailable: z.string().optional(),
});
export type GoalDetail = z.infer<typeof goalDetailSchema>;

/** The condition and reason are chat content: they travel only here and in timeline rows. */
export const muxGoalGetRpc = defineRpc({
  name: "mux.goal.get",
  input: z.object({ agentId: z.string() }),
  output: goalDetailSchema.nullable(),
});
