import {
  HOOK_STATUS_FALLBACK_REASONS,
  type HookStatusBackendCounts,
  type HookStatusFallbackReason,
  type HookStatusFallbackReasons,
  type HookStatusResolution,
} from "../../shared/observability.js";
import { remoteHostOf } from "../../shared/remote.js";
import { extractAgentRootPid } from "./blocking-subprocess-tree.js";
import {
  deriveHookStatus,
  listHookEventFiles,
  listHookEventFilesDetailed,
  readValidatedHookEventsDetailed,
  resolveLocalPaneHookEventsTarget,
  type HookDerivedStatus,
  type HookEventListingResult,
} from "./hook-events.js";
import { liveForegroundPids } from "./hook-store.js";
import type { AgentStatus, PaneProcessInfo } from "./protocol.js";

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

/**
 * Resolve the effective agent status and path outcome when hook-first status detection is enabled.
 * Safety invariant: hook `idle` or `working` never downgrades a fallback `"blocked"` status
 * (hook `"blocked"` may still upgrade `idle`/`working`). Falls back to `fallbackStatus` whenever
 * hook data is absent or `"unknown"` — never infers `idle`, `done`, or `gone`.
 */
export function resolveHookFirstStatusWithOutcome(
  fallbackStatus: AgentStatus,
  result: HookStatusReadResult | null | undefined,
): HookStatusResolutionOutcome {
  const hook = result?.hook;
  if (fallbackStatus === "blocked") {
    if (hook?.hasData && hook.status === "blocked") {
      return { status: "blocked", source: "hook", fallbackReason: null };
    }
    if (hook?.hasData && (hook.status === "idle" || hook.status === "working")) {
      return { status: "blocked", source: "fallback", fallbackReason: "fallbackBlockedGuard" };
    }
    return { status: "blocked", source: "fallback", fallbackReason: result?.fallbackReason ?? "noEvents" };
  }
  if (!hook?.hasData || hook.status === "unknown") {
    return { status: fallbackStatus, source: "fallback", fallbackReason: result?.fallbackReason ?? "noEvents" };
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
  let readPromise: Promise<HookEventDirListing>;
  try {
    readPromise = listFn(eventsDir).catch((): HookEventDirListing => ({ ok: false, reason: "parseOrReadError" }));
  } catch {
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
        timer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), timeoutMs);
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
  let readPromise: Promise<string[]>;
  try {
    readPromise = listFn(eventsDir).catch(() => []);
  } catch {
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
        timer = setTimeout(() => resolve([]), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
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
  if (params.dirListing && !params.dirListing.ok) {
    return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: params.dirListing.reason };
  }

  const agentRootPid = extractAgentRootPid(params.proc);
  const eventsDir = params.eventsDir || target.eventsDir;
  const dirEntries = params.dirListing?.ok ? params.dirListing.entries : params.dirEntries;

  let readPromise: Promise<HookStatusReadResult>;
  try {
    readPromise = readValidatedHookEventsDetailed({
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
      readProcessStartTimeMs: params.readProcessStartTimeMs,
      now: params.now,
      ttlMs: params.ttlMs,
      pruneStaleFiles: params.pruneStaleFiles,
    })
      .then((res): HookStatusReadResult => {
        if (res.events.length === 0) {
          return { hook: UNKNOWN_HOOK_STATUS, fallbackReason: res.emptyReason ?? "noEvents" };
        }
        const hook = deriveHookStatus(res.events);
        if (!hook.hasData || hook.status === "unknown") {
          return { hook, fallbackReason: "derivedUnknown" };
        }
        return { hook, fallbackReason: null };
      })
      .catch((): HookStatusReadResult => ({ hook: UNKNOWN_HOOK_STATUS, fallbackReason: "parseOrReadError" }));
  } catch {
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
        timer = setTimeout(() => resolve({ hook: UNKNOWN_HOOK_STATUS, fallbackReason: "timeout" }), timeoutMs);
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
