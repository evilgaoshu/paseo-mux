import { cleanModel } from "../../activity.js";
import {
  parseJsonlRecords,
  type IncrementalJsonlParser,
  type JsonlRecord,
  type ParsedJsonlSnapshot,
} from "../jsonl-tail.js";
import type { NativeTurnEnd, QuotaSnapshot, QuotaWindow, TranscriptUsage } from "../types.js";
import { extractCodexUserMessageText, isCodexGoalContextOutput } from "./message-text.js";
import { resolveCodexPermissionFromRecord } from "./modes.js";
import {
  codexTimelineSnapshot,
  createCodexTimelineState,
  foldCodexTimeline,
  type CodexTimelineState,
} from "./timeline-fold.js";
import { mapCodexRecordsToProviderItems } from "./to-provider-items.js";
import { extractCodexErrorMessage, nonEmptyString, record } from "./values.js";

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function posInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

/** Fallback context-window sizes for Codex / OpenAI models when `model_context_window` is absent. */
export function codexContextWindowForModel(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const bare = model.toLowerCase().replace(/^[^/]+\//, "");
  if (bare.startsWith("gpt-4.1")) return 1_000_000;
  if (bare.startsWith("gpt-4o")) return 128_000;
  if (bare.startsWith("gpt-5") && bare.includes("codex")) return 272_000;
  if (bare.startsWith("gpt-5")) return 400_000;
  if (/^(?:o1|o3|o4|codex)/.test(bare)) return 200_000;
  return undefined;
}

function extractContextUsed(bucket: Record<string, unknown> | undefined): number | undefined {
  if (!bucket) return undefined;
  const total = nonNegInt(bucket.total_tokens);
  if (total !== undefined) return total;
  const input = nonNegInt(bucket.input_tokens);
  const cached = nonNegInt(bucket.cached_input_tokens);
  if (input !== undefined || cached !== undefined) {
    return (input ?? 0) + (cached ?? 0);
  }
  return undefined;
}

function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 1_000_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
      }
      return undefined;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function clampPercent(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, value));
}

function parseCodexRateLimitBucket(bucket: Record<string, unknown> | undefined): {
  slot: "fiveHour" | "weekly";
  window: QuotaWindow;
} | undefined {
  if (!bucket) return undefined;
  const usedPercent = clampPercent(bucket.used_percent);
  const windowMinutes = posInt(bucket.window_minutes);
  if (usedPercent === undefined || windowMinutes === undefined) return undefined;
  const slot = windowMinutes <= 360 ? "fiveHour" : windowMinutes >= 1440 ? "weekly" : undefined;
  if (!slot) return undefined;
  const resetsAt = toEpochMs(bucket.resets_at);
  return {
    slot,
    window: {
      usedPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    },
  };
}

/**
 * Extract the newest passive 5-hour / weekly Codex quota windows from `event_msg` `token_count`
 * `payload.rate_limits` records (present even when `payload.info` is null).
 */
export function readCodexQuota(records: readonly JsonlRecord[]): QuotaSnapshot | undefined {
  let fiveHour: QuotaWindow | undefined;
  let weekly: QuotaWindow | undefined;
  let updatedAt: string | undefined;

  for (const rec of records) {
    const entry = rec.value;
    if (entry.type !== "event_msg") continue;
    const payload = record(entry.payload);
    if (payload?.type !== "token_count") continue;
    const rateLimits = record(payload.rate_limits);
    if (!rateLimits) continue;

    let sawBucket = false;
    for (const candidate of [record(rateLimits.primary), record(rateLimits.secondary)]) {
      const parsed = parseCodexRateLimitBucket(candidate);
      if (!parsed) continue;
      sawBucket = true;
      if (parsed.slot === "fiveHour") fiveHour = parsed.window;
      else weekly = parsed.window;
    }
    if (sawBucket) {
      const ts = nonEmptyString(entry.timestamp);
      if (ts) updatedAt = ts;
    }
  }

  if (!fiveHour && !weekly) return undefined;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function readCodexUsage(records: readonly JsonlRecord[], model: string | undefined): TranscriptUsage | undefined {
  let inputTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let outputTokens: number | undefined;
  let contextWindowUsedTokens: number | undefined;
  let contextWindowMaxTokens: number | undefined;

  for (const rec of records) {
    const entry = rec.value;
    const payload = record(entry.payload);
    if (!payload) continue;

    if (entry.type === "event_msg" && payload.type === "task_started") {
      const win = posInt(payload.model_context_window);
      if (win !== undefined) contextWindowMaxTokens = win;
      continue;
    }

    if (entry.type === "event_msg" && payload.type === "token_count") {
      const info = record(payload.info);
      if (!info) continue;
      const win = posInt(info.model_context_window);
      if (win !== undefined) contextWindowMaxTokens = win;

      const last = record(info.last_token_usage);
      const lastUsed = extractContextUsed(last);
      if (lastUsed !== undefined) contextWindowUsedTokens = lastUsed;

      const total = record(info.total_token_usage);
      if (total) {
        const inp = nonNegInt(total.input_tokens);
        const cached = nonNegInt(total.cached_input_tokens);
        const out = nonNegInt(total.output_tokens);
        if (inp !== undefined) inputTokens = inp;
        if (cached !== undefined) cachedInputTokens = cached;
        if (out !== undefined) outputTokens = out;
      }
      continue;
    }

    if (entry.type === "token_usage_record") {
      const thread = record(payload.thread_token_usage);
      if (thread) {
        const inp = nonNegInt(thread.input_tokens);
        const cached = nonNegInt(thread.cached_input_tokens);
        const out = nonNegInt(thread.output_tokens);
        if (inp !== undefined) inputTokens = inp;
        if (cached !== undefined) cachedInputTokens = cached;
        if (out !== undefined) outputTokens = out;
      }
      const turn = record(payload.turn_token_usage) ?? record(payload.usage);
      const turnUsed = extractContextUsed(turn);
      if (turnUsed !== undefined) contextWindowUsedTokens = turnUsed;
    }
  }

  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    outputTokens === undefined &&
    contextWindowUsedTokens === undefined
  ) {
    return undefined;
  }

  const maxTokens = contextWindowMaxTokens ?? codexContextWindowForModel(model);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(contextWindowUsedTokens !== undefined ? { contextWindowUsedTokens } : {}),
    ...(maxTokens !== undefined ? { contextWindowMaxTokens: maxTokens } : {}),
  };
}

function stableRecordId(rec: JsonlRecord): string {
  const entry = rec.value;
  const ordinal = typeof entry.ordinal === "number" && Number.isSafeInteger(entry.ordinal) ? entry.ordinal : rec.lineIndex;
  const type = nonEmptyString(entry.type) ?? "unknown";
  const payload = record(entry.payload);
  const subtype = nonEmptyString(payload?.type);
  const nativeId = nonEmptyString(payload?.id) ?? nonEmptyString(payload?.call_id) ?? nonEmptyString(payload?.turn_id);
  return [ordinal, type, subtype ?? "", nativeId ?? ""].join(":");
}

function readModelAndEffort(records: readonly JsonlRecord[]): {
  model?: string;
  thinkingLevel?: string | null;
  mode?: string | null;
  modeRecords?: number;
} {
  let model: string | undefined;
  let thinkingLevel: string | null | undefined;
  let mode: string | null | undefined;
  let modeRecords = 0;
  for (const rec of records) {
    const entry = rec.value;
    const payload = record(entry.payload);
    if (!payload) continue;
    if (entry.type === "turn_context") {
      const m = cleanModel(payload.model);
      if (m) model = m;
      const collab = record(payload.collaboration_mode);
      const collabSettings = record(collab?.settings);
      const cm = cleanModel(collab?.model) ?? cleanModel(collabSettings?.model);
      if (!m && cm) model = cm;
      const effort =
        nonEmptyString(payload.effort) ??
        nonEmptyString(payload.reasoning_effort) ??
        nonEmptyString(collabSettings?.reasoning_effort);
      if (effort) thinkingLevel = effort === "none" || effort === "off" ? null : effort;
      const observedMode = resolveCodexPermissionFromRecord(payload);
      if (observedMode !== undefined) {
        mode = observedMode;
        modeRecords += 1;
      }
    } else if (entry.type === "event_msg" && payload.type === "thread_settings_applied") {
      const settings = record(payload.thread_settings);
      if (!settings) continue;
      const m = cleanModel(settings.model);
      if (m) model = m;
      const effort = nonEmptyString(settings.reasoning_effort) ?? nonEmptyString(settings.effort);
      if (effort) thinkingLevel = effort === "none" || effort === "off" ? null : effort;
      const observedMode = resolveCodexPermissionFromRecord(settings);
      if (observedMode !== undefined) {
        mode = observedMode;
        modeRecords += 1;
      }
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(mode !== undefined ? { mode, modeRecords } : {}),
  };
}

function observeCodexTurnState(
  records: readonly JsonlRecord[],
  hasPendingToolCalls: boolean,
): { turnState: "idle" | "working" | "unknown"; lastTurnEnd?: NativeTurnEnd; lastTurnEndId?: string } {
  let turnState: "idle" | "working" | "unknown" = "idle";
  let lastTurnEnd: NativeTurnEnd | undefined;
  let lastTurnEndId: string | undefined;
  let sawTaskLifecycle = false;

  for (const rec of records) {
    const entry = rec.value;
    const payload = record(entry.payload);
    const recId = stableRecordId(rec);

    if (entry.type === "event_msg" && payload) {
      switch (payload.type) {
        case "task_started":
          sawTaskLifecycle = true;
          turnState = "working";
          break;
        case "task_complete":
          sawTaskLifecycle = true;
          turnState = "idle";
          lastTurnEnd = extractCodexErrorMessage(payload.error) ? "error" : "completed";
          lastTurnEndId = nonEmptyString(payload.turn_id) ?? recId;
          break;
        case "turn_aborted":
          sawTaskLifecycle = true;
          turnState = "idle";
          lastTurnEnd = "aborted";
          lastTurnEndId = nonEmptyString(payload.turn_id) ?? recId;
          break;
        case "error":
          turnState = "idle";
          lastTurnEnd = "error";
          lastTurnEndId = nonEmptyString(payload.turn_id) ?? recId;
          break;
        case "user_message":
          turnState = "working";
          break;
        case "agent_message":
          if (!sawTaskLifecycle) {
            turnState = "idle";
            lastTurnEnd = "completed";
            lastTurnEndId = recId;
          }
          break;
      }
      continue;
    }

    if (entry.type === "response_item" && payload) {
      if (payload.type === "message") {
        if (payload.role === "user") {
          if (extractCodexUserMessageText(payload.content, payload.internal_chat_message_metadata_passthrough)) {
            turnState = "working";
          }
        } else if (payload.role === "assistant" && !sawTaskLifecycle) {
          if (payload.phase === "final_answer" || payload.status === "completed") {
            turnState = "idle";
            lastTurnEnd = "completed";
            lastTurnEndId = nonEmptyString(payload.id) ?? recId;
          }
        }
      } else if (
        (payload.type === "function_call" || payload.type === "custom_tool_call" || payload.type === "function_call_output" || payload.type === "custom_tool_call_output") &&
        !isCodexGoalContextOutput(payload)
      ) {
        turnState = "working";
      }
    }
  }

  if (hasPendingToolCalls && turnState === "idle" && lastTurnEnd !== "aborted" && lastTurnEnd !== "error") {
    turnState = "working";
  }

  return { turnState, lastTurnEnd, lastTurnEndId };
}

/** Parse Codex rollout JSONL lines into a `ParsedJsonlSnapshot` for `openJsonlTranscript`. */
export function parseCodexSnapshot(
  lines: readonly string[],
  options: { namespace: string; updatedAt?: string; expectedSessionId?: string },
): ParsedJsonlSnapshot {
  const records = parseJsonlRecords(lines);
  if (!records.length) {
    return {
      items: [],
      timestamps: {},
      chainHead: null,
      chainIds: [],
      turnState: "idle",
      ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
    };
  }

  // If `session_meta` is present and disagrees with an explicitly expected session id, refuse silently as unknown.
  if (options.expectedSessionId) {
    const meta = records.find((rec) => rec.value.type === "session_meta");
    const metaPayload = record(meta?.value.payload);
    const metaId = nonEmptyString(metaPayload?.id) ?? nonEmptyString(metaPayload?.session_id);
    if (metaId && metaId !== options.expectedSessionId) {
      return {
        items: [],
        timestamps: {},
        chainHead: null,
        chainIds: [],
        turnState: "unknown",
        ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
      };
    }
  }

  const { items, timestamps, hasPendingToolCalls, goal } = mapCodexRecordsToProviderItems(records, options.namespace);
  const chainIds = records.map(stableRecordId);
  const turn = observeCodexTurnState(records, hasPendingToolCalls);
  const { model, thinkingLevel, mode, modeRecords } = readModelAndEffort(records);
  const usage = readCodexUsage(records, model);
  const quota = readCodexQuota(records);

  return {
    items,
    timestamps,
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    ...turn,
    ...(model ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(mode !== undefined ? { mode, modeRecords } : {}),
    ...(usage ? { usage } : {}),
    ...(quota ? { quota } : {}),
    ...(goal !== undefined ? { goal } : {}),
  };
}

export interface CodexIncrementalState {
  readonly namespace: string;
  readonly expectedSessionId?: string;
  readonly timeline: CodexTimelineState;
  recordCount: number;
  sawFirstSessionMeta: boolean;
  sessionMetaMismatch: boolean;
  chainGeneration: number;
  readonly chainIds: string[];
  turnState: "idle" | "working" | "unknown";
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  sawTaskLifecycle: boolean;
  model?: string;
  thinkingLevel?: string | null;
  mode?: string | null;
  modeRecords?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  contextWindowUsedTokens?: number;
  contextWindowMaxTokens?: number;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
  quotaUpdatedAt?: string;
}

export function createCodexIncrementalState(options: {
  namespace: string;
  expectedSessionId?: string;
}): CodexIncrementalState {
  return {
    namespace: options.namespace,
    expectedSessionId: options.expectedSessionId,
    timeline: createCodexTimelineState(options.namespace),
    recordCount: 0,
    sawFirstSessionMeta: false,
    sessionMetaMismatch: false,
    chainGeneration: 0,
    chainIds: [],
    turnState: "idle",
    sawTaskLifecycle: false,
  };
}

export function foldCodexIncrementalState(
  state: CodexIncrementalState,
  newLines: readonly string[],
  startLineIndex: number,
): void {
  if (state.sessionMetaMismatch) return;
  const records = parseJsonlRecords(newLines, startLineIndex);
  if (!records.length) return;

  state.recordCount += records.length;

  for (const rec of records) {
    const entry = rec.value;
    const payload = record(entry.payload);

    if (!state.sawFirstSessionMeta && entry.type === "session_meta") {
      state.sawFirstSessionMeta = true;
      if (state.expectedSessionId) {
        const metaId = nonEmptyString(payload?.id) ?? nonEmptyString(payload?.session_id);
        if (metaId && metaId !== state.expectedSessionId) {
          state.sessionMetaMismatch = true;
          state.chainGeneration++;
          return;
        }
      }
    }

    const recId = stableRecordId(rec);
    state.chainIds.push(recId);

    if (payload) {
      // Model & reasoning effort
      if (entry.type === "turn_context") {
        const m = cleanModel(payload.model);
        if (m) state.model = m;
        const collab = record(payload.collaboration_mode);
        const collabSettings = record(collab?.settings);
        const cm = cleanModel(collab?.model) ?? cleanModel(collabSettings?.model);
        if (!m && cm) state.model = cm;
        const effort =
          nonEmptyString(payload.effort) ??
          nonEmptyString(payload.reasoning_effort) ??
          nonEmptyString(collabSettings?.reasoning_effort);
        if (effort) state.thinkingLevel = effort === "none" || effort === "off" ? null : effort;
        const observedMode = resolveCodexPermissionFromRecord(payload);
        if (observedMode !== undefined) {
          state.mode = observedMode;
          state.modeRecords = (state.modeRecords ?? 0) + 1;
        }
      } else if (entry.type === "event_msg" && payload.type === "thread_settings_applied") {
        const settings = record(payload.thread_settings);
        if (settings) {
          const m = cleanModel(settings.model);
          if (m) state.model = m;
          const effort = nonEmptyString(settings.reasoning_effort) ?? nonEmptyString(settings.effort);
          if (effort) state.thinkingLevel = effort === "none" || effort === "off" ? null : effort;
          const observedMode = resolveCodexPermissionFromRecord(settings);
          if (observedMode !== undefined) {
            state.mode = observedMode;
            state.modeRecords = (state.modeRecords ?? 0) + 1;
          }
        }
      }

      // Usage & quota
      if (entry.type === "event_msg" && payload.type === "task_started") {
        const win = posInt(payload.model_context_window);
        if (win !== undefined) state.contextWindowMaxTokens = win;
      } else if (entry.type === "event_msg" && payload.type === "token_count") {
        const info = record(payload.info);
        if (info) {
          const win = posInt(info.model_context_window);
          if (win !== undefined) state.contextWindowMaxTokens = win;

          const last = record(info.last_token_usage);
          const lastUsed = extractContextUsed(last);
          if (lastUsed !== undefined) state.contextWindowUsedTokens = lastUsed;

          const total = record(info.total_token_usage);
          if (total) {
            const inp = nonNegInt(total.input_tokens);
            const cached = nonNegInt(total.cached_input_tokens);
            const out = nonNegInt(total.output_tokens);
            if (inp !== undefined) state.inputTokens = inp;
            if (cached !== undefined) state.cachedInputTokens = cached;
            if (out !== undefined) state.outputTokens = out;
          }
        }
        const rateLimits = record(payload.rate_limits);
        if (rateLimits) {
          let sawBucket = false;
          for (const candidate of [record(rateLimits.primary), record(rateLimits.secondary)]) {
            const parsed = parseCodexRateLimitBucket(candidate);
            if (!parsed) continue;
            sawBucket = true;
            if (parsed.slot === "fiveHour") state.fiveHour = parsed.window;
            else state.weekly = parsed.window;
          }
          if (sawBucket) {
            const ts = nonEmptyString(entry.timestamp);
            if (ts) state.quotaUpdatedAt = ts;
          }
        }
      } else if (entry.type === "token_usage_record") {
        const thread = record(payload.thread_token_usage);
        if (thread) {
          const inp = nonNegInt(thread.input_tokens);
          const cached = nonNegInt(thread.cached_input_tokens);
          const out = nonNegInt(thread.output_tokens);
          if (inp !== undefined) state.inputTokens = inp;
          if (cached !== undefined) state.cachedInputTokens = cached;
          if (out !== undefined) state.outputTokens = out;
        }
        const turn = record(payload.turn_token_usage) ?? record(payload.usage);
        const turnUsed = extractContextUsed(turn);
        if (turnUsed !== undefined) state.contextWindowUsedTokens = turnUsed;
      }

      // Turn state
      if (entry.type === "event_msg") {
        switch (payload.type) {
          case "task_started":
            state.sawTaskLifecycle = true;
            state.turnState = "working";
            break;
          case "task_complete":
            state.sawTaskLifecycle = true;
            state.turnState = "idle";
            state.lastTurnEnd = extractCodexErrorMessage(payload.error) ? "error" : "completed";
            state.lastTurnEndId = nonEmptyString(payload.turn_id) ?? recId;
            break;
          case "turn_aborted":
            state.sawTaskLifecycle = true;
            state.turnState = "idle";
            state.lastTurnEnd = "aborted";
            state.lastTurnEndId = nonEmptyString(payload.turn_id) ?? recId;
            break;
          case "error":
            state.turnState = "idle";
            state.lastTurnEnd = "error";
            state.lastTurnEndId = nonEmptyString(payload.turn_id) ?? recId;
            break;
          case "user_message":
            state.turnState = "working";
            break;
          case "agent_message":
            if (!state.sawTaskLifecycle) {
              state.turnState = "idle";
              state.lastTurnEnd = "completed";
              state.lastTurnEndId = recId;
            }
            break;
        }
      } else if (entry.type === "response_item") {
        if (payload.type === "message") {
          if (payload.role === "user") {
            if (extractCodexUserMessageText(payload.content, payload.internal_chat_message_metadata_passthrough)) {
              state.turnState = "working";
            }
          } else if (payload.role === "assistant" && !state.sawTaskLifecycle) {
            if (payload.phase === "final_answer" || payload.status === "completed") {
              state.turnState = "idle";
              state.lastTurnEnd = "completed";
              state.lastTurnEndId = nonEmptyString(payload.id) ?? recId;
            }
          }
        } else if (
          (payload.type === "function_call" ||
            payload.type === "custom_tool_call" ||
            payload.type === "function_call_output" ||
            payload.type === "custom_tool_call_output") &&
          !isCodexGoalContextOutput(payload)
        ) {
          state.turnState = "working";
        }
      }
    }
  }

  foldCodexTimeline(state.timeline, records);
}

export function codexStateToSnapshot(state: CodexIncrementalState, updatedAt?: string): ParsedJsonlSnapshot {
  if (state.recordCount === 0) {
    return {
      items: [],
      timestamps: {},
      chainHead: null,
      chainIds: [],
      turnState: "idle",
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  if (state.sessionMetaMismatch) {
    return {
      items: [],
      timestamps: {},
      chainHead: null,
      chainIds: [],
      turnState: "unknown",
      ...(updatedAt ? { updatedAt } : {}),
    };
  }

  const { items, timestamps, hasPendingToolCalls, goal } = codexTimelineSnapshot(state.timeline);
  const chainIds = [...state.chainIds];

  let turnState = state.turnState;
  if (hasPendingToolCalls && turnState === "idle" && state.lastTurnEnd !== "aborted" && state.lastTurnEnd !== "error") {
    turnState = "working";
  }

  const hasUsage =
    state.inputTokens !== undefined ||
    state.cachedInputTokens !== undefined ||
    state.outputTokens !== undefined ||
    state.contextWindowUsedTokens !== undefined;
  const maxTokens = state.contextWindowMaxTokens ?? codexContextWindowForModel(state.model);
  const usage: TranscriptUsage | undefined = hasUsage
    ? {
        ...(state.inputTokens !== undefined ? { inputTokens: state.inputTokens } : {}),
        ...(state.cachedInputTokens !== undefined ? { cachedInputTokens: state.cachedInputTokens } : {}),
        ...(state.outputTokens !== undefined ? { outputTokens: state.outputTokens } : {}),
        ...(state.contextWindowUsedTokens !== undefined ? { contextWindowUsedTokens: state.contextWindowUsedTokens } : {}),
        ...(maxTokens !== undefined ? { contextWindowMaxTokens: maxTokens } : {}),
      }
    : undefined;

  const quota: QuotaSnapshot | undefined =
    state.fiveHour || state.weekly
      ? {
          ...(state.fiveHour ? { fiveHour: state.fiveHour } : {}),
          ...(state.weekly ? { weekly: state.weekly } : {}),
          ...(state.quotaUpdatedAt ? { updatedAt: state.quotaUpdatedAt } : {}),
        }
      : undefined;

  return {
    items,
    timestamps,
    ...(updatedAt ? { updatedAt } : {}),
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState,
    lastTurnEnd: state.lastTurnEnd,
    lastTurnEndId: state.lastTurnEndId,
    ...(state.model ? { model: state.model } : {}),
    ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
    ...(state.mode !== undefined ? { mode: state.mode, modeRecords: state.modeRecords } : {}),
    ...(usage ? { usage } : {}),
    ...(quota ? { quota } : {}),
    ...(goal !== undefined ? { goal } : {}),
  };
}

export function createCodexIncrementalParser(options: {
  namespace: string;
  expectedSessionId?: string;
}): IncrementalJsonlParser<CodexIncrementalState> {
  return {
    createState: () => createCodexIncrementalState(options),
    fold: (state, newLines, startLineIndex) => foldCodexIncrementalState(state, newLines, startLineIndex),
    chainGeneration: (state) => state.chainGeneration,
    toSnapshot: (state, { updatedAt }) => codexStateToSnapshot(state, updatedAt),
  };
}
