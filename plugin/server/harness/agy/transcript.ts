import { cleanIso, cleanModel } from "../../activity.js";
import { parseJsonlRecords } from "../jsonl-tail.js";
import type { NativeTurnEnd, TranscriptSnapshot, TranscriptUsage } from "../types.js";
import { agyContextWindowMaxTokens, agyEffectiveContextWindow, splitAgyModelEffort } from "./models.js";

export { agyContextWindowMaxTokens, agyEffectiveContextWindow };

export type AgyStatus = "DONE" | "RUNNING" | "ERROR" | "CANCELED" | "CANCELLED" | "INVALID" | string;

export function isAgyCanceledStatus(status: string): boolean {
  return status === "CANCELED" || status === "CANCELLED";
}

export function nextAgyStepOccurrence(counts: Map<number, number>, stepIndex: number): number {
  const occurrence = counts.get(stepIndex) ?? 0;
  counts.set(stepIndex, occurrence + 1);
  return occurrence;
}

export function formatAgyStepId(stepIndex: number, occurrence: number): string {
  return occurrence === 0 ? String(stepIndex) : `${stepIndex}#${occurrence}`;
}

export interface AgyToolCall {
  id?: string;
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
  toolCallId?: string;
  content?: string;
  error?: string;
  media?: readonly AgyMediaRef[];
  /** Set only when the record states one; absent means unknown, never 0. */
  exitCode?: number;
}

export interface AgyErrorMessageEntry extends AgyEntryBase {
  type: "ERROR_MESSAGE";
  error: string;
}

export interface AgyBackgroundTaskResultEntry extends AgyEntryBase {
  type: "BACKGROUND_TASK_RESULT";
  taskId: string;
  outcome: "completed" | "failed" | "canceled";
  output?: string;
  error?: string;
  /** Set only when the result states one; absent means unknown, never 0. */
  exitCode?: number;
}

export type AgyEntry =
  | AgyUserInputEntry
  | AgyPlannerResponseEntry
  | AgyGenericEntry
  | AgyErrorMessageEntry
  | AgyBackgroundTaskResultEntry;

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

function asToolId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseToolCallId(obj: Record<string, unknown> | undefined, allowBareId: boolean): string | undefined {
  if (!obj) return undefined;
  return (
    asToolId(obj.tool_call_id) ??
    asToolId(obj.call_id) ??
    (allowBareId ? asToolId(obj.id) : undefined) ??
    asToolId(obj.toolCallId) ??
    asToolId(obj.tool_use_id) ??
    asToolId(obj.tool_id)
  );
}

function parseToolCalls(raw: unknown): AgyToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: AgyToolCall[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    const name = asNonEmptyString(obj?.name);
    if (!name) continue;
    const id = parseToolCallId(obj, true);
    const args = asRecord(obj?.args) ?? {};
    calls.push({ ...(id ? { id } : {}), name, args });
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

const SYSTEM_MESSAGE_BLOCK_RE =
  /(?:^|\r?\n)<SYSTEM_MESSAGE>(?:[ \t]*\r?\n|(?=\[Message\]\s+))([\s\S]*?)(?:\r?\n)?<\/SYSTEM_MESSAGE>(?=[ \t]*(?:\r?\n|$))/g;
const SUBAGENT_SYSTEM_ENVELOPE_RE =
  /(?:^|\r?\n)<SYSTEM_MESSAGE>(?:[ \t]*\r?\n|(?=\[Message\]\s+))([\s\S]*)(?:\r?\n)?<\/SYSTEM_MESSAGE>[ \t]*(?:\r?\n|$)/;
const BG_TASK_RESULT_RE = /^(?:[^\n]*?\bcontent=)?Task id "([^"\r\n]+)" (finished|was canceled) with result:\r?\n?([\s\S]*)$/;
const SUBAGENT_MSG_BLOCK_RE = /^\[Message\]\s+(?:timestamp=\S+\s+)?sender=(\S+)(?:\s+priority=\S+)?\s+content=([\s\S]*)$/;
// Anchored past agy's own header/truncation-banner lines only, so the same sentence in command output is not read as a status.
const AGY_TRUNCATION_BANNER_LINE =
  "The tool's output was truncated (?:due to being too long|\\(\\d+ bytes, \\d+ lines\\))\\.(?: You can find the full output in a file at [^\\r\\n]*\\.)?[ \\t\\r]*" +
  "|Here is a preview with the middle of the output truncated:[ \\t\\r]*";
const HEADER_EXIT_CODE_RE = new RegExp(
  `^(?:(?:(?:Created At|Completed At):[^\\n]*|${AGY_TRUNCATION_BANNER_LINE}|[ \\t\\r]*)\\n)*Command exited with code (\\d+)\\.[ \\t]*(?:\\r?\\n|$)`,
);
const BG_HEADER_EXIT_CODE_RE = new RegExp(
  `^(?:(?:(?:Created At|Completed At|Duration):[^\\n]*|${AGY_TRUNCATION_BANNER_LINE}|[ \\t\\r]*)\\n)*Command exited with code (\\d+)\\.[ \\t]*(?:\\r?\\n|$)`,
);
const ERROR_EXIT_CODE_RE = /^Command exited with code (\d+)\.?\s*$/;

function asExitCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/** The exit code a foreground `GENERIC` result states: its `exit_code` field, header line, or error sentence. */
function parseStatedExitCode(record: Record<string, unknown>): number | undefined {
  const field = asExitCode(record.exit_code);
  if (field !== undefined) return field;
  const match =
    (typeof record.content === "string" ? HEADER_EXIT_CODE_RE.exec(record.content) : null) ??
    (typeof record.error === "string" ? ERROR_EXIT_CODE_RE.exec(record.error) : null);
  return match ? asExitCode(Number(match[1])) : undefined;
}

export interface AgyParseOptions {
  /** Parse as a sub-agent transcript: surface ancestor `SYSTEM_MESSAGE` prompts as turn-opening `USER_INPUT` entries. */
  readonly isSubagent?: boolean;
  /** Optional ancestor conversation IDs whose `SYSTEM_MESSAGE` payloads open turns in this child transcript. */
  readonly ancestorIds?: ReadonlySet<string>;
}

function parseSubagentSystemMessages(
  content: unknown,
  ancestorIds?: ReadonlySet<string>,
): Array<{ sender: string; text: string }> {
  if (typeof content !== "string" || !content.includes("sender=")) return [];
  const envelope = SUBAGENT_SYSTEM_ENVELOPE_RE.exec(content);
  const block = (envelope ? envelope[1]! : content).trim();
  if (!block) return [];
  const m = SUBAGENT_MSG_BLOCK_RE.exec(block);
  if (!m) return [];
  const sender = m[1]!.trim();
  const text = m[2]!.trim();
  if (!sender || !text) return [];
  if (parseBackgroundTaskResultChunk(text)) return [];
  if (ancestorIds && ancestorIds.size > 0 && !ancestorIds.has(sender)) return [];
  return [{ sender, text }];
}

function parseBackgroundTaskResultChunk(
  chunk: string,
): Omit<AgyBackgroundTaskResultEntry, keyof AgyEntryBase | "type"> | null {
  const match = BG_TASK_RESULT_RE.exec(chunk.trim());
  if (!match) return null;
  const taskId = match[1]!.trim();
  if (!taskId) return null;
  const verb = match[2]!;
  const output = match[3]?.trim() || undefined;
  if (verb === "was canceled") {
    return { taskId, outcome: "canceled", ...(output ? { output } : {}) };
  }
  const exitMatch = output ? BG_HEADER_EXIT_CODE_RE.exec(output) : null;
  const exitCode = exitMatch ? asExitCode(Number(exitMatch[1])) : undefined;
  if (exitCode !== undefined && exitCode !== 0) {
    return {
      taskId,
      outcome: "failed",
      error: `Command exited with code ${exitCode}.`,
      exitCode,
      ...(output ? { output } : {}),
    };
  }
  return { taskId, outcome: "completed", ...(exitCode !== undefined ? { exitCode } : {}), ...(output ? { output } : {}) };
}

function parseBackgroundTaskResults(
  content: unknown,
): Array<Omit<AgyBackgroundTaskResultEntry, keyof AgyEntryBase | "type">> {
  if (typeof content !== "string" || !content.includes('Task id "')) return [];
  const blocks: string[] = [];
  for (const match of content.matchAll(SYSTEM_MESSAGE_BLOCK_RE)) {
    if (match[1]) blocks.push(match[1]);
  }
  if (blocks.length === 0) blocks.push(content);

  const results: Array<Omit<AgyBackgroundTaskResultEntry, keyof AgyEntryBase | "type">> = [];
  for (const block of blocks) {
    const messages = block.split(/(?:^|\r?\n)\[Message\]\s+/).filter((part) => part.trim().length > 0);
    for (const message of messages) {
      const parsed = parseBackgroundTaskResultChunk(message);
      if (parsed) results.push(parsed);
    }
  }
  return results;
}

/**
 * Parse Antigravity JSONL lines into typed entries.
 * - Malformed, blank, or partial trailing lines are skipped by `parseJsonlRecords`.
 * - `SYSTEM_MESSAGE` entries are filtered out so internal envelopes never leak into chat timelines
 *   or disrupt `PLANNER_RESPONSE` <-> `GENERIC` pairing, except terminal background-task results
 *   (`Task id "..." finished/was canceled with result:`) which resolve the matching running tool call.
 */
export function parseAgyEntries(
  lines: readonly string[],
  startLineIndex = 0,
  options?: AgyParseOptions,
): AgyEntry[] {
  const isSubagent = options?.isSubagent === true;
  const records = parseJsonlRecords(lines, startLineIndex);
  const entries: AgyEntry[] = [];

  for (const { lineIndex, value } of records) {
    const type = asNonEmptyString(value.type);
    if (!type) continue;

    const stepIndex = asCount(value.step_index) ?? lineIndex;
    const source = asNonEmptyString(value.source);
    const status = asNonEmptyString(value.status) ?? "DONE";
    const createdAt = cleanIso(value.created_at) ?? undefined;
    const base: AgyEntryBase = { stepIndex, lineIndex, source, status, createdAt };

    switch (type) {
      case "SYSTEM_MESSAGE": {
        for (const taskResult of parseBackgroundTaskResults(value.content)) {
          entries.push({ ...base, type: "BACKGROUND_TASK_RESULT", ...taskResult });
        }
        if (isSubagent) {
          for (const msg of parseSubagentSystemMessages(value.content, options?.ancestorIds)) {
            entries.push({ ...base, source: msg.sender, type: "USER_INPUT", content: msg.text });
          }
        }
        break;
      }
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
        const toolCallId = parseToolCallId(value, false);
        const exitCode = parseStatedExitCode(value);
        entries.push({
          ...base,
          type: "GENERIC",
          ...(toolCallId ? { toolCallId } : {}),
          content: typeof value.content === "string" ? value.content : undefined,
          error: asNonEmptyString(value.error),
          media: parseMedia(value.media),
          ...(exitCode !== undefined ? { exitCode } : {}),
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

interface PendingAgyCall<T> {
  id?: string;
  value: T;
}

/**
 * Matches pending `PLANNER_RESPONSE` tool calls to `GENERIC` tool results.
 *
 * Matching precedence:
 * - When the `GENERIC` result carries a tool call ID:
 *   1. Match the earliest pending call with that exact ID (deterministic FIFO for duplicate IDs).
 *   2. Otherwise, if any pending call lacks an ID (ID missing on call side), fall back to the
 *      earliest untagged pending call.
 *   3. Otherwise return `undefined` without disturbing pending calls tagged with other explicit IDs.
 * - When the `GENERIC` result has no tool call ID:
 *   1. Prefer the earliest untagged pending call so ID-tagged siblings stay matchable by ID.
 *   2. Otherwise fall back to FIFO across remaining pending calls (ID missing on result side).
 */
export class PendingAgyToolQueue<T> {
  private readonly pending: PendingAgyCall<T>[] = [];

  get size(): number {
    return this.pending.length;
  }

  push(value: T, id?: string): void {
    this.pending.push({ id, value });
  }

  clear(): void {
    this.pending.length = 0;
  }

  take(resultId?: string): T | undefined {
    if (this.pending.length === 0) return undefined;

    if (resultId !== undefined) {
      const exactIdx = this.pending.findIndex((item) => item.id === resultId);
      if (exactIdx !== -1) {
        return this.pending.splice(exactIdx, 1)[0]?.value;
      }
      const untaggedIdx = this.pending.findIndex((item) => item.id === undefined);
      if (untaggedIdx !== -1) {
        return this.pending.splice(untaggedIdx, 1)[0]?.value;
      }
      return undefined;
    }

    const untaggedIdx = this.pending.findIndex((item) => item.id === undefined);
    if (untaggedIdx !== -1) {
      return this.pending.splice(untaggedIdx, 1)[0]?.value;
    }
    return this.pending.shift()?.value;
  }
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
 * - `PLANNER_RESPONSE` with `status === "CANCELED"` / `"CANCELLED"` settles the turn immediately
 *   (`idle` + `aborted`), even when `tool_calls` were already serialized on the canceled step.
 * - `PLANNER_RESPONSE` with `error` or `status === "ERROR"` settles the turn (`idle` + `error`),
 *   even when unexecuted `tool_calls` were serialized before the stream errored.
 * - `PLANNER_RESPONSE` with `status === "DONE"` or `"RUNNING"` and `toolCalls.length > 0` keeps the
 *   turn `working` and queues `N` expected `GENERIC` tool results (matched by tool call ID when
 *   present, with FIFO fallback when IDs are absent).
 * - `GENERIC` with `status === "CANCELED"` / `"CANCELLED"` clears pending tools and settles the turn
 *   (`idle` + `aborted`); otherwise it resolves one expected tool result (if a terminal wait/park
 *   tool such as `swarm_wait` completed cleanly in the batch and no pending tools remain, the turn
 *   settles to `idle` + `completed`; otherwise the turn stays `working`).
 * - `PLANNER_RESPONSE` with `status === "DONE"` and no tool calls settles the turn (`idle` +
 *   `completed`); any unrecognized status stays fail-closed (`turnState: "unknown"`).
 * - `ERROR_MESSAGE` settles the turn with `idle` + `lastTurnEnd: "error"`.
 * - Repeated `stepIndex` values (written when Antigravity rolls back its step counter after an
 *   interrupt/cancel) receive deterministic `#<n>` suffixes so `lastTurnEndId` stays unique.
 */
export interface AgyObservationState {
  model?: string;
  usage: AgyUsageTotals;
  sawUsage: boolean;
  latestContextUsed?: number;
  turnState: TranscriptSnapshot["turnState"];
  lastTurnEnd?: NativeTurnEnd;
  lastTurnEndId?: string;
  readonly pendingTools: PendingAgyToolQueue<string>;
  completedTerminalWaitInBatch: boolean;
  readonly stepOccurrences: Map<number, number>;
}

export function createAgyObservationState(): AgyObservationState {
  return {
    usage: { input: 0, output: 0, cacheRead: 0 },
    sawUsage: false,
    turnState: "idle",
    pendingTools: new PendingAgyToolQueue<string>(),
    completedTerminalWaitInBatch: false,
    stepOccurrences: new Map(),
  };
}

export function foldAgyObservation(state: AgyObservationState, entries: readonly AgyEntry[]): void {
  const { pendingTools } = state;
  for (const entry of entries) {
    if (entry.type === "BACKGROUND_TASK_RESULT") continue;
    const stepId = formatAgyStepId(entry.stepIndex, nextAgyStepOccurrence(state.stepOccurrences, entry.stepIndex));
    switch (entry.type) {
      case "USER_INPUT": {
        pendingTools.clear();
        state.completedTerminalWaitInBatch = false;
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

        if (isAgyCanceledStatus(entry.status)) {
          pendingTools.clear();
          state.completedTerminalWaitInBatch = false;
          state.turnState = "idle";
          state.lastTurnEnd = "aborted";
          state.lastTurnEndId = stepId;
        } else if (entry.error || entry.status === "ERROR") {
          pendingTools.clear();
          state.completedTerminalWaitInBatch = false;
          state.turnState = "idle";
          state.lastTurnEnd = "error";
          state.lastTurnEndId = stepId;
        } else if (entry.status === "RUNNING") {
          if (entry.toolCalls.length > 0) {
            state.completedTerminalWaitInBatch = false;
            for (const call of entry.toolCalls) pendingTools.push(call.name, call.id);
          }
          state.turnState = "working";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        } else if (entry.status === "DONE") {
          if (entry.toolCalls.length > 0) {
            state.completedTerminalWaitInBatch = false;
            for (const call of entry.toolCalls) pendingTools.push(call.name, call.id);
            state.turnState = "working";
            state.lastTurnEnd = undefined;
            state.lastTurnEndId = undefined;
          } else {
            pendingTools.clear();
            state.completedTerminalWaitInBatch = false;
            state.turnState = "idle";
            state.lastTurnEnd = "completed";
            state.lastTurnEndId = stepId;
          }
        } else {
          state.turnState = "unknown";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        }
        break;
      }
      case "GENERIC": {
        const completedTool = pendingTools.take(entry.toolCallId);
        if (isAgyCanceledStatus(entry.status)) {
          pendingTools.clear();
          state.completedTerminalWaitInBatch = false;
          state.turnState = "idle";
          state.lastTurnEnd = "aborted";
          state.lastTurnEndId = stepId;
          break;
        }
        const isCleanDone = entry.status === "DONE" && !entry.error;
        if (completedTool !== undefined && TERMINAL_WAIT_TOOLS.has(completedTool) && isCleanDone) {
          state.completedTerminalWaitInBatch = true;
        }
        if (completedTool !== undefined && state.completedTerminalWaitInBatch && isCleanDone && pendingTools.size === 0) {
          state.completedTerminalWaitInBatch = false;
          state.turnState = "idle";
          state.lastTurnEnd = "completed";
          state.lastTurnEndId = stepId;
        } else {
          if (pendingTools.size === 0) state.completedTerminalWaitInBatch = false;
          state.turnState = "working";
          state.lastTurnEnd = undefined;
          state.lastTurnEndId = undefined;
        }
        break;
      }
      case "ERROR_MESSAGE": {
        pendingTools.clear();
        state.completedTerminalWaitInBatch = false;
        state.turnState = "idle";
        state.lastTurnEnd = "error";
        state.lastTurnEndId = stepId;
        break;
      }
    }
  }
}

export interface AgyObservationOptions {
  /** Local host `AGY_CLI_AUTO_COMPACT_OVERRIDE` env value, when applicable (omitted for remote panes). */
  readonly autoCompactOverride?: string;
}

export function agyObservationFromState(
  state: AgyObservationState,
  options?: AgyObservationOptions,
): AgyObservation {
  const hasPending = state.pendingTools.size > 0;
  const turnState: TranscriptSnapshot["turnState"] = hasPending ? "working" : state.turnState;
  const lastTurnEnd: NativeTurnEnd | undefined = hasPending ? undefined : state.lastTurnEnd;
  const lastTurnEndId: string | undefined = hasPending ? undefined : state.lastTurnEndId;

  const normalized = splitAgyModelEffort(state.model);
  const model = normalized.model;
  const thinkingLevel = normalized.thinkingLevel;
  const maxTokens = agyEffectiveContextWindow({
    model: model ?? state.model,
    usedTokens: state.latestContextUsed,
    autoCompactOverride: options?.autoCompactOverride,
  });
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

  return { model, thinkingLevel, usage, transcriptUsage, turnState, lastTurnEnd, lastTurnEndId };
}

export function observeAgyEntries(
  entries: readonly AgyEntry[],
  options?: AgyObservationOptions,
): AgyObservation {
  const state = createAgyObservationState();
  foldAgyObservation(state, entries);
  return agyObservationFromState(state, options);
}
