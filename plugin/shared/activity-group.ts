import { z } from "zod";

/**
 * Compact Mode A timeline row: collapses consecutive thinking and exploratory/command tool calls
 * between chat messages into a single expandable row. Shared by server (emits) and client (renders).
 */
export const ACTIVITY_GROUP_PLUGIN_ID = "paseo-mux";
export const ACTIVITY_GROUP_KIND = "mux-activity-group";
export const ACTIVITY_GROUP_VERSION = 1;

export const ActivityStepKindSchema = z.enum([
  "thinking",
  "command",
  "read",
  "search",
  "fetch",
  "tool",
]);
export type ActivityStepKind = z.infer<typeof ActivityStepKindSchema>;

export const ActivityStepStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "canceled",
]);
export type ActivityStepStatus = z.infer<typeof ActivityStepStatusSchema>;

export const ActivityStepSchema = z.object({
  id: z.string(),
  kind: ActivityStepKindSchema,
  status: ActivityStepStatusSchema,
  /** Short readable one-line title (relative file path, toolSummary or trimmed command, query, or thinking snippet). */
  label: z.string(),
  /** Optional secondary line (e.g. full command when label is toolSummary, or line range). */
  subtitle: z.string().optional(),
  /** Optional expandable detail body (stdout/output, thinking text, error text). */
  detail: z.string().optional(),
  /** Optional error summary when status === "failed". */
  error: z.string().optional(),
  /** Optional exit code for shell commands. */
  exitCode: z.number().int().nullable().optional(),
});
export type ActivityStep = z.infer<typeof ActivityStepSchema>;

export const ActivityGroupCountsSchema = z.object({
  thinking: z.number().int().nonnegative(),
  command: z.number().int().nonnegative(),
  read: z.number().int().nonnegative(),
  search: z.number().int().nonnegative(),
  fetch: z.number().int().nonnegative(),
  tool: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type ActivityGroupCounts = z.infer<typeof ActivityGroupCountsSchema>;

export const ActivityGroupDataSchema = z.object({
  status: z.enum(["running", "completed", "failed"]),
  counts: ActivityGroupCountsSchema,
  /** Duration in milliseconds between the first and last timestamped item in the group. */
  durationMs: z.number().int().nonnegative().optional(),
  /** Preview of the most recent non-thinking step (or thinking snippet when thinking-only). */
  latestLabel: z.string().optional(),
  /** Number of steps omitted from `steps` when the group exceeded the payload step cap. */
  omittedSteps: z.number().int().nonnegative().optional(),
  steps: z.array(ActivityStepSchema),
});
export type ActivityGroupData = z.infer<typeof ActivityGroupDataSchema>;

/** Format an elapsed duration in compact human form (e.g. `12s`, `5m 53s`, `1h 2m`). */
export function formatActivityDuration(durationMs: number | undefined): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 1_000) return null;
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Build the compact action count segment (excludes thinking; e.g. `27 commands, 2 reads`). */
export function formatActivityActionCounts(counts: ActivityGroupCounts): string {
  const parts: string[] = [];
  if (counts.command > 0) parts.push(plural(counts.command, "command", "commands"));
  if (counts.read > 0) parts.push(plural(counts.read, "read", "reads"));
  if (counts.search > 0) parts.push(plural(counts.search, "search", "searches"));
  if (counts.fetch > 0) parts.push(plural(counts.fetch, "fetch", "fetches"));
  if (counts.tool > 0) parts.push(plural(counts.tool, "action", "actions"));
  return parts.join(", ");
}

export interface ActivityGroupSummary {
  /** Primary collapsed summary line (e.g. `Thought 5m 53s · 27 commands, 2 reads`). */
  primary: string;
  /** Optional inline/trailing hint (latest command while running, or command hint for small non-thinking groups). */
  secondary?: string;
  /** Optional failure badge text (e.g. `1 failed`). */
  failedText?: string;
}

/** Compute the single-line Mode A summary shown when an activity group is collapsed. */
export function summarizeActivityGroup(data: ActivityGroupData): ActivityGroupSummary {
  const duration = formatActivityDuration(data.durationMs);
  const actionCounts = formatActivityActionCounts(data.counts);
  const totalActions =
    data.counts.command + data.counts.read + data.counts.search + data.counts.fetch + data.counts.tool;
  const failedText = data.counts.failed > 0 ? `${data.counts.failed} failed` : undefined;

  if (data.status === "running") {
    const segments: string[] = [];
    if (totalActions === 0 && data.counts.thinking > 0) {
      segments.push(duration ? `Thinking · ${duration}` : "Thinking");
    } else {
      segments.push("Working");
      if (duration) segments.push(duration);
      if (actionCounts) segments.push(actionCounts);
    }
    return {
      primary: segments.join(" · "),
      ...(data.latestLabel ? { secondary: data.latestLabel } : {}),
      ...(failedText ? { failedText } : {}),
    };
  }

  const segments: string[] = [];
  if (data.counts.thinking > 0) {
    if (duration) {
      segments.push(`Thought ${duration}`);
    } else if (totalActions === 0) {
      segments.push(data.counts.thinking === 1 ? "Thought" : `Thought (${data.counts.thinking} blocks)`);
    } else {
      segments.push("Thought");
    }
    if (actionCounts) segments.push(actionCounts);
  } else if (actionCounts) {
    segments.push(actionCounts);
    if (duration) segments.push(duration);
  } else {
    segments.push("Activity");
  }

  // Show a concise trailing hint for small action-only groups (e.g. `2 commands · npm test`) or single-step groups.
  const showSecondary =
    Boolean(data.latestLabel) &&
    ((data.counts.thinking === 0 && totalActions > 0 && totalActions <= 2) ||
      (totalActions === 0 && data.counts.thinking > 0));

  return {
    primary: segments.join(" · "),
    ...(showSecondary && data.latestLabel ? { secondary: data.latestLabel } : {}),
    ...(failedText ? { failedText } : {}),
  };
}
