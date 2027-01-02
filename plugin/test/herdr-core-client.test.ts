import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionEventEnvelope } from "../server/backend/types.js";
import {
  AgentInfoResultSchema,
  AgentListResultSchema,
  AgentPromptedResultSchema,
  AgentStartedResultSchema,
  PaneListResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  PingResultSchema,
  TabCreatedResultSchema,
  TabListResultSchema,
  WorkspaceCreatedResultSchema,
  WorkspaceListResultSchema,
} from "../server/backend/protocol.js";
import { HcAuthRechecks } from "../server/herdr-core/auth-screen.js";
import { HerdrCoreObserver } from "../server/herdr-core/observer.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { launchAgent } from "../server/launch.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { writeHcSessionHook } from "../server/herdr-core/session-resolve.js";
import { detectHcAgentKind } from "../server/herdr-core/parse.js";
import { isPlainShellForeground } from "../server/shell.js";
import { getDefaultAgentProbes } from "../server/backend/agent-probes.js";
import { HC_SEND_TIMEOUT_MS, encodeHcFrame, HC_FRAME_KIND, resolveHerdrCoreSocketPath } from "../server/herdr-core/transport.js";
import { classifyAuthScreen } from "../server/backend/screen-blocked.js";
import { classifyTmuxScreenStatus } from "../server/tmux/detect.js";
import { classifyPromptDelivery } from "../server/prompt.js";
import { loadStaticTuiFixture } from "./support/tui-replay.js";

interface RpcCall {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

interface ReceivedFrame {
  channel: number;
  kind: number;
  payload: Buffer;
}

class FakeHerdrCore {
  readonly socketPath: string;
  readonly calls: RpcCall[] = [];
  readonly frames: ReceivedFrame[] = [];
  readonly subSockets: Socket[] = [];
  readonly sockets: Socket[] = [];
  private handlers = new Map<string, (params: Record<string, unknown>, socket: Socket) => unknown>();

  private constructor(
    private readonly dir: string,
    socketPath: string,
    private readonly server: Server,
  ) {
    this.socketPath = socketPath;
  }

  static async create(): Promise<FakeHerdrCore> {
    const dir = await mkdtemp(join(tmpdir(), "fake-hc-"));
    const socketPath = join(dir, "default.sock");
    let fake: FakeHerdrCore;
    const server = createServer((sock) => {
      fake.sockets.push(sock);
      let rxBuf: Buffer = Buffer.alloc(0);
      let isFramed = false;
      sock.on("error", () => {});

      const dispatchRpc = (req: RpcCall): { id: number | string; result?: unknown; error?: unknown } | null => {
        fake.calls.push(req);
        if (req.method === "hello") {
          const wantFramed = req.params?.framed === true;
          if (wantFramed) isFramed = true;
          return {
            id: req.id,
            result: {
              generation: 1,
              version: "0.1.23",
              framed: wantFramed,
              features: ["events", "status", "automatic_input"],
            },
          };
        }
        if (req.method === "events.subscribe") {
          fake.subSockets.push(sock);
          const handler = fake.handlers.get("events.subscribe");
          const result = handler ? handler(req.params ?? {}, sock) : { seq: 1, terminals: [] };
          return { id: req.id, result };
        }
        if (req.method === "terminal.run" || req.method === "terminal.label") {
          const labels = req.params?.labels;
          const invalidLabels =
            labels !== undefined &&
            (typeof labels !== "object" ||
              labels === null ||
              Array.isArray(labels) ||
              Object.values(labels as Record<string, unknown>).some((v) => typeof v !== "string"));
          if (invalidLabels || (req.method === "terminal.label" && labels === undefined)) {
            return {
              id: req.id,
              error: {
                code: -32602,
                message: "invalid_params: labels must be a Record<string, string> object",
                data: { kind: "invalid_params" },
              },
            };
          }
        }
        const handler = fake.handlers.get(req.method);
        if (!handler) {
          return {
            id: req.id,
            error: { code: -32601, message: `unknown method: ${req.method}`, data: { kind: "unknown_method" } },
          };
        }
        try {
          return { id: req.id, result: handler(req.params ?? {}, sock) };
        } catch (err) {
          const e = err as { kind?: string; message?: string; hint?: string };
          return {
            id: req.id,
            error: { code: -32000, message: e.message ?? "error", data: { kind: e.kind ?? "hc_error", hint: e.hint } },
          };
        }
      };

      const consumeFrames = () => {
        while (rxBuf.length >= 9) {
          const channel = rxBuf.readUInt32LE(0);
          const kind = rxBuf.readUInt8(4);
          const len = rxBuf.readUInt32LE(5);
          if (rxBuf.length < 9 + len) return;
          const payload = Buffer.from(rxBuf.subarray(9, 9 + len));
          rxBuf = rxBuf.subarray(9 + len);
          fake.frames.push({ channel, kind, payload });
          if (channel === 0 && kind === HC_FRAME_KIND.DATA) {
            const req = JSON.parse(payload.toString("utf8")) as RpcCall;
            const reply = dispatchRpc(req);
            if (reply) {
              const out = Buffer.from(
                JSON.stringify({ jsonrpc: "2.0", id: reply.id, ...(reply.error ? { error: reply.error } : { result: reply.result }) }),
                "utf8",
              );
              sock.write(encodeHcFrame(0, HC_FRAME_KIND.DATA, out));
            }
          }
        }
      };

      sock.on("data", (chunk: Buffer) => {
        rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
        while (!isFramed) {
          const nl = rxBuf.indexOf(0x0a);
          if (nl === -1) return;
          const line = rxBuf.subarray(0, nl).toString("utf8");
          rxBuf = rxBuf.subarray(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line) as RpcCall;
          const reply = dispatchRpc(req);
          if (reply) {
            sock.write(
              JSON.stringify({ jsonrpc: "2.0", id: reply.id, ...(reply.error ? { error: reply.error } : { result: reply.result }) }) + "\n",
            );
          }
        }
        if (isFramed && rxBuf.length > 0) {
          consumeFrames();
        }
      });
    });
    fake = new FakeHerdrCore(dir, socketPath, server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    return fake;
  }

  on(method: string, handler: (params: Record<string, unknown>, socket: Socket) => unknown): this {
    this.handlers.set(method, handler);
    return this;
  }

  pushNotification(method: string, params: Record<string, unknown>): void {
    const line = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    for (const sock of [...this.subSockets]) {
      if (!sock.destroyed) sock.write(line);
    }
  }

  async close(): Promise<void> {
    for (const sock of this.sockets) sock.destroy();
    for (const sock of this.subSockets) sock.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }
}

let tempDir: string;
let fake: FakeHerdrCore;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "hc-client-test-"));
  fake = await FakeHerdrCore.create();
});
afterEach(async () => {
  await fake.close();
  await rm(tempDir, { recursive: true, force: true });
});

describe("HerdrCoreClient (mock JSON-RPC 2.0 Unix socket)", () => {
  it("maps ping, workspaces/tabs from mux-app doc, panes, agents (agy/claude/pi/codex/shell), process_info, and session refs", async () => {
    const hookStateDir = join(tempDir, "hc-hooks");
    const stateDir = join(tempDir, "hc-state");
    await mkdir(stateDir, { recursive: true });
    await writeHcSessionHook(
      { address: "t6", agent: "claude", kind: "id", value: "claude-hook-uuid-1" },
      { hookStateDir },
    );
    await writeFile(
      join(stateDir, "terminals.json"),
      JSON.stringify({
        terminals: {
          t7: {
            address: "t7",
            resume: {
              words: {
                "96247": {
                  time: 100,
                  record: { argv: ["pi", "--session", "/home/u/.pi/agent/sessions/pi-osc.jsonl"] },
                },
              },
            },
          },
        },
      }),
    );

    const terminals = [
      {
        address: "t1",
        pid: 100,
        cwd: "/repo",
        state: "live",
        turn: 12,
        reported: true,
        title: "agy",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: { app: "antigravity", state: "done" },
        foreground: {
          pid: 101,
          name: "agy",
          argv: ["agy", "--conversation", "22222222-3333-4444-8555-666666666666"],
          cwd: "/repo",
        },
      },
      {
        address: "t6",
        pid: 200,
        cwd: "/repo",
        state: "live",
        turn: 5,
        reported: true,
        title: "claude",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: { app: "claude-code", state: "idle" },
        foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/repo" },
      },
      {
        address: "t7",
        pid: 300,
        cwd: "/repo",
        state: "live",
        turn: 3,
        reported: true,
        title: "pi",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb2" },
        status: { app: "pi", state: "done" },
        foreground: { pid: 96247, name: "pi", argv: ["pi"], cwd: "/repo" },
      },
      {
        address: "t5",
        pid: 400,
        cwd: "/repo",
        state: "live",
        turn: 0,
        reported: false,
        title: "bash",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb2" },
        status: null,
        foreground: { pid: 400, name: "bash", argv: ["bash"], cwd: "/repo" },
      },
    ];

    fake
      .on("server.status", () => ({ version: "0.1.23", live: 4, pid: 52444 }))
      .on("doc.get", () => ({
        value: {
          spaces: [
            {
              id: "sp1",
              name: "Repo Space",
              folder: "/repo",
              tabs: [
                { id: "tb1", name: "Agents" },
                { id: "tb2", name: "Other" },
              ],
            },
          ],
        },
      }))
      .on("terminal.list", () => ({ terminals, hidden_finished: 0, machines: [] }))
      .on("terminal.get", (p) => {
        const match = terminals.find((t) => t.address === p.terminal);
        if (!match) throw { kind: "not_found", message: "not found" };
        return match;
      });

    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      hookStateDir,
      stateDir,
      home: tempDir,
      env: {},
      resolveTty: async (pid) => `/dev/pts/${pid % 10}`,
    });

    const pong = PingResultSchema.parse(await client.ping());
    expect(pong.version).toBe("0.1.23");

    const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
    expect(workspaces.workspaces).toHaveLength(1);
    expect(workspaces.workspaces[0]).toMatchObject({ workspace_id: "hc:ws:sp1", label: "Repo Space", pane_count: 4 });

    const tabs = TabListResultSchema.parse(await client.request("tab.list"));
    expect(tabs.tabs).toHaveLength(2);
    expect(tabs.tabs[0]).toMatchObject({ tab_id: "hc:tab:sp1:tb1", label: "Agents" });

    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    expect(panes.panes).toHaveLength(4);

    const agents = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(agents.agents.map((a) => [a.pane_id, a.agent, a.agent_session?.value])).toEqual([
      ["hc:t1", "agy", "22222222-3333-4444-8555-666666666666"],
      ["hc:t6", "claude", "claude-hook-uuid-1"],
      ["hc:t7", "pi", "/home/u/.pi/agent/sessions/pi-osc.jsonl"],
    ]);

    const proc = PaneProcessInfoResultSchema.parse(await client.request("pane.process_info", { pane_id: "hc:t6" }));
    expect(proc.process_info).toMatchObject({
      pane_id: "hc:t6",
      shell_pid: 200,
      foreground_process_group_id: 201,
      tty: "/dev/pts/0",
    });

    // Unreachable socket fails cleanly
    const broken = createHerdrCoreClient({ socketPath: join(tempDir, "missing.sock") });
    expect((await broken.hcStatus()).available).toBe(false);
    await expect(broken.ping()).rejects.toMatchObject({ code: "hc_unavailable" });
  });

  it("handles agent.prompt (accepts done/idle, refuses blocked), agent.start (--no-daemon for codex), read, and keys", async () => {
    let t6Status = { app: "claude-code", state: "done" };
    const t6Term = () => ({
      address: "t6",
      pid: 200,
      cwd: "/repo",
      state: "live",
      turn: 5,
      reported: true,
      title: "claude",
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      status: t6Status,
      foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/repo" },
    });

    fake
      .on("terminal.list", () => ({
        terminals: [t6Term()],
        hidden_finished: 0,
        machines: [],
      }))
      .on("terminal.get", (p) => {
        if (p.terminal === "t6") return t6Term();
        throw { kind: "not_found", message: "not found" };
      })
      .on("terminal.send", (p) => ({ turn: 6, started: true, text: p.text }))
      .on("terminal.read", () => ({ text: "\u001b[32mHello\u001b[0m\nWorld", complete: true, how: "screen" }))
      .on("terminal.keys", () => ({ status: "idle", turn: 6 }))
      .on("terminal.run", (p) => ({
        address: "t9",
        pid: 500,
        cwd: p.cwd ?? "/repo",
        state: "live",
        turn: 0,
        reported: false,
        title: p.name ?? "codex",
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
        status: null,
        foreground: { pid: 501, name: "codex", argv: p.argv, cwd: p.cwd ?? "/repo" },
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });

    // 1. Prompt succeeds on "done" agent (must NOT pass `if: "idle"` which would reject "done")
    const prompted = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "hc:t6", text: "Check diff" }),
    );
    expect(prompted.agent.agent_status).toBe("working");
    const sendCall = fake.calls.find((c) => c.method === "terminal.send");
    expect(sendCall?.params).toEqual({ terminal: "t6", text: "Check diff", force: false });

    // 2. Blocked agent is refused BEFORE calling terminal.send
    const beforeBlockedCalls = fake.calls.filter((c) => c.method === "terminal.send").length;
    t6Status = { app: "claude-code", state: "blocked" };
    await expect(client.request("agent.prompt", { target: "hc:t6", text: "Nope" })).rejects.toMatchObject({
      code: "agent_blocked",
    });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(beforeBlockedCalls);

    // 2b. expected_pid: matching live foreground PID writes; mismatched PID is refused with process_changed (zero writes)
    t6Status = { app: "claude-code", state: "done" };
    await expect(
      client.request("agent.prompt", { target: "hc:t6", text: "Wrong pid", expected_pid: 123 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(beforeBlockedCalls);
    const matchedPidPrompt = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "hc:t6", text: "Right pid", expected_pid: 201 }),
    );
    expect(matchedPidPrompt.agent.agent_status).toBe("working");
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(beforeBlockedCalls + 1);

    // 3. agent.start prepends --no-daemon for codex
    const started = AgentStartedResultSchema.parse(
      await client.request("agent.start", { name: "cx", kind: "codex", cwd: "/repo", args: ["-m", "gpt-5"] }),
    );
    expect(started.agent.pane_id).toBe("hc:t9");
    const runCall = fake.calls.find((c) => c.method === "terminal.run");
    expect(runCall?.params.argv).toEqual(["codex", "--no-daemon", "-m", "gpt-5"]);
    expect(runCall?.params.labels).toEqual({
      "herdr.space": "default",
      "herdr.tab": "main",
      "paseo.name": "cx",
    });

    // 3b. workspace.create, tab.create, and agent.rename all send Record<string, string> labels (never string[])
    fake.on("terminal.label", () => ({ ok: true }));
    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.request("workspace.create", { cwd: "/repo", label: "My Project" }),
    );
    expect(createdWs.workspace.workspace_id).toBe("hc:ws:my-project");
    expect(createdWs.tab.tab_id).toMatch(/^hc:tab:my-project:tb[0-9a-f]{32}$/);
    const wsRunCall = fake.calls.filter((c) => c.method === "terminal.run").at(-1);
    expect(wsRunCall?.params.labels).toEqual({
      "herdr.space": "my-project",
      "herdr.tab": expect.stringMatching(/^tb[0-9a-f]{32}$/),
    });

    const createdTab = TabCreatedResultSchema.parse(
      await client.request("tab.create", { workspace_id: "hc:ws:my-project", cwd: "/repo", label: "Build" }),
    );
    expect(createdTab.tab.tab_id).toMatch(/^hc:tab:my-project:tb[0-9a-f]{32}$/);
    expect(createdTab.tab.tab_id).not.toBe(createdWs.tab.tab_id);
    const tabRunCall = fake.calls.filter((c) => c.method === "terminal.run").at(-1);
    expect(tabRunCall?.params.labels).toEqual({
      "herdr.space": "my-project",
      "herdr.tab": expect.stringMatching(/^tb[0-9a-f]{32}$/),
    });

    const renamed = AgentInfoResultSchema.parse(
      await client.request("agent.rename", { target: "hc:t6", name: "reviewer" }),
    );
    expect(renamed.agent.name).toBe("reviewer");
    const labelCall = fake.calls.find((c) => c.method === "terminal.label");
    expect(labelCall?.params).toEqual({ terminal: "t6", labels: { "paseo.name": "reviewer" } });

    // 4. pane.read strips ANSI & pane.send_keys normalizes key names
    const read = PaneReadResultSchema.parse(await client.request("pane.read", { pane_id: "hc:t6", lines: 20 }));
    expect(read.read.text).toBe("Hello\nWorld");
    await client.request("pane.send_keys", { pane_id: "hc:t6", keys: ["escape", "control+c"] });
    expect(fake.calls.find((c) => c.method === "terminal.keys")?.params).toEqual({
      terminal: "t6",
      keys: ["esc", "ctrl+c"],
    });
  });

  it("resends once when the hint on the wire says nothing was typed, through request()", async () => {
    const term = {
      address: "t6", pid: 200, cwd: "/repo", state: "live", turn: 1, reported: true, title: "claude",
      labels: {}, status: { app: "claude-code", state: "idle" }, foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/repo" },
    };
    let refusals = 1;
    let drop = false;
    fake
      .on("terminal.list", () => ({ terminals: [term], hidden_finished: 0, machines: [] }))
      .on("terminal.get", () => term)
      .on("terminal.send", (_params, socket) => {
        if (drop) socket.destroy();
        if (refusals-- > 0) {
          throw { kind: "unavailable", hint: "nothing was typed; check hc read t6, then retry", message: "t6 is still starting" };
        }
        return { turn: 2, started: true };
      });
    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const sends = () => fake.calls.filter((c) => c.method === "terminal.send").length;
    const prompt = () => client.request("agent.prompt", { target: "hc:t6", text: "Next", expected_pid: 201 });

    await expect(prompt()).resolves.toMatchObject({ type: "agent_prompted" });
    expect(sends()).toBe(2);

    refusals = 0;
    drop = true;
    const error = await prompt().catch((e: unknown) => e);
    expect(classifyPromptDelivery(undefined, error, { terminalId: "hc:t6", sessionRef: null, accepts: () => true }).type).toBe("uncertain");
    expect(sends()).toBe(3);
    client.dispose();
  });

  it("treats an agent whose only running work is background shells as idle: prompts go through and it finishes once", async () => {
    let turn = 5;
    let t6Status: { app: string; state: string; msg?: string } = { app: "claude-code", state: "working", msg: "Running sleep 300" };
    const t6Term = () => ({
      address: "t6", pid: 200, cwd: "/repo", state: "live", turn, reported: true, title: "claude",
      labels: {}, status: t6Status, foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/repo" },
    });
    fake
      .on("terminal.list", () => ({ terminals: [t6Term()], hidden_finished: 0, machines: [] }))
      .on("terminal.get", () => t6Term())
      .on("terminal.send", () => ({ turn, started: true }));
    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const store = new FinishedUnseenStore();
    const observe = async () => {
      const { agent } = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t6" }));
      const finished = store.observePane({
        terminalId: "hc:t6", sessionRef: null, status: agent.agent_status, plain: false,
        stateChangeSeq: agent.state_change_seq, completionSeq: agent.completion_seq ?? null,
      });
      return [agent.agent_status, finished];
    };
    const prompt = () => client.request("agent.prompt", { target: "hc:t6", text: "Next", expected_pid: 201 });

    expect(await observe()).toEqual(["working", false]);
    await expect(prompt()).rejects.toMatchObject({ code: "agent_not_ready" });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(0);

    t6Status = { app: "claude-code", state: "working", msg: "1 shell still running" };
    expect(await observe()).toEqual(["idle", true]);
    await prompt();
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(1);

    // herdr-core adds the turn only now, when the shell exits: that is not another finished turn.
    store.clearTerminal("hc:t6");
    expect(await observe()).toEqual(["idle", false]);
    t6Status = { app: "claude-code", state: "idle" };
    turn = 6;
    expect(await observe()).toEqual(["idle", false]);
  });

  it("streams live JSON-RPC 2.0 events.subscribe notifications into MuxEvent envelopes and tears down cleanly", async () => {
    fake.on("events.subscribe", (params) => {
      // Simulate real herdr-core: naming `docs` alone narrows away all terminal events.
      const hasDocsOnly = Array.isArray(params.docs) && params.docs.length > 0 && !params.terminal;
      return {
        seq: 10,
        terminals: hasDocsOnly
          ? []
          : [
              {
                address: "t6",
                pid: 200,
                cwd: "/repo",
                state: "live",
                turn: 5,
                reported: true,
                labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
                status: { app: "claude-code", state: "idle" },
                foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/repo" },
              },
            ],
      };
    });

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const sub = client.subscribe([
      { type: "pane.agent_status_changed", pane_id: "hc:t6" },
      { type: "pane.updated" },
      { type: "pane.agent_detected" },
    ]);

    const received: SubscriptionEventEnvelope[] = [];
    const iter = sub[Symbol.asyncIterator]();

    const first = await iter.next();
    expect(first.value).toEqual({ event: "observer.connected", data: undefined });
    const subCall = fake.calls.find((c) => c.method === "events.subscribe");
    expect(subCall?.params).toEqual({});

    // Heartbeat is silently ignored; status change -> agent_status_changed + pane.updated; missed -> observer.resync
    fake.pushNotification("heartbeat", {});
    fake.pushNotification("event", {
      kind: "status",
      terminal: "t6",
      status: { app: "claude-code", state: "working" },
      turn: 6,
    });
    fake.pushNotification("missed", { seq: 20, terminals: [] });

    for (let i = 0; i < 3; i++) {
      const next = await iter.next();
      if (next.value) received.push(next.value);
    }
    sub.close();

    expect(received[0]).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t6", agent_status: "working", agent: "claude" },
    });
    expect(received[1]).toMatchObject({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "hc:t6", agent_status: "working" } },
    });
    expect(received[2]).toEqual({ event: "observer.resync", data: undefined });
  });

  it("translates real herdr-core 0.1.23 { seq, terminal, type, data } observer notifications", async () => {
    fake.on("events.subscribe", () => ({ seq: 0, terminals: [] }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const sub = client.subscribe([
      { type: "pane.agent_status_changed" },
      { type: "pane.updated" },
      { type: "pane.agent_detected" },
    ]);

    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

    // Real herdr-core 0.1.23 notifications wrap payloads inside `data` and use `type` instead of `kind`.
    fake.pushNotification("event", {
      seq: 1,
      terminal: "t1",
      type: "created",
      data: {
        address: "t1",
        pid: 400,
        cwd: "/repo",
        state: "live",
        turn: 0,
        reported: false,
        title: "",
        labels: { "herdr.space": "smoke", "herdr.tab": "main" },
        status: null,
      },
    });
    fake.pushNotification("event", {
      seq: 2,
      terminal: "t1",
      type: "title",
      data: { title: "hc-title" },
    });
    fake.pushNotification("event", {
      seq: 3,
      terminal: "t1",
      type: "status",
      data: {
        records: {},
        reported: true,
        status: { app: "claude", state: "working", title: "hc-obs" },
        status_ms: 1700000000000,
      },
    });
    fake.pushNotification("event", {
      seq: 4,
      terminal: "t1",
      type: "finished",
      data: { exit_code: 0, finished_ms: 1700000001000, reason: "exited", signal: null },
    });

    const events: SubscriptionEventEnvelope[] = [];
    for (let i = 0; i < 5; i++) {
      const next = await iter.next();
      if (next.value) events.push(next.value);
    }
    sub.close();

    // title -> pane.updated
    expect(events[0]).toMatchObject({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "hc:t1", workspace_id: "hc:ws:smoke", title: "hc-title" } },
    });
    // status (first time app=claude) -> pane.agent_detected + pane.agent_status_changed + pane.updated
    expect(events[1]).toMatchObject({
      event: "pane.agent_detected",
      data: { type: "pane_agent_detected", pane_id: "hc:t1", agent: "claude", released: false },
    });
    expect(events[2]).toMatchObject({
      event: "pane.agent_status_changed",
      data: { pane_id: "hc:t1", workspace_id: "hc:ws:smoke", agent: "claude", agent_status: "working", title: "hc-obs" },
    });
    expect(events[3]).toMatchObject({
      event: "pane.updated",
      data: { type: "pane_updated", pane: { pane_id: "hc:t1", agent: "claude", agent_status: "working" } },
    });
    // finished -> pane.agent_detected (released: true)
    expect(events[4]).toMatchObject({
      event: "pane.agent_detected",
      data: { type: "pane_agent_detected", pane_id: "hc:t1", agent: null, released: true },
    });
  });

  it("delivers literal sendText (bracketed: false) with punctuation as raw bytes via framed terminal.attach", async () => {
    fake
      .on("terminal.get", () => ({
        address: "t6",
        cols: 160,
        rows: 48,
        state: "live",
        labels: {},
      }))
      .on("terminal.attach", () => ({
        channel: 9,
        automatic_input: true,
        resize_notifications: false,
        terminal: { address: "t6", cols: 160, rows: 48, state: "live", labels: {} },
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    await client.request("pane.send_text", {
      pane_id: "hc:t6",
      text: "printf '%s%s\\n' PASEO_HC_ LITERAL_OK",
      bracketed: false,
    });

    const ch9Frames = fake.frames.filter((f) => f.channel === 9);
    expect(ch9Frames).toHaveLength(2);
    expect(ch9Frames[0]?.kind).toBe(HC_FRAME_KIND.AUTOMATIC_INPUT);
    expect(ch9Frames[0]?.payload.toString("utf8")).toBe("printf '%s%s\\n' PASEO_HC_ LITERAL_OK");
    expect(ch9Frames[1]?.kind).toBe(HC_FRAME_KIND.CLOSE);
  });

  it("rejects newlines and C0/DEL/C1 control characters in literal and bracketed sendText without writing frames", async () => {
    fake
      .on("terminal.get", () => ({ address: "t6", cols: 160, rows: 48, state: "live", labels: {} }))
      .on("terminal.attach", () => ({
        channel: 9,
        automatic_input: true,
        resize_notifications: false,
        terminal: { address: "t6", cols: 160, rows: 48, state: "live", labels: {} },
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });

    // Non-bracketed: newlines are refused (never silently converted to CR/Enter).
    for (const bad of ["y\n", "y\r", "one\r\ntwo"]) {
      await expect(
        client.request("pane.send_text", { pane_id: "hc:t6", text: bad, bracketed: false }),
      ).rejects.toMatchObject({
        code: "invalid_params",
        message: "Literal pane text must not contain newlines; use bracketed paste or pane.send_keys",
      });
    }

    // Non-bracketed: C0, DEL, and 8-bit C1 controls are refused (never silently stripped).
    for (const bad of ["a\u001b[31mb", "a\u0007b", "a\x00b", "a\x7fb", "a\u0080b", "a\u009b201~b", "a\u009d0;x"]) {
      await expect(
        client.request("pane.send_text", { pane_id: "hc:t6", text: bad, bracketed: false }),
      ).rejects.toMatchObject({
        code: "invalid_params",
        message: "Literal pane text must not contain control characters; use pane.send_keys for keys",
      });
    }

    // Bracketed: C0, DEL, and 8-bit C1 controls (other than stripped paste markers & NUL) are refused.
    for (const bad of ["a\u001b[31mb", "a\u0007b", "a\x7fb", "a\u0080b", "a\u009b201~b", "a\u009d0;x"]) {
      await expect(
        client.request("pane.send_text", { pane_id: "hc:t6", text: bad, bracketed: true }),
      ).rejects.toMatchObject({
        code: "invalid_params",
        message: "Bracketed pane text must not contain control characters; use pane.send_keys for keys",
      });
    }

    // Zero frames or terminal.attach calls were made for any rejected payload.
    expect(fake.frames).toHaveLength(0);
    expect(fake.calls.filter((c) => c.method === "terminal.attach")).toHaveLength(0);

    // Clean literal text with tab and clean multi-line bracketed text succeed.
    await client.request("pane.send_text", { pane_id: "hc:t6", text: "col1\tcol2", bracketed: false });
    await client.request("pane.send_text", { pane_id: "hc:t6", text: "line1\nline2", bracketed: true });
    const inputs = fake.frames
      .filter((f) => f.channel === 9 && f.kind === HC_FRAME_KIND.AUTOMATIC_INPUT)
      .map((f) => f.payload.toString("utf8"));
    expect(inputs).toEqual(["col1\tcol2", "\x1b[200~line1\nline2\x1b[201~"]);
  });

  it("ignores forged/stale OSC 7501 status.app on plain shells while preserving shell-wrapper agents", async () => {
    const probes = getDefaultAgentProbes();
    const mkTerm = (address: string, foreground: { pid: number; name: string; argv: string[]; cwd: string }, statusApp = "claude-code") => ({
      address,
      pid: 100,
      cwd: "/repo",
      state: "live",
      turn: 1,
      reported: true,
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      status: { app: statusApp, state: "idle" },
      foreground,
    });

    // Plain interactive shells must short-circuit before trusting OSC 7501 status.app.
    const plainShells = [
      { pid: 100, name: "bash", argv: ["-bash"], cwd: "/repo" },
      { pid: 101, name: "/bin/zsh", argv: ["-zsh"], cwd: "/repo" },
      { pid: 102, name: "zsh", argv: ["zsh", "-i"], cwd: "/repo" },
      { pid: 103, name: "bash", argv: ["bash", "-o", "pipefail", "-l"], cwd: "/repo" },
      { pid: 104, name: "fish", argv: ["fish", "--init-command", "echo hi"], cwd: "/repo" },
      { pid: 105, name: "fish", argv: ["fish", "-C", "echo hi"], cwd: "/repo" },
      { pid: 106, name: "sh", argv: ["sh", "--"], cwd: "/repo" },
    ];
    for (const fg of plainShells) {
      const term = mkTerm("t-shell", fg);
      const proc = {
        pane_id: "hc:t-shell",
        shell_pid: 100,
        foreground_process_group_id: fg.pid,
        tty: null,
        foreground_processes: [{ pid: fg.pid, name: fg.name, argv0: fg.argv[0], argv: fg.argv, cmdline: fg.argv.join(" "), cwd: fg.cwd }],
      };
      expect(isPlainShellForeground(proc), fg.argv.join(" ")).toBe(true);
      expect(detectHcAgentKind(term, proc, probes), fg.argv.join(" ")).toBeNull();
    }

    // Shell wrappers (`sh -c ...`, wrapper scripts, POSIX `-C` noclobber + script, pwsh -Command/-File, or pgrp with non-shell child) are preserved.
    const wrapperShells = [
      { pid: 201, name: "sh", argv: ["sh", "-c", "claude"], cwd: "/repo" },
      { pid: 202, name: "bash", argv: ["bash", "-lc", "exec claude"], cwd: "/repo" },
      { pid: 203, name: "bash", argv: ["bash", "/usr/local/bin/wrap-claude.sh"], cwd: "/repo" },
      { pid: 204, name: "sh", argv: ["sh", "--", "/tmp/run-agent.sh"], cwd: "/repo" },
      { pid: 205, name: "sh", argv: ["sh", "-C", "wrapper.sh"], cwd: "/repo" },
      { pid: 206, name: "pwsh", argv: ["pwsh", "-Command", "claude"], cwd: "/repo" },
      { pid: 207, name: "pwsh", argv: ["pwsh", "-File", "run.ps1"], cwd: "/repo" },
    ];
    for (const fg of wrapperShells) {
      const term = mkTerm("t-wrap", fg);
      const proc = {
        pane_id: "hc:t-wrap",
        shell_pid: 100,
        foreground_process_group_id: fg.pid,
        tty: null,
        foreground_processes: [{ pid: fg.pid, name: fg.name, argv0: fg.argv[0], argv: fg.argv, cmdline: fg.argv.join(" "), cwd: fg.cwd }],
      };
      expect(isPlainShellForeground(proc), fg.argv.join(" ")).toBe(false);
      expect(detectHcAgentKind(term, proc, probes), fg.argv.join(" ")).toBe("claude");
    }

    // Live process detection takes precedence over stale OSC 7501 status.app (e.g. codex running after claude crashed).
    const codexWithStaleClaudeStatus = mkTerm(
      "t-codex",
      { pid: 208, name: "codex", argv: ["codex", "--no-daemon"], cwd: "/repo" },
      "claude-code",
    );
    expect(
      detectHcAgentKind(
        codexWithStaleClaudeStatus,
        {
          pane_id: "hc:t-codex",
          shell_pid: 100,
          foreground_process_group_id: 208,
          tty: null,
          foreground_processes: [
            { pid: 208, name: "codex", argv0: "codex", argv: ["codex", "--no-daemon"], cmdline: "codex --no-daemon", cwd: "/repo" },
          ],
        },
        probes,
      ),
    ).toBe("codex");

    // Shell pgrp with a non-shell child process is also NOT a plain shell.
    const pgrpWithChild = {
      pane_id: "hc:t-child",
      shell_pid: 100,
      foreground_process_group_id: 210,
      tty: null,
      foreground_processes: [
        { pid: 210, name: "sh", argv0: "sh", argv: ["sh"], cmdline: "sh", cwd: "/repo" },
        { pid: 211, name: "node", argv0: "node", argv: ["node", "agent.js"], cmdline: "node agent.js", cwd: "/repo" },
      ],
    };
    expect(isPlainShellForeground(pgrpWithChild)).toBe(false);

    // End-to-end: forged OSC 7501 on shell is omitted from agent.list, clamped to agent_status="unknown" (no workspace/tab rollup), and refused by agent.prompt; wrapper is accepted.
    const forgedShell = {
      ...mkTerm("t-forged", { pid: 300, name: "zsh", argv: ["-zsh"], cwd: "/repo" }, "claude-code"),
      labels: { "herdr.space": "sp-forged", "herdr.tab": "tb-forged" },
      status: { app: "claude-code", state: "blocked" },
    };
    const wrappedAgent = mkTerm("t-wrap", { pid: 301, name: "sh", argv: ["sh", "-c", "claude"], cwd: "/repo" }, "claude-code");
    const termsByAddr: Record<string, ReturnType<typeof mkTerm>> = { "t-forged": forgedShell, "t-wrap": wrappedAgent };
    fake
      .on("doc.get", () => ({ value: { spaces: [] } }))
      .on("terminal.list", () => ({ terminals: Object.values(termsByAddr) }))
      .on("terminal.get", (p) => {
        const hit = termsByAddr[String(p.terminal)];
        if (!hit) throw { kind: "not_found", message: "not found" };
        return hit;
      })
      .on("terminal.send", () => ({ turn: 2, started: true }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const list = AgentListResultSchema.parse(await client.request("agent.list"));
    expect(list.agents.map((a) => [a.pane_id, a.agent])).toEqual([["hc:t-wrap", "claude"]]);

    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    expect(panes.panes.find((p) => p.pane_id === "hc:t-forged")).toMatchObject({
      agent: null,
      agent_status: "unknown",
    });
    const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
    expect(workspaces.workspaces.find((w) => w.workspace_id === "hc:ws:sp-forged")?.agent_status).toBe("unknown");
    const tabs = TabListResultSchema.parse(await client.request("tab.list"));
    expect(tabs.tabs.find((t) => t.tab_id === "hc:tab:sp-forged:tb-forged")?.agent_status).toBe("unknown");

    // Prompt against forged shell is refused with agent_not_ready (zero terminal.send).
    await expect(client.request("agent.prompt", { target: "hc:t-forged", text: "rm -rf /" })).rejects.toMatchObject({
      code: "agent_not_ready",
    });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(0);

    // Prompt against shell-wrapped agent succeeds.
    const prompted = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "hc:t-wrap", text: "hello wrapper", expected_pid: 301 }),
    );
    expect(prompted.agent.agent).toBe("claude");
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(1);

    // agent.start on shell wrapper refuses with agent_pane_busy (not an idle shell prompt).
    await expect(
      client.request("agent.start", { pane_id: "hc:t-wrap", name: "dup", kind: "claude" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
  });

  it("agent.prompt re-verifies live foreground (bypassing snapshot cache), rejects control chars, and enforces expected_pid on local/remote/missing PID", async () => {
    let liveTerm: Record<string, unknown> = {
      address: "box/t7",
      pid: 700,
      cwd: "/remote",
      state: "live",
      turn: 3,
      reported: true,
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1", "paseo.name": "remote-claude" },
      status: { app: "claude-code", state: "idle" },
      foreground: { pid: 701, name: "claude", argv: ["claude"], cwd: "/remote" },
    };
    const listTerm: Record<string, unknown> = liveTerm;

    fake
      .on("terminal.list", () => ({ terminals: [listTerm] }))
      .on("terminal.get", (p) => {
        if (p.terminal === "box/t7") return liveTerm;
        throw { kind: "not_found", message: "not found" };
      })
      .on("terminal.send", () => ({ turn: 4, started: true }));

    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      home: tempDir,
      env: {},
      snapshotCacheTtlMs: 60_000,
    });

    // Populate snapshot cache while remote terminal is running claude.
    expect((await client.listPanes()).panes[0]?.agent).toBe("claude");

    // 1. Disallowed C0/C1 control characters are refused BEFORE any terminal.get or terminal.send.
    const callsBeforeCtrl = fake.calls.length;
    for (const badPrompt of ["hi\u001b[31m", "hi\x07", "hi\x7f", "hi\u0080", "hi\u009b201~"]) {
      await expect(
        client.request("agent.prompt", { target: "hc:box/t7", text: badPrompt }),
      ).rejects.toMatchObject({
        code: "invalid_params",
        message: "agent prompt must not contain control characters",
      });
    }
    expect(fake.calls).toHaveLength(callsBeforeCtrl);

    // 2. Remote terminal expected_pid match succeeds, mismatch rejects with process_changed.
    await expect(
      client.request("agent.prompt", { target: "hc:box/t7", text: "wrong remote pid", expected_pid: 999 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(0);

    const remoteOk = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "hc:box/t7", text: "ok remote pid", expected_pid: 701 }),
    );
    expect(remoteOk.agent.pane_id).toBe("hc:box/t7");
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(1);

    // 3. Missing live PID fails closed with process_changed when expected_pid is supplied.
    liveTerm = {
      ...liveTerm,
      pid: null,
      foreground: null,
    };
    await expect(
      client.request("agent.prompt", { target: "hc:box/t7", text: "missing pid", expected_pid: 701 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(1);

    // 4. Even when terminal.list/snapshot claimed claude, live terminal.get showing a plain shell refuses both pane ID and name targets.
    liveTerm = {
      ...listTerm,
      status: { app: "claude-code", state: "idle" },
      foreground: { pid: 700, name: "zsh", argv: ["-zsh"], cwd: "/remote" },
    };
    await expect(
      client.request("agent.prompt", { target: "hc:box/t7", text: "stale cache id" }),
    ).rejects.toMatchObject({
      code: "agent_not_ready",
      message: "agent hc:box/t7 is no longer the pane foreground process",
    });
    await expect(
      client.request("agent.prompt", { target: "remote-claude", text: "stale list name" }),
    ).rejects.toMatchObject({
      code: "agent_not_ready",
      message: "agent remote-claude is no longer the pane foreground process",
    });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(1);
  });

  it("observer releases agent when foreground returns to plain shell despite stale OSC 7501 status.app", async () => {
    fake.on("events.subscribe", () => ({
      seq: 1,
      terminals: [
        {
          address: "t1",
          pid: 400,
          cwd: "/repo",
          state: "live",
          turn: 1,
          reported: true,
          labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
          status: { app: "claude-code", state: "idle" },
          foreground: { pid: 401, name: "claude", argv: ["claude"], cwd: "/repo" },
        },
      ],
    }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const sub = client.subscribe([{ type: "pane.agent_detected" }, { type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

    // Agent exits back to interactive zsh while stale OSC 7501 status.app remains "claude-code".
    fake.pushNotification("event", {
      seq: 2,
      terminal: "t1",
      type: "foreground",
      data: { pid: 400, name: "zsh", argv: ["-zsh"], cwd: "/repo" },
    });

    const detected = (await iter.next()).value;
    const updated = (await iter.next()).value;
    sub.close();

    expect(detected).toMatchObject({
      event: "pane.agent_detected",
      data: { pane_id: "hc:t1", agent: null, released: true, final_status: "unknown" },
    });
    expect(updated).toMatchObject({
      event: "pane.updated",
      data: { pane: { pane_id: "hc:t1", agent: null, agent_status: "unknown" } },
    });
  });

  it("delivers standalone bracketed paste without Enter via framed terminal.attach (AUTOMATIC_INPUT + DATA fallback)", async () => {
    let supportAutoInput = true;
    fake
      .on("terminal.get", () => ({
        address: "t6",
        cols: 160,
        rows: 48,
        state: "live",
        labels: {},
      }))
      .on("terminal.attach", () => ({
        channel: 7,
        automatic_input: supportAutoInput,
        resize_notifications: false,
        terminal: { address: "t6", cols: 160, rows: 48, state: "live", labels: {} },
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    // Embedded \x1b[201~ must be stripped before wrapping in bracketed paste.
    await client.request("pane.send_text", {
      pane_id: "hc:t6",
      text: "/tmp/a\x1b[201~.png",
      bracketed: true,
    });

    const attachCall = fake.calls.find((c) => c.method === "terminal.attach");
    expect(attachCall?.params).toEqual({
      terminal: "t6",
      cols: 160,
      rows: 48,
      history: 0,
      resumed: true,
    });
    const ch7Frames = fake.frames.filter((f) => f.channel === 7);
    expect(ch7Frames).toHaveLength(2);
    expect(ch7Frames[0]?.kind).toBe(HC_FRAME_KIND.AUTOMATIC_INPUT);
    expect(ch7Frames[0]?.payload.toString("utf8")).toBe("\x1b[200~/tmp/a.png\x1b[201~");
    expect(ch7Frames[1]?.kind).toBe(HC_FRAME_KIND.CLOSE);

    // Fallback to DATA (kind 0) when server reports automatic_input: false
    supportAutoInput = false;
    await client.request("pane.send_text", {
      pane_id: "hc:t6",
      text: "/tmp/b.png",
      bracketed: true,
    });
    const ch7After = fake.frames.filter((f) => f.channel === 7);
    expect(ch7After[2]?.kind).toBe(HC_FRAME_KIND.DATA);
    expect(ch7After[2]?.payload.toString("utf8")).toBe("\x1b[200~/tmp/b.png\x1b[201~");
    expect(ch7After[3]?.kind).toBe(HC_FRAME_KIND.CLOSE);
  });

  it("derives clean workspace/tab labels from labels.where & cwd (never raw hashes) and prefers meaningful status.msg over PS1", async () => {
    const rawSpaceId = "spd13862ad3edfd4ee5e397e0da563fec9";
    const rawTab1 = "tb9a1a48f556e58615e22659e46ffe030c";
    const rawTab2 = "tb11223344556677889900aabbccddeeff";
    const rawSpace2 = "sp99887766554433221100ffeeddccbbaa";
    const rawTab3 = "tb00112233445566778899aabbccddeeff";

    fake
      .on("doc.get", () => ({
        value: {
          spaces: [
            { id: rawSpaceId, name: "", tabs: [{ id: rawTab1, name: "" }, { id: rawTab2, name: "" }] },
            { id: rawSpace2, name: "", tabs: [{ id: rawTab3, name: "" }] },
          ],
        },
      }))
      .on("terminal.list", () => ({
        terminals: [
          {
            address: "t1",
            pid: 501,
            cwd: "/home/alice/repo",
            title: "alice@devbox: ~/repo",
            state: "live",
            turn: 4,
            labels: {
              "herdr.space": rawSpaceId,
              "herdr.tab": rawTab1,
              where: "repo / Antigravity",
            },
            status: { app: "antigravity-cli", state: "idle", msg: "Paseo4herdr Claude Code Integration Plan" },
            foreground: { pid: 502, name: "agy", argv: ["agy"], cwd: "/home/alice/repo" },
          },
          {
            address: "t2",
            pid: 503,
            cwd: "/home/alice/repo",
            title: "Claude Code",
            state: "live",
            turn: 2,
            labels: {
              "herdr.space": rawSpaceId,
              "herdr.tab": rawTab2,
              where: "repo / 2",
            },
            status: { app: "claude-code", state: "done", msg: "done" },
            foreground: { pid: 504, name: "claude", argv: ["claude"], cwd: "/home/alice/repo" },
          },
          {
            address: "t3",
            pid: 505,
            cwd: "/home/alice/scratch-project",
            title: "alice@devbox: ~/scratch-project",
            state: "live",
            turn: 0,
            labels: { "herdr.space": rawSpace2, "herdr.tab": rawTab3 },
            status: null,
            foreground: { pid: 505, name: "bash", argv: ["-bash"], cwd: "/home/alice/scratch-project" },
          },
        ],
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
    const tabs = TabListResultSchema.parse(await client.request("tab.list"));
    const agents = AgentListResultSchema.parse(await client.request("agent.list"));

    expect(workspaces.workspaces.find((w) => w.workspace_id === `hc:ws:${rawSpaceId}`)?.label).toBe("repo");
    // No labels.where -> falls back to folder basename, NEVER raw sp... hash.
    expect(workspaces.workspaces.find((w) => w.workspace_id === `hc:ws:${rawSpace2}`)?.label).toBe("scratch-project");

    expect(tabs.tabs.find((t) => t.tab_id === `hc:tab:${rawSpaceId}:${rawTab1}`)?.label).toBe("Antigravity");
    expect(tabs.tabs.find((t) => t.tab_id === `hc:tab:${rawSpaceId}:${rawTab2}`)?.label).toBe("2");
    // Raw tab hash without labels.where becomes empty string rather than leaking tb... hash.
    expect(tabs.tabs.find((t) => t.tab_id === `hc:tab:${rawSpace2}:${rawTab3}`)?.label).toBe("");

    // Meaningful status.msg beats shell PS1 title; generic "done" status.msg does not override "Claude Code".
    expect(agents.agents.find((a) => a.terminal_id === "hc:t1")?.title).toBe("Paseo4herdr Claude Code Integration Plan");
    expect(agents.agents.find((a) => a.terminal_id === "hc:t2")?.title).toBe("Claude Code");
    // Plain PS1 terminal with no status.msg and no name must not leak PS1 into pane.title or pane.label.
    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    const t3Pane = panes.panes.find((p) => p.pane_id === "hc:t3");
    expect(t3Pane?.title).toBeNull();
    expect(t3Pane?.label).toBeNull();
    expect(t3Pane?.terminal_title_stripped).toBe("alice@devbox: ~/scratch-project");
  });

  it("supports allowWorking: true on agent.prompt for mid-turn steering while still refusing blocked", async () => {
    let state: "working" | "blocked" = "working";
    const t1Term = () => ({
      address: "t1",
      pid: 601,
      cwd: "/repo",
      state: "live",
      turn: 10,
      labels: { "herdr.space": "repo", "herdr.tab": "1" },
      status: { app: "antigravity-cli", state },
      foreground: { pid: 602, name: "agy", argv: ["agy"], cwd: "/repo" },
    });
    fake
      .on("terminal.list", () => ({
        terminals: [t1Term()],
      }))
      .on("terminal.get", (p) => {
        if (p.terminal === "t1") return t1Term();
        throw { kind: "not_found", message: "not found" };
      })
      .on("terminal.send", () => ({ turn: 11, started: true }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });

    // Without allowWorking: working agent is rejected with agent_not_ready.
    await expect(client.request("agent.prompt", { target: "hc:t1", text: "steer me" })).rejects.toMatchObject({
      code: "agent_not_ready",
    });

    // With allowWorking: true: working agent accepts steer with force: false.
    const steered = AgentPromptedResultSchema.parse(
      await client.request("agent.prompt", { target: "hc:t1", text: "steer me", allowWorking: true }),
    );
    expect(steered.agent.agent_status).toBe("working");
    const sendCall = fake.calls.find((c) => c.method === "terminal.send");
    expect(sendCall?.params).toEqual({ terminal: "t1", text: "steer me", force: false });

    // Even with allowWorking: true, blocked approval dialog is strictly refused with agent_blocked.
    state = "blocked";
    await expect(
      client.request("agent.prompt", { target: "hc:t1", text: "should refuse", allowWorking: true }),
    ).rejects.toMatchObject({ code: "agent_blocked" });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(1);
  });

  it("agent.start with pane_id launches in-place via framed AUTOMATIC_INPUT (\\x05\\x15<cmd>\\r) + pendingLaunches without terminal.send or duplicate terminal", async () => {
    let pollCount = 0;
    const labelsByAddr: Record<string, Record<string, string>> = {
      t10: { "herdr.space": "repo", "herdr.tab": "main" },
    };
    const buildTerm = () => {
      const booted = pollCount >= 2;
      return {
        address: "t10",
        pid: 700,
        cwd: "/repo",
        state: "live",
        turn: booted ? 1 : 0,
        labels: labelsByAddr.t10,
        status: booted ? { app: "claude-code", state: "idle" } : null,
        foreground: booted
          ? { pid: 701, name: "claude", argv: ["claude"], cwd: "/repo" }
          : { pid: 700, name: "bash", argv: ["-bash"], cwd: "/repo" },
      };
    };

    fake
      .on("terminal.run", (params) => ({
        address: "t10",
        pid: 700,
        cwd: params.cwd ?? "/repo",
        state: "live",
        turn: 0,
        labels: params.labels ?? { "herdr.space": "repo", "herdr.tab": "main" },
        status: null,
        foreground: { pid: 700, name: "bash", argv: ["-bash"], cwd: params.cwd ?? "/repo" },
      }))
      .on("terminal.get", () => buildTerm())
      .on("terminal.list", () => {
        pollCount += 1;
        return { terminals: [buildTerm()] };
      })
      .on("terminal.label", (params) => {
        const addr = String(params.terminal);
        labelsByAddr[addr] = { ...(labelsByAddr[addr] ?? {}), ...(params.labels as Record<string, string>) };
        return { ok: true };
      })
      .on("terminal.attach", () => ({ channel: 7, automatic_input: true }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });

    const launched = await launchAgent(
      {
        request: (method, params, opts) => client.request(method, params, opts),
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
        makeName: () => "paseo-test01",
        sleep: async () => undefined,
      },
      claudeAdapter,
      { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      new AbortController().signal,
    );

    expect(launched).toMatchObject({
      agentName: "paseo-test01",
      terminalId: "hc:t10",
      paneId: "hc:t10",
      cwd: "/repo",
    });
    // Exactly ONE terminal.run (for workspace.create) — agent.start launched in-place via framed AUTOMATIC_INPUT, never terminal.send!
    expect(fake.calls.filter((c) => c.method === "terminal.run")).toHaveLength(1);
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(0);
    expect(fake.calls.find((c) => c.method === "terminal.attach")?.params).toMatchObject({
      terminal: "t10",
      history: 0,
      resumed: true,
    });
    const autoFrames = fake.frames.filter((f) => f.channel === 7 && f.kind === HC_FRAME_KIND.AUTOMATIC_INPUT);
    expect(autoFrames.map((f) => f.payload.toString("utf8"))).toEqual(["\x05\x15claude\r"]);
    expect(fake.calls.find((c) => c.method === "terminal.label")?.params).toEqual({
      terminal: "t10",
      labels: { "paseo.name": "paseo-test01" },
    });

    // Busy pane (already running claude) is rejected with agent_pane_busy
    await expect(
      client.request("agent.start", { pane_id: "hc:t10", name: "paseo-dup", kind: "codex" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
  });

  it("agent.start with pane_id rejects non-shell foreground, spoofed argv0, null foreground, and mismatched expected_pid before labeling or sending", async () => {
    let fg: { pid: number; name: string; argv: string[]; cwd: string } | null = {
      pid: 801,
      name: "vim",
      argv: ["vim", "README.md"],
      cwd: "/repo",
    };

    fake
      .on("terminal.get", () => ({
        address: "t20",
        pid: 800,
        cwd: "/repo",
        state: "live",
        turn: 0,
        labels: { "herdr.space": "repo", "herdr.tab": "main" },
        status: null,
        foreground: fg,
      }))
      .on("terminal.label", () => ({ ok: true }))
      .on("terminal.attach", () => ({ channel: 9, automatic_input: true }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });

    // 1. Non-shell foreground (`vim`) -> rejected with agent_pane_busy, zero terminal.label / terminal.attach calls
    await expect(
      client.request("agent.start", { pane_id: "hc:t20", name: "paseo-1", kind: "claude" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(fake.calls.filter((c) => c.method === "terminal.attach" || c.method === "terminal.label")).toHaveLength(0);

    // 2. Spoofed argv0 (`exec -a zsh python3`) -> kernel name is `python3`, rejected
    fg = { pid: 802, name: "python3", argv: ["zsh", "-i"], cwd: "/repo" };
    await expect(
      client.request("agent.start", { pane_id: "hc:t20", name: "paseo-2", kind: "claude" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(fake.calls.filter((c) => c.method === "terminal.attach" || c.method === "terminal.label")).toHaveLength(0);

    // 3. Missing foreground (`null`) -> fail-closed, rejected
    fg = null;
    await expect(
      client.request("agent.start", { pane_id: "hc:t20", name: "paseo-3", kind: "claude" }),
    ).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(fake.calls.filter((c) => c.method === "terminal.attach" || c.method === "terminal.label")).toHaveLength(0);

    // 4. Idle shell (`zsh`) with wrong expected_pid -> rejected with process_changed, zero writes
    fg = { pid: 800, name: "/bin/zsh", argv: ["-zsh"], cwd: "/repo" };
    await expect(
      client.request("agent.start", { pane_id: "hc:t20", name: "paseo-bad-pid", kind: "claude", expected_pid: 999 }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(fake.calls.filter((c) => c.method === "terminal.attach" || c.method === "terminal.label")).toHaveLength(0);

    // 5. Idle shell (`zsh`) with matching expected_pid -> allowed, sends raw framed \x05\x15claude\r
    const started = await client.request("agent.start", { pane_id: "hc:t20", name: "paseo-4", kind: "claude", expected_pid: 800 });
    expect(started).toMatchObject({ type: "agent_started", agent: { pane_id: "hc:t20", name: "paseo-4" } });
    expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(0);
    expect(fake.calls.filter((c) => c.method === "terminal.attach")).toHaveLength(1);
    expect(
      fake.frames
        .filter((f) => f.channel === 9 && f.kind === HC_FRAME_KIND.AUTOMATIC_INPUT)
        .map((f) => f.payload.toString("utf8")),
    ).toEqual(["\x05\x15claude\r"]);
  });

  it("caps framed stream rxBuf, rejects oversized frame length header before buffering, and caps RPC buffer (#23 A1)", async () => {
    const rawDir = await mkdtemp(join(tmpdir(), "raw-hc-cap-"));
    const rawSocketPath = join(rawDir, "cap.sock");
    let mode: "oversized-frame-header" | "oversized-hello" | "oversized-rpc" | "trickle-rpc" | "normal-rpc" = "oversized-frame-header";

    const server = createServer((sock) => {
      let rxBuf = Buffer.alloc(0);
      sock.on("error", () => {});
      sock.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        for (let nl = rxBuf.indexOf(0x0a); nl !== -1; nl = rxBuf.indexOf(0x0a)) {
        const line = rxBuf.subarray(0, nl).toString("utf8");
        rxBuf = rxBuf.subarray(nl + 1);
        const req = JSON.parse(line) as RpcCall;
        if (req.method !== "hello") {
          // RPC on an established (possibly reused) connection: answer by the request's own id.
          if (mode === "oversized-rpc") {
            sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { blob: "a".repeat(600) } })}\n`);
          } else if (mode === "trickle-rpc") {
            // An unterminated response that keeps growing across several writes must not be buffered past the cap.
            const body = `{"jsonrpc":"2.0","id":${req.id},"result":{"blob":"${"b".repeat(600)}`;
            for (let i = 0; i < body.length; i += 100) sock.write(body.slice(i, i + 100));
          } else {
            sock.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { address: "t1", cols: 80, rows: 24, state: "live" } })}\n`,
            );
          }
          continue;
        }
        {
          if (mode === "oversized-hello") {
            // Send a giant line without newline exceeding maxBufferBytes
            sock.write("x".repeat(600));
            return;
          }
          if (mode === "oversized-frame-header") {
            sock.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: { generation: 1, version: "0.1.23", framed: true, features: ["automatic_input"] },
              }) + "\n",
            );
            // Send ONLY a 9-byte header claiming a 10 MiB payload — client must reject immediately before buffering.
            const fakeHeader = Buffer.alloc(9);
            fakeHeader.writeUInt32LE(0, 0);
            fakeHeader.writeUInt8(HC_FRAME_KIND.DATA, 4);
            fakeHeader.writeUInt32LE(10 * 1024 * 1024, 5);
            sock.write(fakeHeader);
            return;
          }
          sock.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { generation: 1, version: "0.1.23", framed: false, features: [] },
            }) + "\n",
          );
        }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(rawSocketPath, resolve));
    let client: ReturnType<typeof createHerdrCoreClient> | undefined;
    try {
      client = createHerdrCoreClient({
        socketPath: rawSocketPath,
        home: tempDir,
        env: {},
        maxBufferBytes: 256,
      });

      // 1. Oversized RPC response fails cleanly with hc_buffer_overflow (no hang)
      mode = "oversized-rpc";
      await expect(client.request("pane.read", { pane_id: "hc:t1" })).rejects.toMatchObject({
        code: "hc_buffer_overflow",
      });

      // 2. Subsequent normal RPC succeeds cleanly
      mode = "normal-rpc";
      const ok = await client.ping();
      expect(ok.type).toBe("pong");

      // 2b. An unterminated response trickling in past the cap on the reused connection also fails with
      // hc_buffer_overflow, and the client reconnects for the next request.
      mode = "trickle-rpc";
      await expect(client.request("pane.read", { pane_id: "hc:t1" })).rejects.toMatchObject({
        code: "hc_buffer_overflow",
      });
      mode = "normal-rpc";
      expect((await client.ping()).type).toBe("pong");

      // 3. Framed paste rejects oversized 9-byte length header immediately before buffering payload
      // First call inside sendText(bracketed) is terminal.get (normal-rpc), then framed connect sees oversized header.
      const framedDir = await mkdtemp(join(tmpdir(), "raw-hc-framed-"));
      const framedSock = join(framedDir, "framed.sock");
      let framedMode: "oversized-header" | "oversized-hello" = "oversized-header";
      const framedServer = createServer((sock) => {
        let rxBuf = Buffer.alloc(0);
        sock.on("error", () => {});
        sock.on("data", (chunk: Buffer) => {
          rxBuf = Buffer.concat([rxBuf, chunk]);
          for (let nl = rxBuf.indexOf(0x0a); nl !== -1; nl = rxBuf.indexOf(0x0a)) {
          const line = rxBuf.subarray(0, nl).toString("utf8");
          rxBuf = rxBuf.subarray(nl + 1);
          const req = JSON.parse(line) as RpcCall & { params?: { framed?: boolean } };
          const framedHello = req.method === "hello" && req.params?.framed === true;
          if (req.method === "hello" && !framedHello) {
            // Plain (persistent, reusable) RPC connection.
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
            continue;
          }
          if (!framedHello) {
            // terminal.get etc. on the RPC connection
            sock.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: { address: "t1", cols: 80, rows: 24, state: "live" },
              }) + "\n",
            );
            continue;
          }
          {
            if (framedMode === "oversized-hello") {
              sock.write("y".repeat(600));
              return;
            }
            sock.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: { generation: 1, version: "0.1.23", framed: true, features: ["automatic_input"] },
              }) + "\n",
            );
            const hdr = Buffer.alloc(9);
            hdr.writeUInt32LE(0, 0);
            hdr.writeUInt8(HC_FRAME_KIND.DATA, 4);
            hdr.writeUInt32LE(10 * 1024 * 1024, 5);
            sock.write(hdr);
            return;
          }
          }
        });
      });
      await new Promise<void>((resolve) => framedServer.listen(framedSock, resolve));
      let framedClient: ReturnType<typeof createHerdrCoreClient> | undefined;
      try {
        framedClient = createHerdrCoreClient({
          socketPath: framedSock,
          home: tempDir,
          env: {},
          maxBufferBytes: 256,
        });
        framedMode = "oversized-header";
        await expect(
          framedClient.request("pane.send_text", { pane_id: "hc:t1", text: "hi", bracketed: true }),
        ).rejects.toMatchObject({ code: "hc_frame_too_large" });

        framedMode = "oversized-hello";
        await expect(
          framedClient.request("pane.send_text", { pane_id: "hc:t1", text: "hi", bracketed: true }),
        ).rejects.toMatchObject({ code: "hc_buffer_overflow" });
      } finally {
        // The RPC connection is persistent: drop it, or server.close() waits for it forever.
        framedClient?.dispose();
        await new Promise<void>((resolve) => framedServer.close(() => resolve()));
        await rm(framedDir, { recursive: true, force: true });
      }
    } finally {
      client?.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(rawDir, { recursive: true, force: true });
    }
  });

  it("disconnects and reconnects cleanly when subscription buf or queue cap is exceeded (#23 A1)", async () => {
    const subDir = await mkdtemp(join(tmpdir(), "raw-hc-sub-cap-"));
    const subSock = join(subDir, "sub.sock");
    let subConnCount = 0;
    let currentSubSock: Socket | null = null;

    const server = createServer((sock) => {
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("error", () => {});
      sock.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line.trim()) continue;
          const req = JSON.parse(line) as RpcCall;
          if (req.method === "hello") {
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
          } else if (req.method === "events.subscribe") {
            subConnCount += 1;
            currentSubSock = sock;
            const term = {
              address: "t9",
              pid: 900,
              cwd: "/repo",
              state: "live",
              turn: 1,
              labels: { "herdr.space": "repo", "herdr.tab": "1" },
              status: { app: "claude-code", state: "idle" },
            };
            sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { seq: 1, terminals: [term] } }) + "\n");
            if (subConnCount === 2) {
              // Second connection (after reconnect): send a normal status event
              sock.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "event",
                  params: { kind: "status", terminal: "t9", status: { app: "claude-code", state: "working" }, turn: 2 },
                }) + "\n",
              );
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(subSock, resolve));
    try {
      // 1. Line buffer overflow -> observer.disconnected -> reconnect -> observer.connected -> delivers live event
      subConnCount = 0;
      currentSubSock = null;
      const clientBuf = createHerdrCoreClient({
        socketPath: subSock,
        home: tempDir,
        env: {},
        maxBufferBytes: 512,
        reconnectBaseDelayMs: 10,
        reconnectMaxDelayMs: 20,
      });
      const sub1 = clientBuf.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t9" }]);
      const iter1 = sub1[Symbol.asyncIterator]();
      expect((await iter1.next()).value).toEqual({ event: "observer.connected", data: undefined });
      // Send an oversized line exceeding maxBufferBytes after subscription is live
      currentSubSock!.write(`${"z".repeat(700)}\n`);
      const disc1 = (await iter1.next()).value;
      expect(disc1?.event).toBe("observer.disconnected");
      expect((disc1?.data as { reason?: string } | undefined)?.reason).toContain("exceeded 512 bytes");
      expect((await iter1.next()).value).toEqual({ event: "observer.connected", data: undefined });
      const resumed1 = (await iter1.next()).value;
      expect(resumed1).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "hc:t9", agent_status: "working" },
      });
      expect(subConnCount).toBe(2);
      sub1.close();

      // 2. Event queue overflow -> observer.disconnected -> reconnect -> observer.connected -> delivers live event
      subConnCount = 0;
      currentSubSock = null;
      const clientQueue = createHerdrCoreClient({
        socketPath: subSock,
        home: tempDir,
        env: {},
        maxEventQueue: 4,
        reconnectBaseDelayMs: 10,
        reconnectMaxDelayMs: 20,
      });
      const sub2 = clientQueue.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t9" }]);
      const iter2 = sub2[Symbol.asyncIterator]();
      expect((await iter2.next()).value).toEqual({ event: "observer.connected", data: undefined });
      // Burst more notifications than maxEventQueue in a single write while consumer is not draining
      const lines: string[] = [];
      for (let i = 0; i < 12; i++) {
        lines.push(JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: i } }));
      }
      currentSubSock!.write(`${lines.join("\n")}\n`);
      const disc2 = (await iter2.next()).value;
      expect(disc2?.event).toBe("observer.disconnected");
      expect((disc2?.data as { reason?: string } | undefined)?.reason).toContain("exceeded 4 items");
      expect((await iter2.next()).value).toEqual({ event: "observer.connected", data: undefined });
      const resumed2 = (await iter2.next()).value;
      expect(resumed2).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "hc:t9", agent_status: "working" },
      });
      expect(subConnCount).toBe(2);
      sub2.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(subDir, { recursive: true, force: true });
    }
  });

  it("generates unique herdr.tab IDs for consecutive createTab and createWorkspace calls", async () => {
    let seq = 1;
    fake.on("terminal.run", (p) => ({
      address: `t${seq++}`,
      pid: 1000 + seq,
      cwd: p.cwd ?? "/repo",
      state: "live",
      turn: 0,
      labels: p.labels ?? {},
      status: null,
      foreground: { pid: 1000 + seq, name: "zsh", argv: ["-zsh"], cwd: p.cwd ?? "/repo" },
    }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    try {
      const tab1 = TabCreatedResultSchema.parse(
        await client.createTab({ workspaceId: "hc:ws:repo", cwd: "/repo", label: "paseo" }),
      );
      const tab2 = TabCreatedResultSchema.parse(
        await client.createTab({ workspaceId: "hc:ws:repo", cwd: "/repo", label: "paseo" }),
      );
      expect(tab1.tab.tab_id).toMatch(/^hc:tab:repo:tb[0-9a-f]{32}$/);
      expect(tab2.tab.tab_id).toMatch(/^hc:tab:repo:tb[0-9a-f]{32}$/);
      expect(tab1.tab.tab_id).not.toBe(tab2.tab.tab_id);

      const ws1 = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: "/repo", label: "repo" }));
      const ws2 = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: "/repo", label: "repo" }));
      expect(ws1.tab.tab_id).toMatch(/^hc:tab:repo:tb[0-9a-f]{32}$/);
      expect(ws2.tab.tab_id).toMatch(/^hc:tab:repo:tb[0-9a-f]{32}$/);
      expect(ws1.tab.tab_id).not.toBe(ws2.tab.tab_id);

      const runLabels = fake.calls
        .filter((c) => c.method === "terminal.run")
        .map((c) => (c.params.labels as Record<string, string>)["herdr.tab"]);
      expect(runLabels).toHaveLength(4);
      expect(new Set(runLabels).size).toBe(4);
      for (const tabLabel of runLabels) {
        expect(tabLabel).toMatch(/^tb[0-9a-f]{32}$/);
      }
    } finally {
      client.dispose();
    }
  });

  it("closes individual panes via terminal.kill, invalidates snapshots, and reports closePane capability", async () => {
    let alive = true;
    fake
      .on("terminal.list", () => ({
        terminals: alive
          ? [
              {
                address: "t6",
                pid: 200,
                cwd: "/repo",
                state: "live",
                turn: 1,
                labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
                status: null,
                foreground: { pid: 200, name: "zsh", argv: ["-zsh"], cwd: "/repo" },
              },
            ]
          : [],
      }))
      .on("terminal.kill", () => {
        alive = false;
        return { ok: true };
      });

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 60_000 });
    try {
      expect(client.capabilities("hc:t6").closePane).toBe(true);
      expect((await client.listPanes()).panes).toHaveLength(1);

      const res = await client.request("pane.close", { pane_id: "hc:t6" });
      expect(res).toEqual({ type: "ok" });
      expect(fake.calls.find((c) => c.method === "terminal.kill")?.params).toEqual({ terminal: "t6" });

      // Snapshot cache was invalidated, so the next listPanes re-fetches and sees the closed pane gone.
      expect((await client.listPanes()).panes).toHaveLength(0);

      await expect(client.closePane("hc:../bad")).rejects.toMatchObject({ code: "pane_not_found" });
      await expect(client.closePane("hc:ws:sp1")).rejects.toMatchObject({ code: "pane_not_found" });
    } finally {
      client.dispose();
    }
  });

  it("allows terminal.send to exceed 15s draft_wait up to HC_SEND_TIMEOUT_MS without timing out as delivery_uncertain (#193)", async () => {
    expect(HC_SEND_TIMEOUT_MS).toBeGreaterThan(60_000);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const delayedDir = await mkdtemp(join(tmpdir(), "fake-hc-send-timeout-"));
    const delayedSocket = join(delayedDir, "default.sock");
    const openSockets: Socket[] = [];
    let sendDelayMs: number | null = 65_000;
    let sendReceived = 0;
    let agentMode: "claude" | "shell" = "claude";

    const server = createServer((sock) => {
      openSockets.push(sock);
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("error", () => {});
      sock.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line.trim()) continue;
          const req = JSON.parse(line) as RpcCall;
          const reply = (payload: { result?: unknown; error?: unknown }) => {
            if (!sock.destroyed) {
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...payload }) + "\n");
            }
          };
          if (req.method === "hello") {
            reply({ result: { generation: 1, version: "0.1.23", framed: false, features: ["events", "status"] } });
          } else if (req.method === "terminal.get") {
            reply({
              result:
                agentMode === "claude"
                  ? {
                      address: "t6",
                      pid: 200,
                      cwd: "/repo",
                      state: "live",
                      turn: 5,
                      reported: true,
                      title: "claude",
                      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
                      status: { app: "claude-code", state: "idle" },
                      foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/repo" },
                    }
                  : {
                      address: "t6",
                      pid: 200,
                      cwd: "/repo",
                      state: "live",
                      turn: 0,
                      reported: false,
                      title: "zsh",
                      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
                      status: null,
                      foreground: { pid: 200, name: "zsh", argv: ["-zsh"], cwd: "/repo" },
                    },
            });
          } else if (req.method === "terminal.label") {
            reply({ result: { ok: true } });
          } else if (req.method === "terminal.send") {
            sendReceived += 1;
            const delay = sendDelayMs;
            if (delay !== null) {
              setTimeout(() => {
                reply({ result: { turn: 6, started: true } });
              }, delay);
            }
          } else {
            reply({ error: { code: -32601, message: `unknown method: ${req.method}`, data: { kind: "unknown_method" } } });
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(delayedSocket, resolve));
    const client = createHerdrCoreClient({ socketPath: delayedSocket, home: tempDir, env: {} });
    // The request crosses a real socket and `/proc`, so wait in real time: `Date` and `setImmediate` are not faked here.
    const waitForSendCount = async (expected: number) => {
      const deadline = Date.now() + 3_000;
      while (sendReceived < expected && Date.now() < deadline) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(sendReceived).toBe(expected);
    };

    try {
      // 1. agentPrompt succeeds when herdr-core waits 65s (past old 15s timeout & 60s draft_wait) before replying.
      sendDelayMs = 65_000;
      agentMode = "claude";
      const promptPromise = client.agentPrompt({ target: "hc:t6", text: "hello after draft wait" });
      await waitForSendCount(1);
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.advanceTimersByTimeAsync(45_000);
      const prompted = AgentPromptedResultSchema.parse(await promptPromise);
      expect(prompted.agent.agent_status).toBe("working");
      expect(prompted.agent.state_change_seq).toBe(6);
      expect(
        classifyPromptDelivery(prompted, undefined, {
          terminalId: "hc:t6",
          sessionRef: null,
          accepts: (kind) => kind === "claude",
        }),
      ).toEqual({ type: "accepted" });

      // 2. A stalled terminal.send still times out cleanly past HC_SEND_TIMEOUT_MS (classifying as uncertain).
      sendDelayMs = null;
      agentMode = "claude";
      const stalledPromise = client.agentPrompt({ target: "hc:t6", text: "stalled forever" });
      const stalledErrPromise = stalledPromise.then(() => null, (err: unknown) => err);
      await waitForSendCount(2);
      await vi.advanceTimersByTimeAsync(HC_SEND_TIMEOUT_MS - 1);
      // Still pending just before HC_SEND_TIMEOUT_MS.
      let settledEarly = false;
      void stalledErrPromise.then(() => {
        settledEarly = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(settledEarly).toBe(false);

      await vi.advanceTimersByTimeAsync(10);
      const stalledErr = await stalledErrPromise;
      expect(stalledErr).toBeInstanceOf(Error);
      expect((stalledErr as Error).message).toBe(`herdr-core request timed out after ${HC_SEND_TIMEOUT_MS} ms (terminal.send)`);
      expect(
        classifyPromptDelivery(undefined, stalledErr, {
          terminalId: "hc:t6",
          sessionRef: null,
          accepts: (kind) => kind === "claude",
        }),
      ).toMatchObject({ type: "uncertain" });
    } finally {
      client.dispose();
      for (const sock of openSockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(delayedDir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });
});

describe("resolveHerdrCoreSocketPath", () => {
  it("falls back to ~/.local/state/herdr-core/<session>/<session>.sock when XDG_RUNTIME_DIR is unset (macOS)", () => {
    expect(resolveHerdrCoreSocketPath({ home: "/Users/alice", env: {} })).toBe(
      "/Users/alice/.local/state/herdr-core/default/default.sock",
    );
    expect(
      resolveHerdrCoreSocketPath({ home: "/Users/alice", env: { HC_SESSION: "work" } }),
    ).toBe("/Users/alice/.local/state/herdr-core/work/work.sock");
    expect(
      resolveHerdrCoreSocketPath({
        home: "/Users/alice",
        env: { XDG_STATE_HOME: "/custom/state", HC_SESSION: "dev" },
      }),
    ).toBe("/custom/state/herdr-core/dev/dev.sock");
  });

  it("prefers explicit socketPath, then HC_SOCKET, then XDG_RUNTIME_DIR", () => {
    expect(
      resolveHerdrCoreSocketPath({
        home: "/Users/alice",
        socketPath: "~/custom.sock",
        env: { HC_SOCKET: "/env/hc.sock", XDG_RUNTIME_DIR: "/run/user/1000" },
      }),
    ).toBe("/Users/alice/custom.sock");
    expect(
      resolveHerdrCoreSocketPath({
        home: "/Users/alice",
        env: { HC_SOCKET: "~/env/hc.sock", XDG_RUNTIME_DIR: "/run/user/1000" },
      }),
    ).toBe("/Users/alice/env/hc.sock");
    expect(
      resolveHerdrCoreSocketPath({
        home: "/Users/alice",
        env: { XDG_RUNTIME_DIR: "/run/user/1000", HC_SESSION: "work" },
      }),
    ).toBe("/run/user/1000/herdr-core/work.sock");
  });
});

describe("herdr-core remote workspace machine dimension (issue #154 Fix A)", () => {
  let fake: FakeHerdrCore;
  let tempDir: string;

  beforeEach(async () => {
    fake = await FakeHerdrCore.create();
    tempDir = await mkdtemp(join(tmpdir(), "hc-remote-ws-"));
  });

  afterEach(async () => {
    await fake.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("separates local and remote terminals in the same space/tab into distinct workspaces and tabs with isolated labels", async () => {
    const rawSpaceHash = "sp0123456789abcdef";
    const rawTabHash = "tb0123456789abcdef";
    fake
      .on("doc.get", () => ({
        value: {
          spaces: [{ id: "default", name: "Local Default", tabs: [{ id: "main", name: "Local Main" }] }],
        },
      }))
      .on("terminal.list", () => ({
        terminals: [
          {
            address: "t1",
            pid: 100,
            cwd: "/Users/alice/local-app",
            state: "live",
            turn: 1,
            labels: { "herdr.space": "default", "herdr.tab": "main" },
            status: { app: "claude-code", state: "idle" },
            foreground: { pid: 101, name: "claude", argv: ["claude"], cwd: "/Users/alice/local-app" },
          },
          {
            address: "homelab/t3",
            pid: 200,
            cwd: "/home/alice/remote-app",
            state: "live",
            turn: 2,
            labels: { "herdr.space": "default", "herdr.tab": "main" },
            status: { app: "claude-code", state: "working" },
            foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/home/alice/remote-app" },
          },
          {
            address: "de/t4",
            pid: 300,
            cwd: "/srv/de-app",
            state: "live",
            turn: 0,
            labels: {},
            status: null,
            foreground: { pid: 300, name: "zsh", argv: ["-zsh"], cwd: "/srv/de-app" },
          },
          {
            address: "t2",
            pid: 400,
            cwd: "/Users/alice/local-hash",
            state: "live",
            turn: 0,
            labels: { "herdr.space": rawSpaceHash, "herdr.tab": rawTabHash, where: "Local Hash / Tab L" },
            status: null,
            foreground: { pid: 400, name: "zsh", argv: ["-zsh"], cwd: "/Users/alice/local-hash" },
          },
          {
            address: "homelab/t5",
            pid: 500,
            cwd: "/home/alice/remote-hash",
            state: "live",
            turn: 0,
            labels: { "herdr.space": rawSpaceHash, "herdr.tab": rawTabHash, where: "Remote Hash / Tab R" },
            status: null,
            foreground: { pid: 500, name: "zsh", argv: ["-zsh"], cwd: "/home/alice/remote-hash" },
          },
        ],
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const workspaces = WorkspaceListResultSchema.parse(await client.request("workspace.list"));
    const tabs = TabListResultSchema.parse(await client.request("tab.list"));
    const panes = PaneListResultSchema.parse(await client.request("pane.list"));
    const agents = AgentListResultSchema.parse(await client.request("agent.list"));

    // Local workspace IDs stay unchanged; remote terminals get hc:<machine>/ws:<spaceId>
    const wsById = new Map(workspaces.workspaces.map((w) => [w.workspace_id, w]));
    expect([...wsById.keys()].sort()).toEqual([
      "hc:de/ws:default",
      "hc:homelab/ws:default",
      `hc:homelab/ws:${rawSpaceHash}`,
      "hc:ws:default",
      `hc:ws:${rawSpaceHash}`,
    ]);
    expect(wsById.get("hc:ws:default")).toMatchObject({
      label: "Local Default",
      pane_count: 1,
      active_tab_id: "hc:tab:default:main",
      agent_status: "idle",
    });
    expect(wsById.get("hc:homelab/ws:default")).toMatchObject({
      label: "default",
      pane_count: 1,
      active_tab_id: "hc:homelab/tab:default:main",
      agent_status: "working",
    });
    expect(wsById.get("hc:de/ws:default")).toMatchObject({
      label: "default",
      pane_count: 1,
      active_tab_id: "hc:de/tab:default:main",
      agent_status: "unknown",
    });
    // `where` labels stay isolated per machine even when raw space/tab hashes match
    expect(wsById.get(`hc:ws:${rawSpaceHash}`)?.label).toBe("Local Hash");
    expect(wsById.get(`hc:homelab/ws:${rawSpaceHash}`)?.label).toBe("Remote Hash");

    const tabById = new Map(tabs.tabs.map((t) => [t.tab_id, t]));
    expect(tabById.get("hc:tab:default:main")).toMatchObject({ workspace_id: "hc:ws:default", label: "Local Main", pane_count: 1 });
    expect(tabById.get("hc:homelab/tab:default:main")).toMatchObject({ workspace_id: "hc:homelab/ws:default", pane_count: 1 });
    expect(tabById.get("hc:de/tab:default:main")).toMatchObject({ workspace_id: "hc:de/ws:default", pane_count: 1 });
    expect(tabById.get(`hc:tab:${rawSpaceHash}:${rawTabHash}`)?.label).toBe("Tab L");
    expect(tabById.get(`hc:homelab/tab:${rawSpaceHash}:${rawTabHash}`)?.label).toBe("Tab R");

    expect(panes.panes.find((p) => p.pane_id === "hc:t1")).toMatchObject({
      workspace_id: "hc:ws:default",
      tab_id: "hc:tab:default:main",
    });
    expect(panes.panes.find((p) => p.pane_id === "hc:homelab/t3")).toMatchObject({
      workspace_id: "hc:homelab/ws:default",
      tab_id: "hc:homelab/tab:default:main",
    });
    expect(agents.agents.find((a) => a.pane_id === "hc:homelab/t3")).toMatchObject({
      workspace_id: "hc:homelab/ws:default",
      tab_id: "hc:homelab/tab:default:main",
    });
  });

  it("routes tab.create and agent.start to the machine encoded in workspace_id, and keeps local/old IDs local", async () => {
    let nextNum = 10;
    const killed: string[] = [];
    let forceBadRemoteAddress = false;
    fake
      .on("terminal.run", (p) => {
        const machine = typeof p.on === "string" ? p.on : null;
        const addr = machine && !forceBadRemoteAddress ? `${machine}/t${nextNum++}` : `t${nextNum++}`;
        const labels = (p.labels as Record<string, string>) ?? {};
        return {
          address: addr,
          pid: 600 + nextNum,
          cwd: typeof p.cwd === "string" ? p.cwd : machine ? `/home/alice` : "/Users/alice",
          state: "live",
          turn: 0,
          labels,
          status: null,
          foreground: { pid: 700 + nextNum, name: "zsh", argv: ["-zsh"], cwd: typeof p.cwd === "string" ? p.cwd : "/home/alice" },
        };
      })
      .on("terminal.kill", (p) => {
        killed.push(String(p.terminal));
        return { ok: true };
      })
      .on("terminal.get", (p) => {
        if (p.terminal === "homelab/t50") {
          return {
            address: "homelab/t50",
            pid: 900,
            cwd: "/home/alice/repo",
            state: "live",
            turn: 0,
            labels: { "herdr.space": "repo", "herdr.tab": "tb-init" },
            status: null,
            foreground: { pid: 900, name: "zsh", argv: ["-zsh"], cwd: "/home/alice/repo" },
          };
        }
        throw { kind: "not_found", message: "not found" };
      })
      .on("terminal.label", () => ({ ok: true }))
      .on("terminal.attach", () => ({ channel: 11, automatic_input: true }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });

    // 1. Remote workspace tab.create passes `on: "homelab"` and returns remote workspace/tab/pane IDs
    const remoteTab = TabCreatedResultSchema.parse(
      await client.request("tab.create", { workspace_id: "hc:homelab/ws:default" }),
    );
    expect(remoteTab.tab.workspace_id).toBe("hc:homelab/ws:default");
    expect(remoteTab.tab.tab_id).toMatch(/^hc:homelab\/tab:default:tb[0-9a-f]{32}$/);
    expect(remoteTab.root_pane).toMatchObject({
      pane_id: "hc:homelab/t10",
      terminal_id: "hc:homelab/t10",
      workspace_id: "hc:homelab/ws:default",
      tab_id: remoteTab.tab.tab_id,
    });
    const remoteRun = fake.calls.filter((c) => c.method === "terminal.run").at(-1);
    expect(remoteRun?.params).toMatchObject({
      on: "homelab",
      keep: true,
      outlive_parent: true,
      labels: { "herdr.space": "default", "herdr.tab": expect.stringMatching(/^tb[0-9a-f]{32}$/) },
    });

    // 2. Local workspace tab.create (and legacy bare spaceId) omits `on`
    const localTab = TabCreatedResultSchema.parse(
      await client.request("tab.create", { workspace_id: "hc:ws:default", cwd: "/Users/alice/repo" }),
    );
    expect(localTab.tab.workspace_id).toBe("hc:ws:default");
    expect(localTab.tab.tab_id).toMatch(/^hc:tab:default:tb[0-9a-f]{32}$/);
    expect(localTab.root_pane.pane_id).toBe("hc:t11");
    const localRun = fake.calls.filter((c) => c.method === "terminal.run").at(-1);
    expect(localRun?.params).not.toHaveProperty("on");

    const bareTab = TabCreatedResultSchema.parse(await client.request("tab.create", { workspace_id: "default" }));
    expect(bareTab.tab.workspace_id).toBe("hc:ws:default");
    expect(fake.calls.filter((c) => c.method === "terminal.run").at(-1)?.params).not.toHaveProperty("on");

    // 3. Invalid remote workspace ID fails with invalid_params and zero terminal.run calls
    const runCountBeforeInvalid = fake.calls.filter((c) => c.method === "terminal.run").length;
    await expect(client.request("tab.create", { workspace_id: "hc:../bad/ws:default" })).rejects.toMatchObject({
      code: "invalid_params",
    });
    await expect(client.request("tab.create", { workspace_id: "hc:a/b/ws:default" })).rejects.toMatchObject({
      code: "invalid_params",
    });
    expect(fake.calls.filter((c) => c.method === "terminal.run")).toHaveLength(runCountBeforeInvalid);

    // 4. If daemon ignores `on` and returns a local address, clean up the stray terminal and throw
    forceBadRemoteAddress = true;
    await expect(client.request("tab.create", { workspace_id: "hc:homelab/ws:default" })).rejects.toMatchObject({
      code: "hc_error",
    });
    expect(killed).toContain("t13");
    forceBadRemoteAddress = false;

    // 5. agent.start without pane_id routes `on` from remote workspace_id and rejects mismatched machines
    const remoteAgent = AgentStartedResultSchema.parse(
      await client.request("agent.start", {
        kind: "claude",
        name: "rem-claude",
        workspace_id: "hc:homelab/ws:repo",
        cwd: "/home/alice/repo",
      }),
    );
    expect(remoteAgent.agent).toMatchObject({
      pane_id: "hc:homelab/t14",
      workspace_id: "hc:homelab/ws:repo",
      tab_id: "hc:homelab/tab:repo:main",
    });
    expect(fake.calls.filter((c) => c.method === "terminal.run").at(-1)?.params).toMatchObject({ on: "homelab" });

    await expect(
      client.request("agent.start", {
        kind: "claude",
        workspace_id: "hc:ws:repo",
        tab_id: "hc:homelab/tab:repo:main",
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });

    // 6. agent.start in-place with remote pane_id returns remote workspace_id and tab_id
    const inPlaceRemote = AgentStartedResultSchema.parse(
      await client.request("agent.start", { kind: "claude", pane_id: "hc:homelab/t50" }),
    );
    expect(inPlaceRemote.agent).toMatchObject({
      pane_id: "hc:homelab/t50",
      workspace_id: "hc:homelab/ws:repo",
      tab_id: "hc:homelab/tab:repo:tb-init",
    });
  });

  it("isolates workspace.close and tab.close by machine so local closes never kill remote terminals and vice versa", async () => {
    const live = [
      { address: "t1", state: "live", labels: { "herdr.space": "default", "herdr.tab": "main" } },
      { address: "homelab/t2", state: "live", labels: { "herdr.space": "default", "herdr.tab": "main" } },
      { address: "de/t3", state: "live", labels: { "herdr.space": "default", "herdr.tab": "main" } },
    ];
    const killed: string[] = [];
    fake
      .on("terminal.list", () => ({ terminals: live }))
      .on("terminal.kill", (p) => {
        killed.push(String(p.terminal));
        return { ok: true };
      });

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });

    await client.request("workspace.close", { workspace_id: "hc:ws:default" });
    expect(killed).toEqual(["t1"]);

    killed.length = 0;
    await client.request("workspace.close", { workspace_id: "hc:homelab/ws:default" });
    expect(killed).toEqual(["homelab/t2"]);

    killed.length = 0;
    await client.request("tab.close", { tab_id: "hc:tab:default:main" });
    expect(killed).toEqual(["t1"]);

    killed.length = 0;
    await client.request("tab.close", { tab_id: "hc:de/tab:default:main" });
    expect(killed).toEqual(["de/t3"]);
  });

  it("emits remote workspace_id on observer finished events for remote terminals", async () => {
    fake.on("events.subscribe", () => ({
      seq: 1,
      terminals: [
        {
          address: "homelab/t9",
          pid: 901,
          cwd: "/home/alice/repo",
          state: "live",
          turn: 1,
          labels: { "herdr.space": "default", "herdr.tab": "main" },
          status: { app: "claude-code", state: "idle" },
          foreground: { pid: 902, name: "claude", argv: ["claude"], cwd: "/home/alice/repo" },
        },
      ],
    }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    const sub = client.subscribe([{ type: "pane.agent_detected" }]);
    const iter = sub[Symbol.asyncIterator]();

    const connected = await iter.next();
    expect(connected.value?.event).toBe("observer.connected");

    fake.pushNotification("event", { seq: 2, terminal: "homelab/t9", type: "finished", data: {} });
    const ev = await iter.next();
    expect(ev.value).toMatchObject({
      event: "pane.agent_detected",
      data: {
        pane_id: "hc:homelab/t9",
        workspace_id: "hc:homelab/ws:default",
        released: true,
      },
    });
    sub.close();
  });

  it("hcStatus() and ping() keep liveTerminals local-only and expose cached remoteTerminals separately without extra RPCs (QA-19)", async () => {
    fake
      .on("server.status", () => ({ version: "0.2.0", live: 7 }))
      .on("terminal.list", () => ({
        terminals: [
          { address: "t1", pid: 100, cwd: "/repo", state: "live", labels: {} },
          { address: "homelab/t1", pid: 201, cwd: "/srv/a", state: "live", labels: {} },
          { address: "homelab/t2", pid: 202, cwd: "/srv/b", state: "live", labels: {} },
          { address: "de/t3", pid: 203, cwd: "/srv/c", state: "live", labels: {} },
        ],
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    try {
      // 1. Cold (no cached snapshot): remoteTerminals is omitted (unknown), not 0.
      const cold = await client.hcStatus();
      expect(cold.liveTerminals).toBe(7);
      expect(cold.remoteTerminals).toBeUndefined();

      // 2. Populate snapshot cache via listPanes().
      await client.listPanes();
      const listCallsBefore = fake.calls.filter((c) => c.method === "terminal.list").length;

      // 3. Warm: hcStatus() & ping() expose remoteTerminals=3 from cache with zero additional terminal.list RPCs.
      const warm = await client.hcStatus();
      expect(warm.liveTerminals).toBe(7);
      expect(warm.remoteTerminals).toBe(3);
      const pong = PingResultSchema.parse(await client.ping());
      expect(pong.capabilities).toMatchObject({
        backend: "herdr-core",
        liveTerminals: 7,
        remoteTerminals: 3,
      });
      expect(fake.calls.filter((c) => c.method === "terminal.list").length).toBe(listCallsBefore);
    } finally {
      client.dispose();
    }
  });

  it("guards pane.send_keys against finished terminals and expected_pid mismatch when requested (#271 P0-3)", async () => {
    let state: "live" | "finished" = "live";
    let fgPid = 702;
    fake
      .on("terminal.get", () => ({
        address: "t1",
        pid: 700,
        cwd: "/repo",
        state,
        turn: 1,
        labels: { "herdr.space": "repo", "herdr.tab": "1" },
        status: { app: "claude-code", state: "working" },
        foreground: { pid: fgPid, name: "claude", argv: ["claude"], cwd: "/repo" },
      }))
      .on("terminal.keys", () => ({ ok: true }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    try {
      const keyCalls = () => fake.calls.filter((c) => c.method === "terminal.keys");

      // Zero-key probe succeeds without sending any terminal.keys RPC.
      await expect(
        client.request("pane.send_keys", { pane_id: "hc:t1", keys: [], check_writable: true, expected_pid: 702 }),
      ).resolves.toEqual({ type: "ok" });
      expect(keyCalls()).toEqual([]);

      // PID mismatch refuses with process_changed and zero writes.
      fgPid = 799;
      await expect(
        client.request("pane.send_keys", { pane_id: "hc:t1", keys: ["esc"], check_writable: true, expected_pid: 702 }),
      ).rejects.toMatchObject({ code: "process_changed" });
      expect(keyCalls()).toEqual([]);

      // Finished terminal refuses with pane_not_found and zero writes.
      fgPid = 702;
      state = "finished";
      await expect(
        client.request("pane.send_keys", { pane_id: "hc:t1", keys: ["esc"], check_writable: true, expected_pid: 702 }),
      ).rejects.toMatchObject({ code: "pane_not_found" });
      expect(keyCalls()).toEqual([]);

      // Live terminal with matching PID sends keys once.
      state = "live";
      await expect(
        client.request("pane.send_keys", { pane_id: "hc:t1", keys: ["esc"], check_writable: true, expected_pid: 702 }),
      ).resolves.toEqual({ type: "ok" });
      expect(keyCalls().map((c) => c.params)).toEqual([{ terminal: "t1", keys: ["esc"] }]);
    } finally {
      client.dispose();
    }
  });

  it("enforces live expected_pid in pane.send_text (match, mismatch, read failure, finished/missing PID, and invalid_params write zero frames)", async () => {
    let mode: "match" | "mismatch" | "missing-pid" | "finished" | "rpc-fail" = "match";
    fake
      .on("terminal.get", () => {
        if (mode === "rpc-fail") {
          throw { code: -32000, message: "terminal.get failed", data: { kind: "internal" } };
        }
        if (mode === "finished") {
          return { address: "t6", cols: 160, rows: 48, state: "finished", labels: {} };
        }
        if (mode === "missing-pid") {
          return { address: "t6", cols: 160, rows: 48, state: "live", labels: {} };
        }
        const fgPid = mode === "match" ? 7070 : 8080;
        return {
          address: "t6",
          pid: 100,
          cols: 160,
          rows: 48,
          state: "live",
          labels: {},
          foreground: { pid: fgPid, name: "claude", argv: ["claude"], cwd: "/repo" },
        };
      })
      .on("terminal.attach", () => ({
        channel: 9,
        automatic_input: true,
        resize_notifications: false,
        terminal: { address: "t6", cols: 160, rows: 48, state: "live", labels: {} },
      }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    try {
      // 1. Matching live foreground PID writes cleanly (both bracketed and literal) with one terminal.get per call.
      await client.request("pane.send_text", {
        pane_id: "hc:t6",
        text: "/tmp/img.png",
        bracketed: true,
        expected_pid: 7070,
      });
      await client.request("pane.send_text", {
        pane_id: "hc:t6",
        text: "hello",
        bracketed: false,
        expected_pid: 7070,
      });
      expect(fake.calls.filter((c) => c.method === "terminal.get")).toHaveLength(2);
      expect(
        fake.frames
          .filter((f) => f.channel === 9 && f.kind === HC_FRAME_KIND.AUTOMATIC_INPUT)
          .map((f) => f.payload.toString("utf8")),
      ).toEqual(["\x1b[200~/tmp/img.png\x1b[201~", "hello"]);

      const framesBefore = fake.frames.length;
      const attachesBefore = fake.calls.filter((c) => c.method === "terminal.attach").length;

      // 2. Mismatched live PID rejects with `process_changed` and writes zero frames.
      mode = "mismatch";
      await expect(
        client.request("pane.send_text", {
          pane_id: "hc:t6",
          text: "/tmp/img2.png",
          bracketed: true,
          expected_pid: 7070,
        }),
      ).rejects.toMatchObject({ code: "process_changed" });
      await expect(
        client.request("pane.send_text", {
          pane_id: "hc:t6",
          text: "no-write",
          bracketed: false,
          expected_pid: 7070,
        }),
      ).rejects.toMatchObject({ code: "process_changed" });
      expect(fake.frames.length).toBe(framesBefore);
      expect(fake.calls.filter((c) => c.method === "terminal.attach").length).toBe(attachesBefore);

      // 3. Missing foreground PID, finished terminal, and RPC failure all reject with zero frames written.
      mode = "missing-pid";
      await expect(
        client.request("pane.send_text", {
          pane_id: "hc:t6",
          text: "/tmp/missing.png",
          bracketed: true,
          expected_pid: 7070,
        }),
      ).rejects.toMatchObject({ code: "process_changed" });

      mode = "finished";
      await expect(
        client.request("pane.send_text", {
          pane_id: "hc:t6",
          text: "/tmp/finished.png",
          bracketed: true,
          expected_pid: 7070,
        }),
      ).rejects.toMatchObject({ code: "pane_not_found" });

      mode = "rpc-fail";
      await expect(
        client.request("pane.send_text", {
          pane_id: "hc:t6",
          text: "/tmp/fail.png",
          bracketed: true,
          expected_pid: 7070,
        }),
      ).rejects.toThrow("terminal.get failed");
      expect(fake.frames.length).toBe(framesBefore);
      expect(fake.calls.filter((c) => c.method === "terminal.attach").length).toBe(attachesBefore);

      // 4. Invalid expected_pid rejects with `invalid_params` without writing frames.
      mode = "match";
      await expect(
        client.sendText("hc:t6", "/tmp/bad.png", { expectedPid: 0 }, true),
      ).rejects.toMatchObject({ code: "invalid_params" });
      expect(fake.frames.length).toBe(framesBefore);
    } finally {
      client.dispose();
    }
  });

  it("classifies local unreported Claude bypassPermissions startup warning as blocked via screen fallback without affecting remote, reported, or non-blocked panes", async () => {
    const bypassScreen = [
      "WARNING: Claude Code running in Bypass Permissions mode",
      "",
      "In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.",
      "By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.",
      "",
      "❯ No, exit",
      "  Yes, I accept",
      "",
      "enter to confirm · esc to cancel",
    ].join("\n");

    let screenMode: "bypass" | "loading" | "error" = "bypass";
    const readAddrs: string[] = [];

    fake
      .on("terminal.get", (p) => {
        if (p.terminal === "t23") {
          return {
            address: "t23",
            pid: 500,
            cwd: "/repo",
            state: "live",
            turn: 0,
            reported: false,
            title: "claude",
            labels: { "herdr.space": "sp1", "herdr.tab": "tb1", "paseo.name": "paseo-1d2e92" },
            status: null,
            foreground: {
              pid: 501,
              name: "claude",
              argv: ["claude", "--permission-mode", "bypassPermissions"],
              cwd: "/repo",
            },
          };
        }
        if (p.terminal === "t24") {
          return {
            address: "t24",
            pid: 600,
            cwd: "/repo",
            state: "live",
            turn: 1,
            reported: true,
            title: "claude",
            labels: { "herdr.space": "sp1", "herdr.tab": "tb2", "paseo.name": "paseo-reported" },
            status: { app: "claude-code", state: "idle" },
            foreground: { pid: 601, name: "claude", argv: ["claude"], cwd: "/repo" },
          };
        }
        if (p.terminal === "homelab/t25") {
          return {
            address: "homelab/t25",
            pid: 700,
            cwd: "/srv/repo",
            state: "live",
            turn: 0,
            reported: false,
            title: "claude",
            labels: { "herdr.space": "sp1", "herdr.tab": "tb3" },
            status: null,
            foreground: {
              pid: 701,
              name: "claude",
              argv: ["claude", "--permission-mode", "bypassPermissions"],
              cwd: "/srv/repo",
            },
          };
        }
        throw { kind: "not_found", message: "not found" };
      })
      .on("terminal.read", (p) => {
        readAddrs.push(String(p.terminal));
        if (screenMode === "error") throw { kind: "internal", message: "read failed" };
        if (screenMode === "loading") return { text: "Starting Claude Code...", complete: true, how: "screen" };
        return { text: `\u001b[31m${bypassScreen}\u001b[0m`, complete: true, how: "screen" };
      });

    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      home: tempDir,
      env: {},
      snapshotCacheTtlMs: 0,
    });

    try {
      // 1. Local unreported Claude pane showing bypass startup warning -> blocked (so launchAgent succeeds instead of timing out).
      const blocked = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t23" }));
      expect(blocked.agent.agent).toBe("claude");
      expect(blocked.agent.agent_status).toBe("blocked");
      expect(blocked.agent.interactive_ready).toBe(false);
      expect(blocked.agent.screen_detection_skipped).toBe(false);
      expect(readAddrs).toEqual(["t23"]);

      // 2. Non-blocked loading screen and terminal.read failure both stay fail-closed ("unknown").
      screenMode = "loading";
      const loading = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t23" }));
      expect(loading.agent.agent_status).toBe("unknown");

      screenMode = "error";
      const failedRead = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t23" }));
      expect(failedRead.agent.agent_status).toBe("unknown");

      // 3. Reported OSC 7501 panes and remote panes NEVER issue terminal.read for status probing.
      const readsBefore = readAddrs.length;
      const reported = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t24" }));
      expect(reported.agent.agent_status).toBe("idle");
      const remote = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:homelab/t25" }));
      expect(remote.agent.agent_status).toBe("unknown");
      expect(readAddrs.length).toBe(readsBefore);
    } finally {
      client.dispose();
    }
  });

  it("classifies OSC 7501 blocked/auth as working while agy shows its Signing in... spinner, while keeping real login menus and read errors blocked", async () => {
    const signingInScreen = [
      "     ▄▀▀▄",
      "    ▀▀▀▀▀▀",
      "   ▀▀▀▀▀▀▀▀",
      "  ▄▀▀    ▀▀▄",
      " ▄▀▀      ▀▀▄",
      " Welcome to the Antigravity CLI. You are currently not signed in.",
      " ⣷  Signing in...",
    ].join("\n");
    const loginMenuScreen = loadStaticTuiFixture("agy", "login-prompt").screen;
    const trustPromptScreen = loadStaticTuiFixture("agy", "trust-prompt").screen;

    // Shared helper + tmux classifier parity
    expect(classifyAuthScreen("agy", signingInScreen)).toBe("in_progress");
    expect(classifyAuthScreen("agy", loginMenuScreen)).toBe("prompt");
    expect(classifyAuthScreen("agy", trustPromptScreen)).toBe("prompt");
    expect(classifyAuthScreen("agy", "Sign in failed")).toBe("unconfirmed");
    expect(classifyTmuxScreenStatus("agy", signingInScreen)).toEqual({ status: "working", rule: "braille_spinner" });
    expect(classifyTmuxScreenStatus("agy", loginMenuScreen)).toEqual({ status: "blocked", rule: "selection_menu" });

    let screenMode: "signing_in" | "login_menu" | "error" = "signing_in";
    const readAddrs: string[] = [];

    fake
      .on("terminal.get", (p) => {
        if (p.terminal === "t30") {
          return {
            address: "t30",
            pid: 500,
            cwd: "/repo",
            state: "live",
            turn: 0,
            reported: true,
            title: "agy",
            labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
            status: { app: "antigravity", kind: "auth", msg: "Sign in required", state: "blocked" },
            foreground: { pid: 501, name: "agy", argv: ["agy", "--model", "gemini-4-neon"], cwd: "/repo" },
          };
        }
        if (p.terminal === "t31") {
          return {
            address: "t31",
            pid: 600,
            cwd: "/repo",
            state: "live",
            turn: 1,
            reported: true,
            title: "agy",
            labels: { "herdr.space": "sp1", "herdr.tab": "tb2" },
            status: { app: "antigravity", kind: "approval", msg: "Approval required", state: "blocked" },
            foreground: { pid: 601, name: "agy", argv: ["agy"], cwd: "/repo" },
          };
        }
        throw { kind: "not_found", message: "not found" };
      })
      .on("terminal.read", (p) => {
        readAddrs.push(String(p.terminal));
        if (screenMode === "error") throw { kind: "internal", message: "read failed" };
        if (screenMode === "login_menu") return { text: loginMenuScreen, complete: true, how: "screen" };
        return { text: `\u001b[90m${signingInScreen}\u001b[0m`, complete: true, how: "screen" };
      });

    const client = createHerdrCoreClient({
      socketPath: fake.socketPath,
      home: tempDir,
      env: {},
      snapshotCacheTtlMs: 0,
    });

    try {
      // 1. Automatic sign-in verification spinner -> working (not blocked, not interactive_ready).
      const signingIn = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t30" }));
      expect(signingIn.agent.agent).toBe("agy");
      expect(signingIn.agent.agent_status).toBe("working");
      expect(signingIn.agent.interactive_ready).toBe(false);
      expect(readAddrs).toEqual(["t30"]);

      // 2. Real interactive login menu -> stays blocked.
      screenMode = "login_menu";
      const loginPrompt = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t30" }));
      expect(loginPrompt.agent.agent_status).toBe("blocked");

      // 3. Unreadable screen -> fail closed to blocked.
      screenMode = "error";
      const readFailed = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t30" }));
      expect(readFailed.agent.agent_status).toBe("blocked");

      // 4. Non-auth blocked (tool approval) -> stays blocked without extra terminal.read RPC.
      const readsBefore = readAddrs.length;
      const approval = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t31" }));
      expect(approval.agent.agent_status).toBe("blocked");
      expect(readAddrs.length).toBe(readsBefore);
    } finally {
      client.dispose();
    }
  });
});

describe("what a blocked terminal waits for (OSC 7501 kind)", () => {
  it("sets blocked_on for local and remote terminals without reading the screen, and keeps the message out of the title", async () => {
    const term = (address: string, status: Record<string, unknown>) => ({
      address,
      pid: 100,
      cwd: "/repo",
      state: "live",
      turn: 1,
      reported: true,
      labels: { "herdr.space": "default", "herdr.tab": "main" },
      status: { app: "claude-code", state: "blocked", ...status },
      foreground: { pid: 101, name: "claude", argv: ["claude"], cwd: "/repo" },
    });
    let reads = 0;
    fake
      .on("terminal.list", () => ({
        terminals: [
          term("t1", { kind: "question", msg: "answer: Which database? (SQLite · Postgres)" }),
          term("homelab/t2", { kind: "question", msg: "answer: Which database? (SQLite · Postgres)" }),
          term("homelab/t3", { kind: "permission", msg: "approve Bash: rm -rf canary-dir" }),
          term("t4", { msg: "waiting for something" }),
        ],
        machines: [],
      }))
      .on("terminal.read", () => {
        reads++;
        return { text: "", complete: true, how: "screen" };
      });
    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {} });
    try {
      const { agents } = AgentListResultSchema.parse(await client.request("agent.list"));
      expect(agents.map((a) => [a.terminal_id, a.agent_status, a.blocked_on, a.title])).toEqual([
        ["hc:t1", "blocked", "question", null],
        ["hc:homelab/t2", "blocked", "question", null],
        ["hc:homelab/t3", "blocked", "approval", null],
        ["hc:t4", "blocked", undefined, null],
      ]);
      expect(reads).toBe(0);
    } finally {
      client.dispose();
    }
  });
});

describe("sign-in blocked reports (OSC 7501 blocked/auth)", () => {
  const SPINNER = " ⣷  Signing in...";
  const BANNER = " Welcome to the Antigravity CLI. You are currently not signed in.";

  function authTerm(over: Record<string, unknown> = {}) {
    return {
      address: "t40",
      pid: 700,
      cwd: "/repo",
      state: "live",
      turn: 0,
      reported: true,
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      status: { app: "antigravity", kind: "auth", msg: "Sign in required", state: "blocked" },
      foreground: { pid: 701, name: "agy", argv: ["agy"], cwd: "/repo" },
      ...over,
    };
  }

  it("treats only a live spinner as a running sign-in", () => {
    expect(classifyAuthScreen("agy", `${BANNER}\n${SPINNER}`)).toBe("in_progress");
    expect(classifyAuthScreen("agy", loadStaticTuiFixture("agy", "login-prompt").screen)).toBe("prompt");
    for (const screen of [
      BANNER,
      `${SPINNER}\n Press Esc to go back`,
      ` Open https://accounts.example.test/auth to continue\n${SPINNER}`,
      ` Enter the authorization code shown in your browser\n${SPINNER}`,
      ` Sign in failed\n${SPINNER}`,
      ` Retrying\n${SPINNER}`,
    ]) {
      expect(classifyAuthScreen("agy", screen), screen).toBe("unconfirmed");
    }
  });

  it("marks a sign-in block unconfirmed unless an input menu is on screen", async () => {
    let screen: string | null = BANNER;
    fake
      .on("terminal.get", () => authTerm())
      .on("terminal.read", () => {
        if (screen === null) throw { kind: "internal", message: "read failed" };
        return { text: screen, complete: true, how: "screen" };
      });
    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 0 });
    const get = async () => AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t40" })).agent;
    try {
      expect(await get()).toMatchObject({ agent_status: "blocked", blocked_unconfirmed: true });
      screen = null;
      expect(await get()).toMatchObject({ agent_status: "blocked", blocked_unconfirmed: true });
      screen = loadStaticTuiFixture("agy", "login-prompt").screen;
      const menu = await get();
      expect(menu.agent_status).toBe("blocked");
      expect(menu.blocked_unconfirmed).toBeUndefined();
      screen = `${BANNER}\n${SPINNER}`;
      const signingIn = await get();
      expect(signingIn.agent_status).toBe("working");
      expect(signingIn.blocked_unconfirmed).toBeUndefined();
    } finally {
      client.dispose();
    }
  });

  /** A subscription over one sign-in terminal, with a screen the test can change without any daemon event. */
  async function subscribeToSignIn(initialScreen: string) {
    const state = { screen: initialScreen as string | null, reads: 0 };
    fake
      .on("events.subscribe", () => ({ seq: 1, terminals: [authTerm()] }))
      .on("terminal.read", () => {
        state.reads++;
        if (state.screen === null) throw { kind: "internal", message: "read failed" };
        return { text: state.screen, complete: true, how: "screen" };
      });
    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 0 });
    const sub = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t40" }, { type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });
    const statuses: unknown[] = [];
    const pump = (async () => {
      for (let next = await iter.next(); !next.done; next = await iter.next()) {
        const event = next.value as SubscriptionEventEnvelope;
        if (event.event === "pane.agent_status_changed") statuses.push((event.data as { agent_status: string }).agent_status);
      }
    })();
    const close = async () => {
      sub.close();
      await pump;
      client.dispose();
    };
    return { state, statuses, close };
  }
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("re-probes a downgraded terminal and reports a login menu that brought no daemon event", async () => {
    const { state, statuses, close } = await subscribeToSignIn(`${BANNER}\n${SPINNER}`);
    try {
      await vi.waitFor(() => expect(statuses).toEqual(["working"]), { timeout: 3_000 });
      // An unreadable screen proves nothing: nothing is emitted and it asks again.
      const before = state.reads;
      state.screen = null;
      await vi.waitFor(() => expect(state.reads).toBeGreaterThan(before), { timeout: 3_000 });
      await wait(100);
      expect(statuses).toEqual(["working"]);
      state.screen = loadStaticTuiFixture("agy", "login-prompt").screen;
      await vi.waitFor(() => expect(statuses).toEqual(["working", "blocked"]), { timeout: 3_000 });
      // No longer downgraded: the timer stops.
      const settled = state.reads;
      await wait(1_300);
      expect(state.reads).toBe(settled);
    } finally {
      await close();
    }
  });

  it("probes a listed login menu once and keeps no timer for it", async () => {
    const { state, statuses, close } = await subscribeToSignIn(loadStaticTuiFixture("agy", "login-prompt").screen);
    try {
      await wait(1_300);
      expect(state.reads).toBe(1);
      expect(statuses).toEqual([]);
    } finally {
      await close();
    }
  });

  it.each([
    ["the status changes", { type: "status", data: { status: { app: "antigravity", state: "idle" } } }],
    ["the agent exits to the shell", { type: "foreground", data: { pid: 700, name: "zsh", argv: ["-zsh"], cwd: "/repo" } }],
    ["the terminal finishes", { type: "finished", data: {} }],
  ])("stops re-probing when %s", async (_name, event) => {
    // Every timer that fires reaches the translator as a `recheck`, whether or not it goes on to read the screen.
    const observer = HerdrCoreObserver.prototype as unknown as { translateNotification(params: { type?: string }): Promise<unknown> };
    const translate = vi.spyOn(observer, "translateNotification");
    const rechecks = () => translate.mock.calls.filter(([params]) => params.type === "recheck").length;
    const { state, close } = await subscribeToSignIn(`${BANNER}\n${SPINNER}`);
    try {
      await vi.waitFor(() => expect(state.reads).toBeGreaterThan(0), { timeout: 3_000 });
      fake.pushNotification("event", { terminal: "t40", ...event });
      await wait(200);
      const settled = rechecks();
      await wait(1_300);
      expect(rechecks()).toBe(settled);
    } finally {
      await close();
      translate.mockRestore();
    }
  });

  it("bounds the re-probe timers per process and arms none after the subscription closed", () => {
    vi.useFakeTimers();
    try {
      let fired = 0;
      const timers = new HcAuthRechecks(() => fired++);
      const run = (pid: number, times: number) => {
        for (let i = 0; i < times; i++) {
          timers.arm("t40", pid);
          timers.arm("t40", pid);
          vi.advanceTimersByTime(1_000);
        }
      };
      run(701, 100);
      expect(fired).toBe(60);
      run(702, 2);
      expect(fired).toBe(62);
      timers.arm("t40", 703);
      timers.dispose();
      expect(vi.getTimerCount()).toBe(0);
      run(704, 2);
      expect(fired).toBe(62);
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms no timer once its subscription is closed", async () => {
    const dispose = vi.spyOn(HcAuthRechecks.prototype, "dispose");
    const { statuses, close } = await subscribeToSignIn(`${BANNER}\n${SPINNER}`);
    await vi.waitFor(() => expect(statuses).toEqual(["working"]), { timeout: 3_000 });
    await close();
    expect(dispose).toHaveBeenCalled();
    dispose.mockRestore();
  });
});

describe("artifact-review blocked reports (#761)", () => {
  const review = { app: "antigravity", kind: "permission", msg: "Approve plan", state: "blocked" };
  const screenOf = (scenario: string) => loadStaticTuiFixture("agy", scenario).screen;
  const term = (address: string, over: Record<string, unknown> = {}) => ({
    address,
    pid: 700,
    cwd: "/repo",
    state: "live",
    turn: 1,
    reported: true,
    labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    status: review,
    foreground: { pid: 701, name: "agy", argv: ["agy"], cwd: "/repo" },
    ...over,
  });
  const open = () =>
    createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 0 });

  it("shows the agent idle only while the screen proves the input box idle", async () => {
    let current = term("t60");
    let screen: string | null = screenOf("artifact-review-idle");
    let reads = 0;
    fake
      .on("terminal.get", () => current)
      .on("terminal.read", () => {
        reads++;
        if (screen === null) throw { kind: "internal", message: "read failed" };
        return { text: screen, complete: true, how: "screen" };
      });
    const client = open();
    const get = async (target = "hc:t60") =>
      AgentInfoResultSchema.parse(await client.request("agent.get", { target })).agent;
    try {
      for (const scenario of ["artifact-review-idle", "artifact-review-draft", "artifact-review-narrow"]) {
        screen = screenOf(scenario);
        const agent = await get();
        expect(agent, scenario).toMatchObject({ agent_status: "idle", review_pending: true, interactive_ready: true, completion_seq: 1 });
        expect(agent.blocked_on).toBeUndefined();
      }
      for (const scenario of [null, "artifact-review-panel", "approval-command", "question-single-select", "working"]) {
        screen = scenario === null ? null : screenOf(scenario);
        const agent = await get();
        expect(agent, String(scenario)).toMatchObject({ agent_status: "blocked", blocked_on: "approval" });
        expect(agent.review_pending).toBeUndefined();
      }
      // Reports that are not (only) the review one are never read from the screen, nor are remote panes.
      screen = screenOf("artifact-review-idle");
      reads = 0;
      current = term("t60", { status: { ...review, msg: "Approve Bash: ls" } });
      expect((await get()).agent_status).toBe("blocked");
      current = term("t60", { records: { other: { ...review, msg: "Approve Bash: ls" } } });
      expect((await get()).agent_status).toBe("blocked");
      current = term("box/t60");
      expect((await get("hc:box/t60")).agent_status).toBe("blocked");
      expect(reads).toBe(0);
    } finally {
      client.dispose();
    }
  });

  it("looks again without a daemon event when the report came before the finished screen", async () => {
    let screen = screenOf("working");
    fake
      .on("events.subscribe", () => ({ seq: 1, terminals: [term("t61")] }))
      .on("terminal.read", () => ({ text: screen, complete: true, how: "screen" }));
    const client = open();
    const sub = client.subscribe([{ type: "pane.agent_status_changed", pane_id: "hc:t61" }]);
    const statuses: unknown[] = [];
    const pump = (async () => {
      for await (const event of sub) {
        if (event.event === "pane.agent_status_changed") statuses.push((event.data as { agent_status: string }).agent_status);
      }
    })();
    try {
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(statuses).toEqual([]);
      screen = screenOf("artifact-review-idle");
      await vi.waitFor(() => expect(statuses).toEqual(["idle"]), { timeout: 3_000 });
    } finally {
      sub.close();
      await pump;
      client.dispose();
    }
  });
});

describe("named OSC 7501 status records", () => {
  function codexTerm(address: string, over: Record<string, unknown> = {}) {
    return {
      address,
      pid: 800,
      cwd: "/repo",
      state: "live",
      turn: 0,
      reported: true,
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      status: null,
      records: {},
      foreground: { pid: 801, name: "codex", argv: ["codex"], cwd: "/repo" },
      ...over,
    };
  }

  it("promotes blocked named records in snapshots without overriding other states or probing reported null status", async () => {
    let reads = 0;
    fake
      .on("terminal.list", () => ({
        terminals: [
          codexTerm("t50", {
            reported: true,
            status: null,
            records: { "startup/trust": { app: "codex", kind: "permission", state: "blocked" } },
          }),
          codexTerm("t51", {
            reported: true,
            status: { app: "codex", state: "idle" },
            records: { "bg/job": { app: "codex", state: "working", msg: "compiling" } },
          }),
          codexTerm("t52", {
            reported: true,
            status: null,
            records: {},
          }),
          codexTerm("t53", {
            reported: true,
            status: null,
            records: { "startup/auth": { app: "antigravity", kind: "auth", state: "blocked" } },
            foreground: { pid: 804, name: "agy", argv: ["agy"], cwd: "/repo" },
          }),
        ],
      }))
      .on("terminal.read", () => {
        reads++;
        return { text: "Welcome to the CLI", complete: true, how: "screen" };
      });

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 0 });
    try {
      const { agents } = AgentListResultSchema.parse(await client.request("agent.list"));
      const byId = new Map(agents.map((a) => [a.terminal_id, a]));
      expect(byId.get("hc:t50")).toMatchObject({ agent_status: "blocked", blocked_on: "approval" });
      expect(byId.get("hc:t51")).toMatchObject({ agent_status: "idle" });
      expect(byId.get("hc:t51")?.blocked_on).toBeUndefined();
      expect(byId.get("hc:t52")).toMatchObject({ agent_status: "unknown" });
      expect(byId.get("hc:t53")).toMatchObject({ agent_status: "blocked", blocked_unconfirmed: true });
      // Only the auth-blocked terminal (t53) is probed; t50 (permission blocked) and t52 (reported null) are never probed.
      expect(reads).toBe(1);
    } finally {
      client.dispose();
    }
  });

  it("refuses agent.prompt with agent_blocked when a live named record is blocked", async () => {
    let getCalls = 0;
    fake
      .on("terminal.list", () => ({
        terminals: [
          codexTerm("t54", {
            name: "codex-named",
            status: { app: "codex", state: "idle" },
            records: {},
          }),
        ],
      }))
      .on("terminal.get", () => {
        getCalls++;
        return codexTerm("t54", {
          name: "codex-named",
          status: null,
          records: { "startup/trust": { app: "codex", kind: "permission", state: "blocked" } },
        });
      })
      .on("terminal.send", () => ({ turn: 1, started: true }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 0 });
    try {
      // Name lookup sees idle snapshot first, then live terminal.get re-check catches the blocked record before writing.
      await expect(client.request("agent.prompt", { target: "codex-named", text: "hello" })).rejects.toMatchObject({
        code: "agent_blocked",
      });
      // Direct pane id lookup also catches the blocked record before writing.
      await expect(client.request("agent.prompt", { target: "hc:t54", text: "hello" })).rejects.toMatchObject({
        code: "agent_blocked",
      });
      expect(getCalls).toBeGreaterThanOrEqual(2);
      expect(fake.calls.filter((c) => c.method === "terminal.send")).toHaveLength(0);
    } finally {
      client.dispose();
    }
  });

  it("propagates blocked named records and clears them on empty records in observer status events", async () => {
    let reads = 0;
    fake
      .on("events.subscribe", () => ({ seq: 0, terminals: [] }))
      .on("terminal.read", () => {
        reads++;
        return { text: "Starting...", complete: true, how: "screen" };
      });

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 0 });
    const sub = client.subscribe([{ type: "pane.agent_status_changed" }, { type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    try {
      expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

      fake.pushNotification("event", {
        seq: 1,
        terminal: "t55",
        type: "created",
        data: codexTerm("t55", { reported: false, status: null, records: {} }),
      });
      fake.pushNotification("event", {
        seq: 2,
        terminal: "t55",
        type: "status",
        data: {
          records: { "startup/trust": { app: "codex", kind: "permission", state: "blocked" } },
          reported: true,
          status: null,
        },
      });
      fake.pushNotification("event", {
        seq: 3,
        terminal: "t55",
        type: "title",
        data: { title: "still-blocked" },
      });
      fake.pushNotification("event", {
        seq: 4,
        terminal: "t55",
        type: "status",
        data: {
          records: {},
          reported: true,
          status: { app: "codex", state: "idle" },
        },
      });
      fake.pushNotification("event", {
        seq: 5,
        terminal: "t55",
        type: "status",
        data: {
          records: { "startup/trust": { app: "codex", kind: "permission", state: "blocked" } },
          reported: true,
          status: null,
        },
      });
      fake.pushNotification("event", {
        seq: 6,
        terminal: "t55",
        type: "status",
        data: {
          records: {},
          reported: true,
          status: null,
        },
      });

      const events: SubscriptionEventEnvelope[] = [];
      for (let i = 0; i < 9; i++) {
        const next = await iter.next();
        if (next.value) events.push(next.value);
      }

      // seq 1 (created): unreported terminal stays unknown (no status_changed/updated event)
      // seq 2 (status blocked record): transitions unknown -> blocked
      expect(events[0]).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "hc:t55", agent_status: "blocked" },
      });
      expect(events[1]).toMatchObject({
        event: "pane.updated",
        data: { type: "pane_updated", pane: { pane_id: "hc:t55", agent_status: "blocked" } },
      });
      // seq 3 (title without records): preserves blocked record, emits only pane.updated (no status change)
      expect(events[2]).toMatchObject({
        event: "pane.updated",
        data: { type: "pane_updated", pane: { pane_id: "hc:t55", agent_status: "blocked", title: "still-blocked" } },
      });
      // seq 4 (status with empty records {} and idle status): clears blocked record -> idle
      expect(events[3]).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "hc:t55", agent_status: "idle" },
      });
      expect(events[4]).toMatchObject({
        event: "pane.updated",
        data: { type: "pane_updated", pane: { pane_id: "hc:t55", agent_status: "idle" } },
      });
      // seq 5 (status blocked record again): transitions idle -> blocked
      expect(events[5]).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "hc:t55", agent_status: "blocked" },
      });
      expect(events[6]).toMatchObject({
        event: "pane.updated",
        data: { type: "pane_updated", pane: { pane_id: "hc:t55", agent_status: "blocked" } },
      });
      // seq 6 (status with empty records {} and null status): clears blocked record -> unknown without probing screen
      expect(events[7]).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "hc:t55", agent_status: "unknown" },
      });
      expect(events[8]).toMatchObject({
        event: "pane.updated",
        data: { type: "pane_updated", pane: { pane_id: "hc:t55", agent_status: "unknown" } },
      });
      // Only seq 1 (reported: false) probed the screen; seq 6 (reported: true, status: null, records: {}) did not.
      expect(reads).toBe(1);
    } finally {
      sub.close();
      client.dispose();
    }
  });

  it("clears a blocked named record listed in the initial subscribe snapshot once cleared by a status event", async () => {
    fake.on("events.subscribe", () => ({
      seq: 1,
      terminals: [
        codexTerm("t56", {
          reported: true,
          status: null,
          records: { "startup/trust": { app: "codex", kind: "permission", state: "blocked" } },
        }),
      ],
    }));

    const client = createHerdrCoreClient({ socketPath: fake.socketPath, home: tempDir, env: {}, snapshotCacheTtlMs: 0 });
    const sub = client.subscribe([{ type: "pane.agent_status_changed" }, { type: "pane.updated" }]);
    const iter = sub[Symbol.asyncIterator]();
    try {
      expect((await iter.next()).value).toEqual({ event: "observer.connected", data: undefined });

      // Title event while still blocked should not emit a spurious pane.agent_status_changed.
      fake.pushNotification("event", { seq: 2, terminal: "t56", type: "title", data: { title: "waiting" } });
      fake.pushNotification("event", {
        seq: 3,
        terminal: "t56",
        type: "status",
        data: { records: {}, reported: true, status: { app: "codex", state: "idle" } },
      });

      const ev1 = (await iter.next()).value;
      const ev2 = (await iter.next()).value;
      const ev3 = (await iter.next()).value;

      expect(ev1).toMatchObject({
        event: "pane.updated",
        data: { type: "pane_updated", pane: { pane_id: "hc:t56", agent_status: "blocked", title: "waiting" } },
      });
      expect(ev2).toMatchObject({
        event: "pane.agent_status_changed",
        data: { pane_id: "hc:t56", agent_status: "idle" },
      });
      expect(ev3).toMatchObject({
        event: "pane.updated",
        data: { type: "pane_updated", pane: { pane_id: "hc:t56", agent_status: "idle" } },
      });
    } finally {
      sub.close();
      client.dispose();
    }
  });
});
