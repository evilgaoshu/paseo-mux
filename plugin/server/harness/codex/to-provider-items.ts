import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { JsonlRecord } from "../jsonl-tail.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function bounded(value: unknown, limit = 8192): string | undefined {
  const text = nonEmptyString(value);
  return text && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function extractCodexErrorMessage(error: unknown, limit = 2000): string | undefined {
  const direct = nonEmptyString(error);
  if (direct && direct.trim().length > 0) return bounded(direct, limit);
  const obj = record(error);
  if (!obj) return undefined;
  const msg = nonEmptyString(obj.message);
  return msg && msg.trim().length > 0 ? bounded(msg, limit) : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function genericInput(input: unknown): Json {
  if (typeof input === "string") return bounded(input, 512) ?? null;
  const args = record(input);
  if (!args) return null;
  const preview: Record<string, Json> = Object.create(null);
  let inspected = 0;
  for (const key in args) {
    if (++inspected > 16) break;
    if (/signature|deferred|base64|image|data|attachment|opaque/i.test(key)) continue;
    const value = args[key];
    if (typeof value === "string") preview[key.slice(0, 80)] = bounded(value, 256) ?? "";
    else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) preview[key.slice(0, 80)] = value;
    else if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
      preview[key.slice(0, 80)] = bounded(value.join(" "), 256) ?? "";
    }
  }
  return preview;
}

function parseJsonObject(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function extractPatchFilePath(patch: string): string | undefined {
  const match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m.exec(patch);
  return match?.[1]?.trim();
}

function extractCommandString(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const raw = args.command ?? args.cmd;
  if (typeof raw === "string") return bounded(raw);
  if (Array.isArray(raw) && raw.every((part) => typeof part === "string")) {
    return bounded(raw.join(" "));
  }
  return undefined;
}

function parseOutputText(raw: unknown): { text?: string; exitCode?: number | null; failed: boolean } {
  if (typeof raw !== "string") {
    const obj = record(raw);
    if (!obj) return { failed: false };
    const text = bounded(obj.output ?? obj.text ?? obj.stdout);
    const exitCode = typeof obj.exit_code === "number" && Number.isSafeInteger(obj.exit_code) ? obj.exit_code : null;
    return { text, exitCode, failed: exitCode !== null && exitCode !== 0 };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { failed: false };

  // Codex tool outputs may be JSON `{ output, metadata: { exit_code } }` or plain text with `Exit code: N`.
  if (trimmed.startsWith("{")) {
    try {
      const parsed = record(JSON.parse(trimmed));
      if (parsed && ("output" in parsed || "metadata" in parsed || "exit_code" in parsed)) {
        const meta = record(parsed.metadata);
        const rawCode = parsed.exit_code ?? meta?.exit_code;
        const exitCode = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : null;
        const text = bounded(typeof parsed.output === "string" ? parsed.output : raw);
        return { text, exitCode, failed: (exitCode !== null && exitCode !== 0) || parsed.success === false };
      }
    } catch {
      // Fall through to plain text parsing.
    }
  }

  const exitMatch = /(?:^|\n)(?:Process exited with code|Exit code:?)\s+(-?\d+)/i.exec(raw);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const validExit = exitCode !== null && Number.isSafeInteger(exitCode) ? exitCode : null;
  return {
    text: bounded(raw),
    exitCode: validExit,
    failed: validExit !== null && validExit !== 0,
  };
}

function mapCodexToolDetail(name: string, input: unknown, rawOutput?: unknown): { detail: ProviderToolCallDetail; failed: boolean; errorText?: string } {
  const parsedOutput = parseOutputText(rawOutput);
  const output = parsedOutput.text;
  const args = record(input);
  const normalized = name.toLowerCase();

  if (normalized === "shell" || normalized === "shell_command" || normalized === "exec_command" || normalized === "container.exec" || normalized === "bash") {
    const command = extractCommandString(args);
    if (command !== undefined) {
      return {
        detail: {
          type: "shell",
          command,
          output,
          ...(parsedOutput.exitCode !== undefined ? { exitCode: parsedOutput.exitCode } : {}),
        },
        failed: parsedOutput.failed,
        errorText: parsedOutput.failed ? `Command exited with code ${parsedOutput.exitCode}.` : undefined,
      };
    }
  }

  if (normalized === "apply_patch") {
    const patch = typeof input === "string" ? input : nonEmptyString(args?.patch) ?? nonEmptyString(args?.input);
    if (patch) {
      return {
        detail: {
          type: "edit",
          filePath: extractPatchFilePath(patch) ?? "patch",
          unifiedDiff: bounded(patch),
        },
        failed: parsedOutput.failed,
        errorText: parsedOutput.failed ? output ?? "Patch failed." : undefined,
      };
    }
  }

  const filePath = bounded(args?.file_path ?? args?.path ?? args?.target_file, 2048);
  if ((normalized === "read_file" || normalized === "read" || normalized === "view_file" || normalized === "cat") && filePath) {
    return {
      detail: {
        type: "read",
        filePath,
        content: output,
        offset: count(args?.offset ?? args?.start_line),
        limit: count(args?.limit),
      },
      failed: parsedOutput.failed,
      errorText: parsedOutput.failed ? output ?? "Read failed." : undefined,
    };
  }

  if ((normalized === "write_file" || normalized === "write" || normalized === "create_file") && filePath) {
    return {
      detail: {
        type: "write",
        filePath,
        content: bounded(args?.content),
      },
      failed: parsedOutput.failed,
      errorText: parsedOutput.failed ? output ?? "Write failed." : undefined,
    };
  }

  if ((normalized === "edit_file" || normalized === "edit" || normalized === "replace_file_content") && filePath) {
    return {
      detail: {
        type: "edit",
        filePath,
        oldString: bounded(args?.old_string ?? args?.oldText ?? args?.target),
        newString: bounded(args?.new_string ?? args?.newText ?? args?.replacement),
        unifiedDiff: bounded(args?.diff),
      },
      failed: parsedOutput.failed,
      errorText: parsedOutput.failed ? output ?? "Edit failed." : undefined,
    };
  }

  return {
    detail: { type: "unknown", input: genericInput(input), output: output ?? null },
    failed: parsedOutput.failed,
    errorText: parsedOutput.failed ? output ?? "Tool failed." : undefined,
  };
}

const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;
const ENV_CONTEXT_OPEN_RE = /^[ \t]*<environment_context>[ \t]*$/;
const ENV_CONTEXT_CLOSE_RE = /^[ \t]*<\/environment_context>[ \t]*$/;
const ENV_CONTEXT_SINGLE_LINE_RE = /^[ \t]*<environment_context>.*<\/environment_context>[ \t]*$/;
const TURN_ABORTED_OPEN_RE = /^[ \t]*<turn_aborted>[ \t]*$/;
const TURN_ABORTED_CLOSE_RE = /^[ \t]*<\/turn_aborted>[ \t]*$/;
const TURN_ABORTED_SINGLE_LINE_RE = /^[ \t]*<turn_aborted>.*<\/turn_aborted>[ \t]*$/;
const AGENTS_MD_HEADER_RE = /^[ \t]*# AGENTS\.md instructions for .+\S/;
const INSTRUCTIONS_OPEN_RE = /^[ \t]*<INSTRUCTIONS>[ \t]*$/;
const INSTRUCTIONS_CLOSE_RE = /^[ \t]*<\/INSTRUCTIONS>[ \t]*$/;

function isMatchingFenceClose(line: string, fenceChar: string, fenceLen: number): boolean {
  const closeMatch = FENCE_OPEN_RE.exec(line);
  return (
    closeMatch !== null &&
    closeMatch[1]![0] === fenceChar &&
    closeMatch[1]!.length >= fenceLen &&
    line.slice(closeMatch[0].length).trim() === ""
  );
}

function findClosingTagLine(
  lines: readonly string[],
  startIdx: number,
  closeRe: RegExp,
  respectFences = false,
): number {
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (respectFences) {
      if (fenceChar === null) {
        const openMatch = FENCE_OPEN_RE.exec(line);
        if (openMatch) {
          fenceChar = openMatch[1]![0]!;
          fenceLen = openMatch[1]!.length;
          continue;
        }
      } else {
        if (isMatchingFenceClose(line, fenceChar, fenceLen)) {
          fenceChar = null;
          fenceLen = 0;
        }
        continue;
      }
    }
    if (closeRe.test(line)) return i;
  }
  return -1;
}

/**
 * Strip confirmed Codex-injected context wrapper blocks from a `role: "user"` message text:
 * - `<environment_context>...</environment_context>`
 * - `# AGENTS.md instructions for <path>\n\n<INSTRUCTIONS>...</INSTRUCTIONS>`
 * - `<turn_aborted>...</turn_aborted>`
 *
 * Blocks inside markdown code fences, inline mentions/quotes, unclosed tags, and all other XML
 * tags are left untouched. Returns `""` when the entire text consists solely of injected blocks
 * and whitespace.
 */
export function stripCodexInjectedContext(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const collapseBoundaryBlankLine = (endIdx: number): number => {
    if (
      kept.length > 0 &&
      kept[kept.length - 1]!.trim() === "" &&
      endIdx + 1 < lines.length &&
      lines[endIdx + 1]!.trim() === ""
    ) {
      return endIdx + 1;
    }
    return endIdx;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fenceChar !== null) {
      kept.push(line);
      if (isMatchingFenceClose(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      fenceChar = fenceOpen[1]![0]!;
      fenceLen = fenceOpen[1]!.length;
      kept.push(line);
      continue;
    }

    if (ENV_CONTEXT_SINGLE_LINE_RE.test(line) || TURN_ABORTED_SINGLE_LINE_RE.test(line)) {
      i = collapseBoundaryBlankLine(i);
      continue;
    }

    if (ENV_CONTEXT_OPEN_RE.test(line)) {
      const end = findClosingTagLine(lines, i + 1, ENV_CONTEXT_CLOSE_RE);
      if (end !== -1) {
        i = collapseBoundaryBlankLine(end);
        continue;
      }
    }

    if (TURN_ABORTED_OPEN_RE.test(line)) {
      const end = findClosingTagLine(lines, i + 1, TURN_ABORTED_CLOSE_RE);
      if (end !== -1) {
        i = collapseBoundaryBlankLine(end);
        continue;
      }
    }

    if (AGENTS_MD_HEADER_RE.test(line)) {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") nextIdx++;
      if (nextIdx < lines.length && INSTRUCTIONS_OPEN_RE.test(lines[nextIdx]!)) {
        let end = findClosingTagLine(lines, nextIdx + 1, INSTRUCTIONS_CLOSE_RE, true);
        if (end === -1) end = findClosingTagLine(lines, nextIdx + 1, INSTRUCTIONS_CLOSE_RE, false);
        if (end !== -1) {
          i = collapseBoundaryBlankLine(end);
          continue;
        }
      }
    }

    kept.push(line);
  }

  return kept.join("\n").trim();
}

/**
 * Extract user-authored message text from a Codex `response_item` `message` (`role: "user"`),
 * stripping confirmed Codex-injected context blocks before bounding so large injections (such as
 * `AGENTS.md`) never truncate user text and injected-only messages return `undefined`.
 */
export function extractCodexUserMessageText(content: unknown, limit = 32_768): string | undefined {
  if (typeof content === "string") {
    const cleaned = stripCodexInjectedContext(content);
    return cleaned ? bounded(cleaned, limit) : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (!part) continue;
    const text = nonEmptyString(part.text);
    if (text && (part.type === "input_text" || part.type === "output_text" || part.type === "text" || part.type === undefined)) {
      const cleaned = stripCodexInjectedContext(text);
      if (cleaned) parts.push(cleaned);
    }
  }
  const joined = parts.join("\n").trim();
  if (joined) return bounded(joined, limit);
  if (content.some((block) => {
    const type = record(block)?.type;
    return type === "input_image" || type === "image";
  })) {
    return "[Image attached]";
  }
  return undefined;
}

function extractMessageText(content: unknown, limit = 32_768): string | undefined {
  if (typeof content === "string") return bounded(content, limit);
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const part = record(block);
    if (!part) continue;
    const text = nonEmptyString(part.text);
    if (text && (part.type === "input_text" || part.type === "output_text" || part.type === "text" || part.type === undefined)) {
      parts.push(text);
    }
  }
  const joined = parts.join("\n").trim();
  if (joined) return bounded(joined, limit);
  if (content.some((block) => {
    const type = record(block)?.type;
    return type === "input_image" || type === "image";
  })) {
    return "[Image attached]";
  }
  return undefined;
}

function extractReasoningText(payload: Record<string, unknown>, limit = 16_384): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(payload.summary)) {
    for (const block of payload.summary) {
      const text = nonEmptyString(record(block)?.text);
      if (text) parts.push(text);
    }
  }
  if (!parts.length && Array.isArray(payload.content)) {
    for (const block of payload.content) {
      const text = nonEmptyString(record(block)?.text);
      if (text) parts.push(text);
    }
  }
  if (!parts.length) {
    const direct = nonEmptyString(payload.text) ?? nonEmptyString(payload.summary_text);
    if (direct) parts.push(direct);
  }
  const joined = parts.join("\n").trim();
  return joined ? bounded(joined, limit) : undefined;
}

function turnBoundary(rec: JsonlRecord): boolean {
  const entry = rec.value;
  if (entry.type === "turn_context") return true;
  if (entry.type === "event_msg") {
    const pt = record(entry.payload)?.type;
    return pt === "task_started";
  }
  return false;
}

export interface MappedCodexTimeline {
  items: ProviderTimelineItem[];
  timestamps: Record<string, string>;
  hasPendingToolCalls: boolean;
}

type EmittedMirrorKind = "user" | "assistant" | "reasoning";

interface EmittedMirrorEvent {
  slot: number;
  id: string;
  kind: EmittedMirrorKind;
  trimmedText: string;
}

export interface CodexTimelineState {
  readonly namespace: string;
  turnIdx: number;
  items: (ProviderTimelineItem | null)[];
  tombstoneCount: number;
  timestamps: Record<string, string>;
  pendingTools: Map<string, { position: number; name: string; input: unknown }[]>;
  responseUserByTurn: Map<number, Set<string>>;
  responseAssistantByTurn: Map<number, Set<string>>;
  responseReasoningByTurn: Map<number, Set<string>>;
  emittedMirrorsByTurn: Map<number, EmittedMirrorEvent[]>;
  emittedTurnErrors: Set<string>;
}

export function createCodexTimelineState(namespace: string): CodexTimelineState {
  return {
    namespace,
    turnIdx: 0,
    items: [],
    tombstoneCount: 0,
    timestamps: {},
    pendingTools: new Map(),
    responseUserByTurn: new Map(),
    responseAssistantByTurn: new Map(),
    responseReasoningByTurn: new Map(),
    emittedMirrorsByTurn: new Map(),
    emittedTurnErrors: new Set(),
  };
}

export function foldCodexTimeline(state: CodexTimelineState, records: readonly JsonlRecord[]): void {
  const { namespace, items, timestamps, pendingTools } = state;

  const addSeen = (map: Map<number, Set<string>>, turn: number, text: string) => {
    let set = map.get(turn);
    if (!set) {
      set = new Set();
      map.set(turn, set);
    }
    set.add(text.trim());
  };

  const hasNearbyResponse = (map: Map<number, Set<string>>, turn: number, text: string): boolean => {
    const trimmed = text.trim();
    return Boolean(
      map.get(turn)?.has(trimmed) ||
      map.get(turn - 1)?.has(trimmed) ||
      map.get(turn + 1)?.has(trimmed),
    );
  };

  const suppressMirrors = (kind: EmittedMirrorKind, turn: number, text: string) => {
    const trimmed = text.trim();
    for (const candidateTurn of [turn, turn - 1]) {
      const list = state.emittedMirrorsByTurn.get(candidateTurn);
      if (!list?.length) continue;
      let writeIdx = 0;
      for (let i = 0; i < list.length; i++) {
        const ev = list[i]!;
        if (ev.kind === kind && ev.trimmedText === trimmed) {
          if (items[ev.slot] !== null) {
            items[ev.slot] = null;
            state.tombstoneCount++;
            const idStillUsed = list.some(
              (other, idx) =>
                idx !== i && other.id === ev.id && !(other.kind === kind && other.trimmedText === trimmed),
            );
            if (!idStillUsed) delete timestamps[ev.id];
          }
        } else {
          list[writeIdx++] = ev;
        }
      }
      list.length = writeIdx;
      if (!list.length) state.emittedMirrorsByTurn.delete(candidateTurn);
    }
  };

  const recordEmittedMirror = (kind: EmittedMirrorKind, turn: number, slot: number, id: string, text: string) => {
    let list = state.emittedMirrorsByTurn.get(turn);
    if (!list) {
      list = [];
      state.emittedMirrorsByTurn.set(turn, list);
    }
    list.push({ slot, id, kind, trimmedText: text.trim() });
  };

  for (const rec of records) {
    if (turnBoundary(rec)) {
      const expiredTurn = state.turnIdx - 1;
      state.turnIdx++;
      state.emittedTurnErrors.clear();
      if (expiredTurn >= 0) {
        state.responseUserByTurn.delete(expiredTurn);
        state.responseAssistantByTurn.delete(expiredTurn);
        state.responseReasoningByTurn.delete(expiredTurn);
        state.emittedMirrorsByTurn.delete(expiredTurn);
      }
    }
    const turnIdx = state.turnIdx;
    const entry = rec.value;
    const timestamp = nonEmptyString(entry.timestamp);
    const ordinal = typeof entry.ordinal === "number" && Number.isSafeInteger(entry.ordinal) ? entry.ordinal : rec.lineIndex;
    const makeId = (kind: string, suffix?: string | number) =>
      `${namespace}:${JSON.stringify(suffix !== undefined ? [ordinal, kind, suffix] : [ordinal, kind])}`;
    const emit = (item: ProviderTimelineItem): number => {
      if (timestamp) timestamps[item.id] = timestamp;
      items.push(item);
      return items.length - 1;
    };

    if (entry.type === "compacted") {
      emit({ type: "compaction", id: makeId("compaction"), status: "completed" });
      continue;
    }

    const payload = record(entry.payload);
    if (!payload) continue;

    if (entry.type === "response_item") {
      switch (payload.type) {
        case "message": {
          if (payload.role === "developer" || payload.role === "system") break;
          const nativeId = nonEmptyString(payload.id);
          if (payload.role === "user") {
            const text = extractCodexUserMessageText(payload.content);
            if (!text) break;
            addSeen(state.responseUserByTurn, turnIdx, text);
            suppressMirrors("user", turnIdx, text);
            const id = makeId("user", nativeId);
            emit({ type: "user_message", id, messageId: nativeId ?? id, text });
          } else if (payload.role === "assistant") {
            const text = extractMessageText(payload.content);
            if (!text) break;
            addSeen(state.responseAssistantByTurn, turnIdx, text);
            suppressMirrors("assistant", turnIdx, text);
            emit({ type: "assistant_message", id: makeId("assistant", nativeId), text });
          }
          break;
        }
        case "reasoning": {
          const text = extractReasoningText(payload);
          if (text) {
            addSeen(state.responseReasoningByTurn, turnIdx, text);
            suppressMirrors("reasoning", turnIdx, text);
            emit({ type: "reasoning", id: makeId("reasoning", nonEmptyString(payload.id)), text });
          }
          break;
        }
        case "function_call": {
          const name = nonEmptyString(payload.name);
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id);
          if (!name || !callId) break;
          const input = parseJsonObject(payload.arguments);
          const itemId = makeId("tool", callId);
          const { detail } = mapCodexToolDetail(name, input);
          const stack = pendingTools.get(callId) ?? [];
          stack.push({ position: items.length, name, input });
          pendingTools.set(callId, stack);
          emit({
            type: "tool_call",
            id: itemId,
            callId: itemId,
            name: bounded(name, 256) ?? name,
            detail,
            status: "running",
            error: null,
          });
          break;
        }
        case "custom_tool_call": {
          const name = nonEmptyString(payload.name);
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id);
          if (!name || !callId) break;
          const input = name.toLowerCase() === "apply_patch" ? payload.input : parseJsonObject(payload.input);
          const itemId = makeId("tool", callId);
          const { detail } = mapCodexToolDetail(name, input);
          const stack = pendingTools.get(callId) ?? [];
          stack.push({ position: items.length, name, input });
          pendingTools.set(callId, stack);
          emit({
            type: "tool_call",
            id: itemId,
            callId: itemId,
            name: bounded(name, 256) ?? name,
            detail,
            status: "running",
            error: null,
          });
          break;
        }
        case "function_call_output":
        case "custom_tool_call_output": {
          const callId = nonEmptyString(payload.call_id);
          const stack = callId ? pendingTools.get(callId) : undefined;
          const call = stack?.pop();
          if (stack && !stack.length && callId) pendingTools.delete(callId);
          const name = call?.name ?? "tool";
          const itemId = call ? items[call.position]!.id : makeId("tool-result", callId);
          const mapped = mapCodexToolDetail(name, call?.input, payload.output);
          const row: ToolItem = mapped.failed
            ? {
                type: "tool_call",
                id: itemId,
                callId: itemId,
                name: bounded(name, 256) ?? "tool",
                detail: mapped.detail,
                status: "failed",
                error: mapped.errorText ?? "Tool failed.",
              }
            : {
                type: "tool_call",
                id: itemId,
                callId: itemId,
                name: bounded(name, 256) ?? "tool",
                detail: mapped.detail,
                status: "completed",
                error: null,
              };
          if (call) items[call.position] = row;
          else emit(row);
          break;
        }
        case "local_shell_call": {
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id) ?? String(ordinal);
          const action = record(payload.action);
          const itemId = makeId("shell", callId);
          const { detail } = mapCodexToolDetail("shell", action);
          const statusRaw = nonEmptyString(payload.status);
          const status = statusRaw === "completed" ? "completed" : statusRaw === "failed" ? "failed" : "running";
          if (status === "running") {
            const stack = pendingTools.get(callId) ?? [];
            stack.push({ position: items.length, name: "shell", input: action });
            pendingTools.set(callId, stack);
          }
          const baseShell = {
            type: "tool_call" as const,
            id: itemId,
            callId: itemId,
            name: "shell",
            detail,
          };
          if (status === "failed") emit({ ...baseShell, status: "failed", error: "Command failed." });
          else emit({ ...baseShell, status, error: null });
          break;
        }
        case "web_search_call": {
          const callId = nonEmptyString(payload.id) ?? nonEmptyString(payload.call_id) ?? String(ordinal);
          const itemId = makeId("web_search", callId);
          const statusRaw = nonEmptyString(payload.status);
          const status = statusRaw === "in_progress" ? "running" : statusRaw === "failed" ? "failed" : "completed";
          const baseWeb = {
            type: "tool_call" as const,
            id: itemId,
            callId: itemId,
            name: "web_search",
            detail: { type: "unknown" as const, input: genericInput(payload.action), output: null },
          };
          if (status === "failed") emit({ ...baseWeb, status: "failed", error: "Web search failed." });
          else emit({ ...baseWeb, status, error: null });
          break;
        }
      }
      continue;
    }

    if (entry.type === "event_msg") {
      switch (payload.type) {
        case "user_message": {
          const text = bounded(payload.message ?? payload.text, 32_768);
          if (!text) break;
          if (hasNearbyResponse(state.responseUserByTurn, turnIdx, text)) break;
          const id = makeId("user-event");
          const slot = emit({ type: "user_message", id, messageId: id, text });
          recordEmittedMirror("user", turnIdx, slot, id, text);
          break;
        }
        case "agent_message": {
          const text = bounded(payload.message ?? payload.text, 32_768);
          if (!text) break;
          if (hasNearbyResponse(state.responseAssistantByTurn, turnIdx, text)) break;
          const id = makeId("assistant-event");
          const slot = emit({ type: "assistant_message", id, text });
          recordEmittedMirror("assistant", turnIdx, slot, id, text);
          break;
        }
        case "agent_reasoning": {
          const text = bounded(payload.text ?? payload.message, 16_384);
          if (!text) break;
          if (hasNearbyResponse(state.responseReasoningByTurn, turnIdx, text)) break;
          const id = makeId("reasoning-event");
          const slot = emit({ type: "reasoning", id, text });
          recordEmittedMirror("reasoning", turnIdx, slot, id, text);
          break;
        }
        case "turn_aborted": {
          for (const stack of pendingTools.values()) {
            for (const call of stack) {
              const existing = items[call.position];
              if (existing && existing.type === "tool_call" && existing.status === "running") {
                items[call.position] = { ...existing, status: "canceled", error: null };
              }
            }
          }
          pendingTools.clear();
          state.emittedTurnErrors.clear();
          break;
        }
        case "context_compacted": {
          emit({ type: "compaction", id: makeId("compaction-event"), status: "completed" });
          break;
        }
        case "error": {
          const message = extractCodexErrorMessage(payload.message) ?? extractCodexErrorMessage(payload.error);
          if (message) {
            state.emittedTurnErrors.add(message.trim());
            emit({ type: "error", id: makeId("error"), message });
          }
          break;
        }
        case "task_complete": {
          const message = extractCodexErrorMessage(payload.error);
          if (message && !state.emittedTurnErrors.has(message.trim())) {
            emit({ type: "error", id: makeId("error"), message });
          }
          state.emittedTurnErrors.clear();
          break;
        }
      }
    }
  }
}

export function codexTimelineSnapshot(state: CodexTimelineState): MappedCodexTimeline {
  const items: ProviderTimelineItem[] =
    state.tombstoneCount === 0
      ? (state.items.slice() as ProviderTimelineItem[])
      : state.items.filter((item): item is ProviderTimelineItem => item !== null);
  return {
    items,
    timestamps: { ...state.timestamps },
    hasPendingToolCalls: state.pendingTools.size > 0,
  };
}

/**
 * Map Codex rollout JSONL records into `ProviderTimelineItem`s while deduplicating
 * `event_msg` mirrors (`user_message`, `agent_message`, `agent_reasoning`) that also
 * appear as authoritative `response_item` records within the same turn.
 */
export function mapCodexRecordsToProviderItems(records: readonly JsonlRecord[], namespace: string): MappedCodexTimeline {
  // Pass 1: record which (turnIdx, kind, trimmedText) exist in primary `response_item` entries.
  const responseUserByTurn = new Map<number, Set<string>>();
  const responseAssistantByTurn = new Map<number, Set<string>>();
  const responseReasoningByTurn = new Map<number, Set<string>>();
  const addSeen = (map: Map<number, Set<string>>, turn: number, text: string) => {
    let set = map.get(turn);
    if (!set) {
      set = new Set();
      map.set(turn, set);
    }
    set.add(text.trim());
  };

  let scanTurn = 0;
  for (const rec of records) {
    if (turnBoundary(rec)) scanTurn++;
    const entry = rec.value;
    if (entry.type !== "response_item") continue;
    const payload = record(entry.payload);
    if (!payload) continue;
    if (payload.type === "message") {
      if (payload.role === "user") {
        const text = extractCodexUserMessageText(payload.content);
        if (text) addSeen(responseUserByTurn, scanTurn, text);
      } else if (payload.role === "assistant") {
        const text = extractMessageText(payload.content);
        if (text) addSeen(responseAssistantByTurn, scanTurn, text);
      }
    } else if (payload.type === "reasoning") {
      const text = extractReasoningText(payload);
      if (text) addSeen(responseReasoningByTurn, scanTurn, text);
    }
  }

  // Pass 2: emit timeline items and pair tool calls with outputs by `call_id`.
  const items: ProviderTimelineItem[] = [];
  const timestamps: Record<string, string> = {};
  const pendingTools = new Map<string, { position: number; name: string; input: unknown }[]>();
  const emittedTurnErrors = new Set<string>();

  const hasNearbyResponse = (map: Map<number, Set<string>>, turn: number, text: string): boolean => {
    const trimmed = text.trim();
    return Boolean(
      map.get(turn)?.has(trimmed) ||
      map.get(turn - 1)?.has(trimmed) ||
      map.get(turn + 1)?.has(trimmed),
    );
  };

  let turnIdx = 0;
  for (const rec of records) {
    if (turnBoundary(rec)) {
      turnIdx++;
      emittedTurnErrors.clear();
    }
    const entry = rec.value;
    const timestamp = nonEmptyString(entry.timestamp);
    const ordinal = typeof entry.ordinal === "number" && Number.isSafeInteger(entry.ordinal) ? entry.ordinal : rec.lineIndex;
    const makeId = (kind: string, suffix?: string | number) =>
      `${namespace}:${JSON.stringify(suffix !== undefined ? [ordinal, kind, suffix] : [ordinal, kind])}`;
    const emit = (item: ProviderTimelineItem) => {
      if (timestamp) timestamps[item.id] = timestamp;
      items.push(item);
    };

    if (entry.type === "compacted") {
      emit({ type: "compaction", id: makeId("compaction"), status: "completed" });
      continue;
    }

    const payload = record(entry.payload);
    if (!payload) continue;

    if (entry.type === "response_item") {
      switch (payload.type) {
        case "message": {
          if (payload.role === "developer" || payload.role === "system") break;
          const nativeId = nonEmptyString(payload.id);
          if (payload.role === "user") {
            const text = extractCodexUserMessageText(payload.content);
            if (!text) break;
            const id = makeId("user", nativeId);
            emit({ type: "user_message", id, messageId: nativeId ?? id, text });
          } else if (payload.role === "assistant") {
            const text = extractMessageText(payload.content);
            if (!text) break;
            emit({ type: "assistant_message", id: makeId("assistant", nativeId), text });
          }
          break;
        }
        case "reasoning": {
          const text = extractReasoningText(payload);
          if (text) emit({ type: "reasoning", id: makeId("reasoning", nonEmptyString(payload.id)), text });
          break;
        }
        case "function_call": {
          const name = nonEmptyString(payload.name);
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id);
          if (!name || !callId) break;
          const input = parseJsonObject(payload.arguments);
          const itemId = makeId("tool", callId);
          const { detail } = mapCodexToolDetail(name, input);
          const stack = pendingTools.get(callId) ?? [];
          stack.push({ position: items.length, name, input });
          pendingTools.set(callId, stack);
          emit({
            type: "tool_call",
            id: itemId,
            callId: itemId,
            name: bounded(name, 256) ?? name,
            detail,
            status: "running",
            error: null,
          });
          break;
        }
        case "custom_tool_call": {
          const name = nonEmptyString(payload.name);
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id);
          if (!name || !callId) break;
          const input = name.toLowerCase() === "apply_patch" ? payload.input : parseJsonObject(payload.input);
          const itemId = makeId("tool", callId);
          const { detail } = mapCodexToolDetail(name, input);
          const stack = pendingTools.get(callId) ?? [];
          stack.push({ position: items.length, name, input });
          pendingTools.set(callId, stack);
          emit({
            type: "tool_call",
            id: itemId,
            callId: itemId,
            name: bounded(name, 256) ?? name,
            detail,
            status: "running",
            error: null,
          });
          break;
        }
        case "function_call_output":
        case "custom_tool_call_output": {
          const callId = nonEmptyString(payload.call_id);
          const stack = callId ? pendingTools.get(callId) : undefined;
          const call = stack?.pop();
          if (stack && !stack.length && callId) pendingTools.delete(callId);
          const name = call?.name ?? "tool";
          const itemId = call ? items[call.position]!.id : makeId("tool-result", callId);
          const mapped = mapCodexToolDetail(name, call?.input, payload.output);
          const row: ToolItem = mapped.failed
            ? {
                type: "tool_call",
                id: itemId,
                callId: itemId,
                name: bounded(name, 256) ?? "tool",
                detail: mapped.detail,
                status: "failed",
                error: mapped.errorText ?? "Tool failed.",
              }
            : {
                type: "tool_call",
                id: itemId,
                callId: itemId,
                name: bounded(name, 256) ?? "tool",
                detail: mapped.detail,
                status: "completed",
                error: null,
              };
          if (call) items[call.position] = row;
          else emit(row);
          break;
        }
        case "local_shell_call": {
          const callId = nonEmptyString(payload.call_id) ?? nonEmptyString(payload.id) ?? String(ordinal);
          const action = record(payload.action);
          const itemId = makeId("shell", callId);
          const { detail } = mapCodexToolDetail("shell", action);
          const statusRaw = nonEmptyString(payload.status);
          const status = statusRaw === "completed" ? "completed" : statusRaw === "failed" ? "failed" : "running";
          if (status === "running") {
            const stack = pendingTools.get(callId) ?? [];
            stack.push({ position: items.length, name: "shell", input: action });
            pendingTools.set(callId, stack);
          }
          const baseShell = {
            type: "tool_call" as const,
            id: itemId,
            callId: itemId,
            name: "shell",
            detail,
          };
          if (status === "failed") emit({ ...baseShell, status: "failed", error: "Command failed." });
          else emit({ ...baseShell, status, error: null });
          break;
        }
        case "web_search_call": {
          const callId = nonEmptyString(payload.id) ?? nonEmptyString(payload.call_id) ?? String(ordinal);
          const itemId = makeId("web_search", callId);
          const statusRaw = nonEmptyString(payload.status);
          const status = statusRaw === "in_progress" ? "running" : statusRaw === "failed" ? "failed" : "completed";
          const baseWeb = {
            type: "tool_call" as const,
            id: itemId,
            callId: itemId,
            name: "web_search",
            detail: { type: "unknown" as const, input: genericInput(payload.action), output: null },
          };
          if (status === "failed") emit({ ...baseWeb, status: "failed", error: "Web search failed." });
          else emit({ ...baseWeb, status, error: null });
          break;
        }
      }
      continue;
    }

    if (entry.type === "event_msg") {
      switch (payload.type) {
        case "user_message": {
          const text = bounded(payload.message ?? payload.text, 32_768);
          if (!text) break;
          if (hasNearbyResponse(responseUserByTurn, turnIdx, text)) break;
          const id = makeId("user-event");
          emit({ type: "user_message", id, messageId: id, text });
          break;
        }
        case "agent_message": {
          const text = bounded(payload.message ?? payload.text, 32_768);
          if (!text) break;
          if (hasNearbyResponse(responseAssistantByTurn, turnIdx, text)) break;
          emit({ type: "assistant_message", id: makeId("assistant-event"), text });
          break;
        }
        case "agent_reasoning": {
          const text = bounded(payload.text ?? payload.message, 16_384);
          if (!text) break;
          if (hasNearbyResponse(responseReasoningByTurn, turnIdx, text)) break;
          emit({ type: "reasoning", id: makeId("reasoning-event"), text });
          break;
        }
        case "turn_aborted": {
          for (const stack of pendingTools.values()) {
            for (const call of stack) {
              const existing = items[call.position];
              if (existing && existing.type === "tool_call" && existing.status === "running") {
                items[call.position] = { ...existing, status: "canceled", error: null };
              }
            }
          }
          pendingTools.clear();
          emittedTurnErrors.clear();
          break;
        }
        case "context_compacted": {
          emit({ type: "compaction", id: makeId("compaction-event"), status: "completed" });
          break;
        }
        case "error": {
          const message = extractCodexErrorMessage(payload.message) ?? extractCodexErrorMessage(payload.error);
          if (message) {
            emittedTurnErrors.add(message.trim());
            emit({ type: "error", id: makeId("error"), message });
          }
          break;
        }
        case "task_complete": {
          const message = extractCodexErrorMessage(payload.error);
          if (message && !emittedTurnErrors.has(message.trim())) {
            emit({ type: "error", id: makeId("error"), message });
          }
          emittedTurnErrors.clear();
          break;
        }
        // `item_completed` mirrors `response_item:message`; `task_started`, `task_complete`
        // (without `error`), `token_count`, `thread_settings_applied` affect turn state/metadata only.
      }
    }
  }

  return { items, timestamps, hasPendingToolCalls: pendingTools.size > 0 };
}
