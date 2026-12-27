// Agent-neutral local Unix domain socket server for synchronous hook approval decisions.
//
// Security invariants:
// - Local Unix domain sockets ONLY (`{ path }`), zero TCP/HTTP/DNS/network I/O.
// - Socket path strictly <= 100 UTF-8 bytes (macOS sockaddr_un.sun_path safety).
// - Dedicated socket directory hardened to `0700` owned by current UID (never symlink).
// - Socket hardened to `0600`; existing non-sockets or active listeners are never unlinked.
// - Strict NDJSON v1 framing: max 32 KiB request line, max 8 KiB response line, at-most-once reply.
// - Clean shutdown (`stop()`) sends `fallback`/`server_stopping` to all waiting clients before closing.
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  formatHookWireResponse,
  HOOK_PROTOCOL_VERSION,
  MAX_HOOK_REQUEST_BYTES,
  MAX_HOOK_RESPONSE_BYTES,
  parseHookWireRequest,
  type HookDecisionConnection,
  type HookDecisionReply,
  type HookWirePaneHints,
  type HookWireRequest,
  type HookWireResponse,
} from "./hook-decision-protocol.js";
import { MAX_UNIX_SOCKET_PATH_BYTES, resolveHookSocketPath } from "./hook-socket-path.mjs";
import { createLogger, extractErrorCode } from "./log.js";
import { observability } from "./observability.js";

const hookLog = createLogger("hook-decision");

export {
  HOOK_PROTOCOL_VERSION,
  MAX_HOOK_REQUEST_BYTES,
  MAX_HOOK_RESPONSE_BYTES,
  MAX_UNIX_SOCKET_PATH_BYTES,
  resolveHookSocketPath,
  type HookDecisionConnection,
  type HookDecisionReply,
  type HookWirePaneHints,
  type HookWireRequest,
  type HookWireResponse,
};

export const DEFAULT_MAX_CONCURRENT_CONNECTIONS = 128;
export const DEFAULT_REQUEST_READ_TIMEOUT_MS = 2_000;
export const STALE_SOCKET_PROBE_TIMEOUT_MS = 500;
export const STOP_CLOSE_GRACE_MS = 250;

const POST_END_DESTROY_MS = 1_000;

export type HookServerStartResult =
  | {
      readonly ok: true;
      readonly socketPath: string;
      readonly socketDir: string;
      readonly source: "override" | "primary" | "fallback" | "explicit";
    }
  | {
      readonly ok: false;
      readonly reason:
        | "path_too_long"
        | "unsafe_state_base"
        | "state_base_error"
        | "unsafe_socket_dir"
        | "unsafe_socket_path"
        | "socket_in_use"
        | "bind_failed"
        | "chmod_failed";
      readonly message: string;
      readonly socketPath?: string;
    };

export interface HookDecisionServerOptions {
  readonly onRequest: (request: HookWireRequest, connection: HookDecisionConnection) => void | Promise<void>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  /** Explicit socket path (optional; still subject to the 100-byte ceiling and dir/socket hardening). */
  readonly socketPath?: string;
  /** Override current process UID check (used in tests). */
  readonly getuid?: () => number;
  readonly maxConcurrentConnections?: number;
  readonly requestReadTimeoutMs?: number;
  readonly staleProbeTimeoutMs?: number;
  readonly stopGraceMs?: number;
  readonly log?: (message: string) => void;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

async function verifyPrivateSocketDir(
  dirPath: string,
  stat: Stats,
  currentUid: number | undefined,
  allowAutoChmod: boolean,
): Promise<string | null> {
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return `Hook socket directory is not a regular directory: ${dirPath}`;
  }
  if (currentUid !== undefined && stat.uid !== currentUid) {
    return `Hook socket directory is owned by another user: ${dirPath}`;
  }
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) {
    if (!allowAutoChmod) {
      return `Hook socket directory does not have private (0700) permissions: ${dirPath}`;
    }
    try {
      await fs.chmod(dirPath, 0o700);
    } catch (error) {
      return `Failed to tighten hook socket directory permissions to 0700 (${dirPath}): ${String(error)}`;
    }
    let updated: Stats;
    try {
      updated = await fs.lstat(dirPath);
    } catch (error) {
      return `Failed to re-inspect hook socket directory (${dirPath}): ${String(error)}`;
    }
    if (updated.isSymbolicLink() || !updated.isDirectory()) {
      return `Hook socket directory is not a regular directory after chmod: ${dirPath}`;
    }
    if (currentUid !== undefined && updated.uid !== currentUid) {
      return `Hook socket directory is owned by another user after chmod: ${dirPath}`;
    }
    if ((updated.mode & 0o777) !== 0o700) {
      return `Hook socket directory does not have private (0700) permissions: ${dirPath}`;
    }
  }
  return null;
}

async function ensurePrivateSocketDir(
  dirPath: string,
  currentUid: number | undefined,
  allowAutoChmod: boolean,
): Promise<string | null> {
  try {
    const stat = await fs.lstat(dirPath);
    return await verifyPrivateSocketDir(dirPath, stat, currentUid, allowAutoChmod);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return `Failed to inspect hook socket directory (${dirPath}): ${String(error)}`;
    }
  }
  try {
    await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(dirPath);
    return await verifyPrivateSocketDir(dirPath, stat, currentUid, allowAutoChmod);
  } catch (error) {
    return `Failed to create private hook socket directory (${dirPath}): ${String(error)}`;
  }
}

type SocketProbeResult = "active" | "stale" | "absent" | "unknown";

function probeExistingUnixSocket(socketPath: string, timeoutMs: number): Promise<SocketProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const probe = net.connect({ path: socketPath });
    const finish = (outcome: SocketProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish("unknown"), timeoutMs);
    timer.unref?.();
    probe.once("connect", () => finish("active"));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") finish("stale");
      else if (error.code === "ENOENT") finish("absent");
      else finish("unknown");
    });
  });
}

class SocketConnectionHandle implements HookDecisionConnection {
  private _nonce = "";
  private _replied = false;
  private _closed = false;
  private readonly closeListeners = new Set<() => void>();
  private postEndTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on("close", () => this.markClosed());
    socket.on("error", () => {
      // Prevent unhandled socket 'error' events from crashing the process; close fires next.
    });
  }

  get nonce(): string {
    return this._nonce;
  }

  setNonce(nonce: string): void {
    this._nonce = nonce;
  }

  get isOpen(): boolean {
    return !this._closed && !this.socket.destroyed && this.socket.writable;
  }

  get hasReplied(): boolean {
    return this._replied;
  }

  onClose(listener: () => void): () => void {
    if (this._closed) {
      queueMicrotask(listener);
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  destroy(): void {
    this.clearPostEndTimer();
    if (!this.socket.destroyed) this.socket.destroy();
    this.markClosed();
  }

  send(reply: HookDecisionReply): Promise<void> {
    if (this._replied) {
      return Promise.reject(new Error("Hook connection has already replied"));
    }
    if (!this.isOpen) {
      return Promise.reject(new Error("Hook socket is closed or not writable"));
    }
    const line = `${JSON.stringify(formatHookWireResponse(this._nonce, reply))}\n`;
    const byteLength = Buffer.byteLength(line, "utf8");
    if (byteLength > MAX_HOOK_RESPONSE_BYTES) {
      hookLog.warn("response_too_large", { bytes: byteLength });
      this.writeFallbackBestEffort("response_too_large");
      return Promise.reject(
        new Error(`Hook response exceeds ${MAX_HOOK_RESPONSE_BYTES} UTF-8 bytes (${byteLength} bytes)`),
      );
    }
    return this.writeRawLine(line);
  }

  /** Internal helper for protocol validation errors or shutdown before a normal reply. */
  sendProtocolFallback(nonce: string, reason: string): Promise<void> {
    if (this._replied || !this.isOpen) return Promise.resolve();
    const line = `${JSON.stringify(formatHookWireResponse(nonce, { action: "fallback", reason }))}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_HOOK_RESPONSE_BYTES) {
      this.destroy();
      return Promise.resolve();
    }
    return this.writeRawLine(line).catch(() => {
      this.destroy();
    });
  }

  private writeFallbackBestEffort(reason: string): void {
    if (this._replied || !this.isOpen) return;
    const line = `${JSON.stringify(formatHookWireResponse(this._nonce, { action: "fallback", reason }))}\n`;
    if (Buffer.byteLength(line, "utf8") <= MAX_HOOK_RESPONSE_BYTES) {
      void this.writeRawLine(line).catch(() => this.destroy());
    } else {
      this.destroy();
    }
  }

  private writeRawLine(line: string): Promise<void> {
    this._replied = true;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let finishCallbackFired = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.socket.off("error", onError);
        this.socket.off("close", onCloseDuringWrite);
        if (err) reject(err);
        else resolve();
      };
      const onError = (err: Error) => finish(err);
      const onCloseDuringWrite = (hadError: boolean) => {
        if (!finishCallbackFired || hadError) {
          finish(new Error("Hook socket closed before response write completed"));
        }
      };
      this.socket.once("error", onError);
      this.socket.once("close", onCloseDuringWrite);
      try {
        this.socket.end(line, "utf8", () => {
          finishCallbackFired = true;
          this.schedulePostEndDestroy();
          if (!settled && !this.socket.errored) finish();
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private schedulePostEndDestroy(): void {
    this.clearPostEndTimer();
    this.postEndTimer = setTimeout(() => {
      if (!this.socket.destroyed) this.socket.destroy();
    }, POST_END_DESTROY_MS);
    this.postEndTimer.unref?.();
  }

  private clearPostEndTimer(): void {
    if (this.postEndTimer) {
      clearTimeout(this.postEndTimer);
      this.postEndTimer = null;
    }
  }

  private markClosed(): void {
    this.clearPostEndTimer();
    if (this._closed) return;
    this._closed = true;
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

export class HookDecisionServer {
  private server: net.Server | null = null;
  private boundSocketPath: string | null = null;
  private stopping = false;
  private readonly activeConnections = new Set<SocketConnectionHandle>();
  private readonly maxConcurrentConnections: number;
  private readonly requestReadTimeoutMs: number;
  private readonly staleProbeTimeoutMs: number;
  private readonly stopGraceMs: number;

  constructor(private readonly options: HookDecisionServerOptions) {
    this.maxConcurrentConnections = Math.max(1, options.maxConcurrentConnections ?? DEFAULT_MAX_CONCURRENT_CONNECTIONS);
    this.requestReadTimeoutMs = Math.max(50, options.requestReadTimeoutMs ?? DEFAULT_REQUEST_READ_TIMEOUT_MS);
    this.staleProbeTimeoutMs = Math.max(50, options.staleProbeTimeoutMs ?? STALE_SOCKET_PROBE_TIMEOUT_MS);
    this.stopGraceMs = Math.max(20, options.stopGraceMs ?? STOP_CLOSE_GRACE_MS);
  }

  get socketPath(): string | null {
    return this.boundSocketPath;
  }

  get isListening(): boolean {
    return Boolean(this.server?.listening) && this.boundSocketPath !== null;
  }

  get activeConnectionCount(): number {
    return this.activeConnections.size;
  }

  async start(): Promise<HookServerStartResult> {
    if (this.server) {
      return {
        ok: true,
        socketPath: this.boundSocketPath ?? "",
        socketDir: this.boundSocketPath ? path.dirname(this.boundSocketPath) : "",
        source: "explicit",
      };
    }
    this.stopping = false;
    const currentUid = this.currentUid();

    let socketPath: string;
    let socketDir: string;
    let source: "override" | "primary" | "fallback" | "explicit";

    if (typeof this.options.socketPath === "string" && this.options.socketPath.trim().length > 0) {
      socketPath = path.resolve(this.options.socketPath.trim());
      const pathBytes = Buffer.byteLength(socketPath, "utf8");
      if (pathBytes > MAX_UNIX_SOCKET_PATH_BYTES) {
        hookLog.warn("server_start_failed", { reason: "path_too_long" });
        return {
          ok: false,
          reason: "path_too_long",
          message: `Hook socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} UTF-8 bytes (${pathBytes} bytes): ${socketPath}`,
          socketPath,
        };
      }
      socketDir = path.dirname(socketPath);
      source = "explicit";
    } else {
      const resolved = resolveHookSocketPath({
        env: this.options.env,
        home: this.options.home,
        getuid: this.options.getuid,
        ensureStateBase: true,
      });
      if (!resolved.ok) {
        hookLog.warn("server_start_failed", { reason: resolved.reason });
        return {
          ok: false,
          reason: resolved.reason,
          message: resolved.message,
          ...(resolved.candidatePath ? { socketPath: resolved.candidatePath } : {}),
        };
      }
      socketPath = resolved.socketPath;
      socketDir = resolved.socketDir;
      source = resolved.source;
    }

    // Only plugin-owned directories (primary/fallback) may be auto-tightened to 0700;
    // caller-supplied override/explicit directories must never have their permissions mutated.
    const allowAutoChmod = source === "primary" || source === "fallback";
    const dirErr = await ensurePrivateSocketDir(socketDir, currentUid, allowAutoChmod);
    if (dirErr) {
      hookLog.warn("server_start_failed", { reason: "unsafe_socket_dir" });
      return { ok: false, reason: "unsafe_socket_dir", message: dirErr, socketPath };
    }

    const existingErr = await this.prepareSocketPath(socketPath, currentUid);
    if (existingErr) {
      hookLog.warn("server_start_failed", { reason: existingErr.reason });
      return existingErr;
    }

    const server = net.createServer((socket) => this.handleConnection(socket));

    const listenError = await new Promise<Error | null>((resolve) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        resolve(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve(null);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ path: socketPath });
    });

    if (listenError) {
      hookLog.warn("server_start_failed", { reason: "bind_failed", errorCode: extractErrorCode(listenError) });
      try {
        server.close();
      } catch {
        // Ignore close failure after failed listen.
      }
      return {
        ok: false,
        reason: "bind_failed",
        message: `Failed to listen on hook socket (${socketPath}): ${listenError.message}`,
        socketPath,
      };
    }

    server.on("error", (error) => {
      hookLog.warn(
        "socket_error",
        { errorCode: extractErrorCode(error) },
        { key: "server_error", windowMs: 60_000, maxInWindow: 5 },
      );
      this.options.log?.(`hook decision server error: ${error.message}`);
    });

    const chmodErr = await this.hardenBoundSocket(socketPath, currentUid);
    if (chmodErr) {
      hookLog.warn("server_start_failed", { reason: "chmod_failed" });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await this.unlinkBoundSocketIfSafe(socketPath, currentUid);
      return { ok: false, reason: "chmod_failed", message: chmodErr, socketPath };
    }

    this.server = server;
    this.boundSocketPath = socketPath;
    hookLog.info("server_started", { source });
    return { ok: true, socketPath, socketDir, source };
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const server = this.server;
    const socketPath = this.boundSocketPath;
    this.server = null;
    this.boundSocketPath = null;

    const fallbackWrites: Promise<void>[] = [];
    for (const conn of [...this.activeConnections]) {
      if (!conn.hasReplied && conn.isOpen) {
        fallbackWrites.push(conn.sendProtocolFallback(conn.nonce, "server_stopping"));
      }
    }

    if (fallbackWrites.length > 0) {
      await Promise.race([
        Promise.allSettled(fallbackWrites),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.stopGraceMs);
          timer.unref?.();
        }),
      ]);
    }

    for (const conn of [...this.activeConnections]) conn.destroy();
    this.activeConnections.clear();

    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    if (socketPath) {
      await this.unlinkBoundSocketIfSafe(socketPath, this.currentUid());
    }
  }

  private currentUid(): number | undefined {
    if (typeof this.options.getuid === "function") return this.options.getuid();
    return typeof process.getuid === "function" ? process.getuid() : undefined;
  }

  private async prepareSocketPath(
    socketPath: string,
    currentUid: number | undefined,
  ): Promise<Extract<HookServerStartResult, { ok: false }> | null> {
    let stat: Stats;
    try {
      stat = await fs.lstat(socketPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      return {
        ok: false,
        reason: "unsafe_socket_path",
        message: `Cannot inspect existing hook socket path (${socketPath}): ${String(error)}`,
        socketPath,
      };
    }

    if (stat.isSymbolicLink() || !stat.isSocket()) {
      return {
        ok: false,
        reason: "unsafe_socket_path",
        message: `Refusing to overwrite non-socket entry at hook socket path: ${socketPath}`,
        socketPath,
      };
    }

    if (currentUid !== undefined && stat.uid !== currentUid) {
      return {
        ok: false,
        reason: "unsafe_socket_path",
        message: `Refusing to unlink hook socket owned by another user: ${socketPath}`,
        socketPath,
      };
    }

    const probe = await probeExistingUnixSocket(socketPath, this.staleProbeTimeoutMs);
    if (probe === "active") {
      return {
        ok: false,
        reason: "socket_in_use",
        message: `Active listener already bound on hook socket path: ${socketPath}`,
        socketPath,
      };
    }
    if (probe === "absent") return null;
    if (probe !== "stale") {
      return {
        ok: false,
        reason: "unsafe_socket_path",
        message: `Could not verify existing hook socket is stale: ${socketPath}`,
        socketPath,
      };
    }

    // Re-lstat right before unlink so we never remove anything replaced by a non-socket.
    try {
      const recheck = await fs.lstat(socketPath);
      if (recheck.isSymbolicLink() || !recheck.isSocket()) {
        return {
          ok: false,
          reason: "unsafe_socket_path",
          message: `Hook socket path changed to non-socket before unlink: ${socketPath}`,
          socketPath,
        };
      }
      if (currentUid !== undefined && recheck.uid !== currentUid) {
        return {
          ok: false,
          reason: "unsafe_socket_path",
          message: `Hook socket owner changed before unlink: ${socketPath}`,
          socketPath,
        };
      }
      await fs.unlink(socketPath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return {
          ok: false,
          reason: "unsafe_socket_path",
          message: `Failed to remove stale hook socket (${socketPath}): ${String(error)}`,
          socketPath,
        };
      }
    }
    return null;
  }

  private async hardenBoundSocket(socketPath: string, currentUid: number | undefined): Promise<string | null> {
    try {
      if (process.platform !== "win32") await fs.chmod(socketPath, 0o600);
      const stat = await fs.lstat(socketPath);
      if (stat.isSymbolicLink() || !stat.isSocket()) {
        return `Bound hook path is not a Unix socket: ${socketPath}`;
      }
      if (currentUid !== undefined && stat.uid !== currentUid) {
        return `Bound hook socket is owned by another user: ${socketPath}`;
      }
      if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) {
        return `Bound hook socket does not have 0600 permissions: ${socketPath}`;
      }
      return null;
    } catch (error) {
      return `Failed to harden hook socket (${socketPath}): ${String(error)}`;
    }
  }

  private async unlinkBoundSocketIfSafe(socketPath: string, currentUid: number | undefined): Promise<void> {
    try {
      const stat = await fs.lstat(socketPath);
      if (stat.isSymbolicLink() || !stat.isSocket()) return;
      if (currentUid !== undefined && stat.uid !== currentUid) return;
      await fs.unlink(socketPath);
    } catch {
      // Already removed or inaccessible.
    }
  }

  private handleConnection(socket: net.Socket): void {
    const conn = new SocketConnectionHandle(socket);

    if (this.stopping) {
      hookLog.debug("connection_fallback", { reason: "server_stopping" });
      void conn.sendProtocolFallback("", "server_stopping");
      return;
    }
    if (this.activeConnections.size >= this.maxConcurrentConnections) {
      hookLog.warn(
        "connection_fallback",
        { reason: "capacity_exceeded", active: this.activeConnections.size },
        { key: "conn_fallback:capacity_exceeded", windowMs: 60_000, maxInWindow: 5 },
      );
      observability.recordApprovalHookFallback("capacity_exceeded");
      void conn.sendProtocolFallback("", "capacity_exceeded");
      return;
    }

    this.activeConnections.add(conn);
    conn.onClose(() => this.activeConnections.delete(conn));

    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let requestHandled = false;

    const readTimer = setTimeout(() => {
      if (requestHandled) return;
      requestHandled = true;
      socket.off("data", onData);
      hookLog.warn(
        "connection_fallback",
        { reason: "read_timeout" },
        { key: "conn_fallback:read_timeout", windowMs: 60_000, maxInWindow: 5 },
      );
      observability.recordApprovalHookFallback("read_timeout");
      void conn.sendProtocolFallback("", "read_timeout");
    }, this.requestReadTimeoutMs);
    readTimer.unref?.();

    conn.onClose(() => clearTimeout(readTimer));

    const onData = (rawChunk: Buffer | string) => {
      if (requestHandled) return;
      const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
      const newlineIdx = chunk.indexOf(0x0a);

      if (newlineIdx === -1) {
        bufferedBytes += chunk.length;
        if (bufferedBytes > MAX_HOOK_REQUEST_BYTES) {
          requestHandled = true;
          clearTimeout(readTimer);
          socket.off("data", onData);
          chunks.length = 0;
          hookLog.warn(
            "connection_fallback",
            { reason: "request_too_large" },
            { key: "conn_fallback:request_too_large", windowMs: 60_000, maxInWindow: 5 },
          );
          observability.recordApprovalHookFallback("request_too_large");
          void conn.sendProtocolFallback("", "request_too_large");
          return;
        }
        chunks.push(chunk);
        return;
      }

      const totalLineBytes = bufferedBytes + newlineIdx;
      requestHandled = true;
      clearTimeout(readTimer);
      socket.off("data", onData);

      if (totalLineBytes > MAX_HOOK_REQUEST_BYTES) {
        chunks.length = 0;
        hookLog.warn(
          "connection_fallback",
          { reason: "request_too_large" },
          { key: "conn_fallback:request_too_large", windowMs: 60_000, maxInWindow: 5 },
        );
        observability.recordApprovalHookFallback("request_too_large");
        void conn.sendProtocolFallback("", "request_too_large");
        return;
      }

      chunks.push(chunk.subarray(0, newlineIdx));
      let lineBuf = Buffer.concat(chunks, totalLineBytes);
      chunks.length = 0;
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }

      const parsed = parseHookWireRequest(lineBuf.toString("utf8"));
      if (!parsed.ok) {
        hookLog.warn(
          "protocol_error",
          { reason: parsed.reason },
          { key: `protocol_error:${parsed.reason}`, windowMs: 60_000, maxInWindow: 5 },
        );
        observability.recordApprovalHookFallback("protocol_error");
        void conn.sendProtocolFallback(parsed.nonce, parsed.reason);
        return;
      }

      conn.setNonce(parsed.request.nonce);
      Promise.resolve()
        .then(() => this.options.onRequest(parsed.request, conn))
        .catch((error) => {
          hookLog.warn(
            "handler_error",
            { errorCode: extractErrorCode(error) },
            { key: "handler_error", windowMs: 60_000, maxInWindow: 5 },
          );
          observability.recordApprovalHookFallback("handler_error");
          if (!conn.hasReplied && conn.isOpen) {
            void conn.sendProtocolFallback(parsed.request.nonce, "handler_error");
          }
        });
    };

    socket.on("data", onData);
  }
}
