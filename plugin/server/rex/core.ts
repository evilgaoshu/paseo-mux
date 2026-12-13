import type { LocalProcessIdentityReader } from "../backend/process-identity.js";
import { homedir } from "node:os";
import type { DisposeScope } from "../backend/dispose-scope.js";
import { BackendError } from "../backend/types.js";
import type { AgentStatus } from "../backend/protocol.js";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import {
  HookStatusResolutionTracker,
  isPreferHookStatusEnabled,
  type PreferHookStatusSetting,
} from "../backend/hook-status.js";
import { createLogger } from "../log.js";
import type { RexHookStoreOptions } from "./hooks.js";
import { parseRexPaneTarget } from "./ids.js";
import {
  DEFAULT_REX_DEBOUNCE_MS,
  DEFAULT_REX_SAFETY_RECONCILE_INTERVAL_MS,
  type RexSpawnFn,
} from "./observer.js";
import {
  DEFAULT_HOST_LIST_CACHE_TTL_MS,
  DEFAULT_LOCAL_CACHE_TTL_MS,
  DEFAULT_PROMPT_ENTER_DELAY_MS,
  DEFAULT_REMOTE_CACHE_TTL_MS,
  DEFAULT_REMOTE_COLD_WAIT_MS,
  DEFAULT_REMOTE_MAX_STALE_MS,
  DEFAULT_REX_TIMEOUT_MS,
  defaultExecRex,
  defaultReadProcArgv,
  defaultReadProcTty,
  expandHomePath,
  MAX_REMOTE_STALE_FAILURES,
  REMOTE_REX_TIMEOUT_MS,
  REX_ABORT_MESSAGE,
  resolveRexBin,
  REX_BLOCK_EVENT_ARGV_MAX_BYTES,
  type RexExecFn,
} from "./transport.js";

const statusLog = createLogger("status");

export interface RexClientOptions {
  /** Path or name of the Superlogical `rex` CLI binary (empty auto-discovers `PATH` and standard Rex install locations). */
  rexBin?: string;
  /** Injectable command runner for offline tests. */
  execRex?: RexExecFn;
  /** Injectable streaming event spawner for offline tests. */
  spawnRex?: RexSpawnFn;
  /** Override `~/.local/state/paseo-mux/rex-sessions` for `$REX_BLOCK` hooks. */
  hookStateDir?: string;
  /** Override `~/.local/state/paseo-mux/rex-events` for local lifecycle hook events. */
  hookEventsDir?: string;
  /** Override home directory for tests. */
  home?: string;
  /** Override environment variables for tests. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Override platform for binary discovery tests. */
  platform?: NodeJS.Platform;
  /** Discover configured remote Rex hosts via `rex hosts list --json` (default `true`). */
  includeRemoteHosts?: boolean;
  /** Snapshot cache TTL for local host in ms (default 1500ms in production, 0ms with injected `execRex`). */
  localCacheTtlMs?: number;
  /** Snapshot cache TTL for remote hosts in ms (default 15000ms in production, 0ms with injected `execRex`). */
  remoteCacheTtlMs?: number;
  /** Max age (ms) stale remote snapshot or preserved block data may be served before degrading (default 60000ms). */
  remoteMaxStaleMs?: number;
  /** Max time a cold remote host refresh blocks the caller before returning cached/empty while warming in background. */
  remoteColdWaitMs?: number;
  /** Clock in ms (for deterministic tests; defaults to `Date.now`). */
  now?: () => number;
  /** Cache TTL for `rex hosts list --json` in ms (default 15000ms in production, 0ms with injected `execRex`). */
  hostListCacheTtlMs?: number;
  /** Event reconcile debounce in ms (default 80ms). */
  debounceMs?: number;
  /**
   * Minimum ms between full host snapshot reconciles on push observers
   * (default: 1500ms local / 5000ms remote capped by cache TTL, 0ms with injected `execRex` unless explicitly set).
   */
  minReconcileIntervalMs?: number;
  /**
   * Periodic full-reconcile safety-net interval in ms (default 60000ms; 0 disables).
   */
  safetyReconcileIntervalMs?: number;
  /** Delay between paste event and Enter key on `agent.prompt` (default 80ms). */
  promptEnterDelayMs?: number;
  /** Optional local argv enricher (`/proc/<pid>/cmdline` on Linux, `sharedPsTableCache` on macOS/POSIX; injectable for tests). */
  readProcArgv?: (pid: number) => Promise<string[] | null>;
  /** Optional local TTY resolver (`/proc/<pid>/fd/0` on Linux, `sharedPsTableCache` on macOS/POSIX; injectable for tests). */
  readProcTty?: (pid: number) => Promise<string | null>;
  /** Injectable local process instance ID reader (default `/proc/<pid>/stat` or `/bin/ps`). */
  readProcessInstanceId?: LocalProcessIdentityReader;
  /** Injectable local process start-time reader (ms since epoch) for hook event validation. */
  readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  /** Experimental opt-in (default `false`): prefer validated local lifecycle hook events over OSC 7501 status. */
  preferHookStatus?: PreferHookStatusSetting;
  /** Bounded timeout (ms) for hook-first status reads (default 500ms; `0` disables). */
  hookStatusTimeoutMs?: number;
  /** Process/PID probe table injected from the harness registry (defaults to registered probes). */
  probes?: AgentProbeTable;
}

interface TrackedRexBlockState {
  status: AgentStatus;
  stateChangeSeq: number;
  completionSeq: number | null;
  /**
   * Taken from a tracker-wide clock on local writes (`startAgent`, `agentPrompt`) so a stale pre-write `inspectBlock`
   * cannot clobber post-write state; never reused, even by an entry re-created after eviction.
   */
  writeEpoch: number;
}

/**
 * Maintains monotonic per-block `state_change_seq` and `completion_seq` counters across `inspectBlock`,
 * `agentPrompt`, and `startAgent` calls so `TurnTracker` status-evidence logic sees reliable counters on Rex
 * even if a block's PID changes or the block is reconstructed/re-inspected.
 *
 * `RexBlockRegistry` evicts the entries of departed blocks when a snapshot reconciles. So that a block id which
 * comes back still never sees its counters regress, eviction raises a floor that every new entry counts up from.
 */
class RexBlockStateTracker {
  private readonly states = new Map<string, TrackedRexBlockState>();
  /** The highest `stateChangeSeq` of any evicted entry (`completionSeq` never exceeds it, so this covers both). */
  private evictedSeqFloor = 0;
  private writeClock = 0;

  get size(): number {
    return this.states.size;
  }

  keys(): IterableIterator<string> {
    return this.states.keys();
  }

  delete(paneId: string): boolean {
    const state = this.states.get(paneId);
    if (!state) return false;
    this.evictedSeqFloor = Math.max(this.evictedSeqFloor, state.stateChangeSeq);
    return this.states.delete(paneId);
  }

  clear(): void {
    for (const paneId of [...this.states.keys()]) this.delete(paneId);
  }

  writeEpochOf(paneId: string): number {
    return this.states.get(paneId)?.writeEpoch ?? 0;
  }

  observe(
    paneId: string,
    status: AgentStatus,
    startWriteEpoch?: number,
    options?: { stale?: boolean; rule?: string },
  ): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    if (prev && startWriteEpoch !== undefined && prev.writeEpoch !== startWriteEpoch) {
      // A local write (`agentPrompt` / `startAgent`) ran while this inspection was in flight;
      // preserve the post-write monotonic counters instead of overwriting with stale pre-write state.
      return prev;
    }
    if (options?.stale && prev) {
      // Preserved stale probe data must not advance status or completion counters.
      return prev;
    }

    const previousStatus: AgentStatus = prev?.status ?? "unknown";
    const statusChanged = previousStatus !== status;

    let stateChangeSeq = prev?.stateChangeSeq ?? this.evictedSeqFloor;
    let completionSeq = prev?.completionSeq ?? null;

    if (statusChanged) {
      stateChangeSeq += 1;
      const completed =
        ((previousStatus === "working" || previousStatus === "blocked") && (status === "idle" || status === "done")) ||
        (previousStatus === "idle" && status === "done");
      if (completed) {
        completionSeq = stateChangeSeq;
      }
      statusLog.debug(
        "rex_status_classified",
        { paneId, prevStatus: previousStatus, status, rule: options?.rule ?? "unknown" },
        { key: `rex:${paneId}` },
      );
    }

    const next: TrackedRexBlockState = {
      status,
      stateChangeSeq,
      completionSeq,
      writeEpoch: prev?.writeEpoch ?? 0,
    };
    this.states.set(paneId, next);
    return next;
  }

  recordLaunch(paneId: string): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    const next: TrackedRexBlockState = {
      status: "unknown",
      stateChangeSeq: (prev?.stateChangeSeq ?? this.evictedSeqFloor) + 1,
      completionSeq: prev?.completionSeq ?? null,
      writeEpoch: ++this.writeClock,
    };
    this.states.set(paneId, next);
    return next;
  }

  recordPromptSubmitted(paneId: string, minSeq = 0): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    const baseSeq = Math.max(prev?.stateChangeSeq ?? this.evictedSeqFloor, minSeq);
    // Advance `stateChangeSeq` monotonically without forging `status = "working"`: `prompt.ts` reconciles
    // immediately after `agent.prompt`, before the agent's PTY emits OSC 7501 `working`. Forging `working`
    // here would cause that immediate reconcile's pre-turn `idle`/`done` read to look like `working -> idle`
    // and prematurely complete the turn.
    const next: TrackedRexBlockState = {
      status: prev?.status ?? "unknown",
      stateChangeSeq: baseSeq + 1,
      completionSeq: prev?.completionSeq ?? null,
      writeEpoch: ++this.writeClock,
    };
    this.states.set(paneId, next);
    return next;
  }
}

/** Resolved, read-only settings shared by the `RexClient` collaborators. */
export interface RexCoreConfig {
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly explicitRexBin: string | null;
  readonly baseEnv: NodeJS.ProcessEnv;
  /** The injected command runner (tests); without one the transport builds the default runner. */
  readonly injectedExecRex?: RexExecFn;
  readonly spawnRex?: RexSpawnFn;
  readonly hookOpts: RexHookStoreOptions;
  readonly includeRemoteHosts: boolean;
  readonly localCacheTtlMs: number;
  readonly remoteCacheTtlMs: number;
  readonly remoteMaxStaleMs: number;
  readonly remoteColdWaitMs: number;
  readonly hostListCacheTtlMs: number;
  readonly now: () => number;
  readonly debounceMs: number;
  readonly minReconcileIntervalMs?: number;
  readonly safetyReconcileIntervalMs: number;
  readonly promptEnterDelayMs: number;
  readonly readProcArgv: (pid: number) => Promise<string[] | null>;
  readonly readProcTty: (pid: number) => Promise<string | null>;
  readonly readProcessInstanceId?: LocalProcessIdentityReader;
  readonly readProcessStartTimeMs?: (pid: number) => Promise<number | null>;
  readonly hookStatusTimeoutMs?: number;
  readonly hookResolution: HookStatusResolutionTracker;
  /** Whether opt-in hook-first status detection is currently enabled. */
  preferHookStatus(): boolean;
  /** The injected probe table, else the registered default (resolved on every call). */
  getProbes(): AgentProbeTable;
}

export function resolveRexCoreConfig(options: RexClientOptions = {}): RexCoreConfig {
  const homeDir = options.home ?? homedir();
  const injectedRunner = Boolean(options.execRex);
  const explicitProbes = options.probes;
  const preferHookStatusSetting = options.preferHookStatus;
  const remoteCacheTtlMs = options.remoteCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_REMOTE_CACHE_TTL_MS);
  const remoteMaxStaleMs =
    options.remoteMaxStaleMs !== undefined
      ? Math.max(0, options.remoteMaxStaleMs)
      : Math.max(DEFAULT_REMOTE_MAX_STALE_MS, remoteCacheTtlMs * MAX_REMOTE_STALE_FAILURES);
  return {
    homeDir,
    platform: options.platform ?? process.platform,
    explicitRexBin: options.rexBin?.trim() ? expandHomePath(options.rexBin.trim(), homeDir) : null,
    baseEnv: { ...(options.env ?? process.env), REX_AUTOSTART: "0" },
    injectedExecRex: options.execRex,
    spawnRex: options.spawnRex,
    hookOpts: {
      hookStateDir: options.hookStateDir,
      hookEventsDir: options.hookEventsDir,
      home: options.home,
      env: options.env,
    },
    includeRemoteHosts: options.includeRemoteHosts ?? true,
    localCacheTtlMs: options.localCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_LOCAL_CACHE_TTL_MS),
    remoteCacheTtlMs,
    remoteMaxStaleMs,
    remoteColdWaitMs: options.remoteColdWaitMs ?? (injectedRunner ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REMOTE_COLD_WAIT_MS),
    hostListCacheTtlMs: options.hostListCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_HOST_LIST_CACHE_TTL_MS),
    now: options.now ?? Date.now,
    debounceMs: options.debounceMs ?? DEFAULT_REX_DEBOUNCE_MS,
    minReconcileIntervalMs: options.minReconcileIntervalMs,
    safetyReconcileIntervalMs: options.safetyReconcileIntervalMs ?? DEFAULT_REX_SAFETY_RECONCILE_INTERVAL_MS,
    promptEnterDelayMs: options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS,
    readProcArgv: options.readProcArgv ?? (injectedRunner ? async () => null : defaultReadProcArgv),
    readProcTty: options.readProcTty ?? (injectedRunner ? async () => null : defaultReadProcTty),
    readProcessInstanceId: options.readProcessInstanceId,
    readProcessStartTimeMs: options.readProcessStartTimeMs,
    hookStatusTimeoutMs: options.hookStatusTimeoutMs,
    hookResolution: new HookStatusResolutionTracker(),
    preferHookStatus: () => isPreferHookStatusEnabled(preferHookStatusSetting),
    getProbes: () => explicitProbes ?? getDefaultAgentProbes(),
  };
}

/** Per-block bookkeeping: custom names, revisions, status sequence counters and pending launches. */
export class RexBlockRegistry {
  readonly customNames = new Map<string, string | null>();
  /**
   * The raw Rex `block.label` observed when `customNames` was set locally, so a subsequent external rename in Rex
   * (where `block.label` changes to a different value) takes precedence instead of being shadowed indefinitely.
   */
  readonly customNameBaseLabel = new Map<string, string>();
  readonly revisionByBlock = new Map<string, number>();
  readonly blockStates = new RexBlockStateTracker();
  readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();
  /**
   * Foreground PID for which this Rex block has already observed a live OSC 7577 resume record or an explicit
   * `program_resume_changed` event. Lets `resolveBlockSessionRef` distinguish cold-start `[]` (keep launch `argv`)
   * from post-`/new` `[]` (suppress stale launch `argv`).
   */
  readonly liveResumePidByBlock = new Map<string, number>();
  /** Hosts (`""` = local) known not to support `program_resume_records` (`api_revision < 24` or `method_not_found`). */
  readonly hostResumeUnsupported = new Set<string>();
  /** Whether the local Rex server was started with `--restore=false`, or `null` when unknown. */
  localRestoreDisabled: boolean | null = null;

  /** Every per-block store; all are keyed by Rex pane id. */
  private stores(): ReadonlyArray<{ keys(): Iterable<string>; delete(key: string): boolean; clear(): void }> {
    return [
      this.customNames,
      this.customNameBaseLabel,
      this.revisionByBlock,
      this.blockStates,
      this.pendingLaunches,
      this.liveResumePidByBlock,
    ];
  }

  private dropKeys(shouldDrop: (key: string) => boolean): void {
    for (const store of this.stores()) {
      for (const key of [...store.keys()]) {
        if (shouldDrop(key)) store.delete(key);
      }
    }
  }

  /** Drop all per-block entries for a single closed pane (preserving monotonic seq floor). */
  evictBlock(paneId: string): void {
    for (const store of this.stores()) {
      store.delete(paneId);
    }
  }

  /** Drop entries of `host` whose block is gone, and pending launches (of any host) older than 60s. */
  pruneHost(host: string | null, livePaneIds: ReadonlySet<string>): void {
    const nowMs = Date.now();
    for (const [key, entry] of this.pendingLaunches) {
      if (nowMs - entry.startedAt >= 60_000) this.pendingLaunches.delete(key);
    }
    this.dropKeys((key) => parseRexPaneTarget(key)?.host === host && !livePaneIds.has(key));
  }

  /** Drop entries of remote hosts that are no longer configured. */
  pruneRemovedHosts(liveHosts: ReadonlySet<string>): void {
    this.dropKeys((key) => {
      const parsedHost = parseRexPaneTarget(key)?.host;
      return Boolean(parsedHost && !liveHosts.has(parsedHost));
    });
    for (const host of [...this.hostResumeUnsupported]) {
      if (host && !liveHosts.has(host)) this.hostResumeUnsupported.delete(host);
    }
  }

  nextRevision(paneKey: string): number {
    const next = (this.revisionByBlock.get(paneKey) ?? 0) + 1;
    this.revisionByBlock.set(paneKey, next);
    return next;
  }

  /** Dispose: drop every per-block entry, the status counters included. */
  clear(): void {
    for (const store of this.stores()) store.clear();
    this.hostResumeUnsupported.clear();
    this.localRestoreDisabled = null;
  }
}

/**
 * Inspect a local Rex server process's `argv` for `--restore` boolean flags before `--`.
 * Returns `true` when the last `--restore` flag disables restore (`--restore=false|0|f`),
 * `false` when restore is enabled (default or `--restore` / `--restore=true|1|t`),
 * or `null` when `argv` is unavailable or contains an unrecognised `--restore=` value.
 */
export function parseRexServerRestoreDisabled(argv: readonly string[] | null | undefined): boolean | null {
  if (!argv || argv.length === 0) return null;
  let disabled: boolean | null = false;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token === "--restore") {
      disabled = false;
      continue;
    }
    if (token.startsWith("--restore=")) {
      const value = token.slice("--restore=".length).trim().toLowerCase();
      if (value === "false" || value === "0" || value === "f") {
        disabled = true;
      } else if (value === "true" || value === "1" || value === "t") {
        disabled = false;
      } else {
        disabled = null;
      }
    }
  }
  return disabled;
}

/** `rex` binary discovery and CLI invocation (`--autostart=false`, `-S <host>`, per-host timeouts, dispose signal). */
export class RexTransport {
  readonly execRex: RexExecFn;
  private resolvedRexBin: string | null = null;
  private readonly config: RexCoreConfig;

  constructor(deps: { config: RexCoreConfig; scope: DisposeScope }) {
    const { config, scope } = deps;
    this.config = config;
    const baseExec: RexExecFn =
      config.injectedExecRex ??
      defaultExecRex(
        () => this.resolveBin(),
        () => {
          if (!this.config.explicitRexBin) this.resolvedRexBin = null;
        },
        config.baseEnv,
      );
    this.execRex = (args, execOpts) => {
      const signal = scope.effectiveSignal(execOpts?.signal);
      if (signal.aborted) {
        return Promise.reject(scope.abortError(REX_ABORT_MESSAGE, signal));
      }
      return baseExec(args, { ...execOpts, signal }).catch((error) => {
        if (
          scope.disposed &&
          ((error instanceof BackendError && error.code === "aborted") ||
            (error instanceof Error &&
              (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR")))
        ) {
          throw scope.abortError(REX_ABORT_MESSAGE, signal);
        }
        throw error;
      });
    };
  }

  async resolveBin(): Promise<string> {
    if (this.config.explicitRexBin) return this.config.explicitRexBin;
    if (this.resolvedRexBin) return this.resolvedRexBin;
    const found = await resolveRexBin({
      home: this.config.homeDir,
      env: this.config.baseEnv,
      platform: this.config.platform,
    });
    if (found) {
      this.resolvedRexBin = found;
      return found;
    }
    return "rex";
  }

  runServerFor(
    host: string | null,
    args: readonly string[],
    options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number },
  ): Promise<{ stdout: string; stderr: string }> {
    const prefix = host ? ["--autostart=false", "-S", host] : ["--autostart=false"];
    const timeoutMs = options?.timeoutMs ?? (host ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REX_TIMEOUT_MS);
    return this.execRex([...prefix, ...args], {
      ...options,
      timeoutMs,
      env: this.config.baseEnv,
    });
  }

  /**
   * `rex api call block.event`: small params stay a positional JSON argument (supported by every Rex CLI);
   * params over {@link REX_BLOCK_EVENT_ARGV_MAX_BYTES} are passed as `-` + stdin to avoid `E2BIG`. A Rex CLI
   * without stdin params support fails that large call with an explicit `payload_too_large` error instead.
   */
  async callBlockEvent(
    block: { host: string | null; sessionId: string },
    eventJson: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const bytes = Buffer.byteLength(eventJson, "utf8");
    if (bytes <= REX_BLOCK_EVENT_ARGV_MAX_BYTES) {
      await this.runServerFor(block.host, ["api", "call", "-s", block.sessionId, "block.event", eventJson], { signal });
      return;
    }
    try {
      await this.runServerFor(block.host, ["api", "call", "-s", block.sessionId, "block.event", "-"], {
        stdin: eventJson,
        signal,
      });
    } catch (error) {
      if (error instanceof BackendError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new BackendError(
        "payload_too_large",
        `Rex block.event payload is ${bytes} bytes (over ${REX_BLOCK_EVENT_ARGV_MAX_BYTES}); passing it via stdin failed, ` +
          `this rex CLI may not support stdin params for \`api call\`: ${detail}`,
      );
    }
  }
}
