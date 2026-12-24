import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { ParentSubagentSpawn, SubagentTerminalStatus } from "../subagent-types.js";
import { sanitizeAgySessionId } from "./paths.js";
import { asNonEmptyString, asRecord } from "./transcript.js";

const OUTPUT_LIMIT = 8_192;
const CREATED_SUBAGENTS_HEADER_RE = /Created the following (?:\d+ )?subagents?:/;

export interface AgyParentSubagentSpawn extends ParentSubagentSpawn {
  readonly genericStepIndex: number;
}

export interface MutableAgySubagentSpawn {
  readonly toolCallId: string;
  readonly timelineItemId: string;
  readonly linkedChildId: string;
  readonly genericStepIndex: number;
  readonly title?: string;
  readonly description?: string;
  parentOutcome: SubagentTerminalStatus | null;
  parentOutcomeAt?: string;
}

function bounded(value: unknown, limit = OUTPUT_LIMIT): string | undefined {
  const text = asNonEmptyString(value);
  return text && text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function boundedTrimmed(value: unknown, limit = OUTPUT_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

/** Unwrap a string arg that may be JSON-encoded in compact `transcript.jsonl` (e.g. `"\"kill\""`). */
function unwrapAgyStringArg(value: unknown): string | undefined {
  const raw = asNonEmptyString(value)?.trim();
  if (!raw) return undefined;
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return parsed.trim() || undefined;
    } catch {
      // Fall through to raw string.
    }
  }
  return raw;
}

/** Unwrap a string-array arg that may be a JSON-encoded string in compact `transcript.jsonl`. */
function unwrapAgyStringArrayArg(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(unwrapAgyStringArg).filter((v): v is string => Boolean(v));
  }
  const raw = asNonEmptyString(value)?.trim();
  if (!raw?.startsWith("[")) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map(unwrapAgyStringArg).filter((v): v is string => Boolean(v));
    }
  } catch {
    // Compact transcripts may truncate long stringified arrays; ignore safely.
  }
  return [];
}

/**
 * Parse `args.Subagents` (array in `transcript_full.jsonl`, or JSON-stringified array in compact `transcript.jsonl`).
 * Returns `undefined` when absent or truncated/unparsable so callers can degrade gracefully.
 */
function parseAgySubagentSpecs(args: Record<string, unknown>): Array<Record<string, unknown> | undefined> | undefined {
  const raw = args.Subagents ?? args.subagents;
  if (Array.isArray(raw)) {
    return raw.map((el) => asRecord(el));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("[")) return undefined;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((el) => asRecord(el));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function findBalancedObjectEnd(content: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < content.length; i++) {
    const ch = content[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extract all sanitized `conversationId`s (with their 0-based result object indices) from an
 * `invoke_subagent` `GENERIC` result. Accepts singular, plural, and counted `agy` headers and
 * parses all consecutive newline-separated balanced top-level `{ ... }` JSON objects.
 * Never reads or trusts `logAbsoluteUri`.
 */
export function parseCreatedAgySubagentEntries(
  content: string | undefined,
): Array<{ childId: string; index: number }> {
  if (!content) return [];
  const header = CREATED_SUBAGENTS_HEADER_RE.exec(content);
  if (!header) return [];

  let pos = header.index + header[0].length;
  let objIndex = 0;
  const seen = new Set<string>();
  const entries: Array<{ childId: string; index: number }> = [];

  while (pos < content.length) {
    while (pos < content.length && /\s/.test(content[pos]!)) pos++;
    if (pos >= content.length || content[pos] !== "{") break;
    const end = findBalancedObjectEnd(content, pos);
    if (end === -1) break;
    const rawJson = content.slice(pos, end + 1);
    pos = end + 1;
    const index = objIndex++;
    try {
      const parsed = asRecord(JSON.parse(rawJson));
      const rawId = asNonEmptyString(parsed?.conversationId ?? parsed?.conversation_id);
      const childId = rawId ? sanitizeAgySessionId(rawId) : null;
      if (childId && !seen.has(childId)) {
        seen.add(childId);
        entries.push({ childId, index });
      }
    } catch {
      // Ignore malformed JSON object while keeping index alignment for subsequent objects.
    }
  }
  return entries;
}

/** Extract all sanitized `conversationId`s in order (deduped) from an `invoke_subagent` `GENERIC` result. */
export function parseCreatedAgySubagentIds(content: string | undefined): string[] {
  return parseCreatedAgySubagentEntries(content).map((entry) => entry.childId);
}

/** Extract the first sanitized `conversationId` from an `invoke_subagent` `GENERIC` result. */
export function parseCreatedAgySubagentId(content: string | undefined): string | null {
  return parseCreatedAgySubagentEntries(content)[0]?.childId ?? null;
}

/** Map `invoke_subagent` args (both single-agent and multi-agent `args.Subagents`) into a `sub_agent` tool detail. */
export function mapAgyInvokeSubagentDetail(
  args: Record<string, unknown>,
  output: string | undefined,
): ProviderToolCallDetail {
  const boundedOutput = bounded(output, OUTPUT_LIMIT);
  const specs = parseAgySubagentSpecs(args);

  let subAgentType: string | undefined;
  let description: string | undefined;

  if (specs && specs.length === 1) {
    const spec = specs[0];
    subAgentType = boundedTrimmed(
      spec?.TypeName ?? spec?.typeName ?? spec?.Role ?? spec?.role ?? args.TypeName ?? args.typeName,
      256,
    );
    description = boundedTrimmed(
      spec?.Role ?? spec?.role ?? spec?.Prompt ?? spec?.prompt ?? args.toolSummary ?? args.toolAction,
      2048,
    );
  } else if (specs && specs.length > 1) {
    const types: string[] = [];
    const seenTypes = new Set<string>();
    const roles: string[] = [];
    for (const spec of specs) {
      if (!spec) continue;
      const typeName = boundedTrimmed(spec.TypeName ?? spec.typeName, 128);
      if (typeName && !seenTypes.has(typeName)) {
        seenTypes.add(typeName);
        types.push(typeName);
      }
      const roleOrPrompt = boundedTrimmed(spec.Role ?? spec.role ?? spec.Prompt ?? spec.prompt, 256);
      if (roleOrPrompt) roles.push(roleOrPrompt);
    }
    subAgentType = boundedTrimmed(types.join(", "), 256);
    description = boundedTrimmed(
      roles.length > 0 ? roles.join(", ") : (args.toolSummary ?? args.toolAction),
      2048,
    );
  } else {
    subAgentType = boundedTrimmed(args.TypeName ?? args.typeName ?? args.Role ?? args.role, 256);
    description = boundedTrimmed(
      args.Role ?? args.role ?? args.Prompt ?? args.prompt ?? args.toolSummary ?? args.toolAction,
      2048,
    );
  }

  return {
    type: "sub_agent",
    ...(subAgentType ? { subAgentType } : {}),
    ...(description ? { description } : {}),
    log: boundedOutput ?? "",
  };
}

/** Record all spawned sub-agents from a completed `invoke_subagent` `GENERIC` result. */
export function recordAgyInvokeSubagentSpawns(
  spawns: Map<string, MutableAgySubagentSpawn>,
  params: {
    readonly itemId: string;
    readonly args: Record<string, unknown>;
    readonly content: string | undefined;
    readonly stepIndex: number;
  },
): void {
  const created = parseCreatedAgySubagentEntries(params.content);
  if (created.length === 0) return;

  const specs = parseAgySubagentSpecs(params.args);
  for (const { childId, index } of created) {
    if (spawns.has(childId)) continue;
    const spec = specs !== undefined ? specs[index] : params.args;
    const title = boundedTrimmed(spec?.TypeName ?? spec?.typeName ?? spec?.Role ?? spec?.role, 256);
    const description = boundedTrimmed(spec?.Role ?? spec?.role ?? spec?.Prompt ?? spec?.prompt, 2048);
    spawns.set(childId, {
      toolCallId: params.itemId,
      timelineItemId: params.itemId,
      linkedChildId: childId,
      genericStepIndex: params.stepIndex,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      parentOutcome: null,
    });
  }
}

export function applyManageSubagentsResult(
  spawns: Map<string, MutableAgySubagentSpawn>,
  args: Record<string, unknown>,
  createdAt?: string,
): void {
  const rawAction = unwrapAgyStringArg(args.Action ?? args.action)?.toLowerCase();
  if (rawAction === "kill_all") {
    for (const spawn of spawns.values()) {
      if (spawn.parentOutcome === null) {
        spawn.parentOutcome = "canceled";
        if (createdAt) spawn.parentOutcomeAt = createdAt;
      }
    }
    return;
  }
  if (rawAction === "kill") {
    const ids: string[] = [];
    for (const key of ["ConversationId", "conversationId", "SubagentId", "subagentId", "TargetId", "targetId", "Id", "id"]) {
      const val = unwrapAgyStringArg(args[key]);
      if (val) ids.push(val);
    }
    for (const key of ["ConversationIds", "conversationIds", "SubagentIds", "subagentIds", "Ids", "ids"]) {
      ids.push(...unwrapAgyStringArrayArg(args[key]));
    }
    for (const id of ids) {
      const hit = spawns.get(id);
      if (hit && hit.parentOutcome === null) {
        hit.parentOutcome = "canceled";
        if (createdAt) hit.parentOutcomeAt = createdAt;
      }
    }
  }
}

export function serializeAgySubagentSpawns(
  spawns: ReadonlyMap<string, MutableAgySubagentSpawn>,
): AgyParentSubagentSpawn[] | undefined {
  if (spawns.size === 0) return undefined;
  return [...spawns.values()].map((s) => ({
    toolCallId: s.toolCallId,
    timelineItemId: s.timelineItemId,
    linkedChildId: s.linkedChildId,
    genericStepIndex: s.genericStepIndex,
    ...(s.title ? { title: s.title } : {}),
    ...(s.description ? { description: s.description } : {}),
    // Empirically verified: Escape in agy interrupts the parent WITHOUT stopping running sub-agents.
    cancelledWithParentTurn: false,
    parentOutcome: s.parentOutcome,
    ...(s.parentOutcomeAt ? { parentOutcomeAt: s.parentOutcomeAt } : {}),
  }));
}
