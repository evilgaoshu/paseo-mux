import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { listPaneTargets } from "../server/backend/targets.js";
import type { BackendSubscription, SubscriptionDescriptor, SubscriptionEventEnvelope } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient, type RexChildProcess } from "../server/rex/client.js";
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

class FakeRexChild extends EventEmitter implements RexChildProcess {
  readonly stdout = new PassThrough();
  killed = false;

  pushEvent(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  kill(): boolean {
    if (!this.killed) {
      this.killed = true;
      this.stdout.end();
      this.emit("exit", 0, "SIGTERM");
    }
    return true;
  }
}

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

  const listAgents = vi.fn(async (_signal?: AbortSignal, _terminalId?: string) => [{ ...agent }]);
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
            terminalAttach: false,
            ansiScreenRead: false,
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

describe("Issue #70 Item 1: cross-pane wakeup isolation & live identity validation", () => {
  it("keeps lifecycle subscriptions unscoped and ignores foreign-pane lifecycle events in onEvent", async () => {
    vi.useFakeTimers();
    const { session, agent, stream, subscribedDescriptors, listAgents, requestSpy } = openTrackedSession();
    const validateSpy = vi.spyOn(session, "validateAgent");

    await session.open(sessionConfig, "skip");
    await session.live.reconcile();

    expect(subscribedDescriptors).toHaveLength(1);
    expect(subscribedDescriptors[0]).toEqual([
      { type: "pane.agent_status_changed", pane_id: "pane-1" },
      { type: "pane.updated" },
      { type: "pane.moved" },
      { type: "pane.agent_detected" },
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

    // Own-pane pane.updated (nested `data.pane.pane_id` shape from real backends) DOES wake live reconcile.
    stream.push({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "pane-1", terminal_id: "term-1", title: "new title" } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1");

    // Own-pane pane.agent_detected wakes live reconcile.
    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    listAgents.mockClear();
    stream.push({
      event: "pane.agent_detected",
      data: { type: "pane_agent_detected", pane_id: "pane-1", agent: "fake", released: false },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1");

    // pane.moved referencing our old_pane_id or terminal_id wakes with live validation.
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
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1");
    expect(requestSpy).toHaveBeenCalledWith(
      "pane.process_info",
      { pane_id: "pane-9" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(session.state.paneId).toBe("pane-9");

    // Payload-less pane.moved still triggers defensive live re-resolve.
    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    listAgents.mockClear();
    stream.push({ event: "pane.moved", data: undefined });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1");

    // Our terminal reappearing under a brand-new pane id (backend restart / renumbering) still wakes the session:
    // lifecycle descriptors are unscoped, so the terminal-identity match in onEvent is reachable.
    await vi.advanceTimersByTimeAsync(300);
    validateSpy.mockClear();
    listAgents.mockClear();
    stream.push({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "pane-42", terminal_id: "term-1" } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(listAgents).toHaveBeenLastCalledWith(expect.any(AbortSignal), "term-1");
  });

  it("routine validateAgent always queries live agent.list, pane.process_info, and pane.process_identity (never cached)", async () => {
    vi.useFakeTimers();
    const { session, agent, stream, listAgents, requestSpy } = openTrackedSession({ remoteIdentity: true });

    const assertLiveValidationCalls = () => {
      expect(listAgents).toHaveBeenCalled();
      for (const call of listAgents.mock.calls) {
        expect(call).toEqual([expect.any(AbortSignal), "term-1"]);
      }
      const processInfoCalls = requestSpy.mock.calls.filter(([method]) => method === "pane.process_info");
      const processIdentityCalls = requestSpy.mock.calls.filter(([method]) => method === "pane.process_identity");
      expect(processInfoCalls.length).toBeGreaterThan(0);
      expect(processIdentityCalls.length).toBeGreaterThan(0);
      for (const [, params] of [...processInfoCalls, ...processIdentityCalls]) {
        expect(params).toEqual({ pane_id: "pane-1" });
        expect(params).not.toHaveProperty("cached");
      }
    };

    // 1. open() validates strictly live.
    await session.open(sessionConfig, "skip");
    assertLiveValidationCalls();

    // 2. Steady-state routine reconcile() also validates strictly live (never cached).
    listAgents.mockClear();
    requestSpy.mockClear();
    await session.live.reconcile();
    assertLiveValidationCalls();

    // 3. Pushed pane events (status change, agent_detected, updated) validate strictly live.
    for (const pushed of [
      { event: "pane.agent_status_changed", data: { pane_id: "pane-1", agent_status: "working" } },
      { event: "pane.agent_detected", data: { type: "pane_agent_detected", pane_id: "pane-1", agent: "fake", released: false } },
      { event: "pane.updated", data: { type: "pane_updated", pane: { pane_id: "pane-1", terminal_id: "term-1" } } },
    ] as const) {
      await vi.advanceTimersByTimeAsync(300);
      listAgents.mockClear();
      requestSpy.mockClear();
      stream.push(pushed);
      await vi.advanceTimersByTimeAsync(0);
      assertLiveValidationCalls();
    }

    // 4. observer.connected, observer.resync, and disconnected fallback retry validate strictly live.
    for (const ev of ["observer.connected", "observer.resync"] as const) {
      listAgents.mockClear();
      requestSpy.mockClear();
      stream.push({ event: ev, data: undefined });
      await vi.advanceTimersByTimeAsync(0);
      assertLiveValidationCalls();
    }

    stream.push({ event: "observer.disconnected", data: { reason: "socket closed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.connected).toBe(false);
    listAgents.mockClear();
    requestSpy.mockClear();
    await session.live.reconcile();
    assertLiveValidationCalls();
    expect(session.state.connected).toBe(true);

    // 5. configure(), prompt(), and interrupt() validate strictly live.
    agent.agent_status = "idle";
    listAgents.mockClear();
    requestSpy.mockClear();
    await session.configure("req-cfg", { model: "fake/m2" });
    assertLiveValidationCalls();

    listAgents.mockClear();
    requestSpy.mockClear();
    await session.prompt({
      clientMessageId: "cm-1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hi" }] },
    });
    assertLiveValidationCalls();

    listAgents.mockClear();
    requestSpy.mockClear();
    await session.interrupt("req-int");
    assertLiveValidationCalls();
  });

  it("pushed status and agent_detected events observe idle immediately when herdr-core snapshot cache is still warm with working", async () => {
    let hcClock = 20_000;
    let hcStatus: "working" | "idle" = "working";
    let hcTurn = 1;
    let hcListCalls = 0;
    let hcGetCalls = 0;
    const hcDir = await mkdtemp(join(tmpdir(), "hc-issue70-stale-"));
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
          const term = {
            address: "t1",
            pid: 100,
            cwd: "/repo",
            title: "fake",
            state: "live",
            turn: hcTurn,
            labels: { "herdr.space": "default", "herdr.tab": "1" },
            foreground: { pid: 101, name: "claude", argv: ["claude"], cwd: "/repo" },
            status: { app: "claude-code", state: hcStatus },
          };
          if (req.method === "hello") {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
          } else if (req.method === "terminal.list") {
            hcListCalls++;
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { terminals: [term] } }) + "\n");
          } else if (req.method === "terminal.get") {
            hcGetCalls++;
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: term }) + "\n");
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
      readProcessInstanceId: async (pid) => `${pid}@start`,
      home: tmpdir(),
    });
    cleanups.push(() => hcClient.dispose());

    const stream = controlledSubscription();
    const baseAdapter = makeFakeAdapter(undefined, {
      id: "claude",
      binding: "pane",
      turnEvidence: "status",
      paneReader: () => "hi",
    });
    const adapter = {
      ...baseAdapter,
      isOccupant: (proc: PaneProcessInfo) => proc.foreground_processes.some((p) => p.name === "claude"),
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}@start` }),
    };

    const request = hcClient.request.bind(hcClient);
    const initialAgents = await listPaneTargets(request);
    expect(initialAgents).toHaveLength(1);
    expect(initialAgents[0]!.agent_status).toBe("working");

    const session = new MuxHarnessSession("s-hc-status", bindingOf(initialAgents[0]!, adapter), {
      adapter,
      listAgents: (signal, terminalId) => listPaneTargets(request, { signal, ...(terminalId ? { terminalId } : {}) }),
      request,
      capabilities: (paneId) => hcClient.capabilities(paneId),
      subscribe: async () => stream.subscription,
      emit: () => {},
    });
    cleanups.push(() => session.close());

    await session.open(sessionConfig, "skip");
    await session.live.reconcile();
    expect(session.state.status).toBe("working");

    // Warm the overview snapshot cache with `working`, then advance clock well inside the 1.2s TTL.
    await hcClient.request("agent.list", {});
    hcClock += 200;
    const callsBeforeIdleEvent = hcListCalls;
    const getCallsBeforeIdleEvent = hcGetCalls;

    // Backend transitions from working -> idle while the snapshot cache STILL holds `working`.
    hcStatus = "idle";
    hcTurn = 2;

    // Overview cache itself still serves stale `working` within TTL (simulating a backend cache not refreshed by push).
    const cachedOverview = await hcClient.request("agent.list", {});
    expect(cachedOverview.agents[0]!.agent_status).toBe("working");
    expect(hcListCalls).toBe(callsBeforeIdleEvent);

    // Pushed `pane.agent_status_changed` MUST observe live `idle` immediately without waiting for TTL or 30s fallback.
    stream.push({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t1", agent_status: "idle" },
    });
    await vi.waitFor(() => expect(session.state.status).toBe("idle"));
    expect(hcGetCalls).toBeGreaterThan(getCallsBeforeIdleEvent);
    expect(hcListCalls).toBe(callsBeforeIdleEvent);

    // Repeat the same warm-cache check for `pane.agent_detected`.
    hcStatus = "working";
    hcTurn = 3;
    await session.live.reconcile();
    expect(session.state.status).toBe("working");

    // Cache is now warm with `working`; transition back to `idle` within the 1.2s TTL.
    hcClock += 200;
    hcStatus = "idle";
    hcTurn = 4;
    expect((await hcClient.request("agent.list", {})).agents[0]!.agent_status).toBe("working");

    await new Promise((resolve) => setTimeout(resolve, 260));
    stream.push({
      event: "pane.agent_detected",
      data: { type: "pane_agent_detected", pane_id: "hc:t1", agent: "claude", released: false },
    });
    await vi.waitFor(() => expect(session.state.status).toBe("idle"));
  });

  it("RexClient: pushed local block_event within localCacheTtlMs immediately emits idle instead of reading stale working cache", async () => {
    let rexStatus: "working" | "done" = "working";
    let lsCalls = 0;
    const spawned: FakeRexChild[] = [];

    const client = createRexClient({
      includeRemoteHosts: false,
      localCacheTtlMs: 1500,
      debounceMs: 0,
      home: tmpdir(),
      hookStateDir: join(tmpdir(), "nonexistent-rex-push-70"),
      spawnRex: () => {
        const child = new FakeRexChild();
        spawned.push(child);
        return child;
      },
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "ls") {
          lsCalls++;
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "dev" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w1",
                  label: "main",
                  focused_block_id: "block:b1",
                  layers: [{ blocks: [{ block_id: "block:b1", creator_name: "com.superlogical.terminal", label: "claude" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://localhost/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ state: rexStatus, app: "claude-code" }] }), stderr: "" };
          }
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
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
    cleanups.push(() => client.dispose());

    // Warm the local overview snapshot cache with `working` (1.5s TTL).
    const warmed = await client.request("agent.list", {});
    expect(warmed.agents[0]!.agent_status).toBe("working");

    const sub = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "rex:block:b1" }]);
    cleanups.push(() => sub.close());
    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(spawned).toHaveLength(1);

    // Transition to done/idle well inside the 1.5s local cache TTL and push a Rex block_event.
    rexStatus = "done";
    spawned[0]!.pushEvent({ type: "block_event", block_id: "block:b1" });

    const next = await iter.next();
    expect(next.value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "rex:block:b1", agent_status: "done" },
    });

    // The observer's live fetch also refreshed the shared TTL cache: an overview poll right after reuses it (sees
    // `done`) instead of running another `rex ls` + per-block scan.
    const lsAfterPush = lsCalls;
    const overview = await client.request("agent.list", {});
    expect(overview.agents[0]!.agent_status).toBe("done");
    expect(lsCalls).toBe(lsAfterPush);
  });

  it("RexClient + validateAgent: warm stale sessionRef never falsely freezes after restart, and process replacement within TTL freezes immediately", async () => {
    let liveSessionId = "session-old";
    let livePid = 301;

    const rexClient = createRexClient({
      includeRemoteHosts: false,
      localCacheTtlMs: 60_000,
      home: tmpdir(),
      hookStateDir: join(tmpdir(), "nonexistent-rex-identity-70"),
      readProcessInstanceId: async (pid) => `${pid}@instance`,
      execRex: async (args) => {
        const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
        if (rest[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "dev" }] }), stderr: "" };
        }
        if (rest[0] === "window" && rest[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w1",
                  label: "main",
                  focused_block_id: "block:b1",
                  layers: [{ blocks: [{ block_id: "block:b1", creator_name: "com.superlogical.terminal", label: "claude" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (rest[0] === "block" && rest[1] === "call") {
          const method = rest[rest.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file://localhost/repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify({ records: [{ state: "done", app: "claude-code" }] }), stderr: "" };
          }
          if (method === "program_resume_records") {
            return {
              stdout: JSON.stringify({ records: [{ argv: ["claude", "--resume", liveSessionId] }] }),
              stderr: "",
            };
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                child: { pid: 300, name: "bash" },
                foreground: {
                  pid: livePid,
                  name: "claude",
                  argv0: "claude",
                  argv: ["claude", "--resume", liveSessionId],
                  cwd: "/repo",
                },
              }),
              stderr: "",
            };
          }
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => rexClient.dispose());

    // 1. Warm the overview snapshot cache while the pane holds the OLD pre-restart session & PID.
    const staleOverview = await rexClient.request("agent.list", {});
    expect(staleOverview.agents[0]!.agent_session?.value).toBe("session-old");

    // 2. Agent restarts with a NEW sessionRef and PID while the overview cache STILL holds `session-old` / pid 301.
    liveSessionId = "session-new";
    livePid = 302;
    expect((await rexClient.request("agent.list", {})).agents[0]!.agent_session?.value).toBe("session-old");

    const request = rexClient.request.bind(rexClient);
    const liveAgents = await listPaneTargets(request, { terminalId: "rex:block:b1" });
    expect(liveAgents[0]!.agent_session?.value).toBe("session-new");

    const baseAdapter = makeFakeAdapter(undefined, { id: "claude", binding: "native-ref" });
    const adapter = {
      ...baseAdapter,
      isOccupant: (proc: PaneProcessInfo) => proc.foreground_processes.some((p) => p.name === "claude"),
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}@instance` }),
    };

    const stream = controlledSubscription();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-rex-id", bindingOf(liveAgents[0]!, adapter), {
      adapter,
      listAgents: (signal, terminalId) => listPaneTargets(request, { signal, ...(terminalId ? { terminalId } : {}) }),
      request,
      capabilities: (paneId) => rexClient.capabilities(paneId),
      subscribe: async () => stream.subscription,
      emit: (ev) => events.push(ev),
    });
    cleanups.push(() => session.close());

    await session.open(sessionConfig, "skip");
    // Routine reconcile while overview cache STILL holds `session-old` / pid 301 MUST stay active (no false freeze!).
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.occupant?.pid).toBe(302);
    expect(session.state.binding.sessionRef?.value).toBe("session-new");

    // 3. Same-harness process replacement within cache TTL (same sessionRef, new PID) MUST freeze immediately
    // via live `pane.process_info` / `pane.process_identity`, even when the overview cache still holds the old PID.
    (rexClient as unknown as { snapshots: { invalidateHostCache(host: string | null): void } }).snapshots.invalidateHostCache(null);
    const rewarmed = await rexClient.request("agent.list", {});
    expect(rewarmed.agents[0]!.agent_session?.value).toBe("session-new");
    expect((await rexClient.request("pane.process_info", { pane_id: "rex:block:b1", cached: true })).process_info.foreground_process_group_id).toBe(302);

    livePid = 999;
    // Overview cache still serves the pre-replacement PID 302.
    expect((await rexClient.request("pane.process_info", { pane_id: "rex:block:b1", cached: true })).process_info.foreground_process_group_id).toBe(302);

    await session.live.reconcile();
    expect(session.state.outcome).toBe("readonly");
    expect(
      events.some(
        (ev) =>
          ev.type === "session.notice" &&
          ev.notice.title === "The bound agent was replaced",
      ),
    ).toBe(true);
  });

  it("TmuxClient: untargeted overview reuses TTL snapshot, targeted agent.list stays live, and foreign pane.updated does not wake subscriber", async () => {
    let clock = 10_000;
    let listPanesCalls = 0;
    let pane1Screen = "Working... (esc to interrupt)\n";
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
        if (args[0] === "capture-pane") {
          const target = args[args.indexOf("-t") + 1];
          return { stdout: target === "%1" ? pane1Screen : "Ready\n", stderr: "" };
        }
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
    expect(initial.agents.find((a) => a.terminal_id === "tmux:%1")?.agent_status).toBe("working");
    expect(listPanesCalls).toBe(1);

    // Untargeted overview read reuses the warm TTL snapshot.
    clock += 400;
    pane1Screen = "❯ \n";
    const overviewHit = await client.request("agent.list", {});
    expect(overviewHit.agents.find((a) => a.terminal_id === "tmux:%1")?.agent_status).toBe("working");
    expect(listPanesCalls).toBe(1);

    // Targeted validation read (`terminal_id`) ALWAYS bypasses cache and observes live idle immediately within TTL.
    const liveTargeted = await client.request("agent.list", { terminal_id: "tmux:%1" });
    expect(liveTargeted.agents.find((a) => a.terminal_id === "tmux:%1")?.agent_status).toBe("idle");
    expect(listPanesCalls).toBe(2);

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

  it("RexClient: targeted remote agent.list always throws on remote outage via strict liveAgentsFor", async () => {
    let remoteDown = false;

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
        if (isRemote && remoteDown) {
          throw Object.assign(new Error("ssh connection refused"), { code: 255 });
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

    // Simulate persistent remote outage so `startRemoteHostFetch` records failure count / empty snapshot in `hostSnapshots`.
    remoteDown = true;
    for (let i = 0; i < 3; i++) {
      await (client as unknown as { snapshots: { startRemoteHostFetch(host: string): Promise<unknown> } }).snapshots.startRemoteHostFetch("devbox");
    }

    // Targeted agent.list MUST query strict liveAgentsFor and throw (disconnect, never freeze).
    await expect(
      client.request("agent.list", { terminal_id: "rex:devbox/block:rb1" }),
    ).rejects.toThrow(/ssh connection refused/i);
  });
});
