/**
 * How long a decision row may stay `pending` before the approval controller settles it itself. An adapter settles its
 * own rows well inside this (Claude hook: 15 s window); the bound only matters when the adapter's tracking is gone
 * (chat reopened, plugin reloaded, harness replaced), where no evidence will ever arrive and the row must not wait forever.
 */
export const PENDING_CONFIRMATION_MAX_MS = 30_000;

/** When the controller should consider a replayed `pending` row to have started waiting (never later than `now`). */
export function replayedPendingSince(sentAt: string, now: number): number {
  const sent = Date.parse(sentAt);
  const waited = Number.isFinite(sent) ? Math.max(0, now - sent) : PENDING_CONFIRMATION_MAX_MS;
  return now - Math.min(waited, PENDING_CONFIRMATION_MAX_MS);
}

/** Ids that waited past the bound, or every id when `force` (nothing can observe the harness any more). */
export function stalePendingIds(waiting: ReadonlyMap<string, number>, now: number, force: boolean): string[] {
  return [...waiting].filter(([, since]) => force || now - since >= PENDING_CONFIRMATION_MAX_MS).map(([id]) => id);
}
