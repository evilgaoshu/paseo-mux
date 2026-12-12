import { sessionRefOf } from "./binding.js";
import type { StateStamper } from "./activity.js";
import { type FinishedUnseenStore, livePaneIdentities } from "./finished-unseen.js";
import type { AdapterResolver } from "./harness/resolve.js";
import type { MuxNotifier } from "./notifications.js";
import { type ActiveBackendResolver, bothSucceeded } from "./rpc-backend.js";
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
  resolver,
  stamper,
  finishedUnseen,
  notifier,
  terminalIdToAgentId,
  isStopped,
}: {
  deps: ManagementDeps;
  now: () => number;
  backend: ActiveBackendResolver;
  resolver: AdapterResolver;
  stamper: StateStamper;
  finishedUnseen: FinishedUnseenStore;
  notifier: MuxNotifier;
  terminalIdToAgentId: ReadonlyMap<string, string>;
  isStopped: () => boolean;
}): StatePoller {
  /** One sample of the backend/tmux agent list for the state-change stamps. Never starts the backend; a failed sample changes nothing. */
  const sampleStates = async (): Promise<void> => {
    try {
      await finishedUnseen.load();
      const { backendMode, notificationsEnabled: notificationsSetting } = await deps.readSettings();
      const notificationsEnabled = notificationsSetting ?? true;
      const { listAgents, listPanes } = await backend.resolve(backendMode);
      const listedAt = now();
      // `pane.list` tells a pane `agent.list` left out (failed detection) from a closed one; without it nothing is pruned.
      const [{ agents, succeededBackends }, paneListing] = await Promise.all([listAgents(), listPanes().catch(() => null)]);
      const at = now();
      for (const agent of agents) {
        stamper.observe(agent.terminal_id, agent.agent_status, agent.state_change_seq, at);
        if (agent.agent) {
          const sessionRef = sessionRefOf(agent);
          const paseoAgentId = terminalIdToAgentId.get(agent.terminal_id) ?? null;
          const newlyFinishedUnseen = finishedUnseen.observePane({
            terminalId: agent.terminal_id,
            sessionRef,
            status: agent.agent_status,
            completionSeq: agent.completion_seq ?? null,
            paseoAgentId,
            plain: false,
            agentKind: agent.agent,
            stateChangeSeq: agent.state_change_seq,
            observedAt: listedAt,
          });
          notifier.observePane({
            terminalId: agent.terminal_id,
            paneId: agent.pane_id,
            sessionRef,
            status: agent.agent_status,
            agentKind: agent.agent,
            harness: resolver.select(agent.agent)?.label ?? agent.display_agent ?? null,
            title: agent.terminal_title_stripped ?? agent.title ?? agent.terminal_title ?? null,
            name: agent.name ?? null,
            cwd: agent.cwd ?? agent.foreground_cwd ?? null,
            paseoAgentId,
            plain: false,
            stateChangeSeq: agent.state_change_seq,
            observedAt: listedAt,
            newlyFinishedUnseen,
            notificationsEnabled,
          });
        }
      }
      stamper.retain(new Set(agents.map((agent) => agent.terminal_id)));
      if (paneListing) {
        const liveIdentities = livePaneIdentities(agents, paneListing.panes);
        const healthyBackends = bothSucceeded(succeededBackends, paneListing.succeededBackends);
        finishedUnseen.prune(liveIdentities, healthyBackends);
        notifier.prune(liveIdentities, healthyBackends);
      }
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
