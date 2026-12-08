import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { BackendError } from "../backend/types.js";
import { hcCoreStateDir } from "./session-resolve.js";
import { sanitizeBracketedPasteText, type HcTerminal } from "./parse.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
export const PROMPT_REQUEST_TIMEOUT_MS = 15000;
export const DEFAULT_RECONNECT_BASE_MS = 500;
export const DEFAULT_RECONNECT_MAX_MS = 5000;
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

export interface JsonRpcResponse {
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: { kind?: string; hint?: string } };
  method?: string;
  params?: Record<string, unknown>;
}

export type HcRpcCallFn = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<unknown>;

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

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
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
    default:
      return new BackendError(kind, message);
  }
}

export function hcRpcCall(
  socketPath: string,
  effective: AbortSignal,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  if (effective.aborted) return Promise.reject(new BackendError("aborted", "herdr-core request aborted"));
  return new Promise<unknown>((resolve, reject) => {
    const sock = connect({ path: socketPath });
    let buffer = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      effective.removeEventListener("abort", onAbort);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };
    const onAbort = () => fail(new BackendError("aborted", "herdr-core request aborted"));

    timer = setTimeout(() => {
      fail(new Error(`herdr-core request timed out after ${timeoutMs} ms (${method})`));
    }, timeoutMs);
    timer.unref?.();
    effective.addEventListener("abort", onAbort, { once: true });

    sock.setEncoding("utf8");
    sock.on("error", fail);
    sock.on("close", () => {
      if (!settled) fail(new Error("herdr-core socket closed without a response"));
    });
    sock.on("connect", () => {
      const helloLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } });
      const callLine = JSON.stringify({ jsonrpc: "2.0", id: 2, method, params });
      sock.write(`${helloLine}\n${callLine}\n`);
    });
    sock.on("data", (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line.trim()) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line) as JsonRpcResponse;
        } catch {
          fail(new Error(`herdr-core returned invalid JSON: ${line.slice(0, 200)}`));
          return;
        }
        if (msg.id === 1) {
          if (msg.error) {
            fail(mapHcRpcError(msg.error));
            return;
          }
          continue;
        }
        if (msg.id === 2) {
          if (settled) return;
          settled = true;
          cleanup();
          sock.end();
          if (msg.error) reject(mapHcRpcError(msg.error));
          else resolve(msg.result);
          return;
        }
      }
    });
  });
}

/**
 * Deliver a standalone bracketed paste (`\x1b[200~...\x1b[201~`) without pressing Enter via
 * `herdr-core`'s framed `terminal.attach` channel (`resumed: true` so existing viewer size is
 * untouched; uses `AUTOMATIC_INPUT` kind 6 when negotiated so `draft_wait` is not triggered).
 */
export async function sendHcFramedBracketedPaste(
  socketPath: string,
  effective: AbortSignal,
  rpcCall: HcRpcCallFn,
  addr: string,
  text: string,
  timeoutMs: number,
): Promise<void> {
  const safeText = sanitizeBracketedPasteText(text);
  if (!safeText) return;
  const term = (await rpcCall("terminal.get", { terminal: addr }, timeoutMs, effective)) as HcTerminal;
  const cols = typeof term?.cols === "number" && term.cols > 0 ? term.cols : DEFAULT_ATTACH_COLS;
  const rows = typeof term?.rows === "number" && term.rows > 0 ? term.rows : DEFAULT_ATTACH_ROWS;

  await new Promise<void>((resolve, reject) => {
    if (effective.aborted) {
      reject(new BackendError("aborted", "herdr-core request aborted"));
      return;
    }
    const sock = connect({ path: socketPath });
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
      finish(new BackendError("hc_unavailable", `herdr-core socket error (${socketPath}): ${err.message}`));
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
