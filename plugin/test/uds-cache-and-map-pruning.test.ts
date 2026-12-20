import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import {
  clearPiCompanionStatusCache,
  installPiCompanion,
  PI_COMPANION_MARKER,
  piCompanionInstallStatus,
} from "../server/harness/pi/companion-install.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { encodeHcFrame, HC_FRAME_KIND } from "../server/herdr-core/transport.js";
import {
  checkPaseoUsageGuard,
  clearPaseoUsageGuardCache,
  PASEO_USAGE_GUARD_WARNING,
} from "../server/paseo-usage-guard.js";
import { createRexClient } from "../server/rex/client.js";
import { clearFindOnPathCache, findOnPath } from "../server/rpc-support.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { muxChatReconnectRpc, muxOverviewRpc } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  clearFindOnPathCache();
  clearPiCompanionStatusCache();
  clearPaseoUsageGuardCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface MockHcServer {
  socketPath: string;
  sockets: Socket[];
  getConnectionCount(): number;
  getHelloCount(): number;
  calls: Array<{ id: number | string; method: string; params: Record<string, unknown> }>;
  pushNotification(method: string, params: Record<string, unknown>): void;
}

async function startMockHcServer(
  handler: (method: string, params: Record<string, unknown>, sock: Socket) => Promise<unknown> | unknown,
): Promise<MockHcServer> {
  const dir = await mkdtemp(join(tmpdir(), "hc-uds-reuse-"));
  const socketPath = join(dir, "default.sock");
  let connectionCount = 0;
  let helloCount = 0;
  const sockets: Socket[] = [];
  const subSockets: Socket[] = [];
  const calls: Array<{ id: number | string; method: string; params: Record<string, unknown> }> = [];

  const server: Server = createServer((sock) => {
    connectionCount += 1;
    sockets.push(sock);
    let rxBuf: Buffer = Buffer.alloc(0);
    let isFramed = false;
    sock.on("error", () => {});

    const dispatch = (req: { id: number | string; method: string; params?: Record<string, unknown> }, framedReply: boolean) => {
      calls.push({ id: req.id, method: req.method, params: req.params ?? {} });
      const writeReply = (payload: Record<string, unknown>) => {
        if (sock.destroyed) return;
        const json = JSON.stringify({ jsonrpc: "2.0", id: req.id, ...payload });
        if (framedReply) sock.write(encodeHcFrame(0, HC_FRAME_KIND.DATA, Buffer.from(json, "utf8")));
        else sock.write(`${json}\n`);
      };
      if (req.method === "hello") {
        helloCount += 1;
        const wantFramed = req.params?.framed === true;
        if (wantFramed) isFramed = true;
        writeReply({ result: { generation: 1, version: "0.1.23", framed: wantFramed, features: ["automatic_input"] } });
        return;
      }
      if (req.method === "events.subscribe") {
        subSockets.push(sock);
      }
      void Promise.resolve()
        .then(() => handler(req.method, req.params ?? {}, sock))
        .then(
          (result) => writeReply({ result }),
          (err: unknown) => {
            const e = err as { kind?: string; message?: string };
            writeReply({
              error: { code: -32000, message: e.message ?? String(err), data: { kind: e.kind ?? "hc_error" } },
            });
          },
        );
    };

    sock.on("data", (chunk: Buffer) => {
      rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
      while (!isFramed) {
        const nl = rxBuf.indexOf(0x0a);
        if (nl === -1) return;
        const line = rxBuf.subarray(0, nl).toString("utf8").trim();
        rxBuf = rxBuf.subarray(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: number | string; method: string; params?: Record<string, unknown> };
        dispatch(req, false);
        if (isFramed) break;
      }
      while (isFramed && rxBuf.length >= 9) {
        const channel = rxBuf.readUInt32LE(0);
        const kind = rxBuf.readUInt8(4);
        const len = rxBuf.readUInt32LE(5);
        if (rxBuf.length < 9 + len) return;
        const payload = rxBuf.subarray(9, 9 + len);
        rxBuf = rxBuf.subarray(9 + len);
        if (channel === 0 && kind === HC_FRAME_KIND.DATA) {
          const req = JSON.parse(payload.toString("utf8")) as { id: number | string; method: string; params?: Record<string, unknown> };
          dispatch(req, true);
        }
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
    pushNotification(method: string, params: Record<string, unknown>) {
      const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
      for (const s of subSockets) {
        if (!s.destroyed) s.write(line);
      }
    },
  };
}

describe("HerdrCoreClient persistent UDS connection reuse (#17-4)", () => {
  it("opens only 1 UDS connection and 1 hello handshake across 100 consecutive RPC calls", async () => {
    let seq = 0;
    const srv = await startMockHcServer((method) => {
      if (method === "server.status") {
        seq += 1;
        return { version: "0.1.23", live: seq };
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => client.dispose());

    for (let i = 1; i <= 100; i++) {
      const status = await client.hcStatus();
      expect(status.available).toBe(true);
      expect(status.liveTerminals).toBe(i);
    }

    expect(srv.getConnectionCount()).toBe(1);
    expect(srv.getHelloCount()).toBe(1);
    expect(srv.calls.filter((c) => c.method === "server.status")).toHaveLength(100);
  });

  it("multiplexes concurrent calls over 1 UDS connection (including out-of-order responses) and preserves socket on RPC error", async () => {
    const resolvers = new Map<string, () => void>();
    const srv = await startMockHcServer(async (method, params) => {
      if (method === "terminal.read") {
        const term = String(params.terminal);
        await new Promise<void>((resolve) => {
          resolvers.set(term, resolve);
        });
        return { text: `screen:${term}` };
      }
      if (method === "terminal.get") {
        throw { kind: "not_found", message: "missing terminal" };
      }
      return { version: "0.1.23", live: 1 };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => client.dispose());

    // Launch 5 concurrent calls on a cold client: must coalesce onto a single UDS socket.
    const pending = ["t1", "t2", "t3", "t4", "t5"].map((id) => client.readPane(`hc:${id}`));
    await vi.waitFor(() => expect(resolvers.size).toBe(5));

    // Resolve out-of-order to verify JSON-RPC id matching.
    for (const id of ["t5", "t2", "t4", "t1", "t3"]) {
      resolvers.get(id)!();
    }
    const results = await Promise.all(pending);
    expect(results.map((r) => r.read.text)).toEqual([
      "screen:t1",
      "screen:t2",
      "screen:t3",
      "screen:t4",
      "screen:t5",
    ]);
    expect(srv.getConnectionCount()).toBe(1);
    expect(srv.getHelloCount()).toBe(1);

    // Application-level JSON-RPC error must NOT tear down the persistent socket.
    await expect(client.paneProcessInfo("hc:missing")).rejects.toMatchObject({ code: "agent_not_found" });
    const status = await client.hcStatus();
    expect(status.available).toBe(true);
    expect(srv.getConnectionCount()).toBe(1);
    expect(srv.getHelloCount()).toBe(1);
  });

  it("automatically reconnects after unexpected socket close (both idle close and same-tick close race) and closes cleanly on dispose()", async () => {
    let serverCloses = 0;
    const srv = await startMockHcServer((method, _params, sock) => {
      if (method === "server.status") {
        return { version: "0.1.23", live: srv.getConnectionCount() };
      }
      sock.destroy();
      return {};
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => client.dispose());

    // 1. Initial call opens connection #1.
    expect((await client.hcStatus()).liveTerminals).toBe(1);
    expect(srv.getConnectionCount()).toBe(1);

    // 2. Unexpected idle socket close -> wait for close to propagate -> next call opens connection #2.
    const firstSock = srv.sockets[0]!;
    const firstClosed = new Promise<void>((resolve) => firstSock.once("close", () => resolve()));
    firstSock.destroy();
    await firstClosed;
    await new Promise((resolve) => setTimeout(resolve, 15));

    expect((await client.hcStatus()).liveTerminals).toBe(2);
    expect(srv.getConnectionCount()).toBe(2);
    expect(srv.getHelloCount()).toBe(2);

    // 3. Same-tick close race: server destroys connection #2 right before next idempotent call -> client retries transparently on connection #3.
    const secondSock = srv.sockets[1]!;
    secondSock.destroy();
    const afterRace = await client.hcStatus();
    expect(afterRace.available).toBe(true);
    expect(afterRace.liveTerminals).toBe(3);
    expect(srv.getConnectionCount()).toBe(3);
    expect(srv.getHelloCount()).toBe(3);

    // 4. dispose() closes the persistent socket cleanly and blocks subsequent calls without opening a new socket.
    const thirdSock = srv.sockets[2]!;
    const thirdClosed = new Promise<void>((resolve) => {
      thirdSock.once("close", () => {
        serverCloses += 1;
        resolve();
      });
    });
    client.dispose();
    await thirdClosed;
    expect(serverCloses).toBe(1);
    await expect(client.ping()).rejects.toMatchObject({ code: "aborted" });
    expect(srv.getConnectionCount()).toBe(3);
  });

  it("never resends a non-idempotent write after a transport failure on a reused connection", async () => {
    const srv = await startMockHcServer((method, _params, sock) => {
      if (method === "server.status") return { version: "0.1.23", live: srv.getConnectionCount() };
      if (method === "terminal.keys") {
        // The daemon may have applied the keystrokes before the socket died: the client must not replay them.
        sock.destroy();
        return {};
      }
      return {};
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => client.dispose());
    const keysCalls = () => srv.calls.filter((c) => c.method === "terminal.keys").length;

    // 1. Write reaches the daemon, then the reused socket dies without a reply: reject, no replay, no new socket.
    expect((await client.hcStatus()).liveTerminals).toBe(1);
    await expect(client.paneSendKeys("hc:t1", ["a"])).rejects.toThrow(/socket closed|ECONNRESET|EPIPE/);
    expect(keysCalls()).toBe(1);
    expect(srv.getConnectionCount()).toBe(1);

    // 2. Same-tick close race on a reused socket: the write fails rather than being retried on a fresh connection.
    expect((await client.hcStatus()).liveTerminals).toBe(2);
    srv.sockets[1]!.destroy();
    await expect(client.paneSendKeys("hc:t1", ["b"])).rejects.toThrow(/socket closed|ECONNRESET|EPIPE/);
    expect(keysCalls()).toBe(1);
    expect(srv.getConnectionCount()).toBe(2);

    // 3. The same race for an idempotent read is retried exactly once on a fresh connection.
    expect((await client.hcStatus()).liveTerminals).toBe(3);
    srv.sockets[2]!.destroy();
    expect((await client.hcStatus()).liveTerminals).toBe(4);
    expect(srv.getConnectionCount()).toBe(4);
    expect(keysCalls()).toBe(1);
  });

  it("routes new requests to a fresh socket after a timeout on a busy connection, closing the old one once drained", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const srv = await startMockHcServer((method, params) => {
        if (method === "server.status") return { version: "0.1.23", live: srv.getConnectionCount() };
        if (method === "terminal.read" && String(params.terminal).startsWith("stuck")) return new Promise(() => {});
        return { text: "ok" };
      });
      const client = createHerdrCoreClient({ socketPath: srv.socketPath, snapshotCacheTtlMs: 0 });
      cleanups.push(() => client.dispose());

      expect((await client.hcStatus()).liveTerminals).toBe(1);
      const firstClosed = new Promise<void>((resolve) => srv.sockets[0]!.once("close", () => resolve()));
      let firstOpen = true;
      void firstClosed.then(() => { firstOpen = false; });

      const stuck1 = client.readPane("hc:stuck1");
      const stuck1Error = stuck1.then(() => null, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(2_000);
      const stuck2 = client.readPane("hc:stuck2");
      const stuck2Error = stuck2.then(() => null, (err: unknown) => err);
      await vi.waitFor(() => expect(srv.calls.filter((c) => c.method === "terminal.read")).toHaveLength(2));

      // stuck1 times out while stuck2 is still in flight: the old socket stays open for stuck2, new work goes elsewhere.
      await vi.advanceTimersByTimeAsync(3_100);
      expect(String(await stuck1Error)).toMatch(/timed out/);
      expect((await client.hcStatus()).liveTerminals).toBe(2);
      expect((await client.readPane("hc:t1")).read.text).toBe("ok");
      expect(srv.getConnectionCount()).toBe(2);
      expect(firstOpen).toBe(true);

      // Once stuck2 times out too, the retired socket is drained and closed; the fresh one keeps serving.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(String(await stuck2Error)).toMatch(/timed out/);
      await firstClosed;
      expect((await client.hcStatus()).liveTerminals).toBe(2);
      expect(srv.getConnectionCount()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TTL and mtime/size caches (#17-5)", () => {
  it("findOnPath caches hits and misses within TTL, expires after TTL, and invalidates immediately on PATH change", async () => {
    const dirA = await mkdtemp(join(tmpdir(), "path-cache-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "path-cache-b-"));
    cleanups.push(() => rm(dirA, { recursive: true, force: true }));
    cleanups.push(() => rm(dirB, { recursive: true, force: true }));

    const binA = join(dirA, "demo-cli");
    const binB = join(dirB, "demo-cli");
    await writeFile(binA, "#!/bin/sh\nexit 0\n");
    await chmod(binA, 0o755);
    await writeFile(binB, "#!/bin/sh\nexit 0\n");
    await chmod(binB, 0o755);

    let clock = 10_000;
    const now = () => clock;

    // 1. Initial lookup finds binA.
    expect(await findOnPath("demo-cli", { PATH: dirA }, { ttlMs: 5000, now })).toBe(binA);

    // 2. Delete binA on disk: within TTL, cached result is still returned without re-scanning.
    await rm(binA);
    clock += 4999;
    expect(await findOnPath("demo-cli", { PATH: dirA }, { ttlMs: 5000, now })).toBe(binA);

    // 3. Different PATH bypasses dirA's cache immediately and resolves binB.
    expect(await findOnPath("demo-cli", { PATH: dirB }, { ttlMs: 5000, now })).toBe(binB);

    // 4. After TTL expires on dirA, lookup re-scans and observes missing binary (null).
    clock += 1;
    expect(await findOnPath("demo-cli", { PATH: dirA }, { ttlMs: 5000, now })).toBeNull();

    // 5. Recreate binA: negative lookup stays cached until TTL expires, then resolves binA.
    await writeFile(binA, "#!/bin/sh\nexit 0\n");
    await chmod(binA, 0o755);
    clock += 2000;
    expect(await findOnPath("demo-cli", { PATH: dirA }, { ttlMs: 5000, now })).toBeNull();
    clock += 3000;
    expect(await findOnPath("demo-cli", { PATH: dirA }, { ttlMs: 5000, now })).toBe(binA);
  });

  it("piCompanionInstallStatus caches SHA-256 verdict by (path, mtimeMs, size) and invalidates on modification or deletion", async () => {
    const home = await mkdtemp(join(tmpdir(), "pi-cache-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, ".pi", "agent"), { recursive: true });

    const installed = await installPiCompanion({ env: {}, home });
    expect(installed.state).toBe("current");
    clearPiCompanionStatusCache();

    const readFileSpy = vi.spyOn(fs, "readFile");

    // 1. Cold check reads file once and hashes it.
    expect((await piCompanionInstallStatus({}, home)).state).toBe("current");
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // 2. Unchanged file: subsequent calls hit mtime/size cache with ZERO extra readFile calls.
    expect((await piCompanionInstallStatus({}, home)).state).toBe("current");
    expect((await piCompanionInstallStatus({}, home)).state).toBe("current");
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // 3. Changing file content/size immediately invalidates cache and re-reads.
    await writeFile(installed.path, `${PI_COMPANION_MARKER}\n// modified\n`);
    expect((await piCompanionInstallStatus({}, home)).state).toBe("outdated");
    expect(readFileSpy).toHaveBeenCalledTimes(2);

    // 4. Cached again for the updated file.
    expect((await piCompanionInstallStatus({}, home)).state).toBe("outdated");
    expect(readFileSpy).toHaveBeenCalledTimes(2);

    // 5. Changing only mtime invalidates cache and triggers re-read.
    const future = new Date(Date.now() + 60_000);
    await utimes(installed.path, future, future);
    expect((await piCompanionInstallStatus({}, home)).state).toBe("outdated");
    expect(readFileSpy).toHaveBeenCalledTimes(3);

    // 6. Deleting file invalidates cache and returns "missing".
    await rm(installed.path);
    expect((await piCompanionInstallStatus({}, home)).state).toBe("missing");
    expect(readFileSpy).toHaveBeenCalledTimes(3);
  });

  it("checkPaseoUsageGuard caches parsed config by (path, mtimeMs, size) and invalidates immediately on change or deletion", async () => {
    const home = await mkdtemp(join(tmpdir(), "paseo-guard-cache-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const paseoDir = join(home, ".paseo");
    await mkdir(paseoDir, { recursive: true });
    const configPath = join(paseoDir, "config.json");
    await writeFile(configPath, JSON.stringify({ daemon: { usage: { enabled: false } } }));

    const readFileSpy = vi.spyOn(fs, "readFile");
    const parseSpy = vi.spyOn(JSON, "parse");

    // 1. Cold check reads and parses once.
    const first = await checkPaseoUsageGuard({ home, env: {} });
    expect(first).toEqual({ configPath, usageEnabled: false, safe: true, warning: null });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // 2. Repeated calls on unchanged file hit cache with 0 additional reads or parses.
    const second = await checkPaseoUsageGuard({ home, env: {} });
    expect(second).toEqual(first);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // 3. Modifying config.json invalidates cache immediately.
    await writeFile(configPath, JSON.stringify({ daemon: { usage: { enabled: true } } }));
    const updated = await checkPaseoUsageGuard({ home, env: {} });
    expect(updated).toEqual({
      configPath,
      usageEnabled: true,
      safe: false,
      warning: PASEO_USAGE_GUARD_WARNING,
    });
    expect(readFileSpy).toHaveBeenCalledTimes(2);
    expect(parseSpy).toHaveBeenCalledTimes(2);

    // 4. Touching mtime invalidates cache and re-reads.
    const future = new Date(Date.now() + 60_000);
    await utimes(configPath, future, future);
    await checkPaseoUsageGuard({ home, env: {} });
    expect(readFileSpy).toHaveBeenCalledTimes(3);
    expect(parseSpy).toHaveBeenCalledTimes(3);

    // 5. Removing config.json invalidates cache and falls back to default warning.
    await rm(configPath);
    const missing = await checkPaseoUsageGuard({ home, env: {} });
    expect(missing).toEqual({
      configPath,
      usageEnabled: "default",
      safe: false,
      warning: PASEO_USAGE_GUARD_WARNING,
    });
    expect(readFileSpy).toHaveBeenCalledTimes(3);
  });
});

describe("ID-keyed Map pruning against live IDs (#17-5)", () => {
  it("HerdrCoreClient prunes revisionByAddr, pendingLaunches, and lastTtyByAddr as terminals close", async () => {
    let liveTerminals = [
      {
        address: "t1",
        pid: 101,
        cwd: "/repo",
        state: "live",
        turn: 1,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: null,
        foreground: { pid: 101, name: "bash", argv: ["-bash"], cwd: "/repo" },
      },
      {
        address: "t2",
        pid: 102,
        cwd: "/repo",
        state: "live",
        turn: 1,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb2" },
        status: null,
        foreground: { pid: 102, name: "bash", argv: ["-bash"], cwd: "/repo" },
      },
      {
        address: "t3",
        pid: 103,
        cwd: "/repo",
        state: "live",
        turn: 1,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb3" },
        status: null,
        foreground: { pid: 103, name: "bash", argv: ["-bash"], cwd: "/repo" },
      },
    ];

    const srv = await startMockHcServer((method, params) => {
      if (method === "terminal.list") return { terminals: liveTerminals };
      if (method === "terminal.get") {
        const match = liveTerminals.find((t) => t.address === params.terminal);
        if (!match) throw { kind: "not_found", message: "missing" };
        return match;
      }
      if (method === "terminal.label") return { ok: true };
      if (method === "terminal.attach") return { channel: 1, automatic_input: true };
      if (method === "terminal.send") return { turn: 2, started: true };
      if (method === "terminal.kill") {
        liveTerminals = liveTerminals.filter((t) => t.address !== params.terminal);
        return { ok: true };
      }
      if (method === "events.subscribe") return { seq: 1, terminals: liveTerminals };
      return {};
    });

    const client = createHerdrCoreClient({
      socketPath: srv.socketPath,
      snapshotCacheTtlMs: 0,
      resolveTty: async (pid) => `/dev/pts/${pid}`,
      home: tmpdir(),
      env: {},
    });
    cleanups.push(() => client.dispose());

    // The per-address maps live in the client's injected `HcAddressState` collaborator.
    const internals = (client as unknown as {
      addresses: {
        revisionByAddr: Map<string, number>;
        pendingLaunches: Map<string, unknown>;
        lastTtyByAddr: Map<string, unknown>;
      };
    }).addresses;

    // Populate all three maps for t1, t2, t3.
    for (const addr of ["t1", "t2", "t3"]) {
      await client.paneProcessInfo(`hc:${addr}`);
      await client.startAgent({ paneId: `hc:${addr}`, kind: "claude", name: `agent-${addr}` });
    }
    expect(internals.revisionByAddr.size).toBe(3);
    expect(internals.pendingLaunches.size).toBe(3);
    expect(internals.lastTtyByAddr.size).toBe(3);

    // 1. Closing tab tb2 prunes t2 immediately.
    await client.closeTab("hc:tab:sp1:tb2");
    expect(internals.revisionByAddr.has("t2")).toBe(false);
    expect(internals.pendingLaunches.has("t2")).toBe(false);
    expect(internals.lastTtyByAddr.has("t2")).toBe(false);
    expect(internals.revisionByAddr.size).toBe(2);

    // 2. Receiving a "finished" notification prunes t3 immediately.
    const sub = client.subscribe([{ type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value?.event).toBe("observer.connected");
    const nextEvent = iter.next();
    liveTerminals = liveTerminals.filter((t) => t.address !== "t3");
    srv.pushNotification("event", { kind: "finished", terminal: "t3" });
    await vi.waitFor(() => expect(internals.revisionByAddr.has("t3")).toBe(false));
    expect(internals.pendingLaunches.has("t3")).toBe(false);
    expect(internals.lastTtyByAddr.has("t3")).toBe(false);
    sub.close();
    await nextEvent;

    // 3. When remaining terminal t1 disappears, snapshot prunes maps down to 0.
    liveTerminals = [];
    await client.listPanes();
    expect(internals.revisionByAddr.size).toBe(0);
    expect(internals.pendingLaunches.size).toBe(0);
    expect(internals.lastTtyByAddr.size).toBe(0);
  });

  it("RexClient prunes customNames, revisionByBlock, and pendingLaunches as blocks close", async () => {
    let localBlocks = ["block:b1", "block:b2", "block:b3"];
    let localUnreachable = false;

    const client = createRexClient({
      home: tmpdir(),
      env: {},
      localCacheTtlMs: 0,
      execRex: async (args) => {
        const cmdArgs = args.slice(1);
        const [cmd, sub] = cmdArgs;

        if (cmd === "ls") {
          if (localUnreachable) {
            throw new Error("no server running");
          }
          const blocks = localBlocks;
          const sessions = blocks.length > 0 ? [{ session_id: "session:s1", label: "main" }] : [];
          return { stdout: JSON.stringify({ sessions }), stderr: "" };
        }
        if (cmd === "window" && sub === "ls") {
          const blocks = localBlocks;
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w1",
                  session_id: "session:s1",
                  label: "win",
                  index: 0,
                  active: true,
                  layers: [
                    {
                      blocks: blocks.map((id, index) => ({
                        block_id: id,
                        creator_name: "com.superlogical.terminal",
                        index,
                        focused: index === 0,
                      })),
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (cmd === "block" && sub === "close") {
          const id = cmdArgs.at(-1)!;
          localBlocks = localBlocks.filter((b) => b !== id);
          return { stdout: "", stderr: "" };
        }
        if (cmd === "block" && sub === "call") {
          const method = cmdArgs[cmdArgs.indexOf("-b") + 2];
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                shell_pid: 1000,
                tty: "/dev/pts/1",
                foreground: { pid: 1000, name: "bash", argv: ["-bash"], cwd: "/work" },
              }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify("/work"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("bash"), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({}), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        if (cmd === "send" || cmd === "send-key") return { stdout: "", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    cleanups.push(() => client.dispose());

    const internals = (client as unknown as {
      blocks: {
        customNames: Map<string, string | null>;
        revisionByBlock: Map<string, number>;
        pendingLaunches: Map<string, unknown>;
      };
    }).blocks;

    // Populate maps across blocks b1/b2/b3.
    for (const id of ["rex:block:b1", "rex:block:b2", "rex:block:b3"]) {
      await client.startAgent({ paneId: id, kind: "claude", name: `name-${id}` });
    }
    expect(internals.customNames.size).toBe(3);
    expect(internals.revisionByBlock.size).toBe(3);
    expect(internals.pendingLaunches.size).toBe(3);

    // 1. closePane immediately prunes b2.
    await client.closePane("rex:block:b2");
    expect(internals.customNames.has("rex:block:b2")).toBe(false);
    expect(internals.revisionByBlock.has("rex:block:b2")).toBe(false);
    expect(internals.pendingLaunches.has("rex:block:b2")).toBe(false);
    expect(internals.customNames.size).toBe(2);

    // 2. Transient local server outage must NOT wipe b1/b3 entries.
    localUnreachable = true;
    await client.listPanes();
    expect(internals.customNames.has("rex:block:b1")).toBe(true);
    expect(internals.customNames.has("rex:block:b3")).toBe(true);
    localUnreachable = false;

    // 3. Snapshot with b3 gone prunes b3, retaining only b1.
    localBlocks = ["block:b1"];
    await client.listPanes();
    expect([...internals.customNames.keys()]).toEqual(["rex:block:b1"]);
    expect([...internals.revisionByBlock.keys()]).toEqual(["rex:block:b1"]);
    expect([...internals.pendingLaunches.keys()]).toEqual(["rex:block:b1"]);

    // 4. Closing last local block shrinks all maps to 0 on next snapshot.
    localBlocks = [];
    await client.listPanes();
    expect(internals.customNames.size).toBe(0);
    expect(internals.revisionByBlock.size).toBe(0);
    expect(internals.pendingLaunches.size).toBe(0);
  });

  it("rpc.ts prunes reconnectLastAttempt when chats are archived or cooldown expires", async () => {
    let clock = 50_000;
    const reconnectLastAttempt = new Map<string, number>();
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const adapter = makeFakeAdapter(new FakeTranscript());

    const makeAgent = (id: string): AgentInfo => ({
      terminal_id: `term-${id}`,
      pane_id: `pane-${id}`,
      agent: FAKE_HARNESS_ID,
      name: id,
      cwd: "/work",
      foreground_cwd: "/work",
      title: null,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "fake",
      agent_status: "idle",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: `sess-${id}` },
      workspace_id: "w1",
      tab_id: "t1",
      focused: false,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: null,
      revision: 1,
    });

    const agents = [makeAgent("1"), makeAgent("2"), makeAgent("3")];
    let liveChatIds = ["chat-1", "chat-2", "chat-3"];
    const reloadCalls: string[] = [];

    const paseo = {
      agents: {
        list: async () => ({
          entries: liveChatIds.map((chatId, idx) => {
            const num = chatId.split("-")[1]!;
            return {
              agent: {
                id: chatId,
                provider: `mux-${FAKE_HARNESS_ID}`,
                cwd: "/work",
                title: `Chat ${num}`,
                updatedAt: new Date(clock - idx * 1000).toISOString(),
                lastUserMessageAt: null,
                archivedAt: null,
                persistence: {
                  sessionId: `sess-${num}`,
                  metadata: {
                    pluginProviderPersistence: persistenceOf(
                      bindingOf(agents[Number(num) - 1]!, adapter),
                    ),
                  },
                },
              },
            };
          }),
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        }),
        ref: (id: string) => ({
          reload: async () => {
            reloadCalls.push(id);
          },
        }),
      },
    };

    const stop = registerManagementRpcs(
      {
        handle: (rpc, fn) => {
          handlers.set(rpc.name, fn as (input: unknown, ctx: unknown) => Promise<unknown>);
        },
      },
      {
        readSettings: async () => ({ piEnabled: true }),
        harnesses: [adapter],
        openSessions: new OpenSessions(),
        now: () => clock,
        reconnectCooldownMs: 20_000,
        reconnectLastAttempt,
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => ({ configPath: "/tmp/c", usageEnabled: false, safe: true, warning: null }),
        backend: {
          connect: async () => ({ version: "1.0.0" }),
          request: mockBackendRequest(async (method) => {
            if (method === "agent.list") return { type: "agent_list", agents };
            if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
            if (method === "tab.list") return { type: "tab_list", tabs: [] };
            if (method === "pane.list") return { type: "pane_list", panes: [] };
            throw new Error(`unexpected ${method}`);
          }),
        },
      },
    );
    cleanups.push(stop);

    const reconnect = handlers.get(muxChatReconnectRpc.name)!;
    const overview = handlers.get(muxOverviewRpc.name)!;

    // 1. Reconnect all 3 live chats -> map records 3 entries.
    await reconnect({}, { paseo });
    expect(reloadCalls).toEqual(["chat-1", "chat-2", "chat-3"]);
    expect(reconnectLastAttempt.size).toBe(3);

    // 2. Archive chat-2 -> next overview prunes chat-2 immediately while retaining live chat-1 and chat-3 within cooldown.
    liveChatIds = ["chat-1", "chat-3"];
    clock += 5_000;
    await overview({ noAutoStart: true }, { paseo });
    expect([...reconnectLastAttempt.keys()].sort()).toEqual(["chat-1", "chat-3"]);

    // 3. Advance clock past reconnectCooldownMs -> overview prunes remaining expired entries to 0.
    clock += 15_000;
    await overview({ noAutoStart: true }, { paseo });
    expect(reconnectLastAttempt.size).toBe(0);
  });
});
