import type { HarnessAdapter, TranscriptSnapshot } from "./harness/types.js";

/** A prompt or steer Paseo delivered, waiting for its user row in the native transcript. */
export interface SubmittedPrompt {
  clientMessageId: string;
  /** What was sent to the harness after any image paste (or the image-only label when there was no text). */
  text: string;
  /** Images pasted into the input box ahead of `text`; absent or 0 = none. */
  pastedImages?: number;
  /** User rows that already existed at submission: never this prompt's row. */
  previousUserIds: Set<string>;
}

/** Stands for a prompt of images only: nothing was typed after them. */
export function imageOnlyLabel(images: number): string {
  return images === 1 ? "[Attached image]" : `[Attached ${images} images]`;
}

/** A transcript user row with its text as recorded, before any display cut. */
export interface RecordedUserRow {
  readonly id: string;
  readonly text: string;
  /** For a slash command row, see `TranscriptSnapshot.userCommandNames`. */
  readonly commandNames?: readonly string[];
}

/**
 * Characters with no glyph of their own: soft hyphen, zero-width space and joiners, direction marks, invisible
 * operators, BOM. Not all of `\p{Cf}`: that also covers visible Arabic number signs, and the tag characters that alone
 * tell one regional flag emoji from another.
 */
const INVISIBLE_RE = /\u00ad|[\u200b-\u200f]|[\u202a-\u202e]|[\u2060-\u2064]|[\u2066-\u206f]|\ufeff/g;

/**
 * Comparison form of a prompt; never display or store it. It drops only what cannot change the message: line-ending
 * style, invisible characters and outer whitespace. Inner whitespace stays significant (indentation and line breaks are content).
 */
function comparable(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(INVISIBLE_RE, "").trim();
}

const SLASH_COMMAND_RE = /^\/(\S+)(?:\s+([\s\S]*))?$/;

/**
 * Whether `sent` runs the command shown by the row `/<names[0]> args`: typed under any of its names, with the same
 * arguments. The CLI drops the space around the arguments, so it is not compared. Both texts are in comparison form.
 */
function runsCommand(sent: string, row: string, names: readonly string[]): boolean {
  const typed = SLASH_COMMAND_RE.exec(sent);
  if (!typed || !names.includes(typed[1]!)) return false;
  return (typed[2] ?? "").trim() === row.slice(`/${names[0]}`.length).trim();
}

/**
 * Whether `recorded` is the native record of `submitted`: `"exact"`, `"equivalent"` (equal once the CLI's own additions,
 * see `HarnessAdapter.unwrapRecordedPrompt`, and insignificant characters are set aside), or null.
 * Only `recorded` is unwrapped, so markers the user typed must still be in the record.
 */
export function matchSubmittedText(
  submitted: Pick<SubmittedPrompt, "text" | "pastedImages">,
  recorded: string,
  adapter: Pick<HarnessAdapter, "unwrapRecordedPrompt">,
  commandNames?: readonly string[],
): "exact" | "equivalent" | null {
  if (recorded === submitted.text) return "exact";
  const wanted = comparable(submitted.text);
  if (!wanted) return null;
  if (comparable(recorded) === wanted) return "equivalent";
  if (commandNames && runsCommand(wanted, comparable(recorded), commandNames)) return "equivalent";
  const pastedImages = submitted.pastedImages ?? 0;
  const unwrapped = adapter.unwrapRecordedPrompt?.(recorded, { pastedImages });
  if (unwrapped === undefined) return null;
  const matches = [unwrapped].flat().some((reading) => {
    const typed = comparable(reading);
    // An image-only prompt is recorded as nothing but its images' chips.
    if (!typed) return pastedImages > 0 && submitted.text === imageOnlyLabel(pastedImages);
    return typed === wanted;
  });
  return matches ? "equivalent" : null;
}

/** User rows that appeared after `prompt` was submitted. */
export function userRowsSince(snapshot: TranscriptSnapshot, prompt: SubmittedPrompt): RecordedUserRow[] {
  const rows: RecordedUserRow[] = [];
  for (const item of snapshot.items) {
    if (item.type !== "user_message" || prompt.previousUserIds.has(item.id)) continue;
    const commandNames = snapshot.userCommandNames?.[item.id];
    rows.push({ id: item.id, text: snapshot.uncutUserText?.[item.id] ?? item.text, ...(commandNames ? { commandNames } : {}) });
  }
  return rows;
}

/** True when `clientMessageId` is non-empty and already linked to a native row in `linked`. */
export function isSubmittedMessageLinked(
  linked: Readonly<Record<string, string>>,
  clientMessageId: string,
): boolean {
  return Boolean(clientMessageId) && Object.values(linked).includes(clientMessageId);
}

/**
 * The row among `rows` that records `prompt`: the one already linked to it, else the first unlinked exact match,
 * else the first equivalent one. A row already linked to another prompt is never claimed, and an equivalent row
 * is never taken from another prompt that is an exact match for one in `outstanding`.
 */
export function findSubmittedRow(
  rows: readonly RecordedUserRow[],
  prompt: SubmittedPrompt,
  context: {
    adapter: Pick<HarnessAdapter, "unwrapRecordedPrompt">;
    /** Native row id -> clientMessageId (`binding.submittedMessages`). */
    linked: Readonly<Record<string, string>>;
    /** Every prompt and steer still waiting for its row (may include `prompt`). */
    outstanding: readonly SubmittedPrompt[];
  },
): RecordedUserRow | undefined {
  const { adapter, linked, outstanding } = context;
  return (
    (prompt.clientMessageId ? rows.find((row) => linked[row.id] === prompt.clientMessageId) : undefined) ??
    rows.find((row) => linked[row.id] === undefined && row.text === prompt.text) ??
    rows.find(
      (row) =>
        linked[row.id] === undefined &&
        !outstanding.some((other) => other.text === row.text) &&
        matchSubmittedText(prompt, row.text, adapter, row.commandNames) !== null,
    )
  );
}

export interface CorrelatedPromptMatch {
  readonly nativeId: string;
  readonly clientMessageId: string;
}

/**
 * Correlate a FIFO queue of submitted prompts (uncorrelated settled prompts or mid-turn steers) against `snapshot`
 * without mutating `context.linked`. Each matched native row is reserved immediately so rapid identical messages
 * correlate 1:1 in submission order.
 */
export function correlateSubmittedQueue<T extends SubmittedPrompt>(
  queue: readonly T[],
  snapshot: TranscriptSnapshot,
  context: {
    adapter: Pick<HarnessAdapter, "unwrapRecordedPrompt">;
    linked: Readonly<Record<string, string>>;
    /** Other prompts still waiting for their row (excluding `queue`). */
    otherOutstanding: readonly SubmittedPrompt[];
  },
): { remaining: T[]; matches: CorrelatedPromptMatch[] } {
  const workingLinked: Record<string, string> = { ...context.linked };
  const remaining: T[] = [];
  const matches: CorrelatedPromptMatch[] = [];
  for (let i = 0; i < queue.length; i++) {
    const prompt = queue[i]!;
    if (isSubmittedMessageLinked(workingLinked, prompt.clientMessageId)) continue;
    const unlinked = userRowsSince(snapshot, prompt).filter((row) => workingLinked[row.id] === undefined);
    const outstanding = [...remaining, ...queue.slice(i), ...context.otherOutstanding];
    const matched = findSubmittedRow(unlinked, prompt, {
      adapter: context.adapter,
      linked: workingLinked,
      outstanding,
    });
    if (matched) {
      workingLinked[matched.id] = prompt.clientMessageId;
      matches.push({ nativeId: matched.id, clientMessageId: prompt.clientMessageId });
    } else {
      remaining.push(prompt);
    }
  }
  return { remaining, matches };
}

/** Expire queue items that have remained cleanly idle for at least `expireMs`. */
export function pruneIdleSubmittedQueue<T extends { idleSince: number | null }>(
  queue: readonly T[],
  now: number,
  expireMs: number,
): { remaining: T[]; dropped: boolean; minRemaining: number } {
  let dropped = false;
  let minRemaining = Number.POSITIVE_INFINITY;
  const remaining: T[] = [];
  for (const item of queue) {
    item.idleSince ??= now;
    const left = expireMs - (now - item.idleSince);
    if (left <= 0) {
      dropped = true;
    } else {
      remaining.push(item);
      if (left < minRemaining) minRemaining = left;
    }
  }
  return { remaining, dropped, minRemaining };
}
