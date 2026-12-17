import type { LocalProcessIdentityReader } from "../backend/process-identity.js";
import { homedir } from "node:os";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import type { HookDerivedStatus } from "../backend/hook-events.js";
import {
  HookStaleStatusSettleTracker,
  isPreferHookStatusEnabled,
  type ActiveHookPermissionLookup,
  type PreferHookStatusSetting,
} from "../backend/hook-status.js";
import type { AgentStatus } from "../backend/protocol.js";
import { toHcPaneId } from "./ids.js";
import type { HcSessionResolveOptions } from "./session-resolve.js";
import {
  DEFAULT_HC_MAX_BUFFER_BYTES,
  DEFAULT_HC_MAX_EVENT_QUEUE,
  DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  resolveHerdrCoreSocketPath,
} from "./transport.js";
import { defaultResolveTty } from "./parse.js";

export interface HerdrCoreClientOptions {
  /** Explicit Unix socket path (takes precedence over `HC_SOCKET` and `XDG_RUNTIME_DIR`). */
  socketPath?: string;
  /** `herdr-core` session name (default `process.env.HC_SESSION || "default"`). */
  session?: string;
  /** Binary name used for attach command hints (default `"herdr-core"`). */
  bin?: string;
  /** Override `~/.local/state/herdr-core/<session>` for read-only `terminals.json` fallback. */
  stateDir?: string;
  /** Override `~/.local/state/paseo-mux/hc-sessions` for session hooks. */
  hookStateDir?: string;
  /** Override `~/.local/state/paseo-mux/hc-events` for local lifecycle hook events. */
  hookEventsDir?: string;
  /** Host home/env overrides (for tests). */
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Injectable TTY resolver for Linux `/proc/<pid>/fd/0` lookup (for deterministic tests). */
  resolveTty?: (pid: number) => Promise<string | null>;
  /** Injectable local process instance ID reader (default `/proc/<pid>/stat` or `/bin/ps`). */
  readProcessInstanceId?: LocalProcessIdentityReader;
  /** Injectable local process start-time reader (ms since epoch) for hook event validation. */
  readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  /** Experimental opt-in (default `false`): prefer validated local lifecycle hook events over terminal status. */
  preferHookStatus?: PreferHookStatusSetting;
  /** Bounded timeout (ms) for hook-first status reads (default 500ms; `0` disables). */
  hookStatusTimeoutMs?: number;
  /** Optional agent-neutral lookup for active synchronous hook permission waits. */
  getActiveHookPermission?: ActiveHookPermissionLookup;
  /** TTL in ms for caching `buildSnapshot()` results (default 1200ms; `0` disables caching). */
  snapshotCacheTtlMs?: number;
  /** Clock in ms (for tests). Defaults to `Date.now`. */
  now?: () => number;
  /** Subscription reconnect timing overrides (for tests). */
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  /** Process/PID probe table injected from the harness registry (defaults to registered probes). */
  probes?: AgentProbeTable;
  /** Maximum bytes buffered in socket stream/frame readers before failing or reconnecting (default 16 MiB). */
  maxBufferBytes?: number;
  /** Maximum queued lines in an event subscription before disconnecting and reconnecting (default 1024). */
  maxEventQueue?: number;
}

/** Resolved, read-only settings shared by the `HerdrCoreClient` collaborators. */
export interface HerdrCoreConfig {
  readonly socketPath: string;
  readonly bin: string;
  readonly sessionResolveOpts: HcSessionResolveOptions;
  readonly resolveTty: (pid: number) => Promise<string | null>;
  readonly readProcessInstanceId?: LocalProcessIdentityReader;
  readonly readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  readonly hookStatusTimeoutMs?: number;
  readonly getActiveHookPermission?: ActiveHookPermissionLookup;
  readonly snapshotCacheTtlMs: number;
  readonly now: () => number;
  readonly reconnectBaseDelayMs: number;
  readonly reconnectMaxDelayMs: number;
  readonly maxBufferBytes: number;
  readonly maxEventQueue: number;
  /** Whether opt-in hook-first status detection is currently enabled. */
  preferHookStatus(): boolean;
  /** The injected probe table, else the registered default (resolved on every call). */
  getProbes(): AgentProbeTable;
}

export function resolveHerdrCoreConfig(options: HerdrCoreClientOptions = {}): HerdrCoreConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const explicitProbes = options.probes;
  const preferHookStatusSetting = options.preferHookStatus;
  return {
    socketPath: resolveHerdrCoreSocketPath({
      socketPath: options.socketPath,
      session: options.session,
      stateDir: options.stateDir,
      home,
      env,
    }),
    bin: options.bin ?? "herdr-core",
    sessionResolveOpts: {
      home,
      env,
      hookStateDir: options.hookStateDir,
      hookEventsDir: options.hookEventsDir,
      hcStateDir: options.stateDir,
      session: options.session,
      probes: options.probes,
    },
    resolveTty: options.resolveTty ?? defaultResolveTty,
    readProcessInstanceId: options.readProcessInstanceId,
    readProcessStartTimeMs: options.readProcessStartTimeMs,
    hookStatusTimeoutMs: options.hookStatusTimeoutMs,
    getActiveHookPermission: options.getActiveHookPermission,
    snapshotCacheTtlMs: Math.max(0, options.snapshotCacheTtlMs ?? DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS),
    now: options.now ?? Date.now,
    reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxDelayMs: options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS,
    maxBufferBytes: Math.max(1, options.maxBufferBytes ?? DEFAULT_HC_MAX_BUFFER_BYTES),
    maxEventQueue: Math.max(1, options.maxEventQueue ?? DEFAULT_HC_MAX_EVENT_QUEUE),
    preferHookStatus: () => isPreferHookStatusEnabled(preferHookStatusSetting),
    getProbes: () => explicitProbes ?? getDefaultAgentProbes(),
  };
}

export interface TrackedHcStatusState {
  status: AgentStatus;
  stateChangeSeq: number;
  completionSeq: number | null;
}

interface HcHookFallbackProgress {
  hookStatus: "working" | "blocked";
  hookEventTs: number;
  initialTurn: number;
  sawActive: boolean;
}

/** Per-terminal-address bookkeeping: revisions, pending launches, hook-first status counters, and the last resolved TTY. */
export class HcAddressState {
  readonly revisionByAddr = new Map<string, number>();
  readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();
  readonly lastTtyByAddr = new Map<string, { pid: number; tty: string }>();
  readonly statusByAddr = new Map<string, TrackedHcStatusState>();
  readonly hookStaleSettle = new HookStaleStatusSettleTracker();
  private readonly hookProgressByAddr = new Map<string, HcHookFallbackProgress>();

  clearHookSettleState(addr: string): void {
    this.hookProgressByAddr.delete(addr);
    this.hookStaleSettle.delete(toHcPaneId(addr));
  }

  pruneHookSettle(liveAddrs: ReadonlySet<string>): void {
    for (const key of this.hookProgressByAddr.keys()) {
      if (!liveAddrs.has(key)) this.hookProgressByAddr.delete(key);
    }
    const livePaneIds = new Set<string>();
    for (const addr of liveAddrs) livePaneIds.add(toHcPaneId(addr));
    this.hookStaleSettle.prune(livePaneIds);
  }

  /**
   * Fail-closed positive post-hook idle proof for local `herdr-core` terminals.
   * Returns `true` ONLY when `fallbackStatus` is `"idle"` or `"done"` AND either:
   * 1. Primary (timestamp proof): `statusMs > hook.latestEventTs` on the same local host clock, OR
   * 2. Secondary (older `herdr-core` without `status_ms`): for the same `(hook.status, hook.latestEventTs)`,
   *    `herdr-core` previously observed an active fallback state (`"working"`, or `"blocked"` for disk-backed
   *    hook `"blocked"`) or `turn` advanced above the initial `turn` recorded when that hook event was first seen.
   */
  evaluateFallbackPositiveIdle(
    address: string,
    hook: HookDerivedStatus | null | undefined,
    fallbackStatus: AgentStatus,
    turn: number,
    statusMs: number | null,
  ): boolean {
    if (!hook?.hasData || hook.liveBrokerPermission === true) {
      this.hookProgressByAddr.delete(address);
      return false;
    }
    const hookStatus = hook.status === "working" || hook.status === "blocked" ? hook.status : null;
    const hookEventTs =
      typeof hook.latestEventTs === "number" && Number.isSafeInteger(hook.latestEventTs) && hook.latestEventTs > 0
        ? hook.latestEventTs
        : null;
    if (hookStatus === null || hookEventTs === null) {
      this.hookProgressByAddr.delete(address);
      return false;
    }

    const isActiveFallback =
      fallbackStatus === "working" || (hookStatus === "blocked" && fallbackStatus === "blocked");
    let entry = this.hookProgressByAddr.get(address);
    if (!entry || entry.hookStatus !== hookStatus || entry.hookEventTs !== hookEventTs) {
      entry = { hookStatus, hookEventTs, initialTurn: turn, sawActive: isActiveFallback };
      this.hookProgressByAddr.set(address, entry);
    } else if (isActiveFallback) {
      entry.sawActive = true;
    }

    if (fallbackStatus !== "idle" && fallbackStatus !== "done") {
      return false;
    }
    if (statusMs !== null && statusMs > hookEventTs) {
      return true;
    }
    return entry.sawActive || turn > entry.initialTurn;
  }

  prune(addr: string): void {
    this.revisionByAddr.delete(addr);
    this.pendingLaunches.delete(addr);
    this.lastTtyByAddr.delete(addr);
    this.statusByAddr.delete(addr);
    this.clearHookSettleState(addr);
  }

  /**
   * Track monotonic `state_change_seq` and `completion_seq` when opt-in hook-first status is active on a local
   * terminal, so hook-driven `working -> idle` transitions advance counters even when `herdr-core` `turn` is unchanged.
   * When seeding a terminal whose effective hook status already differs from `fallbackStatus`, bumps `stateChangeSeq`
   * and signals `statusChanged: true` so revision/seq-keyed consumers observe the change.
   */
  observeStatus(
    address: string,
    status: AgentStatus,
    turn: number,
    options?: { fallbackStatus?: AgentStatus },
  ): TrackedHcStatusState & { statusChanged: boolean } {
    const prev = this.statusByAddr.get(address);
    if (!prev) {
      const fallback = options?.fallbackStatus;
      const seededDiffers = fallback !== undefined && fallback !== status;
      const stateChangeSeq = seededDiffers ? turn + 1 : turn;
      let completionSeq: number | null = (status === "idle" || status === "done") && turn > 0 ? turn : null;
      if (seededDiffers) {
        const completed =
          ((fallback === "working" || fallback === "blocked") && (status === "idle" || status === "done")) ||
          (fallback === "idle" && status === "done");
        if (completed) {
          completionSeq = stateChangeSeq;
        }
      }
      const initial: TrackedHcStatusState = {
        status,
        stateChangeSeq,
        completionSeq,
      };
      this.statusByAddr.set(address, initial);
      return { ...initial, statusChanged: seededDiffers };
    }

    const statusChanged = prev.status !== status;
    let stateChangeSeq = Math.max(prev.stateChangeSeq, turn);
    let completionSeq = prev.completionSeq;

    if (statusChanged) {
      if (stateChangeSeq <= prev.stateChangeSeq) {
        stateChangeSeq = prev.stateChangeSeq + 1;
      }
      const completed =
        ((prev.status === "working" || prev.status === "blocked") && (status === "idle" || status === "done")) ||
        (prev.status === "idle" && status === "done");
      if (completed) {
        completionSeq = stateChangeSeq;
      }
    }
    if ((status === "idle" || status === "done") && turn > 0) {
      completionSeq = completionSeq !== null ? Math.max(completionSeq, turn) : turn;
    }

    const next: TrackedHcStatusState = { status, stateChangeSeq, completionSeq };
    this.statusByAddr.set(address, next);
    return { ...next, statusChanged };
  }

  /**
   * Floor `state_change_seq` and `completion_seq` when `preferHookStatus` is toggled back OFF for a terminal
   * that previously had hook-first counters, updating the tracked status to `fallbackStatus` without regressing
   * counters or spuriously bumping `completionSeq`. Returns `null` when this terminal never used hook-first status
   * (preserving byte-identical flag-off behavior).
   */
  syncFallbackStatus(
    address: string,
    fallbackStatus: AgentStatus,
    turn: number,
  ): TrackedHcStatusState | null {
    const prev = this.statusByAddr.get(address);
    if (!prev) return null;
    const turnCompletion = (fallbackStatus === "idle" || fallbackStatus === "done") && turn > 0 ? turn : null;
    const stateChangeSeq = Math.max(prev.stateChangeSeq, turn);
    const completionSeq =
      turnCompletion !== null
        ? prev.completionSeq !== null
          ? Math.max(prev.completionSeq, turnCompletion)
          : turnCompletion
        : prev.completionSeq;
    const next: TrackedHcStatusState = {
      status: fallbackStatus,
      stateChangeSeq,
      completionSeq,
    };
    this.statusByAddr.set(address, next);
    return next;
  }

  nextRevision(address: string): number {
    const next = (this.revisionByAddr.get(address) ?? 1) + 1;
    this.revisionByAddr.set(address, next);
    return next;
  }

  clear(): void {
    this.revisionByAddr.clear();
    this.pendingLaunches.clear();
    this.lastTtyByAddr.clear();
    this.statusByAddr.clear();
    this.hookProgressByAddr.clear();
    this.hookStaleSettle.clear();
  }
}
