import { locateComposerBox } from "../../backend/composer-region.js";
import type { QueuedInputCounters } from "../queue-types.js";

const EMPTY_QUEUE: QueuedInputCounters = { pending: 0, dequeued: 0, absorbed: 0, withdrawn: 0 };

/**
 * Fold one `queue-operation` record (verified on 2.1.353/2.1.358): `enqueue` per queued message, `dequeue` when one
 * starts its own step, `remove` with `reason: "absorbed_mid_turn"` when the running turn takes it, `popAll` when Up
 * recalls the queue into the input box.
 */
export function foldQueueOperation(
  counters: QueuedInputCounters | undefined,
  record: { readonly operation?: unknown; readonly reason?: unknown },
): QueuedInputCounters {
  const current = counters ?? EMPTY_QUEUE;
  const { pending, dequeued, absorbed, withdrawn } = current;
  const left = Math.max(0, pending - 1);
  switch (record.operation) {
    case "enqueue":
      return { ...current, pending: pending + 1 };
    case "dequeue":
      return { ...current, pending: left, dequeued: dequeued + 1 };
    case "remove":
      return record.reason === "absorbed_mid_turn"
        ? { ...current, pending: left, absorbed: absorbed + 1 }
        : { ...current, pending: left, withdrawn: withdrawn + 1 };
    case "popAll":
      return { ...current, pending: 0, withdrawn: withdrawn + 1 };
    default:
      return current;
  }
}

/**
 * The two default hints: `ctrl+x ctrl+s` in a legacy terminal, `ctrl+enter` where the terminal reports extended keys
 * (Rex, herdr-core). Any other chord means the user rebound it.
 */
const SEND_NOW_HINT_RE = /^\s*⎿ {1,3}Queued · (?:ctrl\+x ctrl\+s|ctrl\+enter) to send now\s*$/;
/**
 * Rows allowed between the hint and the input box: blank, indented (notices, task list) or the spinner line, which with
 * reduced motion is `● Word… (`.
 */
const BELOW_HINT_RE = /^(?:$|\s|[·✢✳✶✻✽*] |● \S+… \()/;
/** An idle composer row: empty, or the CLI's own placeholder. */
const COMPOSER_ROW_RE = /^❯(?:\s+Press up to edit queued messages)?\s*$/;

/**
 * True only when the screen (without styling) shows the send-now hint in its live place: under queued message echoes,
 * above the spinner, above an idle input box. The same words in a reply or a tool result are under a `●` block.
 * A draft is told from the placeholder by its styling elsewhere (`parsePreSendInput`).
 */
export function showsClaudeSendNowHint(plainScreen: string): boolean {
  const lines = plainScreen.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd());
  const box = locateComposerBox(lines);
  if (!box || box.bottomIdx - box.topIdx !== 2 || !COMPOSER_ROW_RE.test(lines[box.topIdx + 1]!)) return false;
  const above = lines.slice(0, box.topIdx);
  const hintIdx = above.findLastIndex((line) => SEND_NOW_HINT_RE.test(line));
  if (hintIdx < 0 || !above.slice(hintIdx + 1).every((line) => BELOW_HINT_RE.test(line))) return false;
  // Upwards past continuation rows and blanks, the first column-0 row must be a queued message.
  return above.slice(0, hintIdx).findLast((line) => /^\S/.test(line))?.startsWith("❯") === true;
}
