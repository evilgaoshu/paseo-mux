import { cleanIso, cleanModel, cleanSummaryText, laterIso } from "../../activity.js";
import type { TranscriptSummary } from "../types.js";
import { extractCodexUserMessageText, isCodexGoalContextOutput } from "./message-text.js";
import { stripCodexProposedPlanForSummary } from "./plan.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function extractCodexAssistantExcerpt(content: unknown): string | null {
  if (typeof content === "string") return cleanSummaryText(stripCodexProposedPlanForSummary(content));
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (
      part &&
      typeof part.text === "string" &&
      (part.type === "output_text" || part.type === "input_text" || part.type === "text" || part.type === undefined)
    ) {
      if (part.text) parts.push(part.text);
    }
  }
  if (parts.length === 0) return null;
  return cleanSummaryText(stripCodexProposedPlanForSummary(parts.join("\n")));
}

function modelFromContext(payload: Record<string, unknown>): string | null {
  const direct = cleanModel(payload.model);
  if (direct) return direct;
  const collab = record(payload.collaboration_mode);
  const collabSettings = record(collab?.settings);
  return cleanModel(collab?.model) ?? cleanModel(collabSettings?.model);
}

/**
 * Pure JSONL line folder for Codex rollout files (`rollout-*.jsonl`).
 * Extracts session start time, newest assistant/user activity timestamps, and active model.
 */
export function foldCodexTranscriptLines(previous: TranscriptSummary, lines: Iterable<string>): TranscriptSummary {
  const next: TranscriptSummary = { ...previous };
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const at = cleanIso(entry.timestamp);
    const payload = record(entry.payload);

    if (entry.type === "session_meta") {
      const metaAt = cleanIso(payload?.timestamp) ?? at;
      if (metaAt && !next.sessionStartedAt) next.sessionStartedAt = metaAt;
      continue;
    }

    if (entry.type === "turn_context" && payload) {
      const model = modelFromContext(payload);
      if (model) next.model = model;
      continue;
    }

    if (entry.type === "response_item" && payload) {
      const itemType = payload.type;
      if (itemType === "message") {
        if (payload.role === "assistant") {
          next.lastAssistantAt = laterIso(next.lastAssistantAt, at);
          const excerpt = extractCodexAssistantExcerpt(payload.content);
          if (excerpt) {
            next.lastAssistantExcerpt = excerpt;
            next.lastAssistantExcerptAt = at;
          }
        } else if (payload.role === "user" && extractCodexUserMessageText(payload.content, payload.internal_chat_message_metadata_passthrough)) {
          next.lastUserAt = laterIso(next.lastUserAt, at);
        }
      } else if (itemType === "function_call" || itemType === "custom_tool_call" || itemType === "local_shell_call" || itemType === "reasoning") {
        next.lastAssistantAt = laterIso(next.lastAssistantAt, at);
      } else if ((itemType === "function_call_output" || itemType === "custom_tool_call_output") && !isCodexGoalContextOutput(payload)) {
        next.lastUserAt = laterIso(next.lastUserAt, at);
      }
      continue;
    }

    if (entry.type === "event_msg" && payload) {
      const eventType = payload.type;
      if (eventType === "thread_settings_applied") {
        const settings = record(payload.thread_settings);
        const model = settings ? modelFromContext(settings) : null;
        if (model) next.model = model;
      } else if (eventType === "user_message") {
        next.lastUserAt = laterIso(next.lastUserAt, at);
      } else if (eventType === "agent_message") {
        next.lastAssistantAt = laterIso(next.lastAssistantAt, at);
        const excerpt =
          (typeof payload.message === "string" ? cleanSummaryText(stripCodexProposedPlanForSummary(payload.message)) : null) ??
          (typeof payload.text === "string" ? cleanSummaryText(stripCodexProposedPlanForSummary(payload.text)) : null);
        if (excerpt) {
          next.lastAssistantExcerpt = excerpt;
          next.lastAssistantExcerptAt = at;
        }
      } else if (eventType === "task_complete") {
        next.lastAssistantAt = laterIso(next.lastAssistantAt, at);
      }
    }
  }
  return next;
}
