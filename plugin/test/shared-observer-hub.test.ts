import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompositeBackend } from "../server/backend/composite.js";
import { matchesSubscription, SharedObserverHub } from "../server/backend/observer-hub.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { BackendSubscription, SubscriptionEventEnvelope } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import {
  RECONCILE_DISCONNECTED_BACKOFF_MS,
  RECONCILE_DISCONNECTED_INTERVAL_MS,
  RECONCILE_FALLBACK_INTERVAL_MS,
} from "../server/live-session.js";
import { createRexClient } from "../server/rex/client.js";
import type { RexChildProcess } from "../server/rex/observer.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

function controlledUpstream() {
  const queue: SubscriptionEventEnvelope[] = [];
  const waiters: Array<(r: IteratorResult<SubscriptionEventEnvelope>) => void> = [];
  let closed = false;

  const push = (event: SubscriptionEventEnvelope) => {
    if (closed) return;
    const waiter = waiters.shift();
    if (waiter) waiter({ value: event, done: false });
    else queue.push(event);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    while (waiters.length) waiters.shift()!({ value: undefined, done: true });
  };

  const iterator: AsyncIterator<SubscriptionEventEnvelope> = {
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
      if (closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => waiters.push(resolve));
    },
    return() {
      close();
      return Promise.resolve({ value: undefined, done: true });
    },
  };

  const subscription: BackendSubscription = { [Symbol.asyncIterator]: () => iterator, close };
  return {
    subscription,
    push,
    close,
    get isClosed() {
      return closed;
    },
  };
}

class FakeRexChild extends EventEmitter implements RexChildProcess {
  readonly stdout = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    this.stdout.end();
    return true;
  }
}

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-shared-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeLiveAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-shared-1",
    pane_id: "pane-shared-1",
    agent: "fake",
    name: "shared-demo",
    agent_status: "idle",
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "shared-session-1" },
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

describe("SharedObserverHub (#18-5)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("ref-counts upstream observers (0->1->N->1->0), replays connection state to late joiners, filters per subscriber, and restarts cleanly after 0", async () => {
    const hub = new SharedObserverHub();
    const created: Array<{ upstream: ReturnType<typeof controlledUpstream>; signal: AbortSignal }> = [];
    const factory = (signal: AbortSignal) => {
      const upstream = controlledUpstream();
      created.push({ upstream, signal });
      return upstream.subscription;
    };

    const sub1 = hub.subscribe("local", [{ type: "pane.agent_status_changed", pane_id: "p1" }], factory);
    expect(created).toHaveLength(1);
    expect(hub.activeObserverCount).toBe(1);
    expect(hub.subscriberCount("local")).toBe(1);

    const iter1 = sub1[Symbol.asyncIterator]();
    created[0]!.upstream.push({ event: "observer.connected", data: undefined });
    expect((await iter1.next()).value).toEqual({ event: "observer.connected", data: undefined });

    // Late joiner reuses the SAME upstream observer and immediately receives observer.connected.
    const sub2 = hub.subscribe("local", [{ type: "pane.agent_status_changed", pane_id: "p2" }], factory);
    const sub3 = hub.subscribe("local", [{ type: "pane.updated", workspace_id: "ws-2" }], factory);
    expect(created).toHaveLength(1);
    expect(hub.subscriberCount("local")).toBe(3);

    const iter2 = sub2[Symbol.asyncIterator]();
    const iter3 = sub3[Symbol.asyncIterator]();
    expect((await iter2.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect((await iter3.next()).value).toEqual({ event: "observer.connected", data: undefined });

    // Fan-out filters per subscriber's descriptors.
    created[0]!.upstream.push({
      event: "pane.agent_status_changed",
      data: { pane_id: "p1", workspace_id: "ws-1", agent_status: "working" },
    });
    created[0]!.upstream.push({
      event: "pane.agent_status_changed",
      data: { pane_id: "p2", workspace_id: "ws-2", agent_status: "blocked" },
    });
    created[0]!.upstream.push({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "p2", workspace_id: "ws-2" } },
    });

    expect((await iter1.next()).value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "p1", agent_status: "working" },
    });
    expect((await iter2.next()).value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "p2", agent_status: "blocked" },
    });
    expect((await iter3.next()).value).toMatchObject({
      event: "pane.updated",
      data: { pane: { pane_id: "p2", workspace_id: "ws-2" } },
    });

    // Closing subscribers 1 and 2 keeps the shared upstream alive.
    sub1.close();
    sub2.close();
    expect(created[0]!.upstream.isClosed).toBe(false);
    expect(created[0]!.signal.aborted).toBe(false);
    expect(hub.activeObserverCount).toBe(1);
    expect(hub.subscriberCount("local")).toBe(1);

    // Closing the final subscriber immediately tears down the upstream observer.
    sub3.close();
    expect(created[0]!.upstream.isClosed).toBe(true);
    expect(created[0]!.signal.aborted).toBe(true);
    expect(hub.activeObserverCount).toBe(0);
    expect(hub.subscriberCount("local")).toBe(0);

    // Opening a new subscriber afterwards cleanly starts a fresh upstream observer.
    const sub4 = hub.subscribe("local", [{ type: "pane.updated" }], factory);
    expect(created).toHaveLength(2);
    expect(created[1]!.upstream.isClosed).toBe(false);
    const iter4 = sub4[Symbol.asyncIterator]();
    created[1]!.upstream.push({ event: "observer.connected", data: undefined });
    expect((await iter4.next()).value).toEqual({ event: "observer.connected", data: undefined });

    hub.dispose();
    expect(created[1]!.upstream.isClosed).toBe(true);
    expect(hub.activeObserverCount).toBe(0);
    expect((await iter4.next()).done).toBe(true);
  });

  it("isolates per-subscriber bounded queue overflow with observer.resync without affecting sibling subscribers", async () => {
    const hub = new SharedObserverHub({ maxQueueSize: 3 });
    const upstream = controlledUpstream();
    const factory = () => upstream.subscription;

    const slowSub = hub.subscribe("local", [{ type: "pane.updated" }], factory);
    const fastSub = hub.subscribe("local", [{ type: "pane.updated" }], factory);
    const slowIter = slowSub[Symbol.asyncIterator]();
    const fastIter = fastSub[Symbol.asyncIterator]();

    upstream.push({ event: "observer.connected", data: undefined });
    expect((await slowIter.next()).value?.event).toBe("observer.connected");
    expect((await fastIter.next()).value?.event).toBe("observer.connected");

    const fastSeen: number[] = [];
    for (let i = 0; i < 8; i++) {
      upstream.push({ event: "pane.updated", data: { pane_id: "p1", seq: i } });
      const ev = await fastIter.next();
      expect(ev.value?.event).toBe("pane.updated");
      fastSeen.push(((ev.value?.data ?? {}) as { seq: number }).seq);
    }
    // Fast subscriber received every single event in order with zero drops.
    expect(fastSeen).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    // Slow subscriber gets one observer.resync followed by the newest 3 retained events.
    const slowFirst = await slowIter.next();
    expect(slowFirst.value).toEqual({ event: "observer.resync", data: undefined });
    const slowTail: number[] = [];
    for (let i = 0; i < 3; i++) {
      const ev = await slowIter.next();
      expect(ev.value?.event).toBe("pane.updated");
      slowTail.push(((ev.value?.data ?? {}) as { seq: number }).seq);
    }
    expect(slowTail).toEqual([5, 6, 7]);

    // Sibling subscriber is still alive after slow subscriber closes.
    slowSub.close();
    expect(upstream.isClosed).toBe(false);
    upstream.push({ event: "pane.updated", data: { pane_id: "p1", seq: 8 } });
    expect((await fastIter.next()).value).toMatchObject({ event: "pane.updated", data: { seq: 8 } });

    fastSub.close();
    expect(upstream.isClosed).toBe(true);
  });

  it("matchesSubscription handles pane_id, workspace_id, agent_status, and control events consistently", () => {
    expect(matchesSubscription({ event: "observer.connected", data: undefined }, [{ type: "pane.updated", pane_id: "p1" }])).toBe(true);
    expect(matchesSubscription({ event: "pane.updated", data: { pane: { pane_id: "p1", workspace_id: "w1" } } }, undefined)).toBe(true);
    expect(
      matchesSubscription(
        { event: "pane.agent_status_changed", data: { pane_id: "p1", workspace_id: "w1", agent_status: "working" } },
        [{ type: "pane.agent_status_changed", pane_id: "p1", agent_status: "working" }],
      ),
    ).toBe(true);
    expect(
      matchesSubscription(
        { event: "pane.agent_status_changed", data: { pane_id: "p2", workspace_id: "w1", agent_status: "working" } },
        [{ type: "pane.agent_status_changed", pane_id: "p1" }],
      ),
    ).toBe(false);
    expect(
      matchesSubscription(
        { event: "pane.updated", data: { pane: { pane_id: "p1", workspace_id: "w2" } } },
        [{ type: "pane.updated", workspace_id: "w1" }],
      ),
    ).toBe(false);
  });

  it("RexClient shares 1 rex events process per host across N sessions, filters per pane, and kills child when last session closes", async () => {
    const statusByBlock: Record<string, string> = {
      "block:b-1": "idle",
      "block:b-2": "idle",
      "block:r-1": "idle",
    };
    const spawned: Array<{ args: string[]; child: FakeRexChild }> = [];

    const client = createRexClient({
      includeRemoteHosts: false,
      debounceMs: 0,
      execRex: async (args) => {
        const hostIdx = args.indexOf("-S");
        const host = hostIdx >= 0 ? args[hostIdx + 1] : null;
        const rest = args.filter((arg, i) => arg !== "--autostart=false" && i !== hostIdx && i !== hostIdx + 1);
        if (rest[0] === "ls") {
          const sid = host ? "session:sr-1" : "session:s-1";
          return { stdout: JSON.stringify({ sessions: [{ session_id: sid, label: host ? "remote" : "local" }] }), stderr: "" };
        }
        if (rest[0] === "window") {
          const blocks = host
            ? [{ block_id: "block:r-1", label: "claude", creator_name: "com.superlogical.terminal" }]
            : [
                { block_id: "block:b-1", label: "claude", creator_name: "com.superlogical.terminal" },
                { block_id: "block:b-2", label: "claude", creator_name: "com.superlogical.terminal" },
              ];
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: host ? "window:wr-1" : "window:w-1",
                  label: "W",
                  focused_block_id: blocks[0]!.block_id,
                  layers: [{ blocks }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const bIdx = rest.indexOf("-b");
          const blockId = bIdx >= 0 ? rest[bIdx + 1] ?? "" : "";
          const method = bIdx >= 0 ? rest[bIdx + 2] ?? "" : "";
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ app: "claude", state: statusByBlock[blockId] ?? "idle" }] }), stderr: "" };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 1000 },
                foreground: { pid: 1001, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
          if (method === "program_resume_records") {
            return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          return { stdout: JSON.stringify({ pwd: "/repo", title: "claude" }), stderr: "" };
        }
        return { stdout: "[]", stderr: "" };
      },
      spawnRex: (args) => {
        const child = new FakeRexChild();
        spawned.push({ args: [...args], child });
        return child;
      },
    });
    cleanups.push(() => client.dispose());

    // Open 2 subscribers on local host -> only 1 local `rex events` process spawned.
    const localSub1 = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "rex:block:b-1" }]);
    const localIter1 = localSub1[Symbol.asyncIterator]();
    expect((await localIter1.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).toEqual(["--autostart=false", "events", "--all", "--json"]);

    const localSub2 = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "rex:block:b-2" }]);
    const localIter2 = localSub2[Symbol.asyncIterator]();
    // Late joiner gets observer.connected immediately without spawning another process.
    expect((await localIter2.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawned).toHaveLength(1);

    // Open 2 subscribers on remote host -> only 1 remote `rex -S box events` process spawned.
    const remoteSub1 = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "rex:box/block:r-1" }]);
    const remoteIter1 = remoteSub1[Symbol.asyncIterator]();
    expect((await remoteIter1.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.args).toEqual(["--autostart=false", "-S", "box", "events", "--all", "--json"]);

    const remoteSub2 = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "rex:box/block:r-1" }]);
    const remoteIter2 = remoteSub2[Symbol.asyncIterator]();
    expect((await remoteIter2.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawned).toHaveLength(2);

    // Status change on local block:b-2 reaches localSub2 ONLY (not localSub1).
    statusByBlock["block:b-2"] = "working";
    spawned[0]!.child.stdout.write(
      JSON.stringify({ type: "block_event", session_id: "session:s-1", block_id: "block:b-2", name: "program_status_changed" }) + "\n",
    );
    expect((await localIter2.next()).value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "rex:block:b-2", agent_status: "working" },
    });

    // Status change on local block:b-1 reaches localSub1 (proving localSub1 did NOT receive b-2's event first).
    statusByBlock["block:b-1"] = "blocked";
    spawned[0]!.child.stdout.write(
      JSON.stringify({ type: "block_event", session_id: "session:s-1", block_id: "block:b-1", name: "program_status_changed" }) + "\n",
    );
    expect((await localIter1.next()).value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "rex:block:b-1", agent_status: "blocked" },
    });

    // Closing 1st local subscriber keeps local child alive; closing 2nd kills it immediately.
    localSub1.close();
    expect(spawned[0]!.child.killed).toBe(false);
    localSub2.close();
    expect(spawned[0]!.child.killed).toBe(true);
    // Remote host child is still unaffected.
    expect(spawned[1]!.child.killed).toBe(false);

    // Closing both remote subscribers kills the remote child immediately.
    remoteSub1.close();
    expect(spawned[1]!.child.killed).toBe(false);
    remoteSub2.close();
    expect(spawned[1]!.child.killed).toBe(true);

    // Opening a new local session afterwards starts a fresh local child cleanly.
    const localSub3 = client.subscribe([{ type: "pane.updated", pane_id: "rex:block:b-1" }]);
    const localIter3 = localSub3[Symbol.asyncIterator]();
    expect((await localIter3.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawned).toHaveLength(3);
    localSub3.close();
    expect(spawned[2]!.child.killed).toBe(true);
  });

  it("TmuxClient shares 1 polling loop across N sessions, filters per pane, and stops polling when last session closes", async () => {
    const SEP = TMUX_FIELD_SEP;
    let listPanesCalls = 0;
    const pane1Cmd = "claude";
    const pane2Cmd = "claude";
    let pane1Title = "Claude idle";
    let pane2Title = "Claude idle";

    const client = createTmuxClient({
      observerPollMs: 30,
      snapshotCacheTtlMs: 0,
      hookStore: { stateDir: join(tmpdir(), "nonexistent-shared-tmux-hooks"), home: tmpdir(), env: {} },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: seed.paneId === "tmux:%1" ? 101 : 102,
        tty: seed.paneTty,
        foreground_processes: [
          {
            pid: seed.paneId === "tmux:%1" ? 101 : 102,
            name: seed.paneId === "tmux:%1" ? pane1Cmd : pane2Cmd,
            argv0: seed.paneId === "tmux:%1" ? pane1Cmd : pane2Cmd,
            argv: [seed.paneId === "tmux:%1" ? pane1Cmd : pane2Cmd],
            cmdline: seed.paneId === "tmux:%1" ? pane1Cmd : pane2Cmd,
            cwd: "/repo",
          },
        ],
      }),
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          listPanesCalls++;
          return {
            stdout: [
              ["%1", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/1", pane1Cmd, pane1Title].join(SEP),
              ["%2", "$0", "dev", "@0", "main", "1", "0", "/repo", "100", "/dev/pts/2", pane2Cmd, pane2Title].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });
    cleanups.push(() => client.dispose());

    const sub1 = client.subscribe([{ type: "pane.updated", pane_id: "tmux:%1" }], { pollMs: 30 });
    const iter1 = sub1[Symbol.asyncIterator]();
    expect((await iter1.next()).value).toEqual({ event: "observer.connected", data: undefined });

    // Join 2 more subscribers while upstream is already connected -> late joiners get observer.connected immediately.
    const sub2 = client.subscribe([{ type: "pane.updated", pane_id: "tmux:%2" }], { pollMs: 30 });
    const sub3 = client.subscribe([{ type: "pane.agent_detected", pane_id: "tmux:%1" }], { pollMs: 30 });
    const iter2 = sub2[Symbol.asyncIterator]();
    const iter3 = sub3[Symbol.asyncIterator]();
    expect((await iter2.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect((await iter3.next()).value).toEqual({ event: "observer.connected", data: undefined });

    // Verify only ONE poll loop is running (1x cadence over ~100ms, not 3x).
    const callsBefore = listPanesCalls;
    await new Promise((r) => setTimeout(r, 110));
    const delta = listPanesCalls - callsBefore;
    expect(delta).toBeGreaterThanOrEqual(2);
    expect(delta).toBeLessThanOrEqual(5);

    // Mutate pane %2 title -> only sub2 receives pane.updated for %2.
    pane2Title = "Claude updated 2";
    expect((await iter2.next()).value).toMatchObject({
      event: "pane.updated",
      data: { pane: { pane_id: "tmux:%2", title: "Claude updated 2" } },
    });

    // Mutate pane %1 title -> sub1 receives pane.updated for %1 (never saw %2).
    pane1Title = "Claude updated 1";
    expect((await iter1.next()).value).toMatchObject({
      event: "pane.updated",
      data: { pane: { pane_id: "tmux:%1", title: "Claude updated 1" } },
    });

    // Closing sub1 & sub2 keeps the poll loop alive for sub3.
    sub1.close();
    sub2.close();
    const callsWithOneLeft = listPanesCalls;
    await vi.waitFor(() => expect(listPanesCalls).toBeGreaterThan(callsWithOneLeft));

    // Closing sub3 (last subscriber) immediately stops the polling loop.
    sub3.close();
    const callsAfterLastClose = listPanesCalls;
    await new Promise((r) => setTimeout(r, 100));
    expect(listPanesCalls).toBe(callsAfterLastClose);

    // Reopening a new subscriber cleanly starts a fresh poll loop.
    const sub4 = client.subscribe([{ type: "pane.updated", pane_id: "tmux:%1" }], { pollMs: 30 });
    const iter4 = sub4[Symbol.asyncIterator]();
    expect((await iter4.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(listPanesCalls).toBeGreaterThan(callsAfterLastClose);
    sub4.close();
  });

  it("HerdrCoreClient shares 1 UDS events.subscribe connection across N sessions, filters per pane, and closes socket when last session closes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hc-shared-observer-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const socketPath = join(dir, "hc.sock");

    let eventSocketCount = 0;
    const activeEventSockets: Socket[] = [];
    const socketClosedPromises: Array<Promise<void>> = [];

    const server: Server = createServer((sock) => {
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
            eventSocketCount += 1;
            activeEventSockets.push(sock);
            socketClosedPromises.push(new Promise<void>((resolve) => sock.once("close", () => resolve())));
            sock.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  seq: 1,
                  terminals: [
                    {
                      address: "t1",
                      pid: 101,
                      cwd: "/repo",
                      state: "live",
                      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
                      status: { app: "claude-code", state: "idle" },
                    },
                    {
                      address: "t2",
                      pid: 102,
                      cwd: "/repo",
                      state: "live",
                      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
                      status: { app: "claude-code", state: "idle" },
                    },
                  ],
                },
              }) + "\n",
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      for (const s of activeEventSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const client = createHerdrCoreClient({ socketPath, home: dir, env: {}, resolveTty: async () => null });
    cleanups.push(() => client.dispose());

    const sub1 = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t1" }]);
    const iter1 = sub1[Symbol.asyncIterator]();
    expect((await iter1.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(eventSocketCount).toBe(1);

    // Late joiners reuse the single UDS event socket and immediately receive observer.connected.
    const sub2 = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t2" }]);
    const sub3 = client.subscribe([{ type: "pane.updated", pane_id: "hc:t1" }]);
    const iter2 = sub2[Symbol.asyncIterator]();
    const iter3 = sub3[Symbol.asyncIterator]();
    expect((await iter2.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect((await iter3.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(eventSocketCount).toBe(1);

    // Push event for t2 -> only sub2 receives it.
    activeEventSockets[0]!.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { kind: "status", terminal: "t2", status: { app: "claude-code", state: "working" }, turn: 2 },
      }) + "\n",
    );
    expect((await iter2.next()).value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t2", agent_status: "working" },
    });

    // Push event for t1 -> sub1 receives status_changed, sub3 receives pane.updated.
    activeEventSockets[0]!.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { kind: "status", terminal: "t1", status: { app: "claude-code", state: "blocked" }, turn: 3 },
      }) + "\n",
    );
    expect((await iter1.next()).value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t1", agent_status: "blocked" },
    });
    expect((await iter3.next()).value).toMatchObject({
      event: "pane.updated",
      data: { pane: { pane_id: "hc:t1", agent_status: "blocked" } },
    });

    // Closing sub1 & sub2 keeps the shared socket open.
    sub1.close();
    sub2.close();
    expect(activeEventSockets[0]!.destroyed).toBe(false);

    // Closing sub3 (last subscriber) immediately closes the UDS event socket.
    sub3.close();
    await socketClosedPromises[0];
    expect(eventSocketCount).toBe(1);

    // Opening a new subscriber afterwards opens a fresh UDS event socket cleanly.
    const sub4 = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t1" }]);
    const iter4 = sub4[Symbol.asyncIterator]();
    expect((await iter4.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(eventSocketCount).toBe(2);
    sub4.close();
    await socketClosedPromises[1];
  });

  it("CompositeBackendClient shares a single underlying observer across multiple panes on the same backend/host", async () => {
    const spawnedRex: FakeRexChild[] = [];
    const rex = createRexClient({
      includeRemoteHosts: false,
      debounceMs: 0,
      execRex: async () => ({ stdout: "[]", stderr: "" }),
      spawnRex: () => {
        const child = new FakeRexChild();
        spawnedRex.push(child);
        return child;
      },
    });
    const tmux = createTmuxClient({
      observerPollMs: 40,
      execTmux: async () => ({ stdout: "", stderr: "" }),
    });
    cleanups.push(() => rex.dispose());
    cleanups.push(() => tmux.dispose());

    const composite = createCompositeBackend({ mode: "auto", rex, tmux });
    const rexSub1 = composite.subscribe([
      { type: "pane.agent_status_changed", pane_id: "rex:block:b-1" },
      { type: "pane.updated" },
    ]);
    const rexIter1 = rexSub1[Symbol.asyncIterator]();
    expect((await rexIter1.next()).value).toEqual({ event: "observer.connected", data: undefined });

    const rexSub2 = composite.subscribe([
      { type: "pane.agent_status_changed", pane_id: "rex:block:b-2" },
      { type: "pane.updated" },
    ]);
    const rexIter2 = rexSub2[Symbol.asyncIterator]();
    expect((await rexIter2.next()).value).toEqual({ event: "observer.connected", data: undefined });

    expect(spawnedRex).toHaveLength(1);
    rexSub1.close();
    expect(spawnedRex[0]!.killed).toBe(false);
    rexSub2.close();
    expect(spawnedRex[0]!.killed).toBe(true);
  });

  it("LiveSession uses 30s healthy fallback, immediate event-driven validateAgent, fast backoff -> 10s disconnected retry, and preserves live pre-prompt validateAgent", async () => {
    expect(RECONCILE_FALLBACK_INTERVAL_MS).toBe(30_000);
    expect(RECONCILE_DISCONNECTED_BACKOFF_MS).toEqual([1_000, 2_000, 4_000]);
    expect(RECONCILE_DISCONNECTED_INTERVAL_MS).toBe(10_000);

    vi.useFakeTimers();
    const agent = makeLiveAgent();
    const events: ProviderEvent[] = [];
    const submitPrompt = vi.fn(async () => ({ type: "accepted" as const }));
    const baseAdapter = makeFakeAdapter();
    const adapter = { ...baseAdapter, submitPrompt };

    let failBackend = false;
    const listAgents = vi.fn(async () => {
      if (failBackend) throw new Error("backend down");
      return [{ ...agent }];
    });
    const request = vi.fn(async (method: string) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 100,
            tty: "/dev/pts/shared",
            foreground_processes: [{ pid: 100, name: "fake" }],
          },
        };
      }
      return { type: "agent_prompted", agent };
    });

    const stream = controlledUpstream();
    const session = new MuxHarnessSession("live-30s", bindingOf(agent, adapter), {
      adapter,
      listAgents,
      request: mockBackendRequest(request),
      subscribe: async () => stream.subscription,
      emit: (ev) => events.push(ev),
    });
    cleanups.push(() => session.close());

    const validateSpy = vi.spyOn(session, "validateAgent");
    await session.open(sessionConfig, "skip");
    await session.live.reconcile();
    validateSpy.mockClear();
    listAgents.mockClear();
    request.mockClear();

    // 1. Healthy idle: NO fallback reconcile at 10s or 20s; runs at 30s.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(validateSpy).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(validateSpy).toHaveBeenCalledTimes(1);

    // 2. Observer events trigger immediate event-driven validateAgent without waiting for 30s.
    validateSpy.mockClear();
    stream.push({
      event: "pane.agent_status_changed",
      data: { pane_id: agent.pane_id, agent_status: "working" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);

    // Advance past NOTIFY_MIN_INTERVAL_MS (250ms) and send pane.process_changed / pane.closed / observer.resync.
    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    stream.push({ event: "pane.process_changed", data: { pane_id: agent.pane_id } });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    stream.push({ event: "pane.closed", data: { pane_id: agent.pane_id } });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);

    validateSpy.mockClear();
    stream.push({ event: "observer.resync", data: undefined });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);

    // 3. CRITICAL SAFETY INVARIANT: sending a prompt ALWAYS runs live validateAgent right before delivery
    //    (even when no observer event fired and fallback timer has not elapsed).
    validateSpy.mockClear();
    listAgents.mockClear();
    request.mockClear();
    agent.agent_status = "blocked"; // Live backend state changed silently without an observer event!
    await session.prompt({
      clientMessageId: "prompt-blocked-check",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "must check live first" }] },
    });
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: agent.pane_id },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(submitPrompt).not.toHaveBeenCalled();
    expect(
      events.some(
        (ev) =>
          ev.type === "session.prompt_result" &&
          ev.clientMessageId === "prompt-blocked-check" &&
          ev.result.type === "failed",
      ),
    ).toBe(true);

    // Restore idle -> live pre-prompt validateAgent succeeds BEFORE submitPrompt delivers the prompt.
    validateSpy.mockClear();
    listAgents.mockClear();
    agent.agent_status = "idle";
    await session.prompt({
      clientMessageId: "prompt-idle-ok",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "live check passes" }] },
    });
    expect(validateSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(listAgents.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    expect(validateSpy.mock.invocationCallOrder[0]!).toBeLessThan(submitPrompt.mock.invocationCallOrder[0]!);

    // 4. Disconnected fallback retries quickly (1s -> 2s -> 4s), then settles onto 10s (RECONCILE_DISCONNECTED_INTERVAL_MS).
    failBackend = true;
    await session.live.reconcile();
    expect(session.state.connected).toBe(false);
    validateSpy.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(validateSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(validateSpy).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(validateSpy).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(validateSpy).toHaveBeenCalledTimes(4);
    failBackend = false;
  });
});
