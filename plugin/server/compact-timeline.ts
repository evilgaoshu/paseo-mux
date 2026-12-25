import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import {
  ACTIVITY_GROUP_KIND,
  ACTIVITY_GROUP_PLUGIN_ID,
  ACTIVITY_GROUP_VERSION,
  type ActivityGroupCounts,
  type ActivityGroupData,
  type ActivityStep,
} from "../shared/activity-group.js";
import { truncateShellOutput } from "./harness/kit/hook-text-sanitize.js";
import type { TranscriptSnapshot } from "./harness/types.js";

export const MAX_ACTIVITY_STEPS = 80;
export const ACTIVITY_HEAD_STEPS = 5;
export const ACTIVITY_TAIL_STEPS = MAX_ACTIVITY_STEPS - ACTIVITY_HEAD_STEPS;
export const MAX_STEP_DETAIL_CHARS = 1_500;
export const MAX_GROUP_DETAIL_CHARS = 24_000;
export const MAX_STEP_LABEL_CHARS = 160;
export const MAX_STEP_SUBTITLE_CHARS = 300;
export const MAX_STEP_ERROR_CHARS = 500;

type ReasoningItem = Extract<ProviderTimelineItem, { type: "reasoning" }>;
type ToolCallItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type FoldableItem = ReasoningItem | ToolCallItem;
type PluginTimelineItem = Extract<ProviderTimelineItem, { type: "plugin" }>;

const FOLDABLE_TOOL_DETAIL_TYPES: ReadonlySet<ProviderToolCallDetail["type"]> = new Set([
  "shell",
  "read",
  "search",
  "fetch",
  "unknown",
  "plain_text",
]);

function isFoldableItem(item: ProviderTimelineItem): item is FoldableItem {
  if (item.type === "reasoning") return true;
  if (item.type === "tool_call") return FOLDABLE_TOOL_DETAIL_TYPES.has(item.detail.type);
  return false;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function compactSingleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function boundedSingleLine(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const compacted = compactSingleLine(value);
  return compacted ? truncateText(compacted, maxChars) : undefined;
}

function boundedMultiline(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? truncateText(trimmed, maxChars) : undefined;
}

function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const compacted = compactSingleLine(line);
    if (compacted) return compacted;
  }
  return undefined;
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : undefined;
  } catch {
    return undefined;
  }
}

function formatErrorValue(error: unknown): string | undefined {
  if (typeof error === "string") return boundedMultiline(error, MAX_STEP_ERROR_CHARS);
  if (error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    const message = boundedMultiline((error as { message: string }).message, MAX_STEP_ERROR_CHARS);
    if (message !== undefined) return message;
  }
  if (error !== null && error !== undefined) {
    return boundedMultiline(safeJsonStringify(error), MAX_STEP_ERROR_CHARS);
  }
  return undefined;
}

function normalizeCwdPrefix(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  return trimmed.length > 0 ? trimmed : null;
}

function stripCwdPrefix(filePath: string, normalizedCwd: string | null): string {
  const trimmed = filePath.trim();
  if (!normalizedCwd || !trimmed) return trimmed;
  if (trimmed === normalizedCwd) return ".";
  if (trimmed.startsWith(`${normalizedCwd}/`) || trimmed.startsWith(`${normalizedCwd}\\`)) {
    const rest = trimmed.slice(normalizedCwd.length + 1).replace(/^[\\/]+/, "");
    return rest.length > 0 ? rest : ".";
  }
  return trimmed;
}

function formatReadLineRange(offset: number | undefined, limit: number | undefined): string | undefined {
  const hasOffset = typeof offset === "number" && Number.isInteger(offset) && offset >= 0;
  const hasLimit = typeof limit === "number" && Number.isInteger(limit) && limit >= 1;
  if (hasOffset && hasLimit) {
    const start = offset > 0 ? offset : 1;
    const end = start + limit - 1;
    return end > start ? `L${start}-L${end}` : `L${start}`;
  }
  if (hasOffset) {
    const start = offset > 0 ? offset : 1;
    return `L${start}+`;
  }
  if (hasLimit) {
    return limit > 1 ? `L1-L${limit}` : "L1";
  }
  return undefined;
}

function formatUnknownInputSubtitle(input: unknown): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === "string") return boundedSingleLine(input, MAX_STEP_SUBTITLE_CHARS);
  if (typeof input === "object" && !Array.isArray(input)) {
    const entries = Object.entries(input as Record<string, unknown>);
    if (entries.length === 0) return undefined;
    const parts: string[] = [];
    for (const [key, val] of entries.slice(0, 4)) {
      if (val === undefined || val === null) continue;
      if (typeof val === "string") {
        const clean = compactSingleLine(val);
        if (clean) parts.push(`${key}: ${truncateText(clean, 80)}`);
      } else if (typeof val === "number" || typeof val === "boolean") {
        parts.push(`${key}: ${String(val)}`);
      }
    }
    if (parts.length > 0) return truncateText(parts.join(", "), MAX_STEP_SUBTITLE_CHARS);
  }
  return boundedSingleLine(safeJsonStringify(input), MAX_STEP_SUBTITLE_CHARS);
}

function mapReasoningStep(item: ReasoningItem, isTrailingWorking: boolean): ActivityStep {
  const firstLine = firstNonEmptyLine(item.text);
  const label = firstLine ? truncateText(firstLine, MAX_STEP_LABEL_CHARS) : "Thinking";
  const detail = boundedMultiline(item.text, MAX_STEP_DETAIL_CHARS);
  return {
    id: item.id,
    kind: "thinking",
    status: isTrailingWorking ? "running" : "completed",
    label,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function mapToolCallStep(item: ToolCallItem, normalizedCwd: string | null): ActivityStep {
  const error = item.status === "failed" ? formatErrorValue(item.error) : undefined;
  const fallbackName = boundedSingleLine(item.name, MAX_STEP_LABEL_CHARS) ?? "tool";
  const detail = item.detail;

  switch (detail.type) {
    case "shell": {
      const rawSummary = item.metadata && typeof item.metadata.toolSummary === "string"
        ? item.metadata.toolSummary
        : undefined;
      const summary = boundedSingleLine(rawSummary, MAX_STEP_LABEL_CHARS);
      const trimmedCommand = detail.command.trim();
      const compactedCommand = compactSingleLine(trimmedCommand);
      let label: string;
      let subtitle: string | undefined;
      if (summary) {
        label = summary;
        if (trimmedCommand && trimmedCommand !== summary) {
          subtitle = truncateText(trimmedCommand, MAX_STEP_SUBTITLE_CHARS);
        }
      } else {
        label = compactedCommand ? truncateText(compactedCommand, MAX_STEP_LABEL_CHARS) : fallbackName;
        if (trimmedCommand && (compactedCommand.length > MAX_STEP_LABEL_CHARS || trimmedCommand.includes("\n"))) {
          subtitle = truncateText(trimmedCommand, MAX_STEP_SUBTITLE_CHARS);
        }
      }
      const stepDetail = truncateShellOutput(detail.output?.trim() || undefined, MAX_STEP_DETAIL_CHARS);
      const exitCode =
        detail.exitCode === null || (typeof detail.exitCode === "number" && Number.isSafeInteger(detail.exitCode))
          ? detail.exitCode
          : undefined;
      return {
        id: item.id,
        kind: "command",
        status: item.status,
        label,
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      };
    }

    case "read": {
      const strippedPath = stripCwdPrefix(detail.filePath, normalizedCwd);
      const label = boundedSingleLine(strippedPath, MAX_STEP_LABEL_CHARS) ?? fallbackName;
      const subtitle = formatReadLineRange(detail.offset, detail.limit);
      const stepDetail = boundedMultiline(detail.content, MAX_STEP_DETAIL_CHARS);
      return {
        id: item.id,
        kind: "read",
        status: item.status,
        label,
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }

    case "search": {
      const label =
        boundedSingleLine(detail.query, MAX_STEP_LABEL_CHARS) ??
        boundedSingleLine(detail.toolName, MAX_STEP_LABEL_CHARS) ??
        fallbackName;
      let stepDetail = boundedMultiline(detail.content, MAX_STEP_DETAIL_CHARS);
      if (stepDetail === undefined && Array.isArray(detail.filePaths) && detail.filePaths.length > 0) {
        const joined = detail.filePaths
          .map((filePath) => stripCwdPrefix(filePath, normalizedCwd))
          .filter((filePath) => filePath.length > 0)
          .join("\n");
        stepDetail = boundedMultiline(joined, MAX_STEP_DETAIL_CHARS);
      }
      if (stepDetail === undefined && Array.isArray(detail.webResults) && detail.webResults.length > 0) {
        const joined = detail.webResults
          .map((res) => (res.title ? `${res.title} (${res.url})` : res.url))
          .join("\n");
        stepDetail = boundedMultiline(joined, MAX_STEP_DETAIL_CHARS);
      }
      const subtitleParts: string[] = [];
      if (typeof detail.numMatches === "number" && Number.isFinite(detail.numMatches)) {
        subtitleParts.push(`${detail.numMatches} ${detail.numMatches === 1 ? "match" : "matches"}`);
      }
      if (typeof detail.numFiles === "number" && Number.isFinite(detail.numFiles)) {
        subtitleParts.push(`${detail.numFiles} ${detail.numFiles === 1 ? "file" : "files"}`);
      }
      const subtitle = subtitleParts.length > 0 ? truncateText(subtitleParts.join(" · "), MAX_STEP_SUBTITLE_CHARS) : undefined;
      return {
        id: item.id,
        kind: "search",
        status: item.status,
        label,
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }

    case "fetch": {
      const label = boundedSingleLine(detail.url, MAX_STEP_LABEL_CHARS) ?? fallbackName;
      const subtitle =
        boundedSingleLine(detail.prompt, MAX_STEP_SUBTITLE_CHARS) ??
        (typeof detail.code === "number" && Number.isFinite(detail.code)
          ? boundedSingleLine(detail.codeText ? `${detail.code} ${detail.codeText}` : String(detail.code), MAX_STEP_SUBTITLE_CHARS)
          : undefined);
      const stepDetail = boundedMultiline(detail.result, MAX_STEP_DETAIL_CHARS);
      return {
        id: item.id,
        kind: "fetch",
        status: item.status,
        label,
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }

    case "plain_text": {
      const label = boundedSingleLine(detail.label, MAX_STEP_LABEL_CHARS) ?? fallbackName;
      const stepDetail = boundedMultiline(detail.text, MAX_STEP_DETAIL_CHARS);
      return {
        id: item.id,
        kind: "tool",
        status: item.status,
        label,
        ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }

    case "unknown": {
      const subtitle = formatUnknownInputSubtitle(detail.input);
      const stepDetail =
        typeof detail.output === "string"
          ? boundedMultiline(detail.output, MAX_STEP_DETAIL_CHARS)
          : detail.output !== null && detail.output !== undefined
            ? boundedMultiline(safeJsonStringify(detail.output), MAX_STEP_DETAIL_CHARS)
            : undefined;
      return {
        id: item.id,
        kind: "tool",
        status: item.status,
        label: fallbackName,
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(stepDetail !== undefined ? { detail: stepDetail } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }

    default: {
      return {
        id: item.id,
        kind: "tool",
        status: item.status,
        label: fallbackName,
        ...(error !== undefined ? { error } : {}),
      };
    }
  }
}

function applyDetailBudget(steps: ActivityStep[]): ActivityStep[] {
  let totalChars = 0;
  for (const step of steps) {
    if (step.detail !== undefined) totalChars += step.detail.length;
  }
  if (totalChars <= MAX_GROUP_DETAIL_CHARS) return steps;

  // Prioritize failed steps (newest first), then non-failed steps (newest first).
  const priorityIndices: number[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].detail !== undefined && steps[i].status === "failed") {
      priorityIndices.push(i);
    }
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].detail !== undefined && steps[i].status !== "failed") {
      priorityIndices.push(i);
    }
  }

  const keepDetailAt = new Set<number>();
  let usedChars = 0;
  for (const idx of priorityIndices) {
    const len = steps[idx].detail!.length;
    if (usedChars + len <= MAX_GROUP_DETAIL_CHARS) {
      keepDetailAt.add(idx);
      usedChars += len;
    }
  }

  return steps.map((step, idx) => {
    if (step.detail === undefined || keepDetailAt.has(idx)) return step;
    const { detail: _dropped, ...withoutDetail } = step;
    return withoutDetail;
  });
}

function buildActivityGroup(
  run: ReadonlyArray<{ item: FoldableItem; index: number }>,
  snapshot: TranscriptSnapshot,
  normalizedCwd: string | null,
): { item: PluginTimelineItem; timestamp?: string } {
  const lastSnapshotIndex = snapshot.items.length - 1;
  const counts: ActivityGroupCounts = {
    thinking: 0,
    command: 0,
    read: 0,
    search: 0,
    fetch: 0,
    tool: 0,
    failed: 0,
  };

  let hasRunning = false;
  let hasFailed = false;
  let minMs = Infinity;
  let maxMs = -Infinity;
  let validTimestampCount = 0;
  const allSteps: ActivityStep[] = [];

  for (const { item, index } of run) {
    const ts = snapshot.timestamps[item.id];
    if (ts) {
      const parsed = Date.parse(ts);
      if (Number.isFinite(parsed)) {
        if (parsed < minMs) minMs = parsed;
        if (parsed > maxMs) maxMs = parsed;
        validTimestampCount++;
      }
    }

    const step =
      item.type === "reasoning"
        ? mapReasoningStep(item, snapshot.turnState === "working" && index === lastSnapshotIndex)
        : mapToolCallStep(item, normalizedCwd);

    allSteps.push(step);
    counts[step.kind]++;
    if (step.status === "running") hasRunning = true;
    if (step.status === "failed") {
      hasFailed = true;
      counts.failed++;
    }
  }

  let latestLabel: string | undefined;
  for (let i = allSteps.length - 1; i >= 0; i--) {
    if (allSteps[i].kind !== "thinking" && allSteps[i].label) {
      latestLabel = allSteps[i].label;
      break;
    }
  }
  if (latestLabel === undefined) {
    for (let i = allSteps.length - 1; i >= 0; i--) {
      if (allSteps[i].label) {
        latestLabel = allSteps[i].label;
        break;
      }
    }
  }

  let keptSteps: ActivityStep[];
  let omittedSteps: number | undefined;
  if (allSteps.length > MAX_ACTIVITY_STEPS) {
    keptSteps = [
      ...allSteps.slice(0, ACTIVITY_HEAD_STEPS),
      ...allSteps.slice(allSteps.length - ACTIVITY_TAIL_STEPS),
    ];
    omittedSteps = allSteps.length - keptSteps.length;
  } else {
    keptSteps = allSteps;
  }

  const budgetedSteps = applyDetailBudget(keptSteps);
  const status: ActivityGroupData["status"] = hasRunning ? "running" : hasFailed ? "failed" : "completed";
  const rawDuration = validTimestampCount >= 2 ? Math.max(0, Math.round(maxMs - minMs)) : undefined;
  const durationMs = rawDuration !== undefined && Number.isSafeInteger(rawDuration) ? rawDuration : undefined;

  const data: ActivityGroupData = {
    status,
    counts,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(latestLabel !== undefined ? { latestLabel } : {}),
    ...(omittedSteps !== undefined ? { omittedSteps } : {}),
    steps: budgetedSteps,
  };

  const firstId = run[0].item.id;
  const groupId = `${firstId}:mux-activity`;
  const firstTimestamp = snapshot.timestamps[firstId];

  const pluginItem: PluginTimelineItem = {
    type: "plugin",
    id: groupId,
    pluginId: ACTIVITY_GROUP_PLUGIN_ID,
    kind: ACTIVITY_GROUP_KIND,
    version: ACTIVITY_GROUP_VERSION,
    data: data as unknown as PluginTimelineItem["data"],
  };

  return {
    item: pluginItem,
    ...(firstTimestamp !== undefined ? { timestamp: firstTimestamp } : {}),
  };
}

/**
 * Mode A compact timeline transform: collapses contiguous runs of thinking and exploratory/command
 * tool calls into a single `paseo-mux` / `mux-activity-group` plugin timeline item while leaving
 * chat messages, file edits/writes, plans, sub-agents, errors, and other native items untouched.
 */
export function compactTimelineSnapshot(
  snapshot: TranscriptSnapshot,
  options?: { cwd?: string },
): TranscriptSnapshot {
  let hasFoldable = false;
  for (const item of snapshot.items) {
    if (isFoldableItem(item)) {
      hasFoldable = true;
      break;
    }
  }
  if (!hasFoldable) return snapshot;

  const normalizedCwd = normalizeCwdPrefix(options?.cwd);
  const items: ProviderTimelineItem[] = [];
  const timestamps: Record<string, string> = {};
  let run: Array<{ item: FoldableItem; index: number }> = [];

  const flushRun = () => {
    if (run.length === 0) return;
    const group = buildActivityGroup(run, snapshot, normalizedCwd);
    items.push(group.item);
    if (group.timestamp !== undefined) {
      timestamps[group.item.id] = group.timestamp;
    }
    run = [];
  };

  for (let index = 0; index < snapshot.items.length; index++) {
    const item = snapshot.items[index];
    if (isFoldableItem(item)) {
      run.push({ item, index });
    } else {
      flushRun();
      items.push(item);
      const ts = snapshot.timestamps[item.id];
      if (ts !== undefined) timestamps[item.id] = ts;
    }
  }
  flushRun();

  return {
    ...snapshot,
    items,
    timestamps,
  };
}
