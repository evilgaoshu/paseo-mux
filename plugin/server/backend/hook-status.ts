import {
  HOOK_STATUS_FALLBACK_REASONS,
  type HookStatusBackendCounts,
  type HookStatusFallbackReason,
  type HookStatusFallbackReasons,
  type HookStatusResolution,
} from "../../shared/observability.js";
import { remoteHostOf } from "../../shared/remote.js";
import { createLogger, extractErrorCode, safeFileName } from "../log.js";
import { observability } from "../observability.js";
import { extractAgentRootPid } from "./blocking-subprocess-tree.js";
import {
  deriveHookStatus,
  HOOK_EVENT_MAX_FUTURE_SKEW_MS,
  HOOK_EVENT_TTL_MS,
  listHookEventFiles,
  listHookEventFilesDetailed,
  readValidatedHookEventsDetailed,
  resolveLocalPaneHookEventsTarget,
  type HookDerivedStatus,
  type HookEventListingResult,
} from "./hook-events.js";
import { liveForegroundPids } from "./hook-store.js";
import {
  DEFAULT_HOOK_STALE_GRACE_MS,
  DEFAULT_HOOK_STALE_MIN_SAMPLES,
  DEFAULT_HOOK_STALE_SETTLE_MS,
  HookStaleStatusSettleTracker,
  type HookStaleFallbackReason,
  type HookStaleStatusObserveInput,
  type HookStaleStatusSettleOptions,
} from "./hook-status-settle.js";
import { readLocalProcessStartTimeMs } from "./process-start-time.js";
import type { AgentStatus, PaneProcessInfo } from "./protocol.js";

export {
  DEFAULT_HOOK_STALE_GRACE_MS,
  DEFAULT_HOOK_STALE_MIN_SAMPLES,
  DEFAULT_HOOK_STALE_SETTLE_MS,
  HookStaleStatusSettleTracker,
  type HookStaleFallbackReason,
  type HookStaleStatusObserveInput,
  type HookStaleStatusSettleOptions,
};

const log = createLogger("hook-status");
const HOOK_DECISION_RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_PANES = 512;

export interface HookFirstDecisionContext {
  paneId: string;
  backend: "tmux" | "herdr-core" | "rex";
  agent?: string | null;
  fallbackSource: "screen" | "osc";
}

const WARN_FALLBACK_REASONS: ReadonlySet<HookStatusFallbackReason> = new Set<HookStatusFallbackReason>([
  "parseOrReadError",
  "timeout",
  "fallbackBlockedGuard",
  "staleWorkingFallbackIdle",
  "staleBlockedFallbackIdle",
  "foregroundUnknown",
  "sessionMismatch",
  "ancestorsMismatch",
  "processStartMismatch",
  "idOrAgentMismatch",
]);

const lastDecisionSigByPane = new Map<string, string>();

function setBoundedDecisionSig(paneId: string, sig: string): void {
  if (lastDecisionSigByPane.has(paneId)) {
    lastDecisionSigByPane.delete(paneId);
  } else if (lastDecisionSigByPane.size >= MAX_TRACKED_PANES) {
    const oldest = lastDecisionSigByPane.keys().next().value;
    if (oldest !== undefined) lastDecisionSigByPane.delete(oldest);
  }
  lastDecisionSigByPane.set(paneId, sig);
}

/** Reset per-pane hook-status transition cache (intended for unit tests). */
export function resetHookStatusObservabilityForTests(): void {
  lastDecisionSigByPane.clear();
}

/**
 * Record and transition-log a hook-first status decision (`hook_applied` vs `hook_fallback`) using the
 * canonical outcome produced by `resolveHookFirstStatusWithOutcome` (or an explicit skipped-pane fallback).
 */
export function observeHookStatusDecision(
  context: HookFirstDecisionContext,
  outcome: HookStatusResolutionOutcome,
  fallbackStatus: AgentStatus,
  hook?: HookDerivedStatus | null,
): void {
  if (outcome.source === "hook") {
    observability.recordHookStatusApplied();
    const eventKind = hook?.latestEvent ?? "none";
    const sig = `applied:${outcome.status}:${fallbackStatus}:${eventKind}`;
    if (lastDecisionSigByPane.get(context.paneId) !== sig) {
      setBoundedDecisionSig(context.paneId, sig);
      log.info(
        "hook_applied",
        {
          paneId: context.paneId,
          backend: context.backend,
          ...(context.agent ? { agent: context.agent } : {}),
          hookStatus: outcome.status,
          fallbackStatus,
          fallbackSource: context.fallbackSource,
          eventKind,
        },
        {
          key: `decision:${context.paneId}:applied`,
          windowMs: HOOK_DECISION_RATE_WINDOW_MS,
          maxInWindow: 5,
        },
      );
    }
    return;
  }

  const reason: HookStatusFallbackReason = outcome.fallbackReason ?? "noEvents";
  observability.recordHookStatusFallback(reason);
  const sig = `fallback:${reason}:${outcome.status}`;
  if (lastDecisionSigByPane.get(context.paneId) !== sig) {
    setBoundedDecisionSig(context.paneId, sig);
    const fields = {
      paneId: context.paneId,
      backend: context.backend,
      ...(context.agent ? { agent: context.agent } : {}),
      reason,
      fallbackStatus: outcome.status,
      fallbackSource: context.fallbackSource,
    };
    const rateLimit = {
      key: `decision:${context.paneId}:fallback:${reason}`,
      windowMs: HOOK_DECISION_RATE_WINDOW_MS,
      maxInWindow: 3,
    };
    if (WARN_FALLBACK_REASONS.has(reason)) {
      log.warn("hook_fallback", fields, rateLimit);
    } else {
      log.info("hook_fallback", fields, rateLimit);
    }
  }
}

/** Default bounded read timeout (ms) for hook-first status reads so slow or wedged disk I/O never stalls snapshots. */
export const DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS = 500;

/** Sentinel returned whenever hook status is unavailable, invalid, remote, errored, or timed out. */
export const UNKNOWN_HOOK_STATUS: HookDerivedStatus = Object.freeze({
  status: "unknown",
  latestEvent: null,
  latestEventTs: null,
  hasData: false,
  activePermission: null,
});

/** Static boolean or reactive getter controlling whether opt-in hook-first status detection is enabled. */
export type PreferHookStatusSetting = boolean | (() => boolean);

/** Evaluate a static or reactive `preferHookStatus` option (defaults to `false`). */
export function isPreferHookStatusEnabled(setting?: PreferHookStatusSetting): boolean {
  return typeof setting === "function" ? setting() === true : setting === true;
}

/** Discriminated result of a bounded hook events directory listing. */
export type HookEventDirListing =
  | { readonly ok: true; readonly entries: readonly string[] }
  | { readonly ok: false; readonly reason: "noEvents" | "parseOrReadError" | "timeout" };

/** Result of `readLocalPaneHookStatusDetailed`, pairing derived status with the fallback reason when unavailable. */
export interface HookStatusReadResult {
  readonly hook: HookDerivedStatus;
  readonly fallbackReason: HookStatusFallbackReason | null;
}

/** Resolution outcome returned by `resolveHookFirstStatusWithOutcome` for diagnostics accounting. */
export interface HookStatusResolutionOutcome {
  readonly status: AgentStatus;
  readonly source: "hook" | "fallback";
  readonly fallbackReason: HookStatusFallbackReason | null;
}

/** Optional fail-closed stale-hook settle inputs for `resolveHookFirstStatusWithOutcome`. */
export interface ResolveHookFirstStatusOptions {
  /** Per-pane tracker bounding stale disk-backed `"working"` / `"blocked"` hooks on sustained positive idle. */
  settleTracker?: HookStaleStatusSettleTracker;
  /** Pane ID for per-pane stale-hook settle tracking (required when `settleTracker` is supplied). */
  paneId?: string;
  /** Caller-verified positive idle proof (strictly `false` on unknown, unreadable, changed, or unproven idle). */
  fallbackPositiveIdle?: boolean;
  /** Current wall-clock time in ms (defaults to `Date.now()`). */
  nowMs?: number;
}

/**
 * Resolve the effective agent status and path outcome when hook-first status detection is enabled.
 * Safety invariants:
 * - Hook `idle` or `working` never downgrades a fallback `"blocked"` status (`fallbackBlockedGuard`).
 * - Falls back to `fallbackStatus` whenever hook data is absent or `"unknown"` — never infers `idle`, `done`, or `gone`.
 * - When `options.settleTracker` is supplied, bounds stale disk-backed `"working"` / `"blocked"` hooks only after
 *   sustained positive `idle`/`done` proof (`staleWorkingFallbackIdle` / `staleBlockedFallbackIdle`), never expiring
 *   live broker permissions (`liveBrokerPermission === true`).
 */
export function resolveHookFirstStatusWithOutcome(
  fallbackStatus: AgentStatus,
  result: HookStatusReadResult | null | undefined,
  options?: ResolveHookFirstStatusOptions,
): HookStatusResolutionOutcome {
  const hook = result?.hook;
  const settleTracker = options?.settleTracker;
  const paneId = options?.paneId;
  if (fallbackStatus === "blocked") {
    if (settleTracker && paneId) settleTracker.delete(paneId);
    if (hook?.hasData && hook.status === "blocked") {
      return { status: "blocked", source: "hook", fallbackReason: null };
    }
    if (hook?.hasData && (hook.status === "idle" || hook.status === "working")) {
      return { status: "blocked", source: "fallback", fallbackReason: "fallbackBlockedGuard" };
    }
    return { status: "blocked", source: "fallback", fallbackReason: result?.fallbackReason ?? "noEvents" };
  }
  if (!hook?.hasData || hook.status === "unknown") {
    if (settleTracker && paneId) settleTracker.delete(paneId);
    return { status: fallbackStatus, source: "fallback", fallbackReason: result?.fallbackReason ?? "noEvents" };
  }
  if (settleTracker && paneId) {
    const staleReason = settleTracker.observe({
      paneId,
      nowMs: options.nowMs ?? Date.now(),
      fallbackStatus,
      fallbackPositiveIdle: options.fallbackPositiveIdle === true,
      hook,
    });
    if (staleReason !== null) {
      return { status: fallbackStatus, source: "fallback", fallbackReason: staleReason };
    }
  }
  return { status: hook.status, source: "hook", fallbackReason: null };
}

/**
 * Resolve the effective agent status when hook-first status detection is enabled.
 * Safety invariant: hook `idle` or `working` never downgrades a fallback `"blocked"` status
 * (hook `"blocked"` may still upgrade `idle`/`working`). Falls back to `fallbackStatus` whenever
 * hook data is absent or `"unknown"` — never infers `idle`, `done`, or `gone`.
 */
export function resolveHookFirstStatus(
  fallbackStatus: AgentStatus,
  hook: HookDerivedStatus | null | undefined,
): AgentStatus {
  if (fallbackStatus === "blocked") {
    return "blocked";
  }
  if (!hook?.hasData || hook.status === "unknown") {
    return fallbackStatus;
  }
  return hook.status;
}

/**
 * List hook event filenames in `eventsDir` with a bounded timeout (`timeoutMs ?? DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS`;
 * `0` disables timeout), preserving whether a failure was `noEvents` (`ENOENT`), `parseOrReadError`, or `timeout`.
 */
export async function listHookEventFilesBoundedDetailed(
  eventsDir: string,
  timeoutMs: number = DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS,
  listFn: (dir: string) => Promise<HookEventListingResult> = listHookEventFilesDetailed,
): Promise<HookEventDirListing> {
  const dir = safeFileName(eventsDir);
  let settled = false;
  let readPromise: Promise<HookEventDirListing>;
  try {
    readPromise = listFn(eventsDir).then(
      (res) => {
        settled = true;
        return res;
      },
      (err): HookEventDirListing => {
        settled = true;
        const errorCode = extractErrorCode(err);
        observability.recordHookValidationRejection("read_failed");
        log.warn(
          "hook_events_list_failed",
          { dir, errorCode },
          { key: `list_failed:${dir}:${errorCode}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
        );
        return { ok: false, reason: "parseOrReadError" };
      },
    );
  } catch (err) {
    const errorCode = extractErrorCode(err);
    observability.recordHookValidationRejection("read_failed");
    log.warn(
      "hook_events_list_failed",
      { dir, errorCode },
      { key: `list_failed:${dir}:${errorCode}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
    );
    return { ok: false, reason: "parseOrReadError" };
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return readPromise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPromise,
      new Promise<HookEventDirListing>((resolve) => {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            observability.recordHookValidationRejection("timeout");
            log.warn(
              "hook_events_list_timeout",
              { dir, timeoutMs },
              { key: `list_timeout:${dir}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
            );
          }
          resolve({ ok: false, reason: "timeout" });
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * List hook event filenames in `eventsDir` with a bounded timeout (`timeoutMs ?? DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS`;
 * `0` disables timeout). On error or timeout returns `[]` so snapshots never stall and callers fall back cleanly.
 */
export async function listHookEventFilesBounded(
  eventsDir: string,
  timeoutMs: number = DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS,
  listFn: (dir: string) => Promise<string[]> = listHookEventFiles,
): Promise<string[]> {
  const dir = safeFileName(eventsDir);
  let settled = false;
  let readPromise: Promise<string[]>;
  try {
    readPromise = listFn(eventsDir).then(
      (entries) => {
        settled = true;
        return entries;
      },
      (err) => {
        settled = true;
        const errorCode = extractErrorCode(err);
        observability.recordHookValidationRejection("read_failed");
        log.warn(
          "hook_events_list_failed",
          { dir, errorCode },
          { key: `list_failed:${dir}:${errorCode}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
        );
        return [];
      },
    );
  } catch (err) {
    const errorCode = extractErrorCode(err);
    observability.recordHookValidationRejection("read_failed");
    log.warn(
      "hook_events_list_failed",
      { dir, errorCode },
      { key: `list_failed:${dir}:${errorCode}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
    );
    return [];
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return readPromise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPromise,
      new Promise<string[]>((resolve) => {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            observability.recordHookValidationRejection("timeout");
            log.warn(
              "hook_events_list_timeout",
              { dir, timeoutMs },
              { key: `list_timeout:${dir}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
            );
          }
          resolve([]);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Active synchronous hook permission wait snapshot returned by an agent-neutral broker lookup. */
export interface ActiveHookPermission {
  readonly ts: number;
  readonly ancestors?: readonly number[];
}

/** Agent-neutral callback checking whether `(paneId, sessionId)` has an active live synchronous permission wait. */
export type ActiveHookPermissionLookup = (paneId: string, sessionId: string) => ActiveHookPermission | null;

export interface ApplyLiveBrokerPermissionParams {
  derived: HookDerivedStatus;
  paneId: string;
  expectedSessionId: string | null | undefined;
  proc: PaneProcessInfo | null | undefined;
  getActiveHookPermission?: ActiveHookPermissionLookup;
  readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  now?: () => number;
  ttlMs?: number;
}

/**
 * Elevate a local pane's derived hook status to `"blocked"` (`PermissionRequest`, `liveBrokerPermission: true`)
 * when an active synchronous hook decision wait matches `(paneId, expectedSessionId)`.
 *
 * Fail-closed guarantees:
 * - Remote panes, missing/unknown foreground processes, missing/blank `expectedSessionId`, invalid/expired/
 *   future-skewed timestamps, mismatched `ancestors` (when provided), or `ts <= processStartMs` all return
 *   `derived` unchanged.
 */
export async function applyLiveBrokerPermission(
  params: ApplyLiveBrokerPermissionParams,
): Promise<HookDerivedStatus> {
  if (!params.getActiveHookPermission) return params.derived;
  if (!params.paneId || remoteHostOf(params.paneId) !== null) return params.derived;
  if (!params.proc || params.proc.foreground_unknown) return params.derived;
  const livePids = liveForegroundPids(params.proc);
  if (!livePids) return params.derived;
  const expectedSessionId = typeof params.expectedSessionId === "string" ? params.expectedSessionId.trim() : "";
  if (!expectedSessionId) return params.derived;

  let active: ActiveHookPermission | null = null;
  try {
    active = params.getActiveHookPermission(params.paneId, expectedSessionId);
  } catch {
    return params.derived;
  }
  if (!active || typeof active.ts !== "number" || !Number.isSafeInteger(active.ts) || active.ts <= 0) {
    return params.derived;
  }

  const nowMs = (params.now ?? Date.now)();
  const ttlMs = params.ttlMs ?? HOOK_EVENT_TTL_MS;
  if (nowMs - active.ts > ttlMs || active.ts > nowMs + HOOK_EVENT_MAX_FUTURE_SKEW_MS) {
    return params.derived;
  }

  if (Array.isArray(active.ancestors) && active.ancestors.length > 0) {
    if (!active.ancestors.some((pid) => livePids.has(pid))) {
      return params.derived;
    }
  }

  const agentRootPid = extractAgentRootPid(params.proc);
  const checkPid = agentRootPid && livePids.has(agentRootPid) ? agentRootPid : [...livePids][0]!;
  const readStartTime = params.readProcessStartTimeMs ?? readLocalProcessStartTimeMs;
  let startMs: number | null;
  try {
    startMs = await readStartTime(checkPid);
  } catch {
    return params.derived;
  }
  if (startMs === null || active.ts <= startMs) {
    return params.derived;
  }

  return {
    status: "blocked",
    latestEvent: "PermissionRequest",
    latestEventTs: Math.max(params.derived.latestEventTs ?? 0, active.ts),
    hasData: true,
    activePermission: params.derived.activePermission,
    liveBrokerPermission: true,
  };
}

export interface ReadLocalPaneHookStatusParams {
  /** Namespaced backend pane ID (`tmux:%N`, local `hc:<addr>`, or local `rex:block:<uuid>`). */
  paneId: string;
  /** Detected agent kind for this pane. */
  expectedAgent: string;
  /** Bound native session ID. Missing/blank values fail closed to `UNKNOWN_HOOK_STATUS`. */
  expectedSessionId: string | null | undefined;
  /** Live foreground process info for this local pane. Unknown/empty PIDs fail closed to `UNKNOWN_HOOK_STATUS`. */
  proc: PaneProcessInfo | null | undefined;
  /** Optional explicit override for the hook events directory. */
  eventsDir?: string;
  /** Optional host home override (for tests). */
  home?: string;
  /** Optional environment override (for tests). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional pre-fetched `readdir(eventsDir)` entries shared across local panes in one snapshot. */
  dirEntries?: readonly string[];
  /** Optional discriminated directory listing result shared across local panes in one snapshot. */
  dirListing?: HookEventDirListing;
  /** Injectable local process start-time reader (epoch ms); defaults to `readLocalProcessStartTimeMs`. */
  readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  /** Clock in ms (for tests); defaults to `Date.now`. */
  now?: () => number;
  /** Event TTL in ms; defaults to `HOOK_EVENT_TTL_MS`. */
  ttlMs?: number;
  /** Best-effort pruning of expired/superseded files (defaults to `true`). */
  pruneStaleFiles?: boolean;
  /** Bounded read timeout in ms (defaults to `DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS`; `0` disables timeout). */
  timeoutMs?: number;
  /** Optional agent-neutral lookup for live in-memory synchronous hook permission waits. */
  getActiveHookPermission?: ActiveHookPermissionLookup;
}

/**
 * Read and strictly validate local lifecycle hook events for one pane, deriving both a `HookDerivedStatus`
 * and an exact fallback reason whenever no usable hook status could be derived.
 *
 * Fail-closed guarantees:
 * - Remote panes (`remoteHostOf(paneId) !== null`) return `UNKNOWN_HOOK_STATUS` immediately without touching local disk or PIDs.
 * - Unrecognized pane IDs, missing/blank `expectedSessionId`, or missing/unknown foreground processes return `UNKNOWN_HOOK_STATUS`.
 * - Enforces all 4 validation rules in `readValidatedHookEventsDetailed` (pane ID + agent match, bound `sessionId`, live foreground
 *   PID in `ancestors`, and `ts > processStartMs` within TTL and future-skew cap).
 * - Wraps the read in a bounded timeout (`timeoutMs ?? DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS`, `0` disables) and catches all
 *   errors so disk/parse/timeout failures always yield `UNKNOWN_HOOK_STATUS` (never `idle`, `done`, or `gone`).
 */
export async function readLocalPaneHookStatusDetailed(
  params: ReadLocalPaneHookStatusParams,
): Promise<HookStatusReadResult> {
  if (!params.paneId || remoteHostOf(params.paneId) !== null) {
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "remotePane" };
  }
  const target = resolveLocalPaneHookEventsTarget(params.paneId, {
    home: params.home,
    env: params.env,
  });
  if (!target) {
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "idOrAgentMismatch" };
  }
  if (!params.expectedAgent) {
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "idOrAgentMismatch" };
  }
  if (!params.proc || params.proc.foreground_unknown) {
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "foregroundUnknown" };
  }
  const livePids = liveForegroundPids(params.proc);
  if (!livePids) {
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "foregroundUnknown" };
  }
  const expectedSessionId = typeof params.expectedSessionId === "string" ? params.expectedSessionId.trim() : "";
  if (!expectedSessionId) {
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "missingSessionId" };
  }
  const failedDirListingReason = params.dirListing && !params.dirListing.ok ? params.dirListing.reason : null;
  if (failedDirListingReason !== null) {
    if (!params.getActiveHookPermission) {
      return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: failedDirListingReason };
    }
    let hasLiveCandidate = false;
    try {
      hasLiveCandidate = params.getActiveHookPermission(params.paneId, expectedSessionId) !== null;
    } catch {
      hasLiveCandidate = false;
    }
    if (!hasLiveCandidate) {
      return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: failedDirListingReason };
    }
  }

  const agentRootPid = extractAgentRootPid(params.proc);
  const eventsDir = params.eventsDir || target.eventsDir;
  const dirEntries = params.dirListing?.ok ? params.dirListing.entries : params.dirEntries;
  const rawReadStartTime = params.readProcessStartTimeMs ?? readLocalProcessStartTimeMs;
  const startTimeCache = new Map<number, number | null>();
  const readStartTimeCached = async (pid: number): Promise<number | null> => {
    if (startTimeCache.has(pid)) return startTimeCache.get(pid) ?? null;
    const ms = await rawReadStartTime(pid);
    startTimeCache.set(pid, ms);
    return ms;
  };

  let settled = false;
  let readPromise: Promise<HookStatusReadResult>;
  try {
    const runRead = async (): Promise<HookStatusReadResult> => {
      if (failedDirListingReason !== null) {
        const elevated = await applyLiveBrokerPermission({
          derived: UNKNOWN_HOOK_STATUS,
          paneId: params.paneId,
          expectedSessionId,
          proc: params.proc,
          getActiveHookPermission: params.getActiveHookPermission,
          readProcessStartTimeMs: readStartTimeCached,
          now: params.now,
          ttlMs: params.ttlMs,
        });
        if (elevated.liveBrokerPermission) {
          return { hook: elevated, fallbackReason: null };
        }
        return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: failedDirListingReason };
      }

      const res = await readValidatedHookEventsDetailed({
        eventsDir,
        dirEntries,
        filePrefix: target.filePrefix,
        idField: target.idField,
        expectedId: target.expectedId,
        expectedAgent: params.expectedAgent,
        expectedSessionId,
        livePids,
        agentRootPid,
        isLocal: true,
        readProcessStartTimeMs: readStartTimeCached,
        now: params.now,
        ttlMs: params.ttlMs,
        pruneStaleFiles: params.pruneStaleFiles,
        paneId: params.paneId,
      });
      const baseHook = res.events.length === 0 ? UNKNOWN_HOOK_STATUS : deriveHookStatus(res.events);
      const hook = await applyLiveBrokerPermission({
        derived: baseHook,
        paneId: params.paneId,
        expectedSessionId,
        proc: params.proc,
        getActiveHookPermission: params.getActiveHookPermission,
        readProcessStartTimeMs: readStartTimeCached,
        now: params.now,
        ttlMs: params.ttlMs,
      });
      if (hook.liveBrokerPermission) {
        return { hook, fallbackReason: null };
      }
      if (res.events.length === 0) {
        return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: res.emptyReason ?? "noEvents" };
      }
      if (!hook.hasData || hook.status === "unknown") {
        return { hook, fallbackReason: "derivedUnknown" };
      }
      return { hook, fallbackReason: null };
    };
    readPromise = runRead()
      .then((result): HookStatusReadResult => {
        settled = true;
        return result;
      })
      .catch((err): HookStatusReadResult => {
        if (!settled) {
          settled = true;
          const errorCode = extractErrorCode(err);
          log.warn(
            "hook_status_read_failed",
            { paneId: params.paneId, agent: params.expectedAgent, errorCode },
            { key: `read_err:${params.paneId}:${errorCode}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
          );
        }
        return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "parseOrReadError" };
      });
  } catch (err) {
    const errorCode = extractErrorCode(err);
    log.warn(
      "hook_status_read_failed",
      { paneId: params.paneId, agent: params.expectedAgent, errorCode },
      { key: `read_err:${params.paneId}:${errorCode}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
    );
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: "parseOrReadError" };
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return readPromise;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPromise,
      new Promise<HookStatusReadResult>((resolve) => {
        timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            log.warn(
              "hook_status_read_timeout",
              { paneId: params.paneId, agent: params.expectedAgent, timeoutMs },
              { key: `read_timeout:${params.paneId}`, windowMs: HOOK_DECISION_RATE_WINDOW_MS, maxInWindow: 1 },
            );
          }
          resolve({ hook: UNKNOWN_HOOK_STATUS, fallbackReason: "timeout" });
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Read and strictly validate local lifecycle hook events for one pane, deriving a `HookDerivedStatus`.
 */
export async function readLocalPaneHookStatus(params: ReadLocalPaneHookStatusParams): Promise<HookDerivedStatus> {
  const result = await readLocalPaneHookStatusDetailed(params);
  return result.hook;
}

/** Create a zeroed `HookStatusFallbackReasons` record. */
export function emptyHookStatusFallbackReasons(): HookStatusFallbackReasons {
  return {
    noEvents: 0,
    expired: 0,
    sessionMismatch: 0,
    ancestorsMismatch: 0,
    processStartMismatch: 0,
    idOrAgentMismatch: 0,
    parseOrReadError: 0,
    timeout: 0,
    missingSessionId: 0,
    foregroundUnknown: 0,
    stalePane: 0,
    remotePane: 0,
    fallbackBlockedGuard: 0,
    staleWorkingFallbackIdle: 0,
    staleBlockedFallbackIdle: 0,
    derivedUnknown: 0,
  };
}

/**
 * Privacy-safe, agent-neutral integer counter tracker for opt-in hook-first status resolution (`preferHookStatus`).
 * Records only hit/fallback counts and allowlisted fallback reasons — zero commands, prompts, paths, or IDs.
 */
export class HookStatusResolutionTracker {
  private hookHit = 0;
  private fallback = 0;
  private readonly reasons: HookStatusFallbackReasons = emptyHookStatusFallbackReasons();

  recordHit(): void {
    this.hookHit += 1;
  }

  recordFallback(reason: HookStatusFallbackReason): void {
    this.fallback += 1;
    this.reasons[reason] += 1;
  }

  recordOutcome(outcome: HookStatusResolutionOutcome): void {
    if (outcome.source === "hook") {
      this.recordHit();
    } else {
      this.recordFallback(outcome.fallbackReason ?? "noEvents");
    }
  }

  /** Integer-only snapshot, or `null` before any hook-first status evaluation has been recorded. */
  snapshot(): HookStatusResolution | null {
    const total = this.hookHit + this.fallback;
    if (total === 0) return null;
    return {
      total,
      hookHit: this.hookHit,
      fallback: this.fallback,
      fallbackReasons: { ...this.reasons },
    };
  }
}

/**
 * Merge per-backend `HookStatusResolution` snapshots into a single aggregate snapshot with `byBackend` totals.
 * Returns `null` when all inputs are absent or empty.
 */
export function mergeHookStatusResolutionStats(parts: {
  readonly tmux?: HookStatusResolution | null;
  readonly herdrCore?: HookStatusResolution | null;
  readonly rex?: HookStatusResolution | null;
}): HookStatusResolution | null {
  let hookHit = 0;
  let fallback = 0;
  const fallbackReasons = emptyHookStatusFallbackReasons();
  const byBackend: {
    tmux?: HookStatusBackendCounts;
    herdrCore?: HookStatusBackendCounts;
    rex?: HookStatusBackendCounts;
  } = {};

  const entries: ReadonlyArray<readonly ["tmux" | "herdrCore" | "rex", HookStatusResolution | null | undefined]> = [
    ["tmux", parts.tmux],
    ["herdrCore", parts.herdrCore],
    ["rex", parts.rex],
  ];

  const safePosInt = (v: unknown): number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;

  for (const [key, snap] of entries) {
    if (!snap) continue;
    let backendFallback = 0;
    const rawReasons = snap.fallbackReasons;
    if (rawReasons && typeof rawReasons === "object") {
      for (const reason of HOOK_STATUS_FALLBACK_REASONS) {
        const count = safePosInt(rawReasons[reason]);
        if (count > 0) {
          fallbackReasons[reason] += count;
          backendFallback += count;
        }
      }
    }
    const backendHit = safePosInt(snap.hookHit);
    if (backendHit + backendFallback === 0) continue;
    hookHit += backendHit;
    fallback += backendFallback;
    byBackend[key] = { hookHit: backendHit, fallback: backendFallback };
  }

  const total = hookHit + fallback;
  if (total === 0) return null;
  return {
    total,
    hookHit,
    fallback,
    fallbackReasons,
    ...(Object.keys(byBackend).length > 0 ? { byBackend } : {}),
  };
}
