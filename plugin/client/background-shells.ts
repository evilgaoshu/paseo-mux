/**
 * INTERIM UI until Paseo exposes background work to plugin providers (its native `BackgroundWorkTrack` pill and
 * `agent.background_work.*` items have no provider event yet). Everything the client does with the background shell
 * counts lives here; once upstream lands, delete this file and its call sites: the Terminal pill label
 * (`client/home.tsx`), the row and Details text (`client/row.ts`, `client/helpers.ts`) and the metadata parse
 * (`client/binding-meta.ts`).
 */

/** What the terminal footer says is running; at most one of the two is above 0. Absent and `null` mean unknown. */
export interface BackgroundCounts {
  readonly backgroundShellCount?: number | null;
  readonly backgroundTaskCount?: number | null;
}

/** `1 shell` / `2 shells`: the wording Claude Code itself uses in its composer footer. */
export function backgroundShellText(count: number): string {
  return `${count} ${count === 1 ? "shell" : "shells"}`;
}

/** A mirrored `metadata.mux.backgroundShellCount` or `backgroundTaskCount` as a non-negative integer, or `null` (absent, unknown or malformed). */
export function parseBackgroundCount(raw: unknown): number | null {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

/** `2 shells`, or `4 background tasks` when the footer names only a total; `null` when none runs or it is unknown. */
export function backgroundText(counts: BackgroundCounts): string | null {
  const tasks = counts.backgroundTaskCount ?? 0;
  if (tasks > 0) return `${tasks} background ${tasks === 1 ? "task" : "tasks"}`;
  const shells = counts.backgroundShellCount ?? 0;
  return shells > 0 ? backgroundShellText(shells) : null;
}

/** `backgroundText` for an agent whose own turn is over: its row says Idle or Finished while this still runs. */
export function rowBackgroundText(agent: BackgroundCounts & { readonly plain?: boolean; readonly status: string }): string | null {
  return !agent.plain && (agent.status === "idle" || agent.status === "done") ? backgroundText(agent) : null;
}

/** The composer pill label with the count appended when something runs; unchanged for unknown or 0. */
export function withBackgroundWork(label: string, counts: BackgroundCounts): string {
  const text = backgroundText(counts);
  return text ? `${label} · ${text}` : label;
}

/** The read-only Details line, or `null` when nothing runs or the counts are unknown. */
export function backgroundDetailLine(counts: BackgroundCounts): { label: string; value: string } | null {
  const text = backgroundText(counts);
  if (!text) return null;
  return {
    label: (counts.backgroundTaskCount ?? 0) > 0 ? "Background tasks" : "Background shells",
    value: `${text} (from the terminal footer)`,
  };
}
