import { sessionRefOf } from "./binding.js";
import type { StateStamper } from "./activity.js";
import type { FinishedUnseenStore } from "./finished-unseen.js";
import type { ActiveBackendResolver } from "./rpc-backend.js";
import type { ManagementDeps } from "./rpc-context.js";

/** How long the background state-polling loop stays active after the last `mux.overview` request. */
export const DEFAULT_STATE_POLL_LEASE_MS = 60_000;

/** The lazily started, lease-bound loop that samples the backend to stamp agent status changes. */
export interface StatePoller {
  /**
   * Refreshes the overview polling lease; starts the loop lazily when inactive and waits for its first sample
   * so the overview already has first-sight stamps. Stops automatically once no overview arrives for `statePollLeaseMs`.
   */
  ensure(): Promise<void>;
  /** Whether the loop is currently running. */
  isPolling(): boolean;
  stop(): void;
}

export function createStatePoller({
  deps,
  now,
  backend,
  stamper,
  finishedUnseen,
  terminalIdToAgentId,
  isStopped,
}: {
  deps: ManagementDeps;
  now: () => number;
  backend: ActiveBackendResolver;
  stamper: StateStamper;
  finishedUnseen: FinishedUnseenStore;
  terminalIdToAgentId: ReadonlyMap<string, string>;
  isStopped: () => boolean;
}): StatePoller {
  /** One sample of the backend/tmux agent list for the state-change stamps. Never starts the backend; a failed sample changes nothing. */
  const sampleStates = async (): Promise<void> => {
    try {
      await finishedUnseen.load();
      const { backendMode } = await deps.readSettings();
      const { listAgents } = await backend.resolve(backendMode);
      const { agents, succeededBackends } = await listAgents();
      const at = now();
      for (const agent of agents) {
        stamper.observe(agent.terminal_id, agent.agent_status, agent.state_change_seq, at);
        if (agent.agent) {
          finishedUnseen.observePane({
            terminalId: agent.terminal_id,
            sessionRef: sessionRefOf(agent),
            status: agent.agent_status,
            completionSeq: agent.completion_seq ?? null,
            paseoAgentId: terminalIdToAgentId.get(agent.terminal_id) ?? null,
            plain: false,
          });
        }
      }
      stamper.retain(new Set(agents.map((agent) => agent.terminal_id)));
      finishedUnseen.prune(
        agents.map((agent) => ({
          terminalId: agent.terminal_id,
          sessionRef: sessionRefOf(agent),
          plain: !agent.agent,
        })),
        succeededBackends,
      );
    } catch {
      // Backend is down or busy: keep the stamps and unseen state; a restart shows up on the next good sample.
    }
  };
  const statePollLeaseMs = Math.max(0, deps.statePollLeaseMs ?? DEFAULT_STATE_POLL_LEASE_MS);
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let lastOverviewAt: number | null = null;
  let sampling = false;
  const stopStatePoll = (): void => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
  };
  const isPollLeaseExpired = (): boolean =>
    lastOverviewAt !== null && now() - lastOverviewAt >= statePollLeaseMs;
  const sampleOnce = async (): Promise<void> => {
    if (sampling) return;
    sampling = true;
    try { await sampleStates(); } finally { sampling = false; }
  };
  const ensureStatePoll = async (): Promise<void> => {
    if (!deps.statePollMs || isStopped()) return;
    lastOverviewAt = now();
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (isStopped() || isPollLeaseExpired()) {
        stopStatePoll();
        // Nothing samples until the next overview: a change seen then can't be timed exactly.
        stamper.markGap();
        return;
      }
      void sampleOnce();
    }, deps.statePollMs);
    pollTimer.unref?.();
    await sampleOnce();
  };
  return {
    ensure: ensureStatePoll,
    isPolling: () => Boolean(pollTimer),
    stop: stopStatePoll,
  };
}
