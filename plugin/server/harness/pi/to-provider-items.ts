import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { truncateShellOutput } from "../kit/hook-text-sanitize.js";
import { count, record, string, type PiEntry } from "./transcript.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

const PATH_LIMIT = 2048;
const MAX_SEARCH_FILE_PATHS = 200;
const PI_FIND_NOTICE_RE = /\r?\n\r?\n\[[^\r\n]+\]\s*$/;
// Pi's `bash` tool persists no exit-code field on JSONL `toolResult` messages; on non-zero exit
// (`isError: true`), it appends `\n\nCommand exited with code N` to the result text.
const FAILED_BASH_EXIT_CODE_RE = /(?:^|\r?\n\r?\n)Command exited with code (\d+)$/;

function safeExitCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function bashExitCode(
  result: Record<string, unknown> | undefined,
  details: Record<string, unknown> | undefined,
  fullOutput: string | undefined,
): number | undefined {
  const structured =
    safeExitCode(details?.exitCode) ??
    safeExitCode(details?.exit_code) ??
    safeExitCode(result?.exitCode) ??
    safeExitCode(result?.exit_code);
  if (structured !== undefined) return structured;
  if (result?.isError !== true || !fullOutput) return undefined;
  const stated = FAILED_BASH_EXIT_CODE_RE.exec(fullOutput)?.[1];
  if (stated === undefined) return undefined;
  const parsed = Number(stated);
  return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : undefined;
}

function bounded(value: unknown, limit = 8192): string | undefined {
  const text = string(value);
  return text && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function boundedTrimmed(value: unknown, limit = 8192): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function rawContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const block of content) {
    const value = record(block);
    if (value?.type !== "text" || typeof value.text !== "string" || !value.text) continue;
    if (text) text += "\n";
    text += value.text;
  }
  return text || undefined;
}

function parsePiFindFilePaths(content: unknown, truncated: boolean): string[] | undefined {
  const raw = rawContentText(content);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === "No files found matching pattern") return [];
  const body = truncated ? raw.replace(PI_FIND_NOTICE_RE, "") : raw;
  const paths: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const item = boundedTrimmed(line, PATH_LIMIT);
    if (!item) continue;
    paths.push(item);
    if (paths.length >= MAX_SEARCH_FILE_PATHS) break;
  }
  return paths;
}

/** What Pi records for a typed `/skill:<name> args`: the skill's file, then the arguments (its `parseSkillBlock`). */
const SKILL_BLOCK_RE = /^<skill name="([^"\n]+)" location="[^"\n]+">\nReferences are relative to [\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/;

/** A user message as it was typed: an expanded skill is shown, and matched to what was sent, as `/skill:<name> args`. */
export function piUserText(content: unknown, limit = 32_768): string | undefined {
  const raw = rawContentText(content);
  const block = raw === undefined ? null : SKILL_BLOCK_RE.exec(raw);
  if (!block) return contentText(content, limit);
  const args = block[2]?.trim();
  return bounded(args ? `/skill:${block[1]} ${args}` : `/skill:${block[1]}`, limit);
}

function contentText(content: unknown, limit = 8192): string | undefined {
  if (!Array.isArray(content)) return bounded(content, limit);
  let text = "";
  for (const block of content) {
    const value = record(block);
    if (value?.type !== "text" || typeof value.text !== "string" || !value.text) continue;
    if (text) text += "\n";
    text += bounded(value.text, Math.max(1, limit - text.length));
    if (text.length >= limit) break;
  }
  return bounded(text, limit) || undefined;
}

function genericInput(input: unknown): Json {
  // Keep a short structured preview of arguments. Do not serialize arbitrary
  // nested extension state, tool signatures, or image/attachment payloads.
  const args = record(input);
  if (!args || args.type === "image") return null;
  const preview: Record<string, Json> = Object.create(null);
  let inspected = 0;
  for (const key in args) {
    if (++inspected > 16) break;
    if (/signature|deferred|base64|image|data|attachment|opaque/i.test(key)) continue;
    const value = args[key];
    if (typeof value === "string") preview[key.slice(0, 80)] = bounded(value, 256) ?? "";
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) preview[key.slice(0, 80)] = value;
  }
  return preview;
}

function isLimitReached(value: unknown): boolean {
  return (typeof value === "number" && Number.isFinite(value) && value > 0) || value === true;
}

function toolDetail(name: string, input: unknown, result?: Record<string, unknown>): ProviderToolCallDetail {
  const args = record(input);
  const path = bounded(args?.path, PATH_LIMIT);
  const output = contentText(result?.content);
  const details = record(result?.details);
  switch (name) {
    case "bash": {
      const command = bounded(args?.command);
      const full = contentText(result?.content, Number.MAX_SAFE_INTEGER);
      if (command !== undefined) {
        const exitCode = bashExitCode(result, details, full);
        return {
          type: "shell",
          command,
          output: truncateShellOutput(full, 8192),
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
      }
      break;
    }
    case "read":
      if (path) return { type: "read", filePath: path, content: output, offset: count(args?.offset), limit: count(args?.limit) };
      break;
    case "edit": {
      if (!path) break;
      const edits = args?.edits;
      const edit = Array.isArray(edits) && edits.length === 1 ? record(edits[0]) : undefined;
      return { type: "edit", filePath: path, oldString: bounded(edit?.oldText), newString: bounded(edit?.newText), unifiedDiff: bounded(details?.diff) };
    }
    case "write":
      if (path) return { type: "write", filePath: path, content: bounded(args?.content) };
      break;
    case "grep": {
      const query = boundedTrimmed(args?.pattern);
      if (query === undefined) break;
      if (!result) return { type: "search", toolName: "grep", query, mode: "content" };
      const durationMs = nonNegativeFinite(result.durationMs);
      if (result.isError === true) {
        return {
          type: "search",
          toolName: "grep",
          query,
          mode: "content",
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      }
      const truncated =
        isLimitReached(details?.matchLimitReached) ||
        record(details?.truncation)?.truncated === true ||
        details?.linesTruncated === true;
      const content = output?.trim() ? output : undefined;
      return {
        type: "search",
        toolName: "grep",
        query,
        mode: "content",
        ...(content !== undefined ? { content } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    }
    case "find": {
      const query = boundedTrimmed(args?.pattern);
      if (query === undefined) break;
      if (!result) return { type: "search", toolName: "glob", query };
      const durationMs = nonNegativeFinite(result.durationMs);
      if (result.isError === true) {
        return {
          type: "search",
          toolName: "glob",
          query,
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      }
      const truncated =
        isLimitReached(details?.resultLimitReached) ||
        record(details?.truncation)?.truncated === true;
      const filePaths = parsePiFindFilePaths(result.content, truncated);
      return {
        type: "search",
        toolName: "glob",
        query,
        ...(filePaths !== undefined ? { filePaths } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    }
  }
  return { type: "unknown", input: genericInput(input), output: output ?? null };
}

function shellExecution(id: string, message: Record<string, unknown>): ToolItem {
  const { exitCode } = message;
  const failed = typeof exitCode === "number" && Number.isSafeInteger(exitCode) && exitCode !== 0;
  const row = {
    type: "tool_call" as const,
    id,
    callId: id,
    name: "bash",
    detail: {
      type: "shell" as const,
      command: bounded(message.command) ?? "",
      output: truncateShellOutput(message.output, 8192),
      exitCode: typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? exitCode : null,
    },
  };
  if (message.cancelled === true) return { ...row, status: "canceled", error: null };
  return failed ? { ...row, status: "failed", error: `Bash exited with code ${exitCode}.` } :
    { ...row, status: "completed", error: null };
}

export interface PiTimelineState {
  readonly namespace: string;
  items: ProviderTimelineItem[];
  timestamps: Record<string, string>;
  // A stack per native ID pairs each result with the nearest still-unresolved call.
  pending: Map<string, { position: number; name: string; input: unknown }[]>;
}

export function createPiTimelineState(namespace: string): PiTimelineState {
  return {
    namespace,
    items: [],
    timestamps: {},
    pending: new Map(),
  };
}

export function foldPiTimeline(state: PiTimelineState, branch: readonly PiEntry[]): void {
  const { namespace, items, timestamps, pending } = state;
  for (const entry of branch) {
    const id = (kind: string, index = 0) => `${namespace}:${JSON.stringify([entry.id, kind, index])}`;
    const emit = (item: ProviderTimelineItem) => {
      timestamps[item.id] = entry.timestamp;
      items.push(item);
    };
    if (entry.type === "compaction") {
      emit({ type: "compaction", id: id("compaction"), status: "completed", preTokens: count(entry.tokensBefore) });
      continue;
    }
    if (entry.type === "branch_summary") {
      const summary = bounded(entry.summary, 2000);
      if (summary) emit({ type: "notification", id: id("branch"), level: "info", message: `Branch summary\n${summary}` });
      continue;
    }
    const message = entry.type === "message" ? record(entry.message) : undefined;
    if (entry.type === "custom_message" || message?.role === "custom") {
      const custom = message ?? entry;
      const text = custom.display === true ? contentText(custom.content, 2000) : undefined;
      if (text) emit({ type: "notification", id: id("custom"), level: "info", message: text });
      continue;
    }
    if (!message) continue;
    switch (message.role) {
      case "user": {
        const text = piUserText(message.content) ??
          (Array.isArray(message.content) && message.content.some((block) => record(block)?.type === "image")
            ? "[Image attached]" : undefined);
        if (text) emit({ type: "user_message", id: id("user"), messageId: entry.id, text });
        break;
      }
      case "assistant": {
        const blocks = Array.isArray(message.content) ? message.content : [];
        blocks.forEach((block, index) => {
          const part = record(block);
          if (part?.type === "text" && typeof part.text === "string" && part.text) {
            emit({ type: "assistant_message", id: id("assistant", index), text: part.text });
          }
          if (part?.type === "thinking" && part.redacted !== true && typeof part.thinking === "string" && part.thinking) {
            emit({ type: "reasoning", id: id("reasoning", index), text: part.thinking });
          }
          if (part?.type !== "toolCall" || typeof part.id !== "string" || !part.id || typeof part.name !== "string" || !part.name) return;
          const call = { position: items.length, name: part.name, input: part.arguments };
          const stack = pending.get(part.id) ?? [];
          stack.push(call);
          pending.set(part.id, stack);
          const itemId = id("tool", index);
          emit({ type: "tool_call", id: itemId, callId: itemId, name: bounded(part.name, 256)!,
            detail: toolDetail(call.name, call.input), status: "running", error: null });
        });
        const error = message.stopReason === "error" ? bounded(message.errorMessage, 2000) : undefined;
        if (error) emit({ type: "error", id: id("error"), message: error });
        break;
      }
      case "toolResult": {
        const stack = typeof message.toolCallId === "string" ? pending.get(message.toolCallId) : undefined;
        const call = stack?.pop();
        if (stack && !stack.length) pending.delete(message.toolCallId as string);
        const name = call?.name ?? string(message.toolName) ?? "tool";
        const itemId = call ? items[call.position]!.id : id("tool-result");
        const row = {
          type: "tool_call" as const,
          id: itemId,
          callId: itemId,
          name: bounded(name, 256) ?? "tool",
          detail: toolDetail(name, call?.input, message),
        };
        const item: ToolItem = message.isError === true
          ? { ...row, status: "failed", error: contentText(message.content, 2000) ?? "Tool failed." }
          : { ...row, status: "completed", error: null };
        if (call) items[call.position] = item;
        else emit(item);
        break;
      }
      case "bashExecution":
        emit(shellExecution(id("bash"), message));
        break;
    }
  }
}

export function mapPiBranchToProviderItems(branch: readonly PiEntry[], namespace: string) {
  const state = createPiTimelineState(namespace);
  foldPiTimeline(state, branch);
  return { items: state.items, timestamps: state.timestamps };
}
