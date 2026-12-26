import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import {
  AgentListResultSchema,
  PaneListResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  type AgentInfo,
} from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { hashGuardedScreen, runBestEffortGuardedSendKeys } from "../server/backend/guarded-write.js";
import { createTmuxClient, TMUX_FIELD_SEP as SEP } from "../server/tmux/client.js";
import { createTmuxProcessInspector, inspectTmuxPaneProcess, type TmuxPaneSeed } from "../server/tmux/process.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { buildProcessInfo, type HcTerminal } from "../server/herdr-core/parse.js";
import { createRexClient } from "../server/rex/client.js";
import { parseProcessPayload } from "../server/rex/parse-inspect.js";
import "../server/harness/registry.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import { isClaudeProcess } from "../server/harness/claude/adapter.js";
import type { ApprovalContext, HarnessAdapter } from "../server/harness/types.js";
import { createResolver } from "../server/harness/resolve.js";
import { MuxHarnessSession } from "../server/session.js";
import { bindingOf } from "../server/binding.js";
import { liveChat, paneProcesses, type MuxChat } from "../server/rpc-chats.js";
import { createStatusProbes } from "../server/rpc-probes.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

const CLAUDE_APPROVAL_BASH = loadStaticTuiFixture("claude", "approval-bash").screen;
const CLAUDE_IDLE = loadStaticTuiFixture("claude", "idle").screen;
const SESSION_CONFIG = { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true };

const promptOf = (id: string, text = "hello"): ProviderPrompt => ({
  clientMessageId: id,
  delivery: "auto",
  input: { type: "message", content: [{ type: "text", text }] },
});

const sessions: MuxHarnessSession[] = [];
const disposables: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const dispose of disposables.splice(0)) await dispose();
});

function tmuxPaneRow(opts: {
  id: string;
  pid: number;
  tty: string;
  command: string;
  cwd?: string;
  title?: string;
  dead?: boolean;
}): string {
  return [
    opts.id,
    "$0",
    "main",
    "@0",
    "work",
    "0",
    "1",
    opts.cwd ?? "/repo",
    String(opts.pid),
    opts.tty,
    opts.command,
    "0",
    "0",
    opts.dead ? "1" : "0",
    "120",
    "40",
    opts.title ?? "",
  ].join(SEP);
}

function makeClaudeLikeAdapter(): HarnessAdapter {
  const transcript = new FakeTranscript();
  return {
    ...makeFakeAdapter(transcript, {
      id: "claude",
      nativeKinds: ["claude"],
      turnEvidence: "status",
    }),
    sessionRefTiming: "lazy",
    label: "Claude Code",
    isOccupant: isClaudeProcess,
    inspectInput: async ({ pid }) => ({ pid, instanceId: `${pid}@t0` }),
  };
}

class MiniFakeHerdrCore {
  readonly socketPath: string;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  private readonly sockets: Socket[] = [];
  private readonly handlers = new Map<string, (params: Record<string, unknown>) => unknown>();

  private constructor(
    private readonly dir: string,
    socketPath: string,
    private readonly server: Server,
  ) {
    this.socketPath = socketPath;
  }

  static async create(): Promise<MiniFakeHerdrCore> {
    const dir = await mkdtemp(join(tmpdir(), "fg-unknown-hc-"));
    const socketPath = join(dir, "default.sock");
    let fake!: MiniFakeHerdrCore;
    const server = createServer((sock) => {
      fake.sockets.push(sock);
      sock.on("error", () => {});
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const req = JSON.parse(line) as { id: number | string; method: string; params?: Record<string, unknown> };
          fake.calls.push({ method: req.method, params: req.params ?? {} });
          if (req.method === "hello") {
            sock.write(
              JSON.stringify({
                id: req.id,
                result: { generation: 1, version: "0.1.23", features: ["events", "status", "automatic_input"] },
              }) + "\n",
            );
            continue;
          }
          const handler = fake.handlers.get(req.method);
          if (!handler) {
            sock.write(JSON.stringify({ id: req.id, error: { code: -32601, message: `unknown ${req.method}` } }) + "\n");
            continue;
          }
          try {
            const result = handler(req.params ?? {});
            sock.write(JSON.stringify({ id: req.id, result }) + "\n");
          } catch (err) {
            sock.write(
              JSON.stringify({
                id: req.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }) + "\n",
            );
          }
        }
      });
    });
    fake = new MiniFakeHerdrCore(dir, socketPath, server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return fake;
  }

  on(method: string, handler: (params: Record<string, unknown>) => unknown): void {
    this.handlers.set(method, handler);
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }
}

describe("tmux foreground_unknown handling (#271)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fg-unknown-tmux-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("never fabricates pane_pid when /proc and ps both fail, and distinguishes dead panes", async () => {
    const liveSeed: TmuxPaneSeed = {
      paneId: "tmux:%1",
      panePid: 1000,
      paneTty: "/dev/pts/1",
      paneCurrentCommand: "claude",
      paneCurrentPath: "/repo",
    };
    const info = await inspectTmuxPaneProcess(liveSeed, {
      platform: "linux",
      readFile: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
      readdir: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
      execFile: async () => {
        throw Object.assign(new Error("ps timed out"), { killed: true, signal: "SIGTERM" });
      },
    });

    expect(info.shell_pid).toBe(1000);
    expect(info.foreground_process_group_id).toBeNull();
    expect(info.foreground_processes).toEqual([]);
    expect(info.foreground_unknown).toBe(true);
    expect(info.foreground_command_hint).toBe("claude");

    const deadInfo = await createTmuxProcessInspector({
      platform: "darwin",
      execFile: async () => {
        throw new Error("should not spawn ps for dead pane");
      },
    })({ ...liveSeed, paneDead: true });

    expect(deadInfo.shell_pid).toBe(1000);
    expect(deadInfo.foreground_process_group_id).toBeNull();
    expect(deadInfo.foreground_processes).toEqual([]);
    expect(deadInfo.foreground_unknown).toBeUndefined();
  });

  it("keeps bound session active (disconnected, never frozen) during transient /proc+ps outage and recovers", async () => {
    let osOutage = false;
    const writeCalls: string[][] = [];

    const client = createTmuxClient({
      snapshotCacheTtlMs: 0,
      hookStore: { stateDir: join(tempDir, "hooks"), home: tempDir, env: {} },
      promptEnterDelayMs: 0,
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: tmuxPaneRow({ id: "%5", pid: 1000, tty: "/dev/pts/5", command: "claude" }),
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          return { stdout: CLAUDE_IDLE, stderr: "" };
        }
        if (args[0] === "send-keys" || args[0] === "paste-buffer" || args[0] === "set-buffer") {
          writeCalls.push([...args]);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      processDeps: {
        platform: "linux",
        readFile: async (path) => {
          if (osOutage) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
          if (path === "/proc/1000/stat") return "1000 (zsh) S 1 1000 1000 34817 2000 0 0 0 0";
          if (path === "/proc/2000/stat") return "2000 (claude) S 1000 2000 1000 34817 2000 0 0 0 0";
          if (path === "/proc/2000/cmdline") return "claude\0";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        readdir: async (path) => {
          if (osOutage) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
          if (path === "/proc") return ["1000", "2000"];
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        readlink: async () => "/repo",
        execFile: async () => {
          if (osOutage) throw Object.assign(new Error("ps timed out"), { killed: true });
          return { stdout: "2000 2000 S+ claude claude\n" };
        },
      },
      readProcessInstanceId: async (pid) => `${pid}@t0`,
    });
    disposables.push(() => client.dispose());

    const initialAgents = AgentListResultSchema.parse(await client.request("agent.list", {})).agents;
    expect(initialAgents).toHaveLength(1);
    const adapter = makeClaudeLikeAdapter();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-tmux-fg", bindingOf(initialAgents[0]!, adapter), {
      adapter,
      listAgents: async (signal, terminalId) =>
        AgentListResultSchema.parse(await client.request("agent.list", terminalId ? { terminal_id: terminalId } : {}, { signal })).agents,
      request: (method, params, opts) => client.request(method, params, opts),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });
    sessions.push(session);

    await session.open(SESSION_CONFIG, "skip");
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.binding.occupant?.pid).toBe(2000);

    // Transient /proc + ps failure
    osOutage = true;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(events.some((e) => e.type === "session.notice" && e.notice.id === "history-or-agent-unavailable")).toBe(false);

    // Recovery: original agent PID still matches and prompts work
    osOutage = false;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.binding.occupant?.pid).toBe(2000);

    const beforeWrites = writeCalls.length;
    await session.prompt(promptOf("p-after-recover", "hi"));
    expect(writeCalls.length).toBeGreaterThan(beforeWrites);
  });

  it("keeps overview panes visible without flickering, throws unavailable on targeted agent.list for unidentified live pane, and refuses all write paths", async () => {
    let osOutage = false;
    const writeCalls: string[][] = [];

    const client = createTmuxClient({
      snapshotCacheTtlMs: 0,
      hookStore: { stateDir: join(tempDir, "hooks"), home: tempDir, env: {} },
      promptEnterDelayMs: 0,
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          return {
            stdout: [
              tmuxPaneRow({ id: "%1", pid: 1001, tty: "/dev/pts/1", command: "claude" }),
              tmuxPaneRow({ id: "%2", pid: 1002, tty: "/dev/pts/2", command: "2.1.337" }),
              tmuxPaneRow({ id: "%3", pid: 1003, tty: "/dev/pts/3", command: "vim" }),
            ].join("\n"),
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") {
          return { stdout: CLAUDE_IDLE, stderr: "" };
        }
        if (args[0] === "send-keys" || args[0] === "paste-buffer" || args[0] === "set-buffer") {
          writeCalls.push([...args]);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      processDeps: {
        platform: "linux",
        readFile: async (path) => {
          if (osOutage) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
          if (path === "/proc/1001/stat") return "1001 (zsh) S 1 1001 1001 34817 2001 0 0 0 0";
          if (path === "/proc/2001/stat") return "2001 (claude) S 1001 2001 1001 34817 2001 0 0 0 0";
          if (path === "/proc/2001/cmdline") return "claude\0";
          if (path === "/proc/1002/stat") return "1002 (zsh) S 1 1002 1002 34817 2002 0 0 0 0";
          if (path === "/proc/2002/stat") return "2002 (2.1.337) S 1002 2002 1002 34817 2002 0 0 0 0";
          if (path === "/proc/2002/cmdline") return "/home/u/.local/share/claude/versions/2.1.337\0";
          if (path === "/proc/1003/stat") return "1003 (zsh) S 1 1003 1003 34817 2003 0 0 0 0";
          if (path === "/proc/2003/stat") return "2003 (vim) S 1003 2003 1003 34817 2003 0 0 0 0";
          if (path === "/proc/2003/cmdline") return "vim\0README.md\0";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        readdir: async (path) => {
          if (osOutage) throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
          if (path === "/proc") return ["1001", "2001", "1002", "2002", "1003", "2003"];
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        readlink: async () => "/repo",
        execFile: async () => {
          throw Object.assign(new Error("ps failed"), { code: 1 });
        },
      },
      readProcessInstanceId: async (pid) => `${pid}@t0`,
    });
    disposables.push(() => client.dispose());

    // Prime tracker with healthy scan so %2 ("2.1.337") is recorded as claude
    const healthy = AgentListResultSchema.parse(await client.request("agent.list", {})).agents;
    expect(healthy.map((a) => [a.pane_id, a.agent])).toEqual([
      ["tmux:%1", "claude"],
      ["tmux:%2", "claude"],
    ]);

    // Trigger /proc + ps failure
    osOutage = true;

    // 1. Overview agent.list & pane.list still show %1 (via hint) and %2 (preserved stale) without flickering
    const duringOutageAgents = AgentListResultSchema.parse(await client.request("agent.list", {})).agents;
    expect(duringOutageAgents.find((a) => a.pane_id === "tmux:%1")?.agent).toBe("claude");
    const preserved = duringOutageAgents.find((a) => a.pane_id === "tmux:%2");
    expect(preserved?.agent).toBe("claude");
    expect(preserved?.stale).toBe(true);

    const duringOutagePanes = PaneListResultSchema.parse(await client.request("pane.list", {})).panes;
    expect(duringOutagePanes.map((p) => p.pane_id)).toEqual(["tmux:%1", "tmux:%2", "tmux:%3"]);

    // 2. rpc-chats liveChat keeps bound chat live when process_info has foreground_unknown
    const adapter = makeClaudeLikeAdapter();
    const resolver = createResolver([adapter]);
    const agentsByTerm = new Map(duringOutageAgents.map((a) => [a.terminal_id, a]));
    const chat: MuxChat = {
      agentId: "chat-1",
      harnessId: adapter.id,
      harness: adapter.id,
      title: "demo",
      cwd: "/repo",
      terminalId: "tmux:%1",
      sessionRef: null,
      occupant: { pid: 2001, tty: "/dev/pts/1" },
      lastActivityAt: "2026-12-12T00:00:00Z",
    };
    const procs = await paneProcesses([chat], agentsByTerm, resolver, (m, p, o) => client.request(m, p, o));
    expect(procs.get("tmux:%1")?.foreground_unknown).toBe(true);
    expect(liveChat(chat, agentsByTerm, resolver, procs)?.pane_id).toBe("tmux:%1");

    // 3. rpc-probes readPrograms preserves plain pane program name ("vim") via foreground_command_hint
    const probes = createStatusProbes({
      deps: {
        harnesses: [adapter],
        readSettings: async () => ({ backendMode: "tmux" }),
        client: () => client,
      } as never,
      resolver,
      now: () => Date.now(),
      home: () => tempDir,
      hostContext: () => ({ home: tempDir, env: {} }),
      transcripts: {} as never,
    });
    const plainPaneAsAgent: AgentInfo = {
      ...duringOutageAgents[0]!,
      terminal_id: "tmux:%3",
      pane_id: "tmux:%3",
      agent: null,
      display_agent: null,
    };
    const programs = await probes.readPrograms((m, p, o) => client.request(m, p, o), [plainPaneAsAgent]);
    expect(programs.get("tmux:%3")).toEqual({ name: "vim", processName: "vim", isShell: false });

    // 4. Targeted agent.list({ terminal_id: "tmux:%2" }) throws unavailable instead of returning missing agent
    await expect(client.request("agent.list", { terminal_id: "tmux:%2" })).rejects.toMatchObject({
      code: "unavailable",
    });

    // 5. All write paths refuse with 0 writes
    await expect(
      client.request("agent.prompt", { target: "tmux:%1", text: "should not write", expected_pid: 2001 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    await expect(
      client.request("agent.prompt", { target: "tmux:%1", text: "should not write" }),
    ).rejects.toMatchObject({ code: "agent_not_ready" });
    await expect(
      client.request("agent.start", { kind: "claude", pane_id: "tmux:%3" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(writeCalls).toHaveLength(0);

    // 6. Live pane.process_identity throws unavailable; cached falls back to shell_pid for dedup
    await expect(client.request("pane.process_identity", { pane_id: "tmux:%1" })).rejects.toMatchObject({
      code: "unavailable",
    });
    const cachedId = PaneProcessIdentityResultSchema.parse(
      await client.request("pane.process_identity", { pane_id: "tmux:%1", cached: true }),
    );
    expect(cachedId.pid).toBe(1001);
    expect(cachedId.tty).toBe("/dev/pts/1");
  });
});

describe("herdr-core foreground_unknown handling (#271)", () => {
  it("buildProcessInfo sets foreground_process_group_id: null + foreground_unknown on live terminal, and omits foreground_unknown when finished", () => {
    const liveTerm: HcTerminal = { address: "t1", pid: 700, cwd: "/repo", state: "running", foreground: null };
    const liveProc = buildProcessInfo(liveTerm, "/dev/pts/1");
    expect(liveProc.shell_pid).toBe(700);
    expect(liveProc.foreground_process_group_id).toBeNull();
    expect(liveProc.foreground_processes).toEqual([]);
    expect(liveProc.foreground_unknown).toBe(true);

    const finishedTerm: HcTerminal = { address: "t1", pid: 700, cwd: "/repo", state: "finished", foreground: null };
    const finishedProc = buildProcessInfo(finishedTerm, "/dev/pts/1");
    expect(finishedProc.foreground_process_group_id).toBeNull();
    expect(finishedProc.foreground_unknown).toBeUndefined();
  });

  it("disconnects without freezing on transient foreground: null, recovers, throws on targeted agent.list without status.app, and refuses writes", async () => {
    const fake = await MiniFakeHerdrCore.create();
    disposables.push(() => fake.close());

    let fgMissing = false;
    let includeStatusApp = true;
    const makeTerm = (): HcTerminal => ({
      address: "t1",
      name: "hc-claude",
      pid: 700,
      cwd: "/repo",
      state: "running",
      turn: 1,
      foreground: fgMissing ? null : { pid: 701, name: "claude", argv: ["claude"], cwd: "/repo" },
      status: includeStatusApp ? { app: "claude-code", state: "idle" } : null,
    });

    fake.on("terminal.list", () => ({ terminals: [makeTerm()] }));
    fake.on("terminal.get", () => makeTerm());
    fake.on("doc.get", () => ({ value: { spaces: [] }, version: 1 }));
    fake.on("terminal.send", () => ({ turn: 2, started: true }));

    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      snapshotCacheTtlMs: 0,
      resolveTty: async () => "/dev/pts/7",
      readProcessInstanceId: async (pid) => `${pid}@t0`,
    });
    disposables.push(() => client.dispose());

    const initialAgents = AgentListResultSchema.parse(await client.request("agent.list", {})).agents;
    expect(initialAgents).toHaveLength(1);
    const adapter = makeClaudeLikeAdapter();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-hc-fg", bindingOf(initialAgents[0]!, adapter), {
      adapter,
      listAgents: async (signal, terminalId) =>
        AgentListResultSchema.parse(await client.request("agent.list", terminalId ? { terminal_id: terminalId } : {}, { signal })).agents,
      request: (method, params, opts) => client.request(method, params, opts),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });
    sessions.push(session);

    await session.open(SESSION_CONFIG, "skip");
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.binding.occupant?.pid).toBe(701);

    // Transient foreground: null (even with status.app present)
    fgMissing = true;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(events.some((e) => e.type === "session.notice" && e.notice.id === "history-or-agent-unavailable")).toBe(false);

    // Refuses agent.prompt (with and without expected_pid) & live process_identity, 0 terminal.send calls
    await expect(
      client.request("agent.prompt", { target: "hc:t1", text: "nope", expected_pid: 701 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    await expect(
      client.request("agent.prompt", { target: "hc:t1", text: "nope" }),
    ).rejects.toMatchObject({ code: "agent_not_ready" });
    await expect(client.request("pane.process_identity", { pane_id: "hc:t1" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(0);

    // Cached process_identity still falls back to shell_pid (700) for dedup
    const cachedId = PaneProcessIdentityResultSchema.parse(
      await client.request("pane.process_identity", { pane_id: "hc:t1", cached: true }),
    );
    expect(cachedId.pid).toBe(700);

    // Without status.app, targeted agent.list throws unavailable instead of empty list
    includeStatusApp = false;
    await expect(client.request("agent.list", { terminal_id: "hc:t1" })).rejects.toMatchObject({
      code: "unavailable",
    });

    // Recovery once foreground returns
    fgMissing = false;
    includeStatusApp = true;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.binding.occupant?.pid).toBe(701);
  });
});

describe("rex foreground_unknown handling (#271)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fg-unknown-rex-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("parseProcessPayload sets foreground_process_group_id: null + foreground_unknown on live missing foreground, and omits it on last_exit", () => {
    const unknownProc = parseProcessPayload(
      "rex:block:b1",
      { child: { pid: 5000, name: "zsh" }, foreground: null, tty: "/dev/pts/4" },
      "/repo",
    );
    expect(unknownProc.shell_pid).toBe(5000);
    expect(unknownProc.foreground_process_group_id).toBeNull();
    expect(unknownProc.foreground_processes).toEqual([]);
    expect(unknownProc.foreground_unknown).toBe(true);

    const exitedProc = parseProcessPayload(
      "rex:block:b1",
      { child: null, foreground: null, last_exit: 0 },
      "/repo",
    );
    expect(exitedProc.foreground_process_group_id).toBeNull();
    expect(exitedProc.foreground_unknown).toBeUndefined();
  });

  it("disconnects without freezing on transient foreground: null, recovers, throws on targeted agent.list without status.app, and refuses writes", async () => {
    let fgMissing = false;
    let includeStatusApp = true;
    const writeCalls: string[][] = [];

    const client = createRexClient({
      home: tempDir,
      env: {},
      localCacheTtlMs: 0,
      readProcArgv: async () => null,
      readProcTty: async () => "/dev/pts/8",
      readProcessInstanceId: async (pid) => `${pid}@t0`,
      execRex: async (args) => {
        const sub = args.filter((a) => !a.startsWith("--autostart"));
        if (sub[0] === "ls") {
          return { stdout: JSON.stringify([{ id: "session:s1", label: "work" }]), stderr: "" };
        }
        if (sub[0] === "window" && sub[1] === "ls") {
          return {
            stdout: JSON.stringify([
              {
                id: "window:w1",
                label: "main",
                active: true,
                layers: [{ blocks: [{ id: "block:b1", label: "claude", focused: true }] }],
              },
            ]),
            stderr: "",
          };
        }
        if (sub[0] === "block" && sub[1] === "call") {
          const method = sub[sub.length - 1];
          if (method === "process") {
            return {
              stdout: JSON.stringify(
                fgMissing
                  ? { child: { pid: 5000, name: "zsh" }, foreground: null, tty: "/dev/pts/8" }
                  : {
                      child: { pid: 5000, name: "zsh" },
                      foreground: { pid: 5200, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/repo" },
                      tty: "/dev/pts/8",
                    },
              ),
              stderr: "",
            };
          }
          if (method === "program_status") {
            return {
              stdout: JSON.stringify(includeStatusApp ? { records: [{ app: "claude", state: "idle" }] } : { records: [] }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/repo" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "claude" }), stderr: "" };
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
          if (method === "input_mode") return { stdout: JSON.stringify({ echo: false, canonical: false, signals: false }), stderr: "" };
          if (method === "modes") return { stdout: JSON.stringify({ screen: "primary", modes: [] }), stderr: "" };
        }
        if (sub[0] === "send" || sub[0] === "send-key" || (sub[0] === "api" && sub.includes("block.event"))) {
          writeCalls.push(sub);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    disposables.push(() => client.dispose());

    const initialAgents = AgentListResultSchema.parse(await client.request("agent.list", {})).agents;
    expect(initialAgents).toHaveLength(1);
    const adapter = makeClaudeLikeAdapter();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-rex-fg", bindingOf(initialAgents[0]!, adapter), {
      adapter,
      listAgents: async (signal, terminalId) =>
        AgentListResultSchema.parse(await client.request("agent.list", terminalId ? { terminal_id: terminalId } : {}, { signal })).agents,
      request: (method, params, opts) => client.request(method, params, opts),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });
    sessions.push(session);

    await session.open(SESSION_CONFIG, "skip");
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.binding.occupant?.pid).toBe(5200);

    // Transient foreground: null
    fgMissing = true;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(false);
    expect(events.some((e) => e.type === "session.notice" && e.notice.id === "history-or-agent-unavailable")).toBe(false);

    // Refuses agent.prompt (with & without expected_pid) and live process_identity, 0 writes
    await expect(
      client.request("agent.prompt", { target: "rex:block:b1", text: "nope", expected_pid: 5200 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    await expect(
      client.request("agent.prompt", { target: "rex:block:b1", text: "nope" }),
    ).rejects.toMatchObject({ code: "agent_not_ready" });
    await expect(client.request("pane.process_identity", { pane_id: "rex:block:b1" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(writeCalls).toHaveLength(0);

    // Cached process_identity still falls back to shell_pid (5000) for dedup
    const cachedId = PaneProcessIdentityResultSchema.parse(
      await client.request("pane.process_identity", { pane_id: "rex:block:b1", cached: true }),
    );
    expect(cachedId.pid).toBe(5000);

    // Without progStatus.app, targeted agent.list throws unavailable
    includeStatusApp = false;
    await expect(client.request("agent.list", { terminal_id: "rex:block:b1" })).rejects.toMatchObject({
      code: "unavailable",
    });

    // Recovery
    fgMissing = false;
    includeStatusApp = true;
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.connected).toBe(true);
    expect(session.state.binding.occupant?.pid).toBe(5200);
  });
});

describe("shared write guards on foreground_unknown (#271)", () => {
  it("guarded-write forwards expectedPid to paneSendKeys and rejects pre-write unavailable with 0 keys", async () => {
    const sendKeys = vi.fn(async (_paneId: string, _keys: readonly string[], opts?: { expectedPid?: number }) => {
      if (opts?.expectedPid !== undefined) {
        throw new BackendError("unavailable", "Could not verify the foreground process for tmux pane tmux:%1", {
          preWrite: true,
        });
      }
      return { type: "ok" as const };
    });

    const result = await runBestEffortGuardedSendKeys(
      {
        readPane: async () => ({ type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_IDLE } }),
        paneSendKeys: sendKeys,
      },
      "tmux:%1",
      hashGuardedScreen(CLAUDE_IDLE),
      ["enter"],
      { expectedPid: 2000 },
    );

    expect(result).toMatchObject({ type: "rejected", mode: "best-effort", code: "unavailable" });
    expect(sendKeys).toHaveBeenCalledTimes(1);
    expect(sendKeys).toHaveBeenCalledWith("tmux:%1", ["enter"], {
      checkWritable: true,
      expectedPid: 2000,
      confirmBeforeWrite: expect.any(Function),
    });
  });

  it("tui-approvals rejects Allow with code: 'unavailable' without dropping active approval card, and succeeds once foreground recovers", async () => {
    const support = createTuiApprovalSupport({
      label: "Claude Code",
      harness: "claude",
      readProcessInstanceId: async () => "2000@t0",
    });
    let fgUnknown = true;
    const sentKeys: string[][] = [];

    const agent: AgentInfo = {
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent: "claude",
      name: "demo",
      cwd: "/repo",
      foreground_cwd: "/repo",
      title: null,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "claude",
      agent_status: "blocked",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      focused: true,
      launch_pending: false,
      interactive_ready: false,
      state_change_seq: 1,
      completion_seq: null,
      revision: 1,
    };

    const req = mockBackendRequest(async (method, params) => {
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_APPROVAL_BASH } };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: fgUnknown
            ? {
                pane_id: "tmux:%1",
                shell_pid: 1000,
                foreground_process_group_id: null,
                tty: "/dev/pts/1",
                foreground_processes: [],
                foreground_unknown: true,
                foreground_command_hint: "claude",
              }
            : {
                pane_id: "tmux:%1",
                shell_pid: 1000,
                foreground_process_group_id: 2000,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 2000, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude" }],
              },
        };
      }
      if (method === "pane.guarded_send_keys") {
        sentKeys.push([...((params?.keys as string[] | undefined) ?? [])]);
        return { type: "ok", mode: "best-effort" };
      }
      if (method === "pane.send_keys") {
        sentKeys.push([...((params?.keys as string[] | undefined) ?? [])]);
        return { type: "ok" };
      }
      throw new BackendError("unknown_method", method);
    });

    const controller = new AbortController();
    const ctx: ApprovalContext = {
      status: "blocked",
      pane: { terminalId: "tmux:%1", paneId: () => "tmux:%1", request: req, signal: controller.signal },
    };
    const target = { pid: 2000, ref: { kind: "id" as const, value: "sess-1" }, instanceId: "2000@t0" };

    // Snapshot active approval card
    const snap = await support.snapshotApprovals!(target, null, controller.signal, ctx);
    expect(snap).not.toBe("unsupported");
    if (snap === "unsupported") throw new Error("unexpected unsupported");
    expect(snap.pending).toHaveLength(1);
    const reqId = snap.pending[0]!.id;

    // Allow while foreground_unknown -> rejected unavailable, 0 keys sent, card preserved!
    const refused = await support.resolveApproval!(target, reqId, { type: "allow" }, controller.signal, ctx);
    expect(refused).toMatchObject({ type: "rejected", code: "unavailable" });
    expect(sentKeys).toHaveLength(0);

    // Recover foreground -> same requestId still active and succeeds!
    fgUnknown = false;
    const allowed = await support.resolveApproval!(target, reqId, { type: "allow" }, controller.signal, ctx);
    expect(allowed.type).toBe("resolved");
    expect(sentKeys.length).toBeGreaterThan(0);
  });

  it("tui-prompt refuses with unavailable (rejected, 0 bytes written) on foreground_unknown", async () => {
    const promptSupport = createTuiPromptSupport({ label: "Claude Code", harness: "claude", nativeKind: "claude" });
    const writes: string[] = [];

    const agent: AgentInfo = {
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent: "claude",
      name: "demo",
      cwd: "/repo",
      foreground_cwd: "/repo",
      title: null,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: "claude",
      agent_status: "idle",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      focused: true,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: null,
      revision: 1,
    };

    const req = mockBackendRequest(async (method) => {
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: CLAUDE_IDLE } };
      if (method === "pane.process_info") {
        return PaneProcessInfoResultSchema.parse({
          type: "pane_process_info",
          process_info: {
            pane_id: "tmux:%1",
            shell_pid: 1000,
            foreground_process_group_id: null,
            tty: "/dev/pts/1",
            foreground_processes: [],
            foreground_unknown: true,
            foreground_command_hint: "claude",
          },
        });
      }
      if (method === "pane.send_text" || method === "pane.send_keys" || method === "pane.guarded_send_keys" || method === "agent.prompt") {
        writes.push(method);
        return { type: "ok" };
      }
      throw new BackendError("unknown_method", method);
    });

    const controller = new AbortController();
    const delivery = await promptSupport.submitPrompt(
      {
        pid: 2000,
        ref: null,
        instanceId: "2000@t0",
        paneId: "tmux:%1",
        terminalId: "tmux:%1",
      },
      "hello",
      {
        clientMessageId: "m-1",
        delivery: "auto",
        signal: controller.signal,
        request: req,
        capabilities: () => ({
          closePane: true,
          processIdentity: { local: true, remote: false },
          guardedWrite: "best-effort",
          terminalAttach: true,
          ansiScreenRead: true,
        }),
      },
    );

    expect(delivery.type).toBe("rejected");
    if (delivery.type !== "rejected") throw new Error("expected rejected");
    expect(delivery.message).toMatch(/Could not verify the terminal process before writing/i);
    expect(writes).toHaveLength(0);
  });
});
