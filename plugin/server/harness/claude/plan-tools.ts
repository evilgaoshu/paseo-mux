import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { extname, isAbsolute, resolve, sep } from "node:path";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { record, string, type Row } from "./transcript.js";

type ToolItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

/** Paseo hides `name === "ExitPlanMode"` on 0.20/0.22; `"plan"` renders `<PlanCard>` in all statuses. */
export const CLAUDE_PLAN_TOOL_NAME = "plan";
export const CLAUDE_PLAN_TEXT_LIMIT = 32_768;
export const CLAUDE_PLAN_TRUNCATION_MARKER = "\n\n… [plan truncated]";
export const MAX_CLAUDE_PLAN_FILE_BYTES = 256 * 1024;

export interface UnresolvedClaudePlanFile {
  readonly position: number;
  readonly itemId: string;
  readonly callId: string;
  readonly planFilePath: string;
  readonly status: "running" | "completed" | "canceled";
  readonly approved?: boolean;
}

export function isClaudeExitPlanModeTool(name: string): boolean {
  return name === "ExitPlanMode";
}

function sliceSurrogateSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  let end = Math.min(maxLen, text.length);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

export function boundClaudePlanText(value: unknown, limit = CLAUDE_PLAN_TEXT_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= limit) return trimmed;
  if (limit <= CLAUDE_PLAN_TRUNCATION_MARKER.length) {
    return sliceSurrogateSafe(CLAUDE_PLAN_TRUNCATION_MARKER.trimStart(), limit);
  }
  return `${sliceSurrogateSafe(trimmed, limit - CLAUDE_PLAN_TRUNCATION_MARKER.length).trimEnd()}${CLAUDE_PLAN_TRUNCATION_MARKER}`;
}

export function extractClaudePlanText(input: unknown, toolUseResult?: Row): string | undefined {
  return boundClaudePlanText(record(input)?.plan) ?? boundClaudePlanText(toolUseResult?.plan);
}

export function extractClaudePlanFilePath(input: unknown, toolUseResult?: Row): string | undefined {
  return string(record(input)?.planFilePath)?.trim() || string(toolUseResult?.filePath)?.trim() || undefined;
}

export function buildClaudePlanToolItem(params: {
  id: string;
  callId: string;
  text: string;
  status: "running" | "completed" | "canceled";
  approved?: boolean;
}): ToolItem {
  return {
    type: "tool_call",
    id: params.id,
    callId: params.callId,
    name: CLAUDE_PLAN_TOOL_NAME,
    detail: { type: "plan", text: params.text },
    ...(params.approved !== undefined ? { metadata: { approved: params.approved } } : {}),
    status: params.status,
    error: null,
  };
}

function lexicallyInsidePlanRoots(planFilePath: unknown, roots: readonly string[]): string | null {
  if (
    typeof planFilePath !== "string" ||
    planFilePath.length === 0 ||
    planFilePath.length > 4096 ||
    !isAbsolute(planFilePath) ||
    planFilePath.includes("\0") ||
    planFilePath.split(/[\\/]/).includes("..") ||
    extname(planFilePath).toLowerCase() !== ".md"
  ) {
    return null;
  }
  const normal = resolve(planFilePath);
  for (const root of roots) {
    if (!root) continue;
    const base = resolve(root);
    if (normal.startsWith(base.endsWith(sep) ? base : base + sep)) return normal;
  }
  return null;
}

async function insideRealPlanRoots(realPath: string, roots: readonly string[]): Promise<boolean> {
  for (const root of roots) {
    if (!root) continue;
    const realRoot = await realpath(root).catch(() => null);
    if (realRoot && realPath.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) return true;
  }
  return false;
}

/**
 * Safely read a local fallback plan `.md` file strictly confined to `roots` (`<claudeConfigDir>/plans/`).
 * Refuses relative paths, `..`, non-`.md`, symlinks, symlinked parent escapes, hardlinks (`nlink !== 1`),
 * non-regular files, and files exceeding `maxBytes`. Fails closed (`null`) without logging plan content.
 */
export async function readConfinedClaudePlanFile(
  planFilePath: unknown,
  roots: readonly string[],
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<string | null> {
  options.signal?.throwIfAborted();
  const maxBytes = options.maxBytes ?? MAX_CLAUDE_PLAN_FILE_BYTES;
  const normal = lexicallyInsidePlanRoots(planFilePath, roots);
  if (!normal) return null;

  const checked = await lstat(normal).catch(() => null);
  if (!checked?.isFile() || checked.nlink !== 1 || checked.size > maxBytes) return null;

  const real = await realpath(normal).catch(() => null);
  if (!real || !(await insideRealPlanRoots(real, roots))) return null;
  options.signal?.throwIfAborted();

  const handle = await open(
    normal,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return null;

  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.dev !== checked.dev || info.ino !== checked.ino || info.size > maxBytes) {
      return null;
    }
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null)) !== real) {
      return null;
    }
    const postReal = await realpath(normal).catch(() => null);
    if (postReal !== real || !(await insideRealPlanRoots(postReal, roots))) return null;
    const postStat = await lstat(normal).catch(() => null);
    if (!postStat?.isFile() || postStat.dev !== info.dev || postStat.ino !== info.ino) return null;

    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      options.signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, total, maxBytes + 1 - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) return null;
    return boundClaudePlanText(buf.subarray(0, total).toString("utf8")) ?? null;
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}
