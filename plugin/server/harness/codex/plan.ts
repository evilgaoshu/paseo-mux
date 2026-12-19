import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { bounded, nonEmptyString, record } from "./values.js";

export type CodexTodoItem = Extract<ProviderTimelineItem, { type: "todo" }>;
export type CodexTodoEntry = CodexTodoItem["items"][number];
export type CodexTodoStatus = "pending" | "in_progress" | "completed";

export function isCodexUpdatePlanTool(name: string): boolean {
  return name.toLowerCase() === "update_plan";
}

function normalizeCodexTodoStatus(value: unknown): CodexTodoStatus {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "completed") return "completed";
    if (normalized === "in_progress") return "in_progress";
    if (normalized === "pending") return "pending";
  }
  return "pending";
}

/**
 * Parse a Codex `update_plan` arguments object or `event_msg:plan_update` payload
 * (`{ explanation?: string, plan: Array<{ step: string, status: string }> }`)
 * into Paseo `todo` entries. Returns `undefined` when `plan` is missing, malformed,
 * or has no entries with a non-empty `step`.
 */
export function extractCodexPlanItems(input: unknown): CodexTodoEntry[] | undefined {
  const obj = record(input);
  if (!obj || !Array.isArray(obj.plan)) return undefined;
  const items: CodexTodoEntry[] = [];
  for (const raw of obj.plan) {
    const entry = record(raw);
    if (!entry) continue;
    const rawStep = nonEmptyString(entry.step)?.trim();
    if (!rawStep) continue;
    const text = bounded(rawStep);
    if (!text) continue;
    const status = normalizeCodexTodoStatus(entry.status);
    items.push({
      id: String(items.length),
      text,
      status,
      completed: status === "completed",
    });
  }
  return items.length > 0 ? items : undefined;
}

/** Stable comparison key for deduplicating `event_msg:plan_update` against `function_call:update_plan`. */
export function codexPlanSignature(items: readonly CodexTodoEntry[]): string {
  return JSON.stringify(items.map((item) => [item.text, item.status ?? (item.completed ? "completed" : "pending")]));
}
