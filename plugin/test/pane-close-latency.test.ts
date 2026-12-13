import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { muxPaneCloseRpc, type PaneCloseIdentity } from "../shared/rpc.js";

function createFakeHcServer(handlers: Record<string, (params: Record<string, unknown>) => unknown>) {
  let dir = "";
  let server: Server;
  return {
    async start(): Promise<string> {
      dir = await mkdtemp(join(tmpdir(), "hc-close-lat-"));
      const socketPath = join(dir, "hc.sock");
      server = createServer((sock) => {
        let buf = "";
        sock.on("error", () => {});
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              const req = JSON.parse(line) as { id: number | string; method: string; params?: Record<string, unknown> };
              const params = req.params ?? {};
              if (req.method === "hello") {
                sock.write(
                  `${JSON.stringify({
                    id: req.id,
                    result: { generation: 1, version: "0.1.23", framed: false, features: ["events", "status"] },
                  })}\n`,
                );
              } else {
                const fn = handlers[req.method];
                if (!fn) {
                  sock.write(
                    `${JSON.stringify({
                      id: req.id,
                      error: { code: -32601, message: `unknown method: ${req.method}`, data: { kind: "unknown_method" } },
                    })}\n`,
                  );
                } else {
                  try {
                    const result = fn(params);
                    sock.write(`${JSON.stringify({ id: req.id, result })}\n`);
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    const kind = (err as { kind?: string })?.kind ?? "hc_error";
                    sock.write(`${JSON.stringify({ id: req.id, error: { code: -32000, message: msg, data: { kind } } })}\n`);
                  }
                }
              }
            }
            nl = buf.indexOf("\n");
          }
        });
      });
      await new Promise<void>((res, rej) => {
        server.once("error", rej);
        server.listen(socketPath, () => res());
      });
      return socketPath;
    },
    async close(): Promise<void> {
      if (server) await new Promise<void>((res) => server.close(() => res()));
      if (dir) await rm(dir, { recursive: true, force: true });
    },
  };
}

const SEP = TMUX_FIELD_SEP;

function makeEmptyPaseo() {
  return {
    agents: {
      list: async () => ({
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      }),
      ref: () => ({ archive: async () => undefined }),
    },
  };
}

describe("mux.pane.close targeted single-pane verification & latency (#301)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function registerAsyncCloseHandler(
    mode: "rex" | "herdr-core" | "tmux",
    client: Parameters<typeof registerManagementRpcs>[1]["rexClient"],
    extra: Partial<Parameters<typeof registerManagementRpcs>[1]> = {},
  ) {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: mode }),
        harnesses: [claudeAdapter, codexAdapter, piAdapter],
        ...(mode === "rex" ? { rexClient: client } : {}),
        ...(mode === "herdr-core" ? { herdrCoreClient: client } : {}),
        ...(mode === "tmux" ? { tmuxClient: client } : {}),
        ...extra,
      },
    );
    cleanups.push(stop);
    return async (input: unknown) =>
      muxPaneCloseRpc.output.parse(await handlers.get(muxPaneCloseRpc.name)!(input, { paseo: makeEmptyPaseo() }));
  }

  it("Rex: mux.pane.close without expected avoids full-host snapshot, remote hosts, pwd, and unrelated blocks, and coalesces ls", async () => {
    const calls: string[][] = [];
    const closedBlocks: string[] = [];
    let readArgvCalls = 0;
    const liveBlocks = new Set(["block:b1", "block:b2", "block:b3", "block:b4", "block:b5", "block:b6"]);

    const rexClient = createRexClient({
      localCacheTtlMs: 1_500,
      includeRemoteHosts: true,
      readProcessInstanceId: async (pid) => `${pid}@rex-start`,
      readProcArgv: async () => {
        readArgvCalls++;
        return ["claude"];
      },
      readProcTty: async () => "/dev/ttys011",
      execRex: async (args) => {
        const cleaned = args.filter((a) => a !== "--autostart=false");
        calls.push(cleaned);
        if (cleaned[0] === "version") return { stdout: JSON.stringify({ version: "1.0.1" }), stderr: "" };
        if (cleaned[0] === "server" && cleaned[1] === "status") {
          return { stdout: JSON.stringify({ rex_version: "1.0.1", sessions: 2, blocks: liveBlocks.size }), stderr: "" };
        }
        if (cleaned[0] === "hosts" && cleaned[1] === "list") {
          return { stdout: JSON.stringify({ hosts: [{ label: "remote-box" }] }), stderr: "" };
        }
        if (cleaned[0] === "ls") {
          return {
            stdout: JSON.stringify({
              sessions: [
                { session_id: "session:s1", label: "work-1" },
                { session_id: "session:s2", label: "work-2" },
              ],
            }),
            stderr: "",
          };
        }
        if (cleaned[0] === "window" && cleaned[1] === "ls") {
          const sid = cleaned[3];
          const ids = sid === "session:s1" ? ["block:b1", "block:b2", "block:b3"] : ["block:b4", "block:b5", "block:b6"];
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: sid === "session:s1" ? "window:w1" : "window:w2",
                  label: "main",
                  active: true,
                  layers: [
                    {
                      blocks: ids
                        .filter((id) => liveBlocks.has(id))
                        .map((id) => ({ block_id: id, creator_name: "com.superlogical.terminal", label: id })),
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (cleaned[0] === "block" && cleaned[1] === "call") {
          const blockId = cleaned[5]!;
          const method = cleaned[6]!;
          if (!liveBlocks.has(blockId)) {
            const err = new Error(`block ${blockId} not found`) as Error & { code?: number };
            err.code = 3;
            throw err;
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                shell_pid: 400,
                foreground: { pid: 500, name: "claude", argv: ["claude"] },
              }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ app: "claude", state: "idle" }), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        if (cleaned[0] === "block" && cleaned[1] === "close") {
          const blockId = cleaned[4]!;
          liveBlocks.delete(blockId);
          closedBlocks.push(blockId);
          return { stdout: "{}", stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => rexClient.dispose());

    // Prime health cache before measuring mux.pane.close itself.
    const callClose = registerAsyncCloseHandler("rex", rexClient, {
      readProcessInstanceId: async (pid) => `${pid}@rex-start`,
    });
    await rexClient.ping();
    calls.length = 0;
    readArgvCalls = 0;

    const res = await callClose({ terminalId: "rex:block:b1", paneId: "rex:block:b1", archiveChat: false });
    expect(res).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(closedBlocks).toEqual(["block:b1"]);

    // Filter out any initial health ping from composite.checkHealth() on first RPC resolution.
    const closeFlow = calls.filter((c) => c[0] !== "version" && !(c[0] === "server" && c[1] === "status"));
    const lsCalls = closeFlow.filter((c) => c[0] === "ls");
    const hostsCalls = closeFlow.filter((c) => c[0] === "hosts");
    const blockCalls = closeFlow.filter((c) => c[0] === "block" && c[1] === "call");
    const unrelatedBlockCalls = blockCalls.filter((c) => c[5] !== "block:b1");
    const nonProcessBlockCalls = blockCalls.filter((c) => c[6] !== "process");

    expect(hostsCalls).toEqual([]);
    expect(lsCalls).toHaveLength(1);
    expect(unrelatedBlockCalls).toEqual([]);
    expect(nonProcessBlockCalls).toEqual([]);
    expect(readArgvCalls).toBe(0);

    // Calling close again on the now-deleted block still queries live (never returns stale cached block).
    const resAfter = await callClose({ terminalId: "rex:block:b1", paneId: "rex:block:b1", archiveChat: false });
    expect(resAfter).toMatchObject({ closed: false, status: "changed" });
    expect(closedBlocks).toEqual(["block:b1"]);
  });

  it("Rex: mux.pane.close with expected (agent and plain shell) avoids full-host scans, coalesces ls, and skips program_status in closePane", async () => {
    const calls: string[][] = [];
    const closedBlocks: string[] = [];
    const blockProcs = new Map<string, { shellPid: number; fgPid: number; fgCmd: string; isAgent: boolean }>([
      ["block:b1", { shellPid: 400, fgPid: 500, fgCmd: "claude", isAgent: true }],
      ["block:b2", { shellPid: 401, fgPid: 401, fgCmd: "zsh", isAgent: false }],
      ["block:b3", { shellPid: 402, fgPid: 502, fgCmd: "claude", isAgent: true }],
      ["block:b4", { shellPid: 403, fgPid: 503, fgCmd: "claude", isAgent: true }],
    ]);

    const readInstanceId = async (pid: number) => `${pid}@rex-start`;
    const rexClient = createRexClient({
      localCacheTtlMs: 1_500,
      includeRemoteHosts: true,
      readProcessInstanceId: readInstanceId,
      readProcArgv: async (pid) => {
        for (const info of blockProcs.values()) {
          if (info.fgPid === pid) return [info.fgCmd];
        }
        return ["zsh"];
      },
      readProcTty: async () => "/dev/ttys012",
      execRex: async (args) => {
        const cleaned = args.filter((a) => a !== "--autostart=false");
        calls.push(cleaned);
        if (cleaned[0] === "version") return { stdout: JSON.stringify({ version: "1.0.1" }), stderr: "" };
        if (cleaned[0] === "server" && cleaned[1] === "status") {
          return { stdout: JSON.stringify({ rex_version: "1.0.1", sessions: 1, blocks: blockProcs.size }), stderr: "" };
        }
        if (cleaned[0] === "hosts" && cleaned[1] === "list") {
          return { stdout: JSON.stringify({ hosts: [{ label: "remote-box" }] }), stderr: "" };
        }
        if (cleaned[0] === "ls") {
          return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s1", label: "work" }] }), stderr: "" };
        }
        if (cleaned[0] === "window" && cleaned[1] === "ls") {
          return {
            stdout: JSON.stringify({
              windows: [
                {
                  window_id: "window:w1",
                  label: "main",
                  active: true,
                  layers: [
                    {
                      blocks: [...blockProcs.keys()].map((id) => ({
                        block_id: id,
                        creator_name: "com.superlogical.terminal",
                        label: id,
                      })),
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (cleaned[0] === "block" && cleaned[1] === "call") {
          const blockId = cleaned[5]!;
          const method = cleaned[6]!;
          const info = blockProcs.get(blockId);
          if (!info) {
            const err = new Error(`block ${blockId} not found`) as Error & { code?: number };
            err.code = 3;
            throw err;
          }
          if (method === "process") {
            return {
              stdout: JSON.stringify({
                shell_pid: info.shellPid,
                foreground: { pid: info.fgPid, name: info.fgCmd, argv: [info.fgCmd] },
              }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: info.fgCmd }), stderr: "" };
          if (method === "program_status") {
            return { stdout: JSON.stringify(info.isAgent ? { app: info.fgCmd, state: "idle" } : {}), stderr: "" };
          }
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        if (cleaned[0] === "block" && cleaned[1] === "close") {
          const blockId = cleaned[4]!;
          blockProcs.delete(blockId);
          closedBlocks.push(blockId);
          return { stdout: "{}", stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => rexClient.dispose());

    const callClose = registerAsyncCloseHandler("rex", rexClient, {
      readProcessInstanceId: readInstanceId,
    });

    // 1. Close agent pane `block:b1` with `expected`.
    const expectedAgent: PaneCloseIdentity = {
      plain: false,
      agentKind: "claude",
      sessionRef: null,
      pid: 500,
      processInstanceId: "500@rex-start",
      shellPid: 400,
      shellInstanceId: "400@rex-start",
    };
    const agentRes = await callClose({
      terminalId: "rex:block:b1",
      paneId: "rex:block:b1",
      archiveChat: false,
      expected: expectedAgent,
    });
    expect(agentRes).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(closedBlocks).toEqual(["block:b1"]);

    const agentFlow = calls.filter((c) => c[0] !== "version" && !(c[0] === "server" && c[1] === "status"));
    expect(agentFlow.filter((c) => c[0] === "hosts")).toEqual([]);
    expect(agentFlow.filter((c) => c[0] === "ls")).toHaveLength(1);
    const agentBlockCalls = agentFlow.filter((c) => c[0] === "block" && c[1] === "call");
    expect(agentBlockCalls.filter((c) => c[5] !== "block:b1")).toEqual([]);
    // Only 1 `program_status` call (from `agent.list` -> `inspectBlock`); `closePane({ expectedPid })` runs `process` only.
    expect(agentBlockCalls.filter((c) => c[6] === "program_status")).toHaveLength(1);

    // 2. Close plain shell pane `block:b2` with `expected`: MUST NOT fall through to `fetchHostSnapshot` on b3/b4!
    calls.length = 0;
    const expectedShell: PaneCloseIdentity = {
      plain: true,
      agentKind: null,
      sessionRef: null,
      isShell: true,
      program: "zsh",
      pid: 401,
      processInstanceId: "401@rex-start",
      shellPid: 401,
      shellInstanceId: "401@rex-start",
    };
    const shellRes = await callClose({
      terminalId: "rex:block:b2",
      paneId: "rex:block:b2",
      archiveChat: false,
      expected: expectedShell,
    });
    expect(shellRes).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(closedBlocks).toEqual(["block:b1", "block:b2"]);

    const shellFlow = calls.filter((c) => c[0] !== "version" && !(c[0] === "server" && c[1] === "status"));
    expect(shellFlow.filter((c) => c[0] === "hosts")).toEqual([]);
    expect(shellFlow.filter((c) => c[0] === "ls")).toHaveLength(1);
    const shellBlockCalls = shellFlow.filter((c) => c[0] === "block" && c[1] === "call");
    expect(shellBlockCalls.filter((c) => c[5] !== "block:b2")).toEqual([]);
    expect(shellBlockCalls.filter((c) => c[6] === "program_status")).toHaveLength(1);
  });

  it("herdr-core sibling: mux.pane.close uses targeted terminal.get without scanning terminal.list or unrelated terminals", async () => {
    let termListCalls = 0;
    const termGetAddrs: string[] = [];
    const killed: string[] = [];
    const ttyProbedPids: number[] = [];

    const liveTerms = new Map<string, Record<string, unknown>>([
      [
        "t1",
        {
          address: "t1",
          pid: 150,
          cwd: "/work",
          state: "running",
          status: "idle",
          turn: 1,
          labels: { "herdr.space": "dev", "herdr.tab": "tab1" },
          foreground: { pid: 150, name: "zsh", argv: ["-zsh"], cwd: "/work" },
        },
      ],
      [
        "t2",
        {
          address: "t2",
          pid: 250,
          cwd: "/other",
          state: "running",
          status: "idle",
          turn: 1,
          labels: { "herdr.space": "dev", "herdr.tab": "tab2" },
          foreground: { pid: 350, name: "claude", argv: ["claude"], cwd: "/other", app: "claude" },
        },
      ],
    ]);

    const server = createFakeHcServer({
      "server.status": () => ({ version: "0.1.23", live: liveTerms.size }),
      "doc.get": () => ({ value: { spaces: [] }, version: 1 }),
      "terminal.list": () => {
        termListCalls++;
        return { terminals: [...liveTerms.values()] };
      },
      "terminal.get": (params) => {
        const addr = String(params.terminal);
        termGetAddrs.push(addr);
        const found = liveTerms.get(addr);
        if (!found) {
          const err = new Error(`terminal not found: ${addr}`) as Error & { kind?: string };
          err.kind = "not_found";
          throw err;
        }
        return found;
      },
      "terminal.kill": (params) => {
        const addr = String(params.terminal);
        killed.push(addr);
        liveTerms.delete(addr);
        return { ok: true };
      },
    });
    const socketPath = await server.start();
    cleanups.push(() => server.close());

    const readInstanceId = async (pid: number) => `${pid}@hc-start`;
    const hcClient = createHerdrCoreClient({
      socketPath,
      snapshotCacheTtlMs: 60_000,
      resolveTty: async (pid) => {
        ttyProbedPids.push(pid);
        return `/dev/ttys00${pid % 10}`;
      },
      readProcessInstanceId: readInstanceId,
    });
    cleanups.push(() => hcClient.dispose());

    const callClose = registerAsyncCloseHandler("herdr-core", hcClient, {
      readProcessInstanceId: readInstanceId,
    });

    const expectedShell: PaneCloseIdentity = {
      plain: true,
      agentKind: null,
      sessionRef: null,
      isShell: true,
      program: "zsh",
      pid: 150,
      processInstanceId: "150@hc-start",
      shellPid: 150,
      shellInstanceId: "150@hc-start",
    };

    const res = await callClose({
      terminalId: "hc:t1",
      paneId: "hc:t1",
      archiveChat: false,
      expected: expectedShell,
    });
    expect(res).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(killed).toEqual(["t1"]);
    expect(termListCalls).toBe(0);
    expect(termGetAddrs.every((addr) => addr === "t1")).toBe(true);
    expect(ttyProbedPids.every((pid) => pid === 150)).toBe(true);

    // Closing an already-gone terminal returns status: "changed" via targeted terminal.get without terminal.list.
    const goneRes = await callClose({
      terminalId: "hc:t1",
      paneId: "hc:t1",
      archiveChat: false,
    });
    expect(goneRes).toMatchObject({ closed: false, status: "changed" });
    expect(termListCalls).toBe(0);
  });

  it("tmux sibling: mux.pane.close avoids capturing or inspecting unrelated agent panes", async () => {
    const capturedPanes: string[] = [];
    const inspectedPaneIds: string[] = [];
    const killed: string[] = [];
    const livePanes = new Set(["%1", "%2", "%3"]);

    const readInstanceId = async (pid: number) => `${pid}@tmux-start`;
    const tmuxClient = createTmuxClient({
      snapshotCacheTtlMs: 60_000,
      readProcessInstanceId: readInstanceId,
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-panes") {
          const rows = [
            livePanes.has("%1") ? [`%1`, `$0`, `dev`, `@0`, `sh`, `0`, `1`, `/work`, `100`, `/dev/pts/1`, `zsh`, `sh`].join(SEP) : null,
            livePanes.has("%2") ? [`%2`, `$0`, `dev`, `@1`, `c1`, `1`, `0`, `/work`, `200`, `/dev/pts/2`, `claude`, `c1`].join(SEP) : null,
            livePanes.has("%3") ? [`%3`, `$0`, `dev`, `@2`, `c2`, `2`, `0`, `/work`, `300`, `/dev/pts/3`, `claude`, `c2`].join(SEP) : null,
          ].filter(Boolean);
          return { stdout: `${rows.join("\n")}\n`, stderr: "" };
        }
        if (args[0] === "capture-pane") {
          const targetIdx = args.indexOf("-t");
          if (targetIdx >= 0 && args[targetIdx + 1]) capturedPanes.push(args[targetIdx + 1]!);
          return { stdout: "Ready\n", stderr: "" };
        }
        if (args[0] === "kill-pane") {
          const id = args[2]!;
          livePanes.delete(id);
          killed.push(id);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => {
        inspectedPaneIds.push(seed.paneId);
        if (seed.paneId === "tmux:%1") {
          return {
            pane_id: seed.paneId,
            shell_pid: 100,
            foreground_process_group_id: 100,
            tty: "/dev/pts/1",
            foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
          };
        }
        return {
          pane_id: seed.paneId,
          shell_pid: seed.panePid,
          foreground_process_group_id: seed.panePid + 10,
          tty: seed.paneTty,
          foreground_processes: [{ pid: seed.panePid + 10, name: "claude", argv0: "claude", argv: ["claude"] }],
        };
      },
    });
    cleanups.push(() => tmuxClient.dispose());

    const callClose = registerAsyncCloseHandler("tmux", tmuxClient, {
      readProcessInstanceId: readInstanceId,
    });

    const expectedShell: PaneCloseIdentity = {
      plain: true,
      agentKind: null,
      sessionRef: null,
      isShell: true,
      program: "zsh",
      pid: 100,
      processInstanceId: "100@tmux-start",
      shellPid: 100,
      shellInstanceId: "100@tmux-start",
    };

    const res = await callClose({
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      archiveChat: false,
      expected: expectedShell,
    });
    expect(res).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(killed).toEqual(["%1"]);
    expect(capturedPanes).toEqual([]);
    expect(inspectedPaneIds.every((id) => id === "tmux:%1")).toBe(true);
  });
});
