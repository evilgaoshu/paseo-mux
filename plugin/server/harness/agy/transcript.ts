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
export function parseAgyEntries(lines: readonly string[], startLineIndex = 0): AgyEntry[] {
  const records = parseJsonlRecords(lines, startLineIndex);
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
export interface AgyObservationState {
  model?: string;
  usage: AgyUsageTotals;
  sawUsage: boolean;
  latestContextUsed?: number;
  turnState: TranscriptSnapshot["turnState"];
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  pendingToolNames: string[];
  pendingHead: number;
}

export function createAgyObservationState(): AgyObservationState {
  return {
    usage: { input: 0, output: 0, cacheRead: 0 },
    sawUsage: false,
    turnState: "idle",
    pendingToolNames: [],
    pendingHead: 0,
  };
}

export function foldAgyObservation(state: AgyObservationState, entries: readonly AgyEntry[]): void {
  const clearPending = () => {
    state.pendingToolNames.length = 0;
    state.pendingHead = 0;
  };
  const shiftPending = (): string | undefined => {
    if (state.pendingHead >= state.pendingToolNames.length) return undefined;
    const tool = state.pendingToolNames[state.pendingHead++];
    if (state.pendingHead > 64 && state.pendingHead * 2 >= state.pendingToolNames.length) {
      state.pendingToolNames = state.pendingToolNames.slice(state.pendingHead);
      state.pendingHead = 0;
    }
    return tool;
  };

  for (const entry of entries) {
    const stepId = String(entry.stepIndex);
    switch (entry.type) {
      case "USER_INPUT": {
        clearPending();
        state.turnState = "working";
        state.lastTurnEnd = undefined;
        state.lastTurnEndId = undefined;
        break;
      }
      case "PLANNER_RESPONSE": {
        if (entry.model) state.model = entry.model;
        if (entry.inputTokens !== undefined) {
          state.usage.input += entry.inputTokens;
          state.sawUsage = true;
        }
        if (entry.outputTokens !== undefined) {
          state.usage.output += entry.outputTokens;
          state.sawUsage = true;
        }
        if (entry.cacheReadTokens !== undefined) {
          state.usage.cacheRead += entry.cacheReadTokens;
          state.sawUsage = true;
        }
        if (entry.inputTokens !== undefined || entry.cacheReadTokens !== undefined) {
          state.latestContextUsed = (entry.inputTokens ?? 0) + (entry.cacheReadTokens ?? 0);
        }

        if (entry.toolCalls.length > 0) {
          for (const call of entry.toolCalls) state.pendingToolNames.push(call.name);
          state.turnState = "working";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        } else if (entry.error || entry.status === "ERROR") {
          clearPending();
          state.turnState = "idle";
          state.lastTurnEnd = "error";
          state.lastTurnEndId = stepId;
        } else if (entry.status === "RUNNING") {
          state.turnState = "working";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        } else if (entry.status === "DONE") {
          clearPending();
          state.turnState = "idle";
          state.lastTurnEnd = "completed";
          state.lastTurnEndId = stepId;
        } else {
          state.turnState = "unknown";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        }
        break;
      }
      case "GENERIC": {
        const completedTool = shiftPending();
        const remaining = state.pendingToolNames.length - state.pendingHead;
        if (
          completedTool !== undefined &&
          TERMINAL_WAIT_TOOLS.has(completedTool) &&
          entry.status === "DONE" &&
          !entry.error &&
          remaining === 0
        ) {
          state.turnState = "idle";
          state.lastTurnEnd = "completed";
          state.lastTurnEndId = stepId;
        } else {
          state.turnState = "working";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        }
        break;
      }
      case "ERROR_MESSAGE": {
        clearPending();
        state.turnState = "idle";
        state.lastTurnEnd = "error";
        state.lastTurnEndId = stepId;
        break;
      }
    }
  }
}

export function agyObservationFromState(state: AgyObservationState): AgyObservation {
  const hasPending = state.pendingToolNames.length > state.pendingHead;
  const turnState: TranscriptSnapshot["turnState"] = hasPending ? "working" : state.turnState;
  const lastTurnEnd: NativeTurnEnd | undefined = hasPending ? undefined : state.lastTurnEnd;
  const lastTurnEndId: string | undefined = hasPending ? undefined : state.lastTurnEndId;

  const thinkingLevel = extractAgyThinkingLevel(state.model);
  const maxTokens = agyContextWindowMaxTokens(state.model);
  const usage: AgyUsageTotals = { ...state.usage };
  const transcriptUsage: TranscriptUsage | undefined = state.sawUsage
    ? {
        inputTokens: usage.input,
        cachedInputTokens: usage.cacheRead,
        outputTokens: usage.output,
        ...(state.latestContextUsed !== undefined ? { contextWindowUsedTokens: state.latestContextUsed } : {}),
        ...(maxTokens !== undefined ? { contextWindowMaxTokens: maxTokens } : {}),
      }
    : undefined;

  return { model: state.model, thinkingLevel, usage, transcriptUsage, turnState, lastTurnEnd, lastTurnEndId };
}

export function observeAgyEntries(entries: readonly AgyEntry[]): AgyObservation {
  const state = createAgyObservationState();
  foldAgyObservation(state, entries);
  return agyObservationFromState(state);
}
