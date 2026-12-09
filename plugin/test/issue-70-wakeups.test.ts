import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient, TMUX_FIELD_SEP as SEP } from "../server/tmux/client.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "agent-issue-70" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function controlledSubscription() {
  const queue: SubscriptionEventEnvelope[] = [];
  let wake: (() => void) | null = null;
  let closed = false;

  const push = (event: SubscriptionEventEnvelope) => {
    if (closed) return;
    queue.push(event);
    const fn = wake;
    wake = null;
    fn?.();
  };

  const close = () => {
    closed = true;
    const fn = wake;
    wake = null;
    fn?.();
  };

  const subscription: BackendSubscription = {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        while (queue.length > 0) {
          yield queue.shift()!;
        }
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    close,
  };

  return { subscription, push, close };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-1",
    pane_id: "pane-1",
    agent: "fake",
    name: "agent-1",
    agent_status: "idle",
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "session-1" },
    workspace_id: "w1",
    tab_id: "t1",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

function openTrackedSession(options: { agent?: AgentInfo; remoteIdentity?: boolean } = {}) {
  const agent = options.agent ?? makeAgent();
  const events: ProviderEvent[] = [];
  const subscribedDescriptors: SubscriptionDescriptor[][] = [];
  const stream = controlledSubscription();
  const submitPrompt = vi.fn(async () => ({ type: "accepted" as const }));
  const configure = vi.fn(async () => ({
    type: "configured" as const,
    config: {
      model: "fake/m2",
      thinkingLevel: null,
      models: [
        { id: "fake/m1", label: "m1", provider: "fake", thinkingLevels: [] },
        { id: "fake/m2", label: "m2", provider: "fake", thinkingLevels: [] },
      ],
    },
  }));
  const readConfig = vi.fn(async () => ({
    model: "fake/m1",
    thinkingLevel: null,
    models: [
      { id: "fake/m1", label: "m1", provider: "fake", thinkingLevels: [] },
      { id: "fake/m2", label: "m2", provider: "fake", thinkingLevels: [] },
    ],
  }));
  const interrupt = vi.fn(async () => ({ type: "stopped" as const }));
  const baseAdapter = makeFakeAdapter();
  const adapter = { ...baseAdapter, submitPrompt, configure, readConfig, interrupt };

  const listAgents = vi.fn(async (_signal?: AbortSignal, _terminalId?: string, _cached?: boolean) => [{ ...agent }]);
  const requestSpy = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: String(params?.pane_id ?? agent.pane_id),
          foreground_process_group_id: 100,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 100, name: "fake" }],
        },
      };
    }
    if (method === "pane.process_identity") {
      return {
        type: "pane_process_identity",
        supported: true,
        remote: false,
        host: null,
        pid: 100,
        tty: "/dev/pts/1",
        instanceId: "100@fake",
      };
    }
    return { type: "ok" };
  });

  const session = new MuxHarnessSession("s-70", bindingOf(agent, adapter), {
    adapter,
    listAgents,
    request: mockBackendRequest(requestSpy),
    ...(options.remoteIdentity
      ? {
          capabilities: () => ({
            closePane: false,
            processIdentity: { local: true, remote: true },
            guardedWrite: "best-effort" as const,
          }),
        }
      : {}),
    subscribe: async (descriptors) => {
      subscribedDescriptors.push(descriptors);
      return stream.subscription;
    },
    emit: (ev) => events.push(ev),
  });
  cleanups.push(() => session.close());

  return { session, agent, events, stream, subscribedDescriptors, listAgents, requestSpy, submitPrompt, configure, interrupt };
}

describe("Issue #70 Item 1: cross-pane wakeups & read-path snapshot cache reuse", () => {
  it("scopes pane.updated and pane.agent_detected to pane_id and ignores foreign-pane lifecycle events in onEvent", async () => {
    vi.useFakeTimers();
    const { session, agent, stream, subscribedDescriptors, listAgents, requestSpy } = openTrackedSession();
    const validateSpy = vi.spyOn(session, "validateAgent");

    await session.open(sessionConfig, "skip");
    await session.live.reconcile();

    expect(subscribedDescriptors).toHaveLength(1);
    expect(subscribedDescriptors[0]).toEqual([
      { type: "pane.agent_status_changed", pane_id: "pane-1" },
      { type: "pane.updated", pane_id: "pane-1" },
      { type: "pane.moved" },
      { type: "pane.agent_detected", pane_id: "pane-1" },
    ]);

    validateSpy.mockClear();
    listAgents.mockClear();
    requestSpy.mockClear();

    // Even when a backend/fake ignores descriptor filters, onEvent drops all foreign-pane events.
    stream.push({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "pane-2", terminal_id: "term-2", title: "spinner ⠋" } },
    });
    stream.push({
      event: "pane.updated",
      data: { pane_id: "pane-2" },
    });
    stream.push({
      event: "pane.agent_detected",
      data: { type: "pane_agent_detected", pane_id: "pane-2", agent: "codex", released: false },
    });
    stream.push({
      event: "pane.moved",
      data: { type: "pane_moved", pane_id: "pane-2", workspace_id: "w2", tab_id: "t2" },
    });
    stream.push({
      event: "pane.agent_status_changed",
      data: { pane_id: "pane-2", agent_status: "working" },
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(validateSpy).toHaveBeenCalledTimes(0);
    expect(listAgents).toHaveBeenCalledTimes(0);

    // Own-pane pane.updated (nested `data.pane.pane_id` shape from real backends) DOES wake reconcile.
    stream.push({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "pane-1", terminal_id: "term-1", title: "new title" } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1", true);

    // Own-pane pane.agent_detected wakes reconcile.
    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    stream.push({
      event: "pane.agent_detected",
      data: { type: "pane_agent_detected", pane_id: "pane-1", agent: "fake", released: false },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);

    // pane.moved referencing our old_pane_id or terminal_id wakes with fresh (uncached) validation.
    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    listAgents.mockClear();
    requestSpy.mockClear();
    agent.pane_id = "pane-9";
    stream.push({
      event: "pane.moved",
      data: { type: "pane_moved", pane_id: "pane-9", old_pane_id: "pane-1" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1", undefined);
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: "pane-9" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(session.state.paneId).toBe("pane-9");

    // Payload-less pane.moved still triggers defensive fresh re-resolve.
    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    listAgents.mockClear();
    stream.push({ event: "pane.moved", data: undefined });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1", undefined);
  });

  it("reuses short-TTL cache on steady-state reconcile while keeping open/prompt/interrupt/configure/reconnect/resync strictly live", async () => {
    vi.useFakeTimers();
    const { session, agent, stream, listAgents, requestSpy } = openTrackedSession({ remoteIdentity: true });

    // 1. open() validates strictly live (cached omitted).
    await session.open(sessionConfig, "skip");
    expect(listAgents).toHaveBeenNthCalledWith(1, expect.any(AbortSignal), "term-1", undefined);
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: "pane-1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_identity",
      { pane_id: "pane-1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // 2. Steady-state reconcile() passes cached: true to listAgents, pane.process_info, and pane.process_identity.
    listAgents.mockClear();
    requestSpy.mockClear();
    await session.live.reconcile();
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1", true);
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: "pane-1", cached: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_identity",
      { pane_id: "pane-1", cached: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // 3. observer.connected and observer.resync force fresh (uncached) validation.
    for (const ev of ["observer.connected", "observer.resync"] as const) {
      listAgents.mockClear();
      requestSpy.mockClear();
      stream.push({ event: ev, data: undefined });
      await vi.advanceTimersByTimeAsync(0);
      expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1", undefined);
      expect(requestSpy).toHaveBeenCalledWith(
        "pane.process_info",
        { pane_id: "pane-1" },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    }

    // 4. Disconnected fallback retry forces fresh validation.
    stream.push({ event: "observer.disconnected", data: { reason: "socket closed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.connected).toBe(false);
    listAgents.mockClear();
    requestSpy.mockClear();
    await session.live.reconcile();
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1", undefined);
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: "pane-1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(session.state.connected).toBe(true);

    // 5. configure(), prompt(), and interrupt() ALWAYS validate live (cached omitted).
    agent.agent_status = "idle";
    listAgents.mockClear();
    requestSpy.mockClear();
    await session.configure("req-cfg", { model: "fake/m2" });
    expect(listAgents).toHaveBeenCalledWith(expect.any(AbortSignal), "term-1", undefined);
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: "pane-1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    listAgents.mockClear();
    requestSpy.mockClear();
    await session.prompt({
      clientMessageId: "cm-1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hi" }] },
    });
    expect(listAgents.mock.calls[0]).toEqual([expect.any(AbortSignal), "term-1", undefined]);
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: "pane-1" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    listAgents.mockClear();
    requestSpy.mockClear();
    await session.interrupt("req-int");
    expect(listAgents).toHaveBeenCalledWith(expect.any(AbortSignal), "term-1", undefined);
  });

  it("TmuxClient: cached targeted agent.list reuses TTL snapshot and foreign pane.updated does not wake subscriber", async () => {
    let clock = 10_000;
    let listPanesCalls = 0;
    let pane2Title = "spinner-1";

    const client = createTmuxClient({
      now: () => clock,
      snapshotCacheTtlMs: 1200,
      observerPollMs: 15,
      hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks-70"), home: tmpdir(), env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          listPanesCalls++;
          return {
            stdout: [
              [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `claude`, `pane-1-steady`].join(SEP),
              [`%2`, `$0`, `dev`, `@0`, `main`, `1`, `0`, `/repo`, `200`, `/dev/pts/2`, `claude`, pane2Title].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed): Promise<PaneProcessInfo> => ({
        pane_id: seed.paneId,
        shell_pid: seed.panePid,
        foreground_process_group_id: seed.panePid + 1,
        tty: seed.paneTty,
        foreground_processes: [
          { pid: seed.panePid + 1, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" },
        ],
      }),
    });
    cleanups.push(() => client.dispose());

    // Populate snapshot cache.
    const initial = await client.request("agent.list", {});
    expect(initial.agents).toHaveLength(2);
    expect(listPanesCalls).toBe(1);

    // Targeted read-path agent.list with cached: true reuses the fresh snapshot (0 extra list-panes).
    clock += 400;
    const cachedTargeted = await client.request("agent.list", { terminal_id: "tmux:%1", cached: true });
    expect(cachedTargeted.agents.map((a) => a.terminal_id)).toEqual(["tmux:%1", "tmux:%2"]);
    expect(listPanesCalls).toBe(1);

    // Warm cache missing a newly started terminal_id falls through to live lookup instead of returning a stale miss.
    const staleMiss = await client.request("agent.list", { terminal_id: "tmux:%99", cached: true });
    expect(staleMiss.agents.map((a) => a.terminal_id)).toEqual(["tmux:%1", "tmux:%2"]);
    expect(listPanesCalls).toBe(2);

    // Targeted live agent.list (cached omitted) still forces a fresh snapshot.
    const liveTargeted = await client.request("agent.list", { terminal_id: "tmux:%1" });
    expect(liveTargeted.agents).toHaveLength(2);
    expect(listPanesCalls).toBe(3);

    // Scoped subscription for pane %1 receives observer.connected, never foreign pane %2's pane.updated flicker.
    const sub = client.subscribe([
      { type: "pane.agent_status_changed", pane_id: "tmux:%1" },
      { type: "pane.updated", pane_id: "tmux:%1" },
      { type: "pane.moved" },
      { type: "pane.agent_detected", pane_id: "tmux:%1" },
    ]);
    cleanups.push(() => sub.close());

    const iter = sub[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.value?.event).toBe("observer.connected");
    // Tick 1 emits initial pane.agent_detected for our own pane %1 only (never for foreign pane %2).
    const initialDetect = await iter.next();
    expect(initialDetect.value).toMatchObject({
      event: "pane.agent_detected",
      data: { pane_id: "tmux:%1" },
    });

    // Advance clock past TTL and change pane %2's title across several polls.
    clock += 2000;
    pane2Title = "spinner-2";
    await new Promise((resolve) => setTimeout(resolve, 60));
    clock += 2000;
    pane2Title = "spinner-3";
    await new Promise((resolve) => setTimeout(resolve, 60));

    // No event should be pending for pane %1 (foreign pane %2 title updates were dropped by SharedObserverHub).
    const race = await Promise.race([
      iter.next().then((res) => ({ kind: "event" as const, res })),
      new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 50)),
    ]);
    expect(race.kind).toBe("timeout");
  });

  it("HerdrCoreClient & RexClient: cached targeted agent.list reuses fresh snapshot while live bypasses cache", async () => {
    // 1. HerdrCoreClient
    let hcClock = 20_000;
    let hcListCalls = 0;
    const hcDir = await mkdtemp(join(tmpdir(), "hc-issue70-"));
    const hcSockPath = join(hcDir, "hc.sock");
    const hcSockets = new Set<Socket>();
    const hcServer = createServer((sock) => {
      hcSockets.add(sock);
      sock.on("close", () => hcSockets.delete(sock));
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("error", () => {});
      sock.on("data", (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: number; method: string };
          if (req.method === "hello") {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
          } else if (req.method === "terminal.list") {
            hcListCalls++;
            sock.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  terminals: [
                    {
                      address: "t1",
                      pid: 100,
                      cwd: "/repo",
                      title: "claude",
                      state: "live",
                      labels: { "herdr.space": "default", "herdr.tab": "1" },
                      foreground: { pid: 101, name: "claude", argv: ["claude"], cwd: "/repo" },
                      status: { app: "claude-code", state: "idle" },
                    },
                  ],
                },
              }) + "\n",
            );
          } else if (req.method === "doc.get") {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { value: { spaces: [] } } }) + "\n");
          } else {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\n");
          }
        }
      });
    });
    await new Promise<void>((resolve) => hcServer.listen(hcSockPath, resolve));
    cleanups.push(async () => {
      for (const s of hcSockets) s.destroy();
      await new Promise<void>((resolve) => hcServer.close(() => resolve()));
      await rm(hcDir, { recursive: true, force: true });
    });

    const hcClient = createHerdrCoreClient({
      socketPath: hcSockPath,
      now: () => hcClock,
      snapshotCacheTtlMs: 1200,
      resolveTty: async () => "/dev/pts/1",
      home: tmpdir(),
    });
    cleanups.push(() => hcClient.dispose());

    await hcClient.request("agent.list", {});
    expect(hcListCalls).toBe(1);

    hcClock += 500;
    const hcCached = await hcClient.request("agent.list", { terminal_id: "hc:t1", cached: true });
    expect(hcCached.agents.map((a) => a.terminal_id)).toEqual(["hc:t1"]);
    expect(hcListCalls).toBe(1);

    // Warm cache missing a newly started terminal_id falls through to live lookup instead of returning a stale miss.
    await hcClient.request("agent.list", { terminal_id: "hc:t-new", cached: true });
    expect(hcListCalls).toBe(2);

    await hcClient.request("agent.list", { terminal_id: "hc:t1" });
    expect(hcListCalls).toBe(3);

    // 2. RexClient — realistic CLI responses (`ls`, `window ls`, `block ls`, `block call`)
    let rexBlockIds = ["block:b1"];
    let rexLsCalls = 0;
    let rexBlockCallCount = 0;
    const rexClient = createRexClient({
      includeRemoteHosts: false,
      localCacheTtlMs: 1500,
      home: tmpdir(),
      hookStateDir: join(tmpdir(), "nonexistent-rex-hooks-70"),
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        const cmd = rest[0];
        if (cmd === "ls") {
          rexLsCalls++;
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "dev" }] }), stderr: "" };
        }
        if (cmd === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              revision: 1,
              session_id: "session:s1",
              label: "dev",
              active_window_id: "window:w1",
              windows: [{ window_id: "window:w1", label: "main", focused_block_id: "block:b1" }],
            }),
            stderr: "",
          };
        }
        if (cmd === "block" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: rexBlockIds.map((id) => ({
                block_id: id,
                window_id: "window:w1",
                creator_name: "com.superlogical.terminal",
                label: "claude",
                placement: "placed",
              })),
            }),
            stderr: "",
          };
        }
        if (cmd === "block" && rest[1] === "call") {
          rexBlockCallCount++;
          const bIdx = rest.indexOf("-b");
          const blockId = rest[bIdx + 1]!;
          const method = rest[bIdx + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://localhost/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: blockId }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ state: "done", app: "claude-code" }] }), stderr: "" };
          }
          if (method === "program_resume_records") {
            return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 300, name: "bash" },
                foreground: { pid: 301, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => rexClient.dispose());

    const warmed = await rexClient.request("agent.list", {});
    expect(warmed.agents.map((a) => a.terminal_id)).toEqual(["rex:block:b1"]);
    const lsAfterWarm = rexLsCalls;
    const callsAfterWarm = rexBlockCallCount;
    expect(lsAfterWarm).toBe(1);
    expect(callsAfterWarm).toBeGreaterThan(0);

    // Targeted read-path agent.list with cached: true reuses the fresh local host snapshot when terminal_id is present.
    const rexCached = await rexClient.request("agent.list", { terminal_id: "rex:block:b1", cached: true });
    expect(rexCached.agents.map((a) => a.terminal_id)).toEqual(["rex:block:b1"]);
    expect(rexLsCalls).toBe(lsAfterWarm);
    expect(rexBlockCallCount).toBe(callsAfterWarm);

    // Warm cache missing a newly started Rex block falls through to liveAgentsFor instead of returning stale list.
    rexBlockIds = ["block:b1", "block:b2"];
    const rexNewBlock = await rexClient.request("agent.list", { terminal_id: "rex:block:b2", cached: true });
    expect(rexNewBlock.agents.map((a) => a.terminal_id)).toEqual(["rex:block:b2"]);
    expect(rexLsCalls).toBeGreaterThan(lsAfterWarm);

    // Targeted live agent.list (cached omitted) bypasses the cache and queries live.
    const lsBeforeLive = rexLsCalls;
    const rexLive = await rexClient.request("agent.list", { terminal_id: "rex:block:b1" });
    expect(rexLive.agents.map((a) => a.terminal_id)).toEqual(["rex:block:b1"]);
    expect(rexLsCalls).toBeGreaterThan(lsBeforeLive);
  });

  it("RexClient: remote outage cached empty snapshot still throws via liveAgentsFor on cached targeted agent.list", async () => {
    let remoteDown = false;
    let remoteCalls = 0;

    const client = createRexClient({
      includeRemoteHosts: true,
      localCacheTtlMs: 1500,
      remoteCacheTtlMs: 15_000,
      remoteColdWaitMs: 500,
      hostListCacheTtlMs: 15_000,
      home: tmpdir(),
      hookStateDir: join(tmpdir(), "nonexistent-rex-remote-hooks-70"),
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "hosts" && rest[1] === "list") {
          return { stdout: JSON.stringify({ hosts: [{ label: "devbox", reachable: true }] }), stderr: "" };
        }
        const isRemote = rest[0] === "-S" && rest[1] === "devbox";
        const sub = isRemote ? rest.slice(2) : rest;
        if (isRemote) {
          remoteCalls++;
          if (remoteDown) {
            throw Object.assign(new Error("ssh connection refused"), { code: 255 });
          }
        }
        if (sub[0] === "ls") {
          if (!isRemote) return { stdout: JSON.stringify({ sessions: [] }), stderr: "" };
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:rs1", label: "remote" }] }), stderr: "" };
        }
        if (sub[0] === "window" && sub[1] === "ls") {
          return {
            stdout: JSON.stringify({
              revision: 1,
              session_id: "session:rs1",
              label: "remote",
              active_window_id: "window:rw1",
              windows: [{ window_id: "window:rw1", label: "main", focused_block_id: "block:rb1" }],
            }),
            stderr: "",
          };
        }
        if (sub[0] === "block" && sub[1] === "ls") {
          return {
            stdout: JSON.stringify({
              blocks: [
                {
                  block_id: "block:rb1",
                  window_id: "window:rw1",
                  creator_name: "com.superlogical.terminal",
                  label: "claude",
                  placement: "placed",
                },
              ],
            }),
            stderr: "",
          };
        }
        if (sub[0] === "block" && sub[1] === "call") {
          const bIdx = sub.indexOf("-b");
          const method = sub[bIdx + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://devbox/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "remote-claude" }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ state: "done", app: "claude-code" }] }), stderr: "" };
          }
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 500, name: "bash" },
                foreground: { pid: 501, name: "claude", argv0: "claude", cwd: "/repo" },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => client.dispose());

    // Warm remote host cache while healthy.
    const initial = await client.request("agent.list", {});
    expect(initial.agents.map((a) => a.terminal_id)).toEqual(["rex:devbox/block:rb1"]);

    // Healthy cached targeted read hits remote host cache without extra SSH calls.
    const callsBeforeHit = remoteCalls;
    const cachedHit = await client.request("agent.list", { terminal_id: "rex:devbox/block:rb1", cached: true });
    expect(cachedHit.agents.map((a) => a.terminal_id)).toEqual(["rex:devbox/block:rb1"]);
    expect(remoteCalls).toBe(callsBeforeHit);

    // Simulate persistent remote outage so `startRemoteHostFetch` records failure count / empty snapshot in `hostSnapshots`.
    remoteDown = true;
    for (let i = 0; i < 3; i++) {
      await (client as unknown as { startRemoteHostFetch(host: string): Promise<unknown> }).startRemoteHostFetch("devbox");
    }

    // Even with cached: true, a failing remote host MUST fall through to strict liveAgentsFor and throw (disconnect, never freeze).
    await expect(
      client.request("agent.list", { terminal_id: "rex:devbox/block:rb1", cached: true }),
    ).rejects.toThrow(/ssh connection refused/i);
  });
});
