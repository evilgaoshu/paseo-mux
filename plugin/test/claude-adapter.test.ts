import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeAdapter, isClaudeProcess } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { SocketBackendClient } from "./support/socket-backend-client.js";
import { BackendError } from "../server/backend/types.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: {},
  mcpServers: {},
  settings: {},
  persist: true,
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-adapter-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-claude-1",
    name: "claude-1",
    agent: "claude",
    title: "Claude",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "claude",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: "12345678-1234-1234-1234-1234567890ab",
    },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "w1:p1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

function makeProcessInfo(overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
  return {
    pane_id: "w1:p1",
    shell_pid: 100,
    foreground_process_group_id: process.pid,
    foreground_processes: [
      { pid: process.pid, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude", cwd: "/work" },
    ],
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("claudeAdapter contract, process detection, launch/resume, and prompt delivery", () => {
  it("declares the expected HarnessAdapter metadata and launch/resume specs", () => {
    expect(claudeAdapter.id).toBe("claude");
    expect(claudeAdapter.label).toBe("Claude Code");
    expect(claudeAdapter.settingKey).toBe("enableClaude");
    expect(claudeAdapter.nativeKinds).toEqual(["claude"]);
    expect(claudeAdapter.muxIntegration).toBe("claude");
    expect(claudeAdapter.sessionRefTiming).toBe("lazy");
    expect(claudeAdapter.turnEvidence).toBe("transcript");
    expect(claudeAdapter.interruptKeys).toEqual(["esc"]);
    expect(claudeAdapter.promptWhileWorking).toBe("reject");

    expect(claudeAdapter.launch?.kind).toBe("claude");
    expect(claudeAdapter.launch?.args(BASE_CONFIG)).toEqual([]);
    expect(claudeAdapter.resumeArgs?.({ kind: "id", value: "12345678-1234-1234-1234-1234567890ab" })).toEqual([
      "--resume",
      "12345678-1234-1234-1234-1234567890ab",
    ]);
    expect(() => claudeAdapter.resumeArgs?.({ kind: "id", value: "--bad-flag" })).toThrow();
    expect(() => claudeAdapter.resumeArgs?.({ kind: "path", value: "/tmp/a.jsonl" })).toThrow();
    expect(claudeAdapter.sessionRoots?.({ home: "/home/u", env: {} })).toEqual(["/home/u/.claude/projects"]);
  });

  it("identifies native, Linux versioned, and Node-wrapped Claude Code foreground leaders", () => {
    expect(isClaudeProcess(makeProcessInfo())).toBe(true);
    expect(
      isClaudeProcess(
        makeProcessInfo({
          foreground_processes: [
            {
              pid: process.pid,
              name: "2.1.337",
              argv0: "/home/u/.local/share/claude/versions/2.1.337",
              argv: ["/home/u/.local/share/claude/versions/2.1.337"],
              cmdline: null,
              cwd: "/work",
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      isClaudeProcess(
        makeProcessInfo({
          foreground_processes: [
            {
              pid: process.pid,
              name: "node",
              argv0: "node",
              argv: ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"],
              cmdline: null,
              cwd: "/work",
            },
          ],
        }),
      ),
    ).toBe(true);
    // Reject shells and non-leaders
    expect(
      isClaudeProcess(
        makeProcessInfo({
          foreground_processes: [
            { pid: process.pid, name: "zsh", argv0: "-zsh", argv: ["-zsh"], cmdline: "-zsh", cwd: "/work" },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      isClaudeProcess(
        makeProcessInfo({
          foreground_process_group_id: 999999,
        }),
      ),
    ).toBe(false);
  });

  it("inspectInput returns real processInstanceId for live pid", async () => {
    const info = await claudeAdapter.inspectInput({ pid: process.pid, ref: null });
    expect(info.pid).toBe(process.pid);
    expect(info.instanceId.length).toBeGreaterThan(0);
  });

  it("submitPrompt accepts confirmed replies, handles lazy null ref, rejects definite errors, and marks uncertain on failure", async () => {
    const ref = { kind: "id" as const, value: "12345678-1234-1234-1234-1234567890ab" };
    const agent = makeAgent();
    const baseTarget = {
      pid: process.pid,
      ref,
      instanceId: "inst-1",
      paneId: "w1:p1",
      terminalId: "term-claude-1",
      agentKind: "claude",
    };
    const signal = new AbortController().signal;

    const paneReadOk = { type: "pane_read", read: { pane_id: "w1:p1", text: "" } };
    // 1. Confirmed delivery
    const accepted = await claudeAdapter.submitPrompt(baseTarget, "Fix bug", {
      signal,
      request: mockBackendRequest(async (method) => (method === "pane.read" ? paneReadOk : { type: "agent_prompted", agent })),
    });
    expect(accepted).toEqual({ type: "accepted" });

    // 2. Lazy turn-1 delivery (ref is null before SessionStart)
    const lazyAccepted = await claudeAdapter.submitPrompt({ ...baseTarget, ref: null }, "Hello", {
      signal,
      request: mockBackendRequest(async (method) =>
        method === "pane.read" ? paneReadOk : { type: "agent_prompted", agent: makeAgent({ agent_session: null }) },
      ),
    });
    expect(lazyAccepted).toEqual({ type: "accepted" });

    // 3. Definite pre-write the backend rejection
    const rejected = await claudeAdapter.submitPrompt(baseTarget, "Fix bug", {
      signal,
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") return paneReadOk;
        throw new BackendError("agent_blocked", "Claude is waiting for approval");
      }),
    });
    expect(rejected).toEqual({ type: "rejected", message: "Claude is waiting for approval" });

    // 4. Network/timeout or mismatched agent -> uncertain (never resent)
    const uncertainErr = await claudeAdapter.submitPrompt(baseTarget, "Fix bug", {
      signal,
      request: mockBackendRequest(async (method) => {
        if (method === "pane.read") return paneReadOk;
        throw new Error("socket timed out");
      }),
    });
    expect(uncertainErr.type).toBe("uncertain");

    const uncertainMismatch = await claudeAdapter.submitPrompt(baseTarget, "Fix bug", {
      signal,
      request: mockBackendRequest(async (method) =>
        method === "pane.read" ? paneReadOk : { type: "agent_prompted", agent: makeAgent({ agent: "codex" }) },
      ),
    });
    expect(uncertainMismatch.type).toBe("uncertain");
  });

  it("runs end-to-end with FakeBackend: lazy sessionRef adoption, prompt submission, transcript streaming, and Esc interrupt", async () => {
    const fake = await FakeBackend.create();
    const client = new SocketBackendClient(fake.socketPath);
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const claudeCfg = join(dir, "claude-cfg");
    const cwd = join(dir, "project");
    await mkdir(cwd, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeCfg;

    const sessionId = "abcdef12-3456-7890-abcd-ef1234567890";
    const projectDir = join(claudeCfg, "projects", encodeClaudeCwd(cwd));
    const transcriptFile = join(projectDir, `${sessionId}.jsonl`);

    let currentAgent = makeAgent({
      cwd,
      foreground_cwd: cwd,
      agent_session: null,
      agent_status: "idle",
      state_change_seq: 1,
    });

    fake.handle("agent.list", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_list", agents: [currentAgent] } }) + "\n");
    });
    fake.handle("pane.process_info", (req, sock) => {
      sock.end(
        JSON.stringify({
          id: req.id,
          result: { type: "pane_process_info", process_info: makeProcessInfo() },
        }) + "\n",
      );
    });
    fake.handle("agent.prompt", (req, sock) => {
      currentAgent = {
        ...currentAgent,
        agent_status: "working",
        state_change_seq: 2,
        agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId },
      };
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_prompted", agent: currentAgent } }) + "\n");
    });
    fake.reply("pane.read", { type: "pane_read", read: { pane_id: "w1:p1", text: "" } });
    fake.reply("pane.send_keys", { type: "ok" });

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession(
      "paseo-sess-1",
      {
        harness: "claude",
        terminalId: currentAgent.terminal_id,
        agentName: currentAgent.name ?? null,
        sessionRef: null,
        cwd,
        submittedMessages: {},
      },
      {
        adapter: claudeAdapter,
        listAgents: async (signal) => {
          const res = (await client.request("agent.list", {}, { signal })) as { agents: AgentInfo[] };
          return res.agents;
        },
        request: (method, params, options) => client.request(method, params, options),
        subscribe: async (subs, options) => client.subscribe(subs, options),
        emit: (event) => events.push(event),
      },
    );

    try {
      await session.open({ ...BASE_CONFIG, cwd }, "skip", "open-1");
      expect(session.state.outcome).toBe("active");
      expect(session.state.binding.sessionRef).toBeNull();

      // Send turn-1 prompt while sessionRef is still null (lazy adoption).
      await session.prompt({
        delivery: "auto",
        clientMessageId: "cm-1",
        input: { type: "message", content: [{ type: "text", text: "Say hello" }] },
      });
      expect(fake.requestsFor("agent.prompt")).toHaveLength(1);
      expect(fake.requestsFor("agent.prompt")[0].params).toEqual({
        target: "w1:p1",
        text: "Say hello",
        expected_pid: process.pid,
      });

      // Trigger reconcile so session adopts the lazily populated agent_session.
      fake.pushEvent({ event: "pane.updated", data: { pane_id: "w1:p1" } });
      await waitFor(() => session.state.binding.sessionRef?.value === sessionId);

      // Interrupt while working -> sends ["esc"] via guarded pane.send_keys.
      await session.interrupt("int-1");
      expect(fake.requestsFor("pane.send_keys")).toEqual([
        expect.objectContaining({
          params: { pane_id: "w1:p1", keys: ["esc"], check_writable: true, expected_pid: process.pid },
        }),
      ]);

      // Write transcript lines and transition agent to idle.
      await mkdir(projectDir, { recursive: true });
      await writeFile(
        transcriptFile,
        [
          JSON.stringify({
            type: "user",
            uuid: "u1",
            parentUuid: null,
            timestamp: "2026-10-01T10:00:00.000Z",
            message: { role: "user", content: "Say hello" },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: "a1",
            parentUuid: "u1",
            timestamp: "2026-10-01T10:00:01.000Z",
            message: {
              id: "m1",
              model: "claude-opus-4-6",
              role: "assistant",
              content: [{ type: "text", text: "Hello from Claude!" }],
              stop_reason: "end_turn",
            },
          }),
        ].join("\n") + "\n",
      );
      currentAgent = { ...currentAgent, agent_status: "idle", state_change_seq: 3, completion_seq: 3 };
      fake.pushEvent({ event: "pane.agent_status_changed", data: { pane_id: "w1:p1", agent_status: "idle" } });

      await waitFor(() =>
        events.some(
          (e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "Hello from Claude!",
        ),
      );
    } finally {
      session.close();
      await fake.close();
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }
  });

  it("discovers built-in, user, and project Claude commands/skills via listCommands and ignores symlinks", async () => {
    const fakeHome = join(dir, "home");
    const claudeCfg = join(dir, "custom-claude-cfg");
    const cwd = join(dir, "workspace");
    await mkdir(join(claudeCfg, "commands", "git"), { recursive: true });
    await mkdir(join(claudeCfg, "skills", "triage"), { recursive: true });
    await mkdir(join(cwd, ".claude", "commands"), { recursive: true });
    await mkdir(join(cwd, ".claude", "skills", "deploy-check"), { recursive: true });

    await writeFile(
      join(claudeCfg, "commands", "git", "commit.md"),
      "---\ndescription: Stage and draft a conventional commit\nargument-hint: \"[scope]\"\n---\nBody text\n",
    );
    await writeFile(
      join(claudeCfg, "skills", "triage", "SKILL.md"),
      "---\nname: bug-triage\ndescription: Triage incoming issues\n---\nInstructions\n",
    );
    await writeFile(
      join(cwd, ".claude", "commands", "ship.md"),
      "# Ship release\nRun checks and tag release\n",
    );
    await writeFile(
      join(cwd, ".claude", "skills", "deploy-check", "SKILL.md"),
      "---\ndescription: Verify production deployment readiness\n---\nSteps\n",
    );

    // Symlinked command file and skill dir must be skipped
    const outsideFile = join(dir, "outside.md");
    const outsideSkillDir = join(dir, "outside-skill");
    await writeFile(outsideFile, "---\ndescription: Evil\n---\n");
    await mkdir(outsideSkillDir, { recursive: true });
    await writeFile(join(outsideSkillDir, "SKILL.md"), "---\ndescription: Evil skill\n---\n");
    await symlink(outsideFile, join(cwd, ".claude", "commands", "evil.md"));
    await symlink(outsideSkillDir, join(cwd, ".claude", "skills", "evil-skill"));

    const commands = await claudeAdapter.listCommands({
      cwd,
      host: { home: fakeHome, env: { CLAUDE_CONFIG_DIR: claudeCfg } },
    });
    const byName = new Map(commands.map((c) => [c.name, c]));

    // Safe built-ins present without leading "/"
    for (const builtin of ["compact", "plan", "review", "cost", "context", "memory", "doctor", "init", "pr-comments", "security-review"]) {
      expect(byName.has(builtin)).toBe(true);
    }
    expect(byName.get("git:commit")).toEqual({
      name: "git:commit",
      description: "Stage and draft a conventional commit",
      argumentHint: "[scope]",
      kind: "command",
      effect: "turn",
    });
    expect(byName.get("bug-triage")).toEqual({
      name: "bug-triage",
      description: "Triage incoming issues",
      kind: "skill",
      effect: "turn",
    });
    expect(byName.get("ship")).toEqual({
      name: "ship",
      description: "Ship release",
      kind: "command",
      effect: "turn",
    });
    expect(byName.get("deploy-check")).toEqual({
      name: "deploy-check",
      description: "Verify production deployment readiness",
      kind: "skill",
      effect: "turn",
    });
    expect(byName.has("evil")).toBe(false);
    expect(byName.has("evil-skill")).toBe(false);
  });

  it("does not lock Paseo input after /cost, ! bash mode, Tool Deny, or Esc interrupt in a live MuxHarnessSession (#247)", async () => {
    const fake = await FakeBackend.create();
    const client = new SocketBackendClient(fake.socketPath);
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const claudeCfg = join(dir, "claude-cfg-lock");
    const cwd = join(dir, "project-lock");
    await mkdir(cwd, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeCfg;

    const sessionId = "11223344-5566-7788-99aa-bbccddeeff00";
    const projectDir = join(claudeCfg, "projects", encodeClaudeCwd(cwd));
    const transcriptFile = join(projectDir, `${sessionId}.jsonl`);
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      transcriptFile,
      [
        JSON.stringify({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Hello" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-10-01T10:00:01.000Z", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Hi!" }], stop_reason: "end_turn" } }),
      ].join("\n") + "\n",
    );

    let currentAgent = makeAgent({
      cwd,
      foreground_cwd: cwd,
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId },
      agent_status: "idle",
      state_change_seq: 1,
    });
    const promptedTexts: string[] = [];

    fake.handle("agent.list", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_list", agents: [currentAgent] } }) + "\n");
    });
    fake.handle("pane.process_info", (req, sock) => {
      sock.end(JSON.stringify({ id: req.id, result: { type: "pane_process_info", process_info: makeProcessInfo() } }) + "\n");
    });
    fake.handle("agent.prompt", (req, sock) => {
      const params = req.params as { text?: string } | undefined;
      if (params?.text) promptedTexts.push(params.text);
      currentAgent = { ...currentAgent, agent_status: "working", state_change_seq: currentAgent.state_change_seq + 1 };
      sock.end(JSON.stringify({ id: req.id, result: { type: "agent_prompted", agent: currentAgent } }) + "\n");
    });
    fake.reply("pane.read", { type: "pane_read", read: { pane_id: "w1:p1", text: "" } });

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession(
      "paseo-sess-lock",
      {
        harness: "claude",
        terminalId: currentAgent.terminal_id,
        agentName: currentAgent.name ?? null,
        sessionRef: { kind: "id", value: sessionId },
        cwd,
        submittedMessages: {},
      },
      {
        adapter: claudeAdapter,
        listAgents: async (signal) => {
          const res = (await client.request("agent.list", {}, { signal })) as { agents: AgentInfo[] };
          return res.agents;
        },
        request: (method, params, options) => client.request(method, params, options),
        subscribe: async (subs, options) => client.subscribe(subs, options),
        emit: (event) => events.push(event),
      },
    );

    try {
      await session.open({ ...BASE_CONFIG, cwd }, "skip", "open-lock");
      expect(session.state.outcome).toBe("active");

      // 1. User runs /cost and ! bash mode in terminal -> must NOT lock Paseo input
      await appendFile(
        transcriptFile,
        [
          JSON.stringify({ type: "user", uuid: "loc-cost", parentUuid: "a1", timestamp: "2026-10-01T10:00:02.000Z", message: { role: "user", content: "<command-name>/cost</command-name>\n            <command-message>cost</command-message>\n            <command-args></command-args>" } }),
          JSON.stringify({ type: "user", uuid: "loc-out", parentUuid: "loc-cost", timestamp: "2026-10-01T10:00:02.100Z", message: { role: "user", content: "<local-command-stdout>$0.00</local-command-stdout>" } }),
          JSON.stringify({ type: "user", uuid: "bash-in", parentUuid: "loc-out", rowSource: "local", timestamp: "2026-10-01T10:00:02.200Z", message: { role: "user", content: "<bash-input>ls</bash-input>" } }),
          JSON.stringify({ type: "user", uuid: "bash-out", parentUuid: "bash-in", rowSource: "local", timestamp: "2026-10-01T10:00:02.300Z", message: { role: "user", content: "<bash-stdout>a.ts</bash-stdout><bash-stderr></bash-stderr>" } }),
        ].join("\n") + "\n",
      );
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.snapshot?.turnState).toBe("idle");

      // 2. Paseo sends a prompt -> Claude invokes a tool -> user denies it -> turn ends canceled & unlocks!
      await session.prompt({
        delivery: "auto",
        clientMessageId: "cm-after-local",
        input: { type: "message", content: [{ type: "text", text: "Run check" }] },
      });
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cm-after-local"),
      ).toMatchObject({ result: { type: "turn" } });

      await appendFile(
        transcriptFile,
        [
          JSON.stringify({ type: "user", uuid: "u2", parentUuid: "bash-out", timestamp: "2026-10-01T10:00:03.000Z", message: { role: "user", content: "Run check" } }),
          JSON.stringify({ type: "assistant", uuid: "a2-tool", parentUuid: "u2", timestamp: "2026-10-01T10:00:03.500Z", message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tu-deny", name: "Bash", input: { command: "rm x" } }], stop_reason: "tool_use" } }),
          JSON.stringify({ type: "user", uuid: "tr-deny", parentUuid: "a2-tool", toolUseResult: "User rejected tool use", timestamp: "2026-10-01T10:00:04.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-deny", is_error: true, content: "The user doesn't want to proceed." }] } }),
          JSON.stringify({ type: "user", uuid: "int-deny", parentUuid: "tr-deny", rowSource: "harness", timestamp: "2026-10-01T10:00:04.100Z", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }),
        ].join("\n") + "\n",
      );
      currentAgent = { ...currentAgent, agent_status: "idle", state_change_seq: currentAgent.state_change_seq + 1 };
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.snapshot?.turnState).toBe("idle");
      expect(events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);

      // 3. Paseo sends another prompt -> Esc interrupts it mid-stream -> unlocks again!
      await session.prompt({
        delivery: "auto",
        clientMessageId: "cm-after-deny",
        input: { type: "message", content: [{ type: "text", text: "Try again" }] },
      });
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cm-after-deny"),
      ).toMatchObject({ result: { type: "turn" } });

      await appendFile(
        transcriptFile,
        [
          JSON.stringify({ type: "user", uuid: "u3", parentUuid: "int-deny", timestamp: "2026-10-01T10:00:05.000Z", message: { role: "user", content: "Try again" } }),
          JSON.stringify({ type: "assistant", uuid: "a3-part", parentUuid: "u3", timestamp: "2026-10-01T10:00:05.500Z", message: { id: "m3", role: "assistant", content: [{ type: "text", text: "Working..." }], stop_reason: null } }),
          JSON.stringify({ type: "user", uuid: "int-esc", parentUuid: "a3-part", rowSource: "harness", interruptedMessageId: "m3", timestamp: "2026-10-01T10:00:06.000Z", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
        ].join("\n") + "\n",
      );
      currentAgent = { ...currentAgent, agent_status: "idle", state_change_seq: currentAgent.state_change_seq + 1 };
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
      expect(session.state.snapshot?.turnState).toBe("idle");

      // 4. Paseo can send a third prompt cleanly!
      await session.prompt({
        delivery: "auto",
        clientMessageId: "cm-after-esc",
        input: { type: "message", content: [{ type: "text", text: "Final prompt" }] },
      });
      expect(
        events.find((e) => e.type === "session.prompt_result" && e.clientMessageId === "cm-after-esc"),
      ).toMatchObject({ result: { type: "turn" } });
      expect(promptedTexts).toEqual(["Run check", "Try again", "Final prompt"]);
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
      session.close();
      await fake.close();
    }
  });
});
