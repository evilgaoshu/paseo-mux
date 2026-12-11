import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createMuxProvider, type ProviderHooks } from "../../server/provider.js";
import { registerManagementRpcs, type ManagementDeps } from "../../server/rpc.js";
import type { BackendRequestFn } from "../../server/backend/pane-backend.js";
import type { HarnessAdapter } from "../../server/harness/types.js";
import { SocketBackendClient } from "./socket-backend-client.js";

/**
 * Test wiring: production injects the composite herdr-core + Rex + tmux backend; these suites drive the
 * provider and management RPCs end-to-end against `test/fake-backend.ts` through the socket client instead.
 */
export function createSocketProvider(adapter: HarnessAdapter, getSocketPath: () => Promise<string>, hooks: ProviderHooks = {}) {
  return createMuxProvider(adapter, getSocketPath, {
    createClient: async () => new SocketBackendClient(await getSocketPath()),
    ...hooks,
  });
}

export interface SocketRpcDeps extends Omit<ManagementDeps, "backend"> {
  /** The fake backend's socket. */
  socketPath: string;
  /** Replaces the reachability check (default: reachable, version 0.9.3); throw to simulate a backend that is down. */
  connect?: () => Promise<{ version: string }>;
  /** Replaces the socket request runner. */
  request?: BackendRequestFn;
}

export function registerSocketRpcs(server: Pick<PluginServerContext, "handle">, { socketPath, connect, request, ...deps }: SocketRpcDeps): () => void {
  return registerManagementRpcs(server, {
    backend: {
      connect: connect ?? (async () => ({ version: "0.9.3" })),
      request: request ?? ((method, params, options) => new SocketBackendClient(socketPath).request(method, params, options)),
    },
    ...deps,
  });
}

export interface RpcFaultRule {
  /** Deterministic delay (ms) before the server invokes the handler and replies. */
  delayMs?: number;
  /** Optional JSON-RPC error to inject instead of invoking the handler. */
  error?: { kind?: string; message: string; code?: number };
  /** Number of matching calls this fault applies to (default: unlimited). */
  remaining?: number;
}

export interface RecordedHcRpcCall {
  connIndex: number;
  id: number | string;
  method: string;
  params: Record<string, unknown>;
  startedAt: number;
  finishedAt: number | null;
}

export interface FaultInjectingHcServer {
  readonly socketPath: string;
  readonly sockets: Socket[];
  readonly subscriptionSockets: Socket[];
  readonly calls: RecordedHcRpcCall[];
  getConnectionCount(): number;
  getHelloCount(): number;
  /** Register (or replace) a deterministic fault rule for an RPC method. */
  setFault(method: string, rule: RpcFaultRule): void;
  /** Remove a fault rule for one method, or all fault rules when omitted. */
  clearFaults(method?: string): void;
  /** Resolve once at least `minCount` calls (default 1) to `method` have arrived at the server. */
  waitForCall(method: string, minCount?: number): Promise<RecordedHcRpcCall>;
  /** Push a JSON-RPC notification line to all open `events.subscribe` sockets. */
  pushNotification(notification: Record<string, unknown>): void;
  /** Cancel pending fault timers, destroy all sockets, close the server, and remove the temp socket dir. */
  close(): Promise<void>;
}

/**
 * Deterministic fault-injecting `herdr-core` JSON-RPC 2.0 NDJSON UDS server matching the real daemon's
 * concurrency model: requests on the SAME UDS connection execute strictly serially (FIFO), while
 * SEPARATE UDS connections run concurrently.
 */
export async function startFaultInjectingHcServer(
  handler: (
    method: string,
    params: Record<string, unknown>,
    ctx: { connIndex: number; sock: Socket },
  ) => Promise<unknown> | unknown,
  options: {
    subscribeTerminals?: () => unknown[];
    version?: string;
  } = {},
): Promise<FaultInjectingHcServer> {
  const dir = await mkdtemp(join(tmpdir(), "hc-fault-srv-"));
  const socketPath = join(dir, "default.sock");
  const version = options.version ?? "0.1.23";
  let connectionCount = 0;
  let helloCount = 0;
  let closed = false;
  const sockets: Socket[] = [];
  const subscriptionSockets: Socket[] = [];
  const calls: RecordedHcRpcCall[] = [];
  const faults = new Map<string, RpcFaultRule>();
  const callWaiters: Array<{ method: string; minCount: number; resolve: (call: RecordedHcRpcCall) => void }> = [];
  const pendingTimers = new Set<{ timer: ReturnType<typeof setTimeout>; cancel: () => void }>();

  const notifyWaiters = (method: string) => {
    const matching = calls.filter((c) => c.method === method);
    for (let i = callWaiters.length - 1; i >= 0; i--) {
      const waiter = callWaiters[i];
      if (waiter && waiter.method === method && matching.length >= waiter.minCount) {
        callWaiters.splice(i, 1);
        waiter.resolve(matching[waiter.minCount - 1]!);
      }
    }
  };

  const waitDelay = (ms: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (closed || ms <= 0) {
        resolve(!closed);
        return;
      }
      const entry = {
        timer: setTimeout(() => {
          pendingTimers.delete(entry);
          resolve(!closed);
        }, ms),
        cancel: () => {
          clearTimeout(entry.timer);
          pendingTimers.delete(entry);
          resolve(false);
        },
      };
      pendingTimers.add(entry);
    });

  const consumeFault = (method: string): RpcFaultRule | null => {
    const rule = faults.get(method);
    if (!rule) return null;
    if (rule.remaining !== undefined) {
      if (rule.remaining <= 0) {
        faults.delete(method);
        return null;
      }
      rule.remaining -= 1;
      if (rule.remaining <= 0) faults.delete(method);
    }
    return rule;
  };

  const server: Server = createServer((sock) => {
    const connIndex = connectionCount++;
    sockets.push(sock);
    let buf = "";
    let chain = Promise.resolve();
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("close", () => {
      const idx = subscriptionSockets.indexOf(sock);
      if (idx !== -1) subscriptionSockets.splice(idx, 1);
    });

    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        const req = JSON.parse(line) as { id: number | string; method: string; params?: Record<string, unknown> };
        chain = chain.then(async () => {
          if (closed || sock.destroyed) return;
          const record: RecordedHcRpcCall = {
            connIndex,
            id: req.id,
            method: req.method,
            params: req.params ?? {},
            startedAt: performance.now(),
            finishedAt: null,
          };
          calls.push(record);
          notifyWaiters(req.method);

          if (req.method === "hello") {
            helloCount += 1;
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version } })}\n`);
            record.finishedAt = performance.now();
            return;
          }

          if (req.method === "events.subscribe") {
            subscriptionSockets.push(sock);
            const terminals = options.subscribeTerminals ? options.subscribeTerminals() : [];
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { terminals } })}\n`);
            record.finishedAt = performance.now();
            return;
          }

          const fault = consumeFault(req.method);
          if (fault?.delayMs && fault.delayMs > 0) {
            const completed = await waitDelay(fault.delayMs);
            if (!completed || closed || sock.destroyed) {
              record.finishedAt = performance.now();
              return;
            }
          }

          if (fault?.error) {
            if (!sock.destroyed) {
              sock.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  error: {
                    code: fault.error.code ?? -32000,
                    message: fault.error.message,
                    data: { kind: fault.error.kind ?? "hc_error" },
                  },
                })}\n`,
              );
            }
            record.finishedAt = performance.now();
            return;
          }

          try {
            const result = await handler(req.method, req.params ?? {}, { connIndex, sock });
            if (!closed && !sock.destroyed) {
              sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
            }
          } catch (err) {
            const e = err as { kind?: string; message?: string };
            if (!closed && !sock.destroyed) {
              sock.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  error: { code: -32000, message: e.message ?? String(err), data: { kind: e.kind ?? "hc_error" } },
                })}\n`,
              );
            }
          } finally {
            record.finishedAt = performance.now();
          }
        });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  return {
    socketPath,
    sockets,
    subscriptionSockets,
    calls,
    getConnectionCount: () => connectionCount,
    getHelloCount: () => helloCount,
    setFault(method: string, rule: RpcFaultRule) {
      faults.set(method, { ...rule });
    },
    clearFaults(method?: string) {
      if (method === undefined) faults.clear();
      else faults.delete(method);
    },
    waitForCall(method: string, minCount = 1): Promise<RecordedHcRpcCall> {
      const matching = calls.filter((c) => c.method === method);
      if (matching.length >= minCount) {
        return Promise.resolve(matching[minCount - 1]!);
      }
      return new Promise<RecordedHcRpcCall>((resolve) => {
        callWaiters.push({ method, minCount, resolve });
      });
    },
    pushNotification(notification: Record<string, unknown>) {
      const payload = `${JSON.stringify({ jsonrpc: "2.0", ...notification })}\n`;
      for (const sock of [...subscriptionSockets]) {
        if (!sock.destroyed) sock.write(payload);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const entry of [...pendingTimers]) entry.cancel();
      for (const s of sockets) s.destroy();
      subscriptionSockets.length = 0;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
