import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBackendRegistry,
  type DisposableBackendClient,
  type MuxSettingsValues,
  type SettingsSource,
  type SettingsState,
} from "../server/backend-registry.js";
import { BackendError, ClientRetiredError, isAbortedOrRetiredError } from "../server/backend/types.js";
import { createHerdrCoreClient, type HerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import type { RexChildProcess } from "../server/rex/observer.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { muxSettings } from "../shared/settings.js";

function parseSettings(overrides: Partial<MuxSettingsValues> = {}): MuxSettingsValues {
  return muxSettings.schema.parse(overrides);
}

function makeSubscribableSettings(initial: MuxSettingsValues) {
  let current: SettingsState<MuxSettingsValues> = { status: "ready", revision: "1", values: initial };
  let readCalls = 0;
  let unsubscribeCalls = 0;
  let listener: ((state: SettingsState<MuxSettingsValues>) => void | Promise<void>) | null = null;

  const source: SettingsSource<MuxSettingsValues> = {
    async read() {
      readCalls += 1;
      return current;
    },
    subscribe(fn) {
      listener = fn;
      return () => {
        unsubscribeCalls += 1;
        if (listener === fn) listener = null;
      };
    },
  };

  return {
    source,
    get readCalls() {
      return readCalls;
    },
    get unsubscribeCalls() {
      return unsubscribeCalls;
    },
    push(state: SettingsState<MuxSettingsValues>) {
      current = state;
      listener?.(state);
    },
    pushValid(values: MuxSettingsValues, revision = "next") {
      this.push({ status: "ready", revision, values });
    },
    pushInvalid(error: string, revision = "bad") {
      this.push({ status: "invalid", revision, error });
    },
  };
}

interface StubBackendClient extends DisposableBackendClient {
  readonly id: string;
  readonly kind: "herdr-core" | "rex" | "tmux";
  readonly configKey: string;
  disposeReasons: Array<BackendError | undefined>;
  overviewRetiredCount: number;
  disposed: boolean;
}

function makeStubClient(
  kind: "herdr-core" | "rex" | "tmux",
  configKey: string,
  seq: number,
): StubBackendClient {
  const stub: StubBackendClient = {
    id: `${kind}#${seq}(${configKey})`,
    kind,
    configKey,
    disposeReasons: [],
    overviewRetiredCount: 0,
    disposed: false,
    async request() {
      if (stub.disposed) throw stub.disposeReasons[0] ?? new BackendError("aborted", `${kind} disposed`);
      return {} as never;
    },
    async ping() {
      if (stub.disposed) throw stub.disposeReasons[0] ?? new BackendError("aborted", `${kind} disposed`);
      return { type: "pong", version: "1.0.0", protocol: 1, capabilities: { backend: kind } };
    },
    async integrationList() {
      return { type: "integration_list", integrations: [] };
    },
    subscribe() {
      const empty = (async function* () {})();
      return { [Symbol.asyncIterator]: () => empty, close: () => {} };
    },
    retireOverviewResources() {
      stub.overviewRetiredCount += 1;
    },
    dispose(reason?: BackendError) {
      stub.disposed = true;
      stub.disposeReasons.push(reason);
    },
  };
  return stub;
}

function makeFakeRexChild(): RexChildProcess & { killCalls: number } {
  const ee = new EventEmitter();
  const stdout = new PassThrough();
  const child = Object.assign(ee, {
    stdout,
    stderr: null,
    killCalls: 0,
    kill() {
      child.killCalls += 1;
      stdout.end();
      queueMicrotask(() => ee.emit("close", 0, "SIGTERM"));
      return true;
    },
  });
  return child;
}

async function startFakeHerdrCoreServer(
  socketPath: string,
  opts: { hangMethods?: ReadonlySet<string>; version?: string } = {},
) {
  let connectionCount = 0;
  let openSockets = 0;
  const serverSockets = new Set<Socket>();
  const docSubSockets = new Set<Socket>();

  const server: Server = createServer((sock) => {
    connectionCount += 1;
    openSockets += 1;
    serverSockets.add(sock);
    sock.once("close", () => {
      openSockets -= 1;
      serverSockets.delete(sock);
      docSubSockets.delete(sock);
    });
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.method === "hello") {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { generation: 1 } }) + "\n");
        } else if (msg.method === "events.subscribe") {
          if (Array.isArray(msg.params?.docs)) {
            docSubSockets.add(sock);
          }
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { terminals: [] } }) + "\n");
        } else if (msg.method && opts.hangMethods?.has(msg.method)) {
          // Leave hanging until client aborts/retires.
        } else if (msg.method === "server.status") {
          sock.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { version: opts.version ?? "0.1.9", live: 0 },
            }) + "\n",
          );
        } else if (msg.method === "terminal.list") {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { terminals: [] } }) + "\n");
        } else if (msg.method === "doc.get") {
          sock.write(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { value: { spaces: [] }, version: 1 } }) + "\n",
          );
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    get connectionCount() {
      return connectionCount;
    },
    get openSockets() {
      return openSockets;
    },
    get openDocSubSockets() {
      return docSubSockets.size;
    },
    async close() {
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("reactive settings backend client retirement (#194 Track 2)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("ClientRetiredError and isAbortedOrRetiredError classify retirement vs abort vs other errors", () => {
    const retired = new ClientRetiredError();
    expect(retired).toBeInstanceOf(BackendError);
    expect(retired).toBeInstanceOf(ClientRetiredError);
    expect(retired.name).toBe("ClientRetiredError");
    expect(retired.code).toBe("client_retired");
    expect(isAbortedOrRetiredError(retired)).toBe(true);
    expect(isAbortedOrRetiredError(new BackendError("aborted", "stopped"))).toBe(true);
    expect(isAbortedOrRetiredError(new BackendError("unavailable", "down"))).toBe(false);
    expect(isAbortedOrRetiredError(new Error("boom"))).toBe(false);
  });

  it("debounces bursts of settings.subscribe() updates so 5 rapid changes retire and recreate only once", async () => {
    vi.useFakeTimers();
    const harness = makeSubscribableSettings(
      parseSettings({ backendMode: "auto", herdrCoreSocketPath: "/tmp/hc-0.sock", rexBin: "/bin/rex-0" }),
    );
    const createdHc: StubBackendClient[] = [];
    const createdRex: StubBackendClient[] = [];
    let invalidations = 0;

    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 100,
      onInvalidate: () => {
        invalidations += 1;
      },
      createHerdrCore: (socketPath) => {
        const c = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
        createdHc.push(c);
        return c;
      },
      createRex: (rexBin) => {
        const c = makeStubClient("rex", rexBin, createdRex.length + 1);
        createdRex.push(c);
        return c;
      },
      createTmux: () => makeStubClient("tmux", "", 1),
    });
    cleanups.push(() => registry.stop());

    // Initial lazy creation (before any subscribe push, falls back to settings.read()).
    const initialHc = await registry.getHerdrCoreClient();
    const initialRex = await registry.getRexClient();
    expect(initialHc).toBe(createdHc[0]);
    expect(initialRex).toBe(createdRex[0]);
    expect(invalidations).toBe(0);
    const readsBeforeSubscribePush = harness.readCalls;
    expect(readsBeforeSubscribePush).toBe(2);

    // Burst of 5 rapid changes inside the debounce window
    for (let i = 1; i <= 5; i++) {
      harness.pushValid(
        parseSettings({
          backendMode: "auto",
          herdrCoreSocketPath: `/tmp/hc-${i}.sock`,
          rexBin: `/bin/rex-${i}`,
        }),
        `rev-${i}`,
      );
      vi.advanceTimersByTime(20);
    }

    // Still inside the final 100ms debounce window: nothing disposed or invalidated yet.
    expect(createdHc[0]!.disposed).toBe(false);
    expect(createdRex[0]!.disposed).toBe(false);
    expect(invalidations).toBe(0);

    // Debounce window elapses -> retires old clients once with ClientRetiredError.
    vi.advanceTimersByTime(100);
    expect(createdHc[0]!.disposed).toBe(true);
    expect(createdHc[0]!.disposeReasons).toHaveLength(1);
    expect(createdHc[0]!.disposeReasons[0]).toBeInstanceOf(ClientRetiredError);
    expect(createdRex[0]!.disposed).toBe(true);
    expect(createdRex[0]!.disposeReasons[0]).toBeInstanceOf(ClientRetiredError);
    expect(invalidations).toBe(1);
    // Clients are created lazily, so still only the initial instances exist until requested.
    expect(createdHc).toHaveLength(1);
    expect(createdRex).toHaveLength(1);

    // Requesting clients creates only the final #5 config once; no intermediate clients were ever created.
    const finalHc = await registry.getHerdrCoreClient();
    const finalRex = await registry.getRexClient();
    expect(createdHc).toHaveLength(2);
    expect(createdRex).toHaveLength(2);
    expect((finalHc as StubBackendClient).configKey).toBe("/tmp/hc-5.sock");
    expect((finalRex as StubBackendClient).configKey).toBe("/bin/rex-5");
    // Once subscribe pushed, readSettings served from push without extra settings.read() IPC calls.
    expect(harness.readCalls).toBe(readsBeforeSubscribePush);
  });

  it("unrelated settings changes and whitespace-only backend values cause zero disposals and reuse exact instances", async () => {
    vi.useFakeTimers();
    const initial = parseSettings({
      backendMode: "auto",
      herdrCoreSocketPath: "/tmp/hc-a.sock",
      rexBin: "/bin/rex-a",
      notificationsEnabled: true,
      compactTimeline: true,
      defaultLaunchBackend: "auto",
      enablePi: true,
      enableClaude: true,
      enableCodex: true,
      enableAgy: true,
    });
    const harness = makeSubscribableSettings(initial);
    const createdHc: StubBackendClient[] = [];
    const createdRex: StubBackendClient[] = [];
    const createdTmux: StubBackendClient[] = [];
    let invalidations = 0;

    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 50,
      onInvalidate: () => {
        invalidations += 1;
      },
      createHerdrCore: (socketPath) => {
        const c = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
        createdHc.push(c);
        return c;
      },
      createRex: (rexBin) => {
        const c = makeStubClient("rex", rexBin, createdRex.length + 1);
        createdRex.push(c);
        return c;
      },
      createTmux: () => {
        const c = makeStubClient("tmux", "", createdTmux.length + 1);
        createdTmux.push(c);
        return c;
      },
    });
    cleanups.push(() => registry.stop());

    const composite1 = await registry.getCompositeClient();
    expect(createdHc).toHaveLength(1);
    expect(createdRex).toHaveLength(1);
    expect(createdTmux).toHaveLength(1);

    harness.pushValid(
      parseSettings({
        ...initial,
        herdrCoreSocketPath: "   /tmp/hc-a.sock  ",
        rexBin: "\t/bin/rex-a ",
        notificationsEnabled: false,
        compactTimeline: false,
        defaultLaunchBackend: "tmux",
        enablePi: false,
        enableClaude: false,
        enableCodex: false,
        enableAgy: false,
      }),
    );
    vi.advanceTimersByTime(100);

    expect(createdHc[0]!.disposed).toBe(false);
    expect(createdRex[0]!.disposed).toBe(false);
    expect(createdTmux[0]!.disposed).toBe(false);
    expect(invalidations).toBe(0);

    const composite2 = await registry.getCompositeClient();
    expect(composite2).toBe(composite1);
    expect(await registry.getHerdrCoreClient()).toBe(createdHc[0]);
    expect(await registry.getRexClient()).toBe(createdRex[0]);
    expect(await registry.getTmuxClient()).toBe(createdTmux[0]);

    const latest = await registry.readSettings();
    expect(latest.notificationsEnabled).toBe(false);
    expect(latest.compactTimeline).toBe(false);
    expect(latest.defaultLaunchBackend).toBe("tmux");
    expect(latest.enableClaude).toBe(false);
  });

  it("ignores invalid settings pushes for client retirement while readSettings() surfaces the error", async () => {
    vi.useFakeTimers();
    const initial = parseSettings({ backendMode: "auto", herdrCoreSocketPath: "/tmp/hc-live.sock" });
    const harness = makeSubscribableSettings(initial);
    const createdHc: StubBackendClient[] = [];
    let invalidations = 0;

    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 50,
      onInvalidate: () => {
        invalidations += 1;
      },
      createHerdrCore: (socketPath) => {
        const c = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
        createdHc.push(c);
        return c;
      },
      createRex: (rexBin) => makeStubClient("rex", rexBin, 1),
      createTmux: () => makeStubClient("tmux", "", 1),
    });
    cleanups.push(() => registry.stop());

    const liveHc = await registry.getHerdrCoreClient();
    expect(liveHc).toBe(createdHc[0]);

    // Queue a valid edit, then immediately turn invalid before debounce fires: live client stays alive!
    harness.pushValid(parseSettings({ ...initial, herdrCoreSocketPath: "/tmp/hc-transient.sock" }));
    vi.advanceTimersByTime(20);
    harness.pushInvalid("Invalid backendMode value");
    vi.advanceTimersByTime(200);

    expect(createdHc[0]!.disposed).toBe(false);
    expect(invalidations).toBe(0);
    await expect(registry.readSettings()).rejects.toThrow("Invalid backendMode value");

    // Restoring the original valid config still reuses liveHc without tearing it down.
    harness.pushValid(initial);
    vi.advanceTimersByTime(100);
    expect(createdHc[0]!.disposed).toBe(false);
    expect(await registry.getHerdrCoreClient()).toBe(liveHc);
  });

  it("retires real HerdrCoreClient on socket change: rejects in-flight RPC with ClientRetiredError, closes sockets, and switches to new socket", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hc-reactive-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sock1 = join(dir, "hc-1.sock");
    const sock2 = join(dir, "hc-2.sock");

    const srv1 = await startFakeHerdrCoreServer(sock1, {
      hangMethods: new Set(["server.status"]),
      version: "0.1.1",
    });
    cleanups.push(() => srv1.close());
    const srv2 = await startFakeHerdrCoreServer(sock2, { version: "0.1.2" });
    cleanups.push(() => srv2.close());

    const harness = makeSubscribableSettings(
      parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: sock1 }),
    );
    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 25,
      createHerdrCore: (socketPath) =>
        createHerdrCoreClient({ socketPath, reconnectBaseDelayMs: 10, reconnectMaxDelayMs: 25 }),
    });
    cleanups.push(() => registry.stop());

    const hc1 = (await registry.getHerdrCoreClient()) as HerdrCoreClient;
    expect(hc1.socketPath).toBe(sock1);

    const sub = hc1.subscribe([{ type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value?.event).toBe("observer.connected");

    const nextEv = iter.next();
    const inFlightPing = hc1.ping();
    await vi.waitFor(() => expect(srv1.openSockets).toBe(2));

    // Change socket via settings.subscribe -> debounced immediate retirement.
    harness.pushValid(parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: sock2 }));

    await expect(inFlightPing).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(inFlightPing).rejects.toMatchObject({ code: "client_retired" });
    expect((await nextEv).done).toBe(true);
    await vi.waitFor(() => expect(srv1.openSockets).toBe(0));

    // Subsequent requests on retired client also fail with ClientRetiredError without opening sockets.
    const connsBefore = srv1.connectionCount;
    await expect(hc1.ping()).rejects.toBeInstanceOf(ClientRetiredError);
    expect(srv1.connectionCount).toBe(connsBefore);

    // Registry now serves a fresh working client on sock2.
    const hc2 = (await registry.getHerdrCoreClient()) as HerdrCoreClient;
    expect(hc2).not.toBe(hc1);
    expect(hc2.socketPath).toBe(sock2);
    const pong2 = await hc2.ping();
    expect(pong2.version).toBe("0.1.2");
  });

  it("retires real RexClient on rexBin/mode change: rejects in-flight request with ClientRetiredError and drops subscriptions to 0", async () => {
    const spawned: Array<ReturnType<typeof makeFakeRexChild>> = [];
    const seenBins: string[] = [];
    let hangBin1 = false;

    const harness = makeSubscribableSettings(
      parseSettings({ backendMode: "rex", rexBin: "/custom/rex-1" }),
    );
    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 25,
      createRex: (rexBin) => {
        seenBins.push(rexBin);
        return createRexClient({
          rexBin,
          includeRemoteHosts: false,
          debounceMs: 10,
          execRex: (args, opts) => {
            if (rexBin === "/custom/rex-1" && hangBin1) {
              return new Promise((_resolve, reject) => {
                opts?.signal?.addEventListener(
                  "abort",
                  () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                  { once: true },
                );
              });
            }
            if (args.includes("version")) return Promise.resolve({ stdout: JSON.stringify({ version: "2.0.0" }), stderr: "" });
            if (args.includes("status")) return Promise.resolve({ stdout: JSON.stringify({ version: "2.0.0", sessions: 0, blocks: 0 }), stderr: "" });
            return Promise.resolve({ stdout: "[]", stderr: "" });
          },
          spawnRex: () => {
            const child = makeFakeRexChild();
            spawned.push(child);
            return child;
          },
        });
      },
    });
    cleanups.push(() => registry.stop());

    const rex1 = (await registry.getRexClient()) as ReturnType<typeof createRexClient>;
    const sub = rex1.subscribe([{ type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value?.event).toBe("observer.connected");
    expect(rex1.activeSubscriptionCount).toBe(1);
    expect(spawned).toHaveLength(1);

    const nextEv = iter.next();
    hangBin1 = true;
    const inFlightList = rex1.request("pane.list");
    const inFlightPing = rex1.ping();

    harness.pushValid(parseSettings({ backendMode: "rex", rexBin: "/custom/rex-2" }));

    await expect(inFlightList).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(inFlightList).rejects.toMatchObject({ code: "client_retired" });
    await expect(inFlightPing).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(inFlightPing).rejects.toMatchObject({ code: "client_retired" });
    expect((await nextEv).done).toBe(true);
    expect(rex1.activeSubscriptionCount).toBe(0);
    expect(spawned[0]!.killCalls).toBeGreaterThanOrEqual(1);

    // Post-retirement calls on rex1 also reject with ClientRetiredError.
    await expect(rex1.request("pane.list")).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(rex1.ping()).rejects.toBeInstanceOf(ClientRetiredError);

    // Registry now creates rex-2 cleanly.
    const rex2 = await registry.getRexClient();
    expect(rex2).not.toBe(rex1);
    expect(seenBins).toEqual(["/custom/rex-1", "/custom/rex-2"]);
    expect((await rex2!.ping()).version).toBe("2.0.0");
  });

  it("retires real TmuxClient on mode change: rejects in-flight tmuxStatus (both try blocks) and pane.list with ClientRetiredError", async () => {
    let hangStage: "none" | "version" | "list-sessions" = "none";
    let listSessionsStarted: PromiseWithResolvers<void> | null = null;
    let createdCount = 0;

    const harness = makeSubscribableSettings(parseSettings({ backendMode: "tmux" }));
    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 25,
      createTmux: () => {
        createdCount += 1;
        return createTmuxClient({
          observerPollMs: 20,
          execTmux: (args, opts) => {
            if (args[0] === "-V") {
              if (hangStage === "version") {
                return new Promise((_resolve, reject) => {
                  opts?.signal?.addEventListener(
                    "abort",
                    () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                    { once: true },
                  );
                });
              }
              return Promise.resolve({ stdout: "tmux 3.5a\n", stderr: "" });
            }
            if (args[0] === "list-sessions" && hangStage === "list-sessions") {
              listSessionsStarted?.resolve();
              return new Promise((_resolve, reject) => {
                opts?.signal?.addEventListener(
                  "abort",
                  () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                  { once: true },
                );
              });
            }
            return Promise.resolve({ stdout: "", stderr: "" });
          },
        });
      },
    });
    cleanups.push(() => registry.stop());

    const tmux1 = await registry.getTmuxClient();
    expect(tmux1).not.toBeNull();
    const sub = tmux1!.subscribe([{ type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value?.event).toBe("observer.connected");

    // In-flight ping stuck in the SECOND try block (`rawListSessions`) of `tmuxStatus`!
    const nextEv = iter.next();
    hangStage = "list-sessions";
    listSessionsStarted = Promise.withResolvers<void>();
    const inFlightPing = tmux1!.ping();
    await listSessionsStarted.promise;

    // Switching mode away from tmux retires tmux1 immediately after debounce.
    harness.pushValid(parseSettings({ backendMode: "herdr-core" }));

    await expect(inFlightPing).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(inFlightPing).rejects.toMatchObject({ code: "client_retired" });
    expect((await nextEv).done).toBe(true);

    // Subsequent calls on retired tmux1 (first try block + listPanes) reject with ClientRetiredError.
    await expect(tmux1!.ping()).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(tmux1!.request("pane.list")).rejects.toBeInstanceOf(ClientRetiredError);
    expect(await registry.getTmuxClient()).toBeNull();

    // Switching back to tmux lazily creates a fresh working client.
    hangStage = "none";
    harness.pushValid(parseSettings({ backendMode: "tmux" }));
    const tmux2 = await registry.getTmuxClient();
    expect(tmux2).not.toBe(tmux1);
    expect(createdCount).toBe(2);
    expect((await tmux2!.ping()).version).toBe("3.5a");
  });

  it("keeps pinned open-session clients alive across settings changes (P3.7A), retires overview resources, and disposes immediately on last unpin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hc-p37a-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sock1 = join(dir, "hc-1.sock");
    const sock2 = join(dir, "hc-2.sock");
    const srv1 = await startFakeHerdrCoreServer(sock1, { version: "0.1.1" });
    cleanups.push(() => srv1.close());
    const srv2 = await startFakeHerdrCoreServer(sock2, { version: "0.1.2" });
    cleanups.push(() => srv2.close());

    const harness = makeSubscribableSettings(
      parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: sock1 }),
    );
    const createdHc: HerdrCoreClient[] = [];
    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 0,
      createHerdrCore: (socketPath) => {
        const c = createHerdrCoreClient({
          socketPath,
          snapshotCacheTtlMs: 5_000,
          reconnectBaseDelayMs: 10,
          reconnectMaxDelayMs: 25,
        });
        createdHc.push(c);
        return c;
      },
    });
    cleanups.push(() => registry.stop());

    const comp1 = await registry.getCompositeClient();
    const hc1 = createdHc[0]!;
    // Trigger overview workspace.list so `mux-app` doc subscription opens, AND open a chat pane subscription.
    await hc1.listWorkspaces();
    await vi.waitFor(() => expect(srv1.openDocSubSockets).toBe(1));
    const paneSub = hc1.subscribe([{ type: "pane.updated", pane_id: "hc:term-1" }]);
    const paneIter = paneSub[Symbol.asyncIterator]();
    expect((await paneIter.next()).value?.event).toBe("observer.connected");

    // Two open chats pin comp1.
    const releasePin1 = registry.pin(comp1);
    const releasePin2 = registry.pin(comp1);

    // Settings switch to sock2: hc1 is retired out of the active slot, overview docSub closes,
    // but hc1 stays alive for the pinned chats while new callers immediately get hc2!
    harness.pushValid(parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: sock2 }));

    await vi.waitFor(() => expect(srv1.openDocSubSockets).toBe(0));
    expect((await hc1.ping()).version).toBe("0.1.1"); // Still alive!

    const comp2 = await registry.getCompositeClient();
    expect(comp2).not.toBe(comp1);
    expect(createdHc).toHaveLength(2);
    expect((await comp2.ping()).version).toBe("0.1.2");

    // Releasing first pin keeps hc1 alive for the second chat.
    releasePin1();
    releasePin1(); // idempotent
    expect((await hc1.ping()).version).toBe("0.1.1");

    // Releasing the last pin immediately disposes hc1 with ClientRetiredError and closes all its sockets.
    const nextPaneEv = paneIter.next();
    releasePin2();
    releasePin2(); // idempotent
    await expect(hc1.ping()).rejects.toBeInstanceOf(ClientRetiredError);
    expect((await nextPaneEv).done).toBe(true);
    await vi.waitFor(() => expect(srv1.openSockets).toBe(0));
  });

  it("falls back to on-demand settings.read() when subscribe is absent, throws, or never pushes", async () => {
    for (const variant of ["absent", "throws", "noop"] as const) {
      let current = parseSettings({ backendMode: "auto", herdrCoreSocketPath: "/tmp/hc-1.sock", rexBin: "/bin/rex-1" });
      let readCalls = 0;
      const createdHc: StubBackendClient[] = [];
      const createdTmux: StubBackendClient[] = [];

      const source: SettingsSource<MuxSettingsValues> = {
        async read() {
          readCalls += 1;
          return { status: "valid", values: current };
        },
        ...(variant === "throws"
          ? {
              subscribe() {
                throw new Error("subscribe unsupported on legacy host");
              },
            }
          : variant === "noop"
            ? {
                subscribe: () => () => {},
              }
            : {}),
      };

      const registry = createBackendRegistry({
        settings: source,
        debounceMs: 50,
        createHerdrCore: (socketPath) => {
          const c = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
          createdHc.push(c);
          return c;
        },
        createRex: (rexBin) => makeStubClient("rex", rexBin, 1),
        createTmux: () => {
          const c = makeStubClient("tmux", "", createdTmux.length + 1);
          createdTmux.push(c);
          return c;
        },
      });
      cleanups.push(() => registry.stop());

      const hc1 = await registry.getHerdrCoreClient();
      const tmux1 = await registry.getTmuxClient();
      expect(hc1).toBe(createdHc[0]);
      expect(tmux1).toBe(createdTmux[0]);
      expect(readCalls).toBe(2);

      // Mutate settings without any subscribe push: on-demand read reconciles and retires immediately!
      current = parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: "/tmp/hc-2.sock" });
      const hc2 = await registry.getHerdrCoreClient();
      expect(hc2).toBe(createdHc[1]);
      expect(createdHc[0]!.disposed).toBe(true);
      expect(createdHc[0]!.disposeReasons[0]).toBeInstanceOf(ClientRetiredError);
      expect(createdTmux[0]!.disposed).toBe(true);
      expect(createdTmux[0]!.disposeReasons[0]).toBeInstanceOf(ClientRetiredError);
    }
  });

  it("stop() cancels pending debounce timer, unsubscribes safely (sync & rejected promise), and disposes active + retiredPinned clients idempotently", async () => {
    vi.useFakeTimers();
    let listener: ((state: SettingsState<MuxSettingsValues>) => void) | null = null;
    let unsubCalls = 0;
    const createdHc: StubBackendClient[] = [];
    const createdRex: StubBackendClient[] = [];

    const registry = createBackendRegistry({
      settings: {
        read: async () => ({
          status: "ready",
          values: parseSettings({ backendMode: "auto", herdrCoreSocketPath: "/tmp/hc-1.sock", rexBin: "/bin/rex-1" }),
        }),
        subscribe(fn) {
          listener = fn;
          return () => {
            unsubCalls += 1;
            return Promise.reject(new Error("host already closing"));
          };
        },
      },
      debounceMs: 100,
      createHerdrCore: (socketPath) => {
        const c = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
        createdHc.push(c);
        return c;
      },
      createRex: (rexBin) => {
        const c = makeStubClient("rex", rexBin, createdRex.length + 1);
        createdRex.push(c);
        return c;
      },
      createTmux: () => makeStubClient("tmux", "", 1),
    });

    const hc1 = await registry.getHerdrCoreClient();
    const rex1 = await registry.getRexClient();
    // Pin hc1, retire it into retiredPinned via a new settings push + immediate client fetch for hc2.
    registry.pin(hc1!);
    listener!({
      status: "ready",
      values: parseSettings({ backendMode: "auto", herdrCoreSocketPath: "/tmp/hc-2.sock", rexBin: "/bin/rex-1" }),
    });
    const hc2 = await registry.getHerdrCoreClient();
    expect(hc2).toBe(createdHc[1]);
    expect(createdHc[0]!.disposed).toBe(false); // Still pinned in retiredPinned!

    // Schedule another debounced change, then stop() before the timer fires.
    listener!({
      status: "ready",
      values: parseSettings({ backendMode: "auto", herdrCoreSocketPath: "/tmp/hc-3.sock", rexBin: "/bin/rex-2" }),
    });

    registry.stop();
    registry.stop(); // idempotent

    expect(unsubCalls).toBe(1);
    expect(createdHc[0]!.disposed).toBe(true);
    expect(createdHc[0]!.disposeReasons).toEqual([undefined]); // default aborted reason on shutdown
    expect(createdHc[1]!.disposed).toBe(true);
    expect(createdHc[1]!.disposeReasons).toEqual([undefined]);
    expect(createdRex[0]!.disposed).toBe(true);
    expect(createdRex[0]!.disposeReasons).toEqual([undefined]);

    // Advancing timers after stop() must not run reconcile or create/dispose anything else.
    vi.advanceTimersByTime(500);
    expect(createdHc).toHaveLength(2);
    expect(createdRex).toHaveLength(1);
    expect(rex1).toBe(createdRex[0]);
    expect(await registry.getHerdrCoreClient()).toBeNull();
    expect(await registry.getRexClient()).toBeNull();
    expect(await registry.getTmuxClient()).toBeNull();
    await expect(registry.getCompositeClient()).rejects.toMatchObject({ code: "aborted" });
  });

  it("invalidates management RPC cached composite & health cache immediately when settings.subscribe() changes backend config", async () => {
    const harness = makeSubscribableSettings(
      parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: "/tmp/hc-1.sock" }),
    );
    const createdHc: Array<StubBackendClient & { pingCount: number }> = [];
    const registry = createBackendRegistry({
      settings: harness.source,
      debounceMs: 0,
      createHerdrCore: (socketPath) => {
        const base = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
        const tracked = Object.assign(base, { pingCount: 0 });
        tracked.ping = async () => {
          tracked.pingCount += 1;
          return {
            type: "pong",
            version: socketPath === "/tmp/hc-1.sock" ? "0.1.1" : "0.1.2",
            protocol: 1,
            capabilities: { backend: "herdr-core", hcVersion: socketPath === "/tmp/hc-1.sock" ? "0.1.1" : "0.1.2", liveTerminals: 0 },
          };
        };
        tracked.request = async (method) => {
          if (method === "workspace.list") return { type: "workspace_list", workspaces: [] } as never;
          if (method === "tab.list") return { type: "tab_list", tabs: [] } as never;
          if (method === "pane.list") return { type: "pane_list", panes: [] } as never;
          if (method === "agent.list") return { type: "agent_list", agents: [] } as never;
          return {} as never;
        };
        createdHc.push(tracked);
        return tracked;
      },
      createRex: (rexBin) => makeStubClient("rex", rexBin, 1),
      createTmux: () => makeStubClient("tmux", "", 1),
    });
    cleanups.push(() => registry.stop());

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stopRpcs = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        healthCacheTtlMs: 60_000,
        readSettings: async () => {
          const values = await registry.readSettings();
          return {
            piEnabled: values.enablePi,
            backendMode: values.backendMode,
            defaultLaunchBackend: values.defaultLaunchBackend,
            rexBin: values.rexBin,
            notificationsEnabled: values.notificationsEnabled,
          };
        },
        herdrCoreClient: () => registry.getHerdrCoreClient(),
        rexClient: () => registry.getRexClient(),
        tmuxClient: () => registry.getTmuxClient(),
        subscribeBackendInvalidation: (listener) => registry.onInvalidate(listener),
        harnesses: [],
        paseoUsageGuard: async () => ({ configPath: "/tmp/config.json", usageEnabled: false, safe: true, warning: null }),
      },
    );
    cleanups.push(() => stopRpcs());

    const overview = handlers.get("mux.overview")!;
    const rpcCtx = {
      paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } },
    };

    const first = (await overview({}, rpcCtx)) as { backends?: { herdrCore?: { version?: string | null } } };
    expect(first.backends?.herdrCore?.version).toBe("0.1.1");
    expect(createdHc[0]!.pingCount).toBe(1);

    // Within 60s healthCacheTtlMs, same settings reuse cached health (no extra ping).
    await overview({}, rpcCtx);
    expect(createdHc[0]!.pingCount).toBe(1);

    // Changing socket via settings.subscribe invalidates rpc-backend immediately (without waiting 60s!).
    harness.pushValid(parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: "/tmp/hc-2.sock" }));
    expect(createdHc[0]!.disposed).toBe(true);

    const second = (await overview({}, rpcCtx)) as { backends?: { herdrCore?: { version?: string | null } } };
    expect(second.backends?.herdrCore?.version).toBe("0.1.2");
    expect(createdHc).toHaveLength(2);
    expect(createdHc[1]!.pingCount).toBe(1);
  });

  it("prefers subscribe push V2 over stale in-flight settings.read() V1 and never drops V2 retirement", async () => {
    const v1 = parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: "/tmp/hc-v1.sock" });
    const v2 = parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: "/tmp/hc-v2.sock" });
    const deferredRead = Promise.withResolvers<SettingsState<MuxSettingsValues>>();
    let listener: ((state: SettingsState<MuxSettingsValues>) => void) | null = null;
    const createdHc: StubBackendClient[] = [];

    const registry = createBackendRegistry({
      settings: {
        read: () => deferredRead.promise,
        subscribe(fn) {
          listener = fn;
          return () => {
            if (listener === fn) listener = null;
          };
        },
      },
      debounceMs: 50,
      createHerdrCore: (socketPath) => {
        const c = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
        createdHc.push(c);
        return c;
      },
      createRex: (rexBin) => makeStubClient("rex", rexBin, 1),
      createTmux: () => makeStubClient("tmux", "", 1),
    });
    cleanups.push(() => registry.stop());

    // Start getHerdrCoreClient() before subscribe pushes -> awaits deferred settings.read().
    const pendingClient = registry.getHerdrCoreClient();

    // While settings.read() is in flight, subscribe pushes newer V2, then stale V1 read resolves.
    listener!({ status: "ready", revision: "2", values: v2 });
    deferredRead.resolve({ status: "ready", revision: "1", values: v1 });

    const client = (await pendingClient) as StubBackendClient;
    expect(client.configKey).toBe("/tmp/hc-v2.sock");
    expect(createdHc).toHaveLength(1);
    expect(createdHc[0]!.disposed).toBe(false);
    expect((await registry.readSettings()).herdrCoreSocketPath).toBe("/tmp/hc-v2.sock");
  });

  it("resets partial sync push state if settings.subscribe() throws after firing synchronously, falling back to settings.read()", async () => {
    const syncedStale = parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: "/tmp/hc-partial.sock" });
    const realSettings = parseSettings({ backendMode: "herdr-core", herdrCoreSocketPath: "/tmp/hc-real.sock" });
    let readCalls = 0;
    const createdHc: StubBackendClient[] = [];

    const registry = createBackendRegistry({
      settings: {
        async read() {
          readCalls += 1;
          return { status: "ready", values: realSettings };
        },
        subscribe(fn) {
          fn({ status: "ready", values: syncedStale });
          throw new Error("subscribe failed after initial sync emit");
        },
      },
      debounceMs: 50,
      createHerdrCore: (socketPath) => {
        const c = makeStubClient("herdr-core", socketPath, createdHc.length + 1);
        createdHc.push(c);
        return c;
      },
      createRex: (rexBin) => makeStubClient("rex", rexBin, 1),
      createTmux: () => makeStubClient("tmux", "", 1),
    });
    cleanups.push(() => registry.stop());

    const client = (await registry.getHerdrCoreClient()) as StubBackendClient;
    expect(readCalls).toBe(1);
    expect(client.configKey).toBe("/tmp/hc-real.sock");
  });

  it("propagates ClientRetiredError across HerdrCoreClient snapshot and agent methods after retirement", async () => {
    const hc = createHerdrCoreClient({ socketPath: "/tmp/nonexistent-hc-retired.sock" });
    hc.dispose(new ClientRetiredError("herdr-core client retired due to settings change"));

    await expect(hc.listPanes()).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(hc.listWorkspaces()).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(hc.agentGet("hc:term-1")).rejects.toBeInstanceOf(ClientRetiredError);
    await expect(hc.interruptPane("hc:term-1")).rejects.toBeInstanceOf(ClientRetiredError);
  });
});
