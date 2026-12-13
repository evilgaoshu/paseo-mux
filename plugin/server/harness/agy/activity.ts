import { cleanIso, cleanModel, cleanSummaryText, laterIso } from "../../activity.js";
import type { TranscriptSummary } from "../types.js";
import { asCount, asNonEmptyString } from "./transcript.js";

export interface AgyActivityUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

/**
 * Pure JSONL line folder for Antigravity transcripts, used by `TranscriptSummaryCache`
 * to compute overview activity timestamps and active model without loading the whole file.
 */
export function foldAgyTranscriptLines(previous: TranscriptSummary, lines: Iterable<string>): TranscriptSummary {
  const next: TranscriptSummary = { ...previous };
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = asNonEmptyString(entry.type);
    if (!type) continue;
    const at = cleanIso(entry.created_at);
    if (at && !next.sessionStartedAt) next.sessionStartedAt = at;

    if (type === "USER_INPUT" || type === "GENERIC") {
      next.lastUserAt = laterIso(next.lastUserAt, at);
    } else if (type === "PLANNER_RESPONSE") {
      next.lastAssistantAt = laterIso(next.lastAssistantAt, at);
      const model = cleanModel(entry.model);
      if (model) next.model = model;
      const excerpt = cleanSummaryText(entry.content);
      if (excerpt) {
        next.lastAssistantExcerpt = excerpt;
        next.lastAssistantExcerptAt = at;
      }
    }
  }
  return next;
}

/**
 * Pure JSONL line folder for Antigravity model and token counts (`input_tokens`, `output_tokens`,
 * `cache_read_tokens` from `PLANNER_RESPONSE` entries).
 */
export function foldAgyUsageLines(
  previous: AgyActivityUsage = { model: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
  lines: Iterable<string>,
): AgyActivityUsage {
  const next: AgyActivityUsage = { ...previous };
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type !== "PLANNER_RESPONSE") continue;
    const model = cleanModel(entry.model);
    if (model) next.model = model;
    next.inputTokens += asCount(entry.input_tokens) ?? 0;
    next.outputTokens += asCount(entry.output_tokens) ?? 0;
    next.cacheReadTokens += asCount(entry.cache_read_tokens) ?? 0;
  }
  return next;
}
