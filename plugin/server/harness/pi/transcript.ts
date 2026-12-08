import { isAbsolute, win32 } from "node:path";
import type { TranscriptUsage } from "../types.js";

type Row = Record<string, unknown>;

export interface PiSessionHeader {
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface PiEntry extends Row {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  lineIndex: number;
}

export function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseRow(line: string): Row | undefined {
  try {
    return record(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function iso(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  if (typeof value === "string" && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function parsePiHeader(line: string): PiSessionHeader | undefined {
  const row = parseRow(line);
  // Pi migrates legacy files on open. Only v3 has the persisted contract used here.
  if (!row || row.type !== "session" || row.version !== 3) return undefined;
  const { id, cwd, parentSession } = row;
  const timestamp = typeof row.timestamp === "string" ? iso(row.timestamp) : undefined;
  if (typeof id !== "string" || !id.trim() || id.length > 512 || !timestamp ||
      typeof cwd !== "string" || cwd.includes("\0") || !(isAbsolute(cwd) || win32.isAbsolute(cwd)) ||
      (parentSession !== undefined && typeof parentSession !== "string")) return undefined;
  return { id, timestamp, cwd, parentSession };
}

export const MAX_PI_ENTRIES = 50_000;

export interface PiTranscript {
  header: PiSessionHeader;
  entries: PiEntry[];
}

export function parsePiEntryLine(line: string, lineIndex: number): PiEntry | undefined {
  const row = parseRow(line);
  if (!row) return undefined;
  const { type, id, parentId } = row;
  const message = record(row.message);
  const timestamp = (typeof row.timestamp === "string" ? iso(row.timestamp) : undefined)
    ?? iso(message?.timestamp);
  if (typeof type !== "string" || !type || type === "session" || typeof id !== "string" || !id ||
      (parentId !== null && (typeof parentId !== "string" || !parentId)) || !timestamp) return undefined;
  if (type === "message" && !string(message?.role)) return undefined;
  return { ...row, type, id, parentId, timestamp, lineIndex };
}

export function parsePiTranscript(lines: readonly string[]): PiTranscript | undefined {
  const header = parsePiHeader(lines[0] ?? "");
  if (!header || lines.length > MAX_PI_ENTRIES + 1) return undefined;
  const entries: PiEntry[] = [];
  const ids = new Set<string>();
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex++) {
    const entry = parsePiEntryLine(lines[lineIndex], lineIndex);
    if (!entry) continue;
    if (ids.has(entry.id)) return undefined;
    ids.add(entry.id);
    entries.push(entry);
  }
  return { header, entries };
}

export function activePiBranchFromMap(
  byId: ReadonlyMap<string, PiEntry>,
  entryCount: number,
  leafId: string | null,
): PiEntry[] | undefined {
  if (entryCount > MAX_PI_ENTRIES) return undefined;
  const seen = new Set<string>();
  const branch: PiEntry[] = [];
  let id = leafId;
  while (id !== null) {
    const entry = byId.get(id);
    if (!entry || seen.has(id) || branch.length >= MAX_PI_ENTRIES) return undefined;
    seen.add(id);
    branch.push(entry);
    id = entry.parentId;
  }
  return branch.reverse();
}

/** The on-disk leaf is the last entry. A verified live leaf can represent idle /tree navigation. */
export function activePiBranch(entries: readonly PiEntry[], leafId = entries.at(-1)?.id ?? null): PiEntry[] | undefined {
  if (entries.length > MAX_PI_ENTRIES) return undefined;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return activePiBranchFromMap(byId, entries.length, leafId);
}

export function piEntryTitleUpdate(
  entry: PiEntry,
): { hasUpdate: true; title: string | undefined } | { hasUpdate: false } {
  if (entry.type === "session_info" && (entry.name === undefined || typeof entry.name === "string")) {
    return { hasUpdate: true, title: entry.name?.trim().slice(0, 512) || undefined };
  }
  return { hasUpdate: false };
}

export function piTitle(entries: readonly PiEntry[]): string | undefined {
  // Pi's session name is global to the file, including when /tree moves the leaf.
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "session_info" && (entry.name === undefined || typeof entry.name === "string")) {
      return entry.name?.trim().slice(0, 512) || undefined;
    }
  }
  return undefined;
}

export interface PiUsageEstimate {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  lastCacheWriteAt?: string;
}

/** Fallback context-window lookup by model id when the Pi companion's live model list is unavailable. */
export function piModelContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const slash = model.lastIndexOf("/");
  const id = (slash >= 0 ? model.slice(slash + 1) : model).toLowerCase();
  if (!id) return undefined;
  if (id.includes("[1m]") || /(?:^|[-_])1m(?:$|[-_])/.test(id)) return 1_000_000;
  if (id.startsWith("gemini-")) return 1_000_000;
  if (id.startsWith("claude-")) return 200_000;
  if (id.startsWith("gpt-5")) return 400_000;
  if (/^(?:gpt-4|o1|o3|o4)/.test(id)) return 200_000;
  if (/^(?:deepseek|qwen|kimi)/.test(id)) return 128_000;
  return undefined;
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

type End = "completed" | "aborted" | "error";
export function observePiBranch(branch: readonly PiEntry[]) {
  let selectedModel: string | undefined;
  let assistantModel: string | undefined;
  let thinkingLevel: string | null | undefined;
  let turnState: "idle" | "working" | "unknown" = "idle";
  let lastTurnEnd: End | undefined;
  let lastTurnEndId: string | undefined;
  const usage: PiUsageEstimate = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let totalCostUsd = 0;
  let hasCost = false;
  let latestAssistantContextTokens: number | undefined;
  for (const entry of branch) {
    const message = entry.type === "message" ? record(entry.message) : undefined;
    if (entry.type === "model_change" && string(entry.provider) && string(entry.modelId)) {
      selectedModel = `${entry.provider}/${entry.modelId}`;
    }
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string" && entry.thinkingLevel) {
      thinkingLevel = entry.thinkingLevel === "off" ? null : entry.thinkingLevel;
    }
    if (message?.role === "user" || message?.role === "assistant") {
      lastTurnEnd = undefined;
      lastTurnEndId = undefined;
      turnState = "working";
    }
    if (message?.role === "assistant") {
      if (string(message.provider) && string(message.model)) assistantModel = `${message.provider}/${message.model}`;
      switch (message.stopReason) {
        case "stop":
        case "length": lastTurnEnd = "completed"; break;
        case "error": lastTurnEnd = "error"; break;
        case "aborted": lastTurnEnd = "aborted"; break;
        case "toolUse":
        case "pending":
        case "deferred": break;
        default: turnState = "unknown";
      }
      if (lastTurnEnd) {
        lastTurnEndId = entry.id;
        turnState = "idle";
      }
    }
    // Summary usage is distinct from assistant and explicit cache-warm records.
    const raw = record(message?.role === "assistant" || message?.role === "toolResult" ? message.usage :
      ["usage", "compaction", "branch_summary"].includes(entry.type) ? entry.usage : undefined);
    if (!raw) continue;
    const inp = count(raw.input) ?? 0;
    const out = count(raw.output) ?? 0;
    const cacheRead = count(raw.cacheRead) ?? 0;
    // cacheWrite1h is a subset of cacheWrite.
    const cacheWrite = count(raw.cacheWrite) ?? 0;
    usage.input += inp;
    usage.output += out;
    usage.cacheRead += cacheRead;
    usage.cacheWrite += cacheWrite;
    if (cacheWrite > 0) usage.lastCacheWriteAt = entry.timestamp;
    const costTotal = nonNegativeFinite(record(raw.cost)?.total);
    if (costTotal !== undefined) {
      totalCostUsd += costTotal;
      hasCost = true;
    }
    if (message?.role === "assistant") {
      const ctx = inp + cacheRead + cacheWrite;
      const totalTokens = count(raw.totalTokens);
      if (ctx > 0) latestAssistantContextTokens = ctx;
      else if (totalTokens !== undefined && totalTokens > 0) latestAssistantContextTokens = totalTokens;
    }
  }
  const model = selectedModel ?? assistantModel;
  const contextWindowMaxTokens = piModelContextWindow(model);
  const hasUsage =
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    latestAssistantContextTokens !== undefined;
  const transcriptUsage: TranscriptUsage | undefined = hasUsage
    ? {
        inputTokens: usage.input + usage.cacheWrite,
        ...(usage.cacheRead > 0 ? { cachedInputTokens: usage.cacheRead } : {}),
        outputTokens: usage.output,
        ...(hasCost ? { totalCostUsd: Math.round(totalCostUsd * 1e6) / 1e6 } : {}),
        ...(latestAssistantContextTokens !== undefined ? { contextWindowUsedTokens: latestAssistantContextTokens } : {}),
        ...(contextWindowMaxTokens !== undefined ? { contextWindowMaxTokens } : {}),
      }
    : undefined;
  return { model, thinkingLevel, usage, transcriptUsage, turnState, lastTurnEnd, lastTurnEndId };
}
