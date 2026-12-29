import { PaneReadResultSchema, type AgentInfo } from "./backend/protocol.js";
import type { MuxHarnessSession } from "./session.js";

/** Shortest time between two footer reads of a session that only waits for its background work. */
export const WAITING_FOOTER_READ_MS = 10_000;

const lastWaitingRead = new WeakMap<MuxHarnessSession, number>();

/**
 * Record the background shell and task counts the adapter reads from a visible screen the core already fetched
 * (the overlay check in `reconcileTerminalOverlay`, or `refreshBackgroundCountsWhileWaiting`).
 * `screenText === null` means that read failed. An unreadable or unrecognised screen records `null` (unknown),
 * never `0`. A no-op for adapters that cannot parse the counts, and for sessions that are not active.
 * Only the integers are kept: no screen text reaches state, logs or diagnostics.
 */
export function observeBackgroundShells(session: MuxHarnessSession, screenText: string | null): void {
  const { adapter, state } = session;
  if (!adapter.parseBackgroundShellCount || session.isAborted || state.outcome !== "active") return;
  const count = (parse: ((text: string) => number | null) | undefined): number | null => {
    if (!parse || screenText === null) return null;
    try {
      const parsed = parse.call(adapter, screenText);
      return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
    } catch {
      return null;
    }
  };
  const shells = count(adapter.parseBackgroundShellCount);
  const tasks = count(adapter.parseBackgroundTaskCount);
  if (state.backgroundShellCount === shells && state.backgroundTaskCount === tasks) return;
  state.backgroundShellCount = shells;
  state.backgroundTaskCount = tasks;
  session.onTerminalOverlayChanged();
}

/**
 * A backend can keep reporting `working` after the turn while background agents run, and the overlay check reads the
 * screen only when idle. Once the transcript says the turn has ended, read the footer here instead, at most every
 * `WAITING_FOOTER_READ_MS`. Display-only: never changes the status, the turn or the overlay state.
 */
export async function refreshBackgroundCountsWhileWaiting(
  session: MuxHarnessSession,
  agent: AgentInfo,
  generation: number,
): Promise<void> {
  const { state } = session;
  if (!session.adapter.parseBackgroundTaskCount || session.isAborted || state.outcome !== "active") return;
  if (agent.agent_status !== "working" || state.admitting || state.configuring) return;
  if (!state.snapshot || state.snapshot.unreadable || state.snapshot.turnState !== "idle") return;
  // A prompt from Paseo stays pending as long as the backend says working: wait until its own turn has ended.
  if (state.pending && state.snapshot.lastTurnEndId === (state.turnBaselineEndId ?? undefined)) return;
  const now = session.now();
  if (now - (lastWaitingRead.get(session) ?? Number.NEGATIVE_INFINITY) < WAITING_FOOTER_READ_MS) return;
  lastWaitingRead.set(session, now);
  let text: string | null = null;
  try {
    const parsed = PaneReadResultSchema.safeParse(
      await session.deps.request(
        "pane.read",
        { pane_id: agent.pane_id, source: "visible", strip_ansi: true },
        { signal: session.signal },
      ),
    );
    if (parsed.success) text = parsed.data.read.text;
  } catch {
    // A failed read is unknown, recorded as `null` below.
  }
  if (session.current(generation)) observeBackgroundShells(session, text);
}
