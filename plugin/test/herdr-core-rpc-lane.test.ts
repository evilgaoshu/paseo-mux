import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DisposeScope } from "../server/backend/dispose-scope.js";
import { BackendError } from "../server/backend/types.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { HerdrCoreRpc } from "../server/herdr-core/rpc.js";
import { DEFAULT_HC_MAX_BUFFER_BYTES, DEFAULT_REQUEST_TIMEOUT_MS } from "../server/herdr-core/transport.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface SerialMockHcServer {
  socketPath: string;
  sockets: Socket[];
  getConnectionCount(): number;
  getHelloCount(): number;
  calls: Array<{ connIndex: number; id: number | string; method: string; params: Record<string, unknown> }>;
}

/**
 * Mock `herdr-core` UDS server matching the real daemon's concurrency model:
 * requests on the SAME UDS connection are processed strictly serially (FIFO),
 * while SEPARATE UDS connections run concurrently.
 */
async function startSerialPerSocketHcServer(
  handler: (
    method: string,
    params: Record<string, unknown>,
    ctx: { connIndex: number; sock: Socket },
  ) => Promise<unknown> | unknown,
): Promise<SerialMockHcServer> {
  const dir = await mkdtemp(join(tmpdir(), "hc-rpc-lane-"));
  const socketPath = join(dir, "default.sock");
  let connectionCount = 0;
  let helloCount = 0;
  const sockets: Socket[] = [];
  const calls: Array<{ connIndex: number; id: number | string; method: string; params: Record<string, unknown> }> = [];

  const server: Server = createServer((sock) => {
    const connIndex = connectionCount++;
    sockets.push(sock);
    let buf = "";
    let chain = Promise.resolve();
    sock.setEncoding("utf8");
    sock.on("error", () => {});

    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        const req = JSON.parse(line) as { id: number | string; method: string; params?: Record<string, unknown> };
        // Serialize all requests arriving on this socket, just like herdr-core does per UDS connection.
        chain = chain.then(async () => {
          if (sock.destroyed) return;
          calls.push({ connIndex, id: req.id, method: req.method, params: req.params ?? {} });
          if (req.method === "hello") {
            helloCount += 1;
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } })}\n`);
            return;
          }
          try {
            const result = await handler(req.method, req.params ?? {}, { connIndex, sock });
            if (!sock.destroyed) {
              sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
            }
          } catch (err) {
            const e = err as { kind?: string; message?: string };
            if (!sock.destroyed) {
              sock.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  error: { code: -32000, message: e.message ?? String(err), data: { kind: e.kind ?? "hc_error" } },
                })}\n`,
              );
            }
          }
        });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  return {
    socketPath,
    sockets,
    getConnectionCount: () => connectionCount,
    getHelloCount: () => helloCount,
    calls,
  };
}

describe("HerdrCoreRpc lane isolation (prevent terminal.list head-of-line blocking)", () => {
  it("does not block terminal.get, server.status, or doc.get while terminal.list is stalled", async () => {
    let releaseList!: () => void;
    let listArrived!: () => void;
    const listArrivedPromise = new Promise<void>((resolve) => {
      listArrived = resolve;
    });
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });

    const srv = await startSerialPerSocketHcServer(async (method, params) => {
      if (method === "terminal.list") {
        listArrived();
        await listGate;
        return { terminals: [{ address: "t1", state: "live" }] };
      }
      if (method === "terminal.get") {
        return { address: params.terminal, state: "live", pid: 42 };
      }
      if (method === "server.status") {
        return { version: "0.1.23", live: 1 };
      }
      if (method === "doc.get") {
        return { value: { spaces: [] } };
      }
      throw { kind: "unknown_method", message: method };
    });

    const scope = new DisposeScope();
    const rpc = new HerdrCoreRpc({
      socketPath: srv.socketPath,
      maxBufferBytes: DEFAULT_HC_MAX_BUFFER_BYTES,
      scope,
    });
    cleanups.push(() => {
      const err = new BackendError("aborted", "cleanup");
      scope.dispose(err);
      rpc.closeConnection(err);
    });

    let listSettled = false;
    const listPromise = rpc
      .rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS)
      .then((res) => {
        listSettled = true;
        return res;
      });

    // Wait until terminal.list is actively stalled on the server's UDS connection.
    await listArrivedPromise;

    // Fast RPCs must complete immediately on a separate UDS socket while terminal.list is still blocked.
    const [term, status, doc] = await Promise.all([
      rpc.rpcCall("terminal.get", { terminal: "t1" }, DEFAULT_REQUEST_TIMEOUT_MS),
      rpc.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS),
      rpc.rpcCall("doc.get", { name: "mux-app" }, DEFAULT_REQUEST_TIMEOUT_MS),
    ]);

    expect(listSettled).toBe(false);
    expect(term).toEqual({ address: "t1", state: "live", pid: 42 });
    expect(status).toEqual({ version: "0.1.23", live: 1 });
    expect(doc).toEqual({ value: { spaces: [] } });

    releaseList();
    expect(await listPromise).toEqual({ terminals: [{ address: "t1", state: "live" }] });

    // Exactly two UDS connections were opened: one dedicated to terminal.list and one shared by fast RPCs.
    expect(srv.getConnectionCount()).toBe(2);
    expect(srv.getHelloCount()).toBe(2);

    const listConn = srv.calls.find((c) => c.method === "terminal.list")!.connIndex;
    const fastConns = new Set(
      srv.calls.filter((c) => c.method !== "hello" && c.method !== "terminal.list").map((c) => c.connIndex),
    );
    expect(fastConns.size).toBe(1);
    expect(fastConns.has(listConn)).toBe(false);
  });

  it("reuses persistent sockets independently per lane and retries idempotent list calls on a closed list socket without touching the fast lane", async () => {
    const srv = await startSerialPerSocketHcServer((method) => {
      if (method === "terminal.list") return { terminals: [] };
      if (method === "server.status") return { version: "0.1.23", live: 0 };
      if (method === "terminal.get") return { address: "t1", state: "live" };
      throw { kind: "unknown_method", message: method };
    });

    const scope = new DisposeScope();
    const rpc = new HerdrCoreRpc({
      socketPath: srv.socketPath,
      maxBufferBytes: DEFAULT_HC_MAX_BUFFER_BYTES,
      scope,
    });
    cleanups.push(() => {
      const err = new BackendError("aborted", "cleanup");
      scope.dispose(err);
      rpc.closeConnection(err);
    });

    // Consecutive calls on both lanes reuse their own persistent socket.
    for (let i = 0; i < 5; i++) {
      await rpc.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS);
      await rpc.rpcCall("terminal.get", { terminal: "t1" }, DEFAULT_REQUEST_TIMEOUT_MS);
      await rpc.rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS);
    }
    expect(srv.getConnectionCount()).toBe(2);
    expect(srv.getHelloCount()).toBe(2);

    const fastConnIdx = srv.calls.find((c) => c.method === "server.status")!.connIndex;
    const listConnIdx = srv.calls.find((c) => c.method === "terminal.list")!.connIndex;
    expect(fastConnIdx).not.toBe(listConnIdx);

    // Same-tick close race on the list lane socket: terminal.list retries transparently on a fresh socket,
    // while the fast lane socket stays open and reused.
    srv.sockets[listConnIdx]!.destroy();
    expect(await rpc.rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS)).toEqual({ terminals: [] });
    expect(srv.getConnectionCount()).toBe(3);

    await rpc.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS);
    expect(srv.getConnectionCount()).toBe(3);
    const lastStatusCall = srv.calls.filter((c) => c.method === "server.status").at(-1)!;
    expect(lastStatusCall.connIndex).toBe(fastConnIdx);
  });

  it("retires a timed-out list socket cleanly without disrupting the fast lane", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let stalledConnIdx: number | null = null;
      const srv = await startSerialPerSocketHcServer((method, _params, ctx) => {
        if (method === "server.status") return { version: "0.1.23", live: 1 };
        if (method === "terminal.get") return { address: "t1", state: "live" };
        if (method === "terminal.list") {
          if (stalledConnIdx !== null && ctx.connIndex === stalledConnIdx) {
            return new Promise(() => {});
          }
          return { terminals: [{ address: "t1", state: "live" }], connIndex: ctx.connIndex };
        }
        throw { kind: "unknown_method", message: method };
      });

      const scope = new DisposeScope();
      const rpc = new HerdrCoreRpc({
        socketPath: srv.socketPath,
        maxBufferBytes: DEFAULT_HC_MAX_BUFFER_BYTES,
        scope,
      });
      cleanups.push(() => {
        const err = new BackendError("aborted", "cleanup");
        scope.dispose(err);
        rpc.closeConnection(err);
      });

      // Warm both lanes.
      await rpc.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS);
      await rpc.rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS);
      expect(srv.getConnectionCount()).toBe(2);

      const fastConnIdx = srv.calls.find((c) => c.method === "server.status")!.connIndex;
      const listConnIdx = srv.calls.find((c) => c.method === "terminal.list")!.connIndex;
      stalledConnIdx = listConnIdx;

      const listSockClosed = new Promise<void>((resolve) => srv.sockets[listConnIdx]!.once("close", () => resolve()));
      let listSockOpen = true;
      void listSockClosed.then(() => {
        listSockOpen = false;
      });

      // Queue two stalled terminal.list calls staggered by 2s on the list lane.
      const stuck1 = rpc.rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS);
      const stuck1Err = stuck1.then(() => null, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(2_000);
      const stuck2 = rpc.rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS);
      const stuck2Err = stuck2.then(() => null, (err: unknown) => err);

      // Advance past stuck1's timeout while stuck2 is still in flight.
      await vi.advanceTimersByTimeAsync(3_100);
      expect(((await stuck1Err) as Error).message).toBe(
        `herdr-core request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS} ms (terminal.list)`,
      );

      // Retired list socket stays open for stuck2; a new terminal.list opens a fresh socket and succeeds.
      expect(listSockOpen).toBe(true);
      const recoveredList = await rpc.rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS);
      expect(recoveredList).toMatchObject({ terminals: [{ address: "t1", state: "live" }] });
      expect((recoveredList as { connIndex: number }).connIndex).not.toBe(listConnIdx);
      expect(srv.getConnectionCount()).toBe(3);

      // Fast lane stayed on its original socket the entire time.
      await rpc.rpcCall("terminal.get", { terminal: "t1" }, DEFAULT_REQUEST_TIMEOUT_MS);
      expect(srv.getConnectionCount()).toBe(3);
      expect(srv.calls.filter((c) => c.method === "terminal.get").at(-1)!.connIndex).toBe(fastConnIdx);

      // Once stuck2 times out too, the retired list socket drains and closes.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(((await stuck2Err) as Error).message).toBe(
        `herdr-core request timed out after ${DEFAULT_REQUEST_TIMEOUT_MS} ms (terminal.list)`,
      );
      await listSockClosed;
      expect(listSockOpen).toBe(false);

      // Subsequent calls keep reusing both active lanes without opening any extra sockets.
      await rpc.rpcCall("terminal.list", { all: false }, DEFAULT_REQUEST_TIMEOUT_MS);
      await rpc.rpcCall("server.status", {}, DEFAULT_REQUEST_TIMEOUT_MS);
      expect(srv.getConnectionCount()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes both fast and list lanes cleanly on HerdrCoreClient.dispose() and fails in-flight requests", async () => {
    let listArrived!: () => void;
    const listArrivedPromise = new Promise<void>((resolve) => {
      listArrived = resolve;
    });
    let stallNextList = false;

    const srv = await startSerialPerSocketHcServer((method) => {
      if (method === "server.status") return { version: "0.1.23", live: 1 };
      if (method === "doc.get") return { value: { spaces: [] } };
      if (method === "terminal.list") {
        if (stallNextList) {
          listArrived();
          return new Promise(() => {});
        }
        return { terminals: [] };
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => client.dispose());

    // Open both persistent lanes (fast via hcStatus/doc.get, list via listPanes).
    expect((await client.hcStatus()).available).toBe(true);
    expect((await client.listPanes()).panes).toEqual([]);
    expect(srv.getConnectionCount()).toBe(2);

    const closedPromises = srv.sockets.map(
      (s) => new Promise<void>((resolve) => s.once("close", () => resolve())),
    );

    // Start an in-flight terminal.list on the list lane, then dispose() the client.
    stallNextList = true;
    const inflightList = client.listPanes();
    await listArrivedPromise;

    client.dispose();

    await expect(inflightList).rejects.toMatchObject({ code: "aborted" });
    await Promise.all(closedPromises);
    await expect(client.ping()).rejects.toMatchObject({ code: "aborted" });
    expect(srv.getConnectionCount()).toBe(2);
  });
});
