import { connect } from "node:net";
import { sanitizeBracketedText } from "../backend/shell-quote.js";
import { BackendError } from "../backend/types.js";
import {
  DEFAULT_ATTACH_COLS,
  DEFAULT_ATTACH_ROWS,
  encodeHcFrame,
  HC_FRAME_KIND,
  HC_OBSERVE_MAX_BYTES,
  IDEMPOTENT_RPC_METHODS,
  type JsonRpcResponse,
  mapHcRpcError,
  type PersistentRpcConn,
  type RpcLane,
  RpcTransportError,
  SLOW_LIST_RPC_METHODS,
} from "./transport.js";
import { takeHcFirstPaint } from "./paint.js";
import type { HcTerminal } from "./parse.js";
import type { DisposeScope } from "../backend/dispose-scope.js";

/** Persistent UDS JSON-RPC connections (fast + slow-list lanes) and framed bracketed paste of `HerdrCoreClient`. */
export class HerdrCoreRpc {
  private readonly socketPath: string;
  private readonly maxBufferBytes: number;
  private readonly scope: DisposeScope;
  private readonly lanes: Record<RpcLane, PersistentRpcConn | null> = {
    fast: null,
    list: null,
  };
  private readonly openConns = new Set<PersistentRpcConn>();

  constructor(deps: { socketPath: string; maxBufferBytes: number; scope: DisposeScope }) {
    this.socketPath = deps.socketPath;
    this.maxBufferBytes = deps.maxBufferBytes;
    this.scope = deps.scope;
  }

  /** Fails every in-flight request and drops all persistent (and retiring) sockets (client dispose). */
  closeConnection(error: unknown): void {
    this.lanes.fast = null;
    this.lanes.list = null;
    for (const conn of [...this.openConns]) {
      conn.failAll(error);
    }
  }

  /**
   * Deliver a standalone bracketed paste (`\x1b[200~...\x1b[201~`) without pressing Enter via
   * `herdr-core`'s framed `terminal.attach` channel.
   */
  async sendFramedBracketedPaste(
    addr: string,
    text: string,
    timeoutMs: number,
    signal?: AbortSignal,
    prefetchedTerm?: HcTerminal,
  ): Promise<void> {
    const safeText = sanitizeBracketedText(text);
    if (!safeText) return;
    await this.sendFramedInput(
      addr,
      Buffer.from(`\x1b[200~${safeText}\x1b[201~`, "utf8"),
      timeoutMs,
      signal,
      prefetchedTerm,
    );
  }

  /**
   * Deliver raw bytes without pressing Enter via `herdr-core`'s framed `terminal.attach` channel
   * (`resumed: true` so existing viewer size is untouched; uses `AUTOMATIC_INPUT` kind 6 when
   * negotiated so `draft_wait` is not triggered).
   */
  async sendFramedInput(
    addr: string,
    payloadBytes: Buffer,
    timeoutMs: number,
    signal?: AbortSignal,
    prefetchedTerm?: HcTerminal,
  ): Promise<void> {
    const effective = this.scope.effectiveSignal(signal);
    if (payloadBytes.byteLength === 0) return;
    const term =
      prefetchedTerm ?? ((await this.rpcCall("terminal.get", { terminal: addr }, timeoutMs, effective)) as HcTerminal);
    const cols = typeof term?.cols === "number" && term.cols > 0 ? term.cols : DEFAULT_ATTACH_COLS;
    const rows = typeof term?.rows === "number" && term.rows > 0 ? term.rows : DEFAULT_ATTACH_ROWS;

    await new Promise<void>((resolve, reject) => {
      if (effective.aborted) {
        reject(this.scope.abortError("herdr-core request aborted", effective));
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

      const onAbort = () => finish(this.scope.abortError("herdr-core request aborted", effective));
      effective.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        finish(new BackendError("hc_timeout", `herdr-core framed input timed out after ${timeoutMs}ms`));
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
          const inputKind = result.automatic_input ? HC_FRAME_KIND.AUTOMATIC_INPUT : HC_FRAME_KIND.DATA;
          const combined = Buffer.concat([
            encodeHcFrame(result.channel, inputKind, payloadBytes),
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
            finish(new BackendError("hc_closed", "herdr-core socket closed before framed input completed"));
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

  /**
   * The first paint of one `terminal.attach` with `observe: true` (watch only: never types or resizes). The current
   * size with `resumed: true` is passed too, so a core that ignored `observe` still would not resize the terminal.
   * No input frame is ever written. `null` on timeout, abort, error, a paint over `HC_OBSERVE_MAX_BYTES` or one
   * that does not reach its end marker; the connection is destroyed on every path.
   */
  observeFirstPaint(
    addr: string,
    size: { cols: number; rows: number },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const effective = this.scope.effectiveSignal(signal);
    if (effective.aborted) return Promise.resolve(null);
    return new Promise<string | null>((resolve) => {
      const sock = connect({ path: this.socketPath });
      let settled = false;
      let framed = false;
      let channel: number | null = null;
      let rxBuf: Buffer = Buffer.alloc(0);
      let paint: Buffer = Buffer.alloc(0);

      const finish = (result: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        effective.removeEventListener("abort", onAbort);
        if (channel !== null && sock.writable) sock.write(encodeHcFrame(channel, HC_FRAME_KIND.CLOSE));
        sock.destroy();
        resolve(result);
      };
      const onAbort = () => finish(null);
      effective.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();

      const onFrame = (frameChannel: number, kind: number, payload: Buffer) => {
        if (channel === null) {
          if (frameChannel !== 0 || kind !== HC_FRAME_KIND.DATA) return;
          const msg = JSON.parse(payload.toString("utf8")) as JsonRpcResponse;
          if (msg.id !== 2) return;
          const result = msg.result as { channel?: number } | undefined;
          if (msg.error || typeof result?.channel !== "number") finish(null);
          else channel = result.channel;
          return;
        }
        if (frameChannel !== channel) return;
        // A closed or resized stream means this paint is not the screen `pane.read` showed.
        if (kind === HC_FRAME_KIND.CLOSE || kind === HC_FRAME_KIND.RESIZE) return finish(null);
        if (kind !== HC_FRAME_KIND.DATA) return;
        paint = Buffer.concat([paint, payload]);
        if (paint.length >= HC_OBSERVE_MAX_BYTES) return finish(null);
        const first = takeHcFirstPaint(paint.toString("utf8"));
        if (first !== null) finish(first);
      };

      const onData = (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        if (rxBuf.length > 2 * HC_OBSERVE_MAX_BYTES) return finish(null);
        if (!framed) {
          const nl = rxBuf.indexOf(0x0a);
          if (nl === -1) return;
          const hello = JSON.parse(rxBuf.subarray(0, nl).toString("utf8")) as JsonRpcResponse;
          rxBuf = rxBuf.subarray(nl + 1);
          if (!(hello.result as { framed?: boolean } | undefined)?.framed) return finish(null);
          framed = true;
          const attach = { terminal: addr, cols: size.cols, rows: size.rows, history: 0, resumed: true, observe: true };
          const request = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "terminal.attach", params: attach });
          sock.write(encodeHcFrame(0, HC_FRAME_KIND.DATA, Buffer.from(request, "utf8")));
        }
        while (!settled && rxBuf.length >= 9) {
          const length = rxBuf.readUInt32LE(5);
          if (rxBuf.length < 9 + length) return;
          const frameChannel = rxBuf.readUInt32LE(0);
          const kind = rxBuf.readUInt8(4);
          const payload = rxBuf.subarray(9, 9 + length);
          rxBuf = rxBuf.subarray(9 + length);
          onFrame(frameChannel, kind, payload);
        }
      };

      sock.on("data", (chunk: Buffer) => {
        if (settled) return;
        try {
          onData(chunk);
        } catch {
          finish(null);
        }
      });
      sock.on("error", () => finish(null));
      sock.on("close", () => finish(null));
      sock.on("connect", () => {
        const hello = { jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1, framed: true } };
        sock.write(`${JSON.stringify(hello)}\n`);
      });
    });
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

  private laneForMethod(method: string): RpcLane {
    return SLOW_LIST_RPC_METHODS.has(method) ? "list" : "fast";
  }

  private openRpcConn(lane: RpcLane): PersistentRpcConn {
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
      lane,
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
        if (this.lanes[conn.lane] === conn) this.lanes[conn.lane] = null;
        this.openConns.delete(conn);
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

    this.lanes[lane] = conn;
    this.openConns.add(conn);
    return conn;
  }

  private getOrOpenRpcConn(lane: RpcLane): { conn: PersistentRpcConn; reused: boolean } {
    const existing = this.lanes[lane];
    if (existing && !existing.closed && !existing.retiring && !existing.socket.destroyed && existing.socket.writable) {
      return { conn: existing, reused: existing.isReady || existing.completedCount > 0 };
    }
    if (existing && !existing.closed && !existing.retiring) {
      existing.failAll(new RpcTransportError("herdr-core socket is no longer writable"));
    }
    return { conn: this.openRpcConn(lane), reused: false };
  }

  private rpcCallOnConn(
    conn: PersistentRpcConn,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    effective: AbortSignal,
  ): Promise<unknown> {
    if (effective.aborted) {
      return Promise.reject(this.scope.abortError("herdr-core request aborted", effective));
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
            // (they may still be answered), but route new ones on this lane to a fresh socket instead of queueing them behind it.
            conn.retiring = true;
            if (this.lanes[conn.lane] === conn) this.lanes[conn.lane] = null;
          }
          this.updateRpcSocketRef(conn);
        }
        reject(err);
      };

      const onAbort = () => {
        const tearDown = this.scope.disposed || !conn.isReady;
        finishReject(this.scope.abortError("herdr-core request aborted", effective), tearDown);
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

  async rpcCall(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const effective = this.scope.effectiveSignal(signal);
    if (effective.aborted) throw this.scope.abortError("herdr-core request aborted", effective);
    const lane = this.laneForMethod(method);
    const { conn, reused } = this.getOrOpenRpcConn(lane);
    try {
      return await this.rpcCallOnConn(conn, method, params, timeoutMs, effective);
    } catch (err) {
      const canRetry =
        reused &&
        !this.scope.disposed &&
        !effective.aborted &&
        err instanceof RpcTransportError &&
        conn.closed &&
        IDEMPOTENT_RPC_METHODS.has(method);
      if (!canRetry) throw err;
      const { conn: fresh } = this.getOrOpenRpcConn(lane);
      return this.rpcCallOnConn(fresh, method, params, timeoutMs, effective);
    }
  }
}
