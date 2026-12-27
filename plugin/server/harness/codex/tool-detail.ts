import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { truncateShellOutput } from "../kit/hook-text-sanitize.js";
import { bounded, extractCodexErrorMessage, nonEmptyString, record } from "./values.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];

const TEXT_LIMIT = 8192;
const QUERY_LIMIT = 2048;
const URL_LIMIT = 2048;
const TITLE_LIMIT = 512;
const MAX_WEB_RESULTS = 50;
const HTTP_URL_RE = /^https?:\/\//i;
const CODEX_SHELL_HEADER_EXIT_RE = /^(?:Process exited with code |Exit code: )(-?\d+)$/;
const CODEX_SHELL_HEADER_META_RE =
  /^(?:Chunk ID: \S.*|Wall time: .+|Duration: .+|Process running with session ID .+|Original token count: \d+|Total output lines: \d+)$/;
const MAX_CODEX_SHELL_HEADER_LINES = 8;

/**
 * Extract an exit code only from Codex's anchored outer shell metadata header
 * (known metadata lines from the start of the string up to `Output:`), never
 * from command stdout/stderr after `Output:` or from unheadered output.
 */
function parseCodexShellHeaderExitCode(raw: string): number | null {
  let pos = 0;
  let exitCode: number | null = null;
  for (let lineCount = 0; lineCount < MAX_CODEX_SHELL_HEADER_LINES && pos <= raw.length; lineCount++) {
    const nl = raw.indexOf("\n", pos);
    const rawLine = nl === -1 ? raw.slice(pos) : raw.slice(pos, nl);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "Output:") return exitCode;
    const exitMatch = CODEX_SHELL_HEADER_EXIT_RE.exec(line);
    if (exitMatch) {
      if (exitCode !== null) return null;
      const parsed = Number(exitMatch[1]);
      if (!Number.isSafeInteger(parsed)) return null;
      exitCode = parsed;
    } else if (!CODEX_SHELL_HEADER_META_RE.test(line)) {
      return null;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return null;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nonBlankBounded(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  return bounded(value, limit);
}

function nonBlankTrimmed(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? bounded(trimmed, limit) : undefined;
}

function validHttpUrl(value: unknown, limit = URL_LIMIT): string | undefined {
  const text = nonBlankTrimmed(value, limit);
  return text && HTTP_URL_RE.test(text) ? text : undefined;
}

function firstNonBlankString(value: unknown, limit: number): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const entry of value) {
    const text = nonBlankBounded(entry, limit);
    if (text !== undefined) return text;
  }
  return undefined;
}

function nonNegFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function genericInput(input: unknown): Json {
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

export function parseJsonObject(raw: unknown): unknown {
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

function parseOutputText(
  raw: unknown,
  cut: (value: unknown) => string | undefined,
  isShell: boolean,
): { text?: string; exitCode?: number | null; failed: boolean } {
  if (typeof raw !== "string") {
    const obj = record(raw);
    if (!obj) return { failed: false };
    const meta = record(obj.metadata);
    const rawCode = obj.exit_code ?? meta?.exit_code;
    const text = cut(obj.output ?? obj.text ?? obj.stdout);
    const exitCode = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : null;
    return { text, exitCode, failed: (exitCode !== null && exitCode !== 0) || obj.success === false };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { failed: false };

  // Codex tool outputs may be JSON `{ output, metadata: { exit_code } }` or (for shell tools)
  // plain text with an anchored outer metadata header preceding `Output:`.
  if (trimmed.startsWith("{")) {
    try {
      const parsed = record(JSON.parse(trimmed));
      if (parsed && ("output" in parsed || "metadata" in parsed || "exit_code" in parsed || "success" in parsed)) {
        const meta = record(parsed.metadata);
        const rawCode = parsed.exit_code ?? meta?.exit_code;
        const exitCode = typeof rawCode === "number" && Number.isSafeInteger(rawCode) ? rawCode : null;
        const text = cut(typeof parsed.output === "string" ? parsed.output : raw);
        return { text, exitCode, failed: (exitCode !== null && exitCode !== 0) || parsed.success === false };
      }
    } catch {
      // Fall through to plain text parsing.
    }
  }

  const validExit = isShell ? parseCodexShellHeaderExitCode(raw) : null;
  return {
    text: cut(raw),
    exitCode: validExit,
    failed: validExit !== null && validExit !== 0,
  };
}

export function mapCodexToolDetail(name: string, input: unknown, rawOutput?: unknown): { detail: ProviderToolCallDetail; failed: boolean; errorText?: string } {
  const args = record(input);
  const normalized = name.toLowerCase();
  const isShell = normalized === "shell" || normalized === "shell_command" || normalized === "exec_command" || normalized === "container.exec" || normalized === "bash";
  const cutOutput = isShell ? (value: unknown) => truncateShellOutput(nonEmptyString(value), TEXT_LIMIT) : bounded;
  const parsedOutput = parseOutputText(rawOutput, cutOutput, isShell);
  const output = parsedOutput.text;

  if (isShell) {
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
        errorText: parsedOutput.failed
          ? typeof parsedOutput.exitCode === "number" && parsedOutput.exitCode !== 0
            ? `Command exited with code ${parsedOutput.exitCode}.`
            : "Command failed."
          : undefined,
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

function extractCodexWebResults(rawResults: unknown): {
  webResults: Array<{ title: string; url: string }>;
  fallbackContent?: string;
} {
  const webResults: Array<{ title: string; url: string }> = [];
  const seenUrls = new Set<string>();
  const textParts: string[] = [];

  if (!Array.isArray(rawResults)) return { webResults };

  for (const entry of rawResults) {
    if (typeof entry === "string") {
      if (textParts.length < MAX_WEB_RESULTS) {
        const trimmed = entry.trim();
        if (trimmed.length > 0) textParts.push(trimmed);
      }
      continue;
    }
    const obj = record(entry);
    if (!obj) continue;
    const url = validHttpUrl(obj.url, URL_LIMIT);
    if (url) {
      if (webResults.length < MAX_WEB_RESULTS && !seenUrls.has(url)) {
        seenUrls.add(url);
        const title = nonBlankBounded(obj.title, TITLE_LIMIT) ?? url;
        webResults.push({ title, url });
      }
      continue;
    }
    if (textParts.length < MAX_WEB_RESULTS) {
      const title = nonBlankBounded(obj.title, TITLE_LIMIT);
      const snippet = nonBlankBounded(obj.snippet ?? obj.text ?? obj.content, TEXT_LIMIT);
      if (title && snippet) textParts.push(`${title} — ${snippet}`);
      else if (title ?? snippet) textParts.push((title ?? snippet)!);
    }
  }

  return {
    webResults,
    ...(textParts.length > 0 ? { fallbackContent: bounded(textParts.join("\n"), TEXT_LIMIT) } : {}),
  };
}

function extractCodexFetchResult(rawResults: unknown): string | undefined {
  if (!Array.isArray(rawResults)) return undefined;
  const parts: string[] = [];
  for (const entry of rawResults) {
    if (parts.length >= MAX_WEB_RESULTS) break;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) parts.push(trimmed);
      continue;
    }
    const obj = record(entry);
    if (!obj) continue;
    const title = nonBlankBounded(obj.title, TITLE_LIMIT);
    const snippet = nonBlankBounded(obj.snippet ?? obj.text ?? obj.content, TEXT_LIMIT);
    if (title && snippet) parts.push(`${title}\n${snippet}`);
    else if (title ?? snippet) parts.push((title ?? snippet)!);
  }
  return parts.length > 0 ? bounded(parts.join("\n\n"), TEXT_LIMIT) : undefined;
}

export interface CodexWebSearchDetailInput {
  action: unknown;
  fallbackQuery?: unknown;
  results?: unknown;
  durationMs?: number;
  rawInput?: unknown;
  failed?: boolean;
}

export function mapCodexWebSearchDetail(options: CodexWebSearchDetailInput): ProviderToolCallDetail {
  const action = record(options.action);
  const actionType = nonEmptyString(action?.type);
  const durationMs = !options.failed ? nonNegFinite(options.durationMs) : undefined;
  const unknownFallback = (): ProviderToolCallDetail => ({
    type: "unknown",
    input: genericInput(options.rawInput ?? options.action),
    output: null,
  });

  if (actionType === "open_page" || actionType === "openPage") {
    const url = nonBlankTrimmed(action?.url, URL_LIMIT);
    if (!url) return unknownFallback();
    if (options.failed) return { type: "fetch", url };
    const result = extractCodexFetchResult(options.results);
    return {
      type: "fetch",
      url,
      ...(result !== undefined ? { result } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  if (actionType === "find_in_page" || actionType === "findInPage") {
    const query = nonBlankBounded(action?.pattern, QUERY_LIMIT) ?? nonBlankBounded(action?.query, QUERY_LIMIT);
    if (!query) return unknownFallback();
    const pageUrl = validHttpUrl(action?.url, URL_LIMIT);
    const annotations = pageUrl ? [pageUrl] : undefined;
    if (options.failed) {
      return {
        type: "search",
        query,
        toolName: "web_search",
        ...(annotations ? { annotations } : {}),
      };
    }
    const { webResults, fallbackContent } = extractCodexWebResults(options.results);
    return {
      type: "search",
      query,
      toolName: "web_search",
      ...(annotations ? { annotations } : {}),
      ...(webResults.length > 0 ? { webResults } : fallbackContent !== undefined ? { content: fallbackContent } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  if (actionType === "search" || actionType === undefined) {
    const query =
      nonBlankBounded(action?.query, QUERY_LIMIT) ??
      firstNonBlankString(action?.queries, QUERY_LIMIT) ??
      nonBlankBounded(options.fallbackQuery, QUERY_LIMIT);
    if (!query) return unknownFallback();
    if (options.failed) {
      return { type: "search", query, toolName: "web_search" };
    }
    const { webResults, fallbackContent } = extractCodexWebResults(options.results);
    return {
      type: "search",
      query,
      toolName: "web_search",
      ...(webResults.length > 0 ? { webResults } : fallbackContent !== undefined ? { content: fallbackContent } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  return unknownFallback();
}

export function applyCodexWebSearchCall(params: {
  payload: Record<string, unknown>;
  ordinal: number;
  makeId: (kind: string, suffix?: string | number) => string;
  items: (ProviderTimelineItem | null)[];
  pendingTools: Map<string, Array<{ position: number; name: string; input: unknown }>>;
  emit: (item: ProviderTimelineItem) => unknown;
}): void {
  const { payload, ordinal, makeId, items, pendingTools, emit } = params;
  const explicitCallId = nonEmptyString(payload.id) ?? nonEmptyString(payload.call_id);
  const callId = explicitCallId ?? String(ordinal);
  const pendingKey = explicitCallId ? `web_search:${explicitCallId}` : `web_search:ordinal:${ordinal}`;
  const statusRaw = nonEmptyString(payload.status);
  const status =
    statusRaw === "in_progress" || statusRaw === "searching"
      ? "running"
      : statusRaw === "failed"
        ? "failed"
        : "completed";

  const stack = explicitCallId ? pendingTools.get(pendingKey) : undefined;
  const existingCall = status === "running" ? stack?.at(-1) : stack?.pop();
  if (status !== "running" && stack && !stack.length) pendingTools.delete(pendingKey);

  const effectiveAction = record(payload.action) !== undefined ? payload.action : existingCall?.input;
  const existingItem = existingCall ? items[existingCall.position] : undefined;
  const resolvedId = existingItem ? existingItem.id : makeId("web_search", callId);
  const detail = mapCodexWebSearchDetail({
    action: effectiveAction,
    rawInput: effectiveAction ?? payload.action,
    failed: status === "failed",
  });

  const row: ToolItem =
    status === "failed"
      ? {
          type: "tool_call",
          id: resolvedId,
          callId: resolvedId,
          name: "web_search",
          detail,
          status: "failed",
          error: extractCodexErrorMessage(payload.error) ?? "Web search failed.",
        }
      : {
          type: "tool_call",
          id: resolvedId,
          callId: resolvedId,
          name: "web_search",
          detail,
          status,
          error: null,
        };

  if (existingCall) {
    if (status === "running") existingCall.input = effectiveAction;
    items[existingCall.position] = row;
  } else {
    const position = items.length;
    emit(row);
    if (status === "running") {
      const pendingStack = pendingTools.get(pendingKey) ?? [];
      pendingStack.push({ position, name: "web_search", input: effectiveAction });
      pendingTools.set(pendingKey, pendingStack);
    }
  }
}

export function mapCodexExtensionWebSearchItem(
  payload: Record<string, unknown>,
  ordinal: number,
  makeId: (kind: string, suffix?: string | number) => string,
): ToolItem | null {
  const item = record(payload.item);
  if (item?.type !== "Extension" || item.kind !== "web.search") return null;

  const callId = nonEmptyString(item.id) ?? String(ordinal);
  const itemId = makeId("web_search", callId);
  const statusRaw = nonEmptyString(item.status) ?? nonEmptyString(payload.status);
  const errorMsg = extractCodexErrorMessage(item.error) ?? extractCodexErrorMessage(payload.error);
  const failed = statusRaw === "failed" || errorMsg !== undefined;

  const startedAt =
    typeof payload.started_at_ms === "number" && Number.isFinite(payload.started_at_ms)
      ? payload.started_at_ms
      : undefined;
  const completedAt =
    typeof payload.completed_at_ms === "number" && Number.isFinite(payload.completed_at_ms)
      ? payload.completed_at_ms
      : undefined;
  const durationMs =
    startedAt !== undefined && completedAt !== undefined && completedAt >= startedAt
      ? completedAt - startedAt
      : undefined;

  const detail = mapCodexWebSearchDetail({
    action: item.action,
    fallbackQuery: item.query,
    results: item.results,
    durationMs,
    rawInput: item.action ?? item,
    failed,
  });

  if (failed) {
    return {
      type: "tool_call",
      id: itemId,
      callId: itemId,
      name: "web_search",
      detail,
      status: "failed",
      error: errorMsg ?? "Web search failed.",
    };
  }
  return {
    type: "tool_call",
    id: itemId,
    callId: itemId,
    name: "web_search",
    detail,
    status: "completed",
    error: null,
  };
}
