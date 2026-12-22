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
 * Return the latest `user_message` item in `snapshot` whose id is not in `previousUserIds`
 * (or the latest `user_message` when `previousUserIds` is omitted).
 * Returns `null` when `transcriptReadFailed` is true or `snapshot` is absent, unreadable, or
 * `turnState === "unknown"`, so failed/unknown transcript reads never count as confirmed delivery.
 */
export function latestNewUserItem(
  snapshot: TranscriptSnapshot | null,
  previousUserIds?: ReadonlySet<string>,
  options?: { readonly transcriptReadFailed?: boolean },
): Extract<ProviderTimelineItem, { type: "user_message" }> | null {
  if (options?.transcriptReadFailed || !snapshot || snapshot.unreadable || snapshot.turnState === "unknown") {
    return null;
  }
  for (let i = snapshot.items.length - 1; i >= 0; i--) {
    const item = snapshot.items[i];
    if (item?.type === "user_message" && !previousUserIds?.has(item.id)) {
      return item;
    }
  }
  return null;
}

export interface InterruptedSettleInput {
  readonly snapshot: TranscriptSnapshot | null;
  readonly transcriptReadFailed: boolean;
  readonly hasPendingPrompt: boolean;
  readonly previousUserIds: ReadonlySet<string> | undefined;
  readonly adapterLabel: string;
  readonly adapterCanDiscardRestoredPrompt: boolean;
}

export interface InterruptedSettleAction {
  /** Info timeline notification to emit once (keyed by `id`), or `null` when none should be emitted. */
  readonly notification: { readonly id: string; readonly message: string } | null;
  /** Whether to invoke `discardRestoredPrompt` (which may emit `restored-prompt` notice). */
  readonly discardRestoredPrompt: boolean;
}

/**
 * Classify an interrupted transcript-mode turn settling without a native `aborted`/`CANCELED` record:
 * 1. New trailing unanswered `user_message`: keep the existing pre-reply note; only call `discardRestoredPrompt`
 *    when the adapter implements active draft-discard.
 * 2. New `user_message` followed by thinking/tool/other rows (mid-turn cancel, or terminal-initiated turn with
 *    a readable known snapshot): never call `discardRestoredPrompt` (no contradicting "may not have received"
 *    notice) and emit one id-keyed info confirmation because Paseo renders nothing in the timeline for `turn_canceled`.
 * 3. No new `user_message`, or transcript read failed / snapshot absent, unreadable, or `unknown`: keep honest
 *    uncertainty (`discardRestoredPrompt` -> `restored-prompt` notice for Paseo prompts), never claim delivery.
 */
export function classifyInterruptedSettle(input: InterruptedSettleInput): InterruptedSettleAction {
  const {
    snapshot,
    transcriptReadFailed,
    hasPendingPrompt,
    previousUserIds,
    adapterLabel,
    adapterCanDiscardRestoredPrompt,
  } = input;

  const newUser = latestNewUserItem(snapshot, previousUserIds, { transcriptReadFailed });
  const unansweredUser = transcriptReadFailed ? null : trailingUnansweredUserItem(snapshot);
  const isNewUnansweredUser = unansweredUser !== null && newUser?.id === unansweredUser.id;

  if (isNewUnansweredUser) {
    return {
      notification: {
        id: `${unansweredUser.id}:interrupted`,
        message: `Stopped before ${adapterLabel} replied — this prompt was interrupted and may still be in the terminal input box.`,
      },
      discardRestoredPrompt: hasPendingPrompt && adapterCanDiscardRestoredPrompt,
    };
  }

  if (newUser !== null) {
    const anchorId = hasPendingPrompt ? newUser.id : (snapshot?.chainHead ?? newUser.id);
    return {
      notification: {
        id: `${anchorId}:interrupted`,
        message: `Stopped ${adapterLabel} — turn interrupted.`,
      },
      discardRestoredPrompt: false,
    };
  }

  return {
    notification: null,
    discardRestoredPrompt: hasPendingPrompt,
  };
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

/**
 * Bounded confirmation delays before committing an irreversible branch freeze on a strict-prefix truncation
 * (e.g. a non-atomic `O_TRUNC` + `write` rewrite observed mid-flight).
 */
export const TRUNCATION_CONFIRM_DELAYS_MS = [10, 30, 60] as const;

/**
 * True when `next` is a readable strict prefix of `previous` (e.g. empty or partially rewritten file observed
 * mid-`O_TRUNC` + `write`). Conflicting entries return `false` so genuine branch divergence freezes immediately.
 */
export function isStrictPrefixTruncation(previous: TranscriptSnapshot, next: TranscriptSnapshot): boolean {
  if (next.unreadable) return false;
  if (next.chainIds.length >= previous.chainIds.length) return false;
  for (let i = 0; i < next.chainIds.length; i++) {
    if (next.chainIds[i] !== previous.chainIds[i]) return false;
  }
  return true;
}

/** Abort-aware delay helper for bounded confirmation re-reads. */
export function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
