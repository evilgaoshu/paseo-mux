import { boundGoalCondition, boundGoalReason, goalRow, type GoalRow, type GoalState } from "../goal-types.js";

const PAUSED_PREFIX = "Goal paused ·";

/**
 * Claude Code records `/goal` as `goal_status` attachments: `sentinel` when it is set (again after a compaction) or
 * cleared, else one per check of the condition. The goal survives `claude --resume`, which writes nothing.
 * Returns `null` for an unknown shape; no `row` when the record changes nothing worth telling. `midTurn`: set while
 * Claude is working, when Claude Code records no `/goal` command, so a row is all that says a goal was set.
 * `compacted`: no reply since a compaction, so a set record of the current condition is the same goal written again;
 * otherwise the user set it anew.
 */
export function foldClaudeGoal(
  previous: GoalState | null | undefined,
  attachment: Record<string, unknown>,
  { midTurn = false, compacted = false }: { readonly midTurn?: boolean; readonly compacted?: boolean } = {},
): { readonly goal: GoalState | null; readonly row?: GoalRow } | null {
  const { met, sentinel, failed, condition, reason, iterations } = attachment;
  if (typeof met !== "boolean" || typeof condition !== "string" || !condition) return null;
  const text = boundGoalCondition(condition);
  const why = typeof reason === "string" && reason ? boundGoalReason(reason) : undefined;
  if (sentinel === true) {
    if (met) return { goal: null, row: goalRow("Goal cleared") };
    if (compacted) return { goal: previous?.condition === text ? previous : { status: "active", condition: text, checks: 0 } };
    return {
      goal: { status: "active", condition: text, checks: 0 },
      ...(midTurn ? { row: goalRow("Goal set", text) } : {}),
    };
  }
  const checks = (previous?.condition === text ? (previous.checks ?? 0) : 0) + 1;
  // The checker found that the condition can never hold: Claude Code drops the goal.
  if (failed === true) return { goal: null, row: goalRow("Goal could not be achieved", why, "warning") };
  if (met) {
    const total = typeof iterations === "number" && Number.isSafeInteger(iterations) && iterations > 0 ? iterations : checks;
    return { goal: null, row: goalRow(`Goal met after ${total} ${total === 1 ? "check" : "checks"}`, why) };
  }
  return {
    goal: { status: "active", condition: text, checks, ...(why ? { reason: why } : {}) },
    row: goalRow("Goal not met yet", why),
  };
}

/**
 * After several unmet checks in one turn Claude Code pauses the goal itself and writes only this system notice. The next
 * message makes it active again, which no record says (see `resumeClaudeGoal`). `null` for any other system entry.
 */
export function foldClaudeGoalPause(
  previous: GoalState | null | undefined,
  entry: Record<string, unknown>,
): { readonly goal: GoalState; readonly row: GoalRow } | null {
  const { subtype, content } = entry;
  if (!previous || subtype !== "informational" || typeof content !== "string") return null;
  if (!content.startsWith(PAUSED_PREFIX)) return null;
  return { goal: { ...previous, status: "paused" }, row: goalRow("Goal paused", content.slice(PAUSED_PREFIX.length).trim()) };
}

/**
 * A paused goal is active again once Claude answers. Not on the user's row: a `!` command or a local command makes one
 * without starting a turn. Claude Code's own stand-in replies (`<synthetic>`, API errors) are no answer.
 */
export function resumeClaudeGoal(
  previous: GoalState | null | undefined,
  entry: Record<string, unknown>,
): GoalState | null | undefined {
  if (previous?.status !== "paused" || entry.isApiErrorMessage === true) return previous;
  const model = (entry.message as Record<string, unknown> | undefined)?.model;
  return model === "<synthetic>" ? previous : { ...previous, status: "active" };
}
