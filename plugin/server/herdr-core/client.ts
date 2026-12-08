import {
  dispatchBackendRequest,
  type BackendCapabilities,
  type BackendMethod,
  type BackendParams,
  type BackendResults,
  type GuardedSendKeysOptions,
  type PaneBackend,
} from "../backend/pane-backend.js";
import { SharedObserverHub } from "../backend/observer-hub.js";
import {
  buildLocalProcessIdentity,
  buildRemoteProcessIdentity,
  type LocalProcessIdentityReader,
} from "../backend/process-identity.js";
import { remoteHostOf } from "../../shared/remote.js";
import { runBestEffortGuardedSendKeys } from "../backend/guarded-write.js";
import { readlink } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { getDefaultAgentProbes, type AgentProbeTable } from "../backend/agent-probes.js";
import { listHookIntegrations } from "../backend/hook-store.js";
import {
  mapAgentExecutable,
  posixQuote,
  rollupStatus,
  sanitizeBracketedText,
  stripAnsi,
} from "../backend/shell-quote.js";
import { BackendError, type AgentPromptParams, type BackendSubscription, type RequestOptions, type SubscriptionDescriptor, type SubscriptionEventEnvelope } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  AgentStatus,
  GuardedSendKeysResult,
  IntegrationListResult,
  PaneInfo,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { isShellForeground } from "../shell.js";
import {
  hcAttachArgs,
  hcAttachCommand,
  HC_ID_PREFIX,
  isHerdrCoreId,
  isRemoteHcAddress,
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
} from "./ids.js";
import { hcCoreStateDir, resolveHcSessionRef, type HcSessionResolveOptions } from "./session-resolve.js";

export {
  hcAttachArgs,
  hcAttachCommand,
  HC_ID_PREFIX,
  isHerdrCoreId,
  isRemoteHcAddress,
  parseHcPaneId,
  parseHcTabId,
  parseHcWorkspaceId,
  toHcPaneId,
  toHcTabId,
  toHcWorkspaceId,
};

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const PROMPT_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 5000;
/** Default TTL (ms) for caching `HerdrCoreClient` snapshots and serving `pane.process_info({ cached: true })`. */
export const DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS = 1200;
/**
 * Default maximum bytes buffered for a single `herdr-core` line/frame stream before disconnecting cleanly.
 * Matches Rex's capture limit: a 2000-line `terminal.read` with JSON-escaped ANSI can exceed 4 MiB.
 */
export const DEFAULT_HC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** Default maximum queued lines in a `herdr-core` event subscription before disconnecting to resync cleanly. */
export const DEFAULT_HC_MAX_EVENT_QUEUE = 1024;
const DEFAULT_SPACE_ID = "default";
const DEFAULT_TAB_ID = "main";
const DEFAULT_ATTACH_COLS = 200;
const DEFAULT_ATTACH_ROWS = 120;

/** Binary frame kinds for `herdr-core` framed connections (`hello { framed: true }`). */
export const HC_FRAME_KIND = {
  DATA: 0,
  CREDIT: 1,
  CLOSE: 2,
  RESIZE: 3,
  FOCUS: 4,
  FACTS: 5,
  AUTOMATIC_INPUT: 6,
} as const;

/** Encode one `herdr-core` binary frame: `[channel u32 LE][kind u8][len u32 LE][payload]`. */
export function encodeHcFrame(channel: number, kind: number, payload: Uint8Array = new Uint8Array(0)): Buffer {
  const buf = Buffer.allocUnsafe(9 + payload.byteLength);
  buf.writeUInt32LE(channel >>> 0, 0);
  buf.writeUInt8(kind & 0xff, 4);
  buf.writeUInt32LE(payload.byteLength >>> 0, 5);
  if (payload.byteLength > 0) {
    buf.set(payload, 9);
  }
  return buf;
}

const RAW_HC_HASH_RE = /^(?:sp|tb)[0-9a-f]{12,}$/i;
const SHELL_PS1_TITLE_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*(?:~|\/)/;
const GENERIC_STATUS_MSG_RE = /^(?:idle|working|done|ready|waiting|running|blocked|thinking|busy)\.?$/i;

function isRawHcHashId(value: string | null | undefined): boolean {
  return typeof value === "string" && RAW_HC_HASH_RE.test(value.trim());
}

function cleanHcLabel(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || isRawHcHashId(trimmed)) return undefined;
  return trimmed;
}

/** Parse `herdr-core` terminal `labels.where` (`"<spaceName> / <tabLabel>"`) into clean non-hash labels. */
export function parseHcWhereLabel(where: string | null | undefined): { spaceLabel?: string; tabLabel?: string } {
  const trimmed = where?.trim();
  if (!trimmed) return {};
  const sep = trimmed.indexOf(" / ");
  if (sep > 0) {
    const spaceLabel = cleanHcLabel(trimmed.slice(0, sep));
    const tabLabel = cleanHcLabel(trimmed.slice(sep + 3));
    return { ...(spaceLabel ? { spaceLabel } : {}), ...(tabLabel ? { tabLabel } : {}) };
  }
  const spaceLabel = cleanHcLabel(trimmed);
  return spaceLabel ? { spaceLabel } : {};
}

function isShellPs1Title(value: string): boolean {
  return SHELL_PS1_TITLE_RE.test(value);
}

function pickHcTitle(term: HcTerminal, name: string | null): string | null {
  const statusTitle = term.status?.title?.trim() || null;
  if (statusTitle) return statusTitle;
  const statusMsg = term.status?.msg?.trim() || null;
  if (statusMsg && !GENERIC_STATUS_MSG_RE.test(statusMsg)) return statusMsg;
  const termTitle = term.title?.trim() || null;
  if (termTitle && !isShellPs1Title(termTitle)) return termTitle;
  return name || termTitle || null;
}

function folderLabelFromPanes(panes: readonly PaneInfo[]): string | undefined {
  for (const pane of panes) {
    const dir = pane.foreground_cwd ?? pane.cwd;
    if (!dir) continue;
    const base = basename(dir.replace(/\/+$/, ""));
    if (base && base !== "/" && !isRawHcHashId(base)) return base;
  }
  return undefined;
}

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

interface HerdrCoreSnapshot {
  panes: PaneInfo[];
  agents: AgentInfo[];
  whereLabels: { spaces: Map<string, string>; tabs: Map<string, string> };
  terminalsByPaneId: Map<string, HcTerminal>;
  processByPaneId: Map<string, PaneProcessInfo>;
  fetchedAt: number;
}

export interface HerdrCoreStatusInfo {
  available: boolean;
  socketPath: string;
  version: string | null;
  liveTerminals: number;
  diagnostic?: string;
}

interface HcForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

interface HcStatus {
  app?: string;
  state: string;
  kind?: string | null;
  msg?: string;
  progress?: number | null;
  title?: string;
}

interface HcTerminal {
  address: string;
  identity?: string;
  name?: string | null;
  pid?: number | null;
  cwd?: string;
  cols?: number;
  rows?: number;
  state?: string;
  turn?: number;
  status_ms?: number | null;
  title?: string | null;
  labels?: Record<string, string>;
  reported?: boolean;
  keep?: boolean;
  foreground?: HcForeground | null;
  status?: HcStatus | null;
}

interface HcSpaceDoc {
  id: string;
  name?: string;
  folder?: string;
  tabs?: Array<{ id: string; name?: string }>;
}

interface JsonRpcResponse {
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: { kind?: string; hint?: string } };
  method?: string;
  params?: Record<string, unknown>;
}

const IDEMPOTENT_RPC_METHODS = new Set([
  "server.status",
  "terminal.list",
  "terminal.get",
  "terminal.read",
  "doc.get",
]);

class RpcTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RpcTransportError";
  }
}

interface PendingRpc {
  id: number;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface PersistentRpcConn {
  socket: Socket;
  buffer: string;
  /** UTF-8 byte length of the unterminated tail held in `buffer` (capped at maxBufferBytes). */
  bufferBytes: number;
  ready: Promise<void>;
  isReady: boolean;
  closed: boolean;
  /** Set after a request timed out while others were in flight: no new requests; closed once drained. */
  retiring: boolean;
  nextId: number;
  completedCount: number;
  waiters: number;
  pending: Map<number, PendingRpc>;
  failAll: (err: unknown) => void;
}

function expandHomePrefix(value: string, home: string): string {
  return value.startsWith("~/") ? join(home, value.slice(2)) : value;
}

/**
 * Resolve the `herdr-core` Unix socket path matching `hc`'s own precedence:
 * `opts.socketPath` > `HC_SOCKET` > `${XDG_RUNTIME_DIR}/herdr-core/${session}.sock` >
 * `${XDG_STATE_HOME || ~/.local/state}/herdr-core/${session}/${session}.sock`
 * (the state-dir layout used on macOS and whenever `XDG_RUNTIME_DIR` is unset).
 */
export function resolveHerdrCoreSocketPath(opts: {
  socketPath?: string;
  session?: string;
  stateDir?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
} = {}): string {
  const home = opts.home ?? homedir();
  if (opts.socketPath?.trim()) return expandHomePrefix(opts.socketPath.trim(), home);
  const env = opts.env ?? process.env;
  if (env.HC_SOCKET?.trim()) return expandHomePrefix(env.HC_SOCKET.trim(), home);
  const session = opts.session?.trim() || env.HC_SESSION?.trim() || "default";
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) return join(expandHomePrefix(runtimeDir, home), "herdr-core", `${session}.sock`);
  const stateDir = hcCoreStateDir({
    hcStateDir: opts.stateDir,
    home,
    env,
    session,
  });
  return join(stateDir, `${session}.sock`);
}

async function defaultResolveTty(pid: number): Promise<string | null> {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const target = await readlink(`/proc/${pid}/fd/0`);
    return target.startsWith("/dev/pts/") || target.startsWith("/dev/tty") ? target : null;
  } catch {
    return null;
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new BackendError("aborted", "herdr-core request aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new BackendError("aborted", "herdr-core request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Normalize `herdr-core` OSC 7501 `status.app` names to canonical backend/paseo-mux agent kinds. */
export function mapHcAppToAgentKind(
  app: string | null | undefined,
  probes: AgentProbeTable = getDefaultAgentProbes(),
): string | null {
  return probes.mapAppHint(app);
}

/** Map `herdr-core` status word (`idle|working|done|blocked|error`) to the backend `AgentStatus`. */
export function mapHcStatusState(status: HcStatus | null | undefined): AgentStatus {
  switch (status?.state) {
    case "idle":
      return "idle";
    case "working":
      return "working";
    case "blocked":
      return "blocked";
    case "done":
      return "done";
    default:
      return "unknown";
  }
}

function buildProcessInfo(term: HcTerminal, tty: string | null): PaneProcessInfo {
  const paneId = toHcPaneId(term.address);
  const fg = term.foreground;
  return {
    pane_id: paneId,
    shell_pid: typeof term.pid === "number" && term.pid > 0 ? term.pid : null,
    foreground_process_group_id: fg ? fg.pid : typeof term.pid === "number" && term.pid > 0 ? term.pid : null,
    tty,
    foreground_processes: fg
      ? [
          {
            pid: fg.pid,
            name: fg.name,
            argv0: fg.argv[0] ?? fg.name,
            argv: fg.argv,
            cmdline: fg.argv.join(" ") || fg.name,
            cwd: fg.cwd || term.cwd || null,
          },
        ]
      : [],
  };
}

function detectHcAgentKind(term: HcTerminal, proc: PaneProcessInfo, probes: AgentProbeTable): string | null {
  const fromApp = probes.mapAppHint(term.status?.app);
  if (fromApp) return fromApp;
  return probes.detectFromProcess(proc);
}

function mapKeyNameForHc(key: string): string {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "escape") return "esc";
  if (lower === "return") return "enter";
  const ctrl = /^control\+(.+)$/i.exec(trimmed);
  if (ctrl) return `ctrl+${ctrl[1]}`;
  const meta = /^meta\+(.+)$/i.exec(trimmed);
  if (meta) return `alt+${meta[1]}`;
  return trimmed;
}

function mapHcRpcError(err: { code?: number; message?: string; data?: { kind?: string; hint?: string } }): BackendError {
  const kind = err.data?.kind ?? "hc_error";
  const message = err.message ?? kind;
  switch (kind) {
    case "blocked":
      return new BackendError("agent_blocked", message);
    case "not_found":
      return new BackendError("agent_not_found", message);
    case "status_mismatch":
    case "finished":
      return new BackendError("agent_not_ready", message);
    case "invalid_params":
    case "invalid_request":
      return new BackendError("invalid_params", message);
    default:
      return new BackendError(kind, message);
  }
}

/**
 * Native JSON-RPC 2.0 NDJSON client for `herdr-core` (`hc 0.1.x`).
 * Implements `PaneBackendClient` (`request`, `ping`, `integrationList`, `subscribe`) so `CompositeBackend`
 * can compose `herdr-core`, Rex and `tmux` simultaneously.
 */
export class HerdrCoreClient implements PaneBackend {
  readonly socketPath: string;
  readonly bin: string;
  private readonly sessionResolveOpts: HcSessionResolveOptions;
  private readonly resolveTty: (pid: number) => Promise<string | null>;
  private readonly readProcessInstanceId?: LocalProcessIdentityReader;
  private readonly snapshotCacheTtlMs: number;
  private readonly now: () => number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly explicitProbes?: AgentProbeTable;
  private readonly maxBufferBytes: number;
  private readonly maxEventQueue: number;
  private readonly revisionByAddr = new Map<string, number>();
  private readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly observerHub = new SharedObserverHub();
  private readonly lastTtyByAddr = new Map<string, { pid: number; tty: string }>();
  private rpcConn: PersistentRpcConn | null = null;
  private snapshotCache: HerdrCoreSnapshot | null = null;
  private snapshotInFlight: Promise<HerdrCoreSnapshot> | null = null;
  private spacesCache: { spaces: HcSpaceDoc[]; fetchedAt: number } | null = null;
  private spacesInFlight: Promise<HcSpaceDoc[]> | null = null;
  private snapshotGeneration = 0;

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

  private getProbes(): AgentProbeTable {
    return this.explicitProbes ?? getDefaultAgentProbes();
  }

  private effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  capabilities(_paneId?: string): BackendCapabilities {
    return {
      closePane: false,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
    };
  }

  /** Close all active subscriptions, the persistent RPC socket, and abort any in-flight requests. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const disposeError = new BackendError("aborted", "herdr-core client disposed");
    this.disposeController.abort(disposeError);
    if (this.rpcConn) {
      const conn = this.rpcConn;
      this.rpcConn = null;
      conn.failAll(disposeError);
    }
    this.observerHub.dispose();
    // Drop cached snapshots; the generation bump keeps a fetch already in flight from caching its result.
    this.invalidateSnapshotCache();
    this.revisionByAddr.clear();
    this.pendingLaunches.clear();
    this.lastTtyByAddr.clear();
  }

  private pruneAddress(addr: string): void {
    this.revisionByAddr.delete(addr);
    this.pendingLaunches.delete(addr);
    this.lastTtyByAddr.delete(addr);
  }

  private invalidateSnapshotCache(): void {
    this.snapshotGeneration++;
    this.snapshotCache = null;
    this.snapshotInFlight = null;
    this.spacesCache = null;
    this.spacesInFlight = null;
  }

  private freshSnapshotCache(): HerdrCoreSnapshot | null {
    if (this.snapshotCacheTtlMs <= 0 || !this.snapshotCache) return null;
    const age = this.now() - this.snapshotCache.fetchedAt;
    return age >= 0 && age < this.snapshotCacheTtlMs ? this.snapshotCache : null;
  }

  /**
   * Resolve a local terminal's TTY while preserving the last known TTY for the same `(address, pid)`
   * if `/proc/<pid>/fd/0` readlink transiently fails on Linux. Remote terminals never touch local `/proc`.
   */
  private async resolveTerminalTty(term: HcTerminal, requestedAddr?: string): Promise<string | null> {
    const addr = requestedAddr ?? term.address;
    const isRemote = addr.includes("/") || isRemoteHcAddress(term.address);
    if (isRemote || typeof term.pid !== "number" || term.pid <= 0) return null;
    const key = term.address || addr;
    const resolved = await this.resolveTty(term.pid).catch(() => null);
    const trimmed = resolved?.trim() || null;
    if (trimmed) {
      this.lastTtyByAddr.set(key, { pid: term.pid, tty: trimmed });
      return trimmed;
    }
    const prev = this.lastTtyByAddr.get(key);
    if (prev && prev.pid === term.pid) return prev.tty;
    if (prev) this.lastTtyByAddr.delete(key);
    return null;
  }

  private async processInfoFromSnapshot(
    snap: HerdrCoreSnapshot,
    nsPaneId: string,
    addr: string,
  ): Promise<PaneProcessInfo | null> {
    const cachedInfo = snap.processByPaneId.get(nsPaneId);
    if (cachedInfo) return cachedInfo;
    const term = snap.terminalsByPaneId.get(nsPaneId);
    if (!term) return null;
    const tty = await this.resolveTerminalTty(term, addr);
    const info = buildProcessInfo(term, tty);
    snap.processByPaneId.set(nsPaneId, info);
    return info;
  }

  /** Probe `herdr-core` daemon availability, version, and live terminal count. */
  async hcStatus(options: RequestOptions = {}): Promise<HerdrCoreStatusInfo> {
    try {
      const status = (await this.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS, options.signal)) as {
        version?: string;
        live?: number;
      };
      return {
        available: true,
        socketPath: this.socketPath,
        version: typeof status?.version === "string" ? status.version : null,
        liveTerminals: typeof status?.live === "number" ? status.live : 0,
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        available: false,
        socketPath: this.socketPath,
        version: null,
        liveTerminals: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The backend-compatible version/protocol probe (`ping`). */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.hcStatus(options);
    if (!status.available) {
      throw new BackendError("hc_unavailable", status.diagnostic ?? `herdr-core unreachable at ${this.socketPath}`);
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: cleanVer,
      protocol: 1,
      capabilities: {
        backend: "herdr-core",
        hcVersion: status.version,
        liveTerminals: status.liveTerminals,
        socketPath: this.socketPath,
      },
    };
  }

  /** Report status of installed lightweight session hooks (`herdr-core` natively reports OSC 7501 status). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listHookIntegrations("herdr-core", {
      home: this.sessionResolveOpts.home,
      env: this.sessionResolveOpts.env,
    });
    return {
      type: "integration_list",
      integrations,
    };
  }

  /** Route a `BackendParams` request to the typed operations below. */
  request<M extends BackendMethod>(
    method: M,
    params?: BackendParams[M],
    options: RequestOptions = {},
  ): Promise<BackendResults[M]> {
    return dispatchBackendRequest(this, "herdr-core", method, params, options);
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const [spaces, { panes, whereLabels }] = await Promise.all([this.fetchSpaces(options), this.buildSnapshot(options)]);
    const bySpaceId = new Map<string, { explicitLabel?: string; tabIds: Set<string>; panes: PaneInfo[] }>();

    for (const space of spaces) {
      bySpaceId.set(space.id, {
        explicitLabel: cleanHcLabel(space.name),
        tabIds: new Set((space.tabs ?? []).map((t) => toHcTabId(space.id, t.id))),
        panes: [],
      });
    }
    for (const pane of panes) {
      const spaceId = parseHcWorkspaceId(pane.workspace_id) ?? DEFAULT_SPACE_ID;
      let bucket = bySpaceId.get(spaceId);
      if (!bucket) {
        bucket = { explicitLabel: cleanHcLabel(spaceId), tabIds: new Set(), panes: [] };
        bySpaceId.set(spaceId, bucket);
      }
      bucket.tabIds.add(pane.tab_id);
      bucket.panes.push(pane);
    }

    const workspaces = [...bySpaceId.entries()].map(([spaceId, bucket], idx) => ({
      workspace_id: toHcWorkspaceId(spaceId),
      number: idx + 1,
      label:
        bucket.explicitLabel ??
        whereLabels.spaces.get(spaceId) ??
        folderLabelFromPanes(bucket.panes) ??
        (isRawHcHashId(spaceId) ? "" : spaceId),
      focused: bucket.panes.some((p) => p.focused),
      pane_count: bucket.panes.length,
      tab_count: bucket.tabIds.size || 1,
      active_tab_id: bucket.panes[0]?.tab_id ?? [...bucket.tabIds][0] ?? null,
      agent_status: rollupStatus(bucket.panes.map((p) => p.agent_status)),
    }));
    return { type: "workspace_list", workspaces };
  }

  async createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    const spaceId = (params.label ?? "paseo")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || `paseo-${Date.now().toString(36)}`;
    const tabId = DEFAULT_TAB_ID;
    const term = (await this.rpcCall(
      "terminal.run",
      {
        ...(params.cwd ? { cwd: params.cwd } : {}),
        keep: true,
        outlive_parent: true,
        labels: { "herdr.space": spaceId, "herdr.tab": tabId },
      },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;

    const wsId = toHcWorkspaceId(spaceId);
    const fullTabId = toHcTabId(spaceId, tabId);
    const paneId = toHcPaneId(term.address);
    const cwd = term.cwd ?? params.cwd ?? null;
    this.invalidateSnapshotCache();
    return {
      type: "workspace_created",
      workspace: { workspace_id: wsId },
      tab: { tab_id: fullTabId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: fullTabId,
        cwd,
        foreground_cwd: term.foreground?.cwd ?? cwd,
      },
    };
  }

  async closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const spaceId = parseHcWorkspaceId(workspaceId);
    if (!spaceId) throw new BackendError("invalid_params", `Invalid herdr-core workspace_id: ${workspaceId}`);
    const terminals = await this.fetchLiveTerminals(options);
    const matching = terminals.filter((t) => (t.labels?.["herdr.space"] ?? DEFAULT_SPACE_ID) === spaceId);
    for (const term of matching) {
      await this.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
        () => undefined,
      );
      this.pruneAddress(term.address);
    }
    this.invalidateSnapshotCache();
    return { type: "ok" };
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const [spaces, { panes, whereLabels }] = await Promise.all([this.fetchSpaces(options), this.buildSnapshot(options)]);
    const tabMeta = new Map<string, { workspaceId: string; rawTabId: string; explicitLabel?: string; panes: PaneInfo[] }>();

    for (const space of spaces) {
      const wsId = toHcWorkspaceId(space.id);
      for (const tab of space.tabs ?? []) {
        const fullTabId = toHcTabId(space.id, tab.id);
        tabMeta.set(fullTabId, { workspaceId: wsId, rawTabId: tab.id, explicitLabel: cleanHcLabel(tab.name), panes: [] });
      }
    }
    for (const pane of panes) {
      let bucket = tabMeta.get(pane.tab_id);
      if (!bucket) {
        const parsed = parseHcTabId(pane.tab_id);
        const rawTabId = parsed?.tabId ?? pane.tab_id;
        bucket = { workspaceId: pane.workspace_id, rawTabId, explicitLabel: cleanHcLabel(rawTabId), panes: [] };
        tabMeta.set(pane.tab_id, bucket);
      }
      bucket.panes.push(pane);
    }

    const tabs = [...tabMeta.entries()].map(([tabId, bucket], idx) => ({
      tab_id: tabId,
      workspace_id: bucket.workspaceId,
      number: idx + 1,
      label:
        bucket.explicitLabel ??
        whereLabels.tabs.get(tabId) ??
        (isRawHcHashId(bucket.rawTabId) ? "" : bucket.rawTabId),
      focused: bucket.panes.some((p) => p.focused),
      pane_count: bucket.panes.length,
      agent_status: rollupStatus(bucket.panes.map((p) => p.agent_status)),
    }));
    return { type: "tab_list", tabs };
  }

  async createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    const spaceId = params.workspaceId ? parseHcWorkspaceId(params.workspaceId) : DEFAULT_SPACE_ID;
    if (!spaceId) throw new BackendError("invalid_params", `Invalid herdr-core workspace_id: ${params.workspaceId}`);
    const tabRawId =
      (params.label ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32) || `tab-${Date.now().toString(36)}`;

    const term = (await this.rpcCall(
      "terminal.run",
      {
        ...(params.cwd ? { cwd: params.cwd } : {}),
        keep: true,
        outlive_parent: true,
        labels: { "herdr.space": spaceId, "herdr.tab": tabRawId },
      },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;

    const wsId = toHcWorkspaceId(spaceId);
    const fullTabId = toHcTabId(spaceId, tabRawId);
    const paneId = toHcPaneId(term.address);
    const cwd = term.cwd ?? params.cwd ?? null;
    this.invalidateSnapshotCache();
    return {
      type: "tab_created",
      tab: { tab_id: fullTabId, workspace_id: wsId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: fullTabId,
        cwd,
        foreground_cwd: term.foreground?.cwd ?? cwd,
      },
    };
  }

  async closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const parsed = parseHcTabId(tabId);
    if (!parsed) throw new BackendError("invalid_params", `Invalid herdr-core tab_id: ${tabId}`);
    const terminals = await this.fetchLiveTerminals(options);
    const matching = terminals.filter(
      (t) =>
        (t.labels?.["herdr.space"] ?? DEFAULT_SPACE_ID) === parsed.spaceId &&
        (t.labels?.["herdr.tab"] ?? DEFAULT_TAB_ID) === parsed.tabId,
    );
    for (const term of matching) {
      await this.rpcCall("terminal.kill", { terminal: term.address }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal).catch(
        () => undefined,
      );
      this.pruneAddress(term.address);
    }
    this.invalidateSnapshotCache();
    return { type: "ok" };
  }

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.buildSnapshot(options);
    return { type: "pane_list", panes };
  }

  /**
   * Live by default (`terminal.get`) so validation, restart, and launch checks never see stale PIDs.
   * With `cached = true` (overview reads and cross-backend dedup), serves from the recent
   * `buildSnapshot()` cache keyed by host-qualified `pane_id`, avoiding per-pane UDS connections.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    const nsPaneId = toHcPaneId(addr);
    if (cached && this.snapshotCacheTtlMs > 0) {
      const fresh = this.freshSnapshotCache();
      if (fresh) {
        const hit = await this.processInfoFromSnapshot(fresh, nsPaneId, addr);
        if (hit) return { type: "pane_process_info", process_info: hit };
      } else {
        const hadInFlight = this.snapshotInFlight !== null;
        const snap = await this.buildSnapshot(options, false);
        const hit = await this.processInfoFromSnapshot(snap, nsPaneId, addr);
        if (hit) return { type: "pane_process_info", process_info: hit };
        if (!hadInFlight) throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
      }
    }
    const term = (await this.rpcCall(
      "terminal.get",
      { terminal: addr },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;
    const tty = await this.resolveTerminalTty(term, addr);
    return { type: "pane_process_info", process_info: buildProcessInfo(term, tty) };
  }

  async inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    const nsPaneId = toHcPaneId(addr);
    const remoteHost = remoteHostOf(nsPaneId);
    if (remoteHost !== null) {
      // Remote herdr-core terminal: NEVER read local `/proc`, run local `/bin/ps`, or call `resolveTty`.
      let term: HcTerminal | undefined;
      if (cached && this.snapshotCacheTtlMs > 0) {
        const fresh = this.freshSnapshotCache();
        if (fresh) {
          term = fresh.terminalsByPaneId.get(nsPaneId);
        } else {
          const hadInFlight = this.snapshotInFlight !== null;
          const snap = await this.buildSnapshot(options, false);
          term = snap.terminalsByPaneId.get(nsPaneId);
          if (!term && !hadInFlight) {
            throw new BackendError("pane_not_found", `herdr-core terminal not found: ${paneId}`);
          }
        }
      }
      if (!term) {
        term = (await this.rpcCall(
          "terminal.get",
          { terminal: addr },
          DEFAULT_REQUEST_TIMEOUT_MS,
          options.signal,
        )) as HcTerminal;
      }
      const pid = term.foreground?.pid ?? term.pid ?? null;
      return buildRemoteProcessIdentity({
        host: remoteHost,
        pid,
        tty: null,
        unsupportedReason: "herdr-core remote terminal API does not expose a foreground process start-time or instance identity",
      });
    }
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    const pid = proc.foreground_process_group_id ?? proc.shell_pid ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.readProcessInstanceId,
    });
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    const lines = params.source === "visible" ? 0 : Math.max(0, Math.min(params.lines ?? 0, 2000));
    const reply = (await this.rpcCall(
      "terminal.read",
      { terminal: addr, lines },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as { text?: string };
    const rawText = typeof reply?.text === "string" ? reply.text : "";
    return {
      type: "pane_read",
      read: {
        pane_id: toHcPaneId(addr),
        text: params.stripAnsi === false ? rawText : stripAnsi(rawText),
      },
    };
  }

  async paneSendKeys(paneId: string, keys: readonly string[], options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    if (!keys.length) return { type: "ok" };
    await this.rpcCall(
      "terminal.keys",
      { terminal: addr, keys: keys.map(mapKeyNameForHc) },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    );
    this.invalidateSnapshotCache();
    return { type: "ok" };
  }

  guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options: GuardedSendKeysOptions = {},
  ): Promise<GuardedSendKeysResult> {
    return runBestEffortGuardedSendKeys(this, paneId, expectedScreenHash, keys, options);
  }

  async sendText(
    paneId: string,
    text: string,
    options: RequestOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    const addr = parseHcPaneId(paneId);
    if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${paneId}`);
    if (!text) return { type: "ok" };
    if (bracketed) {
      await this.sendFramedBracketedPaste(addr, text, DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
      this.invalidateSnapshotCache();
      return { type: "ok" };
    }
    const keys = [...text].map((ch) => (ch === " " ? "space" : ch === "\n" ? "enter" : ch));
    await this.rpcCall("terminal.keys", { terminal: addr, keys }, DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
    this.invalidateSnapshotCache();
    return { type: "ok" };
  }

  /**
   * Deliver a standalone bracketed paste (`\x1b[200~...\x1b[201~`) without pressing Enter via
   * `herdr-core`'s framed `terminal.attach` channel (`resumed: true` so existing viewer size is
   * untouched; uses `AUTOMATIC_INPUT` kind 6 when negotiated so `draft_wait` is not triggered).
   */
  private async sendFramedBracketedPaste(
    addr: string,
    text: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const effective = this.effectiveSignal(signal);
    const safeText = sanitizeBracketedText(text);
    if (!safeText) return;
    const term = (await this.rpcCall("terminal.get", { terminal: addr }, timeoutMs, effective)) as HcTerminal;
    const cols = typeof term?.cols === "number" && term.cols > 0 ? term.cols : DEFAULT_ATTACH_COLS;
    const rows = typeof term?.rows === "number" && term.rows > 0 ? term.rows : DEFAULT_ATTACH_ROWS;

    await new Promise<void>((resolve, reject) => {
      if (effective.aborted) {
        reject(new BackendError("aborted", "herdr-core request aborted"));
        return;
      }
      const sock = connect({ path: this.socketPath });
      let settled = false;
      let framed = false;
      let closingCleanly = false;
      let rxBuf: Buffer = Buffer.alloc(0);

      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        effective.removeEventListener("abort", onAbort);
        if (err) {
          sock.destroy();
          reject(err);
        } else {
          resolve();
        }
      };

      const onAbort = () => finish(new BackendError("aborted", "herdr-core request aborted"));
      effective.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        finish(new BackendError("hc_timeout", `herdr-core framed paste timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const processFrames = () => {
        while (rxBuf.length >= 9) {
          const channel = rxBuf.readUInt32LE(0);
          const kind = rxBuf.readUInt8(4);
          const len = rxBuf.readUInt32LE(5);
          if (9 + len > this.maxBufferBytes) {
            rxBuf = Buffer.alloc(0);
            finish(
              new BackendError(
                "hc_frame_too_large",
                `herdr-core frame payload length (${len} bytes) exceeded limit (${this.maxBufferBytes} bytes)`,
              ),
            );
            return;
          }
          if (rxBuf.length < 9 + len) return;
          const payload = rxBuf.subarray(9, 9 + len);
          rxBuf = rxBuf.subarray(9 + len);

          if (channel !== 0 || kind !== HC_FRAME_KIND.DATA) continue;
          let msg: JsonRpcResponse;
          try {
            msg = JSON.parse(payload.toString("utf8")) as JsonRpcResponse;
          } catch {
            continue;
          }
          if (msg.id !== 2) continue;
          if (msg.error) {
            finish(mapHcRpcError(msg.error));
            return;
          }
          const result = msg.result as { channel?: number; automatic_input?: boolean } | undefined;
          if (typeof result?.channel !== "number") {
            finish(new BackendError("hc_error", "herdr-core terminal.attach reply missing channel"));
            return;
          }
          const pastePayload = Buffer.from(`\x1b[200~${safeText}\x1b[201~`, "utf8");
          const inputKind = result.automatic_input ? HC_FRAME_KIND.AUTOMATIC_INPUT : HC_FRAME_KIND.DATA;
          const combined = Buffer.concat([
            encodeHcFrame(result.channel, inputKind, pastePayload),
            encodeHcFrame(result.channel, HC_FRAME_KIND.CLOSE),
          ]);
          closingCleanly = true;
          sock.end(combined);
          return;
        }
      };

      sock.on("error", (err) => {
        if (closingCleanly) {
          finish();
          return;
        }
        finish(new BackendError("hc_unavailable", `herdr-core socket error (${this.socketPath}): ${err.message}`));
      });

      sock.on("close", () => {
        if (!settled) {
          if (closingCleanly) {
            finish();
          } else {
            finish(new BackendError("hc_closed", "herdr-core socket closed before framed paste completed"));
          }
        }
      });

      sock.on("data", (chunk: Buffer) => {
        if (settled || closingCleanly) return;
        if (rxBuf.length + chunk.length > this.maxBufferBytes) {
          rxBuf = Buffer.alloc(0);
          finish(new BackendError("hc_buffer_overflow", `herdr-core framed stream exceeded ${this.maxBufferBytes} bytes`));
          return;
        }
        rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
        if (!framed) {
          const nl = rxBuf.indexOf(0x0a);
          if (nl === -1) return;
          const line = rxBuf.subarray(0, nl).toString("utf8");
          rxBuf = rxBuf.subarray(nl + 1);
          let helloMsg: JsonRpcResponse;
          try {
            helloMsg = JSON.parse(line) as JsonRpcResponse;
          } catch {
            finish(new BackendError("hc_error", "Invalid herdr-core hello response"));
            return;
          }
          if (helloMsg.error) {
            finish(mapHcRpcError(helloMsg.error));
            return;
          }
          const helloResult = helloMsg.result as { framed?: boolean } | undefined;
          if (!helloResult?.framed) {
            finish(new BackendError("hc_unsupported", "herdr-core did not enable framed mode"));
            return;
          }
          framed = true;
          const attachReq = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "terminal.attach",
              params: {
                terminal: addr,
                cols,
                rows,
                history: 0,
                resumed: true,
              },
            }),
            "utf8",
          );
          sock.write(encodeHcFrame(0, HC_FRAME_KIND.DATA, attachReq));
        }
        if (framed && rxBuf.length > 0) {
          processFrames();
        }
      });

      sock.on("connect", () => {
        sock.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "hello",
            params: { generation: 1, framed: true, features: ["automatic_input"] },
          }) + "\n",
        );
      });
    });
  }

  async agentList(options: RequestOptions = {}, terminalId?: string): Promise<AgentListResult> {
    const { agents } = await this.buildSnapshot(options, Boolean(terminalId));
    return { type: "agent_list", agents };
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agents } = await this.buildSnapshot(options, true);
    const addr = parseHcPaneId(target);
    const nsTarget = addr ? toHcPaneId(addr) : target;
    const found = agents.find(
      (a) => a.pane_id === nsTarget || a.terminal_id === nsTarget || a.name === target,
    );
    if (!found) throw new BackendError("agent_not_found", `herdr-core agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  async renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agent } = await this.agentGet(target, options);
    const addr = parseHcPaneId(agent.pane_id)!;
    await this.rpcCall(
      "terminal.label",
      { terminal: addr, labels: { "paseo.name": name ?? "" } },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    );
    this.invalidateSnapshotCache();
    return { type: "agent_info", agent: { ...agent, name, revision: agent.revision + 1 } };
  }

  async startAgent(
    params: {
      name?: string;
      kind: string;
      paneId?: string;
      workspaceId?: string;
      tabId?: string;
      cwd?: string;
      args?: readonly string[];
    },
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    const extraArgs = params.args ?? [];
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f]/.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }
    const argv = mapAgentExecutable(params.kind, extraArgs, {
      backendLabel: "herdr-core",
      codexNoDaemon: true,
    });

    // When `paneId` is provided (standard `launchAgent` contract), launch in-place inside that existing
    // shell terminal so the shell inherits the user's login PATH and no duplicate orphan terminal is created.
    if (params.paneId) {
      const addr = parseHcPaneId(params.paneId);
      if (!addr) throw new BackendError("pane_not_found", `Invalid herdr-core pane_id: ${params.paneId}`);
      const term = (await this.rpcCall(
        "terminal.get",
        { terminal: addr },
        DEFAULT_REQUEST_TIMEOUT_MS,
        options.signal,
      )) as HcTerminal | null;
      if (!term || !term.address || term.state === "finished") {
        throw new BackendError("pane_not_found", `herdr-core terminal not found: ${params.paneId}`);
      }
      const proc = buildProcessInfo(term, null);
      if (detectHcAgentKind(term, proc, this.getProbes()) !== null || !isShellForeground(proc)) {
        throw new BackendError("agent_pane_busy", `herdr-core terminal ${params.paneId} is not at an idle shell prompt`);
      }

      const agentName = params.name?.trim() || `${params.kind}-${addr}`;
      const spaceId =
        term.labels?.["herdr.space"]?.trim() ||
        (params.workspaceId ? parseHcWorkspaceId(params.workspaceId) : null) ||
        DEFAULT_SPACE_ID;
      const tabRawId =
        term.labels?.["herdr.tab"]?.trim() ||
        (params.tabId ? parseHcTabId(params.tabId)?.tabId : null) ||
        DEFAULT_TAB_ID;
      await this.rpcCall(
        "terminal.label",
        { terminal: addr, labels: { "paseo.name": agentName } },
        DEFAULT_REQUEST_TIMEOUT_MS,
        options.signal,
      ).catch(() => undefined);

      const commandLine = argv.map(posixQuote).join(" ");
      await this.rpcCall(
        "terminal.send",
        { terminal: addr, text: commandLine, force: false },
        PROMPT_REQUEST_TIMEOUT_MS,
        options.signal,
      );

      this.pendingLaunches.set(addr, { name: agentName, kind: params.kind, startedAt: this.now() });
      this.invalidateSnapshotCache();
      const paneId = toHcPaneId(addr);
      const agent: AgentInfo = {
        terminal_id: paneId,
        name: agentName,
        agent: null,
        title: agentName,
        terminal_title: term.title ?? null,
        terminal_title_stripped: term.title ?? null,
        display_agent: params.kind,
        agent_status: "unknown",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: null,
        workspace_id: toHcWorkspaceId(spaceId),
        tab_id: toHcTabId(spaceId, tabRawId),
        pane_id: paneId,
        focused: false,
        launch_pending: true,
        interactive_ready: false,
        state_change_seq: term.turn ?? 0,
        completion_seq: null,
        cwd: term.cwd ?? params.cwd ?? null,
        foreground_cwd: term.foreground?.cwd ?? term.cwd ?? params.cwd ?? null,
        revision: this.nextRevision(addr),
      };
      return { type: "agent_started", agent };
    }

    const parsedTab = params.tabId ? parseHcTabId(params.tabId) : null;
    const spaceId = parsedTab?.spaceId ?? (params.workspaceId ? parseHcWorkspaceId(params.workspaceId) : null) ?? DEFAULT_SPACE_ID;
    const tabRawId = parsedTab?.tabId ?? DEFAULT_TAB_ID;
    const labels: Record<string, string> = { "herdr.space": spaceId, "herdr.tab": tabRawId };
    if (params.name) labels["paseo.name"] = params.name;

    const term = (await this.rpcCall(
      "terminal.run",
      {
        argv,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.name ? { name: params.name } : {}),
        labels,
        keep: true,
        outlive_parent: true,
        wait: false,
      },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as HcTerminal;

    const mapped = await this.mapTerminal(term);
    if (!mapped.agent) {
      this.pendingLaunches.set(term.address, {
        name: params.name ?? term.name ?? `${params.kind}-${term.address}`,
        kind: params.kind,
        startedAt: this.now(),
      });
    }
    this.invalidateSnapshotCache();
    const agent: AgentInfo = mapped.agent ?? {
      terminal_id: toHcPaneId(term.address),
      name: params.name ?? term.name ?? null,
      agent: null,
      title: term.title ?? params.name ?? params.kind,
      terminal_title: term.title ?? null,
      terminal_title_stripped: term.title ?? null,
      display_agent: params.kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: toHcWorkspaceId(spaceId),
      tab_id: toHcTabId(spaceId, tabRawId),
      pane_id: toHcPaneId(term.address),
      focused: false,
      launch_pending: true,
      interactive_ready: false,
      state_change_seq: term.turn ?? 0,
      completion_seq: null,
      cwd: term.cwd ?? params.cwd ?? null,
      foreground_cwd: term.foreground?.cwd ?? term.cwd ?? params.cwd ?? null,
      revision: this.nextRevision(term.address),
    };
    return { type: "agent_started", agent };
  }

  async agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    if (!params.text) {
      throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
    }
    const { agent } = await this.agentGet(params.target, options);
    const addr = parseHcPaneId(agent.pane_id)!;
    if (agent.agent_status === "blocked") {
      throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
    }
    if ((agent.agent_status === "working" && !params.allowWorking) || agent.launch_pending || !agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is not ready for input`);
    }

    // Do NOT pass `if: "idle"` because idle `herdr-core` agents frequently sit in `"done"`.
    // Server-side `force: false` still refuses `"blocked"` atomically on the daemon side.
    const sendResult = (await this.rpcCall(
      "terminal.send",
      { terminal: addr, text: params.text, force: false },
      PROMPT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as { turn?: number; started?: boolean | null };
    this.invalidateSnapshotCache();

    const turn = typeof sendResult?.turn === "number" ? sendResult.turn : agent.state_change_seq + 1;
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: "working",
        state_change_seq: Math.max(agent.state_change_seq + 1, turn),
        revision: this.nextRevision(addr),
      },
    };
  }

  /**
   * Open (or join) the shared ref-counted JSON-RPC 2.0 `events.subscribe` stream on the `herdr-core` socket.
   * Translates `created`/`status`/`turn`/`title`/`labels`/`finished`/`removed`/`missed` notifications
   * into `SubscriptionEventEnvelope`s matching `SocketBackendClient.subscribe`.
   */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal } = {},
  ): BackendSubscription {
    if (this.disposed) {
      const empty = (async function* (): AsyncGenerator<SubscriptionEventEnvelope> {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    }
    return this.observerHub.subscribe(
      "local",
      subscriptions,
      (upstreamSignal) => this.createUpstreamSubscription(upstreamSignal),
      { signal: this.effectiveSignal(options.signal) },
    );
  }

  private createUpstreamSubscription(signal?: AbortSignal): BackendSubscription {
    const self = this;
    let closed = false;
    let activeSocket: Socket | null = null;
    let retryTimer: NodeJS.Timeout | undefined;
    let wakeRetry: (() => void) | undefined;
    let wakeQueue: (() => void) | null = null;

    const destroySocket = () => {
      if (activeSocket) {
        activeSocket.destroy();
        activeSocket = null;
      }
    };

    const close = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      destroySocket();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      wakeRetry?.();
      wakeRetry = undefined;
      wakeQueue?.();
      wakeQueue = null;
    };

    if (signal) {
      if (signal.aborted) close();
      else signal.addEventListener("abort", close, { once: true });
    }

    function waitBackoff(ms: number): Promise<void> {
      if (closed) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(retryTimer);
          retryTimer = undefined;
          wakeRetry = undefined;
          resolve();
        };
        wakeRetry = done;
        retryTimer = setTimeout(done, ms);
        retryTimer.unref?.();
      });
    }

    async function* run(): AsyncGenerator<SubscriptionEventEnvelope> {
      let attempt = 0;
      let disconnected = false;

      try {
        while (!closed) {
          const queue: Array<{ line?: string; error?: Error }> = [];
          wakeQueue = null;
          const pushItem = (item: { line?: string; error?: Error }) => {
            queue.push(item);
            wakeQueue?.();
            wakeQueue = null;
          };
          const nextItem = async (): Promise<{ line?: string; error?: Error } | null> => {
            while (queue.length === 0) {
              if (closed) return null;
              await new Promise<void>((resolve) => {
                wakeQueue = resolve;
              });
            }
            return queue.shift() ?? null;
          };

          try {
            const sock = await new Promise<Socket>((resolve, reject) => {
              const s = connect({ path: self.socketPath });
              activeSocket = s;
              let settled = false;
              let streamFailed = false;
              let buf = "";
              let bufBytes = 0;
              const failStream = (err: Error) => {
                if (streamFailed) return;
                streamFailed = true;
                buf = "";
                bufBytes = 0;
                queue.length = 0;
                s.destroy();
                if (!settled) {
                  settled = true;
                  reject(err);
                } else {
                  pushItem({ error: err });
                }
              };
              s.setEncoding("utf8");
              s.on("data", (chunk: string) => {
                if (streamFailed) return;
                let offset = 0;
                while (offset < chunk.length) {
                  const nl = chunk.indexOf("\n", offset);
                  if (nl === -1) {
                    const tail = chunk.slice(offset);
                    const tailBytes = Buffer.byteLength(tail, "utf8");
                    if (bufBytes + tailBytes > self.maxBufferBytes) {
                      failStream(
                        new BackendError(
                          "hc_buffer_overflow",
                          `herdr-core subscription line exceeded ${self.maxBufferBytes} bytes`,
                        ),
                      );
                      return;
                    }
                    buf += tail;
                    bufBytes += tailBytes;
                    return;
                  }
                  const part = chunk.slice(offset, nl);
                  offset = nl + 1;
                  const partBytes = Buffer.byteLength(part, "utf8");
                  if (bufBytes + partBytes > self.maxBufferBytes) {
                    failStream(
                      new BackendError(
                        "hc_buffer_overflow",
                        `herdr-core subscription line exceeded ${self.maxBufferBytes} bytes`,
                      ),
                    );
                    return;
                  }
                  const line = buf + part;
                  buf = "";
                  bufBytes = 0;
                  if (line.trim()) {
                    if (queue.length >= self.maxEventQueue) {
                      failStream(
                        new BackendError(
                          "hc_queue_overflow",
                          `herdr-core subscription queue exceeded ${self.maxEventQueue} items`,
                        ),
                      );
                      return;
                    }
                    pushItem({ line });
                  }
                }
              });
              s.on("error", (err) => {
                if (streamFailed) return;
                if (!settled) {
                  settled = true;
                  reject(err);
                } else {
                  pushItem({ error: err });
                }
              });
              s.on("close", () => {
                if (streamFailed) return;
                if (!settled) {
                  settled = true;
                  reject(new BackendError("aborted", "herdr-core socket closed before connect"));
                } else {
                  pushItem({ error: new Error("herdr-core subscription socket closed") });
                }
              });
              s.once("connect", () => {
                if (!settled) {
                  settled = true;
                  resolve(s);
                }
              });
            });

            if (closed) return;
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } }) + "\n");
            sock.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "events.subscribe",
                // Passing `docs` alone narrows `herdr-core` away from terminal events; `{}` receives all terminal events.
                params: {},
              }) + "\n",
            );

            // Wait for hello (id 1) and subscribe (id 2) acknowledgements.
            const knownTerminals = new Map<string, HcTerminal>();
            let subscribed = false;
            while (!closed && !subscribed) {
              const item = await nextItem();
              if (!item || closed) return;
              if (item.error) throw item.error;
              const msg = JSON.parse(item.line!) as JsonRpcResponse;
              if (msg.id === 1 && msg.error) throw mapHcRpcError(msg.error);
              if (msg.id === 2) {
                if (msg.error) throw mapHcRpcError(msg.error);
                const snapTerms = (msg.result as { terminals?: HcTerminal[] } | undefined)?.terminals ?? [];
                for (const t of snapTerms) {
                  if (t?.address) knownTerminals.set(t.address, t);
                }
                subscribed = true;
              }
            }

            attempt = 0;
            disconnected = false;
            yield { event: "observer.connected", data: undefined };

            while (!closed) {
              const item = await nextItem();
              if (!item || closed) return;
              if (item.error) throw item.error;
              let msg: JsonRpcResponse;
              try {
                msg = JSON.parse(item.line!) as JsonRpcResponse;
              } catch {
                continue;
              }
              if (msg.method === "heartbeat") continue;
              if (msg.method === "missed") {
                self.invalidateSnapshotCache();
                const snapTerms = (msg.params?.terminals as HcTerminal[] | undefined) ?? [];
                knownTerminals.clear();
                for (const t of snapTerms) {
                  if (t?.address) knownTerminals.set(t.address, t);
                }
                yield { event: "observer.resync", data: undefined };
                continue;
              }
              if (msg.method !== "event" || !msg.params) continue;

              const translated = await self.translateNotification(msg.params, knownTerminals);
              for (const ev of translated) {
                if (closed) return;
                yield ev;
              }
            }
          } catch (error) {
            destroySocket();
            if (closed) return;
            if (!disconnected) {
              disconnected = true;
              const reason = error instanceof Error ? error.message : String(error);
              yield { event: "observer.disconnected", data: reason ? { reason } : undefined };
            }
            attempt++;
            const delay = Math.min(self.reconnectBaseDelayMs * 2 ** (attempt - 1), self.reconnectMaxDelayMs);
            await waitBackoff(delay);
          }
        }
      } finally {
        close();
      }
    }

    const iterator = run();
    return { [Symbol.asyncIterator]: () => iterator, close };
  }

  private async translateNotification(
    params: Record<string, unknown>,
    knownTerminals: Map<string, HcTerminal>,
  ): Promise<SubscriptionEventEnvelope[]> {
    const kind = typeof params.kind === "string" ? params.kind : typeof params.event === "string" ? params.event : "";
    const rawTerm = (params.terminal && typeof params.terminal === "object" ? params.terminal : null) as HcTerminal | null;
    const addr =
      rawTerm?.address ??
      (typeof params.terminal === "string" ? params.terminal : undefined) ??
      (typeof params.address === "string" ? params.address : undefined);

    if (!addr) return [];
    this.invalidateSnapshotCache();
    const prev = knownTerminals.get(addr);

    if (kind === "finished" || kind === "removed" || kind === "lost") {
      knownTerminals.delete(addr);
      this.pruneAddress(addr);
      const prevKind = prev ? this.getProbes().mapAppHint(prev.status?.app) : null;
      const spaceId = prev?.labels?.["herdr.space"] ?? DEFAULT_SPACE_ID;
      return prevKind
        ? [
            {
              event: "pane.agent_detected",
              data: {
                type: "pane_agent_detected",
                pane_id: toHcPaneId(addr),
                workspace_id: toHcWorkspaceId(spaceId),
                agent: null,
                released: true,
                final_status: "unknown",
              },
            },
          ]
        : [];
    }

    let nextTerm: HcTerminal;
    if (rawTerm) {
      nextTerm = rawTerm;
    } else {
      nextTerm = {
        ...(prev ?? { address: addr }),
        ...(params.status !== undefined ? { status: params.status as HcStatus | null } : {}),
        ...(typeof params.turn === "number" ? { turn: params.turn } : {}),
        ...(typeof params.title === "string" ? { title: params.title } : {}),
        ...(params.labels && typeof params.labels === "object"
          ? { labels: params.labels as Record<string, string> }
          : {}),
      };
    }
    knownTerminals.set(addr, nextTerm);

    const mapped = await this.mapTerminal(nextTerm);
    const prevKind = prev ? this.getProbes().mapAppHint(prev.status?.app) : null;
    const prevStatus = mapHcStatusState(prev?.status);
    const nextKind = mapped.pane.agent ?? null;
    const nextStatus = mapped.pane.agent_status;
    const events: SubscriptionEventEnvelope[] = [];

    if (kind === "created" || prevKind !== nextKind) {
      if (nextKind || prevKind) {
        events.push({
          event: "pane.agent_detected",
          data: {
            type: "pane_agent_detected",
            pane_id: mapped.pane.pane_id,
            workspace_id: mapped.pane.workspace_id,
            agent: nextKind,
            released: nextKind === null,
            final_status: nextStatus,
          },
        });
      }
    }

    if (kind === "status" || kind === "turn" || prevStatus !== nextStatus) {
      events.push({
        event: "pane.agent_status_changed",
        data: {
          pane_id: mapped.pane.pane_id,
          workspace_id: mapped.pane.workspace_id,
          agent_status: nextStatus,
          agent: nextKind,
          title: mapped.pane.title,
          display_agent: mapped.pane.display_agent,
          state_labels: {},
        },
      });
    }

    if (kind === "title" || kind === "labels" || kind === "restarted" || kind === "status" || kind === "turn") {
      events.push({
        event: "pane.updated",
        data: { type: "pane_updated", pane: mapped.pane },
      });
    }

    return events;
  }

  private async buildSnapshot(options: RequestOptions, force = false): Promise<HerdrCoreSnapshot> {
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "herdr-core request aborted");
    }
    if (!force) {
      const fresh = this.freshSnapshotCache();
      if (fresh) return fresh;

      if (this.snapshotInFlight) {
        return raceAbort(this.snapshotInFlight, options.signal);
      }
      const generation = this.snapshotGeneration;
      // Run shared in-flight fetch without a caller-specific signal so one caller aborting cannot cancel another.
      const created = this.captureSnapshot({})
        .then((snap) => {
          if (this.snapshotCacheTtlMs > 0 && this.snapshotGeneration === generation) {
            this.snapshotCache = snap;
          }
          return snap;
        })
        .finally(() => {
          if (this.snapshotInFlight === created) {
            this.snapshotInFlight = null;
          }
        });
      created.catch(() => undefined);
      this.snapshotInFlight = created;
      return raceAbort(created, options.signal);
    }

    const generation = this.snapshotGeneration;
    const snap = await this.captureSnapshot(options);
    if (this.snapshotCacheTtlMs > 0 && !options.signal?.aborted && this.snapshotGeneration === generation) {
      this.snapshotCache = snap;
    }
    return snap;
  }

  private async captureSnapshot(options: RequestOptions): Promise<HerdrCoreSnapshot> {
    const generation = this.snapshotGeneration;
    const terminals = await this.fetchLiveTerminals(options);
    const liveAddrs = new Set(terminals.map((t) => t.address));
    const nowMs = this.now();
    for (const key of this.lastTtyByAddr.keys()) {
      if (!liveAddrs.has(key)) this.lastTtyByAddr.delete(key);
    }
    if (this.snapshotGeneration === generation) {
      for (const key of this.revisionByAddr.keys()) {
        if (!liveAddrs.has(key)) this.revisionByAddr.delete(key);
      }
      for (const [key, entry] of this.pendingLaunches) {
        if (!liveAddrs.has(key) || nowMs - entry.startedAt >= 60_000) {
          this.pendingLaunches.delete(key);
        }
      }
    }
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];
    const spaces = new Map<string, string>();
    const tabs = new Map<string, string>();
    const terminalsByPaneId = new Map<string, HcTerminal>();
    for (const term of terminals) {
      const mapped = await this.mapTerminal(term);
      panes.push(mapped.pane);
      terminalsByPaneId.set(mapped.pane.pane_id, term);
      if (mapped.agent) agents.push(mapped.agent);
      const parsedWhere = parseHcWhereLabel(term.labels?.where);
      const spaceId = term.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
      if (parsedWhere.spaceLabel && !spaces.has(spaceId)) {
        spaces.set(spaceId, parsedWhere.spaceLabel);
      }
      if (parsedWhere.tabLabel && !tabs.has(mapped.pane.tab_id)) {
        tabs.set(mapped.pane.tab_id, parsedWhere.tabLabel);
      }
    }
    return {
      panes,
      agents,
      whereLabels: { spaces, tabs },
      terminalsByPaneId,
      processByPaneId: new Map(),
      fetchedAt: this.now(),
    };
  }

  private async mapTerminal(term: HcTerminal): Promise<{ pane: PaneInfo; agent: AgentInfo | null }> {
    const paneId = toHcPaneId(term.address);
    const spaceId = term.labels?.["herdr.space"]?.trim() || DEFAULT_SPACE_ID;
    const tabRawId = term.labels?.["herdr.tab"]?.trim() || DEFAULT_TAB_ID;
    const workspaceId = toHcWorkspaceId(spaceId);
    const tabId = toHcTabId(spaceId, tabRawId);

    const proc = buildProcessInfo(term, null);
    const probes = this.getProbes();
    const agentKind = detectHcAgentKind(term, proc, probes);
    const status = mapHcStatusState(term.status);
    const turn = typeof term.turn === "number" && Number.isSafeInteger(term.turn) && term.turn >= 0 ? term.turn : 0;
    const completionSeq = (status === "idle" || status === "done") && turn > 0 ? turn : null;

    const isRemote = isRemoteHcAddress(term.address);
    const agentSession = agentKind
      ? await resolveHcSessionRef(
          {
            address: term.address,
            agentKind,
            foregroundPid: isRemote ? null : (term.foreground?.pid ?? null),
            foregroundArgv: term.foreground?.argv,
          },
          this.sessionResolveOpts,
        )
      : null;

    const name = term.labels?.["paseo.name"]?.trim() || term.name?.trim() || null;
    const title = pickHcTitle(term, name);
    const cwd = term.cwd ?? null;
    const fgCwd = term.foreground?.cwd ?? cwd;
    const revision = this.revisionByAddr.get(term.address) ?? Math.max(1, turn + 1);

    const pane: PaneInfo = {
      pane_id: paneId,
      terminal_id: paneId,
      workspace_id: workspaceId,
      tab_id: tabId,
      focused: false,
      number: null,
      cwd,
      foreground_cwd: fgCwd,
      restore_error: null,
      label: name ?? title,
      agent: agentKind,
      title,
      terminal_title: term.title ?? null,
      terminal_title_stripped: term.title ?? null,
      display_agent: agentKind,
      agent_status: status,
      state_labels: {},
      tokens: {},
      agent_session: agentSession,
      scroll: null,
      revision,
    };

    if (agentKind !== null || term.state === "finished") {
      this.pendingLaunches.delete(term.address);
    }
    const rawPending = this.pendingLaunches.get(term.address);
    const pendingLaunch =
      rawPending && this.now() - rawPending.startedAt < 60_000
        ? rawPending
        : (rawPending ? (this.pendingLaunches.delete(term.address), undefined) : undefined);

    const agent: AgentInfo | null = agentKind
      ? {
          terminal_id: paneId,
          name,
          agent: agentKind,
          title,
          terminal_title: term.title ?? null,
          terminal_title_stripped: term.title ?? null,
          display_agent: agentKind,
          agent_status: status,
          screen_detection_skipped: term.reported === true,
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          workspace_id: workspaceId,
          tab_id: tabId,
          pane_id: paneId,
          focused: false,
          launch_pending: false,
          interactive_ready: status === "idle" || status === "done",
          state_change_seq: turn,
          completion_seq: completionSeq,
          cwd,
          foreground_cwd: fgCwd,
          revision,
        }
      : pendingLaunch
        ? {
            terminal_id: paneId,
            name: name ?? pendingLaunch.name,
            agent: null,
            title: title ?? pendingLaunch.name,
            terminal_title: term.title ?? null,
            terminal_title_stripped: term.title ?? null,
            display_agent: pendingLaunch.kind,
            agent_status: "unknown",
            screen_detection_skipped: false,
            state_labels: {},
            tokens: {},
            agent_session: null,
            workspace_id: workspaceId,
            tab_id: tabId,
            pane_id: paneId,
            focused: false,
            launch_pending: true,
            interactive_ready: false,
            state_change_seq: turn,
            completion_seq: null,
            cwd,
            foreground_cwd: fgCwd,
            revision,
          }
        : null;

    return { pane, agent };
  }

  private nextRevision(address: string): number {
    const next = (this.revisionByAddr.get(address) ?? 1) + 1;
    this.revisionByAddr.set(address, next);
    return next;
  }

  private async fetchLiveTerminals(options: RequestOptions): Promise<HcTerminal[]> {
    const res = (await this.rpcCall(
      "terminal.list",
      { all: false },
      DEFAULT_REQUEST_TIMEOUT_MS,
      options.signal,
    )) as { terminals?: HcTerminal[] };
    return (res?.terminals ?? []).filter((t) => t && t.state !== "finished");
  }

  private async fetchSpaces(options: RequestOptions): Promise<HcSpaceDoc[]> {
    if (options.signal?.aborted) {
      throw new BackendError("aborted", "herdr-core request aborted");
    }
    if (this.snapshotCacheTtlMs > 0 && this.spacesCache) {
      const age = this.now() - this.spacesCache.fetchedAt;
      if (age >= 0 && age < this.snapshotCacheTtlMs) return this.spacesCache.spaces;
    }
    if (this.spacesInFlight) {
      return raceAbort(this.spacesInFlight, options.signal);
    }
    const generation = this.snapshotGeneration;
    const created = (async (): Promise<HcSpaceDoc[]> => {
      try {
        const res = (await this.rpcCall(
          "doc.get",
          { name: "mux-app" },
          DEFAULT_REQUEST_TIMEOUT_MS,
        )) as { value?: { spaces?: HcSpaceDoc[] } | null };
        const spaces = Array.isArray(res?.value?.spaces) ? res.value.spaces : [];
        if (this.snapshotCacheTtlMs > 0 && this.snapshotGeneration === generation) {
          this.spacesCache = { spaces, fetchedAt: this.now() };
        }
        return spaces;
      } catch {
        return [];
      }
    })().finally(() => {
      if (this.spacesInFlight === created) {
        this.spacesInFlight = null;
      }
    });
    created.catch(() => undefined);
    this.spacesInFlight = created;
    return raceAbort(created, options.signal);
  }

  private updateRpcSocketRef(conn: PersistentRpcConn): void {
    if (conn.closed || conn.socket.destroyed) return;
    if (conn.retiring && conn.pending.size === 0 && conn.waiters === 0) {
      conn.failAll(new RpcTransportError("herdr-core socket retired after a request timeout"));
      return;
    }
    if (conn.isReady && conn.pending.size === 0 && conn.waiters === 0) {
      conn.socket.unref();
    } else {
      conn.socket.ref();
    }
  }

  private openRpcConn(): PersistentRpcConn {
    const sock = connect({ path: this.socketPath });
    sock.setEncoding("utf8");

    let resolveReady!: () => void;
    let rejectReady!: (err: unknown) => void;
    const ready = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    ready.catch(() => undefined);

    const conn: PersistentRpcConn = {
      socket: sock,
      buffer: "",
      bufferBytes: 0,
      ready,
      isReady: false,
      closed: false,
      retiring: false,
      nextId: 2,
      completedCount: 0,
      waiters: 0,
      pending: new Map(),
      failAll: (err: unknown) => {
        if (conn.closed) return;
        conn.closed = true;
        if (this.rpcConn === conn) this.rpcConn = null;
        const error = err instanceof Error ? err : new Error(String(err));
        if (!conn.isReady) rejectReady(error);
        const inflight = [...conn.pending.values()];
        conn.pending.clear();
        for (const req of inflight) {
          req.cleanup();
          req.reject(error);
        }
        sock.destroy();
      },
    };

    sock.on("error", (err) => {
      conn.failAll(new RpcTransportError(err.message, { cause: err }));
    });
    sock.on("end", () => {
      conn.failAll(new RpcTransportError("herdr-core socket closed without a response"));
    });
    sock.on("close", () => {
      conn.failAll(new RpcTransportError("herdr-core socket closed without a response"));
    });
    sock.on("connect", () => {
      if (conn.closed) return;
      const helloLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } });
      try {
        sock.write(`${helloLine}\n`);
      } catch (err) {
        conn.failAll(new RpcTransportError(err instanceof Error ? err.message : String(err), { cause: err }));
      }
    });
    sock.on("data", (chunk: string) => {
      if (conn.closed) return;
      const overflow = () =>
        conn.failAll(new BackendError("hc_buffer_overflow", `herdr-core RPC response exceeded ${this.maxBufferBytes} bytes`));
      const chunkHasNewline = chunk.includes("\n");
      if (!chunkHasNewline) {
        // Still inside one unterminated line: refuse to grow the buffer past the cap (drop the socket; the next
        // request opens a fresh connection).
        const chunkBytes = Buffer.byteLength(chunk, "utf8");
        if (conn.bufferBytes + chunkBytes > this.maxBufferBytes) {
          overflow();
          return;
        }
        conn.buffer += chunk;
        conn.bufferBytes += chunkBytes;
        return;
      }
      if (conn.bufferBytes + Buffer.byteLength(chunk.slice(0, chunk.indexOf("\n")), "utf8") > this.maxBufferBytes) {
        overflow();
        return;
      }
      conn.buffer += chunk;
      let nl = conn.buffer.indexOf("\n");
      while (nl !== -1) {
        const line = conn.buffer.slice(0, nl);
        conn.buffer = conn.buffer.slice(nl + 1);
        nl = conn.buffer.indexOf("\n");
        if (!line.trim()) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line) as JsonRpcResponse;
        } catch {
          conn.failAll(new Error(`herdr-core returned invalid JSON: ${line.slice(0, 200)}`));
          return;
        }
        if (msg.id === 1 && !conn.isReady) {
          if (msg.error) {
            conn.failAll(mapHcRpcError(msg.error));
            return;
          }
          conn.isReady = true;
          resolveReady();
          this.updateRpcSocketRef(conn);
          continue;
        }
        if (typeof msg.id === "number") {
          const req = conn.pending.get(msg.id);
          if (!req) continue;
          conn.pending.delete(msg.id);
          conn.completedCount++;
          req.cleanup();
          this.updateRpcSocketRef(conn);
          if (msg.error) req.reject(mapHcRpcError(msg.error));
          else req.resolve(msg.result);
        }
      }
      if (conn.closed) return;
      // The remaining tail lies entirely within this chunk (it contained a newline).
      conn.bufferBytes = Buffer.byteLength(conn.buffer, "utf8");
      if (conn.bufferBytes > this.maxBufferBytes) overflow();
    });

    this.rpcConn = conn;
    return conn;
  }

  private getOrOpenRpcConn(): { conn: PersistentRpcConn; reused: boolean } {
    const existing = this.rpcConn;
    if (existing && !existing.closed && !existing.retiring && !existing.socket.destroyed && existing.socket.writable) {
      return { conn: existing, reused: existing.isReady || existing.completedCount > 0 };
    }
    if (existing && !existing.closed && !existing.retiring) {
      existing.failAll(new RpcTransportError("herdr-core socket is no longer writable"));
    }
    return { conn: this.openRpcConn(), reused: false };
  }

  private rpcCallOnConn(
    conn: PersistentRpcConn,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    effective: AbortSignal,
  ): Promise<unknown> {
    if (effective.aborted) {
      return Promise.reject(new BackendError("aborted", "herdr-core request aborted"));
    }
    if (conn.closed) {
      return Promise.reject(new RpcTransportError("herdr-core socket closed without a response"));
    }

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let waitingReady = false;
      let registeredId: number | null = null;
      let timer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        clearTimeout(timer);
        effective.removeEventListener("abort", onAbort);
      };

      const finishReject = (err: unknown, tearDownIfIdle = false, retireIfBusy = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (waitingReady) {
          waitingReady = false;
          conn.waiters = Math.max(0, conn.waiters - 1);
        }
        if (registeredId !== null) {
          conn.pending.delete(registeredId);
          registeredId = null;
        }
        if (tearDownIfIdle && conn.pending.size === 0 && conn.waiters === 0) {
          conn.failAll(err);
        } else {
          if (retireIfBusy) {
            // A timed-out request may mean the daemon is stuck on this connection. Keep the other in-flight requests
            // (they may still be answered), but route new ones to a fresh socket instead of queueing them behind it.
            conn.retiring = true;
            if (this.rpcConn === conn) this.rpcConn = null;
          }
          this.updateRpcSocketRef(conn);
        }
        reject(err);
      };

      const onAbort = () => {
        const tearDown = this.disposed || !conn.isReady;
        finishReject(new BackendError("aborted", "herdr-core request aborted"), tearDown);
      };

      timer = setTimeout(() => {
        finishReject(new Error(`herdr-core request timed out after ${timeoutMs} ms (${method})`), true, true);
      }, timeoutMs);
      timer.unref?.();
      effective.addEventListener("abort", onAbort, { once: true });

      const sendRequest = () => {
        if (settled) return;
        if (conn.closed || conn.socket.destroyed || !conn.socket.writable) {
          finishReject(new RpcTransportError("herdr-core socket closed without a response"));
          return;
        }
        const id = conn.nextId++;
        registeredId = id;
        conn.pending.set(id, {
          id,
          method,
          resolve: (value) => {
            if (settled) return;
            settled = true;
            registeredId = null;
            resolve(value);
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            registeredId = null;
            reject(err);
          },
          cleanup,
        });
        this.updateRpcSocketRef(conn);
        const callLine = JSON.stringify({ jsonrpc: "2.0", id, method, params });
        try {
          conn.socket.write(`${callLine}\n`);
        } catch (err) {
          conn.failAll(new RpcTransportError(err instanceof Error ? err.message : String(err), { cause: err }));
        }
      };

      if (conn.isReady) {
        sendRequest();
        return;
      }

      waitingReady = true;
      conn.waiters++;
      this.updateRpcSocketRef(conn);
      conn.ready.then(
        () => {
          if (waitingReady) {
            waitingReady = false;
            conn.waiters = Math.max(0, conn.waiters - 1);
          }
          sendRequest();
        },
        (err) => {
          finishReject(err);
        },
      );
    });
  }

  private async rpcCall(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const effective = this.effectiveSignal(signal);
    if (effective.aborted) throw new BackendError("aborted", "herdr-core request aborted");
    const { conn, reused } = this.getOrOpenRpcConn();
    try {
      return await this.rpcCallOnConn(conn, method, params, timeoutMs, effective);
    } catch (err) {
      const canRetry =
        reused &&
        !this.disposed &&
        !effective.aborted &&
        err instanceof RpcTransportError &&
        conn.closed &&
        IDEMPOTENT_RPC_METHODS.has(method);
      if (!canRetry) throw err;
      const { conn: fresh } = this.getOrOpenRpcConn();
      return this.rpcCallOnConn(fresh, method, params, timeoutMs, effective);
    }
  }
}

/** Factory creating a `HerdrCoreClient` implementing `PaneBackendClient` over the local `herdr-core` socket. */
export function createHerdrCoreClient(options: HerdrCoreClientOptions = {}): HerdrCoreClient {
  return new HerdrCoreClient(options);
}
