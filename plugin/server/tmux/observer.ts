import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "../backend/types.js";
import type { AgentInfo, PaneInfo } from "../backend/protocol.js";

export const DEFAULT_TMUX_POLL_MS = 1500;

export interface TmuxObserverSnapshot {
  panes: PaneInfo[];
  agents: AgentInfo[];
}

export interface TmuxObserverSource {
  /** Capture a point-in-time snapshot of all live tmux panes and detected agents. */
  snapshotState(options?: { signal?: AbortSignal }): Promise<TmuxObserverSnapshot>;
}

export interface TmuxObserverOptions {
  subscriptions?: readonly SubscriptionDescriptor[];
  signal?: AbortSignal;
  pollMs?: number;
}

interface PaneFingerprint {
  paneId: string;
  workspaceId: string;
  agent: string | null;
  status: string;
  sessionKey: string | null;
  title: string | null;
  cwd: string | null;
  revision: number;
}

function fingerprintOf(pane: PaneInfo, agent?: AgentInfo): PaneFingerprint {
  const session = agent?.agent_session ?? pane.agent_session;
  return {
    paneId: pane.pane_id,
    workspaceId: pane.workspace_id,
    agent: agent?.agent ?? pane.agent ?? null,
    status: agent?.agent_status ?? pane.agent_status,
    sessionKey: session ? `${session.kind}:${session.value}` : null,
    title: agent?.title ?? pane.title ?? null,
    cwd: agent?.cwd ?? pane.cwd ?? null,
    revision: agent?.revision ?? pane.revision,
  };
}

function matchesSubscription(
  event: SubscriptionEventEnvelope,
  subscriptions: readonly SubscriptionDescriptor[] | undefined,
): boolean {
  if (!subscriptions || subscriptions.length === 0) return true;
  if (event.event.startsWith("observer.")) return true;

  const data = (event.data && typeof event.data === "object" ? event.data : {}) as Record<string, unknown>;
  const paneObj = (data.pane && typeof data.pane === "object" ? data.pane : undefined) as
    | Record<string, unknown>
    | undefined;
  const eventPaneId = typeof data.pane_id === "string" ? data.pane_id : typeof paneObj?.pane_id === "string" ? paneObj.pane_id : undefined;
  const eventStatus = typeof data.agent_status === "string" ? data.agent_status : undefined;

  for (const sub of subscriptions) {
    if (sub.type !== event.event) continue;
    if (typeof sub.pane_id === "string" && eventPaneId && sub.pane_id !== eventPaneId) continue;
    if (typeof sub.agent_status === "string" && eventStatus && sub.agent_status !== eventStatus) continue;
    return true;
  }
  return false;
}

/**
 * Polling-based `BackendSubscription` observer for tmux panes and agents.
 * - Polls only while actively iterated; stops timers immediately on `close()`, abort, or loop exit.
 * - Emits `observer.connected`, `pane.agent_detected`, `pane.agent_status_changed`, `pane.updated`,
 *   and `observer.disconnected` on transient tmux errors.
 */
export function createTmuxObserver(
  source: TmuxObserverSource,
  options: TmuxObserverOptions = {},
): BackendSubscription {
  const pollMs = options.pollMs ?? DEFAULT_TMUX_POLL_MS;
  const subscriptions = options.subscriptions;
  const signal = options.signal;

  let closed = false;
  let sleepTimer: NodeJS.Timeout | undefined;
  let wakeSleep: (() => void) | undefined;
  let activePollController: AbortController | null = null;

  const close = () => {
    if (closed) return;
    closed = true;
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

          if (!connected) {
            connected = true;
            yield { event: "observer.connected", data: undefined };
            if (closed) return;
          }

          const agentsByPane = new Map(snap.agents.map((a) => [a.pane_id, a]));
          const current = new Map<string, PaneFingerprint>();
          const events: SubscriptionEventEnvelope[] = [];

          for (const pane of snap.panes) {
            const agent = agentsByPane.get(pane.pane_id);
            const fp = fingerprintOf(pane, agent);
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

            if (prev.status !== fp.status) {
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
              prev.agent !== fp.agent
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

          for (const event of events) {
            if (closed) return;
            if (matchesSubscription(event, subscriptions)) {
              yield event;
            }
          }
        } catch (error) {
          if (closed) return;
          if (connected) {
            connected = false;
            const reason = error instanceof Error ? error.message : String(error);
            yield { event: "observer.disconnected", data: reason ? { reason } : undefined };
          }
        } finally {
          if (activePollController === pollController) activePollController = null;
        }

        if (closed) return;
        await wait(pollMs);
      }
    } finally {
      close();
    }
  }

  const iterator = run();
  return { [Symbol.asyncIterator]: () => iterator, close };
}
