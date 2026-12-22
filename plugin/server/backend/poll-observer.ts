import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "./types.js";
import type { AgentInfo, PaneInfo } from "./protocol.js";
import { matchesSubscription } from "./observer-hub.js";

export const DEFAULT_POLL_MS = 1500;
/** Upper bound for adaptive idle backoff when panes stay unchanged and no agent is active. */
export const DEFAULT_MAX_POLL_MS = 6000;
/** Consecutive unchanged idle polls before doubling the observer wait interval. */
const IDLE_BACKOFF_STREAK = 4;

export interface PollObserverSnapshot {
  panes: PaneInfo[];
  agents: AgentInfo[];
  /**
   * Optional per-pane screen-overlay token (e.g. passive terminal panel open/closed state + sequence
   * from screen-polling backends such as tmux) so `createPollObserver` emits `pane.updated` on idle
   * panel open/close transitions without faking `"working"` or bumping `state_change_seq`.
   */
  paneOverlayTokens?: ReadonlyMap<string, string>;
}

export interface PollObserverSource {
  /** Capture a point-in-time snapshot of all live panes and detected agents. */
  snapshotState(options?: { signal?: AbortSignal }): Promise<PollObserverSnapshot>;
}

export interface PollObserverOptions {
  subscriptions?: readonly SubscriptionDescriptor[];
  signal?: AbortSignal;
  pollMs?: number;
  /** Upper bound (ms) for idle backoff; defaults to `DEFAULT_MAX_POLL_MS` (or `4 * pollMs` when `pollMs` is custom). */
  maxPollMs?: number;
  /**
   * Registers a listener fired on local activity (Paseo writing to the backend: prompts, keys, launches). The observer drops
   * idle backoff back to `pollMs` and shortens a backed-off sleep, so the reaction to our own input is never delayed
   * by the idle interval. Returns an unregister function.
   */
  onActivity?: (listener: () => void) => () => void;
}

interface PaneFingerprint {
  paneId: string;
  workspaceId: string;
  agent: string | null;
  status: string;
  /** The agent's status counters: they also move when a full turn ran between two polls (status unchanged). */
  statusSeq: string;
  sessionKey: string | null;
  title: string | null;
  cwd: string | null;
  overlayToken: string | null;
  revision: number;
}

function fingerprintOf(pane: PaneInfo, agent?: AgentInfo, overlayToken: string | null = null): PaneFingerprint {
  const session = agent?.agent_session ?? pane.agent_session;
  return {
    paneId: pane.pane_id,
    workspaceId: pane.workspace_id,
    agent: agent?.agent ?? pane.agent ?? null,
    status: agent?.agent_status ?? pane.agent_status,
    statusSeq: `${agent?.state_change_seq ?? ""}:${agent?.completion_seq ?? ""}`,
    sessionKey: session ? `${session.kind}:${session.value}` : null,
    title: agent?.title ?? pane.title ?? null,
    cwd: agent?.cwd ?? pane.cwd ?? null,
    overlayToken,
    revision: agent?.revision ?? pane.revision,
  };
}

/**
 * Polling-based `BackendSubscription` observer for backends without push events (tmux, Rex).
 * - Polls only while actively iterated; stops timers immediately on `close()`, abort, or loop exit.
 * - Emits `observer.connected`, `pane.agent_detected`, `pane.agent_status_changed`, `pane.updated`,
 *   and `observer.disconnected` on transient backend errors.
 */
export function createPollObserver(
  source: PollObserverSource,
  options: PollObserverOptions = {},
): BackendSubscription {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const maxPollMs = Math.max(
    pollMs,
    options.maxPollMs ?? (options.pollMs !== undefined ? pollMs * 4 : DEFAULT_MAX_POLL_MS),
  );
  const subscriptions = options.subscriptions;
  const signal = options.signal;

  let closed = false;
  let sleepTimer: NodeJS.Timeout | undefined;
  let sleepDeadline = 0;
  let wakeSleep: (() => void) | undefined;
  let activePollController: AbortController | null = null;
  let unchangedStreak = 0;
  let currentPollMs = pollMs;

  const resetBackoff = () => {
    unchangedStreak = 0;
    currentPollMs = pollMs;
  };

  const onActivity = () => {
    if (closed) return;
    resetBackoff();
    // A sleep armed with a backed-off interval is cut down to at most `pollMs` from now.
    const done = wakeSleep;
    if (!sleepTimer || !done || sleepDeadline - Date.now() <= pollMs) return;
    clearTimeout(sleepTimer);
    sleepDeadline = Date.now() + pollMs;
    sleepTimer = setTimeout(done, pollMs);
    sleepTimer.unref?.();
  };
  const unregisterActivity = options.onActivity?.(onActivity);

  const close = () => {
    if (closed) return;
    closed = true;
    unregisterActivity?.();
    signal?.removeEventListener("abort", close);
    activePollController?.abort();
    activePollController = null;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    wakeSleep?.();
    wakeSleep = undefined;
  };

  if (signal) {
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
  }

  function wait(ms: number): Promise<void> {
    if (closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        if (sleepTimer) {
          clearTimeout(sleepTimer);
          sleepTimer = undefined;
        }
        wakeSleep = undefined;
        resolve();
      };
      wakeSleep = done;
      sleepDeadline = Date.now() + ms;
      sleepTimer = setTimeout(done, ms);
      sleepTimer.unref?.();
    });
  }

  async function* run(): AsyncGenerator<SubscriptionEventEnvelope> {
    let connected = false;
    let previous = new Map<string, PaneFingerprint>();

    try {
      while (!closed) {
        const pollController = new AbortController();
        activePollController = pollController;
        try {
          const snap = await source.snapshotState({ signal: pollController.signal });
          if (closed) return;

          const wasConnected = connected;
          if (!connected) {
            connected = true;
            resetBackoff();
            yield { event: "observer.connected", data: undefined };
            if (closed) return;
          }

          const agentsByPane = new Map(snap.agents.map((a) => [a.pane_id, a]));
          const current = new Map<string, PaneFingerprint>();
          const events: SubscriptionEventEnvelope[] = [];

          for (const pane of snap.panes) {
            const agent = agentsByPane.get(pane.pane_id);
            const overlayToken = snap.paneOverlayTokens?.get(pane.pane_id) ?? null;
            const fp = fingerprintOf(pane, agent, overlayToken);
            current.set(pane.pane_id, fp);
            const prev = previous.get(pane.pane_id);

            if (!prev) {
              if (fp.agent) {
                events.push({
                  event: "pane.agent_detected",
                  data: {
                    type: "pane_agent_detected",
                    pane_id: pane.pane_id,
                    workspace_id: pane.workspace_id,
                    agent: fp.agent,
                    released: false,
                    final_status: fp.status,
                  },
                });
              }
              continue;
            }

            if (prev.agent !== fp.agent) {
              events.push({
                event: "pane.agent_detected",
                data: {
                  type: "pane_agent_detected",
                  pane_id: pane.pane_id,
                  workspace_id: pane.workspace_id,
                  agent: fp.agent,
                  released: fp.agent === null,
                  final_status: fp.status,
                },
              });
            }

            if (prev.status !== fp.status || prev.statusSeq !== fp.statusSeq) {
              events.push({
                event: "pane.agent_status_changed",
                data: {
                  pane_id: pane.pane_id,
                  workspace_id: pane.workspace_id,
                  agent_status: fp.status,
                  agent: fp.agent,
                  title: fp.title,
                  display_agent: agent?.display_agent ?? pane.display_agent ?? fp.agent,
                  state_labels: agent?.state_labels ?? pane.state_labels ?? {},
                },
              });
            }

            if (
              prev.sessionKey !== fp.sessionKey ||
              prev.title !== fp.title ||
              prev.cwd !== fp.cwd ||
              prev.agent !== fp.agent ||
              prev.overlayToken !== fp.overlayToken
            ) {
              events.push({
                event: "pane.updated",
                data: { type: "pane_updated", pane },
              });
            }
          }

          // Emit released detection events for closed/disappeared agent panes.
          for (const [paneId, prev] of previous) {
            if (!current.has(paneId) && prev.agent) {
              events.push({
                event: "pane.agent_detected",
                data: {
                  type: "pane_agent_detected",
                  pane_id: paneId,
                  workspace_id: prev.workspaceId,
                  agent: null,
                  released: true,
                  final_status: "unknown",
                },
              });
            }
          }

          previous = current;

          const hasActiveAgent =
            snap.agents.some((a) => a.agent_status === "working" || a.agent_status === "blocked" || a.launch_pending) ||
            snap.panes.some((p) => p.agent_status === "working" || p.agent_status === "blocked");
          if (!wasConnected || events.length > 0 || hasActiveAgent) {
            resetBackoff();
          } else {
            unchangedStreak++;
            if (unchangedStreak >= IDLE_BACKOFF_STREAK) {
              currentPollMs = Math.min(maxPollMs, currentPollMs * 2);
            }
          }

          for (const event of events) {
            if (closed) return;
            if (matchesSubscription(event, subscriptions)) {
              yield event;
            }
          }
        } catch (error) {
          if (closed) return;
          resetBackoff();
          if (connected) {
            connected = false;
            const reason = error instanceof Error ? error.message : String(error);
            yield { event: "observer.disconnected", data: reason ? { reason } : undefined };
          }
        } finally {
          if (activePollController === pollController) activePollController = null;
        }

        if (closed) return;
        await wait(currentPollMs);
      }
    } finally {
      close();
    }
  }

  const iterator = run();
  return { [Symbol.asyncIterator]: () => iterator, close };
}
