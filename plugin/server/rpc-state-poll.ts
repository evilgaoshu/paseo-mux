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
  /**
   * Acquires a connection-bound polling lease (e.g. for an active `mux.overview.subscribe` stream).
   * Keeps the sampling loop alive indefinitely until released; releasing the last lease immediately stops
   * the loop and marks a stamp gap unless an unexpired unary `mux.overview` lease is still active.
   */
  acquireLease(): () => void;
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
  onSampled,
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
  onSampled?: () => void;
}): StatePoller {
  let lastSampleSignature: string | null = null;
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
      let anyNewlyFinishedUnseen = false;
      for (const agent of agents) {
        if (!agent.stale) {
          stamper.observe(agent.terminal_id, agent.agent_status, agent.state_change_seq, at);
        }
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
            ...(agent.stale ? { stale: true } : {}),
          });
          if (newlyFinishedUnseen) anyNewlyFinishedUnseen = true;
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
            ...(agent.stale ? { stale: true } : {}),
          });
        }
      }
      stamper.retain(new Set(agents.map((agent) => agent.terminal_id)));
      let pruned = 0;
      if (paneListing) {
        const liveIdentities = livePaneIdentities(agents, paneListing.panes);
        const healthyBackends = bothSucceeded(succeededBackends, paneListing.succeededBackends);
        pruned = finishedUnseen.prune(liveIdentities, healthyBackends);
        notifier.prune(liveIdentities, healthyBackends);
      }
      const agentSig = agents
        .map((agent) => {
          const ref = sessionRefOf(agent);
          return [
            agent.terminal_id,
            agent.pane_id,
            agent.agent ?? "",
            agent.agent_status,
            agent.state_change_seq,
            agent.completion_seq ?? "",
            ref ? `${ref.kind}:${ref.value}` : "",
            agent.terminal_title_stripped ?? agent.title ?? agent.terminal_title ?? "",
            agent.cwd ?? agent.foreground_cwd ?? "",
          ].join("\0");
        })
        .sort()
        .join("\n");
      const paneSig = paneListing
        ? paneListing.panes
          .map((pane) => [pane.terminal_id, pane.pane_id, pane.tab_id, pane.workspace_id, pane.label ?? "", pane.number ?? ""].join("\0"))
          .sort()
          .join("\n")
        : "no-panes";
      const signature = `${agentSig}\u0001${paneSig}`;
      const changed = lastSampleSignature !== null && signature !== lastSampleSignature;
      lastSampleSignature = signature;
      if (!isStopped() && (changed || pruned > 0 || anyNewlyFinishedUnseen)) {
        try {
          onSampled?.();
        } catch {
          // Never allow an observer hook error to disrupt state sampling.
        }
      }
    } catch {
      // Backend is down or busy: keep the stamps and unseen state; a restart shows up on the next good sample.
    }
  };
  const statePollLeaseMs = Math.max(0, deps.statePollLeaseMs ?? DEFAULT_STATE_POLL_LEASE_MS);
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let lastOverviewAt: number | null = null;
  let activeLeases = 0;
  let sampling = false;
  const stopStatePoll = (): void => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    lastSampleSignature = null;
  };
  const isUnaryLeaseExpired = (): boolean =>
    lastOverviewAt === null || now() - lastOverviewAt >= statePollLeaseMs;
  const isPollLeaseExpired = (): boolean =>
    activeLeases === 0 && isUnaryLeaseExpired();
  const sampleOnce = async (): Promise<void> => {
    if (sampling) return;
    sampling = true;
    try { await sampleStates(); } finally { sampling = false; }
  };
  const startPollTimer = (): void => {
    if (!deps.statePollMs || isStopped() || pollTimer) return;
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
  };
  const ensureStatePoll = async (): Promise<void> => {
    if (!deps.statePollMs || isStopped()) return;
    lastOverviewAt = now();
    if (pollTimer) return;
    startPollTimer();
    await sampleOnce();
  };
  const acquireLease = (): (() => void) => {
    if (isStopped()) return () => {};
    activeLeases += 1;
    startPollTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeLeases = Math.max(0, activeLeases - 1);
      if (activeLeases === 0 && pollTimer && isUnaryLeaseExpired()) {
        stopStatePoll();
        stamper.markGap();
      }
    };
  };
  return {
    ensure: ensureStatePoll,
    acquireLease,
    isPolling: () => Boolean(pollTimer),
    stop: () => {
      activeLeases = 0;
      stopStatePoll();
    },
  };
}
