import type { MuxHarnessSession } from "./session.js";

/**
 * Record the background shell count the adapter reads from a visible screen the core already fetched
 * (the overlay check in `reconcileTerminalOverlay`); never reads the screen itself, so it adds no backend load.
 * `screenText === null` means that read failed. An unreadable or unrecognised screen records `null` (unknown),
 * never `0`. A no-op for adapters that cannot parse the count, and for sessions that are not active.
 * Only the integer is kept: no screen text reaches state, logs or diagnostics.
 */
export function observeBackgroundShells(session: MuxHarnessSession, screenText: string | null): void {
  const parse = session.adapter.parseBackgroundShellCount;
  if (!parse || session.isAborted || session.state.outcome !== "active") return;
  let count: number | null = null;
  if (screenText !== null) {
    try {
      const parsed = parse.call(session.adapter, screenText);
      count = typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    } catch {
      count = null;
    }
  }
  if (session.state.backgroundShellCount === count) return;
  session.state.backgroundShellCount = count;
  session.onTerminalOverlayChanged();
}
