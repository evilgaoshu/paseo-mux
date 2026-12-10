import type { LocalProcessIdentityReader } from "../backend/process-identity.js";
import { homedir } from "node:os";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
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
  /** Host home/env overrides (for tests). */
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Injectable TTY resolver for Linux `/proc/<pid>/fd/0` lookup (for deterministic tests). */
  resolveTty?: (pid: number) => Promise<string | null>;
  /** Injectable local process instance ID reader (default `/proc/<pid>/stat` or `/bin/ps`). */
  readProcessInstanceId?: LocalProcessIdentityReader;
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
  readonly snapshotCacheTtlMs: number;
  readonly now: () => number;
  readonly reconnectBaseDelayMs: number;
  readonly reconnectMaxDelayMs: number;
  readonly maxBufferBytes: number;
  readonly maxEventQueue: number;
  /** The injected probe table, else the registered default (resolved on every call). */
  getProbes(): AgentProbeTable;
}

export function resolveHerdrCoreConfig(options: HerdrCoreClientOptions = {}): HerdrCoreConfig {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const explicitProbes = options.probes;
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
      hcStateDir: options.stateDir,
      session: options.session,
      probes: options.probes,
    },
    resolveTty: options.resolveTty ?? defaultResolveTty,
    readProcessInstanceId: options.readProcessInstanceId,
    snapshotCacheTtlMs: Math.max(0, options.snapshotCacheTtlMs ?? DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS),
    now: options.now ?? Date.now,
    reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxDelayMs: options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS,
    maxBufferBytes: Math.max(1, options.maxBufferBytes ?? DEFAULT_HC_MAX_BUFFER_BYTES),
    maxEventQueue: Math.max(1, options.maxEventQueue ?? DEFAULT_HC_MAX_EVENT_QUEUE),
    getProbes: () => explicitProbes ?? getDefaultAgentProbes(),
  };
}

/** The client's dispose flag and abort signal; every request signal is combined with it. */
export class HcDisposeScope {
  disposed = false;
  private readonly disposeController = new AbortController();

  effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  dispose(reason: unknown): void {
    this.disposed = true;
    this.disposeController.abort(reason);
  }
}

/** Per-terminal-address bookkeeping: revisions, pending launches and the last resolved TTY. */
export class HcAddressState {
  readonly revisionByAddr = new Map<string, number>();
  readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();
  readonly lastTtyByAddr = new Map<string, { pid: number; tty: string }>();

  prune(addr: string): void {
    this.revisionByAddr.delete(addr);
    this.pendingLaunches.delete(addr);
    this.lastTtyByAddr.delete(addr);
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
  }
}
