import type { BackendCapabilities } from "../backend/pane-backend.js";
import type { LocalProcessIdentityReader } from "../backend/process-identity.js";
import { SharedObserverHub } from "../backend/observer-hub.js";
import { homedir } from "node:os";
import { BackendError, type RequestOptions } from "../backend/types.js";
import type { AgentInfo, AgentStatus, PaneInfo, PaneProcessInfo } from "../backend/protocol.js";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import type { RexHookStoreOptions } from "./hooks.js";
import { parseRexPaneTarget } from "./ids.js";
import { DEFAULT_REX_DEBOUNCE_MS, type RexSpawnFn } from "./observer.js";
import {
  DEFAULT_HOST_LIST_CACHE_TTL_MS,
  DEFAULT_LOCAL_CACHE_TTL_MS,
  DEFAULT_PROMPT_ENTER_DELAY_MS,
  DEFAULT_REMOTE_CACHE_TTL_MS,
  DEFAULT_REMOTE_COLD_WAIT_MS,
  DEFAULT_REX_TIMEOUT_MS,
  defaultExecRex,
  defaultReadProcArgv,
  expandHomePath,
  REMOTE_REX_TIMEOUT_MS,
  resolveRexBin,
  REX_BLOCK_EVENT_ARGV_MAX_BYTES,
  type RexExecFn,
} from "./transport.js";
import type { HostSnapshot, RawRexBlock } from "./parse.js";

export interface RexClientOptions {
  /** Path or name of the Superlogical `rex` CLI binary (empty auto-discovers `PATH` and standard Rex install locations). */
  rexBin?: string;
  /** Injectable command runner for offline tests. */
  execRex?: RexExecFn;
  /** Injectable streaming event spawner for offline tests. */
  spawnRex?: RexSpawnFn;
  /** Override `~/.local/state/paseo-mux/rex-sessions` for `$REX_BLOCK` hooks. */
  hookStateDir?: string;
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
  /** Max time a cold remote host refresh blocks the caller before returning cached/empty while warming in background. */
  remoteColdWaitMs?: number;
  /** Cache TTL for `rex hosts list --json` in ms (default 15000ms in production, 0ms with injected `execRex`). */
  hostListCacheTtlMs?: number;
  /** Event reconcile debounce in ms (default 80ms). */
  debounceMs?: number;
  /** Delay between paste event and Enter key on `agent.prompt` (default 80ms). */
  promptEnterDelayMs?: number;
  /** Optional `/proc/<pid>/cmdline` argv enricher (injectable for deterministic tests). */
  readProcArgv?: (pid: number) => Promise<string[] | null>;
  /** Injectable local process instance ID reader (default `/proc/<pid>/stat` or `/bin/ps`). */
  readProcessInstanceId?: LocalProcessIdentityReader;
  /** Process/PID probe table injected from the harness registry (defaults to registered probes). */
  probes?: AgentProbeTable;
}

interface TrackedRexBlockState {
  status: AgentStatus;
  stateChangeSeq: number;
  completionSeq: number | null;
  /** Bumped on local writes (`startAgent`, `agentPrompt`) so a stale pre-write `inspectBlock` cannot clobber post-write state. */
  writeEpoch: number;
}

/**
 * Maintains monotonic per-block `state_change_seq` and `completion_seq` counters across `inspectBlock`,
 * `agentPrompt`, and `startAgent` calls so `TurnTracker` status-evidence logic sees reliable counters on Rex
 * even if a block's PID changes or the block is reconstructed/re-inspected.
 */
class RexBlockStateTracker {
  private readonly states = new Map<string, TrackedRexBlockState>();

  writeEpochOf(paneId: string): number {
    return this.states.get(paneId)?.writeEpoch ?? 0;
  }

  observe(paneId: string, status: AgentStatus, startWriteEpoch?: number): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    if (prev && startWriteEpoch !== undefined && prev.writeEpoch !== startWriteEpoch) {
      // A local write (`agentPrompt` / `startAgent`) ran while this inspection was in flight;
      // preserve the post-write monotonic counters instead of overwriting with stale pre-write state.
      return prev;
    }

    const previousStatus: AgentStatus = prev?.status ?? "unknown";
    const statusChanged = previousStatus !== status;

    let stateChangeSeq = prev?.stateChangeSeq ?? 0;
    let completionSeq = prev?.completionSeq ?? null;

    if (statusChanged) {
      stateChangeSeq += 1;
      const completed =
        ((previousStatus === "working" || previousStatus === "blocked") && (status === "idle" || status === "done")) ||
        (previousStatus === "idle" && status === "done");
      if (completed) {
        completionSeq = stateChangeSeq;
      }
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
      stateChangeSeq: (prev?.stateChangeSeq ?? 0) + 1,
      completionSeq: prev?.completionSeq ?? null,
      writeEpoch: (prev?.writeEpoch ?? 0) + 1,
    };
    this.states.set(paneId, next);
    return next;
  }

  recordPromptSubmitted(paneId: string, minSeq = 0): TrackedRexBlockState {
    const prev = this.states.get(paneId);
    const baseSeq = Math.max(prev?.stateChangeSeq ?? 0, minSeq);
    // Advance `stateChangeSeq` monotonically without forging `status = "working"`: `prompt.ts` reconciles
    // immediately after `agent.prompt`, before the agent's PTY emits OSC 7501 `working`. Forging `working`
    // here would cause that immediate reconcile's pre-turn `idle`/`done` read to look like `working -> idle`
    // and prematurely complete the turn.
    const next: TrackedRexBlockState = {
      status: prev?.status ?? "unknown",
      stateChangeSeq: baseSeq + 1,
      completionSeq: prev?.completionSeq ?? null,
      writeEpoch: (prev?.writeEpoch ?? 0) + 1,
    };
    this.states.set(paneId, next);
    return next;
  }
}

/** Shared state, construction and CLI plumbing of `RexClient` (split from client.ts; see `RexClient`). */
export abstract class RexClientCore {
  protected readonly explicitRexBin: string | null;
  private resolvedRexBin: string | null = null;
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;
  protected readonly baseEnv: NodeJS.ProcessEnv;
  protected readonly execRex: RexExecFn;
  protected readonly spawnRex?: RexSpawnFn;
  protected readonly hookOpts: RexHookStoreOptions;
  protected readonly includeRemoteHosts: boolean;
  protected readonly localCacheTtlMs: number;
  protected readonly remoteCacheTtlMs: number;
  protected readonly remoteColdWaitMs: number;
  protected readonly hostListCacheTtlMs: number;
  protected readonly debounceMs: number;
  protected readonly promptEnterDelayMs: number;
  protected readonly readProcArgv: (pid: number) => Promise<string[] | null>;
  protected readonly readProcessInstanceId?: LocalProcessIdentityReader;
  private readonly explicitProbes?: AgentProbeTable;
  protected readonly customNames = new Map<string, string | null>();
  protected readonly revisionByBlock = new Map<string, number>();
  protected readonly blockStates = new RexBlockStateTracker();
  protected readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();
  protected readonly hostSnapshots = new Map<string, HostSnapshot>();
  protected readonly hostInFlight = new Map<string, Promise<HostSnapshot>>();
  /** Bumped by every write to a host so a fetch that started before the write never caches its pre-write result. */
  protected readonly hostGeneration = new Map<string, number>();
  protected readonly remoteFailureCount = new Map<string, number>();
  protected cachedRemoteHosts: { hosts: string[]; fetchedAt: number } | null = null;
  protected remoteHostsInFlight: Promise<string[]> | null = null;
  protected disposed = false;
  protected readonly disposeController = new AbortController();
  protected readonly activeSubscriptions = new Set<() => void>();
  protected readonly observerHub = new SharedObserverHub();

  constructor(options: RexClientOptions = {}) {
    this.homeDir = options.home ?? homedir();
    this.platform = options.platform ?? process.platform;
    this.explicitRexBin = options.rexBin?.trim() ? expandHomePath(options.rexBin.trim(), this.homeDir) : null;
    this.baseEnv = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };
    const baseExec: RexExecFn =
      options.execRex ??
      defaultExecRex(
        () => this.resolveBin(),
        () => {
          if (!this.explicitRexBin) this.resolvedRexBin = null;
        },
        this.baseEnv,
      );
    this.execRex = (args, execOpts) => {
      const signal = this.effectiveSignal(execOpts?.signal);
      if (signal.aborted) {
        return Promise.reject(new BackendError("aborted", "rex request aborted"));
      }
      return baseExec(args, { ...execOpts, signal });
    };
    this.spawnRex = options.spawnRex;
    this.hookOpts = {
      hookStateDir: options.hookStateDir,
      home: options.home,
      env: options.env,
    };
    this.includeRemoteHosts = options.includeRemoteHosts ?? true;
    const injectedRunner = Boolean(options.execRex);
    this.localCacheTtlMs = options.localCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_LOCAL_CACHE_TTL_MS);
    this.remoteCacheTtlMs = options.remoteCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_REMOTE_CACHE_TTL_MS);
    this.remoteColdWaitMs = options.remoteColdWaitMs ?? (injectedRunner ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REMOTE_COLD_WAIT_MS);
    this.hostListCacheTtlMs = options.hostListCacheTtlMs ?? (injectedRunner ? 0 : DEFAULT_HOST_LIST_CACHE_TTL_MS);
    this.debounceMs = options.debounceMs ?? DEFAULT_REX_DEBOUNCE_MS;
    this.promptEnterDelayMs = options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS;
    this.readProcArgv = options.readProcArgv ?? (injectedRunner ? async () => null : defaultReadProcArgv);
    this.readProcessInstanceId = options.readProcessInstanceId;
    this.explicitProbes = options.probes;
  }

  protected getProbes(): AgentProbeTable {
    return this.explicitProbes ?? getDefaultAgentProbes();
  }

  protected effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  capabilities(_paneId?: string): BackendCapabilities {
    return {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
    };
  }

  protected pruneHostPaneMaps(host: string | null, livePaneIds: ReadonlySet<string>): void {
    const nowMs = Date.now();
    for (const key of this.customNames.keys()) {
      if (parseRexPaneTarget(key)?.host === host && !livePaneIds.has(key)) {
        this.customNames.delete(key);
      }
    }
    for (const key of this.revisionByBlock.keys()) {
      if (parseRexPaneTarget(key)?.host === host && !livePaneIds.has(key)) {
        this.revisionByBlock.delete(key);
      }
    }
    for (const [key, entry] of this.pendingLaunches) {
      if (nowMs - entry.startedAt >= 60_000 || (parseRexPaneTarget(key)?.host === host && !livePaneIds.has(key))) {
        this.pendingLaunches.delete(key);
      }
    }
  }

  protected pruneRemovedRemoteHosts(liveHosts: ReadonlySet<string>): void {
    for (const key of this.hostSnapshots.keys()) {
      if (key && !liveHosts.has(key) && !this.hostInFlight.has(key)) this.hostSnapshots.delete(key);
    }
    for (const key of this.remoteFailureCount.keys()) {
      if (key && !liveHosts.has(key)) this.remoteFailureCount.delete(key);
    }
    for (const key of this.hostGeneration.keys()) {
      if (key && !liveHosts.has(key) && !this.hostInFlight.has(key)) this.hostGeneration.delete(key);
    }
    for (const map of [this.customNames, this.revisionByBlock, this.pendingLaunches] as const) {
      for (const key of map.keys()) {
        const parsedHost = parseRexPaneTarget(key)?.host;
        if (parsedHost && !liveHosts.has(parsedHost)) map.delete(key);
      }
    }
  }

  protected async resolveBin(): Promise<string> {
    if (this.explicitRexBin) return this.explicitRexBin;
    if (this.resolvedRexBin) return this.resolvedRexBin;
    const found = await resolveRexBin({
      home: this.homeDir,
      env: this.baseEnv,
      platform: this.platform,
    });
    if (found) {
      this.resolvedRexBin = found;
      return found;
    }
    return "rex";
  }

  protected invalidateHostCache(host: string | null): void {
    const key = host ?? "";
    this.hostSnapshots.delete(key);
    // Callers arriving after a write must not join a fetch that started before it.
    this.hostInFlight.delete(key);
    this.hostGeneration.set(key, this.generationOf(key) + 1);
    if (host) this.remoteFailureCount.delete(host);
  }

  protected generationOf(key: string): number {
    return this.hostGeneration.get(key) ?? 0;
  }

  protected nextRevision(paneKey: string): number {
    const next = (this.revisionByBlock.get(paneKey) ?? 0) + 1;
    this.revisionByBlock.set(paneKey, next);
    return next;
  }

  protected runServerFor(
    host: string | null,
    args: readonly string[],
    options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number },
  ): Promise<{ stdout: string; stderr: string }> {
    const prefix = host ? ["--autostart=false", "-S", host] : ["--autostart=false"];
    const timeoutMs = options?.timeoutMs ?? (host ? REMOTE_REX_TIMEOUT_MS : DEFAULT_REX_TIMEOUT_MS);
    return this.execRex([...prefix, ...args], {
      ...options,
      timeoutMs,
      env: this.baseEnv,
    });
  }

  /**
   * `rex api call block.event`: small params stay a positional JSON argument (supported by every Rex CLI);
   * params over {@link REX_BLOCK_EVENT_ARGV_MAX_BYTES} are passed as `-` + stdin to avoid `E2BIG`. A Rex CLI
   * without stdin params support fails that large call with an explicit `payload_too_large` error instead.
   */
  protected async callBlockEvent(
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

  protected warmRemoteHostsInBackground(): void {
    if (this.disposed || !this.includeRemoteHosts || this.remoteCacheTtlMs <= 0) return;
    void this.rawListRemoteHosts({ signal: this.disposeController.signal })
      .then((hosts) => {
        if (this.disposed) return;
        for (const host of hosts) {
          const cached = this.hostSnapshots.get(host);
          if (!cached || Date.now() - cached.fetchedAt >= this.remoteCacheTtlMs) {
            void this.startRemoteHostFetch(host);
          }
        }
      })
      .catch(() => undefined);
  }

  // Implemented by a later layer (split of the former single class; see client.ts).
  protected abstract startRemoteHostFetch(host: string): Promise<HostSnapshot>;
  protected abstract inspectBlock(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ pane: PaneInfo; agent: AgentInfo | null; proc: PaneProcessInfo }>;
  protected abstract rawListRemoteHosts(options: RequestOptions): Promise<string[]>;
}
