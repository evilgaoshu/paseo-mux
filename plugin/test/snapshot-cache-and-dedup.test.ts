import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompositeBackend, type PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo, PaneInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { listPaneTargets } from "../server/backend/targets.js";
import { BackendError, type BackendSubscription } from "../server/backend/types.js";
import { persistenceOf } from "../server/binding.js";
import { harnesses } from "../server/harness/registry.js";
import { createResolver } from "../server/harness/resolve.js";
import { DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS } from "../server/herdr-core/transport.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import { MuxHarnessSession } from "../server/session.js";
import {
  createTmuxClient,
  DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS,
  TMUX_FIELD_SEP,
} from "../server/tmux/client.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

const SEP = TMUX_FIELD_SEP;

const noChats = {
  agents: {
    list: async () => ({
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    }),
  },
};

function mockBackend(handlers: {
  ping?: () => Promise<{ type: "pong"; version: string; protocol: number; capabilities?: Record<string, unknown> }>;
  request?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}): PaneBackendClient {
  const req = handlers.request ?? (async (method: string) => { throw new Error(`unhandled ${method}`); });
  return {
    request: mockBackendRequest((method: string, params: Record<string, unknown> = {}) =>
      method === "ping" && handlers.ping ? handlers.ping() : req(method, params)),
    ping: handlers.ping ?? (async () => ({ type: "pong", version: "1.0.0", protocol: 1 })),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
  };
}

function emptySubscription(): BackendSubscription {
  return {
    [Symbol.asyncIterator]: async function* () {},
    close() {},
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: "claude",
    name: null,
    agent_status: "idle",
    agent_session: null,
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: false,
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

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    pane_id: "hc:t1",
    terminal_id: "hc:t1",
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: false,
    cwd: "/work",
    agent: "claude",
    agent_status: "idle",
    state_labels: {},
    tokens: {},
    revision: 1,
    ...overrides,
  };
}

async function startFakeHcServer(
  handler: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown,
): Promise<{ socketPath: string; calls: Array<{ method: string; params: Record<string, unknown> }> }> {
  const dir = await mkdtemp(join(tmpdir(), "hc-snap-test-"));
  const socketPath = join(dir, "default.sock");
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sockets: Socket[] = [];
  const server: Server = createServer((sock) => {
    sockets.push(sock);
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
        const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        calls.push({ method: req.method, params: req.params ?? {} });
        if (req.method === "hello") {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
          continue;
        }
        void Promise.resolve()
          .then(() => handler(req.method, req.params ?? {}))
          .then(
            (result) => {
              if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
            },
            (err: unknown) => {
              const e = err as { kind?: string; message?: string };
              if (!sock.destroyed) {
                sock.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: req.id,
                    error: { code: -32000, message: e.message ?? String(err), data: { kind: e.kind ?? "hc_error" } },
                  }) + "\n",
                );
              }
            },
          );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { socketPath, calls };
}

describe("TmuxClient snapshot TTL cache, single-flight coalescing, and cached process_info (#17-3)", () => {
  it("caches snapshotState within default 1–1.5s TTL, re-fetches after expiry, and coalesces concurrent callers", async () => {
    expect(DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS).toBeGreaterThanOrEqual(1000);
    expect(DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS).toBeLessThanOrEqual(1500);

    let clock = 10_000;
    let listPanesCalls = 0;
    let inspectCalls = 0;
    let gate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();
    let title = "claude-v1";

    const client = createTmuxClient({
      now: () => clock,
      hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks"), home: tmpdir(), env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}main${SEP}1${SEP}2\n`, stderr: "" };
        if (args[0] === "list-panes") {
          listPanesCalls++;
          if (gate) await gate.promise;
          return {
            stdout: [
              [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `claude`, title].join(SEP),
              [`%2`, `$0`, `dev`, `@0`, `main`, `1`, `0`, `/repo`, `200`, `/dev/pts/2`, `zsh`, `shell`].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed): Promise<PaneProcessInfo> => {
        inspectCalls++;
        return seed.paneId === "tmux:%1"
          ? {
              pane_id: seed.paneId,
              shell_pid: 100,
              foreground_process_group_id: 101,
              tty: seed.paneTty,
              foreground_processes: [{ pid: 101, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
            }
          : {
              pane_id: seed.paneId,
              shell_pid: 200,
              foreground_process_group_id: 200,
              tty: seed.paneTty,
              foreground_processes: [{ pid: 200, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
            };
      },
    });

    // 4 concurrent list calls + 1 caller that aborts while in-flight -> single list-panes, sibling callers succeed.
    const abortCtrl = new AbortController();
    const pWs = client.listWorkspaces();
    const pTabs = client.listTabs();
    const pPanes = client.listPanes();
    const pAgents = client.agentList();
    const pAborted = client.listPanes({ signal: abortCtrl.signal });

    abortCtrl.abort();
    await expect(pAborted).rejects.toMatchObject({ code: "aborted" });

    gate.resolve();
    gate = null;
    const [ws, tabs, panes, agents] = await Promise.all([pWs, pTabs, pPanes, pAgents]);

    expect(listPanesCalls).toBe(1);
    expect(inspectCalls).toBe(2); // once per pane in the single snapshot
    expect(ws.workspaces).toHaveLength(1);
    expect(tabs.tabs).toHaveLength(1);
    expect(panes.panes).toHaveLength(2);
    expect(agents.agents).toHaveLength(1);
    expect(agents.agents[0]?.title).toBe("claude-v1");

    // pane.process_info({ cached: true }) serves directly from cached snapshot (0 extra list-panes / inspectProcess).
    const cachedProc1 = await client.paneProcessInfo("tmux:%1", {}, true);
    const cachedProc2 = await client.paneProcessInfo("tmux:%2", {}, true);
    expect(cachedProc1.process_info).toMatchObject({ pane_id: "tmux:%1", foreground_process_group_id: 101, tty: "/dev/pts/1" });
    expect(cachedProc2.process_info).toMatchObject({ pane_id: "tmux:%2", foreground_process_group_id: 200, tty: "/dev/pts/2" });
    expect(listPanesCalls).toBe(1);
    expect(inspectCalls).toBe(2);

    // Live pane.process_info (default cached=false) ALWAYS queries tmux live.
    const liveProc = await client.paneProcessInfo("tmux:%1");
    expect(liveProc.process_info.foreground_process_group_id).toBe(101);
    expect(listPanesCalls).toBe(2);
    expect(inspectCalls).toBe(3);

    // Still within TTL: agentList() hits cache and keeps v1.
    title = "claude-v2";
    clock += DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS - 1;
    expect((await client.agentList()).agents[0]?.title).toBe("claude-v1");
    expect(listPanesCalls).toBe(2);

    // Targeted validation agentList(opts, terminalId) bypasses cache and reads live immediately.
    expect((await client.agentList({}, "tmux:%1")).agents[0]?.title).toBe("claude-v2");
    expect(listPanesCalls).toBe(3);

    // After TTL expiry: normal agentList() refreshes cleanly.
    title = "claude-v3";
    clock += DEFAULT_TMUX_SNAPSHOT_CACHE_TTL_MS;
    expect((await client.agentList()).agents[0]?.title).toBe("claude-v3");
    expect(listPanesCalls).toBe(4);
  });

  it("does not cache snapshot errors and retries cleanly on the next call", async () => {
    const clock = 50_000;
    let shouldFail = true;
    let listPanesCalls = 0;
    let gate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();

    const client = createTmuxClient({
      now: () => clock,
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          listPanesCalls++;
          if (gate) await gate.promise;
          if (shouldFail) throw new Error("tmux transient IPC failure");
          return {
            stdout: [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `zsh`, `shell`].join(SEP) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 100,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
      }),
    });

    const p1 = client.listPanes();
    const p2 = client.agentList();
    gate.resolve();
    gate = null;
    await expect(p1).rejects.toThrow(/transient IPC failure/);
    await expect(p2).rejects.toThrow(/transient IPC failure/);
    expect(listPanesCalls).toBe(1);

    // Immediately retry (same timestamp): must NOT return cached error.
    shouldFail = false;
    const recovered = await client.listPanes();
    expect(recovered.panes).toHaveLength(1);
    expect(listPanesCalls).toBe(2);
  });

  it("never caches a snapshot that was in flight when a mutation invalidated the cache", async () => {
    let listPanesCalls = 0;
    let title = "before";
    let gate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();

    const client = createTmuxClient({
      now: () => 1_000,
      hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks"), home: tmpdir(), env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          listPanesCalls++;
          const snapshotTitle = title;
          if (gate) await gate.promise;
          return {
            stdout: [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `zsh`, snapshotTitle].join(SEP) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 100,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
      }),
    });

    const stale = client.listPanes();
    title = "after";
    await client.paneSendKeys("tmux:%1", ["Enter"]);
    gate.resolve();
    gate = null;
    // The caller that joined before the mutation still gets its (pre-mutation) answer...
    expect((await stale).panes[0]?.label).toBe("before");
    // ...but it was not stored: the next read (same clock, well within TTL) captures again.
    expect((await client.listPanes()).panes[0]?.label).toBe("after");
    expect(listPanesCalls).toBe(2);
  });

  it("coalesces cold concurrent pane.process_info({ cached: true }) calls into one list-panes", async () => {
    let listPanesCalls = 0;
    const gate = Promise.withResolvers<void>();

    const client = createTmuxClient({
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          listPanesCalls++;
          await gate.promise;
          return {
            stdout: [
              [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `zsh`, `s1`].join(SEP),
              [`%2`, `$0`, `dev`, `@0`, `main`, `1`, `0`, `/repo`, `200`, `/dev/pts/2`, `zsh`, `s2`].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: seed.panePid,
        foreground_process_group_id: seed.panePid,
        tty: seed.paneTty,
        foreground_processes: [{ pid: seed.panePid, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
      }),
    });

    const p1 = client.paneProcessInfo("tmux:%1", {}, true);
    const p2 = client.paneProcessInfo("tmux:%2", {}, true);
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(listPanesCalls).toBe(1);
    expect(r1.process_info.tty).toBe("/dev/pts/1");
    expect(r2.process_info.tty).toBe("/dev/pts/2");
    await expect(client.paneProcessInfo("tmux:%999", {}, true)).rejects.toBeInstanceOf(BackendError);
  });
});

describe("HerdrCoreClient snapshot TTL cache, single-flight, cached process_info, host isolation, and Linux tty retention (#17-3, #22)", () => {
  it("coalesces concurrent overview calls into 1 terminal.list + 1 doc.get, serves cached process_info with 0 terminal.get, and preserves host dimension", async () => {
    expect(DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS).toBeGreaterThanOrEqual(1000);
    expect(DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS).toBeLessThanOrEqual(1500);

    let clock = 100_000;
    let gate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();
    let title = "Claude v1";
    const terminals = () => [
      {
        address: "t1",
        pid: 500,
        cwd: "/work",
        state: "live",
        turn: 2,
        title,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: { app: "claude-code", state: "idle" },
        foreground: { pid: 501, name: "claude", argv: ["claude"], cwd: "/work" },
      },
      {
        address: "box/t1",
        pid: 500, // Same PID on remote host!
        cwd: "/remote",
        state: "live",
        turn: 2,
        title: "Remote Claude",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: { app: "claude-code", state: "idle" },
        foreground: { pid: 501, name: "claude", argv: ["claude"], cwd: "/remote" },
      },
    ];

    const { socketPath, calls } = await startFakeHcServer(async (method, params) => {
      if (method === "doc.get") {
        return { value: { spaces: [{ id: "sp1", name: "Main", tabs: [{ id: "tb1", name: "Agents" }] }] } };
      }
      if (method === "terminal.list") {
        if (gate) await gate.promise;
        return { terminals: terminals() };
      }
      if (method === "terminal.get") {
        const match = terminals().find((t) => t.address === params.terminal);
        if (!match) throw { kind: "not_found", message: "not found" };
        return match;
      }
      if (method === "terminal.keys") return { status: "idle", turn: 3 };
      throw { kind: "unknown_method", message: method };
    });

    const resolveTty = vi.fn(async (_pid: number) => "/dev/pts/11");
    const client = createHerdrCoreClient({
      socketPath,
      now: () => clock,
      resolveTty,
      home: tmpdir(),
      env: {},
    });

    const pWs = client.listWorkspaces();
    const pTabs = client.listTabs();
    const pPanes = client.listPanes();
    const pAgents = client.agentList();
    gate.resolve();
    gate = null;
    await Promise.all([pWs, pTabs, pPanes, pAgents]);

    expect(calls.filter((c) => c.method === "terminal.list")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "doc.get")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "terminal.get")).toHaveLength(0);

    // Cached process_info for local + remote panes: ZERO terminal.get calls, remote skips resolveTty.
    const localCached = await client.paneProcessInfo("hc:t1", {}, true);
    const localCachedAgain = await client.paneProcessInfo("hc:t1", {}, true);
    const remoteCached = await client.paneProcessInfo("hc:box/t1", {}, true);

    expect(calls.filter((c) => c.method === "terminal.get")).toHaveLength(0);
    expect(localCached.process_info).toMatchObject({ pane_id: "hc:t1", foreground_process_group_id: 501, tty: "/dev/pts/11" });
    expect(localCachedAgain.process_info).toEqual(localCached.process_info);
    expect(remoteCached.process_info).toMatchObject({ pane_id: "hc:box/t1", foreground_process_group_id: 501, tty: null });
    // resolveTty called only ONCE for local hc:t1 (second cached call hit processByPaneId; remote never called it).
    expect(resolveTty).toHaveBeenCalledTimes(1);

    // Live process_info (cached=false) calls terminal.get.
    const localLive = await client.paneProcessInfo("hc:t1");
    expect(localLive.process_info.tty).toBe("/dev/pts/11");
    expect(calls.filter((c) => c.method === "terminal.get")).toHaveLength(1);

    // Within TTL: agentList() returns cached title.
    title = "Claude v2";
    clock += DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS - 1;
    expect((await client.agentList()).agents.find((a) => a.pane_id === "hc:t1")?.title).toBe("Claude v1");
    expect(calls.filter((c) => c.method === "terminal.list")).toHaveLength(1);

    // Targeted validation agentList(opts, terminalId) bypasses cache via terminal.get (0 extra terminal.list).
    expect((await client.agentList({}, "hc:t1")).agents.find((a) => a.pane_id === "hc:t1")?.title).toBe("Claude v2");
    expect(calls.filter((c) => c.method === "terminal.list")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "terminal.get")).toHaveLength(2);

    // Mutation invalidates cache immediately even within TTL.
    title = "Claude v3";
    await client.paneSendKeys("hc:t1", ["enter"]);
    expect((await client.agentList()).agents.find((a) => a.pane_id === "hc:t1")?.title).toBe("Claude v3");
    expect(calls.filter((c) => c.method === "terminal.list")).toHaveLength(2);

    // Expiry triggers fresh snapshot.
    title = "Claude v4";
    clock += DEFAULT_HC_SNAPSHOT_CACHE_TTL_MS;
    expect((await client.agentList()).agents.find((a) => a.pane_id === "hc:t1")?.title).toBe("Claude v4");
    expect(calls.filter((c) => c.method === "terminal.list")).toHaveLength(3);
  });

  it("does not cache herdr-core snapshot failures and retries cleanly", async () => {
    let shouldFail = true;
    const { socketPath, calls } = await startFakeHcServer(async (method) => {
      if (method === "terminal.list") {
        if (shouldFail) throw { kind: "hc_error", message: "daemon busy" };
        return { terminals: [] };
      }
      return {};
    });

    const client = createHerdrCoreClient({ socketPath, home: tmpdir(), env: {} });
    await expect(Promise.all([client.listPanes(), client.agentList()])).rejects.toThrow(/daemon busy/);
    expect(calls.filter((c) => c.method === "terminal.list")).toHaveLength(1);

    shouldFail = false;
    expect((await client.listPanes()).panes).toEqual([]);
    expect(calls.filter((c) => c.method === "terminal.list")).toHaveLength(2);
  });

  it("retains the last resolved Linux TTY when readlink transiently fails for the same (address, pid), and resets on PID change", async () => {
    let currentPid = 700;
    let ttyResult: string | null = "/dev/pts/4";

    const { socketPath } = await startFakeHcServer(async (method) => {
      if (method === "terminal.get") {
        return {
          address: "t1",
          pid: currentPid,
          cwd: "/work",
          state: "live",
          foreground: { pid: currentPid + 1, name: "claude", argv: ["claude"], cwd: "/work" },
        };
      }
      return {};
    });

    const client = createHerdrCoreClient({
      socketPath,
      resolveTty: async () => ttyResult,
      home: tmpdir(),
      env: {},
    });

    // 1. Initial resolve succeeds.
    expect((await client.paneProcessInfo("hc:t1")).process_info.tty).toBe("/dev/pts/4");

    // 2. Transient readlink failure (null) for same pid -> retains "/dev/pts/4".
    ttyResult = null;
    expect((await client.paneProcessInfo("hc:t1")).process_info.tty).toBe("/dev/pts/4");

    // 3. Terminal restarted with a new shell PID and readlink fails -> does NOT return stale PID's tty.
    currentPid = 900;
    expect((await client.paneProcessInfo("hc:t1")).process_info.tty).toBeNull();
  });
});

describe("End-to-end mux.overview request & spawn budget (#17-3)", () => {
  it("runs at most 1 pane.list, <= 1 tmux list-panes, <= 1 herdr-core terminal.list, and 0 terminal.get in one overview", async () => {
    let tmuxListPanesCalls = 0;
    let tmuxInspectCalls = 0;

    const tmuxClient = createTmuxClient({
      hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks"), home: tmpdir(), env: {} },
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-windows") return { stdout: `@0${SEP}$0${SEP}0${SEP}main${SEP}1${SEP}2\n`, stderr: "" };
        if (args[0] === "list-panes") {
          tmuxListPanesCalls++;
          return {
            stdout: [
              [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `claude`, `claude`].join(SEP),
              [`%2`, `$0`, `dev`, `@0`, `main`, `1`, `0`, `/repo`, `200`, `/dev/pts/2`, `zsh`, `shell`].join(SEP),
            ].join("\n") + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        tmuxInspectCalls++;
        return seed.paneId === "tmux:%1"
          ? {
              pane_id: seed.paneId,
              shell_pid: 100,
              foreground_process_group_id: 101,
              tty: seed.paneTty,
              foreground_processes: [{ pid: 101, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/repo" }],
            }
          : {
              pane_id: seed.paneId,
              shell_pid: 200,
              foreground_process_group_id: 200,
              tty: seed.paneTty,
              foreground_processes: [{ pid: 200, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
            };
      },
    });

    const { socketPath, calls: hcCalls } = await startFakeHcServer(async (method) => {
      if (method === "server.status") return { version: "0.1.23", live: 2 };
      if (method === "doc.get") return { value: { spaces: [{ id: "sp1", name: "HC", tabs: [{ id: "tb1", name: "Main" }] }] } };
      if (method === "terminal.list") {
        return {
          terminals: [
            {
              address: "t1",
              pid: 300,
              cwd: "/repo",
              state: "live",
              turn: 1,
              title: "codex",
              labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
              status: { app: "codex", state: "idle" },
              foreground: { pid: 301, name: "codex", argv: ["codex"], cwd: "/repo" },
            },
            {
              address: "t2",
              pid: 400,
              cwd: "/repo",
              state: "live",
              turn: 0,
              title: "bash",
              labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
              status: null,
              foreground: { pid: 400, name: "bash", argv: ["-bash"], cwd: "/repo" },
            },
          ],
        };
      }
      throw { kind: "unexpected", message: method };
    });

    const hcClient = createHerdrCoreClient({
      socketPath,
      resolveTty: async (pid) => `/dev/pts/${pid}`,
      home: tmpdir(),
      env: {},
    });

    // Spy on pane.list calls reaching tmuxClient.request to prove no duplicate pane.list RPC occurs.
    const tmuxPaneListSpy = vi.fn();
    const origTmuxReq = tmuxClient.request.bind(tmuxClient);
    tmuxClient.request = (method, params, options) => {
      if (method === "pane.list") tmuxPaneListSpy();
      return origTmuxReq(method, params, options);
    };

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
        harnesses,
        herdrCoreClient: hcClient,
        tmuxClient,
        findHerdrCore: async () => "/usr/bin/herdr-core",
        findTmux: async () => "/usr/bin/tmux",
        paseoUsageGuard: async () => ({ configPath: "/tmp/c.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
      } satisfies ManagementDeps,
    );
    cleanups.push(stop);

    const overview = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(overview.connection.status).toBe("connected");
    // Both backends' agent panes AND plain shell panes are present in overview.
    const allIds = overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents.map((a) => a.terminalId)));
    expect(allIds).toEqual(["hc:t1", "hc:t2", "tmux:%1", "tmux:%2"]);

    // Strict Issue #17-3 assertions:
    expect(tmuxPaneListSpy).toHaveBeenCalledTimes(1); // No duplicate pane.list from targets.ts
    expect(tmuxListPanesCalls).toBeLessThanOrEqual(1);
    expect(tmuxInspectCalls).toBe(2); // Exactly once per tmux pane (no extra inspectProcess from dedup or readPrograms)
    expect(hcCalls.filter((c) => c.method === "terminal.list")).toHaveLength(1);
    expect(hcCalls.filter((c) => c.method === "doc.get")).toHaveLength(1);
    expect(hcCalls.filter((c) => c.method === "terminal.get")).toHaveLength(0);
  });
});

describe("Issue #22 Defect 1: TTY dedup rule and null-safe TTY validation comparison", () => {
  it("retains rex item during targeted agent.list when herdr-core reports same PID with tty: null", async () => {
    const hcAgent = makeAgent({ terminal_id: "hc:t1", pane_id: "hc:t1", agent: "claude" });
    const rexAgent = makeAgent({
      terminal_id: "rex:block:b-1",
      pane_id: "rex:block:b-1",
      workspace_id: "rex:session:s-1",
      tab_id: "rex:window:w-1",
      agent: "claude",
    });

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method) => {
          if (method === "agent.list") return { type: "agent_list", agents: [hcAgent] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: { pane_id: "hc:t1", shell_pid: 100, foreground_process_group_id: 200, tty: null, foreground_processes: [] },
            };
          }
          throw new Error(`unexpected hc ${method}`);
        },
      }),
      rex: mockBackend({
        request: async (method) => {
          if (method === "agent.list") return { type: "agent_list", agents: [rexAgent] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: { pane_id: "rex:block:b-1", shell_pid: 100, foreground_process_group_id: 200, tty: "/dev/pts/3", foreground_processes: [] },
            };
          }
          throw new Error(`unexpected rex ${method}`);
        },
      }),
    });

    const targeted = await listPaneTargets((m, p, o) => composite.request(m, p, o), { terminalId: "rex:block:b-1" });
    expect(targeted.map((a) => a.terminal_id)).toContain("rex:block:b-1");
  });

  it("only deduplicates across backends when host, pid, AND both non-null ttys match", async () => {
    const hcPanes = [
      makePane({ pane_id: "hc:t-match", terminal_id: "hc:t-match" }),
      makePane({ pane_id: "hc:t-null-tty", terminal_id: "hc:t-null-tty" }),
      makePane({ pane_id: "hc:t-diff-tty", terminal_id: "hc:t-diff-tty" }),
    ];
    const tmuxPanes = [
      makePane({ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" }),
      makePane({ pane_id: "tmux:%2", terminal_id: "tmux:%2", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" }),
      makePane({ pane_id: "tmux:%3", terminal_id: "tmux:%3", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" }),
    ];
    const hcProc: Record<string, { pid: number; tty: string | null }> = {
      "hc:t-match": { pid: 101, tty: "/dev/pts/1" },
      "hc:t-null-tty": { pid: 202, tty: null },
      "hc:t-diff-tty": { pid: 303, tty: "/dev/pts/3" },
    };
    const tmuxProc: Record<string, { pid: number; tty: string | null }> = {
      "tmux:%1": { pid: 101, tty: "/dev/pts/1" }, // exact match -> deduplicated
      "tmux:%2": { pid: 202, tty: "/dev/pts/2" }, // hc tty is null -> NOT deduplicated
      "tmux:%3": { pid: 303, tty: "/dev/pts/9" }, // different tty -> NOT deduplicated
    };

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method, params) => {
          if (method === "pane.list") return { type: "pane_list", panes: hcPanes };
          if (method === "pane.process_info") {
            const paneId = String(params?.pane_id);
            const info = hcProc[paneId]!;
            return { type: "pane_process_info", process_info: { pane_id: paneId, foreground_process_group_id: info.pid, tty: info.tty, foreground_processes: [] } };
          }
          throw new Error(`unexpected hc ${method}`);
        },
      }),
      tmux: mockBackend({
        request: async (method, params) => {
          if (method === "pane.list") return { type: "pane_list", panes: tmuxPanes };
          if (method === "pane.process_info") {
            const paneId = String(params?.pane_id);
            const info = tmuxProc[paneId]!;
            return { type: "pane_process_info", process_info: { pane_id: paneId, foreground_process_group_id: info.pid, tty: info.tty, foreground_processes: [] } };
          }
          throw new Error(`unexpected tmux ${method}`);
        },
      }),
    });

    const result = (await composite.request("pane.list")) as { panes: PaneInfo[] };
    expect(result.panes.map((p) => p.pane_id)).toEqual([
      "hc:t-match",
      "hc:t-null-tty",
      "hc:t-diff-tty",
      "tmux:%2",
      "tmux:%3",
    ]);
  });

  it("MuxHarnessSession.validateAgent treats null tty on either side as unknown (no false freeze), while freezing on distinct non-null tty", async () => {
    const adapter = makeFakeAdapter(new FakeTranscript(), { nativeKinds: ["fake"] });
    const liveAgent = makeAgent({
      terminal_id: "hc:t1",
      pane_id: "hc:t1",
      agent: "fake",
      agent_session: { source: "hc:fake", agent: "fake", kind: "id", value: "ref-1" },
    });

    let reportedTty: string | null = null;
    const session = new MuxHarnessSession(
      "s-tty-null",
      {
        harness: adapter.id,
        terminalId: "hc:t1",
        agentName: null,
        sessionRef: { kind: "id", value: "ref-1" },
        cwd: "/work",
        submittedMessages: {},
        occupant: { pid: 100, tty: "/dev/pts/4", instanceId: "fake-instance" },
      },
      {
        adapter,
        listAgents: async () => [liveAgent],
        request: mockBackendRequest(async (method) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:t1",
                foreground_process_group_id: 100,
                tty: reportedTty,
                foreground_processes: [{ pid: 100, name: "fake" }],
              },
            };
          }
          return { type: "ok" };
        }),
        subscribe: async () => emptySubscription(),
        emit: () => {},
      },
    );
    cleanups.push(() => session.close());

    // 1. Previous tty "/dev/pts/4", next tty null -> stays active and retains "/dev/pts/4".
    reportedTty = null;
    expect(await session.validateAgent()).not.toBeNull();
    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.occupant?.tty).toBe("/dev/pts/4");

    // 2. Previous tty null, next tty "/dev/pts/5" -> stays active and adopts "/dev/pts/5".
    session.state.binding.occupant = { pid: 100, tty: null, instanceId: "fake-instance" };
    reportedTty = "/dev/pts/5";
    expect(await session.validateAgent()).not.toBeNull();
    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.occupant?.tty).toBe("/dev/pts/5");

    // 3. Previous tty "/dev/pts/5", next tty "/dev/pts/9" -> genuine tty change freezes session.
    reportedTty = "/dev/pts/9";
    expect(await session.validateAgent()).toBeNull();
    expect(session.state.outcome).toBe("readonly");
  });

  it("overview occupant check treats null tty on either side as unknown rather than replaced", async () => {
    const paneAdapter = makeFakeAdapter(undefined, { id: "panefake", nativeKinds: ["panefake"], binding: "pane" });
    let reportedTty: string | null = null;
    const hcBackend = mockBackend({
      ping: async () => ({ type: "pong", version: "0.1.23", protocol: 1, capabilities: { herdrCoreVersion: "0.1.23", terminals: 1 } }),
      request: async (method) => {
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "hc:ws:default", number: 1, label: "w", focused: true, agent_status: "idle" }] };
        if (method === "tab.list") return { type: "tab_list", tabs: [{ tab_id: "hc:tab:default:main", workspace_id: "hc:ws:default", number: 1, label: "t", focused: true, agent_status: "idle" }] };
        if (method === "pane.list") return { type: "pane_list", panes: [makePane({ agent: "panefake" })] };
        if (method === "agent.list") return { type: "agent_list", agents: [makeAgent({ agent: "panefake" })] };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "hc:t1", foreground_process_group_id: 41, tty: reportedTty, foreground_processes: [{ pid: 41, name: "panefake" }] },
          };
        }
        throw new Error(`unexpected ${method}`);
      },
    });

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "herdr-core" }),
        harnesses: [paneAdapter],
        resolver: createResolver([paneAdapter]),
        herdrCoreClient: hcBackend,
        paseoUsageGuard: async () => ({ configPath: "/tmp/c.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
      } satisfies ManagementDeps,
    );
    cleanups.push(stop);

    const chat = {
      id: "chat-pane-1",
      provider: "mux-panefake",
      archivedAt: null,
      title: "chat-pane-1",
      cwd: "/work",
      status: "idle",
      updatedAt: "2026-10-13T10:00:00Z",
      lastUserMessageAt: null,
      persistence: {
        provider: "mux-panefake",
        sessionId: "x",
        metadata: {
          pluginProviderPersistence: persistenceOf({
            harness: "panefake",
            terminalId: "hc:t1",
            agentName: null,
            sessionRef: null,
            cwd: "/work",
            submittedMessages: {},
            occupant: { pid: 41, tty: "/dev/pts/1", instanceId: "fake-instance" },
          }),
        },
      },
    };
    const paseo = { agents: { list: async () => ({ entries: [{ agent: chat }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };

    // Null tty reported -> chat stays linked.
    reportedTty = null;
    const ov1 = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo }));
    expect(ov1.workspaces[0]!.tabs[0]!.agents[0]!.paseoAgentId).toBe("chat-pane-1");

    // Different non-null tty reported -> chat unlinked as replaced.
    reportedTty = "/dev/pts/9";
    const ov2 = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo }));
    expect(ov2.workspaces[0]!.tabs[0]!.agents[0]!.paseoAgentId).toBeNull();
  });
});

describe("Snapshot cache store ordering and clock steps in every backend (#109 follow-up)", () => {
  async function waitUntil(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 2));
    expect(cond()).toBe(true);
  }

  /** A gate per call while `gated` is set, so a test can finish concurrent fetches in any order. */
  function gateQueue() {
    const gates: Array<PromiseWithResolvers<void>> = [];
    const state = { gated: true };
    return {
      gates,
      state,
      async pass(): Promise<void> {
        if (!state.gated) return;
        const gate = Promise.withResolvers<void>();
        gates.push(gate);
        await gate.promise;
      },
    };
  }

  function tmuxClient(now: () => number, title: () => string, pass: () => Promise<void>) {
    const counts = { listPanes: 0 };
    const client = createTmuxClient({
      now,
      hookStore: { stateDir: join(tmpdir(), "nonexistent-tmux-hooks"), home: tmpdir(), env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          counts.listPanes++;
          const snapshotTitle = title();
          await pass();
          return {
            stdout: [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/repo`, `100`, `/dev/pts/1`, `zsh`, snapshotTitle].join(SEP) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 100,
        tty: seed.paneTty,
        foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/repo" }],
      }),
    });
    return { client, counts };
  }

  async function herdrCoreClient(now: () => number, title: () => string, pass: () => Promise<void>) {
    const { socketPath, calls } = await startFakeHcServer(async (method) => {
      if (method === "terminal.list") {
        const snapshotTitle = title();
        await pass();
        return {
          terminals: [
            {
              address: "t1",
              pid: 500,
              cwd: "/work",
              state: "live",
              turn: 2,
              title: snapshotTitle,
              labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
              status: { app: "claude-code", state: "idle" },
              foreground: { pid: 501, name: "claude", argv: ["claude"], cwd: "/work" },
            },
          ],
        };
      }
      return {};
    });
    const client = createHerdrCoreClient({ socketPath, now, resolveTty: async () => "/dev/pts/11", home: tmpdir(), env: {} });
    const terminalLists = () => calls.filter((c) => c.method === "terminal.list").length;
    const agentTitle = async () => (await client.agentList()).agents.find((a) => a.pane_id === "hc:t1")?.title;
    return { client, terminalLists, agentTitle };
  }

  function rexClient(label: () => string, pass: () => Promise<void>, includeRemoteHosts: boolean) {
    const counts = { ls: 0, hosts: 0 };
    const client = createRexClient({
      home: tmpdir(),
      env: {},
      includeRemoteHosts,
      localCacheTtlMs: 5_000,
      remoteCacheTtlMs: 5_000,
      hostListCacheTtlMs: 5_000,
      execRex: async (args) => {
        const command = args.filter((a) => !a.startsWith("--autostart"));
        if (command[0] === "hosts") {
          counts.hosts++;
          return { stdout: JSON.stringify({ hosts: [] }), stderr: "" };
        }
        if (command[0] === "ls") {
          counts.ls++;
          const snapshotLabel = label();
          await pass();
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-loc", label: snapshotLabel }] }), stderr: "" };
        }
        if (command[0] === "window") return { stdout: JSON.stringify({ windows: [] }), stderr: "" };
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => client.dispose());
    const workspaceLabel = async () => (await client.listWorkspaces()).workspaces[0]?.label;
    return { client, counts, workspaceLabel };
  }

  it("tmux: an older shared capture that finishes after a newer forced capture does not overwrite it", async () => {
    const q = gateQueue();
    let title = "v1";
    const { client, counts } = tmuxClient(() => 1_000, () => title, q.pass);

    const older = client.listPanes(); // shared fetch
    await waitUntil(() => q.gates.length === 1);
    title = "v2";
    const newer = client.agentList({}, "tmux:%1"); // forced (bypass) fetch, started later
    await waitUntil(() => q.gates.length === 2);
    q.gates[1]!.resolve();
    await newer;
    q.gates[0]!.resolve();
    expect((await older).panes[0]?.label).toBe("v1"); // its own caller still gets its answer

    q.state.gated = false;
    title = "v3";
    expect((await client.listPanes()).panes[0]?.label).toBe("v2");
    expect(counts.listPanes).toBe(2);
  });

  it("herdr-core: an older shared snapshot that finishes after a newer forced one does not overwrite it", async () => {
    const q = gateQueue();
    let title = "Claude v1";
    const { client, terminalLists, agentTitle } = await herdrCoreClient(() => 100_000, () => title, q.pass);

    const older = client.agentList(); // shared fetch
    await waitUntil(() => q.gates.length === 1);
    title = "Claude v2";
    const newer = client.agentList({}, "hc:t1"); // forced (bypass) fetch, started later
    await waitUntil(() => q.gates.length === 2);
    q.gates[1]!.resolve();
    await newer;
    q.gates[0]!.resolve();
    expect((await older).agents[0]?.title).toBe("Claude v1");

    q.state.gated = false;
    title = "Claude v3";
    expect(await agentTitle()).toBe("Claude v2");
    expect(terminalLists()).toBe(2);
  });

  it("rex local: an older shared fetch that finishes after a newer live (start) fetch does not overwrite it", async () => {
    const q = gateQueue();
    let label = "v1";
    const { client, counts, workspaceLabel } = rexClient(() => label, q.pass, false);
    const snapshots = (client as unknown as { snapshots: { fetchLocalSnapshotLive(o: object): Promise<unknown> } }).snapshots;

    const older = client.listWorkspaces(); // shared fetch
    await waitUntil(() => q.gates.length === 1);
    label = "v2";
    const newer = snapshots.fetchLocalSnapshotLive({}); // the observer's live fetch, started later
    await waitUntil(() => q.gates.length === 2);
    q.gates[1]!.resolve();
    await newer;
    q.gates[0]!.resolve();
    expect((await older).workspaces[0]?.label).toBe("v1");

    q.state.gated = false;
    label = "v3";
    expect(await workspaceLabel()).toBe("v2");
    expect(counts.ls).toBe(2);
  });

  it("tmux: a backward clock step makes the snapshot stale instead of fresh until the clock catches up", async () => {
    let clock = 10_000;
    let title = "v1";
    const { client, counts } = tmuxClient(() => clock, () => title, async () => {});
    expect((await client.listPanes()).panes[0]?.label).toBe("v1");
    expect((await client.listPanes()).panes[0]?.label).toBe("v1");
    expect(counts.listPanes).toBe(1);

    title = "v2";
    clock -= 3_600_000;
    expect((await client.listPanes()).panes[0]?.label).toBe("v2");
    expect(counts.listPanes).toBe(2);
    // Stamped in the new clock frame, so it is cached normally again.
    expect((await client.listPanes()).panes[0]?.label).toBe("v2");
    expect(counts.listPanes).toBe(2);
  });

  it("herdr-core: a backward clock step makes the snapshot stale instead of fresh until the clock catches up", async () => {
    let clock = 100_000;
    let title = "Claude v1";
    const { terminalLists, agentTitle } = await herdrCoreClient(() => clock, () => title, async () => {});
    expect(await agentTitle()).toBe("Claude v1");
    expect(await agentTitle()).toBe("Claude v1");
    expect(terminalLists()).toBe(1);

    title = "Claude v2";
    clock -= 3_600_000;
    expect(await agentTitle()).toBe("Claude v2");
    expect(terminalLists()).toBe(2);
    expect(await agentTitle()).toBe("Claude v2");
    expect(terminalLists()).toBe(2);
  });

  it("rex: a backward clock step makes the host snapshot and the host list stale (rex used to keep them fresh)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
      let label = "v1";
      const { counts, workspaceLabel } = rexClient(() => label, async () => {}, true);
      expect(await workspaceLabel()).toBe("v1");
      expect(await workspaceLabel()).toBe("v1");
      expect(counts).toEqual({ ls: 1, hosts: 1 });

      label = "v2";
      vi.setSystemTime(new Date("2026-12-10T11:00:00.000Z")); // the wall clock steps back an hour
      expect(await workspaceLabel()).toBe("v2");
      expect(counts).toEqual({ ls: 2, hosts: 2 });
      // Stamped in the new clock frame, so both are cached normally again.
      expect(await workspaceLabel()).toBe("v2");
      expect(counts).toEqual({ ls: 2, hosts: 2 });
    } finally {
      vi.useRealTimers();
    }
  });
});
