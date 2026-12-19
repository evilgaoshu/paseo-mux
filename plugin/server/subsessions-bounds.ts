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

export interface BoundedChildSelection {
  readonly rows: TimelineRow[];
  readonly contentItems: number;
  readonly contentBytes: number;
  readonly truncated: boolean;
}

/**
 * Bound a child timeline to `maxItems` and `maxBytes` while preserving the initial task instruction,
 * the most recent items, and ALWAYS the final conclusion, inserting any omission notice at the exact omission site.
 */
export function selectBoundedChildRowsWithStats(
  rows: readonly TimelineRow[],
  sessionId: string,
  maxItems: number,
  maxBytes: number,
): BoundedChildSelection {
  const total = rows.length;
  if (total === 0) return { rows: [], contentItems: 0, contentBytes: 0, truncated: false };
  const sizes = rows.map((row) => serializedItemBytes(row.item));
  let totalBytes = 0;
  for (const s of sizes) totalBytes += s;
  if (total <= maxItems && totalBytes <= maxBytes) {
    return { rows: [...rows], contentItems: total, contentBytes: totalBytes, truncated: false };
  }

  if (total === 1 || maxItems === 1) {
    const fittedLast = fitRowToBudget(rows[total - 1]!, maxBytes, `${sessionId}:oversized:last`);
    const omitted = total - 1;
    const reason = omitted > 0 && maxItems === 1 ? "capped at 1 item" : "size limit reached";
    const message =
      omitted > 0
        ? `Omitted ${omitted} earlier ${omitted === 1 ? "entry" : "entries"} (${reason}); showing the most recent entry.`
        : `Sub-agent timeline ${reason}; entry was truncated to fit.`;
    return {
      rows: [
        { item: { type: "notification", id: `${sessionId}:truncated`, level: "info", message } },
        fittedLast.row,
      ],
      contentItems: 1,
      contentBytes: fittedLast.bytes,
      truncated: true,
    };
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

  const truncated = omittedCount > 0 || anyRowCondensed;
  if (!truncated) {
    return {
      rows: headRow ? [headRow, ...tail] : tail,
      contentItems: keptCount,
      contentBytes: usedBytes,
      truncated: false,
    };
  }
  const noticeRow: TimelineRow = {
    item: { type: "notification", id: `${sessionId}:truncated`, level: "info", message: noticeMessage },
  };
  return {
    rows: headRow ? [headRow, noticeRow, ...tail] : [noticeRow, ...tail],
    contentItems: keptCount,
    contentBytes: usedBytes,
    truncated: true,
  };
}

export function selectBoundedChildRows(
  rows: readonly TimelineRow[],
  sessionId: string,
  maxItems: number,
  maxBytes: number,
): TimelineRow[] {
  return selectBoundedChildRowsWithStats(rows, sessionId, maxItems, maxBytes).rows;
}
