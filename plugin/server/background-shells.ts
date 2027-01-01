import { PaneReadResultSchema, type AgentInfo } from "./backend/protocol.js";
import type { MuxHarnessSession } from "./session.js";

/** Shortest time between two footer reads of a session that only waits for its background work. */
export const WAITING_FOOTER_READ_MS = 10_000;

interface WaitingRead {
  /** When the last waiting read started, and the turn end it followed. */
  at: number;
  turnEndId: string | undefined;
  /** The one scheduled read. Once it has come due, the next read is that extra one. */
  timer?: NodeJS.Timeout;
  due?: boolean;
}

const waitingReads = new WeakMap<MuxHarnessSession, WaitingRead>();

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

/** Whether the chat only waits for its background work: the turn has ended though the backend still says `working`. */
function isWaiting(session: MuxHarnessSession, status: AgentInfo["agent_status"] | "unknown"): boolean {
  const { state } = session;
  if (!session.adapter.parseBackgroundTaskCount || session.isAborted || state.outcome !== "active") return false;
  if (status !== "working" || state.admitting || state.configuring) return false;
  if (!state.snapshot || state.snapshot.unreadable || state.snapshot.turnState !== "idle") return false;
  // A prompt from Paseo stays pending as long as the backend says working: wait until its own turn has ended.
  return !(state.pending && state.snapshot.lastTurnEndId === (state.turnBaselineEndId ?? undefined));
}

/** Reconcile, and so read the footer, once after `delayMs`. A read already scheduled stays the only one. */
function scheduleWaitingRead(session: MuxHarnessSession, read: WaitingRead, delayMs: number): void {
  if (read.timer) return;
  read.timer = setTimeout(() => {
    read.timer = undefined;
    if (!isWaiting(session, session.state.status)) return;
    read.due = true;
    void session.live.reconcile();
  }, delayMs);
  read.timer.unref?.();
}

/** Drop the scheduled footer read: the chat stops, its turn ends, its transcript is replaced, or a read runs now. */
export function clearWaitingReadTimer(session: MuxHarnessSession): void {
  const read = waitingReads.get(session);
  if (!read) return;
  clearTimeout(read.timer);
  read.timer = undefined;
  read.due = false;
}

/**
 * A backend can keep reporting `working` after the turn while background agents run, and the overlay check reads the
 * screen only when idle. Once the transcript says the turn has ended, read the footer here instead, at most every
 * `WAITING_FOOTER_READ_MS`. Display-only: never changes the status, the turn or the overlay state.
 *
 * Screen output alone raises no event, so a read can come before the footer was redrawn with nothing left to ask for
 * another. One read is therefore scheduled for when that time has passed: after a reconcile it refused, and after the
 * first read that follows a turn end. The latter happens once per turn end, so this does not become a poll.
 */
export async function refreshBackgroundCountsWhileWaiting(
  session: MuxHarnessSession,
  agent: AgentInfo,
  generation: number,
): Promise<void> {
  if (!isWaiting(session, agent.agent_status)) return;
  const now = session.now();
  const last = waitingReads.get(session);
  if (last && now - last.at < WAITING_FOOTER_READ_MS) {
    scheduleWaitingRead(session, last, last.at + WAITING_FOOTER_READ_MS - now);
    return;
  }
  const extra = last?.due === true;
  clearWaitingReadTimer(session);
  const read: WaitingRead = { at: now, turnEndId: session.state.snapshot?.lastTurnEndId };
  waitingReads.set(session, read);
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
    // A failed read is unknown: `text` stays `null`.
  }
  if (!session.current(generation)) return;
  // The extra read only catches up with a late redraw: when it fails, what the earlier read saw stands.
  if (text !== null || !extra) observeBackgroundShells(session, text);
  if (!last || last.turnEndId !== read.turnEndId) scheduleWaitingRead(session, read, WAITING_FOOTER_READ_MS);
}
