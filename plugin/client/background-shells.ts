/**
 * INTERIM UI until Paseo exposes background work to plugin providers (its native `BackgroundWorkTrack` pill and
 * `agent.background_work.*` items have no provider event yet). Everything the client does with the background shell
 * count lives here; once upstream lands, delete this file and its three call sites: the Terminal pill label
 * (`client/home.tsx`), the Details line (`client/row.ts`) and the metadata parse (`client/home.tsx`).
 */

/** `1 shell` / `2 shells`: the wording Claude Code itself uses in its composer footer. */
export function backgroundShellText(count: number): string {
  return `${count} ${count === 1 ? "shell" : "shells"}`;
}

/** A mirrored `metadata.mux.backgroundShellCount` as a non-negative integer, or `null` (absent, unknown or malformed). */
export function parseBackgroundShellCount(raw: unknown): number | null {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

/** The composer pill label with the count appended when at least one shell runs; unchanged for null (unknown) or 0. */
export function withBackgroundShells(label: string, count: number | null): string {
  return count !== null && count > 0 ? `${label} · ${backgroundShellText(count)}` : label;
}

/** The read-only Details line for the count, or `null` when none runs or the count is unknown. */
export function backgroundShellDetailLine(count: number | undefined): { label: string; value: string } | null {
  return count !== undefined && count > 0
    ? { label: "Background shells", value: `${backgroundShellText(count)} (from the terminal footer)` }
    : null;
}
