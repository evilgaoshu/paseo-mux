import { isAbsolute, win32 } from "node:path";
import { claudeContextWindowMax } from "../claude/model-window.js";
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
  if (row?.type !== "session" || row.version !== 3) return undefined;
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
  if (id.startsWith("claude-")) return claudeContextWindowMax(id);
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
    // Like Pi itself: the last reply's usage is from before the compaction, so the size is unknown until the next one.
    if (entry.type === "compaction") latestAssistantContextTokens = undefined;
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
        ...(contextWindowMaxTokens !== undefined ? { contextWindowMaxTokens, contextWindowMaxInferred: true } : {}),
      }
    : undefined;
  return { model, thinkingLevel, usage, transcriptUsage, turnState, lastTurnEnd, lastTurnEndId };
}

/**
 * Pi entry types that carry only session metadata / extension state and never represent
 * model progress, tool execution, or LLM-context conversation content.
 */
const PI_TRAILING_METADATA_TYPES = new Set([
  "model_change",
  "thinking_level_change",
  "session_info",
  "label",
  "custom",
]);

/**
 * Metadata describing an unanswered trailing user prompt at the end of a Pi branch
 * (e.g. after an early Stop before Pi wrote any assistant reply or turn-end record).
 */
export interface TrailingUnansweredPiUser {
  readonly prefixLength: number;
  readonly userId: string;
  readonly userLineIndex: number;
  readonly parentId: string | null;
  readonly droppedIds: ReadonlySet<string>;
}

/**
 * Identify a trailing unanswered user prompt at the end of `branch`.
 * Returns `null` unless `turnState === "working"` and the tail of `branch` consists strictly of
 * one `message` (`role: "user"`) entry followed optionally by metadata-only entries descending
 * from that prompt, with zero assistant, toolResult, bashExecution, compaction, branch_summary,
 * custom_message, usage, or context_edit records after it.
 */
export function findTrailingUnansweredPiUser(
  branch: readonly PiEntry[],
  turnState: "idle" | "working" | "unknown",
): TrailingUnansweredPiUser | null {
  if (turnState !== "working" || branch.length === 0) return null;

  let userIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (PI_TRAILING_METADATA_TYPES.has(entry.type)) continue;
    if (entry.type === "message" && record(entry.message)?.role === "user") {
      userIdx = i;
      break;
    }
    return null;
  }
  if (userIdx < 0) return null;

  const userEntry = branch[userIdx]!;
  const droppedIds = new Set<string>([userEntry.id]);
  for (let i = userIdx + 1; i < branch.length; i++) {
    const child = branch[i]!;
    if (!child.parentId || !droppedIds.has(child.parentId)) return null;
    droppedIds.add(child.id);
  }

  return {
    prefixLength: userIdx,
    userId: userEntry.id,
    userLineIndex: userEntry.lineIndex,
    parentId: userEntry.parentId,
    droppedIds,
  };
}

function hasNonMetadataDescendant(
  roots: ReadonlySet<string>,
  entries: readonly PiEntry[],
  limit: number,
  visibleIds: ReadonlySet<string>,
  byId: ReadonlyMap<string, PiEntry>,
): boolean {
  const descendsFromRoot = new Map<string, boolean>();
  for (const id of roots) descendsFromRoot.set(id, true);

  const isDescendant = (entry: PiEntry): boolean => {
    const cached = descendsFromRoot.get(entry.id);
    if (cached !== undefined) return cached;
    const trail: string[] = [entry.id];
    const seen = new Set<string>([entry.id]);
    let parentId = entry.parentId;
    let result = false;
    while (parentId !== null) {
      const hit = descendsFromRoot.get(parentId);
      if (hit !== undefined) {
        result = hit;
        break;
      }
      if (seen.has(parentId) || !visibleIds.has(parentId)) {
        result = false;
        break;
      }
      seen.add(parentId);
      trail.push(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    for (const id of trail) descendsFromRoot.set(id, result);
    return result;
  };

  for (let i = 0; i < limit; i++) {
    const entry = entries[i]!;
    if (roots.has(entry.id)) continue;
    if (!isDescendant(entry)) continue;
    if (!PI_TRAILING_METADATA_TYPES.has(entry.type)) return true;
  }
  return false;
}

/**
 * Narrow continuation check for early-stopped Pi prompts: returns `true` ONLY when the sole
 * divergence from `earlier` is either:
 * 1. replacing its trailing unanswered user prompt (and any metadata-only children) with a newer
 *    user prompt (`lineIndex > userLineIndex`) sharing the exact same `parentId`, OR
 * 2. rewinding the live leaf strictly to that unanswered user prompt's `parentId` when no sibling
 *    branch with conversational progress already exists under `parentId`.
 *
 * In both cases, all prefix digests must match, all dropped entries must still exist on disk with
 * identical line digests (append-only; never accepts truncation or in-place rewrite), and the
 * dropped user prompt must have zero non-metadata descendants anywhere in `current.entries`.
 */
export function isPiUnansweredTailRecovery(
  earlier: {
    readonly entryDigests: readonly string[];
    readonly trailingUnanswered: TrailingUnansweredPiUser | null;
    readonly droppedDigests: ReadonlyMap<string, string>;
  },
  current: {
    readonly entryDigests: readonly string[];
    readonly branch: readonly PiEntry[];
    readonly entries: readonly PiEntry[];
    readonly entriesLength: number;
    readonly byId: ReadonlyMap<string, PiEntry>;
    readonly lineDigests: ReadonlyMap<number, string>;
  },
): boolean {
  const tu = earlier.trailingUnanswered;
  if (!tu) return false;
  if (current.branch.length < tu.prefixLength || current.entryDigests.length < tu.prefixLength) return false;
  for (let i = 0; i < tu.prefixLength; i++) {
    if (current.entryDigests[i] !== earlier.entryDigests[i]) return false;
  }

  // Dropped entries must still exist on disk with identical digests (append-only; never rewrite/truncation).
  if (earlier.droppedDigests.size !== tu.droppedIds.size) return false;
  for (const [droppedId, expectedDigest] of earlier.droppedDigests) {
    const existing = current.byId.get(droppedId);
    if (!existing) return false;
    if (current.lineDigests.get(existing.lineIndex) !== expectedDigest) return false;
  }

  const limit = Math.min(current.entriesLength, current.entries.length);
  const visibleIds = new Set<string>();
  for (let i = 0; i < limit; i++) visibleIds.add(current.entries[i]!.id);

  if (hasNonMetadataDescendant(tu.droppedIds, current.entries, limit, visibleIds, current.byId)) {
    return false;
  }

  if (current.branch.length > tu.prefixLength) {
    let idx = tu.prefixLength;
    let expectedParentId = tu.parentId;
    while (idx < current.branch.length && PI_TRAILING_METADATA_TYPES.has(current.branch[idx]!.type)) {
      const meta = current.branch[idx]!;
      if (meta.parentId !== expectedParentId || meta.lineIndex <= tu.userLineIndex) return false;
      expectedParentId = meta.id;
      idx++;
    }
    const replacement = current.branch[idx];
    if (!replacement || replacement.id === tu.userId) return false;
    if (replacement.type !== "message" || record(replacement.message)?.role !== "user") return false;
    if (replacement.parentId !== expectedParentId) return false;
    if (replacement.lineIndex <= tu.userLineIndex) return false;
    return true;
  }

  // Exact leaf rewind to `tu.parentId`: refuse if `tu.parentId` already has another sibling branch
  // with non-metadata progress (including branches starting with a metadata node such as
  // `parentId -> model_change -> old_u -> old_a`), so `/tree` navigation on a forked parent freezes.
  const siblingRoots = new Set<string>();
  for (let i = 0; i < limit; i++) {
    const entry = current.entries[i]!;
    if (tu.droppedIds.has(entry.id) || entry.parentId !== tu.parentId) continue;
    if (PI_TRAILING_METADATA_TYPES.has(entry.type)) {
      siblingRoots.add(entry.id);
      continue;
    }
    if (entry.type !== "message" || record(entry.message)?.role !== "user") return false;
    siblingRoots.add(entry.id);
  }
  if (siblingRoots.size > 0 && hasNonMetadataDescendant(siblingRoots, current.entries, limit, visibleIds, current.byId)) {
    return false;
  }
  return true;
}
