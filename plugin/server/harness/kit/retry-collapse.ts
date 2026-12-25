/**
 * Collapse consecutive identical API-retry timeline entries in place under the first entry's
 * stable `id`, so `diffTimeline` upserts one card instead of flooding the chat with repeated banners.
 */

const REQUEST_ID_PAREN_RE = /\(\s*request[-_\s]?id\s*[:=]\s*[^)\s]+\s*\)/gi;
const REQUEST_ID_JSON_RE = /"request[-_]?id"\s*:\s*"[^"]*"/gi;
const REQUEST_ID_KV_RE = /\brequest[-_]?id\s*[:=]\s*[A-Za-z0-9._-]+/gi;

export interface CollapsedRetryRun {
  readonly position: number;
  readonly id: string;
  readonly compareKey: string;
  startAttempt?: number;
  endAttempt?: number;
  maxRetries?: number;
  count: number;
}

/**
 * Normalize an API error detail string for consecutive-retry deduplication:
 * strips transient per-request IDs and collapses whitespace so identical retried errors match,
 * while genuinely different error messages keep distinct keys.
 */
export function normalizeRetryErrorKey(detail: string): string {
  return detail
    .replace(REQUEST_ID_PAREN_RE, "")
    .replace(REQUEST_ID_JSON_RE, '"request_id":""')
    .replace(REQUEST_ID_KV_RE, "request_id=")
    .replace(/\s+/g, " ")
    .trim();
}

export function canMergeCollapsedRetry(
  prev: CollapsedRetryRun | undefined,
  tailPosition: number,
  compareKey: string,
  attempt?: number,
): prev is CollapsedRetryRun {
  if (!prev || prev.position !== tailPosition || prev.compareKey !== compareKey) return false;
  if (attempt !== undefined && prev.endAttempt !== undefined) {
    return attempt > prev.endAttempt;
  }
  return true;
}

export function advanceCollapsedRetry(
  run: CollapsedRetryRun,
  attempt?: number,
  maxRetries?: number,
): void {
  run.count += 1;
  if (attempt !== undefined && run.startAttempt !== undefined && run.endAttempt !== undefined) {
    run.endAttempt = attempt;
  } else {
    run.startAttempt = undefined;
    run.endAttempt = undefined;
  }
  if (maxRetries !== undefined) {
    run.maxRetries = maxRetries;
  }
}

export function formatCollapsedRetryMessage(
  prefix: string,
  run: Pick<CollapsedRetryRun, "startAttempt" | "endAttempt" | "maxRetries" | "count">,
  detail: string,
): string {
  if (run.startAttempt !== undefined && run.endAttempt !== undefined) {
    const range =
      run.maxRetries !== undefined
        ? `${run.startAttempt}–${run.endAttempt}/${run.maxRetries}`
        : `${run.startAttempt}–${run.endAttempt}`;
    const countSuffix = run.endAttempt === run.startAttempt + run.count - 1 ? "" : `, ${run.count}×`;
    return `${prefix} (attempts ${range}${countSuffix}): ${detail}`;
  }
  return `${prefix} (${run.count}×): ${detail}`;
}
