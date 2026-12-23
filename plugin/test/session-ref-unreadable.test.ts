import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentProbeTable, SessionRefUnreadableError } from "../server/backend/agent-probes.js";
import { AgentListResultSchema, type AgentInfo } from "../server/backend/protocol.js";
import { resolveLayeredSessionRef, type LayeredSessionRefOptions } from "../server/backend/session-ref.js";
import { bindingOf } from "../server/binding.js";
import { readAgyPidSessionId } from "../server/harness/agy/paths.js";
import { readClaudePidSessionId } from "../server/harness/claude/paths.js";
import { readCodexPidSessionId } from "../server/harness/codex/paths.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { MuxHarnessSession } from "../server/session.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

/** Runs once, before the next retry delay of a session reader. */
const retry = vi.hoisted(() => ({ before: null as null | (() => Promise<void>) }));
vi.mock("../server/backend/async.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../server/backend/async.js")>();
  return {
    ...real,
    sleep: async (ms: number, signal?: AbortSignal) => {
      const before = retry.before;
      retry.before = null;
      await before?.();
      return real.sleep(ms, signal);
    },
  };
});

/**
 * A session source that could not be read says nothing about which session runs, so it must not freeze a chat. Seen with
 * real Claude Code, which rewrites `sessions/<pid>.json` in place: a read that caught it half-written froze the chat.
 */
let dir: string;
const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ref-unreadable-"));
});
afterEach(async () => {
  retry.before = null;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await rm(dir, { recursive: true, force: true });
});

const unreadable = async (): Promise<never> => {
  throw new SessionRefUnreadableError("test source");
};

describe("a bound chat", () => {
  const agent: AgentInfo = {
    terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: "idle",
    agent_session: { source: "test", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
    launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0,
  };

  async function openChat() {
    let live = agent;
    let pid = 100;
    const events: ProviderEvent[] = [];
    const prompts: string[] = [];
    const store = new FakeTranscript();
    store.set([{ id: "u", kind: "user", text: "q" }, { id: "a", kind: "assistant", text: "a" }]);
    const adapter = makeFakeAdapter(store);
    const session = new MuxHarnessSession("s", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [live],
      request: mockBackendRequest(async (method, params) => {
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: {
            pane_id: "pane", foreground_process_group_id: pid, tty: "/dev/pts/1", foreground_processes: [{ pid, name: "fake" }],
          } };
        }
        if (method === "agent.prompt") prompts.push(String(params?.text));
        return { type: "agent_prompted", agent: live };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    cleanups.push(() => session.close());
    await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    await session.live.reconcile();
    const send = async (text: string) => {
      await session.prompt({ clientMessageId: text, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } });
      const result = events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === text);
      return result?.type === "session.prompt_result" ? result.result.type : undefined;
    };
    return {
      session, prompts, send,
      report: (patch: Partial<AgentInfo>) => { live = { ...agent, ...patch }; },
      setPid: (next: number) => { pid = next; },
    };
  }
  const other = { source: "test", agent: "fake", kind: "id" as const, value: "another-session" };

  it.each([
    ["no session", null],
    ["an outdated session from a lower layer", other],
  ])("stays open, writes nothing, and recovers when a source was unreadable and the backend reports %s", async (_label, ref) => {
    const chat = await openChat();
    chat.report({ agent_session: ref, agent_session_unreadable: true });
    await chat.session.live.reconcile();
    expect(chat.session.state).toMatchObject({ outcome: "active", connected: false });
    expect(await chat.send("while unreadable")).toBe("failed");
    expect(chat.prompts).toEqual([]);

    chat.report({});
    await chat.session.live.reconcile();
    expect(chat.session.state).toMatchObject({ outcome: "active", connected: true });
    await chat.send("after");
    expect(chat.prompts).toEqual(["after"]);
  });

  it("still freezes when another session, or none, was actually read", async () => {
    for (const ref of [other, null]) {
      const chat = await openChat();
      chat.report({ agent_session: ref });
      await chat.session.live.reconcile();
      expect(chat.session.state.outcome).toBe("readonly");
    }
  });

  it("still freezes when the process was replaced while the session is unreadable", async () => {
    const chat = await openChat();
    chat.report({ agent_session: null, agent_session_unreadable: true });
    chat.setPid(101);
    await chat.session.live.reconcile();
    expect(chat.session.state.outcome).toBe("readonly");
  });
});

describe("resolveLayeredSessionRef", () => {
  const resolve = async (opts: Partial<LayeredSessionRefOptions>) => {
    let flagged = false;
    const ref = await resolveLayeredSessionRef({
      agentKind: "x", argvSourcePrefix: "tmux", isLocal: true, pid: 4242, onUnreadable: () => { flagged = true; }, ...opts,
    });
    return { value: ref?.value ?? null, flagged };
  };
  const probes = (readPidSessionId: () => Promise<string | null>) =>
    createAgentProbeTable([{ kind: "x", isProcess: () => true, readPidSessionId }]);

  it("reports an unreadable layer, but not an empty one, and passes other errors on", async () => {
    expect(await resolve({ probes: probes(unreadable) })).toEqual({ value: null, flagged: true });
    expect(await resolve({ probes: probes(async () => null) })).toEqual({ value: null, flagged: false });
    expect(await resolve({ probes: probes(async () => "sess-1") })).toEqual({ value: "sess-1", flagged: false });
    await expect(resolve({ probes: probes(async () => { throw new Error("bug"); }) })).rejects.toThrow("bug");
  });

  it("flags a lower layer's answer when a higher layer was unreadable", async () => {
    const readLiveResume = async () => ({ kind: "unreadable" }) as const;
    expect(await resolve({ readLiveResume, probes: probes(async () => "sess-1") })).toEqual({ value: "sess-1", flagged: true });
    const typed = createAgentProbeTable([{ kind: "x", isProcess: () => true, readPidSessionRef: unreadable }]);
    const ref = { source: "osc", agent: "x", kind: "id" as const, value: "osc-1" };
    expect(await resolve({ probes: typed, readLiveResume: async () => ({ kind: "ref", info: ref }) })).toEqual({ value: "osc-1", flagged: true });
  });
});

describe("the agents' own session readers", () => {
  it("claude: reads a half-written file again, and throws only when it stays unreadable", async () => {
    const file = join(dir, "sessions", "77.json");
    await mkdir(join(dir, "sessions"));
    const ctx = { env: { CLAUDE_CONFIG_DIR: dir } };
    for (const partial of ["", '{"pid":77,"sess']) {
      await writeFile(file, partial);
      // Completed between the reader's first failed attempt and its second.
      retry.before = () => writeFile(file, '{"pid":77,"sessionId":"sess-77"}');
      expect(await readClaudePidSessionId(77, ctx)).toBe("sess-77");
      await writeFile(file, partial);
      await expect(readClaudePidSessionId(77, ctx)).rejects.toBeInstanceOf(SessionRefUnreadableError);
    }
  });

  // `/restart` deletes the file, and the new program writes it again under the same PID a second or two later.
  it("claude: a missing file is unreadable while the process lives, and no session once it is gone", async () => {
    const ctx = { env: { CLAUDE_CONFIG_DIR: dir } };
    await expect(readClaudePidSessionId(process.pid, ctx)).rejects.toBeInstanceOf(SessionRefUnreadableError);
    await mkdir(join(dir, "sessions"));
    await expect(readClaudePidSessionId(process.pid, ctx)).rejects.toBeInstanceOf(SessionRefUnreadableError);
    // Above every OS pid limit.
    expect(await readClaudePidSessionId(99_999_999, ctx)).toBeNull();
  });

  it.each([["codex", readCodexPidSessionId], ["agy", readAgyPidSessionId]] as const)(
    "%s: throws when the open files cannot be listed, and returns null when none names a session",
    async (_name, read) => {
      await expect(read(77, { home: dir, env: {}, listOpenFiles: async () => null })).rejects.toBeInstanceOf(SessionRefUnreadableError);
      expect(await read(77, { home: dir, env: {}, listOpenFiles: async () => [] })).toBeNull();
      // No such process: there is nothing left to read.
      expect(await read(77, { home: dir, env: {}, procRoot: dir })).toBeNull();
    },
  );
});

describe("every backend passes the flag on", () => {
  let readId: () => Promise<string | null>;
  const probes = createAgentProbeTable([{
    kind: "claude", appHints: ["claude"], readPidSessionId: () => readId(),
    isProcess: (proc) => proc.foreground_processes.some((p) => p.name === "claude"),
  }]);

  type Client = { request(method: "agent.list", params: Record<string, unknown>): Promise<unknown>; dispose(): void | Promise<void> };
  const clients: Record<string, () => Promise<Client>> = {
    tmux: async () => {
      const row = ["%1", "$0", "main", "@0", "work", "0", "1", "/repo", "1000", "/dev/pts/1", "claude", "0", "0", "0", "120", "40", ""];
      return createTmuxClient({
        snapshotCacheTtlMs: 0, probes, hookStore: { stateDir: dir, home: dir, env: {} },
        execTmux: async (args) => ({ stdout: args[0] === "list-panes" ? `${row.join(TMUX_FIELD_SEP)}\n` : "", stderr: "" }),
        inspectProcess: async () => ({
          pane_id: "tmux:%1", shell_pid: 1000, foreground_process_group_id: 2000, tty: "/dev/pts/1",
          foreground_processes: [{ pid: 2000, name: "claude", argv: ["claude"] }],
        }),
      });
    },
    "herdr-core": async () => {
      const term = {
        address: "t1", state: "running", pid: 1000, turn: 0, status: { app: "claude", state: "idle" },
        foreground: { pid: 2000, name: "claude", argv: ["claude"], cwd: "/repo" },
      };
      const server = createServer((sock) => {
        sock.on("error", () => {});
        sock.on("data", (chunk) => {
          for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
            const req = JSON.parse(line) as { id: number; method: string };
            const result = req.method === "hello" ? { generation: 1, version: "0.3.0" } : { terminals: [term] };
            sock.write(`${JSON.stringify({ id: req.id, result })}\n`);
          }
        });
      });
      const socketPath = join(dir, "hc.sock");
      await new Promise<void>((done) => server.listen(socketPath, done));
      cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
      return createHerdrCoreClient({ socketPath, home: dir, env: {}, probes, snapshotCacheTtlMs: 0 });
    },
    rex: async () => {
      const block: Record<string, unknown> = {
        process: { child: { pid: 1000, name: "zsh" }, foreground: { pid: 2000, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/repo" } },
        program_status: { records: [{ app: "claude", state: "idle" }] },
      };
      return createRexClient({
        home: dir, env: {}, localCacheTtlMs: 0, probes, readProcArgv: async () => null, readProcTty: async () => null,
        execRex: async (args) => {
          const sub = args.filter((a) => !a.startsWith("--autostart"));
          const reply =
            sub[0] === "ls" ? [{ id: "session:s1", label: "work" }]
            : sub[0] === "window" ? [{ id: "window:w1", label: "main", active: true, layers: [{ blocks: [{ id: "block:b1", label: "claude" }] }] }]
            : (block[sub.at(-1) ?? ""] ?? {});
          return { stdout: JSON.stringify(reply), stderr: "" };
        },
      });
    },
  };

  it.each(Object.keys(clients))("%s", async (backend) => {
    const client = await clients[backend]!();
    cleanups.push(() => client.dispose());
    const list = async () => AgentListResultSchema.parse(await client.request("agent.list", {})).agents;
    readId = unreadable;
    expect(await list()).toMatchObject([{ agent: "claude", agent_session: null, agent_session_unreadable: true }]);
    readId = async () => "sess-1";
    const [agent] = await list();
    expect(agent?.agent_session?.value).toBe("sess-1");
    expect(agent?.agent_session_unreadable).toBeUndefined();
  });
});

describe("foreground_unknown with an app or command hint fails transiently instead of freezing", () => {
  const probes = createAgentProbeTable([{
    kind: "claude",
    appHints: ["claude", "claude-code"],
    readPidSessionId: async () => "sess-1",
    isProcess: (proc) => proc.foreground_processes.some((p) => p.name === "claude"),
  }]);

  type ClientSpec = {
    terminalId: string;
    create: () => Promise<{
      request(method: "agent.list", params: Record<string, unknown>): Promise<unknown>;
      dispose(): void | Promise<void>;
    }>;
  };

  const backends: Record<string, ClientSpec> = {
    "herdr-core": {
      terminalId: "hc:t1",
      create: async () => {
        const term = {
          address: "t1",
          state: "live",
          pid: 1000,
          turn: 1,
          status: { app: "claude", state: "idle" },
          foreground: null,
        };
        const server = createServer((sock) => {
          sock.on("error", () => {});
          sock.on("data", (chunk) => {
            for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
              const req = JSON.parse(line) as { id: number; method: string };
              const result =
                req.method === "hello"
                  ? { generation: 1, version: "0.1.23" }
                  : req.method === "terminal.get"
                    ? term
                    : { terminals: [term] };
              sock.write(`${JSON.stringify({ id: req.id, result })}\n`);
            }
          });
        });
        const socketPath = join(dir, "hc-fg-unknown.sock");
        await new Promise<void>((done) => server.listen(socketPath, done));
        cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
        return createHerdrCoreClient({ socketPath, home: dir, env: {}, probes, snapshotCacheTtlMs: 0 });
      },
    },
    rex: {
      terminalId: "rex:block:b1",
      create: async () =>
        createRexClient({
          home: dir,
          env: {},
          localCacheTtlMs: 0,
          probes,
          readProcArgv: async () => null,
          readProcTty: async () => null,
          execRex: async (args) => {
            const sub = args.filter((a) => !a.startsWith("--autostart"));
            const block: Record<string, unknown> = {
              process: { child: { pid: 1000, name: "zsh" }, foreground: null },
              program_status: { records: [{ app: "claude", state: "idle" }] },
            };
            const reply =
              sub[0] === "ls"
                ? [{ id: "session:s1", label: "work" }]
                : sub[0] === "window"
                  ? [{ id: "window:w1", label: "main", active: true, layers: [{ blocks: [{ id: "block:b1", label: "claude" }] }] }]
                  : (block[sub.at(-1) ?? ""] ?? {});
            return { stdout: JSON.stringify(reply), stderr: "" };
          },
        }),
    },
    tmux: {
      terminalId: "tmux:%1",
      create: async () => {
        const row = ["%1", "$0", "main", "@0", "work", "0", "1", "/repo", "1000", "/dev/pts/1", "claude", "0", "0", "0", "120", "40", ""];
        return createTmuxClient({
          snapshotCacheTtlMs: 0,
          probes,
          hookStore: { stateDir: dir, home: dir, env: {} },
          execTmux: async (args) => ({ stdout: args[0] === "list-panes" ? `${row.join(TMUX_FIELD_SEP)}\n` : "", stderr: "" }),
          inspectProcess: async () => ({
            pane_id: "tmux:%1",
            shell_pid: 1000,
            foreground_process_group_id: null,
            tty: "/dev/pts/1",
            foreground_processes: [],
            foreground_unknown: true,
            foreground_command_hint: "claude",
          }),
        });
      },
    },
  };

  it.each(Object.keys(backends))("%s: targeted agent.list throws unavailable and untargeted marks agent_session_unreadable", async (name) => {
    const spec = backends[name]!;
    const client = await spec.create();
    cleanups.push(() => client.dispose());

    await expect(client.request("agent.list", { terminal_id: spec.terminalId })).rejects.toMatchObject({
      code: "unavailable",
    });

    const listed = AgentListResultSchema.parse(await client.request("agent.list", {})).agents;
    expect(listed).toMatchObject([
      {
        terminal_id: spec.terminalId,
        agent: "claude",
        agent_session: null,
        agent_session_unreadable: true,
      },
    ]);
  });

  it("herdr-core bound session stays active (disconnected) on transient foreground=null after reconnect instead of freezing", async () => {
    let foreground: { pid: number; name: string; argv: string[]; cwd: string } | null = {
      pid: 2000,
      name: "claude",
      argv: ["claude"],
      cwd: "/repo",
    };
    const server = createServer((sock) => {
      sock.on("error", () => {});
      sock.on("data", (chunk) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const req = JSON.parse(line) as { id: number; method: string };
          const term = {
            address: "t1",
            state: "live",
            pid: 1000,
            turn: 1,
            status: { app: "claude", state: "idle" },
            foreground,
          };
          const result =
            req.method === "hello"
              ? { generation: 1, version: "0.1.23" }
              : req.method === "terminal.get"
                ? term
                : { terminals: [term] };
          sock.write(`${JSON.stringify({ id: req.id, result })}\n`);
        }
      });
    });
    const socketPath = join(dir, "hc-session-fg-unknown.sock");
    await new Promise<void>((done) => server.listen(socketPath, done));
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));

    const client = createHerdrCoreClient({
      socketPath,
      home: dir,
      env: {},
      probes,
      snapshotCacheTtlMs: 0,
      resolveTty: async () => "/dev/pts/1",
      readProcessInstanceId: async (pid) => `${pid}@start`,
    });
    cleanups.push(() => client.dispose());

    const initialAgents = AgentListResultSchema.parse(
      await client.request("agent.list", { terminal_id: "hc:t1" }),
    ).agents;
    expect(initialAgents).toHaveLength(1);

    const store = new FakeTranscript();
    store.set([{ id: "u", kind: "user", text: "q" }, { id: "a", kind: "assistant", text: "a" }]);
    const adapter = {
      ...makeFakeAdapter(store, {
        id: "claude",
        nativeKinds: ["claude"],
      }),
      isOccupant: (proc: { foreground_processes: Array<{ name: string }> }) =>
        proc.foreground_processes.some((p) => p.name === "claude"),
    };
    const session = new MuxHarnessSession("s-hc", bindingOf(initialAgents[0]!, adapter), {
      adapter,
      listAgents: async (signal, terminalId) =>
        AgentListResultSchema.parse(
          await client.request("agent.list", terminalId ? { terminal_id: terminalId } : {}, { signal }),
        ).agents,
      request: client.request.bind(client),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });
    cleanups.push(() => session.close());

    await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    expect(session.state).toMatchObject({ outcome: "active", connected: true });

    // Transient foreground=null right after reconnect must disconnect transiently, never freeze.
    foreground = null;
    await session.live.reconcile();
    expect(session.state).toMatchObject({ outcome: "active", connected: false });

    // Once foreground returns, the session reconnects cleanly.
    foreground = { pid: 2000, name: "claude", argv: ["claude"], cwd: "/repo" };
    await session.live.reconcile();
    expect(session.state).toMatchObject({ outcome: "active", connected: true });
  });
});
