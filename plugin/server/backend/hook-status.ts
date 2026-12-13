import { remoteHostOf } from "../../shared/remote.js";
import { extractAgentRootPid } from "./blocking-subprocess-tree.js";
import {
  deriveHookStatus,
  listHookEventFiles,
  readValidatedHookEvents,
  resolveLocalPaneHookEventsTarget,
  type HookDerivedStatus,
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
 * Read and strictly validate local lifecycle hook events for one pane, deriving a `HookDerivedStatus`.
 *
 * Fail-closed guarantees:
 * - Remote panes (`remoteHostOf(paneId) !== null`) return `UNKNOWN_HOOK_STATUS` immediately without touching local disk or PIDs.
 * - Unrecognized pane IDs, missing/blank `expectedSessionId`, or missing/unknown foreground processes return `UNKNOWN_HOOK_STATUS`.
 * - Enforces all 4 validation rules in `readValidatedHookEvents` (pane ID + agent match, bound `sessionId`, live foreground
 *   PID in `ancestors`, and `ts > processStartMs` within TTL and future-skew cap).
 * - Wraps the read in a bounded timeout (`timeoutMs ?? DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS`, `0` disables) and catches all
 *   errors so disk/parse/timeout failures always yield `UNKNOWN_HOOK_STATUS` (never `idle`, `done`, or `gone`).
 */
export async function readLocalPaneHookStatus(params: ReadLocalPaneHookStatusParams): Promise<HookDerivedStatus> {
  if (!params.paneId || remoteHostOf(params.paneId) !== null) {
    return UNKNOWN_HOOK_STATUS;
  }
  const target = resolveLocalPaneHookEventsTarget(params.paneId, {
    home: params.home,
    env: params.env,
  });
  if (!target) {
    return UNKNOWN_HOOK_STATUS;
  }
  if (!params.expectedAgent) {
    return UNKNOWN_HOOK_STATUS;
  }
  const expectedSessionId = typeof params.expectedSessionId === "string" ? params.expectedSessionId.trim() : "";
  if (!expectedSessionId) {
    return UNKNOWN_HOOK_STATUS;
  }
  if (!params.proc || params.proc.foreground_unknown) {
    return UNKNOWN_HOOK_STATUS;
  }
  const livePids = liveForegroundPids(params.proc);
  if (!livePids) {
    return UNKNOWN_HOOK_STATUS;
  }

  const agentRootPid = extractAgentRootPid(params.proc);
  const eventsDir = params.eventsDir || target.eventsDir;

  let readPromise: Promise<HookDerivedStatus>;
  try {
    readPromise = readValidatedHookEvents({
      eventsDir,
      dirEntries: params.dirEntries,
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
      .then((events) => deriveHookStatus(events))
      .catch(() => UNKNOWN_HOOK_STATUS);
  } catch {
    return UNKNOWN_HOOK_STATUS;
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_HOOK_STATUS_READ_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return readPromise;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPromise,
      new Promise<HookDerivedStatus>((resolve) => {
        timer = setTimeout(() => resolve(UNKNOWN_HOOK_STATUS), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
