import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { bounded, nonEmptyString, record } from "./values.js";

export type CodexTodoItem = Extract<ProviderTimelineItem, { type: "todo" }>;
export type CodexTodoEntry = CodexTodoItem["items"][number];
export type CodexTodoStatus = "pending" | "in_progress" | "completed";
type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

export const CODEX_PLAN_TOOL_NAME = "plan";
export const CODEX_PLAN_TEXT_LIMIT = 32_768;
export const CODEX_PLAN_TRUNCATION_MARKER = "\n\n… [plan truncated]";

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

function sliceSurrogateSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  let end = Math.min(maxLen, text.length);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

export function boundCodexPlanText(value: unknown, limit = CODEX_PLAN_TEXT_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= limit) return trimmed;
  if (limit <= CODEX_PLAN_TRUNCATION_MARKER.length) {
    return sliceSurrogateSafe(CODEX_PLAN_TRUNCATION_MARKER.trimStart(), limit);
  }
  return `${sliceSurrogateSafe(trimmed, limit - CODEX_PLAN_TRUNCATION_MARKER.length).trimEnd()}${CODEX_PLAN_TRUNCATION_MARKER}`;
}

const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const OPEN_PROPOSED_PLAN_RE = /^[ \t]*<proposed_plan>(.*)$/;
const SAME_LINE_CLOSE_RE = /^(.*)<\/proposed_plan>[ \t]*$/;
const CLOSE_PROPOSED_PLAN_RE = /^(.*?)<\/proposed_plan>[ \t]*$/;

function updateFence(line: string, fence: { char: string; len: number } | null): { char: string; len: number } | null {
  const m = FENCE_RE.exec(line);
  if (!m) return fence;
  const marker = m[1]!;
  if (!fence) {
    if (marker[0] === "`" && line.slice(m[0].length).includes("`")) return null;
    return { char: marker[0]!, len: marker.length };
  }
  return marker[0] === fence.char && marker.length >= fence.len && line.slice(m[0].length).trim() === "" ? null : fence;
}

function findProposedPlanBlock(lines: readonly string[]): { openLine: number; closeLine: number; inner: string } | null {
  let outerFence: { char: string; len: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const nextFence = updateFence(line, outerFence);
    if (nextFence !== outerFence) { outerFence = nextFence; continue; }
    if (outerFence) continue;
    const openMatch = OPEN_PROPOSED_PLAN_RE.exec(line);
    if (!openMatch) continue;
    const rest = openMatch[1]!;
    const sameLine = SAME_LINE_CLOSE_RE.exec(rest);
    if (sameLine) return { openLine: i, closeLine: i, inner: sameLine[1]! };

    let innerFence: { char: string; len: number } | null = null;
    let fallbackClose: { openLine: number; closeLine: number; inner: string } | null = null;
    for (let j = i + 1; j < lines.length; j++) {
      const closeMatch = CLOSE_PROPOSED_PLAN_RE.exec(lines[j]!);
      if (closeMatch) {
        const match = { openLine: i, closeLine: j, inner: [rest, ...lines.slice(i + 1, j), closeMatch[1]!].join("\n") };
        if (!innerFence) return match;
        fallbackClose ??= match;
      }
      innerFence = updateFence(lines[j]!, innerFence);
    }
    if (fallbackClose) return fallbackClose;
  }
  return null;
}

/** Extract a standalone `<proposed_plan>...</proposed_plan>` block and any remaining outer prose. */
export function extractCodexProposedPlanFromText(text: string): { planText: string; proseText?: string } | null {
  if (!text.includes("<proposed_plan>")) return null;
  const lines = text.split(/\r?\n/);
  const match = findProposedPlanBlock(lines);
  if (!match) return null;
  const planText = boundCodexPlanText(match.inner);
  if (planText === undefined) return null;
  const before = lines.slice(0, match.openLine).join("\n").trimEnd();
  const after = lines.slice(match.closeLine + 1).join("\n").trimStart();
  const proseText = (before && after ? `${before}\n\n${after}` : (before || after)).trim();
  return { planText, ...(proseText ? { proseText } : {}) };
}

/** Strip standalone `<proposed_plan>` blocks (including unclosed trailing blocks) before overview excerpting. */
export function stripCodexProposedPlanForSummary(text: string): string {
  if (!text.includes("<proposed_plan>")) return text;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let outerFence: { char: string; len: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const nextFence = updateFence(line, outerFence);
    if (nextFence !== outerFence) { outerFence = nextFence; kept.push(line); continue; }
    if (!outerFence && OPEN_PROPOSED_PLAN_RE.test(line)) {
      const match = findProposedPlanBlock(lines.slice(i));
      if (match && match.openLine === 0) { i += match.closeLine; continue; }
      break;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

export function extractCodexCompletedPlanItem(payload: Record<string, unknown>): { itemId?: string; text: string } | null {
  const item = record(payload.item);
  if (item?.type !== "Plan") return null;
  const text = boundCodexPlanText(item.text);
  if (text === undefined) return null;
  const itemId = nonEmptyString(item.id);
  return { ...(itemId ? { itemId } : {}), text };
}

export function buildCodexPlanToolItem(id: string, text: string): ToolItem {
  return {
    type: "tool_call",
    id,
    callId: id,
    name: CODEX_PLAN_TOOL_NAME,
    detail: { type: "plan", text },
    status: "completed",
    error: null,
  };
}
