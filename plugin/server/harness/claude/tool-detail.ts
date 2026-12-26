import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { truncateShellOutput } from "../kit/hook-text-sanitize.js";
import { count, record, string, type Row } from "./transcript.js";

type Json = Extract<ProviderToolCallDetail, { type: "unknown" }>["input"];
type GrepMode = NonNullable<Extract<ProviderToolCallDetail, { type: "search" }>["mode"]>;

const TEXT_LIMIT = 8192;
const PATH_LIMIT = 2048;
const QUERY_LIMIT = 2048;
const URL_LIMIT = 2048;
const TITLE_LIMIT = 512;
const CODE_TEXT_LIMIT = 128;
const MAX_FILE_PATHS = 200;
const MAX_WEB_RESULTS = 50;
const HTTP_URL_RE = /^https?:\/\//i;
// Anchored to the start of the result text, so the same words inside command output are not read as a status.
const FAILED_EXIT_CODE_RE = /^Exit code (\d+)(?=\r?\n|$)/;

export function bounded(value: unknown, limit = TEXT_LIMIT): string | undefined {
  const text = string(value);
  return text && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function nonBlankBounded(value: unknown, limit: number): string | undefined {
  const text = string(value);
  if (!text || text.trim().length === 0) return undefined;
  return bounded(text, limit);
}

function nonBlankTrimmed(value: unknown, limit: number): string | undefined {
  const text = string(value)?.trim();
  if (!text) return undefined;
  return bounded(text, limit);
}

function validHttpUrl(value: unknown, limit = URL_LIMIT): string | undefined {
  const text = string(value)?.trim();
  if (!text || !HTTP_URL_RE.test(text)) return undefined;
  return bounded(text, limit);
}

function nonNegFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseGrepMode(value: unknown): GrepMode | undefined {
  return value === "content" || value === "files_with_matches" || value === "count" ? value : undefined;
}

function boundedStringList(value: unknown, maxItems: number, itemLimit: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (out.length >= maxItems) break;
    const text = nonBlankBounded(entry, itemLimit);
    if (text !== undefined) out.push(text);
  }
  return out;
}

export function contentText(content: unknown, limit = TEXT_LIMIT): string | undefined {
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
  const args = record(input);
  if (!args || args.type === "image") return null;
  const preview: Record<string, Json> = Object.create(null);
  let inspected = 0;
  for (const key in args) {
    if (++inspected > 16) break;
    if (/signature|deferred|base64|image|data|attachment|opaque/i.test(key)) continue;
    const value = args[key];
    if (typeof value === "string") preview[key.slice(0, 80)] = bounded(value, 256) ?? "";
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      preview[key.slice(0, 80)] = value;
    }
  }
  return preview;
}

function bashOutput(toolUseResult: Row | undefined, resultBlock: Row | undefined): string | undefined {
  const stdout = string(toolUseResult?.stdout);
  const stderr = string(toolUseResult?.stderr);
  // An empty stdout must not hide stderr; "" still wins over the result text when both streams are empty.
  const streams = stderr ? (stdout ? `${stdout}\n${stderr}` : stderr) : (stdout ?? stderr);
  return truncateShellOutput(streams ?? contentText(resultBlock?.content, Number.MAX_SAFE_INTEGER), TEXT_LIMIT);
}

/** Claude Code writes no exit code field: a failed command states it only as the first line of its result. */
function bashExitCode(toolUseResult: Row | undefined, resultBlock: Row | undefined): number | undefined {
  if (Number.isSafeInteger(toolUseResult?.exitCode)) return toolUseResult?.exitCode as number;
  if (resultBlock?.is_error !== true) return undefined;
  const stated = FAILED_EXIT_CODE_RE.exec(contentText(resultBlock.content) ?? "")?.[1];
  return stated !== undefined && Number.isSafeInteger(Number(stated)) ? Number(stated) : undefined;
}

function grepTruncated(
  toolUseResult: Row,
  mode: GrepMode | undefined,
  numFiles: number | undefined,
  numMatches: number | undefined,
): boolean | undefined {
  if (typeof toolUseResult.truncated === "boolean") return toolUseResult.truncated;
  if (nonNegFinite(toolUseResult.appliedLimit) === undefined) return undefined;
  const totalFiles = count(toolUseResult.totalFiles);
  const numLines = count(toolUseResult.numLines);
  const totalLines = count(toolUseResult.totalLines);
  const totalMatches = count(toolUseResult.totalMatches);
  if (mode === "content") {
    return totalLines !== undefined && numLines !== undefined && totalLines > numLines ? true : undefined;
  }
  if (mode === "count") {
    return (totalFiles !== undefined && numFiles !== undefined && totalFiles > numFiles) ||
      (totalLines !== undefined && numLines !== undefined && totalLines > numLines) ||
      (totalMatches !== undefined && numMatches !== undefined && totalMatches > numMatches)
      ? true
      : undefined;
  }
  return totalFiles !== undefined && numFiles !== undefined && totalFiles > numFiles ? true : undefined;
}

function extractGrepDetail(
  args: Row | undefined,
  hasSuccessResult: boolean,
  fallbackOutput: string | undefined,
  toolUseResult: Row | undefined,
): ProviderToolCallDetail | undefined {
  const query = nonBlankBounded(args?.pattern, QUERY_LIMIT);
  if (!query) return undefined;

  const inputMode = parseGrepMode(args?.output_mode);
  if (!hasSuccessResult) {
    return {
      type: "search",
      query,
      toolName: "grep",
      ...(inputMode ? { mode: inputMode } : {}),
    };
  }

  const mode = parseGrepMode(toolUseResult?.mode) ?? inputMode;
  if (!toolUseResult) {
    return {
      type: "search",
      query,
      toolName: "grep",
      ...(mode ? { mode } : {}),
      ...(fallbackOutput !== undefined ? { content: fallbackOutput } : {}),
    };
  }

  const durationMs = nonNegFinite(toolUseResult.durationMs);

  if (mode === "content") {
    // Claude writes `numFiles: 0, filenames: []` in `content` mode even when matches exist — never emit `numFiles`.
    const content = bounded(toolUseResult.content) ?? fallbackOutput;
    const truncated = grepTruncated(toolUseResult, mode, undefined, undefined);
    return {
      type: "search",
      query,
      toolName: "grep",
      mode: "content",
      ...(content !== undefined ? { content } : {}),
      ...(truncated !== undefined ? { truncated } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  if (mode === "count") {
    const content = bounded(toolUseResult.content) ?? fallbackOutput;
    const numFiles = count(toolUseResult.numFiles);
    const numMatches = count(toolUseResult.numMatches);
    const truncated = grepTruncated(toolUseResult, mode, numFiles, numMatches);
    return {
      type: "search",
      query,
      toolName: "grep",
      mode: "count",
      ...(content !== undefined ? { content } : {}),
      ...(numFiles !== undefined ? { numFiles } : {}),
      ...(numMatches !== undefined ? { numMatches } : {}),
      ...(truncated !== undefined ? { truncated } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  const filePaths = boundedStringList(toolUseResult.filenames, MAX_FILE_PATHS, PATH_LIMIT);
  const numFiles = count(toolUseResult.numFiles);
  const truncated = grepTruncated(toolUseResult, mode, numFiles, undefined);
  const hasStructured = filePaths !== undefined || numFiles !== undefined;
  return {
    type: "search",
    query,
    toolName: "grep",
    ...(mode ? { mode } : {}),
    ...(filePaths && filePaths.length > 0 ? { filePaths } : {}),
    ...(numFiles !== undefined ? { numFiles } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(!hasStructured && fallbackOutput !== undefined ? { content: fallbackOutput } : {}),
  };
}

function extractGlobDetail(
  args: Row | undefined,
  hasSuccessResult: boolean,
  fallbackOutput: string | undefined,
  toolUseResult: Row | undefined,
): ProviderToolCallDetail | undefined {
  const query = nonBlankBounded(args?.pattern, QUERY_LIMIT);
  if (!query) return undefined;

  if (!hasSuccessResult) {
    return { type: "search", query, toolName: "glob" };
  }

  if (!toolUseResult) {
    return {
      type: "search",
      query,
      toolName: "glob",
      ...(fallbackOutput !== undefined ? { content: fallbackOutput } : {}),
    };
  }

  const filePaths = boundedStringList(toolUseResult.filenames, MAX_FILE_PATHS, PATH_LIMIT);
  const numFiles = count(toolUseResult.numFiles);
  const durationMs = nonNegFinite(toolUseResult.durationMs);
  const truncated = typeof toolUseResult.truncated === "boolean" ? toolUseResult.truncated : undefined;
  const hasStructured = filePaths !== undefined || numFiles !== undefined;

  return {
    type: "search",
    query,
    toolName: "glob",
    ...(filePaths && filePaths.length > 0 ? { filePaths } : {}),
    ...(numFiles !== undefined ? { numFiles } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(!hasStructured && fallbackOutput !== undefined ? { content: fallbackOutput } : {}),
  };
}

function extractWebSearchDetail(
  args: Row | undefined,
  hasSuccessResult: boolean,
  fallbackOutput: string | undefined,
  toolUseResult: Row | undefined,
): ProviderToolCallDetail | undefined {
  const query = nonBlankBounded(args?.query, QUERY_LIMIT);
  if (!query) return undefined;

  if (!hasSuccessResult) {
    return { type: "search", query, toolName: "web_search" };
  }

  if (!toolUseResult) {
    return {
      type: "search",
      query,
      toolName: "web_search",
      ...(fallbackOutput !== undefined ? { content: fallbackOutput } : {}),
    };
  }

  const webResults: Array<{ title: string; url: string }> = [];
  const seenUrls = new Set<string>();
  const textParts: string[] = [];

  const addResult = (rawUrl: unknown, rawTitle: unknown) => {
    if (webResults.length >= MAX_WEB_RESULTS) return;
    const url = validHttpUrl(rawUrl, URL_LIMIT);
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    const title = nonBlankBounded(rawTitle, TITLE_LIMIT) ?? url;
    webResults.push({ title, url });
  };

  if (Array.isArray(toolUseResult.results)) {
    for (const entry of toolUseResult.results) {
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        if (trimmed.length > 0) textParts.push(trimmed);
        continue;
      }
      const obj = record(entry);
      if (!obj) continue;
      if (Array.isArray(obj.content)) {
        for (const item of obj.content) {
          const link = record(item);
          if (link) addResult(link.url, link.title);
        }
      } else if (typeof obj.url === "string") {
        addResult(obj.url, obj.title);
      }
    }
  }

  const joinedText = textParts.length > 0 ? bounded(textParts.join("\n\n"), TEXT_LIMIT) : undefined;
  const content = joinedText ?? (webResults.length === 0 ? fallbackOutput : undefined);
  const durationSeconds = nonNegFinite(toolUseResult.durationSeconds);

  return {
    type: "search",
    query,
    toolName: "web_search",
    ...(content !== undefined ? { content } : {}),
    ...(webResults.length > 0 ? { webResults } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  };
}

function extractWebFetchDetail(
  args: Row | undefined,
  hasSuccessResult: boolean,
  fallbackOutput: string | undefined,
  toolUseResult: Row | undefined,
): ProviderToolCallDetail | undefined {
  const url = nonBlankTrimmed(args?.url, URL_LIMIT);
  if (!url) return undefined;

  const prompt = nonBlankBounded(args?.prompt, TEXT_LIMIT);
  if (!hasSuccessResult) {
    return {
      type: "fetch",
      url,
      ...(prompt !== undefined ? { prompt } : {}),
    };
  }

  const result = bounded(toolUseResult?.result) ?? fallbackOutput;
  const code = count(toolUseResult?.code);
  const codeText = nonBlankBounded(toolUseResult?.codeText, CODE_TEXT_LIMIT);
  const bytes = count(toolUseResult?.bytes);
  const durationMs = nonNegFinite(toolUseResult?.durationMs);

  return {
    type: "fetch",
    url,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(codeText !== undefined ? { codeText } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

export function extractToolDetail(
  name: string,
  input: unknown,
  resultBlock?: Row,
  toolUseResult?: Row,
  options?: { interrupted?: boolean },
): ProviderToolCallDetail {
  const args = record(input);
  const fallbackOutput = resultBlock ? contentText(resultBlock.content) : undefined;
  const fileInfo = record(toolUseResult?.file);
  const interrupted = options?.interrupted === true || toolUseResult?.interrupted === true;
  const hasSuccessResult = resultBlock !== undefined && resultBlock.is_error !== true && !interrupted;

  switch (name) {
    case "Bash": {
      const command = bounded(args?.command);
      if (command !== undefined) {
        const exitCode = bashExitCode(toolUseResult, resultBlock);
        const output = bashOutput(toolUseResult, resultBlock);
        return {
          type: "shell",
          command,
          ...(bounded(args?.cwd, PATH_LIMIT) ? { cwd: bounded(args?.cwd, PATH_LIMIT) } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
      }
      break;
    }
    case "Read": {
      const filePath = bounded(args?.file_path ?? fileInfo?.filePath ?? toolUseResult?.filePath, PATH_LIMIT);
      if (filePath) {
        const readContent = bounded(fileInfo?.content) ?? fallbackOutput;
        return {
          type: "read",
          filePath,
          ...(readContent !== undefined ? { content: readContent } : {}),
          ...(count(args?.offset) !== undefined ? { offset: count(args?.offset) } : {}),
          ...(count(args?.limit) !== undefined ? { limit: count(args?.limit) } : {}),
        };
      }
      break;
    }
    case "Edit": {
      const filePath = bounded(args?.file_path ?? toolUseResult?.filePath, PATH_LIMIT);
      if (filePath) {
        const oldString = bounded(args?.old_string ?? toolUseResult?.oldString);
        const newString = bounded(args?.new_string ?? toolUseResult?.newString);
        return {
          type: "edit",
          filePath,
          ...(oldString !== undefined ? { oldString } : {}),
          ...(newString !== undefined ? { newString } : {}),
        };
      }
      break;
    }
    case "MultiEdit": {
      const filePath = bounded(args?.file_path ?? toolUseResult?.filePath, PATH_LIMIT);
      if (filePath) {
        const edits = Array.isArray(args?.edits) ? args.edits : [];
        const single = edits.length === 1 ? record(edits[0]) : undefined;
        const oldString = bounded(single?.old_string ?? toolUseResult?.oldString);
        const newString = bounded(single?.new_string ?? toolUseResult?.newString);
        return {
          type: "edit",
          filePath,
          ...(oldString !== undefined ? { oldString } : {}),
          ...(newString !== undefined ? { newString } : {}),
        };
      }
      break;
    }
    case "Write": {
      const filePath = bounded(args?.file_path ?? toolUseResult?.filePath, PATH_LIMIT);
      if (filePath) {
        const content = bounded(args?.content ?? toolUseResult?.content);
        return {
          type: "write",
          filePath,
          ...(content !== undefined ? { content } : {}),
        };
      }
      break;
    }
    case "Grep": {
      const detail = extractGrepDetail(args, hasSuccessResult, fallbackOutput, toolUseResult);
      if (detail) return detail;
      break;
    }
    case "Glob": {
      const detail = extractGlobDetail(args, hasSuccessResult, fallbackOutput, toolUseResult);
      if (detail) return detail;
      break;
    }
    case "WebSearch": {
      const detail = extractWebSearchDetail(args, hasSuccessResult, fallbackOutput, toolUseResult);
      if (detail) return detail;
      break;
    }
    case "WebFetch": {
      const detail = extractWebFetchDetail(args, hasSuccessResult, fallbackOutput, toolUseResult);
      if (detail) return detail;
      break;
    }
    case "Agent":
    case "Task": {
      const subAgentType = nonBlankBounded(args?.subagent_type ?? args?.name, TITLE_LIMIT);
      const description = nonBlankBounded(args?.description ?? args?.prompt, TEXT_LIMIT);
      return {
        type: "sub_agent",
        ...(subAgentType ? { subAgentType } : {}),
        ...(description ? { description } : {}),
        log: fallbackOutput ?? "",
      };
    }
  }

  return { type: "unknown", input: genericInput(input), output: fallbackOutput ?? null };
}
