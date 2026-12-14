import { createHash } from "node:crypto";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { TranscriptSnapshot } from "./harness/types.js";

/**
 * Stable-id incremental diffing of reader snapshots → timeline.item rows. The core
 * stores a `Map<itemId, { digest, item }>` of the last-emitted items and emits only
 * new or changed rows on the next snapshot. Unchanged items that keep the same object
 * reference across incremental snapshots skip serialization completely in O(1); new or
 * replaced objects are hashed into a compact SHA-256 digest of their JSON serialization
 * (minus caller-supplied correlation fields), and timestamps ride alongside items (never
 * inside them), so a change in `updatedAt` alone does not force a re-emit.
 */

export interface TimelineRow {
  item: ProviderTimelineItem;
  timestamp?: string;
}

export interface TimelineEntry {
  readonly digest: string;
  readonly item: ProviderTimelineItem;
}

export type TimelineState = Map<string, TimelineEntry>;

export interface DiffTimelineOptions {
  /** Skip this item id (e.g. a sampled screen row emitted separately on turn end). */
  excludeId?: string;
  /** Called with each newly hashed or reference-refreshed entry so callers can update state in place. */
  onEntry?: (id: string, entry: TimelineEntry) => void;
}

export function hashItem(item: ProviderTimelineItem): string {
  return createHash("sha256").update(JSON.stringify(item)).digest("base64url");
}

/**
 * Diff one snapshot against the previously seeded state. Returns changed rows
 * in snapshot order; each returned user row has its `clientMessageId` attached
 * when `submittedMessages` records the association.
 */
export function diffTimeline(
  snapshot: TranscriptSnapshot,
  previous: ReadonlyMap<string, TimelineEntry>,
  submittedMessages: Record<string, string> = {},
  options?: DiffTimelineOptions,
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const excludeId = options?.excludeId;
  const onEntry = options?.onEntry;
  for (const item of snapshot.items) {
    if (excludeId !== undefined && item.id === excludeId) continue;
    const prev = previous.get(item.id);
    if (prev && prev.item === item) continue;
    const digest = hashItem(item);
    if (prev && prev.digest === digest) {
      // Content is identical across a new object reference (e.g. full re-read): refresh the cached reference.
      onEntry?.(item.id, { digest, item });
      continue;
    }
    onEntry?.(item.id, { digest, item });
    rows.push({
      item: item.type === "user_message" && submittedMessages[item.id]
        ? { ...item, clientMessageId: submittedMessages[item.id] }
        : item,
      timestamp: snapshot.timestamps[item.id],
    });
  }
  return rows;
}

/**
 * Seed a fresh diff state from a snapshot so the next diff only reports rows
 * that changed since this baseline. Returns the new state and, for callers
 * that also need the rows themselves (e.g. initial replay), the full row list.
 */
export function seedTimeline(
  snapshot: TranscriptSnapshot,
  submittedMessages: Record<string, string> = {},
): { state: TimelineState; rows: TimelineRow[] } {
  const state: TimelineState = new Map();
  const rows: TimelineRow[] = [];
  for (const item of snapshot.items) {
    state.set(item.id, { digest: hashItem(item), item });
    rows.push({
      item: item.type === "user_message" && submittedMessages[item.id]
        ? { ...item, clientMessageId: submittedMessages[item.id] }
        : item,
      timestamp: snapshot.timestamps[item.id],
    });
  }
  return { state, rows };
}

/** Empty diff state for a session with no readable transcript yet. */
export function emptyTimelineState(): TimelineState {
  return new Map();
}

/**
 * Return the trailing `user_message` item when a transcript snapshot is still `turnState: "working"` with no
 * assistant, reasoning, tool, or error item after the last user prompt (never matches `"idle"` or `"unknown"`).
 */
export function trailingUnansweredUserItem(
  snapshot: TranscriptSnapshot | null,
): Extract<ProviderTimelineItem, { type: "user_message" }> | null {
  if (snapshot?.turnState !== "working" || snapshot.chainHead === null) return null;
  const last = snapshot.items.at(-1);
  return last?.type === "user_message" ? last : null;
}

/**
 * Whether `snapshot`'s `turnState === "working"` matches an already-settled unanswered trailing user turn.
 * Never returns `true` for `turnState === "unknown"` (failed/unreadable reads always stay fail-closed).
 */
export function isNativeTurnSettled(snapshot: TranscriptSnapshot | null, settledWorkingHead: string | null): boolean {
  return Boolean(
    settledWorkingHead !== null &&
      snapshot !== null &&
      snapshot.turnState === "working" &&
      snapshot.chainHead !== null &&
      snapshot.chainHead === settledWorkingHead,
  );
}
