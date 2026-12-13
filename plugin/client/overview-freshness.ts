import type { OverviewSubscriptionStatus } from "./overview-subscription.js";

/** Anti-flicker grace window (ms) before a reconnect episode surfaces as stale/reconnecting. */
export const RECONNECT_GRACE_MS = 1_500;

/** Default minimum interval (ms) between host-recovery syncs on the same host. */
export const HOST_RECOVERY_MIN_INTERVAL_MS = 2_000;
/** Default sliding window (ms) for capping host-recovery syncs during rapid flapping. */
export const HOST_RECOVERY_WINDOW_MS = 60_000;
/** Default maximum number of host-recovery syncs allowed per sliding window on one host. */
export const HOST_RECOVERY_MAX_PER_WINDOW = 5;

export const RECONNECTING_STALE_REASON =
  "Reconnecting — wait for fresh data before restarting or closing this pane.";
export const STALE_ERROR_REASON =
  "Overview may be stale — refresh before restarting or closing this pane.";

export type CurrentHostStatus = "idle" | "connecting" | "online" | "offline" | "error" | null;

export interface HostStatusSummary {
  readonly serverId?: string | null;
  readonly status?: unknown;
}

const VALID_HOST_STATUSES = new Set(["idle", "connecting", "online", "offline", "error"]);

/**
 * Resolves the connection status of `hostId` from Paseo's `useHosts()` list.
 * Returns `null` when `hosts` is missing/empty, `hostId` is null/empty, or no host matches,
 * so older Paseo hosts without `useHosts` preserve existing behavior.
 */
export function resolveCurrentHostStatus(
  hosts: readonly HostStatusSummary[] | null | undefined,
  hostId: string | null | undefined,
): CurrentHostStatus {
  if (!hostId || !Array.isArray(hosts) || hosts.length === 0) return null;
  const match = hosts.find((host) => host && host.serverId === hostId);
  if (!match || typeof match.status !== "string" || !VALID_HOST_STATUSES.has(match.status)) {
    return null;
  }
  return match.status as Exclude<CurrentHostStatus, null>;
}

export interface ReconnectConditionInput {
  readonly hasData: boolean;
  readonly hostStatus: CurrentHostStatus;
  readonly subscriptionStatus: OverviewSubscriptionStatus;
  readonly subscriptionTransientFallback: boolean;
}

/**
 * True when cached overview data is currently behind a host disconnect/reconnect or a transient
 * overview-subscription drop waiting to retry. Never true before the first snapshot loads (`!hasData`)
 * and never true for a permanently unsupported older daemon (`fallback` with `subscriptionTransientFallback: false`).
 */
export function isReconnectConditionActive(input: ReconnectConditionInput): boolean {
  if (!input.hasData) return false;
  if (input.hostStatus !== null && input.hostStatus !== "online") return true;
  if (input.subscriptionStatus === "connecting") return true;
  if (input.subscriptionStatus === "fallback" && input.subscriptionTransientFallback) return true;
  return false;
}

export interface ReconnectEpisode {
  readonly sinceMs: number;
  readonly baselineUpdatedAt: number;
  readonly baselineUpdateCount?: number;
}

export interface NextReconnectEpisodeInput extends ReconnectConditionInput {
  readonly nowMs: number;
  readonly lastUpdatedAt: number;
  readonly dataUpdateCount?: number;
  readonly queryError?: unknown;
}

/**
 * Pure state transition for a reconnect episode:
 * - Clears when `!hasData`.
 * - Starts a new episode (recording `sinceMs` and snapshot baselines) when a reconnect condition activates,
 *   and preserves the existing episode unchanged while the condition remains active.
 * - Once the reconnect condition clears, keeps the episode active until a fresh snapshot actually arrives
 *   (`lastUpdatedAt > baselineUpdatedAt` or `dataUpdateCount > baselineUpdateCount`) with no `queryError`.
 */
export function nextReconnectEpisode(
  prev: ReconnectEpisode | null,
  input: NextReconnectEpisodeInput,
): ReconnectEpisode | null {
  if (!input.hasData) return null;
  const hostDisconnected = input.hostStatus !== null && input.hostStatus !== "online";
  const subConnecting = input.subscriptionStatus === "connecting";
  const subTransientFallback = input.subscriptionStatus === "fallback" && input.subscriptionTransientFallback;

  const updatedAtAdvanced = prev !== null && input.lastUpdatedAt > prev.baselineUpdatedAt;
  const countAdvanced =
    prev !== null &&
    input.dataUpdateCount !== undefined &&
    prev.baselineUpdateCount !== undefined &&
    input.dataUpdateCount > prev.baselineUpdateCount;
  const freshSnapshotArrived = (updatedAtAdvanced || countAdvanced) && !input.queryError;

  // Hard disconnect/connecting conditions keep the episode active until they clear AND a fresh snapshot arrives.
  if (hostDisconnected || subConnecting) {
    if (prev !== null) return prev;
    return {
      sinceMs: input.nowMs,
      baselineUpdatedAt: input.lastUpdatedAt,
      ...(input.dataUpdateCount !== undefined ? { baselineUpdateCount: input.dataUpdateCount } : {}),
    };
  }

  // Transient subscription fallback while host is online/unknown: stale until unary polling lands a fresh snapshot.
  if (subTransientFallback) {
    if (prev !== null) {
      return freshSnapshotArrived ? null : prev;
    }
    if (input.queryError) {
      return {
        sinceMs: input.nowMs,
        baselineUpdatedAt: input.lastUpdatedAt,
        ...(input.dataUpdateCount !== undefined ? { baselineUpdateCount: input.dataUpdateCount } : {}),
      };
    }
    return {
      sinceMs: input.nowMs,
      baselineUpdatedAt: input.lastUpdatedAt,
      ...(input.dataUpdateCount !== undefined ? { baselineUpdateCount: input.dataUpdateCount } : {}),
    };
  }

  if (prev === null) return null;
  return freshSnapshotArrived ? null : prev;
}

export type OverviewFreshnessKind = "loading" | "fresh" | "reconnecting" | "stale-error";

export interface OverviewFreshness {
  readonly kind: OverviewFreshnessKind;
  readonly stale: boolean;
  readonly reconnecting: boolean;
  readonly reason: string | null;
  readonly graceRemainingMs: number | null;
}

export interface ClassifyOverviewFreshnessInput {
  readonly hasData: boolean;
  readonly lastUpdatedAt: number;
  readonly queryError?: unknown;
  readonly episode: ReconnectEpisode | null;
  readonly nowMs: number;
  readonly graceMs?: number;
}

/**
 * Classifies the overview's freshness for UI status and destructive-action gating.
 * Brief reconnects shorter than `graceMs` stay `"fresh"` (zero flicker) unless a `queryError` is already present.
 */
export function classifyOverviewFreshness(input: ClassifyOverviewFreshnessInput): OverviewFreshness {
  const graceMs = input.graceMs ?? RECONNECT_GRACE_MS;
  if (!input.hasData) {
    return {
      kind: "loading",
      stale: false,
      reconnecting: false,
      reason: null,
      graceRemainingMs: null,
    };
  }
  if (input.episode !== null) {
    const elapsed = Math.max(0, input.nowMs - input.episode.sinceMs);
    if (elapsed >= graceMs) {
      return {
        kind: "reconnecting",
        stale: true,
        reconnecting: true,
        reason: RECONNECTING_STALE_REASON,
        graceRemainingMs: null,
      };
    }
    const graceRemainingMs = graceMs - elapsed;
    if (input.queryError) {
      return {
        kind: "stale-error",
        stale: true,
        reconnecting: false,
        reason: STALE_ERROR_REASON,
        graceRemainingMs,
      };
    }
    return {
      kind: "fresh",
      stale: false,
      reconnecting: false,
      reason: null,
      graceRemainingMs,
    };
  }
  if (input.queryError) {
    return {
      kind: "stale-error",
      stale: true,
      reconnecting: false,
      reason: STALE_ERROR_REASON,
      graceRemainingMs: null,
    };
  }
  return {
    kind: "fresh",
    stale: false,
    reconnecting: false,
    reason: null,
    graceRemainingMs: null,
  };
}

export interface HostRecoveryCoordinatorOptions {
  readonly minIntervalMs?: number;
  readonly windowMs?: number;
  readonly maxPerWindow?: number;
}

export type HostRecoveryDecision =
  | { readonly action: "none" }
  | { readonly action: "sync" }
  | { readonly action: "defer"; readonly deferMs: number }
  | { readonly action: "drop" };

interface HostRecoveryRecord {
  lastStatus: CurrentHostStatus;
  triggerTimestamps: number[];
  deferredPending: boolean;
}

export interface HostRecoveryCoordinator {
  observe(
    hostId: string | null | undefined,
    status: CurrentHostStatus,
    activePolling: boolean,
    nowMs?: number,
  ): HostRecoveryDecision;
  consumeDeferred(
    hostId: string | null | undefined,
    status: CurrentHostStatus,
    activePolling: boolean,
    nowMs?: number,
  ): HostRecoveryDecision;
  cancelDeferred(hostId: string | null | undefined): void;
  reset(): void;
}

const DEFAULT_HOST_KEY = "__default__";

function hostKeyOf(hostId: string | null | undefined): string {
  return hostId && hostId.length > 0 ? hostId : DEFAULT_HOST_KEY;
}

/**
 * Pure per-host coordinator deduplicating and rate-limiting `non-online -> online` recovery syncs across
 * all mounted `useOverview()` consumers (`MuxSidebarItem`, `MuxWorkspaceRowBadge`, `MuxOverviewScreen`).
 */
export function createHostRecoveryCoordinator(
  options: HostRecoveryCoordinatorOptions = {},
): HostRecoveryCoordinator {
  const minIntervalMs = options.minIntervalMs ?? HOST_RECOVERY_MIN_INTERVAL_MS;
  const windowMs = options.windowMs ?? HOST_RECOVERY_WINDOW_MS;
  const maxPerWindow = options.maxPerWindow ?? HOST_RECOVERY_MAX_PER_WINDOW;
  const records = new Map<string, HostRecoveryRecord>();

  const getOrCreate = (key: string): HostRecoveryRecord => {
    let record = records.get(key);
    if (!record) {
      record = { lastStatus: null, triggerTimestamps: [], deferredPending: false };
      records.set(key, record);
    }
    return record;
  };

  const evaluateRateLimit = (record: HostRecoveryRecord, nowMs: number): HostRecoveryDecision => {
    const cutoff = nowMs - windowMs;
    record.triggerTimestamps = record.triggerTimestamps.filter((ts) => ts > cutoff);
    if (record.triggerTimestamps.length >= maxPerWindow) {
      return { action: "drop" };
    }
    const lastTrigger = record.triggerTimestamps[record.triggerTimestamps.length - 1];
    if (lastTrigger !== undefined) {
      const elapsed = nowMs - lastTrigger;
      if (elapsed < minIntervalMs) {
        if (record.deferredPending) {
          return { action: "drop" };
        }
        record.deferredPending = true;
        return { action: "defer", deferMs: Math.max(0, minIntervalMs - elapsed) };
      }
    }
    record.deferredPending = false;
    record.triggerTimestamps.push(nowMs);
    return { action: "sync" };
  };

  return {
    observe(hostId, status, activePolling, nowMs = Date.now()) {
      if (status === null) return { action: "none" };
      const key = hostKeyOf(hostId);
      const record = getOrCreate(key);
      const prevStatus = record.lastStatus;
      record.lastStatus = status;

      // Initial mount or staying in the same state never triggers recovery.
      if (prevStatus === null || prevStatus === status) {
        return { action: "none" };
      }
      // Only `non-online -> online` triggers recovery; stay quiet while backgrounded/unattended.
      if (status !== "online" || !activePolling) {
        return { action: "none" };
      }
      return evaluateRateLimit(record, nowMs);
    },

    consumeDeferred(hostId, status, activePolling, nowMs = Date.now()) {
      const key = hostKeyOf(hostId);
      const record = records.get(key);
      if (!record) return { action: "drop" };
      record.deferredPending = false;
      if (!activePolling || status !== "online") {
        return { action: "drop" };
      }
      return evaluateRateLimit(record, nowMs);
    },

    cancelDeferred(hostId) {
      const key = hostKeyOf(hostId);
      const record = records.get(key);
      if (record) record.deferredPending = false;
    },

    reset() {
      records.clear();
    },
  };
}

export const hostRecoveryCoordinator = createHostRecoveryCoordinator();

/** Resets the module-level host recovery coordinator (intended for unit tests). */
export function resetHostRecoveryCoordinator(): void {
  hostRecoveryCoordinator.reset();
}
