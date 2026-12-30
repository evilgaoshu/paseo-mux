import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { agyAdapter, isAgyProcess } from "../server/harness/agy/adapter.js";
import { AGY_BUILTIN_COMMANDS, listAgyCommands, parseMarkdownFrontmatter } from "../server/harness/agy/commands.js";
import { SocketBackendClient } from "./support/socket-backend-client.js";
import { BackendError } from "../server/backend/types.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { launchAgent } from "../server/launch.js";
import { MuxHarnessSession } from "../server/session.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";

let tempDir: string;
let savedAgyDataDir: string | undefined;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "agy-adapter-test-"));
  savedAgyDataDir = process.env.AGY_DATA_DIR;
  process.env.AGY_DATA_DIR = tempDir;
});

afterEach(async () => {
  if (savedAgyDataDir === undefined) delete process.env.AGY_DATA_DIR;
  else process.env.AGY_DATA_DIR = savedAgyDataDir;
  await rm(tempDir, { recursive: true, force: true });
});

function makeAgyAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-agy-1",
    name: "agy-demo",
    agent: "agy",
    title: "Antigravity Demo",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "agy",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "pane-agy-1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function makeAgyProc(pid: number = process.pid): PaneProcessInfo {
  return {
    pane_id: "pane-agy-1",
    shell_pid: pid + 1000,
    tty: "/dev/pts/1",
    foreground_process_group_id: pid,
    foreground_processes: [
      { pid, name: "agy", argv0: "/home/alice/.local/bin/agy", argv: ["/home/alice/.local/bin/agy"] },
    ],
  };
}

describe("agyAdapter contract & process identity", () => {
  it("declares the exact Antigravity HarnessAdapter metadata", () => {
    expect(agyAdapter.id).toBe("agy");
    expect(agyAdapter.label).toBe("Antigravity");
    expect(agyAdapter.settingKey).toBe("enableAgy");
    expect(agyAdapter.nativeKinds).toEqual(["agy"]);
    expect(agyAdapter.muxIntegration).toBe("antigravity-cli");
    expect(agyAdapter.sessionRefTiming).toBe("lazy");
    expect(agyAdapter.turnEvidence).toBe("transcript");
    expect(agyAdapter.launch?.kind).toBe("agy");
    expect(agyAdapter.launch?.args({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true })).toEqual([]);
    expect(agyAdapter.interruptKeys).toEqual(["esc"]);
    expect(agyAdapter.resumeArgs?.({ kind: "id", value: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" })).toEqual([
      "--conversation",
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    ]);
  });

  it("recognizes interactive agy processes and rejects shells, multiplexers, and agy acp", () => {
    expect(isAgyProcess(makeAgyProc(123))).toBe(true);
    expect(
      isAgyProcess({
        pane_id: "p1",
        shell_pid: 1,
        tty: "/dev/pts/1",
        foreground_process_group_id: 200,
        foreground_processes: [{ pid: 200, name: "antigravity-cli", argv0: "antigravity-cli", argv: ["antigravity-cli", "--conversation", "abc"] }],
      }),
    ).toBe(true);
    // Reject headless `agy acp` subcommand.
    expect(
      isAgyProcess({
        pane_id: "p1",
        shell_pid: 1,
        tty: "/dev/pts/1",
        foreground_process_group_id: 201,
        foreground_processes: [{ pid: 201, name: "agy", argv0: "agy", argv: ["agy", "acp"] }],
      }),
    ).toBe(false);
    // Reject shell or tmux foreground leader.
    expect(
      isAgyProcess({
        pane_id: "p1",
        shell_pid: 202,
        tty: "/dev/pts/1",
        foreground_process_group_id: 202,
        foreground_processes: [{ pid: 202, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
      }),
    ).toBe(false);
  });

  it("submits prompts via the backend agent.prompt for both lazy turn-1 (ref=null) and bound turn-2 (ref=id)", async () => {
    const id = "66666666-7777-8888-9999-000000000000";
    const ctrl = new AbortController();

    // Turn 1: ref is null before PreInvocation hook fires.
    const req1 = vi.fn(async (method: string) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "pane-agy-1", text: "" } };
      return {
        type: "agent_prompted",
        agent: makeAgyAgent({ agent_session: null }),
      };
    });
    const delivery1 = await agyAdapter.submitPrompt(
      { pid: process.pid, ref: null, instanceId: "inst-1", paneId: "pane-agy-1", terminalId: "term-agy-1", agentKind: "agy" },
      "hello turn 1",
      { signal: ctrl.signal, request: mockBackendRequest(req1) },
    );
    expect(delivery1).toEqual({ type: "accepted" });
    expect(req1).toHaveBeenCalledWith(
      "agent.prompt",
      { target: "pane-agy-1", text: "hello turn 1", expected_pid: process.pid },
      { signal: ctrl.signal, confirmBeforeResend: expect.any(Function) },
    );

    // Turn 2: ref is populated and verified against response.
    const ref = { kind: "id" as const, value: id };
    const req2 = vi.fn(async (method: string) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "pane-agy-1", text: "" } };
      return {
        type: "agent_prompted",
        agent: makeAgyAgent({ agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: id } }),
      };
    });
    const delivery2 = await agyAdapter.submitPrompt(
      { pid: process.pid, ref, instanceId: "inst-1", paneId: "pane-agy-1", terminalId: "term-agy-1", agentKind: "agy" },
      "hello turn 2",
      { signal: ctrl.signal, request: mockBackendRequest(req2) },
    );
    expect(delivery2).toEqual({ type: "accepted" });

    // Mid-turn steer passes allowWorking: true to agent.prompt.
    expect(agyAdapter.supportsSteer).toBe(true);
    const reqSteer = vi.fn(async (method: string) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "pane-agy-1", text: "" } };
      return {
        type: "agent_prompted",
        agent: makeAgyAgent({ agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: id }, agent_status: "working" }),
      };
    });
    const deliverySteer = await agyAdapter.submitPrompt(
      { pid: process.pid, ref, instanceId: "inst-1", paneId: "pane-agy-1", terminalId: "term-agy-1", agentKind: "agy" },
      "steer turn 2",
      { signal: ctrl.signal, request: mockBackendRequest(reqSteer), delivery: "steer" },
    );
    expect(deliverySteer).toEqual({ type: "accepted" });
    expect(reqSteer).toHaveBeenCalledWith(
      "agent.prompt",
      { target: "pane-agy-1", text: "steer turn 2", allowWorking: true, expected_pid: process.pid },
      { signal: ctrl.signal, confirmBeforeResend: expect.any(Function) },
    );

    // Mismatched session ref returns uncertain.
    const reqMismatch = vi.fn(async (method: string) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "pane-agy-1", text: "" } };
      return {
        type: "agent_prompted",
        agent: makeAgyAgent({ agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: "other-session-id" } }),
      };
    });
    const deliveryMismatch = await agyAdapter.submitPrompt(
      { pid: process.pid, ref, instanceId: "inst-1", paneId: "pane-agy-1", terminalId: "term-agy-1", agentKind: "agy" },
      "hello mismatch",
      { signal: ctrl.signal, request: mockBackendRequest(reqMismatch) },
    );
    expect(deliveryMismatch.type).toBe("uncertain");

    // Definite backend rejection returns rejected.
    const reqBlocked = vi.fn(async (method: string) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "pane-agy-1", text: "" } };
      throw new BackendError("agent_blocked", "Agent is awaiting approval");
    });
    const deliveryBlocked = await agyAdapter.submitPrompt(
      { pid: process.pid, ref, instanceId: "inst-1", paneId: "pane-agy-1", terminalId: "term-agy-1", agentKind: "agy" },
      "hello blocked",
      { signal: ctrl.signal, request: mockBackendRequest(reqBlocked) },
    );
    expect(deliveryBlocked).toEqual({ type: "rejected", message: "Agent is awaiting approval" });
  });

  it("launches agy via launchAgent with kind 'agy' and empty args", async () => {
    const started = makeAgyAgent({ name: "paseo-agy001", agent_session: null, agent_status: "idle" });
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      switch (method) {
        case "pane.list":
          return { type: "pane_list", panes: [] };
        case "workspace.create":
          return {
            type: "workspace_created",
            workspace: { workspace_id: "w1", name: "work" },
            tab: { workspace_id: "w1", tab_id: "t1" },
            root_pane: { pane_id: "pane-agy-1", terminal_id: "term-agy-1", workspace_id: "w1", tab_id: "t1", cwd: "/work", foreground_cwd: "/work" },
          };
        case "pane.process_info":
          return { type: "pane_process_info", process_info: makeAgyProc() };
        case "agent.start":
          return { type: "agent_started", agent: started };
        case "agent.get":
          return { type: "agent_info", agent: started };
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    const sessionConfig: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
    const result = await launchAgent(
      {
        request: mockBackendRequest(request),
        checkDirectory: async () => {},
        realpath: async (p) => p,
        makeName: () => "paseo-agy001",
        sleep: async () => {},
      },
      agyAdapter,
      sessionConfig,
      new AbortController().signal,
    );

    expect(result.terminalId).toBe("term-agy-1");
    expect(result.sessionRef).toBeNull();
    const startCall = calls.find((c) => c.method === "agent.start");
    expect(startCall?.params).toMatchObject({ pane_id: "pane-agy-1", kind: "agy", args: [] });
  });

  it("supports lazy sessionRef adoption on Turn 1, transcript graduation, and Esc interrupt via FakeBackend", async () => {
    const fake = await FakeBackend.create();
    const convId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    let currentAgent = makeAgyAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const proc = makeAgyProc(process.pid);
    const events: ProviderEvent[] = [];

    fake.handle("agent.list", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_list", agents: [currentAgent] } }) + "\n");
    });
    fake.handle("pane.process_info", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "pane_process_info", process_info: proc } }) + "\n");
    });
    fake.handle("agent.prompt", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_prompted", agent: currentAgent } }) + "\n");
    });
    fake.reply("pane.read", { type: "pane_read", read: { pane_id: "pane-agy-1", text: "" } });
    fake.reply("pane.send_keys", { type: "keys_sent" });

    const client = new SocketBackendClient(fake.socketPath);
    const session = new MuxHarnessSession(
      "sess-agy-1",
      {
        harness: "agy",
        terminalId: currentAgent.terminal_id,
        agentName: currentAgent.name ?? null,
        sessionRef: null,
        cwd: "/work",
        submittedMessages: {},
      },
      {
        adapter: agyAdapter,
        listAgents: async (signal) => {
          const res = (await client.request("agent.list", {}, { signal })) as { agents: AgentInfo[] };
          return res.agents;
        },
        request: (method, params, opts) => client.request(method, params, opts),
        subscribe: async (subs, opts) => client.subscribe(subs, opts),
        emit: (event) => {
          events.push(event);
        },
      },
    );

    try {
      await session.bind({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "req-open");
      // Active and waiting for Turn 1 despite sessionRef === null (sessionRefTiming: "lazy").
      expect(session.state.outcome).toBe("active");
      expect(session.state.binding.sessionRef).toBeNull();
      expect(session.state.tracker.evidenceMode).toBe("status");

      // Submit Turn 1 prompt while ref is still null.
      await session.prompt({
        clientMessageId: "cmsg-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello Agy" }] },
      });
      expect(fake.requestsFor("agent.prompt")).toHaveLength(1);

      // Simulate PreInvocation hook firing on Turn 1: the backend reports agent_session and working status,
      // and Antigravity creates transcript_full.jsonl on disk.
      const logsDir = join(tempDir, "brain", convId, ".system_generated", "logs");
      const fullPath = join(logsDir, "transcript_full.jsonl");
      await mkdir(logsDir, { recursive: true });
      await writeFile(
        fullPath,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-06T08:30:00.000Z", content: "Hello Agy" }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-06T08:30:01.000Z", model: "gemini-3.1-pro", content: "Hi from Agy" }),
        ].join("\n") + "\n",
      );

      currentAgent = makeAgyAgent({
        agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: convId },
        agent_status: "idle",
        state_change_seq: 3,
        completion_seq: 1,
      });

      await session.live.reconcile();
      expect(session.state.binding.sessionRef).toEqual({ kind: "id", value: convId });
      expect(session.state.reader).not.toBeNull();
      expect(session.state.snapshot?.items).toHaveLength(2);
      expect(session.state.snapshot?.items[1]).toMatchObject({ type: "assistant_message", text: "Hi from Agy" });
      expect(session.state.outcome).toBe("active");

      // Verify persisted session ref was emitted.
      const persistenceEvents = events.filter((e) => e.type === "session.persistence");
      expect(persistenceEvents.length).toBeGreaterThan(0);

      // Simulate working turn and verify Interrupt sends ["esc"] via pane.send_keys.
      currentAgent = makeAgyAgent({
        agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: convId },
        agent_status: "working",
        state_change_seq: 4,
        completion_seq: 1,
      });
      await session.live.reconcile();
      await session.interrupt("req-stop");
      const sendKeys = fake.requestsFor("pane.send_keys");
      expect(sendKeys.length).toBeGreaterThanOrEqual(1);
      expect(sendKeys.at(-1)?.params).toMatchObject({ pane_id: "pane-agy-1", keys: ["esc"] });
    } finally {
      await session.close();
      await fake.close();
    }
  });

  // Transcript format captured and sanitized from real Antigravity CLI (agy 1.5.30).
  it("preserves clientMessageId correlation on delayed Turn-1 agy transcript and keeps two rapid identical messages distinct (#390)", async () => {
    const fake = await FakeBackend.create();
    const convId = "88888888-9999-aaaa-bbbb-cccccccccccc";
    let currentAgent = makeAgyAgent({ agent_session: null, agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const proc = makeAgyProc(process.pid);
    const events: ProviderEvent[] = [];

    fake.handle("agent.list", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_list", agents: [currentAgent] } }) + "\n");
    });
    fake.handle("pane.process_info", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "pane_process_info", process_info: proc } }) + "\n");
    });
    fake.handle("agent.prompt", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_prompted", agent: currentAgent } }) + "\n");
    });
    fake.reply("pane.read", { type: "pane_read", read: { pane_id: "pane-agy-1", text: "" } });

    const client = new SocketBackendClient(fake.socketPath);
    const session = new MuxHarnessSession(
      "sess-agy-390",
      {
        harness: "agy",
        terminalId: currentAgent.terminal_id,
        agentName: currentAgent.name ?? null,
        sessionRef: null,
        cwd: "/work",
        submittedMessages: {},
      },
      {
        adapter: agyAdapter,
        listAgents: async (signal) => {
          const res = (await client.request("agent.list", {}, { signal })) as { agents: AgentInfo[] };
          return res.agents;
        },
        request: (method, params, opts) => client.request(method, params, opts),
        subscribe: async (subs, opts) => client.subscribe(subs, opts),
        emit: (event) => {
          events.push(event);
        },
      },
    );

    const agyUserLine = (stepIndex: number, text: string, createdAt: string) =>
      JSON.stringify({
        step_index: stepIndex,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: createdAt,
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${createdAt}.\n</ADDITIONAL_METADATA>`,
      });
    const agyReplyLine = (stepIndex: number, text: string, createdAt: string) =>
      JSON.stringify({
        step_index: stepIndex,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: createdAt,
        model: "gemini-4-neon-high",
        content: text,
      });

    try {
      await session.bind({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "req-open");

      // 1. Send single message on Turn 1 while sessionRef is null.
      await session.prompt({
        clientMessageId: "cmsg-agy-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Reply with OK only." }] },
      });

      // 2. Backend status settles Turn 1 (e.g. idle bounce or fast reply during AGY_LSOF_MISS_TTL_MS)
      //    BEFORE sessionRef resolves or transcript_full.jsonl is read.
      currentAgent = makeAgyAgent({ agent_session: null, agent_status: "idle", state_change_seq: 2, completion_seq: 1 });
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.pending).toBeNull();

      // 3. Later, agy's presence lock resolves sessionRef and transcript_full.jsonl is read.
      const logsDir = join(tempDir, "brain", convId, ".system_generated", "logs");
      const fullPath = join(logsDir, "transcript_full.jsonl");
      await mkdir(logsDir, { recursive: true });
      await writeFile(
        fullPath,
        [
          agyUserLine(0, "Reply with OK only.", "2026-12-14T06:01:22Z"),
          agyReplyLine(1, "OK", "2026-12-14T06:01:23Z"),
        ].join("\n") + "\n",
      );
      currentAgent = makeAgyAgent({
        agent_session: { source: "tmux:agy", agent: "agy", kind: "id", value: convId },
        agent_status: "idle",
        state_change_seq: 2,
        completion_seq: 1,
      });
      await session.live.reconcile();

      const emittedUsers = () =>
        events.flatMap((e) =>
          e.type === "timeline.item" && e.item.type === "user_message"
            ? [[e.item.id, e.item.text, e.item.clientMessageId] as const]
            : [],
        );
      expect(emittedUsers()).toEqual([[`agy:${convId}:[0,"user"]`, "Reply with OK only.", "cmsg-agy-1"]]);

      // 4. Consecutive identical message produces a second correlated user bubble (never swallowed).
      await session.prompt({
        clientMessageId: "cmsg-agy-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Reply with OK only." }] },
      });
      await writeFile(
        fullPath,
        [
          agyUserLine(0, "Reply with OK only.", "2026-12-14T06:01:22Z"),
          agyReplyLine(1, "OK", "2026-12-14T06:01:23Z"),
          agyUserLine(2, "Reply with OK only.", "2026-12-14T06:01:30Z"),
          agyReplyLine(3, "OK", "2026-12-14T06:01:31Z"),
        ].join("\n") + "\n",
      );
      currentAgent = makeAgyAgent({
        agent_session: { source: "tmux:agy", agent: "agy", kind: "id", value: convId },
        agent_status: "idle",
        state_change_seq: 4,
        completion_seq: 2,
      });
      await session.live.reconcile();

      expect(emittedUsers()).toEqual([
        [`agy:${convId}:[0,"user"]`, "Reply with OK only.", "cmsg-agy-1"],
        [`agy:${convId}:[2,"user"]`, "Reply with OK only.", "cmsg-agy-2"],
      ]);
      expect(fake.requestsFor("agent.prompt")).toHaveLength(2);
    } finally {
      await session.close();
      await fake.close();
    }
  });

  it("discovers Antigravity built-in commands, local/builtin skills, and workspace workflows safely", async () => {
    const dataDir = join(tempDir, "agy-data");
    const workspaceDir = join(tempDir, "project");
    const outsideFile = join(tempDir, "secret.md");
    await writeFile(outsideFile, "---\nname: secret\ndescription: leaked\n---\n");

    // Built-in skills (folded YAML description + one disabled-slash-command skill).
    await mkdir(join(dataDir, "builtin", "skills", "run-workflow"), { recursive: true });
    await writeFile(
      join(dataDir, "builtin", "skills", "run-workflow", "SKILL.md"),
      [
        "---",
        "name: run-workflow",
        "description: >-",
        "  Run a dynamic Python workflow",
        "  orchestrating many agents.",
        "---",
        "# Workflow",
      ].join("\n"),
    );
    await mkdir(join(dataDir, "builtin", "skills", "swarm_monitor"), { recursive: true });
    await writeFile(
      join(dataDir, "builtin", "skills", "swarm_monitor", "SKILL.md"),
      "---\nname: swarm_monitor\ndescription: Internal monitor\ndisable-slash-command: true\n---\n",
    );

    // User skill + symlinked skill (must be ignored).
    await mkdir(join(dataDir, "skills", "my-skill"), { recursive: true });
    await writeFile(
      join(dataDir, "skills", "my-skill", "SKILL.md"),
      "---\nname: my-skill\ndescription: Custom user skill\nargument-hint: <target>\n---\n",
    );
    await mkdir(join(dataDir, "skills", "symlinked-skill"), { recursive: true });
    await symlink(outsideFile, join(dataDir, "skills", "symlinked-skill", "SKILL.md"));

    // Global Antigravity config skills (~/.gemini/config/skills) + workspace skills (.agents/skills, .agent/skills).
    await mkdir(join(tempDir, ".gemini", "config", "skills", "global-skill"), { recursive: true });
    await writeFile(
      join(tempDir, ".gemini", "config", "skills", "global-skill", "SKILL.md"),
      "---\nname: global-skill\ndescription: Global config skill\n---\n",
    );
    await mkdir(join(tempDir, ".gemini", "config", "skills", "override-skill"), { recursive: true });
    await writeFile(
      join(tempDir, ".gemini", "config", "skills", "override-skill", "SKILL.md"),
      "---\nname: override-skill\ndescription: Global version\n---\n",
    );
    await mkdir(join(workspaceDir, ".agents", "skills", "override-skill"), { recursive: true });
    await writeFile(
      join(workspaceDir, ".agents", "skills", "override-skill", "SKILL.md"),
      "---\nname: override-skill\ndescription: Workspace version\n---\n",
    );
    await mkdir(join(workspaceDir, ".agent", "skills", "legacy-ws-skill"), { recursive: true });
    await writeFile(
      join(workspaceDir, ".agent", "skills", "legacy-ws-skill", "SKILL.md"),
      "---\nname: legacy-ws-skill\ndescription: Legacy workspace skill\n---\n",
    );

    // Workspace workflow + symlinked workflow (must be ignored).
    await mkdir(join(workspaceDir, ".agent", "workflows"), { recursive: true });
    await writeFile(
      join(workspaceDir, ".agent", "workflows", "release.md"),
      "---\ndescription: Cut a release branch and tag\n---\n# Release\n",
    );
    await symlink(outsideFile, join(workspaceDir, ".agent", "workflows", "evil.md"));

    // Duplicate builtin name in workflow must not duplicate `plan`.
    await writeFile(
      join(workspaceDir, ".agent", "workflows", "plan.md"),
      "---\nname: plan\ndescription: Duplicate plan\n---\n",
    );

    expect(parseMarkdownFrontmatter("---\nname: demo\ndescription: >-\n  Line one\n  line two\n---\nBody")).toMatchObject({
      name: "demo",
      description: "Line one line two",
      disableSlashCommand: false,
    });

    const commands = await listAgyCommands({
      cwd: workspaceDir,
      host: { home: tempDir, env: { AGY_DATA_DIR: dataDir } },
    });
    const byName = new Map(commands.map((c) => [c.name, c]));

    // All safe built-ins present without leading `/`; `swarm` is advertised as an inline-eligible skill.
    for (const builtin of AGY_BUILTIN_COMMANDS) {
      expect(byName.get(builtin.name)).toEqual(builtin);
    }
    expect(byName.get("swarm")?.kind).toBe("skill");
    expect(commands.filter((c) => c.name === "plan")).toHaveLength(1);

    // Workspace workflow discovered as command.
    expect(byName.get("release")).toEqual({
      name: "release",
      description: "Cut a release branch and tag",
      kind: "command",
      effect: "turn",
    });

    // User, global config, workspace, and builtin skills discovered as skill; workspace overrides global.
    expect(byName.get("my-skill")).toEqual({
      name: "my-skill",
      description: "Custom user skill",
      argumentHint: "<target>",
      kind: "skill",
      effect: "turn",
    });
    expect(byName.get("global-skill")).toEqual({
      name: "global-skill",
      description: "Global config skill",
      kind: "skill",
      effect: "turn",
    });
    expect(byName.get("override-skill")).toEqual({
      name: "override-skill",
      description: "Workspace version",
      kind: "skill",
      effect: "turn",
    });
    expect(byName.get("legacy-ws-skill")).toEqual({
      name: "legacy-ws-skill",
      description: "Legacy workspace skill",
      kind: "skill",
      effect: "turn",
    });
    expect(byName.get("run-workflow")).toEqual({
      name: "run-workflow",
      description: "Run a dynamic Python workflow orchestrating many agents.",
      kind: "skill",
      effect: "turn",
    });

    // Disabled and symlinked files skipped.
    expect(byName.has("swarm_monitor")).toBe(false);
    expect(byName.has("secret")).toBe(false);
    expect(byName.has("evil")).toBe(false);

    // Adapter wires listCommands cleanly.
    expect(agyAdapter.listCommands).toBe(listAgyCommands);
  });
});
