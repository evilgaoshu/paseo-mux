import { displayTitle } from "../shared/labels.js";
import type { StatePollerMode } from "../shared/observability.js";
import { sessionRefOf } from "./binding.js";
import type { StateStamper } from "./activity.js";
import {
  formatHookStatusComparisonSummary,
  formatHookStatusResolutionSummary,
  sanitizeHookStatusComparison,
  sanitizeHookStatusResolution,
} from "./diagnostics.js";
import type { FinishedUnseenStore } from "./finished-unseen.js";
import { livePaneIdentities } from "./finished-unseen-identity.js";
import type { AdapterResolver } from "./harness/resolve.js";
import { createLogger, extractErrorCode } from "./log.js";
import type { MuxNotifier } from "./notifications.js";
import { type ActiveBackendResolver, bothSucceeded } from "./rpc-backend.js";
import type { ManagementDeps } from "./rpc-context.js";

const log = createLogger("poller");

/** How long the foreground state-polling loop stays active after the last `mux.overview` request. */
export const DEFAULT_STATE_POLL_LEASE_MS = 60_000;
/** How often the low-frequency background loop samples backends for notifications when no client is watching. */
export const DEFAULT_BACKGROUND_STATE_POLL_MS = 30_000;
/** Minimum interval between periodic `hookStatusComparison` summary logs emitted by `StatePoller`. */
export const DEFAULT_HOOK_STATUS_COMPARISON_LOG_INTERVAL_MS = 5 * 60 * 1000;

type PollMode = "none" | "foreground" | "background";

/** The lazily started, lease-bound loop that samples the backend to stamp agent status changes and drive notifications. */
export interface StatePoller {
  /**
   * Refreshes the overview polling lease; starts the foreground loop lazily when inactive (or upgrades from background)
   * and waits for a foreground sample so the overview has fresh, ungapped stamps. Downgrades to background (or stops)
   * automatically once no overview arrives for `statePollLeaseMs`.
   */
  ensure(): Promise<void>;
  /**
   * Acquires a connection-bound polling lease (e.g. for an active `mux.overview.subscribe` stream).
   * Keeps the foreground sampling loop alive indefinitely until released; releasing the last lease immediately stops
   * foreground polling, marks a stamp gap, and switches to background polling if eligible (unless an unexpired unary
   * `mux.overview` lease is still active).
   */
  acquireLease(): () => void;
  /**
   * Reconciles the low-frequency background notification sampler against current settings and foreground lease state.
   * Safe to call on startup and whenever settings change; out-of-order `readSettings()` calls are discarded via sequence guard.
   */
  syncBackground(options?: { baselineNow?: boolean }): Promise<void>;
  /** Whether the foreground polling loop is currently running (background polling counts as gapped for `StateStamper`). */
  isPolling(): boolean;
  /** Current public polling mode (`"foreground"`, `"background"`, or `"stopped"`). */
  mode(): StatePollerMode;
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
  terminalIdToChatTitle,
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
  terminalIdToChatTitle?: ReadonlyMap<string, string>;
  isStopped: () => boolean;
  onSampled?: () => void;
}): StatePoller {
  const statePollLeaseMs = Math.max(0, deps.statePollLeaseMs ?? DEFAULT_STATE_POLL_LEASE_MS);
  const rawBackgroundMs = deps.backgroundStatePollMs ?? DEFAULT_BACKGROUND_STATE_POLL_MS;
  const backgroundStatePollMs = Number.isFinite(rawBackgroundMs) ? Math.max(0, rawBackgroundMs) : DEFAULT_BACKGROUND_STATE_POLL_MS;
  const rawComparisonLogIntervalMs =
    deps.hookStatusComparisonLogIntervalMs ?? DEFAULT_HOOK_STATUS_COMPARISON_LOG_INTERVAL_MS;
  const comparisonLogIntervalMs = Number.isFinite(rawComparisonLogIntervalMs)
    ? Math.max(0, rawComparisonLogIntervalMs)
    : DEFAULT_HOOK_STATUS_COMPARISON_LOG_INTERVAL_MS;

  let localStopped = false;
  const stopController = new AbortController();
  const stopped = (): boolean => localStopped || isStopped();

  let pollMode: PollMode = "none";
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let lastOverviewAt: number | null = null;
  let activeLeases = 0;
  let lastSampleSignature: string | null = null;
  let lastComparisonLogAt: number | null = null;
  let lastComparisonLogSummary: string | null = null;
  let lastResolutionLogAt: number | null = null;
  let lastResolutionLogSummary: string | null = null;
  let inFlightSample: Promise<void> | null = null;
  let inFlightMode: "foreground" | "background" | null = null;
  let backgroundSyncSeq = 0;

  const maybeLogHookStatusComparison = (observedAt: number): void => {
    if (!deps.log || !deps.readHookStatusComparison || stopped()) return;
    let rawComparison;
    try {
      rawComparison = deps.readHookStatusComparison();
    } catch {
      return;
    }
    const sanitized = sanitizeHookStatusComparison(rawComparison);
    if (!sanitized) return;
    if ((sanitized.totalObservations ?? 0) === 0 && sanitized.transientSkew === 0) return;
    const summary = formatHookStatusComparisonSummary(sanitized);
    if (summary === lastComparisonLogSummary) return;
    if (
      lastComparisonLogAt !== null &&
      observedAt >= lastComparisonLogAt &&
      observedAt - lastComparisonLogAt < comparisonLogIntervalMs
    ) {
      return;
    }
    lastComparisonLogAt = observedAt;
    lastComparisonLogSummary = summary;
    try {
      deps.log(summary);
    } catch {
      // Never allow a logger failure to disrupt state sampling.
    }
  };

  const maybeLogHookStatusResolution = (observedAt: number): void => {
    if (!deps.log || !deps.readHookStatusResolution || stopped()) return;
    let rawResolution;
    try {
      rawResolution = deps.readHookStatusResolution();
    } catch {
      return;
    }
    const sanitized = sanitizeHookStatusResolution(rawResolution);
    if (!sanitized) return;
    const summary = formatHookStatusResolutionSummary(sanitized);
    if (summary === lastResolutionLogSummary) return;
    if (
      lastResolutionLogAt !== null &&
      observedAt >= lastResolutionLogAt &&
      observedAt - lastResolutionLogAt < comparisonLogIntervalMs
    ) {
      return;
    }
    lastResolutionLogAt = observedAt;
    lastResolutionLogSummary = summary;
    try {
      deps.log(summary);
    } catch {
      // Never allow a logger failure to disrupt state sampling.
    }
  };

  const canEverBackgroundPoll = (): boolean =>
    !stopped() &&
    Boolean(deps.statePollMs) &&
    Boolean(deps.notifications?.send) &&
    backgroundStatePollMs > 0;

  const toPublicMode = (m: PollMode): StatePollerMode => (m === "none" ? "stopped" : m);

  const setPollMode = (next: PollMode): void => {
    if (pollMode === next) return;
    const prevMode = toPublicMode(pollMode);
    pollMode = next;
    log.info("state_poller_mode", { mode: toPublicMode(next), prevMode, activeLeases });
  };

  const stopPollTimer = (): void => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    lastSampleSignature = null;
    setPollMode("none");
  };

  const isUnaryLeaseExpired = (): boolean =>
    lastOverviewAt === null || now() - lastOverviewAt >= statePollLeaseMs;
  const isPollLeaseExpired = (): boolean =>
    activeLeases === 0 && isUnaryLeaseExpired();
  const isForeground = (): boolean => pollMode === "foreground";
  const isBackground = (): boolean => pollMode === "background";

  /** One sample of the backend/tmux agent list for state-change stamps and notifications. Never starts the backend; a failed sample changes nothing. */
  const sampleStates = async (mode: "foreground" | "background"): Promise<void> => {
    try {
      const { backendMode, notificationsEnabled: notificationsSetting } = await deps.readSettings();
      const notificationsEnabled = notificationsSetting ?? true;
      if (stopped()) return;
      if (mode === "background") {
        if (!notificationsEnabled || !canEverBackgroundPoll()) {
          if (pollMode === "background") {
            stopPollTimer();
            notifier.reset();
          }
          return;
        }
        if (pollMode !== "background") return;
      }
      await finishedUnseen.load();
      if (stopped() || (mode === "background" && pollMode !== "background")) return;
      const { listAgents, listPanes } = await backend.resolve(backendMode);
      if (stopped() || (mode === "background" && pollMode !== "background")) return;
      const listedAt = now();
      const signal = stopController.signal;
      // `pane.list` tells a pane `agent.list` left out (failed detection) from a closed one; without it nothing is pruned.
      const [{ agents, succeededBackends }, paneListing] = await Promise.all([
        listAgents({ signal }),
        listPanes({ signal }).catch((err) => {
          if (stopped() || signal.aborted) return null;
          const errorCode = extractErrorCode(err);
          log.warn(
            "state_poll_failed",
            { phase: "list_panes", mode, errorCode },
            { key: `poll_failed:list_panes:${errorCode}` },
          );
          return null;
        }),
      ]);
      if (stopped() || (mode === "background" && pollMode !== "background")) return;
      const at = now();
      if (mode === "background") stamper.markGap();
      let anyNewlyFinishedUnseen = false;
      for (const agent of agents) {
        if (!agent.stale) {
          stamper.observe(agent.terminal_id, agent.agent_status, agent.state_change_seq, at);
        }
        if (agent.agent) {
          const sessionRef = sessionRefOf(agent);
          const paseoAgentId =
            terminalIdToAgentId.get(agent.terminal_id) ??
            deps.openSessions?.activeAgentIdForTerminal(agent.terminal_id) ??
            null;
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
            blockedOn: agent.blocked_on ?? null,
            agentKind: agent.agent,
            harness: resolver.select(agent.agent)?.label ?? agent.display_agent ?? null,
            title: displayTitle(agent, terminalIdToChatTitle?.get(agent.terminal_id)),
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
      if (mode === "background") stamper.markGap();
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
            displayTitle(agent, terminalIdToChatTitle?.get(agent.terminal_id)) ?? "",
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
      if (!stopped() && (changed || pruned > 0 || anyNewlyFinishedUnseen)) {
        try {
          onSampled?.();
        } catch (err) {
          // Never allow an observer hook error to disrupt state sampling.
          const errorCode = extractErrorCode(err);
          log.warn(
            "state_poll_failed",
            { phase: "on_sampled", mode, errorCode },
            { key: `poll_failed:on_sampled:${errorCode}` },
          );
        }
      }
      maybeLogHookStatusComparison(at);
      maybeLogHookStatusResolution(at);
    } catch (err) {
      if (stopped() || stopController.signal.aborted) return;
      // Backend is down or busy: keep the stamps and unseen state; a restart shows up on the next good sample.
      const errorCode = extractErrorCode(err);
      log.warn("state_poll_failed", { phase: "sample", mode, errorCode }, { key: `poll_failed:sample:${errorCode}` });
    }
  };

  const sampleOnce = async (mode: "foreground" | "background"): Promise<void> => {
    if (mode === "background") {
      if (inFlightSample) return;
    } else {
      while (inFlightSample) {
        if (inFlightMode === "foreground") {
          await inFlightSample;
          return;
        }
        await inFlightSample;
        if (stopped()) return;
      }
    }
    if (stopped()) return;
    if (mode === "background" && pollMode !== "background") return;
    inFlightMode = mode;
    const run = sampleStates(mode).finally(() => {
      if (inFlightSample === run) {
        inFlightSample = null;
        inFlightMode = null;
      }
    });
    inFlightSample = run;
    await run;
  };

  const startBackgroundTimer = (): void => {
    if (!canEverBackgroundPoll() || pollMode !== "none") return;
    setPollMode("background");
    pollTimer = setInterval(() => {
      if (stopped() || !canEverBackgroundPoll() || !isPollLeaseExpired()) {
        if (pollMode === "background") stopPollTimer();
        return;
      }
      void sampleOnce("background");
    }, backgroundStatePollMs);
    pollTimer.unref?.();
  };

  const syncBackground = async (options?: { baselineNow?: boolean }): Promise<void> => {
    const seq = ++backgroundSyncSeq;
    if (!canEverBackgroundPoll()) {
      if (pollMode === "background") stopPollTimer();
      return;
    }
    if (!isPollLeaseExpired() || isForeground()) return;
    let notificationsEnabled = true;
    try {
      const settings = await deps.readSettings();
      notificationsEnabled = settings.notificationsEnabled ?? true;
    } catch (err) {
      if (stopped()) return;
      const errorCode = extractErrorCode(err);
      log.warn(
        "state_poll_failed",
        { phase: "sync_settings", errorCode },
        { key: `poll_failed:sync_settings:${errorCode}` },
      );
      return;
    }
    if (seq !== backgroundSyncSeq || stopped()) return;
    if (!isPollLeaseExpired() || isForeground()) return;
    if (!notificationsEnabled) {
      if (isBackground()) stopPollTimer();
      notifier.reset();
      return;
    }
    const wasBackground = isBackground();
    if (!wasBackground) {
      startBackgroundTimer();
    }
    if (options?.baselineNow && !wasBackground) {
      await sampleOnce("background");
    }
  };

  const startForegroundTimer = (): void => {
    if (!deps.statePollMs || stopped() || pollMode === "foreground") return;
    backgroundSyncSeq += 1;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      lastSampleSignature = null;
    }
    setPollMode("foreground");
    pollTimer = setInterval(() => {
      if (stopped()) {
        stopPollTimer();
        return;
      }
      if (isPollLeaseExpired()) {
        stopPollTimer();
        // Nothing samples at foreground cadence until the next overview: a change seen later can't be timed exactly.
        stamper.markGap();
        void syncBackground({ baselineNow: false });
        return;
      }
      void sampleOnce("foreground");
    }, deps.statePollMs);
    pollTimer.unref?.();
  };

  const ensureStatePoll = async (): Promise<void> => {
    if (!deps.statePollMs || stopped()) return;
    lastOverviewAt = now();
    if (pollMode === "foreground") return;
    startForegroundTimer();
    await sampleOnce("foreground");
  };

  const acquireLease = (): (() => void) => {
    if (stopped()) return () => {};
    activeLeases += 1;
    startForegroundTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeLeases = Math.max(0, activeLeases - 1);
      if (activeLeases === 0 && pollMode === "foreground" && isUnaryLeaseExpired()) {
        stopPollTimer();
        stamper.markGap();
        void syncBackground({ baselineNow: false });
      }
    };
  };

  return {
    ensure: ensureStatePoll,
    acquireLease,
    syncBackground,
    isPolling: () => pollMode === "foreground",
    mode: () => toPublicMode(pollMode),
    stop: () => {
      localStopped = true;
      backgroundSyncSeq += 1;
      activeLeases = 0;
      stopPollTimer();
      stopController.abort();
    },
  };
}
