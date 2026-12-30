import type { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { BackendError } from "../backend/types.js";
import { hcCoreStateDir } from "./session-resolve.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
/** Message of herdr-core's `BackendError("aborted", ...)`, passed to the shared `raceAbort`. */
export const HC_ABORT_MESSAGE = "herdr-core request aborted";
/**
 * Default watch window (ms) passed to `herdr-core` `terminal.interrupt` (`timeout` in seconds).
 * Kept shorter than `TurnTracker`'s 10s `interruptPendingMs` so stubborn programs do not stall
 * the fast RPC lane or Stop button response for 10s, while still observing prompt stops cleanly.
 */
export const DEFAULT_HC_INTERRUPT_TIMEOUT_MS = 3000;
/**
 * Dedicated timeout (ms) for `herdr-core` `terminal.send` RPCs (`agentPrompt` and `startAgent`).
 * Must exceed `herdr-core`'s 60s `draft_wait` plus its `SendResult.started` observation window
 * so a delayed send does not time out client-side and surface as `delivery_uncertain`.
 */
export const HC_SEND_TIMEOUT_MS = 90_000;
export const DEFAULT_RECONNECT_BASE_MS = 500;
export const DEFAULT_RECONNECT_MAX_MS = 5000;
/** Default TTL (ms) for caching `HerdrCoreClient` snapshots and serving `pane.process_info({ cached: true })`. */
export const DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS = 1200;
/**
 * Default maximum bytes buffered for a single `herdr-core` line/frame stream before disconnecting cleanly.
 * Matches Rex's capture limit: a 2000-line `terminal.read` with JSON-escaped ANSI can exceed 4 MiB.
 */
export const DEFAULT_HC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** Default maximum queued lines in a `herdr-core` event subscription before disconnecting to resync cleanly. */
export const DEFAULT_HC_MAX_EVENT_QUEUE = 1024;
/** Longest wait (ms) for the first paint of one styled observation; a local core answers in about a millisecond. */
export const HC_OBSERVE_TIMEOUT_MS = 2000;
/** `herdr-core` stops an unacknowledged stream here and no `CREDIT` is sent: a screen that needs more reads as unknown. */
export const HC_OBSERVE_MAX_BYTES = 256 * 1024;
export const DEFAULT_ATTACH_COLS = 200;
export const DEFAULT_ATTACH_ROWS = 120;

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

export interface JsonRpcResponse {
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: { kind?: string; hint?: string } };
  method?: string;
  params?: Record<string, unknown>;
}

export const IDEMPOTENT_RPC_METHODS = new Set([
  "server.status",
  "terminal.list",
  "terminal.get",
  "terminal.read",
  "doc.get",
]);

export type RpcLane = "fast" | "list";

/**
 * Slow cluster-wide list RPC methods that fan out over SSH to remote machines.
 * Routed onto a dedicated persistent UDS lane so they never head-of-line block
 * fast local / single-terminal RPCs on the primary lane.
 */
export const SLOW_LIST_RPC_METHODS = new Set(["terminal.list"]);

export class RpcTransportError extends Error {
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

export interface PersistentRpcConn {
  lane: RpcLane;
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

/** Shown in the chat; also follows "could not be sent:" when images were already pasted. */
export const HC_STILL_STARTING_MESSAGE = "The terminal is still starting, so the message was not typed";

export function mapHcRpcError(err: { code?: number; message?: string; data?: { kind?: string; hint?: string } }): BackendError {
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
    case "unavailable":
      // `terminal.send` refuses a terminal whose output has not settled, and only its hint says nothing was typed.
      // Any other `unavailable` may follow a write.
      if (typeof err.data?.hint === "string" && err.data.hint.startsWith("nothing was typed")) {
        return new BackendError("unavailable", HC_STILL_STARTING_MESSAGE, { preWrite: true, reason: "still_starting" });
      }
      return new BackendError(kind, message);
    default:
      return new BackendError(kind, message);
  }
}
