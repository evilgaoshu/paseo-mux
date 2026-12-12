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

/** A transcript user row with its text as recorded, before any display cut. */
export interface RecordedUserRow {
  readonly id: string;
  readonly text: string;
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

/**
 * Whether `recorded` is the native record of `submitted`: `"exact"`, `"equivalent"` (equal once the CLI's own additions,
 * see `HarnessAdapter.unwrapRecordedPrompt`, and insignificant characters are set aside), or null.
 * Only `recorded` is unwrapped, so markers the user typed must still be in the record.
 */
export function matchSubmittedText(
  submitted: Pick<SubmittedPrompt, "text" | "pastedImages">,
  recorded: string,
  adapter: Pick<HarnessAdapter, "unwrapRecordedPrompt">,
): "exact" | "equivalent" | null {
  if (recorded === submitted.text) return "exact";
  const wanted = comparable(submitted.text);
  if (!wanted) return null;
  if (comparable(recorded) === wanted) return "equivalent";
  const unwrapped = adapter.unwrapRecordedPrompt?.(recorded, { pastedImages: submitted.pastedImages ?? 0 });
  return unwrapped !== undefined && comparable(unwrapped) === wanted ? "equivalent" : null;
}

/** User rows that appeared after `prompt` was submitted. */
export function userRowsSince(snapshot: TranscriptSnapshot, prompt: SubmittedPrompt): RecordedUserRow[] {
  const rows: RecordedUserRow[] = [];
  for (const item of snapshot.items) {
    if (item.type !== "user_message" || prompt.previousUserIds.has(item.id)) continue;
    rows.push({ id: item.id, text: snapshot.uncutUserText?.[item.id] ?? item.text });
  }
  return rows;
}

/**
 * The row among `rows` that records `prompt`: the one already linked to it, else the first exact match, else the first
 * equivalent one. An equivalent row is never taken from another prompt, be it linked to that prompt already or an exact
 * match for one in `outstanding`.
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
    rows.find((row) => row.text === prompt.text) ??
    rows.find(
      (row) =>
        linked[row.id] === undefined &&
        !outstanding.some((other) => other.text === row.text) &&
        matchSubmittedText(prompt, row.text, adapter) !== null,
    )
  );
}
