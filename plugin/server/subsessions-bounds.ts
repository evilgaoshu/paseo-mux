import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { TimelineRow } from "./timeline.js";

const TRUNCATED_TEXT_SUFFIX = "… [truncated]";

export function serializedItemBytes(item: ProviderTimelineItem): number {
  return Buffer.byteLength(JSON.stringify(item), "utf8");
}

function safePrefixEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.max(0, Math.min(end, text.length));
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** Fit one timeline row within `budgetBytes` (UTF-8-safe text truncation, or condensed info notice for non-text/tiny budgets). */
export function fitRowToBudget(
  row: TimelineRow,
  budgetBytes: number,
  fallbackNoticeId: string,
): { row: TimelineRow; bytes: number; truncated: boolean } {
  const initialBytes = serializedItemBytes(row.item);
  if (initialBytes <= budgetBytes) return { row, bytes: initialBytes, truncated: false };

  if (
    row.item.type === "assistant_message" ||
    row.item.type === "user_message" ||
    row.item.type === "reasoning"
  ) {
    const fullText = row.item.text;
    for (const suffix of [TRUNCATED_TEXT_SUFFIX, "…"]) {
      const minCandidate = { ...row.item, text: suffix };
      if (serializedItemBytes(minCandidate) > budgetBytes) continue;
      let lo = 0;
      let hi = fullText.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        const end = safePrefixEnd(fullText, mid);
        const candidate = { ...row.item, text: `${fullText.slice(0, end)}${suffix}` };
        if (serializedItemBytes(candidate) <= budgetBytes) lo = mid;
        else hi = mid - 1;
      }
      const finalEnd = safePrefixEnd(fullText, lo);
      const fittedItem = { ...row.item, text: `${fullText.slice(0, finalEnd)}${suffix}` };
      return {
        row: { item: fittedItem, timestamp: row.timestamp },
        bytes: serializedItemBytes(fittedItem),
        truncated: true,
      };
    }
  }

  const sizeKiB = Math.max(1, Math.round(initialBytes / 1024));
  const label = row.item.type === "tool_call" ? `tool call (${row.item.name.slice(0, 64)})` : "timeline entry";
  const detailed: ProviderTimelineItem = {
    type: "notification",
    id: `${row.item.id}:oversized`,
    level: "info",
    message: `Oversized ${label} (${sizeKiB} KiB) omitted to stay within size limit.`,
  };
  const detailedBytes = serializedItemBytes(detailed);
  if (detailedBytes <= budgetBytes) {
    return { row: { item: detailed, timestamp: row.timestamp }, bytes: detailedBytes, truncated: true };
  }
  const compact: ProviderTimelineItem = {
    type: "notification",
    id: fallbackNoticeId,
    level: "info",
    message: "Oversized entry omitted (size limit).",
  };
  return { row: { item: compact, timestamp: row.timestamp }, bytes: serializedItemBytes(compact), truncated: true };
}

/**
 * Bound a child timeline to `maxItems` and `maxBytes` while preserving the initial task instruction,
 * the most recent items, and ALWAYS the final conclusion, inserting any omission notice at the exact omission site.
 */
export function selectBoundedChildRows(
  rows: readonly TimelineRow[],
  sessionId: string,
  maxItems: number,
  maxBytes: number,
): TimelineRow[] {
  const total = rows.length;
  if (total === 0) return [];
  const sizes = rows.map((row) => serializedItemBytes(row.item));
  let totalBytes = 0;
  for (const s of sizes) totalBytes += s;
  if (total <= maxItems && totalBytes <= maxBytes) return [...rows];

  if (total === 1 || maxItems === 1) {
    const fittedLast = fitRowToBudget(rows[total - 1]!, maxBytes, `${sessionId}:oversized:last`);
    const omitted = total - 1;
    const reason = omitted > 0 && maxItems === 1 ? "capped at 1 item" : "size limit reached";
    const message =
      omitted > 0
        ? `Omitted ${omitted} earlier ${omitted === 1 ? "entry" : "entries"} (${reason}); showing the most recent entry.`
        : `Sub-agent timeline ${reason}; entry was truncated to fit.`;
    return [{ item: { type: "notification", id: `${sessionId}:truncated`, level: "info", message } }, fittedLast.row];
  }

  // Keep the initial task instruction when budget allows leaving >= 75% of maxBytes for the recent tail & conclusion.
  let headRow: TimelineRow | null = null;
  let usedBytes = 0;
  const lastSize = sizes[total - 1]!;
  const headSize = sizes[0]!;
  if (headSize + lastSize <= maxBytes) {
    headRow = rows[0]!;
    usedBytes = headSize;
  } else {
    const headBudget = Math.floor(maxBytes / 4);
    if (maxBytes >= 512 && headBudget >= 128) {
      const fittedHead = fitRowToBudget(rows[0]!, headBudget, `${sessionId}:oversized:head`);
      if (fittedHead.bytes <= headBudget) {
        headRow = fittedHead.row;
        usedBytes = fittedHead.bytes;
      }
    }
  }

  const tailStartMin = headRow ? 1 : 0;
  const tailMaxItems = Math.max(1, maxItems - (headRow ? 1 : 0));
  const tailReversed: TimelineRow[] = [];
  let anyRowCondensed = headRow !== null && headRow !== rows[0];

  // Always preserve the final conclusion (fitting into remaining bytes if alone it exceeds the budget).
  const remainingForLast = Math.max(128, maxBytes - usedBytes);
  const fittedLast = fitRowToBudget(rows[total - 1]!, remainingForLast, `${sessionId}:oversized:last`);
  if (fittedLast.truncated) anyRowCondensed = true;
  tailReversed.push(fittedLast.row);
  usedBytes += fittedLast.bytes;

  for (let i = total - 2; i >= tailStartMin && tailReversed.length < tailMaxItems; i--) {
    const size = sizes[i]!;
    if (usedBytes + size > maxBytes) break;
    tailReversed.push(rows[i]!);
    usedBytes += size;
  }

  const tail = tailReversed.reverse();
  const keptCount = (headRow ? 1 : 0) + tail.length;
  const omittedCount = total - keptCount;
  const hitItemCap = omittedCount > 0 && keptCount >= maxItems;
  const reason = hitItemCap ? `capped at ${maxItems} items` : "size limit reached";

  let noticeMessage: string;
  if (omittedCount > 0) {
    const scope = headRow
      ? `showing the initial prompt and most recent ${tail.length} ${tail.length === 1 ? "entry" : "entries"}`
      : `showing the most recent ${tail.length} ${tail.length === 1 ? "entry" : "entries"}`;
    noticeMessage = `Omitted ${omittedCount} earlier ${omittedCount === 1 ? "entry" : "entries"} (${reason}); ${scope}.`;
  } else {
    noticeMessage = `Sub-agent timeline ${reason}; oversized content was truncated to fit.`;
  }

  if (omittedCount === 0 && !anyRowCondensed) return headRow ? [headRow, ...tail] : tail;
  const noticeRow: TimelineRow = {
    item: { type: "notification", id: `${sessionId}:truncated`, level: "info", message: noticeMessage },
  };
  return headRow ? [headRow, noticeRow, ...tail] : [noticeRow, ...tail];
}

/** Positions of the rows that show how an ended child started and how it ended. */
function endedChildIndices(rows: readonly TimelineRow[]): number[] {
  const prompt = rows.findIndex((row) => row.item.type === "user_message");
  const lastPrompt = rows.findLastIndex((row) => row.item.type === "user_message");
  const reply = rows.findLastIndex((row) => row.item.type === "assistant_message");
  const keep = new Set([0, rows.length - 1, Math.max(0, prompt)]);
  // The final reply may come in several parts: every assistant text back to the last tool call or prompt.
  for (let i = reply; i >= 0; i--) {
    const { type } = rows[i]!.item;
    if (type === "tool_call" || type === "user_message") break;
    if (type === "assistant_message") keep.add(i);
  }
  // A later prompt nobody answered: without it the reply above would read as the answer to it.
  if (lastPrompt > reply) keep.add(lastPrompt);
  rows.forEach(({ item }, i) => {
    // Why the last turn failed, and every row that can link a nested sub-agent.
    if ((i > reply && item.type === "error") || (item.type === "tool_call" && item.detail.type === "sub_agent")) keep.add(i);
  });
  return [...keep].sort((a, b) => a - b);
}

/**
 * The history of a child whose turn is over: its start and its outcome, under the same item and byte caps. Every row is one
 * message to every connected client, and nobody is waiting on an ended child's steps. `withheld` names the rows left out
 * here, so a later diff of one of them is not mistaken for a new row.
 */
export function selectEndedChildRows(
  rows: readonly TimelineRow[],
  sessionId: string,
  maxItems: number,
  maxBytes: number,
): { rows: TimelineRow[]; withheld: string[] } {
  const keep = rows.length > 0 ? endedChildIndices(rows) : [];
  if (keep.length === rows.length) return { rows: selectBoundedChildRows(rows, sessionId, maxItems, maxBytes), withheld: [] };
  const noticeId = `${sessionId}:truncated`;
  const wanted = keep.map((i) => rows[i]!);
  let bounded = selectBoundedChildRows(wanted, sessionId, maxItems, maxBytes);
  // The caps fill from the end, so rows after a huge reply could push the reply itself out.
  const reply = wanted.findLast((row) => row.item.type === "assistant_message");
  if (reply && !bounded.some((row) => row.item.id === reply.item.id)) {
    bounded = selectBoundedChildRows(wanted[0] === reply ? [reply] : [wanted[0]!, reply], sessionId, maxItems, maxBytes);
  }
  const capNoticeAt = bounded.findIndex((row) => row.item.id === noticeId);
  const shown = bounded.filter((row) => row.item.id !== noticeId);
  const omitted = rows.length - shown.length;
  const message = `Omitted ${omitted} ${omitted === 1 ? "entry" : "entries"}: this sub-agent has ended, so only its start and outcome are shown.`
    + (capNoticeAt >= 0 ? " The item or size limit cut these further." : "");
  // At the first gap: where the caps cut, else after the rows kept without a break from the start.
  const firstGap = capNoticeAt >= 0 && shown.length < wanted.length ? capNoticeAt : keep.findIndex((index, at) => index !== at);
  shown.splice(Math.min(firstGap, shown.length - 1), 0, { item: { type: "notification", id: noticeId, level: "info", message } });
  const kept = new Set(keep);
  return { rows: shown, withheld: rows.filter((_, i) => !kept.has(i)).map((row) => row.item.id) };
}

const MIN_CONCLUSION_BYTES = 256;

/**
 * Item and byte budget of one child timeline across replay and live rows. An update of a shown row replaces it, so it never
 * counts as another item and is never dropped; once the budget is spent, new rows are withheld except each turn's conclusion.
 */
export class ChildRowBudget {
  private readonly shown = new Map<string, { item: ProviderTimelineItem; bytes: number }>();
  /** Rows of an ended turn left out of its history; their later changes stay unsent. */
  private readonly withheld = new Set<string>();
  private bytes = 0;
  private capped = false;

  constructor(
    private readonly sessionId: string,
    private readonly maxItems: number,
    private readonly maxBytes: number,
  ) {}

  /**
   * Bound a full first read (or replay) and account for the rows it keeps. An `ended` child sends only its start and outcome;
   * what it leaves out is not counted, so a resumed child keeps its whole live allowance.
   */
  seed(rows: readonly TimelineRow[], ended: boolean): TimelineRow[] {
    const selected = ended
      ? selectEndedChildRows(rows, this.sessionId, this.maxItems, this.maxBytes)
      : { rows: selectBoundedChildRows(rows, this.sessionId, this.maxItems, this.maxBytes), withheld: [] };
    for (const id of selected.withheld) this.withheld.add(id);
    for (const row of selected.rows) if (row.item.id !== `${this.sessionId}:truncated`) this.show(row);
    return selected.rows;
  }

  /** Rows to emit for a live diff. */
  admit(rows: readonly TimelineRow[]): TimelineRow[] {
    const out: TimelineRow[] = [];
    for (const row of rows) {
      const previous = this.shown.get(row.item.id);
      if (previous) {
        out.push(this.show(this.fitUpdate(row, previous)));
        continue;
      }
      if (this.capped || this.withheld.has(row.item.id)) continue;
      const remaining = this.maxBytes - this.bytes;
      const hitItemCap = this.shown.size >= this.maxItems;
      if (!hitItemCap && serializedItemBytes(row.item) <= remaining) {
        out.push(this.show(row));
        continue;
      }
      if (!hitItemCap && remaining >= 256) {
        out.push(this.show(fitRowToBudget(row, remaining, `${this.sessionId}:oversized:live`).row));
      }
      this.capped = true;
      out.push({
        item: {
          type: "notification", id: `${this.sessionId}:truncated:live`, level: "info",
          message: `Sub-agent timeline ${hitItemCap ? `capped at ${this.maxItems} items` : "size limit reached"}; further live entries are omitted until reopen, except the final reply.`,
        },
      });
    }
    return out;
  }

  /** The latest turn's final reply if the cap withheld it; it gets its own allowance so a long run never hides the answer. */
  conclusion(items: readonly ProviderTimelineItem[], timestamps: Readonly<Record<string, string>>): TimelineRow[] {
    if (!this.capped) return [];
    const item = items.findLast((candidate) => candidate.type === "assistant_message" || candidate.type === "user_message");
    if (item?.type !== "assistant_message" || this.shown.has(item.id)) return [];
    const allowance = Math.max(MIN_CONCLUSION_BYTES, Math.floor(this.maxBytes / 4));
    return [this.show(fitRowToBudget({ item, timestamp: timestamps[item.id] }, allowance, `${this.sessionId}:oversized:last`).row)];
  }

  private show(row: TimelineRow): TimelineRow {
    const bytes = serializedItemBytes(row.item);
    this.bytes += bytes - (this.shown.get(row.item.id)?.bytes ?? 0);
    this.shown.set(row.item.id, { item: row.item, bytes });
    return row;
  }

  /** Over budget, a tool call keeps its shown detail but still gets its new status; a longer text is cut to fit. */
  private fitUpdate(row: TimelineRow, previous: { item: ProviderTimelineItem; bytes: number }): TimelineRow {
    const room = Math.max(previous.bytes, this.maxBytes - this.bytes + previous.bytes);
    if (serializedItemBytes(row.item) <= room) return row;
    if (row.item.type === "tool_call") {
      if (previous.item.type !== "tool_call" || row.item.detail.type === "sub_agent") return row;
      return { item: { ...row.item, detail: previous.item.detail }, timestamp: row.timestamp };
    }
    const fitted = fitRowToBudget(row, room, row.item.id).row;
    return fitted.item.type === row.item.type ? fitted : { item: previous.item, timestamp: row.timestamp };
  }
}
