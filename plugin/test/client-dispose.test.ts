import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { type BackendError, ClientRetiredError } from "../server/backend/types.js";
import { createHerdrCoreClient, HerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient, RexClient } from "../server/rex/client.js";
import type { RexChildProcess } from "../server/rex/observer.js";
import { createTmuxClient, TMUX_FIELD_SEP, TmuxClient } from "../server/tmux/client.js";
import { muxSettings } from "../shared/settings.js";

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

describe("client dispose lifecycle (#25 D)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("HerdrCoreClient.dispose() closes active subscriptions, destroys sockets, aborts in-flight requests, and blocks new work", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hc-dispose-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "hc.sock");

    let connectionCount = 0;
    const serverSockets: Socket[] = [];
    const serverCloses: Array<Promise<void>> = [];

    const server: Server = createServer((sock) => {
      connectionCount += 1;
      serverSockets.push(sock);
      serverCloses.push(new Promise<void>((resolve) => sock.once("close", () => resolve())));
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
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "hello") {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { generation: 1 } }) + "\n");
          } else if (msg.method === "events.subscribe") {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { terminals: [] } }) + "\n");
          }
          // Intentionally leave `server.status` unanswered so it stays in-flight until dispose().
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const client = createHerdrCoreClient({ socketPath, reconnectBaseDelayMs: 20, reconnectMaxDelayMs: 50 });

    // 1. Start an active subscription and wait until connected
    const sub = client.subscribe([{ type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(first.value?.event).toBe("observer.connected");

    // Start waiting for next subscription event AND an in-flight RPC call
    const nextEventPromise = iter.next();
    const inFlightPing = client.ping();
    // Wait until the RPC socket has connected to the server
    await vi.waitFor(() => expect(connectionCount).toBe(2));

    // 2. Dispose should abort in-flight RPC, close subscription socket, and finish iterator
    client.dispose();
    client.dispose(); // idempotent

    await expect(inFlightPing).rejects.toMatchObject({ code: "aborted" });
    const ended = await nextEventPromise;
    expect(ended.done).toBe(true);
    await Promise.all(serverCloses);

    // 3. Subsequent calls and subscriptions after dispose must not open new sockets
    const countAfterDispose = connectionCount;
    await expect(client.ping()).rejects.toMatchObject({ code: "aborted" });
    const postSub = client.subscribe([{ type: "pane.updated" }]);
    expect((await postSub[Symbol.asyncIterator]().next()).done).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(connectionCount).toBe(countAfterDispose);
  });

  it("RexClient.dispose() kills active observer processes, aborts in-flight execRex calls, and blocks subsequent calls", async () => {
    const spawned: Array<ReturnType<typeof makeFakeRexChild>> = [];
    const seenSignals: AbortSignal[] = [];
    let execCalls = 0;
    let hangExec = false;

    const client = createRexClient({
      includeRemoteHosts: false,
      execRex: (_args, opts) => {
        execCalls += 1;
        if (!hangExec) {
          return Promise.resolve({ stdout: "[]", stderr: "" });
        }
        if (opts?.signal) seenSignals.push(opts.signal);
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
      },
      spawnRex: () => {
        const child = makeFakeRexChild();
        spawned.push(child);
        return child;
      },
      debounceMs: 10,
    });

    const sub = client.subscribe([{ type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(first.value?.event).toBe("observer.connected");
    expect(spawned).toHaveLength(1);

    const nextPromise = iter.next();
    hangExec = true;
    const inFlight = client.request("pane.list");
    await vi.waitFor(() => expect(seenSignals.length).toBeGreaterThan(0));

    client.dispose();
    client.dispose(); // idempotent

    expect(spawned[0]!.killCalls).toBeGreaterThanOrEqual(1);
    expect(seenSignals.every((s) => s.aborted)).toBe(true);
    await expect(inFlight).rejects.toThrow();
    const ended = await nextPromise;
    expect(ended.done).toBe(true);

    const callsAtDispose = execCalls;
    await expect(client.request("pane.list")).rejects.toMatchObject({ code: "aborted" });
    expect(execCalls).toBe(callsAtDispose);

    const postSub = client.subscribe([{ type: "pane.updated" }]);
    expect((await postSub[Symbol.asyncIterator]().next()).done).toBe(true);
    expect(spawned).toHaveLength(1);
  });

  it("RexClient.subscribe() never leaks activeSubscriptions on pre-aborted signals, abort-before-next, or early iterator return (#154)", async () => {
    const spawned: Array<ReturnType<typeof makeFakeRexChild>> = [];
    const client = createRexClient({
      includeRemoteHosts: false,
      execRex: async () => ({ stdout: "[]", stderr: "" }),
      spawnRex: () => {
        const child = makeFakeRexChild();
        spawned.push(child);
        return child;
      },
      debounceMs: 10,
    });
    cleanups.push(() => client.dispose());

    // 1. Pre-aborted signal: registers nothing, spawns nothing, completes immediately.
    const preAborted = new AbortController();
    preAborted.abort();
    const preSub = client.subscribe([{ type: "pane.updated" }], { signal: preAborted.signal });
    expect(client.activeSubscriptionCount).toBe(0);
    expect(spawned).toHaveLength(0);
    expect((await preSub[Symbol.asyncIterator]().next()).done).toBe(true);

    // 2a. Signal aborts synchronously BEFORE upstream spawns and BEFORE consumer calls `.next()`.
    const syncAbort = new AbortController();
    const syncSub = client.subscribe([{ type: "pane.updated" }], { signal: syncAbort.signal });
    expect(client.activeSubscriptionCount).toBe(1);
    syncAbort.abort();
    expect(client.activeSubscriptionCount).toBe(0);
    expect((await syncSub[Symbol.asyncIterator]().next()).done).toBe(true);

    // 2b. Signal aborts AFTER upstream spawns, still BEFORE consumer ever calls `.next()` or `sub.close()`.
    const earlyAbort = new AbortController();
    const earlySub = client.subscribe([{ type: "pane.updated" }], { signal: earlyAbort.signal });
    expect(client.activeSubscriptionCount).toBe(1);
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    earlyAbort.abort();
    expect(client.activeSubscriptionCount).toBe(0);
    expect(spawned[0]!.killCalls).toBeGreaterThanOrEqual(1);
    expect((await earlySub[Symbol.asyncIterator]().next()).done).toBe(true);

    // 3. Consumer calls `iterator.return()` BEFORE ever calling `.next()`.
    const earlyReturnSub = client.subscribe([{ type: "pane.updated" }]);
    expect(client.activeSubscriptionCount).toBe(1);
    const earlyReturnIter = earlyReturnSub[Symbol.asyncIterator]();
    expect((await earlyReturnIter.return!()).done).toBe(true);
    expect(client.activeSubscriptionCount).toBe(0);

    // 4. Repeated abort-before-next cycles stay bounded at 0 retained handles.
    for (let i = 0; i < 20; i++) {
      const ac = new AbortController();
      client.subscribe([{ type: "pane.updated" }], { signal: ac.signal });
      ac.abort();
    }
    expect(client.activeSubscriptionCount).toBe(0);
  });

  it("TmuxClient.dispose() stops active subscriptions and rejects subsequent commands", async () => {
    let calls = 0;
    const client = createTmuxClient({
      observerPollMs: 25,
      execTmux: async (args) => {
        calls += 1;
        if (args[0] === "-V") return { stdout: "tmux 3.5a\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });

    const sub = client.subscribe([{ type: "pane.updated" }], { pollMs: 25 });
    const iter = sub[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.value?.event).toBe("observer.connected");

    const nextPromise = iter.next();
    client.dispose();
    client.dispose(); // idempotent

    expect((await nextPromise).done).toBe(true);
    const callsAtDispose = calls;
    await expect(client.ping()).rejects.toMatchObject({ code: "aborted" });
    expect(calls).toBe(callsAtDispose);
  });

  it("TmuxClient.dispose() drops the snapshot cache and keeps an in-flight snapshot from repopulating it", async () => {
    const SEP = TMUX_FIELD_SEP;
    let listPanesCalls = 0;
    let gate: PromiseWithResolvers<void> | null = null;
    const makeClient = () =>
      createTmuxClient({
        snapshotCacheTtlMs: 60_000,
        hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks"), home: tmpdir(), env: {} },
        inspectProcess: async (seed) => ({
          pane_id: seed.paneId, shell_pid: 100, foreground_process_group_id: 100, tty: seed.paneTty,
          foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
        }),
        // Ignores the abort signal on purpose: a command that finishes after dispose() must not refill the cache.
        execTmux: async (args) => {
          if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
          if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}main${SEP}1${SEP}1\n`, stderr: "" };
          if (args[0] === "list-panes") {
            listPanesCalls++;
            if (gate) await gate.promise;
            return {
              stdout: [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `zsh`, `shell`].join(SEP) + "\n",
              stderr: "",
            };
          }
          return { stdout: "", stderr: "" };
        },
      });

    // 1. A cached snapshot is never served after dispose().
    const cached = makeClient();
    expect((await cached.listPanes()).panes).toHaveLength(1);
    expect((await cached.listPanes()).panes).toHaveLength(1);
    expect(listPanesCalls).toBe(1);
    cached.dispose();
    await expect(cached.listPanes()).rejects.toMatchObject({ code: "aborted" });
    expect(listPanesCalls).toBe(1);

    // 2. A shared snapshot fetch still in flight at dispose() does not cache its late result.
    const inflight = makeClient();
    gate = Promise.withResolvers<void>();
    const pending = inflight.listPanes();
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(listPanesCalls).toBe(2));
    inflight.dispose();
    gate.resolve();
    gate = null;
    await pending.catch(() => undefined);
    await expect(inflight.listPanes()).rejects.toMatchObject({ code: "aborted" });
    expect(listPanesCalls).toBe(2);
  });

  it("index.server.ts immediately disposes unpinned replaced/disabled hc/rex/tmux clients and disposes remaining active ones on plugin stop", async () => {
    let currentSettings = muxSettings.schema.parse({
      backendMode: "auto",
      herdrCoreSocketPath: "/tmp/paseo-dispose-hc-1.sock",
      rexBin: "/nonexistent/paseo-dispose-rex-1",
    });

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const hcDisposed: Array<{ socketPath: string; reason: BackendError | undefined }> = [];
    const rexDisposed: Array<{ client: RexClient; reason: BackendError | undefined }> = [];
    const tmuxDisposed: Array<BackendError | undefined> = [];

    const origHcDispose = HerdrCoreClient.prototype.dispose;
    vi.spyOn(HerdrCoreClient.prototype, "dispose").mockImplementation(function (
      this: HerdrCoreClient,
      reason?: BackendError,
    ) {
      hcDisposed.push({ socketPath: this.socketPath, reason });
      return origHcDispose.call(this, reason);
    });

    const origRexDispose = RexClient.prototype.dispose;
    vi.spyOn(RexClient.prototype, "dispose").mockImplementation(function (this: RexClient, reason?: BackendError) {
      rexDisposed.push({ client: this, reason });
      return origRexDispose.call(this, reason);
    });

    const origTmuxDispose = TmuxClient.prototype.dispose;
    vi.spyOn(TmuxClient.prototype, "dispose").mockImplementation(function (this: TmuxClient, reason?: BackendError) {
      tmuxDisposed.push(reason);
      return origTmuxDispose.call(this, reason);
    });

    // Keep probes fast and offline so RPC calls resolve immediately without spawning real processes.
    vi.spyOn(HerdrCoreClient.prototype, "ping").mockRejectedValue(new Error("offline"));
    vi.spyOn(RexClient.prototype, "ping").mockRejectedValue(new Error("offline"));
    vi.spyOn(TmuxClient.prototype, "ping").mockRejectedValue(new Error("offline"));

    const stop = contribute({
      registerProvider: vi.fn(),
      registerSettings: () => ({
        read: async () => ({ status: "valid" as const, values: currentSettings }),
        subscribe: () => () => {},
      }),
      handle: (def: string | { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        const key = typeof def === "string" ? def : def.name;
        handlers.set(key, fn);
      },
      addHook: vi.fn(),
    } as unknown as PluginServerContext);
    cleanups.push(() => stop());

    const checkOverview = handlers.get("mux.overview");
    expect(checkOverview).toBeTypeOf("function");
    const runOverview = () =>
      checkOverview!({ noAutoStart: true }, { paseo: { listAgents: async () => [] } });

    // 1. Initial call creates hc-1, rex-1, and tmux; nothing disposed yet.
    await runOverview();
    expect(hcDisposed).toEqual([]);
    expect(rexDisposed).toHaveLength(0);
    expect(tmuxDisposed).toHaveLength(0);

    // 2. Same settings (with whitespace) reuse cached clients; nothing disposed.
    currentSettings = {
      ...currentSettings,
      herdrCoreSocketPath: "  /tmp/paseo-dispose-hc-1.sock  ",
      rexBin: "  /nonexistent/paseo-dispose-rex-1 ",
    };
    await runOverview();
    expect(hcDisposed).toEqual([]);
    expect(rexDisposed).toHaveLength(0);
    expect(tmuxDisposed).toHaveLength(0);

    // 3. Changing herdrCoreSocketPath immediately disposes unpinned hc-1 with ClientRetiredError.
    currentSettings = { ...currentSettings, herdrCoreSocketPath: "/tmp/paseo-dispose-hc-2.sock" };
    await runOverview();
    expect(hcDisposed).toHaveLength(1);
    expect(hcDisposed[0]!.socketPath).toBe("/tmp/paseo-dispose-hc-1.sock");
    expect(hcDisposed[0]!.reason).toBeInstanceOf(ClientRetiredError);
    expect(rexDisposed).toHaveLength(0);
    expect(tmuxDisposed).toHaveLength(0);

    // 4. Changing rexBin immediately disposes unpinned rex-1 with ClientRetiredError.
    currentSettings = { ...currentSettings, rexBin: "/nonexistent/paseo-dispose-rex-2" };
    await runOverview();
    expect(rexDisposed).toHaveLength(1);
    expect(rexDisposed[0]!.reason).toBeInstanceOf(ClientRetiredError);

    // 5. Switching to tmux-only immediately disposes unpinned hc-2 and rex-2 while keeping tmux alive.
    currentSettings = { ...currentSettings, backendMode: "tmux" };
    await runOverview();
    expect(hcDisposed.map((d) => d.socketPath)).toEqual([
      "/tmp/paseo-dispose-hc-1.sock",
      "/tmp/paseo-dispose-hc-2.sock",
    ]);
    expect(hcDisposed[1]!.reason).toBeInstanceOf(ClientRetiredError);
    expect(rexDisposed).toHaveLength(2);
    expect(rexDisposed[1]!.reason).toBeInstanceOf(ClientRetiredError);
    expect(tmuxDisposed).toHaveLength(0);

    // 6. Re-enabling auto creates hc-3 and rex-3; plugin stop() disposes active hc-3, rex-3, and tmux.
    currentSettings = {
      ...currentSettings,
      backendMode: "auto",
      herdrCoreSocketPath: "/tmp/paseo-dispose-hc-3.sock",
    };
    await runOverview();
    expect(hcDisposed).toHaveLength(2);
    expect(rexDisposed).toHaveLength(2);
    expect(tmuxDisposed).toHaveLength(0);

    stop();
    expect(hcDisposed.map((d) => d.socketPath)).toEqual([
      "/tmp/paseo-dispose-hc-1.sock",
      "/tmp/paseo-dispose-hc-2.sock",
      "/tmp/paseo-dispose-hc-3.sock",
    ]);
    expect(hcDisposed[2]!.reason).toBeUndefined();
    expect(rexDisposed).toHaveLength(3);
    expect(rexDisposed[2]!.reason).toBeUndefined();
    expect(tmuxDisposed).toHaveLength(1);
    expect(tmuxDisposed[0]).toBeUndefined();

    // A second stop is a no-op.
    stop();
    expect(hcDisposed).toHaveLength(3);
    expect(rexDisposed).toHaveLength(3);
    expect(tmuxDisposed).toHaveLength(1);
  });
});
