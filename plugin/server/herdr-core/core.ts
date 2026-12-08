import type { BackendCapabilities } from "../backend/pane-backend.js";
import { SharedObserverHub } from "../backend/observer-hub.js";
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
  type PersistentRpcConn,
  resolveHerdrCoreSocketPath,
} from "./transport.js";
import { defaultResolveTty, type HcSpaceDoc, type HerdrCoreSnapshot } from "./parse.js";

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

/** Shared state and construction of `HerdrCoreClient` (split from client.ts; see `HerdrCoreClient`). */
export abstract class HerdrCoreClientCore {
  readonly socketPath: string;
  readonly bin: string;
  protected readonly sessionResolveOpts: HcSessionResolveOptions;
  protected readonly resolveTty: (pid: number) => Promise<string | null>;
  protected readonly readProcessInstanceId?: LocalProcessIdentityReader;
  protected readonly snapshotCacheTtlMs: number;
  protected readonly now: () => number;
  protected readonly reconnectBaseDelayMs: number;
  protected readonly reconnectMaxDelayMs: number;
  private readonly explicitProbes?: AgentProbeTable;
  protected readonly maxBufferBytes: number;
  protected readonly maxEventQueue: number;
  protected readonly revisionByAddr = new Map<string, number>();
  protected readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();
  protected disposed = false;
  protected readonly disposeController = new AbortController();
  protected readonly observerHub = new SharedObserverHub();
  protected readonly lastTtyByAddr = new Map<string, { pid: number; tty: string }>();
  protected rpcConn: PersistentRpcConn | null = null;
  protected snapshotCache: HerdrCoreSnapshot | null = null;
  protected snapshotInFlight: Promise<HerdrCoreSnapshot> | null = null;
  protected spacesCache: { spaces: HcSpaceDoc[]; fetchedAt: number } | null = null;
  protected spacesInFlight: Promise<HcSpaceDoc[]> | null = null;
  protected snapshotGeneration = 0;

  constructor(options: HerdrCoreClientOptions = {}) {
    const env = options.env ?? process.env;
    const home = options.home ?? homedir();
    this.socketPath = resolveHerdrCoreSocketPath({
      socketPath: options.socketPath,
      session: options.session,
      stateDir: options.stateDir,
      home,
      env,
    });
    this.bin = options.bin ?? "herdr-core";
    this.sessionResolveOpts = {
      home,
      env,
      hookStateDir: options.hookStateDir,
      hcStateDir: options.stateDir,
      session: options.session,
      probes: options.probes,
    };
    this.explicitProbes = options.probes;
    this.resolveTty = options.resolveTty ?? defaultResolveTty;
    this.readProcessInstanceId = options.readProcessInstanceId;
    this.snapshotCacheTtlMs = Math.max(0, options.snapshotCacheTtlMs ?? DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS);
    this.now = options.now ?? Date.now;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.maxBufferBytes = Math.max(1, options.maxBufferBytes ?? DEFAULT_HC_MAX_BUFFER_BYTES);
    this.maxEventQueue = Math.max(1, options.maxEventQueue ?? DEFAULT_HC_MAX_EVENT_QUEUE);
  }

  protected getProbes(): AgentProbeTable {
    return this.explicitProbes ?? getDefaultAgentProbes();
  }

  protected effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  capabilities(_paneId?: string): BackendCapabilities {
    return {
      closePane: false,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
    };
  }

  protected pruneAddress(addr: string): void {
    this.revisionByAddr.delete(addr);
    this.pendingLaunches.delete(addr);
    this.lastTtyByAddr.delete(addr);
  }

  protected invalidateSnapshotCache(): void {
    this.snapshotGeneration++;
    this.snapshotCache = null;
    this.snapshotInFlight = null;
    this.spacesCache = null;
    this.spacesInFlight = null;
  }

  protected freshSnapshotCache(): HerdrCoreSnapshot | null {
    if (this.snapshotCacheTtlMs <= 0 || !this.snapshotCache) return null;
    const age = this.now() - this.snapshotCache.fetchedAt;
    return age >= 0 && age < this.snapshotCacheTtlMs ? this.snapshotCache : null;
  }
}
