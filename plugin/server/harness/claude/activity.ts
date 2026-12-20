import { cleanIso, cleanModel, cleanSummaryText, laterIso } from "../../activity.js";
import type { TranscriptSummary } from "../types.js";
import { isSyntheticUserEntryText } from "./transcript-entry.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function extractClaudeAssistantExcerpt(content: unknown): string | null {
  if (typeof content === "string") return cleanSummaryText(content);
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (part?.type === "text" && typeof part.text === "string") {
      const cleaned = cleanSummaryText(part.text, Number.MAX_SAFE_INTEGER);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.length > 0 ? cleanSummaryText(parts.join(" ")) : null;
}

/**
 * Pure JSONL line folder for Claude Code transcripts used by `TranscriptSummaryCache` for overview facts.
 * Extracts session start time, latest user/assistant timestamps, and active model while skipping sidechain
 * subagent lines and malformed/partial trailing writes.
 */
export function foldClaudeTranscriptLines(previous: TranscriptSummary, lines: Iterable<string>): TranscriptSummary {
  const next: TranscriptSummary = { ...previous };
  for (const line of lines) {
    if (!line?.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.isSidechain === true) continue;

    const at = cleanIso(entry.timestamp);
    if (at && !next.sessionStartedAt) next.sessionStartedAt = at;

    switch (entry.type) {
      case "user": {
        const message = record(entry.message);
        const content = message?.content;
        const hasToolResult =
          Array.isArray(content) && content.some((block) => record(block)?.type === "tool_result");
        if (!hasToolResult) {
          if (entry.isMeta === true || entry.isCompactSummary === true) break;
          if (entry.rowSource === "harness") break;
          if (typeof content === "string" && isSyntheticUserEntryText(entry, content)) break;
        }
        next.lastUserAt = laterIso(next.lastUserAt, at);
        break;
      }
      case "attachment": {
        const attachment = record(entry.attachment);
        if (attachment?.type === "queued_command" && attachment.commandMode === "prompt") {
          next.lastUserAt = laterIso(next.lastUserAt, at);
        }
        break;
      }
      case "assistant": {
        next.lastAssistantAt = laterIso(next.lastAssistantAt, at);
        const message = record(entry.message);
        const recorded = cleanModel(message?.model);
        if (recorded) next.model = recorded;
        const isApiError =
          entry.isApiErrorMessage === true ||
          (typeof entry.error === "string" && entry.error.trim().length > 0);
        if (!isApiError) {
          const excerpt = extractClaudeAssistantExcerpt(message?.content);
          if (excerpt) {
            next.lastAssistantExcerpt = excerpt;
            next.lastAssistantExcerptAt = at;
          }
        }
        break;
      }
      case "api-request": {
        const params = record(entry.params);
        const recorded = cleanModel(params?.model);
        if (recorded) next.model = recorded;
        break;
      }
      case "cost-state": {
        if (!next.model) {
          const modelUsage = record(entry.modelUsage);
          const keys = modelUsage ? Object.keys(modelUsage) : [];
          if (keys.length === 1) {
            const recorded = cleanModel(keys[0]);
            if (recorded) next.model = recorded;
          }
        }
        break;
      }
    }
  }
  return next;
}
