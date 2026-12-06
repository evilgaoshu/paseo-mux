import { cleanIso, cleanModel } from "../../activity.js";
import { parseJsonlRecords } from "../jsonl-tail.js";
import type { NativeTurnEnd, TranscriptSnapshot, TranscriptUsage } from "../types.js";

export type AgyStatus = "DONE" | "RUNNING" | "ERROR" | string;

export interface AgyToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface AgyMediaRef {
  mimeType?: string;
  uri?: string;
}

export interface AgyEntryBase {
  stepIndex: number;
  lineIndex: number;
  source?: string;
  status: AgyStatus;
  createdAt?: string;
}

export interface AgyUserInputEntry extends AgyEntryBase {
  type: "USER_INPUT";
  content: string;
  media?: readonly AgyMediaRef[];
}

export interface AgyPlannerResponseEntry extends AgyEntryBase {
  type: "PLANNER_RESPONSE";
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  thinking?: string;
  content?: string;
  toolCalls: readonly AgyToolCall[];
  error?: string;
}

export interface AgyGenericEntry extends AgyEntryBase {
  type: "GENERIC";
  content?: string;
  error?: string;
  media?: readonly AgyMediaRef[];
}

export interface AgyErrorMessageEntry extends AgyEntryBase {
  type: "ERROR_MESSAGE";
  error: string;
}

export type AgyEntry =
  | AgyUserInputEntry
  | AgyPlannerResponseEntry
  | AgyGenericEntry
  | AgyErrorMessageEntry;

export interface AgyUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
}

export interface AgyObservation {
  model?: string;
  thinkingLevel?: string;
  usage: AgyUsageTotals;
  transcriptUsage?: TranscriptUsage;
  turnState: TranscriptSnapshot["turnState"];
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
}

const THINKING_SUFFIX_RE = /(?:^|[-_:/])(minimal|low|medium|high|xhigh|max)$/i;

/** Extract an effort/thinking suffix from an Antigravity model ID (e.g. `gemini-4-neon-high` -> `"high"`). */
export function extractAgyThinkingLevel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const match = THINKING_SUFFIX_RE.exec(model.trim());
  return match ? match[1]!.toLowerCase() : undefined;
}

/** Resolve known context window size (in tokens) for an Antigravity model ID. */
export function agyContextWindowMaxTokens(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const normalized = model.trim().toLowerCase().replace(/^[^/]+\//, "");
  if (normalized.startsWith("gemini-") || normalized === "gemini") return 1_000_000;
  if (normalized.startsWith("claude-") || normalized === "claude") {
    return /(?:^|[-_\s[])1m(?:\]|$)/.test(normalized) ? 1_000_000 : 200_000;
  }
  if (/^(?:gpt-|o3(?:\b|[-_])|o4(?:\b|[-_]))/.test(normalized)) return 200_000;
  return undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asCount(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function parseToolCalls(raw: unknown): AgyToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: AgyToolCall[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    const name = asNonEmptyString(obj?.name);
    if (!name) continue;
    const args = asRecord(obj?.args) ?? {};
    calls.push({ name, args });
  }
  return calls;
}

function parseMedia(raw: unknown): AgyMediaRef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const media: AgyMediaRef[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const mimeType = asNonEmptyString(obj.mime_type);
    const uri = asNonEmptyString(obj.uri);
    if (mimeType || uri) media.push({ mimeType, uri });
  }
  return media.length > 0 ? media : undefined;
}

/**
 * Parse Antigravity JSONL lines into typed entries.
 * - Malformed, blank, or partial trailing lines are skipped by `parseJsonlRecords`.
 * - `SYSTEM_MESSAGE` entries are filtered out so internal envelopes never leak into chat timelines
 *   or disrupt strict FIFO `PLANNER_RESPONSE` <-> `GENERIC` pairing.
 */
export function parseAgyEntries(lines: readonly string[]): AgyEntry[] {
  const records = parseJsonlRecords(lines);
  const entries: AgyEntry[] = [];

  for (const { lineIndex, value } of records) {
    const type = asNonEmptyString(value.type);
    if (!type || type === "SYSTEM_MESSAGE") continue;

    const stepIndex = asCount(value.step_index) ?? lineIndex;
    const source = asNonEmptyString(value.source);
    const status = asNonEmptyString(value.status) ?? "DONE";
    const createdAt = cleanIso(value.created_at) ?? undefined;
    const base: AgyEntryBase = { stepIndex, lineIndex, source, status, createdAt };

    switch (type) {
      case "USER_INPUT": {
        const content = typeof value.content === "string" ? value.content : "";
        entries.push({ ...base, type: "USER_INPUT", content, media: parseMedia(value.media) });
        break;
      }
      case "PLANNER_RESPONSE": {
        entries.push({
          ...base,
          type: "PLANNER_RESPONSE",
          model: cleanModel(value.model) ?? undefined,
          inputTokens: asCount(value.input_tokens),
          outputTokens: asCount(value.output_tokens),
          cacheReadTokens: asCount(value.cache_read_tokens),
          thinking: asNonEmptyString(value.thinking),
          content: asNonEmptyString(value.content),
          toolCalls: parseToolCalls(value.tool_calls),
          error: asNonEmptyString(value.error),
        });
        break;
      }
      case "GENERIC": {
        entries.push({
          ...base,
          type: "GENERIC",
          content: typeof value.content === "string" ? value.content : undefined,
          error: asNonEmptyString(value.error),
          media: parseMedia(value.media),
        });
        break;
      }
      case "ERROR_MESSAGE": {
        const error = asNonEmptyString(value.error) ?? asNonEmptyString(value.content) ?? "Antigravity error";
        entries.push({ ...base, type: "ERROR_MESSAGE", error });
        break;
      }
      default:
        // Unknown entry types are ignored safely for forward compatibility.
        break;
    }
  }

  return entries;
}

/**
 * Antigravity tools that immediately park/end the agent's turn once their `GENERIC` result is `DONE`,
 * without emitting a trailing text-only `PLANNER_RESPONSE`.
 */
const TERMINAL_WAIT_TOOLS = new Set(["swarm_wait"]);

/**
 * Derive Antigravity turn state, model, and cumulative token usage from parsed entries.
 *
 * `SYSTEM_MESSAGE` has already been removed by `parseAgyEntries`.
 * - `USER_INPUT` opens a turn (`working`).
 * - `PLANNER_RESPONSE` with `toolCalls.length > 0` keeps the turn `working` and queues `N` expected
 *   `GENERIC` tool results (by tool name, in strict FIFO order).
 * - `GENERIC` dequeues one expected tool result: if it completes a terminal wait/park tool (e.g.
 *   `swarm_wait` with `status === "DONE"` and no remaining pending tools), the turn settles to
 *   `idle` + `completed`; otherwise the turn stays `working` while awaiting remaining tool results
 *   or the follow-up `PLANNER_RESPONSE`.
 * - `PLANNER_RESPONSE` with no tool calls settles the turn (`idle` + `completed`, or `idle` + `error`
 *   if `error` is present or `status === "ERROR"`).
 * - `ERROR_MESSAGE` settles the turn with `idle` + `lastTurnEnd: "error"`.
 */
export function observeAgyEntries(entries: readonly AgyEntry[]): AgyObservation {
  let model: string | undefined;
  const usage: AgyUsageTotals = { input: 0, output: 0, cacheRead: 0 };
  let sawUsage = false;
  let latestContextUsed: number | undefined;
  let turnState: TranscriptSnapshot["turnState"] = "idle";
  let lastTurnEnd: NativeTurnEnd | undefined;
  let lastTurnEndId: string | undefined;
  const pendingToolNames: string[] = [];

  for (const entry of entries) {
    const stepId = String(entry.stepIndex);
    switch (entry.type) {
      case "USER_INPUT": {
        pendingToolNames.length = 0;
        turnState = "working";
        lastTurnEnd = undefined;
        lastTurnEndId = undefined;
        break;
      }
      case "PLANNER_RESPONSE": {
        if (entry.model) model = entry.model;
        if (entry.inputTokens !== undefined) {
          usage.input += entry.inputTokens;
          sawUsage = true;
        }
        if (entry.outputTokens !== undefined) {
          usage.output += entry.outputTokens;
          sawUsage = true;
        }
        if (entry.cacheReadTokens !== undefined) {
          usage.cacheRead += entry.cacheReadTokens;
          sawUsage = true;
        }
        if (entry.inputTokens !== undefined || entry.cacheReadTokens !== undefined) {
          latestContextUsed = (entry.inputTokens ?? 0) + (entry.cacheReadTokens ?? 0);
        }

        if (entry.toolCalls.length > 0) {
          for (const call of entry.toolCalls) pendingToolNames.push(call.name);
          turnState = "working";
          lastTurnEnd = undefined;
          lastTurnEndId = undefined;
        } else if (entry.error || entry.status === "ERROR") {
          pendingToolNames.length = 0;
          turnState = "idle";
          lastTurnEnd = "error";
          lastTurnEndId = stepId;
        } else if (entry.status === "RUNNING") {
          turnState = "working";
          lastTurnEnd = undefined;
          lastTurnEndId = undefined;
        } else if (entry.status === "DONE") {
          pendingToolNames.length = 0;
          turnState = "idle";
          lastTurnEnd = "completed";
          lastTurnEndId = stepId;
        } else {
          turnState = "unknown";
          lastTurnEnd = undefined;
          lastTurnEndId = undefined;
        }
        break;
      }
      case "GENERIC": {
        const completedTool = pendingToolNames.shift();
        if (
          completedTool !== undefined &&
          TERMINAL_WAIT_TOOLS.has(completedTool) &&
          entry.status === "DONE" &&
          !entry.error &&
          pendingToolNames.length === 0
        ) {
          turnState = "idle";
          lastTurnEnd = "completed";
          lastTurnEndId = stepId;
        } else {
          turnState = "working";
          lastTurnEnd = undefined;
          lastTurnEndId = undefined;
        }
        break;
      }
      case "ERROR_MESSAGE": {
        pendingToolNames.length = 0;
        turnState = "idle";
        lastTurnEnd = "error";
        lastTurnEndId = stepId;
        break;
      }
    }
  }

  if (pendingToolNames.length > 0) {
    turnState = "working";
    lastTurnEnd = undefined;
    lastTurnEndId = undefined;
  }

  const thinkingLevel = extractAgyThinkingLevel(model);
  const maxTokens = agyContextWindowMaxTokens(model);
  const transcriptUsage: TranscriptUsage | undefined = sawUsage
    ? {
        inputTokens: usage.input,
        cachedInputTokens: usage.cacheRead,
        outputTokens: usage.output,
        ...(latestContextUsed !== undefined ? { contextWindowUsedTokens: latestContextUsed } : {}),
        ...(maxTokens !== undefined ? { contextWindowMaxTokens: maxTokens } : {}),
      }
    : undefined;

  return { model, thinkingLevel, usage, transcriptUsage, turnState, lastTurnEnd, lastTurnEndId };
}
