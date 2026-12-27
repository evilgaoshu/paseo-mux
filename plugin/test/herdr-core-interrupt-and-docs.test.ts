import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { createCompositeBackend } from "../server/backend/composite.js";
import { DisposeScope } from "../server/backend/dispose-scope.js";
import { PaneInterruptResultSchema, type AgentInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { HcAddressState, resolveHerdrCoreConfig } from "../server/herdr-core/core.js";
import { HerdrCoreObserver } from "../server/herdr-core/observer.js";
import { HerdrCoreRpc } from "../server/herdr-core/rpc.js";
import { HerdrCoreSnapshots } from "../server/herdr-core/snapshot.js";
import { createRexClient } from "../server/rex/client.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

interface RecordedRpc {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

interface SubRecord {
  socket: Socket;
  params: Record<string, unknown>;
}

class FakeHcServer {
  readonly socketPath: string;
  readonly calls: RecordedRpc[] = [];
  readonly terminalSubs: SubRecord[] = [];
  readonly docSubs: SubRecord[] = [];
  readonly allSockets: Socket[] = [];
  private handlers = new Map<string, (params: Record<string, unknown>, socket: Socket) => unknown>();
  private closed = false;

  private constructor(
    private readonly dir: string,
    socketPath: string,
    private readonly server: Server,
  ) {
    this.socketPath = socketPath;
  }

  static async create(): Promise<FakeHcServer> {
    const dir = await mkdtemp(join(tmpdir(), "hc-int-docs-"));
    const socketPath = join(dir, "default.sock");
    let fake!: FakeHcServer;
    const server = createServer((sock) => {
      fake.allSockets.push(sock);
      sock.setEncoding("utf8");
      sock.on("error", () => {});
      let buf = "";
      sock.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line) continue;
          const req = JSON.parse(line) as RecordedRpc;
          fake.calls.push(req);
          if (req.method === "hello") {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
            continue;
          }
          if (req.method === "events.subscribe") {
            const params = req.params ?? {};
            const handler = fake.handlers.get("events.subscribe");
            try {
              const result = handler ? handler(params, sock) : { seq: 1, terminals: [] };
              if (Array.isArray(params.docs) && params.docs.length > 0) {
                fake.docSubs.push({ socket: sock, params });
              } else {
                fake.terminalSubs.push({ socket: sock, params });
              }
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
            } catch (err) {
              const e = err as { kind?: string; message?: string };
              sock.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  error: { code: -32000, message: e.message ?? "error", data: { kind: e.kind ?? "hc_error" } },
                }) + "\n",
              );
            }
            continue;
          }
          const handler = fake.handlers.get(req.method);
          if (!handler) {
            sock.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                error: { code: -32601, message: `unknown method: ${req.method}`, data: { kind: "unknown_method" } },
              }) + "\n",
            );
            continue;
          }
          const writeOk = (result: unknown) => {
            if (!sock.destroyed) {
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
            }
          };
          const writeErr = (err: unknown) => {
            if (!sock.destroyed) {
              const e = err as { kind?: string; message?: string };
              sock.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  error: { code: -32000, message: e.message ?? "error", data: { kind: e.kind ?? "hc_error" } },
                }) + "\n",
              );
            }
          };
          try {
            const result = handler(req.params ?? {}, sock);
            if (result && typeof (result as PromiseLike<unknown>).then === "function") {
              (result as PromiseLike<unknown>).then(writeOk, writeErr);
            } else {
              writeOk(result);
            }
          } catch (err) {
            writeErr(err);
          }
        }
      });
    });
    fake = new FakeHcServer(dir, socketPath, server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return fake;
  }

  on(method: string, handler: (params: Record<string, unknown>, socket: Socket) => unknown): this {
    this.handlers.set(method, handler);
    return this;
  }

  pushDoc(method: string, params: Record<string, unknown>): void {
    const line = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    for (const sub of [...this.docSubs]) {
      if (!sub.socket.destroyed) sub.socket.write(line);
    }
  }

  pushTerminal(method: string, params: Record<string, unknown>): void {
    const line = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    for (const sub of [...this.terminalSubs]) {
      if (!sub.socket.destroyed) sub.socket.write(line);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.allSockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe("herdr-core native terminal.interrupt (#193)", () => {
  it("calls terminal.interrupt with timeout, returns structured outcomes, verifies expected_pid, and routes through CompositeBackendClient", async () => {
    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    let fgPid = 4242;
    let nextResult: { key: string; outcome: string } = { key: "esc", outcome: "stopped" };
    fake
      .on("terminal.get", (p) => ({
        address: String(p.terminal),
        pid: 4200,
        cwd: "/repo",
        state: "live",
        turn: 1,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: { app: "claude-code", state: "working" },
        foreground: { pid: fgPid, name: "claude", argv: ["claude"], cwd: "/repo" },
      }))
      .on("terminal.interrupt", () => nextResult);

    const hc = createHerdrCoreClient({ socketPath: fake.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => hc.dispose());
    const tmux = createTmuxClient({ execTmux: async () => ({ stdout: "", stderr: "" }) });
    const rex = createRexClient({ execRex: async () => ({ stdout: "", stderr: "" }) });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc, rex, tmux });

    // 1. All 4 structured outcomes parse cleanly and forward terminal + timeout (seconds).
    for (const expected of [
      { key: "esc", outcome: "stopped" as const },
      { key: "ctrl+c", outcome: "exited" as const },
      { key: "esc", outcome: "still_working" as const },
      { key: "ctrl+c", outcome: "unknown" as const },
    ]) {
      nextResult = expected;
      const res = PaneInterruptResultSchema.parse(
        await composite.request("pane.interrupt", { pane_id: "hc:t7", expected_pid: 4242, timeout_ms: 2500 }),
      );
      expect(res).toEqual({ type: "pane_interrupted", ...expected });
    }
    const interruptCalls = fake.calls.filter((c) => c.method === "terminal.interrupt");
    expect(interruptCalls).toHaveLength(4);
    expect(interruptCalls[0]?.params).toEqual({ terminal: "t7", timeout: 2.5 });

    // 2. expected_pid mismatch refuses with process_changed BEFORE calling terminal.interrupt.
    fgPid = 9999;
    await expect(
      composite.request("pane.interrupt", { pane_id: "hc:t7", expected_pid: 4242 }),
    ).rejects.toMatchObject({ name: "BackendError", code: "process_changed" });
    expect(fake.calls.filter((c) => c.method === "terminal.interrupt")).toHaveLength(4);

    // 3. Invalid pane_id rejects with pane_not_found.
    await expect(hc.interruptPane("tmux:%1")).rejects.toMatchObject({ name: "BackendError", code: "pane_not_found" });

    // 4. Pre-aborted signal rejects with aborted without touching the socket.
    const ac = new AbortController();
    ac.abort();
    await expect(hc.interruptPane("hc:t7", { signal: ac.signal })).rejects.toMatchObject({
      name: "BackendError",
      code: "aborted",
    });

    // 5. Backends without nativeInterrupt reject pane.interrupt with unknown_method and declare nativeInterrupt: false.
    expect(composite.capabilities("hc:t7").nativeInterrupt).toBe(true);
    expect(composite.capabilities("tmux:%1").nativeInterrupt).toBe(false);
    expect(composite.capabilities("rex:block:b1").nativeInterrupt).toBe(false);
    await expect(composite.request("pane.interrupt", { pane_id: "tmux:%1" })).rejects.toMatchObject({
      name: "BackendError",
      code: "unknown_method",
    });
    await expect(composite.request("pane.interrupt", { pane_id: "rex:block:b1" })).rejects.toMatchObject({
      name: "BackendError",
      code: "unknown_method",
    });
  });

  it("maps terminal.interrupt RPC errors (finished -> agent_not_ready, not_found -> agent_not_found)", async () => {
    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    let errKind = "finished";
    fake.on("terminal.interrupt", () => {
      throw { kind: errKind, message: `error:${errKind}` };
    });

    const hc = createHerdrCoreClient({ socketPath: fake.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => hc.dispose());

    await expect(hc.interruptPane("hc:t2")).rejects.toMatchObject({ name: "BackendError", code: "agent_not_ready" });
    errKind = "not_found";
    await expect(hc.interruptPane("hc:t999")).rejects.toMatchObject({ name: "BackendError", code: "agent_not_found" });
  });

  it("tags pre-write guard failures in interruptPane with preWrite: true while leaving terminal.interrupt RPC errors untagged", async () => {
    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    let mode: "missing" | "fg_unknown" | "pid_mismatch" | "get_error" | "ok" = "missing";
    fake
      .on("terminal.get", () => {
        if (mode === "missing") throw { kind: "not_found", message: "missing" };
        if (mode === "get_error") throw { kind: "internal", message: "socket read failed" };
        if (mode === "fg_unknown") {
          return { address: "t7", pid: 100, cwd: "/repo", state: "live", labels: {}, foreground: null };
        }
        return {
          address: "t7",
          pid: 100,
          cwd: "/repo",
          state: "live",
          labels: {},
          foreground: { pid: mode === "pid_mismatch" ? 9999 : 4242, name: "claude", argv: ["claude"], cwd: "/repo" },
        };
      })
      .on("terminal.interrupt", () => {
        throw { kind: "internal", message: "daemon timed out after writing interrupt" };
      });

    const hc = createHerdrCoreClient({ socketPath: fake.socketPath, snapshotCacheTtlMs: 0 });
    cleanups.push(() => hc.dispose());

    await expect(hc.interruptPane("tmux:%1")).rejects.toMatchObject({ code: "pane_not_found", preWrite: true });

    mode = "missing";
    await expect(hc.interruptPane("hc:t7", { expectedPid: 4242 })).rejects.toMatchObject({
      code: "agent_not_found",
      preWrite: true,
    });

    mode = "fg_unknown";
    await expect(hc.interruptPane("hc:t7", { expectedPid: 4242 })).rejects.toMatchObject({
      code: "unavailable",
      preWrite: true,
    });

    mode = "pid_mismatch";
    await expect(hc.interruptPane("hc:t7", { expectedPid: 4242 })).rejects.toMatchObject({
      code: "process_changed",
      preWrite: true,
    });

    mode = "get_error";
    await expect(hc.interruptPane("hc:t7", { expectedPid: 4242 })).rejects.toMatchObject({
      preWrite: true,
    });
    expect(fake.calls.filter((c) => c.method === "terminal.interrupt")).toHaveLength(0);

    // Once pre-write verification passes, errors from terminal.interrupt itself must NOT be marked preWrite.
    mode = "ok";
    const postWriteErr = await hc.interruptPane("hc:t7", { expectedPid: 4242 }).catch((e: unknown) => e);
    expect(postWriteErr).toBeInstanceOf(BackendError);
    expect((postWriteErr as BackendError).preWrite).toBeUndefined();
    expect(fake.calls.filter((c) => c.method === "terminal.interrupt")).toHaveLength(1);
  });
});

describe("PromptController.interrupt with nativeInterrupt capability (#193)", () => {
  const sessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
  const makeHcAgent = (status: AgentInfo["agent_status"] = "idle"): AgentInfo => ({
    terminal_id: "hc:t7",
    pane_id: "hc:t7",
    agent: "fake",
    name: "demo",
    agent_status: status,
    agent_session: { source: "hc:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "hc:ws:sp1",
    tab_id: "hc:tab:sp1:tb1",
    focused: true,
    screen_detection_skipped: true,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: status === "idle" || status === "done",
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 1,
  });

  async function setupSession(opts: {
    nativeInterrupt: boolean;
    onInterrupt?: (params: Record<string, unknown>) => unknown;
    interruptKeys?: readonly string[];
    adapterInterrupt?: () => Promise<{ type: "fallback"; keys: readonly string[] }>;
  }) {
    const store = new FakeTranscript();
    store.set([
      { id: "old-user", kind: "user", text: "old" },
      { id: "old-end", kind: "assistant", text: "old answer" },
    ]);
    const adapter = makeFakeAdapter(store, { turnEvidence: "status" });
    if (opts.interruptKeys !== undefined) {
      Object.assign(adapter, { interruptKeys: opts.interruptKeys });
    }
    if (opts.adapterInterrupt) adapter.interrupt = opts.adapterInterrupt;
    const current = makeHcAgent("idle");
    const events: ProviderEvent[] = [];
    const requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const session = new MuxHarnessSession("s", bindingOf(current, adapter), {
      adapter,
      listAgents: async () => [structuredClone(current)],
      capabilities: () => ({
        closePane: true,
        processIdentity: { local: true, remote: false },
        guardedWrite: "best-effort",
        terminalAttach: true,
        ansiScreenRead: false,
        nativeInterrupt: opts.nativeInterrupt,
      }),
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t7",
              foreground_process_group_id: 555,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 555, name: "fake" }],
            },
          };
        }
        requests.push({ method, params });
        if (method === "pane.interrupt" && opts.onInterrupt) {
          return opts.onInterrupt(params ?? {});
        }
        if (method === "agent.prompt") return { type: "agent_prompted", agent: current };
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    cleanups.push(() => session.close());
    await session.open(sessionConfig, "skip");
    await session.live.reconcile();
    await session.prompt({
      clientMessageId: "p1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hello" }] },
    });
    current.agent_status = "working";
    current.state_change_seq = 1;
    await session.live.reconcile();
    return { session, current, events, requests };
  }

  it.each<["stopped" | "exited" | "still_working" | "unknown", string | null, boolean]>([
    ["stopped", null, true],
    ["exited", null, true],
    ["still_working", "interrupt-pending", true],
    ["unknown", null, true],
  ])("handles native pane.interrupt outcome %s without raw pane.send_keys", async (outcome, expectedNoticeId, marked) => {
    const { session, events, requests } = await setupSession({
      nativeInterrupt: true,
      onInterrupt: () => ({ type: "pane_interrupted", key: "esc", outcome }),
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

    await session.interrupt("stop-native");

    const intReqs = requests.filter((r) => r.method === "pane.interrupt");
    expect(intReqs).toEqual([{ method: "pane.interrupt", params: { pane_id: "hc:t7", expected_pid: 555 } }]);
    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(spyRequested).toHaveBeenCalledTimes(marked ? 1 : 0);
    if (outcome === "still_working") {
      expect(spyRequested).toHaveBeenCalledWith({ noticed: true });
    }
    const noticeIds = events.flatMap((e) => (e.type === "session.notice" ? [e.notice.id] : []));
    expect(noticeIds).toEqual(expectedNoticeId ? [expectedNoticeId] : []);
    expect(events.some((e) => e.type === "request.completed" && e.requestId === "stop-native")).toBe(true);
  });

  it("emits interrupt-failed and does not mark interruptRequested when pane.interrupt rejects (e.g. process_changed)", async () => {
    const { session, events, requests } = await setupSession({
      nativeInterrupt: true,
      onInterrupt: () => {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      },
    });
    const spyRequested = vi.spyOn(session.state.tracker, "interruptRequested");

    await session.interrupt("stop-changed");

    expect(requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(spyRequested).not.toHaveBeenCalled();
    expect(
      events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "interrupt-failed" ? [e.notice] : [])),
    ).toMatchObject([
      {
        id: "interrupt-failed",
        severity: "error",
        title: "Interrupt could not be delivered",
        description: "The foreground process in the terminal changed",
      },
    ]);
  });

  it("falls back to pane.send_keys when nativeInterrupt is false or pane.interrupt returns unknown_method", async () => {
    const s1 = await setupSession({ nativeInterrupt: false });
    await s1.session.interrupt("stop-tmux");
    expect(s1.requests.filter((r) => r.method === "pane.interrupt")).toEqual([]);
    expect(s1.requests.filter((r) => r.method === "pane.send_keys")).toEqual([
      { method: "pane.send_keys", params: { pane_id: "hc:t7", keys: ["ctrl+c"], check_writable: true, expected_pid: 555 } },
    ]);

    const s2 = await setupSession({
      nativeInterrupt: true,
      onInterrupt: () => {
        throw new BackendError("unknown_method", "not implemented");
      },
    });
    await s2.session.interrupt("stop-fallback");
    expect(s2.requests.filter((r) => r.method === "pane.interrupt")).toHaveLength(1);
    expect(s2.requests.filter((r) => r.method === "pane.send_keys")).toEqual([
      { method: "pane.send_keys", params: { pane_id: "hc:t7", keys: ["ctrl+c"], check_writable: true, expected_pid: 555 } },
    ]);
  });

  it("respects adapter interrupt fallback and empty interruptKeys refusal even when nativeInterrupt is true", async () => {
    // Pi degraded fallback -> routes to native pane.interrupt on herdr-core.
    const s1 = await setupSession({
      nativeInterrupt: true,
      interruptKeys: [],
      adapterInterrupt: async () => ({ type: "fallback", keys: ["esc"] }),
      onInterrupt: () => ({ type: "pane_interrupted", key: "esc", outcome: "stopped" }),
    });
    await s1.session.interrupt("stop-pi-fallback");
    expect(s1.requests.filter((r) => r.method === "pane.interrupt")).toHaveLength(1);
    expect(s1.requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);

    // Empty interruptKeys without fallback -> refuses without calling pane.interrupt.
    const s2 = await setupSession({ nativeInterrupt: true, interruptKeys: [] });
    await s2.session.interrupt("stop-refused");
    expect(s2.requests.filter((r) => r.method === "pane.interrupt")).toEqual([]);
    expect(s2.requests.filter((r) => r.method === "pane.send_keys")).toEqual([]);
    expect(
      s2.events.some((e) => e.type === "session.notice" && e.notice.id === "interrupt-unavailable"),
    ).toBe(true);
  });
});

describe("herdr-core dedicated events.subscribe({ docs: ['mux-app'] }) subscription (#193)", () => {
  it("keeps terminal subscription isolated (params: {}), eliminates steady-state doc.get polling, and updates immediately on doc events", async () => {
    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    let docVersion = 1;
    let spaceName = "Alpha";
    let tabName = "First";
    const terminals = [
      {
        address: "t1",
        pid: 100,
        cwd: "/repo",
        state: "live",
        turn: 1,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: { app: "claude-code", state: "idle" },
        foreground: { pid: 101, name: "claude", argv: ["claude"], cwd: "/repo" },
      },
    ];

    fake
      .on("terminal.list", () => ({ terminals }))
      .on("terminal.keys", () => ({}))
      .on("doc.get", () => ({
        version: docVersion,
        value: { spaces: [{ id: "sp1", name: spaceName, tabs: [{ id: "tb1", name: tabName }] }] },
      }))
      .on("events.subscribe", (params) => {
        // Mirror real herdr-core: naming `docs` narrows away terminal snapshots.
        const hasDocs = Array.isArray(params.docs) && params.docs.length > 0;
        return { seq: 1, terminals: hasDocs ? [] : terminals };
      });

    let nowMs = 100_000;
    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      now: () => nowMs,
      resolveTty: async () => null,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 50,
    });
    cleanups.push(() => client.dispose());

    // 1. Start terminal subscription first and verify it NEVER passes `docs`.
    const termSub = client.subscribe([{ type: "pane.agent_status_changed" }, { type: "pane.updated" }]);
    cleanups.push(() => termSub.close());
    const termIter = termSub[Symbol.asyncIterator]();
    expect((await termIter.next()).value).toEqual({ event: "observer.connected", data: undefined });
    expect(fake.terminalSubs).toHaveLength(1);
    expect(fake.terminalSubs[0]?.params).toEqual({});
    expect(fake.docSubs).toHaveLength(0);

    // 2. Run 50 overview refreshes across 60s simulated time (1.2s cadence):
    //    must open 1 dedicated doc subscription (`{ docs: ["mux-app"] }`) and call `doc.get` ONLY ONCE!
    for (let i = 0; i < 50; i++) {
      const [ws, tabs] = await Promise.all([client.listWorkspaces(), client.listTabs()]);
      expect(ws.workspaces[0]?.label).toBe("Alpha");
      expect(tabs.tabs[0]?.label).toBe("First");
      nowMs += 1200;
    }
    expect(fake.docSubs).toHaveLength(1);
    expect(fake.docSubs[0]?.params).toEqual({ docs: ["mux-app"] });
    expect(fake.docSubs[0]?.socket).not.toBe(fake.terminalSubs[0]?.socket);
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(1);

    // 3. Terminal events and terminal writes must NOT invalidate the subscribed `mux-app` spaces cache,
    //    and terminal subscription must continue delivering terminal events normally.
    fake.pushTerminal("event", {
      seq: 2,
      terminal: "t1",
      type: "status",
      data: { status: { app: "claude-code", state: "working" }, turn: 2 },
    });
    const statusEv = await termIter.next();
    expect(statusEv.value).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t1", agent_status: "working" },
    });
    await client.paneSendKeys("hc:t1", ["enter"]);
    await client.listWorkspaces();
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(1);

    // 4. Stale/duplicate doc event (version <= cached) and unrelated doc names do NOT trigger extra doc.get.
    fake.pushDoc("event", { seq: 1, type: "doc", data: { name: "mux-app", version: 1 } });
    fake.pushDoc("event", { seq: 2, type: "doc", data: { name: "other-doc", version: 99 } });
    await new Promise((r) => setTimeout(r, 20));
    await client.listWorkspaces();
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(1);

    // 5. Real `mux-app` doc change event immediately invalidates spaces cache -> 1 fresh doc.get with new metadata.
    docVersion = 2;
    spaceName = "Beta";
    tabName = "Second";
    fake.pushDoc("event", { seq: 3, type: "doc", data: { name: "mux-app", version: 2 } });
    await vi.waitFor(async () => {
      const ws = await client.listWorkspaces();
      expect(ws.workspaces[0]?.label).toBe("Beta");
    });
    const tabsAfter = await client.listTabs();
    expect(tabsAfter.tabs[0]?.label).toBe("Second");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(2);

    // 6. Further steady refreshes after update still make ZERO additional doc.get calls.
    for (let i = 0; i < 10; i++) {
      nowMs += 1500;
      await client.listWorkspaces();
    }
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(2);

    // 7. `missed` on the doc subscription invalidates spaces cache and triggers 1 resync doc.get.
    docVersion = 3;
    spaceName = "Gamma";
    fake.pushDoc("missed", { seq: 10, terminals: [] });
    await vi.waitFor(async () => {
      const ws = await client.listWorkspaces();
      expect(ws.workspaces[0]?.label).toBe("Gamma");
    });
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(3);
  });

  it("falls back to TTL doc.get on disconnect, resyncs on reconnect, and tears down cleanly on dispose()", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    // Real UDS socket I/O crosses OS buffers while `setTimeout` is faked, so poll with real `Date.now` + `setImmediate`.
    const waitForIo = async (check: () => Promise<void> | void, timeoutMs = 3_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      let lastErr: unknown;
      while (Date.now() < deadline) {
        try {
          await check();
          return;
        } catch (err) {
          lastErr = err;
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      throw lastErr ?? new Error("waitForIo timed out");
    };

    let docVersion = 1;
    let spaceName = "V1";
    fake
      .on("terminal.list", () => ({
        terminals: [
          {
            address: "t1",
            pid: 100,
            cwd: "/repo",
            state: "live",
            turn: 1,
            labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
          },
        ],
      }))
      .on("doc.get", () => ({
        version: docVersion,
        value: { spaces: [{ id: "sp1", name: spaceName, tabs: [{ id: "tb1", name: "Main" }] }] },
      }));

    let nowMs = 50_000;
    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      now: () => nowMs,
      resolveTty: async () => null,
      reconnectBaseDelayMs: 40,
      reconnectMaxDelayMs: 80,
    });
    cleanups.push(() => client.dispose());

    expect((await client.listWorkspaces()).workspaces[0]?.label).toBe("V1");
    expect(fake.docSubs).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(1);

    // 1. Outage TTL fallback: drop the dedicated doc subscription socket -> must invalidate immediately and serve
    //    via TTL `doc.get` while reconnecting (fake timers keep the 40ms reconnect backoff from firing early).
    docVersion = 2;
    spaceName = "V2-during-outage";
    const firstSocket = fake.docSubs[0]?.socket;
    expect(firstSocket).toBeDefined();
    firstSocket?.destroy();

    await waitForIo(async () => {
      const ws = await client.listWorkspaces();
      expect(ws.workspaces[0]?.label).toBe("V2-during-outage");
    });
    expect(fake.docSubs).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(2);

    // Within TTL during outage -> cached without another `doc.get`; past TTL -> refreshes via `doc.get`.
    spaceName = "V2b-ttl-expired";
    expect((await client.listWorkspaces()).workspaces[0]?.label).toBe("V2-during-outage");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(2);
    nowMs += 1500;
    expect((await client.listWorkspaces()).workspaces[0]?.label).toBe("V2b-ttl-expired");
    expect(fake.docSubs).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(3);

    // 2. Reconnect resync: advance past backoff so socket #2 connects; reconnect itself invalidates the
    //    pre-reconnect cache (without racing a concurrent `pushDoc`), so the next call picks up V3 and stays cached.
    docVersion = 3;
    spaceName = "V3-after-reconnect";
    await vi.advanceTimersByTimeAsync(40);
    await waitForIo(() => expect(fake.docSubs).toHaveLength(2));
    await waitForIo(async () => {
      const ws = await client.listWorkspaces();
      expect(ws.workspaces[0]?.label).toBe("V3-after-reconnect");
    });

    const docGetsAfterReconnect = fake.calls.filter((c) => c.method === "doc.get").length;
    expect(docGetsAfterReconnect).toBe(4);
    for (let i = 0; i < 5; i++) {
      nowMs += 2000;
      await client.listWorkspaces();
    }
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(docGetsAfterReconnect);

    // 3. Post-reconnect live doc event: with `spacesCache` populated, `pushDoc` invalidates and refreshes once, then stays cached.
    docVersion = 4;
    spaceName = "V4-live";
    fake.pushDoc("event", { seq: 5, type: "doc", data: { name: "mux-app", version: 4 } });
    await waitForIo(async () => {
      const ws = await client.listWorkspaces();
      expect(ws.workspaces[0]?.label).toBe("V4-live");
    });
    const docGetsAfterLiveEvent = fake.calls.filter((c) => c.method === "doc.get").length;
    expect(docGetsAfterLiveEvent).toBe(docGetsAfterReconnect + 1);
    for (let i = 0; i < 3; i++) {
      nowMs += 2000;
      await client.listWorkspaces();
    }
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(docGetsAfterLiveEvent);

    // 4. Dispose must close the active doc subscription socket and never reconnect again.
    const latestSocket = fake.docSubs.at(-1)?.socket;
    expect(latestSocket).toBeDefined();
    const closedPromise = new Promise<void>((resolve) => latestSocket?.once("close", () => resolve()));
    const subCountBeforeDispose = fake.docSubs.length;
    client.dispose();
    await closedPromise;
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.docSubs).toHaveLength(subCountBeforeDispose);
  });

  it("stops retrying and falls back cleanly to TTL doc.get when server rejects events.subscribe({ docs })", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    let spaceName = "Legacy-1";
    fake
      .on("events.subscribe", () => {
        throw { kind: "unknown_method", message: "events.subscribe unsupported" };
      })
      .on("terminal.list", () => ({
        terminals: [
          {
            address: "t1",
            pid: 100,
            cwd: "/repo",
            state: "live",
            turn: 1,
            labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
          },
        ],
      }))
      .on("doc.get", () => ({
        version: 1,
        value: { spaces: [{ id: "sp1", name: spaceName, tabs: [{ id: "tb1", name: "Main" }] }] },
      }));

    let nowMs = 10_000;
    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      now: () => nowMs,
      resolveTty: async () => null,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 40,
    });
    cleanups.push(() => client.dispose());

    expect((await client.listWorkspaces()).workspaces[0]?.label).toBe("Legacy-1");
    expect(fake.calls.filter((c) => c.method === "events.subscribe")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(1);

    // TTL fallback refreshes once expired and does NOT spam events.subscribe retries.
    spaceName = "Legacy-2";
    nowMs += 1500;
    expect((await client.listWorkspaces()).workspaces[0]?.label).toBe("Legacy-2");
    await vi.advanceTimersByTimeAsync(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.calls.filter((c) => c.method === "events.subscribe")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(2);
  });

  it("drops a stale doc.get reply when a mux-app doc event advances spacesGeneration mid-fetch (#529)", async () => {
    const deferred = <T = void>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const spaceDoc = (version: number, name: string) => ({
      version,
      value: { spaces: [{ id: "sp1", name, tabs: [{ id: "tb1", name: `Tab-V${version}` }] }] },
    });

    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    const terminals = [
      { address: "t1", pid: 100, cwd: "/repo", state: "live", turn: 1, labels: { "herdr.space": "sp1", "herdr.tab": "tb1" } },
    ];
    const firstDocGetArrived = deferred<void>();
    const releaseFirstDocGet = deferred<void>();
    const thirdDocGetArrived = deferred<void>();
    const releaseThirdDocGet = deferred<void>();
    let docGetCount = 0;

    fake
      .on("terminal.list", () => ({ terminals }))
      .on("events.subscribe", (params) => ({
        seq: 1,
        terminals: Array.isArray(params.docs) && params.docs.length > 0 ? [] : terminals,
      }))
      .on("doc.get", async () => {
        docGetCount++;
        if (docGetCount === 1) {
          firstDocGetArrived.resolve();
          await releaseFirstDocGet.promise;
          return spaceDoc(1, "Stale-V1");
        }
        if (docGetCount === 2) return spaceDoc(2, "Fresh-V2");
        if (docGetCount === 3) {
          thirdDocGetArrived.resolve();
          await releaseThirdDocGet.promise;
          return spaceDoc(3, "Stale-V3");
        }
        return spaceDoc(4, "Fresh-V4");
      });

    let nowMs = 200_000;
    const config = resolveHerdrCoreConfig({
      socketPath: fake.socketPath,
      now: () => nowMs,
      resolveTty: async () => null,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 50,
    });
    const scope = new DisposeScope();
    const addresses = new HcAddressState();
    const rpc = new HerdrCoreRpc({ socketPath: config.socketPath, maxBufferBytes: config.maxBufferBytes, scope });
    const snapshots = new HerdrCoreSnapshots({ config, rpc, addresses, scope });
    const observer = new HerdrCoreObserver({ config, scope, snapshots, addresses });
    snapshots.setEnsureDocSubscription(() => observer.ensureMuxAppDocSubscription());
    cleanups.push(() => {
      const err = new BackendError("aborted", "test disposed");
      scope.dispose(err);
      rpc.closeConnection(err);
      observer.dispose();
      snapshots.invalidateAll();
      addresses.clear();
    });

    // Observe dedicated doc subscription activation and doc-event delivery via explicit deferred promises (no sleeps).
    const docSubActive = deferred<void>();
    const origSetActive = snapshots.setMuxAppDocSubscriptionActive.bind(snapshots);
    vi.spyOn(snapshots, "setMuxAppDocSubscriptionActive").mockImplementation((active) => {
      origSetActive(active);
      if (active) docSubActive.resolve();
    });
    let nextDocEvent = deferred<number | null>();
    const origDocChanged = snapshots.onMuxAppDocChanged.bind(snapshots);
    vi.spyOn(snapshots, "onMuxAppDocChanged").mockImplementation((version) => {
      origDocChanged(version);
      nextDocEvent.resolve(version);
    });

    await observer.ensureMuxAppDocSubscription();
    await docSubActive.promise;
    expect(fake.docSubs).toHaveLength(1);

    // 1. Hold doc.get #1, deliver a mux-app doc event (advancing spacesGeneration), then release doc.get #1.
    //    The stale V1 reply must NOT be cached, so the next read issues doc.get #2 and returns V2.
    const firstRead = snapshots.listWorkspaces();
    await firstDocGetArrived.promise;

    fake.pushDoc("event", { seq: 2, type: "doc", data: { name: "mux-app", version: 2 } });
    expect(await nextDocEvent.promise).toBe(2);

    releaseFirstDocGet.resolve();
    expect((await firstRead).workspaces[0]?.label).toBe("Stale-V1");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(1);

    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V2");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(2);

    // Confirm V2 IS cached when no invalidation raced its fetch.
    nowMs += 5_000;
    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V2");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(2);

    // 2. Late out-of-order reply: hold doc.get #3, advance spacesGeneration via doc event, let doc.get #4
    //    populate V4, then release stale doc.get #3 -> V3 must NOT overwrite the cached V4.
    nextDocEvent = deferred<number | null>();
    fake.pushDoc("event", { seq: 3, type: "doc", data: { name: "mux-app", version: 3 } });
    expect(await nextDocEvent.promise).toBe(3);

    const thirdRead = snapshots.listWorkspaces();
    await thirdDocGetArrived.promise;

    nextDocEvent = deferred<number | null>();
    fake.pushDoc("event", { seq: 4, type: "doc", data: { name: "mux-app", version: 4 } });
    expect(await nextDocEvent.promise).toBe(4);

    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V4");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(4);

    releaseThirdDocGet.resolve();
    expect((await thirdRead).workspaces[0]?.label).toBe("Stale-V3");
    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V4");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(4);
  });

  const createSpacesHarness = async (
    onDocGet: () => Promise<{ version: number; value: { spaces: Array<{ id: string; name: string; tabs: Array<{ id: string; name: string }> }> } }>,
    getNow: () => number,
  ) => {
    const deferred = <T = void>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const fake = await FakeHcServer.create();
    cleanups.push(() => fake.close());

    const terminals = [
      { address: "t1", pid: 100, cwd: "/repo", state: "live", turn: 1, labels: { "herdr.space": "sp1", "herdr.tab": "tb1" } },
    ];
    fake
      .on("terminal.list", () => ({ terminals }))
      .on("events.subscribe", (params) => ({
        seq: 1,
        terminals: Array.isArray(params.docs) && params.docs.length > 0 ? [] : terminals,
      }))
      .on("doc.get", onDocGet);

    const config = resolveHerdrCoreConfig({
      socketPath: fake.socketPath,
      now: getNow,
      resolveTty: async () => null,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 50,
    });
    const scope = new DisposeScope();
    const addresses = new HcAddressState();
    const rpc = new HerdrCoreRpc({ socketPath: config.socketPath, maxBufferBytes: config.maxBufferBytes, scope });
    const snapshots = new HerdrCoreSnapshots({ config, rpc, addresses, scope });
    const observer = new HerdrCoreObserver({ config, scope, snapshots, addresses });
    cleanups.push(() => {
      const err = new BackendError("aborted", "test disposed");
      scope.dispose(err);
      rpc.closeConnection(err);
      observer.dispose();
      snapshots.invalidateAll();
      addresses.clear();
    });

    const docSubActive = deferred<void>();
    const origSetActive = snapshots.setMuxAppDocSubscriptionActive.bind(snapshots);
    vi.spyOn(snapshots, "setMuxAppDocSubscriptionActive").mockImplementation((active) => {
      origSetActive(active);
      if (active) docSubActive.resolve();
    });
    let nextDocEvent = deferred<number | null>();
    const origDocChanged = snapshots.onMuxAppDocChanged.bind(snapshots);
    vi.spyOn(snapshots, "onMuxAppDocChanged").mockImplementation((version) => {
      origDocChanged(version);
      nextDocEvent.resolve(version);
    });
    const armNextDocEvent = () => {
      nextDocEvent = deferred<number | null>();
      return nextDocEvent.promise;
    };

    return { fake, snapshots, observer, docSubActive, armNextDocEvent, deferred };
  };

  const spaceDoc = (version: number, name: string) => ({
    version,
    value: { spaces: [{ id: "sp1", name, tabs: [{ id: "tb1", name: `Tab-V${version}` }] }] },
  });

  it("keeps spacesRpcInFlight balanced across overlapping doc.get calls on doc-sub activation and rejections (#565)", async () => {
    const gate = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const arrived1 = gate();
    const release1 = gate();
    const arrived2 = gate();
    const release2 = gate();
    const arrived4 = gate();
    const release4 = gate();
    const arrived5 = gate();
    const release5 = gate();
    let docGetCount = 0;
    let nowMs = 300_000;

    const { fake, snapshots, observer, docSubActive, armNextDocEvent } = await createSpacesHarness(async () => {
      docGetCount++;
      if (docGetCount === 1) {
        arrived1.resolve();
        await release1.promise;
        return spaceDoc(1, "Stale-V1");
      }
      if (docGetCount === 2) {
        arrived2.resolve();
        await release2.promise;
        return spaceDoc(1, "Stale-V1");
      }
      if (docGetCount === 3) return spaceDoc(2, "Fresh-V2");
      if (docGetCount === 4) {
        arrived4.resolve();
        await release4.promise;
        throw { kind: "hc_error", message: "transient doc.get failure" };
      }
      if (docGetCount === 5) {
        arrived5.resolve();
        await release5.promise;
        return spaceDoc(3, "Fresh-V3");
      }
      return spaceDoc(4, "Unexpected");
    }, () => nowMs);

    // 1. While docSubActive is false, overlap doc.get #1 and doc.get #2 across an invalidation.
    const read1 = snapshots.listWorkspaces();
    await arrived1.promise;
    snapshots.invalidate();

    const read2 = snapshots.listWorkspaces();
    await arrived2.promise;

    // 2. Finish doc.get #1 while doc.get #2 is still in flight; counter must stay > 0 (not clear to false).
    release1.resolve();
    expect((await read1).workspaces[0]?.label).toBe("Stale-V1");

    // 3. Doc subscription activates after V1 -> V2 on the server: must invalidate the still-in-flight doc.get #2.
    await observer.ensureMuxAppDocSubscription();
    await docSubActive.promise;

    // 4. Release stale doc.get #2: must NOT be cached, so the next read fetches Fresh-V2 even past TTL.
    release2.resolve();
    expect((await read2).workspaces[0]?.label).toBe("Stale-V1");

    nowMs += 5_000;
    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V2");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(3);

    // 5. Counter returned to 0: stale doc event (version <= cached 2) must be ignored (no extra doc.get).
    const ev2 = armNextDocEvent();
    fake.pushDoc("event", { seq: 2, type: "doc", data: { name: "mux-app", version: 2 } });
    expect(await ev2).toBe(2);
    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V2");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(3);

    // 6. Rejection balance: failing doc.get #4 must decrement cleanly without leaking or going negative.
    snapshots.invalidateSpaces();
    const read4 = snapshots.listWorkspaces();
    await arrived4.promise;
    snapshots.invalidateSpaces();
    const read5 = snapshots.listWorkspaces();
    await arrived5.promise;

    release4.resolve();
    await read4;
    release5.resolve();
    expect((await read5).workspaces[0]?.label).toBe("Fresh-V3");

    const ev3 = armNextDocEvent();
    fake.pushDoc("event", { seq: 3, type: "doc", data: { name: "mux-app", version: 3 } });
    expect(await ev3).toBe(3);
    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V3");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(5);
  });

  it("does not ignore mux-app doc events when an overlapping doc.get finishes while another is still in flight (#565)", async () => {
    const gate = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const ensureGate = gate();
    const arrived1 = gate();
    const release1 = gate();
    const arrived2 = gate();
    const release2 = gate();
    let docGetCount = 0;

    const { fake, snapshots, observer, docSubActive, armNextDocEvent } = await createSpacesHarness(async () => {
      docGetCount++;
      if (docGetCount === 1) {
        arrived1.resolve();
        await release1.promise;
        return spaceDoc(2, "Fresh-V2");
      }
      if (docGetCount === 2) {
        arrived2.resolve();
        await release2.promise;
        return spaceDoc(1, "Stale-V1");
      }
      return spaceDoc(2, "Fresh-V2");
    }, () => 400_000);
    snapshots.setEnsureDocSubscription(() => ensureGate.promise);

    // Two fetchSpaces() calls overlap across ensureDocSubscription() + invalidation and enter doc.get together.
    const read1 = snapshots.listWorkspaces();
    snapshots.invalidateSpaces();
    const read2 = snapshots.listWorkspaces();

    await observer.ensureMuxAppDocSubscription();
    await docSubActive.promise;
    ensureGate.resolve();

    await Promise.all([arrived1.promise, arrived2.promise]);

    // doc.get #1 finishes first with V2, populating spacesCache (version 2) while doc.get #2 is still in flight.
    release1.resolve();
    expect((await read1).workspaces[0]?.label).toBe("Fresh-V2");

    // A doc event for version <= 2 arrives while doc.get #2 is still in flight: must NOT be ignored.
    const ev2 = armNextDocEvent();
    fake.pushDoc("event", { seq: 2, type: "doc", data: { name: "mux-app", version: 2 } });
    expect(await ev2).toBe(2);

    // Late stale doc.get #2 finishes: must NOT overwrite the cache with Stale-V1.
    release2.resolve();
    expect((await read2).workspaces[0]?.label).toBe("Stale-V1");

    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V2");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(3);

    // Once all doc.get RPCs have finished, a duplicate version <= 2 doc event IS ignored cleanly.
    const ev3 = armNextDocEvent();
    fake.pushDoc("event", { seq: 3, type: "doc", data: { name: "mux-app", version: 2 } });
    expect(await ev3).toBe(2);
    expect((await snapshots.listWorkspaces()).workspaces[0]?.label).toBe("Fresh-V2");
    expect(fake.calls.filter((c) => c.method === "doc.get")).toHaveLength(3);
  });
});
