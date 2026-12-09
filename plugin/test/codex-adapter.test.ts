import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { bindingOf } from "../server/binding.js";
import { BackendError } from "../server/backend/types.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { MuxHarnessSession } from "../server/session.js";
import { codexAdapter, isCodexProcess } from "../server/harness/codex/adapter.js";
import { CODEX_BUILTIN_COMMANDS } from "../server/harness/codex/commands.js";
import { mockBackendRequest } from "./fake-backend.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sampleAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-codex-1",
    name: "codex-main",
    agent: "codex",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "Codex",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: {
      source: "herdr:codex",
      agent: "codex",
      kind: "id",
      value: "01a236f5-d757-7942-b0d8-da27ca53d755",
    },
    workspace_id: "ws-1",
    tab_id: "tab-1",
    pane_id: "pane-1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/repo",
    foreground_cwd: "/repo",
    revision: 1,
    ...overrides,
  };
}

describe("codexAdapter", () => {
  it("exposes expected metadata, launch spec, resumeArgs, and interruptKeys", () => {
    expect(codexAdapter.id).toBe("codex");
    expect(codexAdapter.label).toBe("Codex");
    expect(codexAdapter.settingKey).toBe("enableCodex");
    expect(codexAdapter.nativeKinds).toEqual(["codex"]);
    expect(codexAdapter.muxIntegration).toBe("codex");
    expect(codexAdapter.binding).toBe("native-ref");
    expect(codexAdapter.sessionRefTiming).toBe("lazy");
    expect(codexAdapter.turnEvidence).toBe("transcript");
    expect(codexAdapter.interruptKeys).toEqual(["esc"]);
    expect(codexAdapter.interrupt).toBeUndefined();
    expect(codexAdapter.launch?.kind).toBe("codex");
    expect(codexAdapter.launch?.args({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true })).toEqual([]);

    const id = "01a236f5-d757-7942-b0d8-da27ca53d755";
    expect(codexAdapter.resumeArgs?.({ kind: "id", value: id })).toEqual(["resume", id]);
    expect(() => codexAdapter.resumeArgs?.({ kind: "id", value: "--bad-flag" })).toThrow();
    expect(() => codexAdapter.resumeArgs?.({ kind: "path", value: "/tmp/rollout.jsonl" })).toThrow();
  });

  it("identifies interactive Codex processes and rejects non-TUI subcommands or shells", () => {
    const proc = (foreground: PaneProcessInfo["foreground_processes"]): PaneProcessInfo => ({
      pane_id: "pane-1",
      shell_pid: 100,
      foreground_process_group_id: 200,
      tty: "/dev/pts/1",
      foreground_processes: foreground,
    });

    expect(isCodexProcess(proc([{ pid: 200, name: "codex", argv0: "codex", argv: ["codex"] }]))).toBe(true);
    expect(isCodexProcess(proc([{ pid: 200, name: "codex", argv0: "/home/u/.local/bin/codex", argv: ["codex", "resume", "abc"] }]))).toBe(true);
    expect(isCodexProcess(proc([{ pid: 200, name: "node", argv0: "node", argv: ["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"] }]))).toBe(true);

    // Non-TUI subcommands and shells are rejected
    expect(isCodexProcess(proc([{ pid: 200, name: "codex", argv0: "codex", argv: ["codex", "app-server"] }]))).toBe(false);
    expect(isCodexProcess(proc([{ pid: 200, name: "codex", argv0: "codex", argv: ["codex", "exec", "hi"] }]))).toBe(false);
    expect(isCodexProcess(proc([{ pid: 200, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }]))).toBe(false);
    expect(isCodexProcess(proc([{ pid: 999, name: "codex", argv0: "codex", argv: ["codex"] }]))).toBe(false);
  });

  it("submits prompts via the backend agent.prompt and classifies accepted, rejected, and uncertain replies", async () => {
    const ref = { kind: "id" as const, value: "01a236f5-d757-7942-b0d8-da27ca53d755" };
    const target = {
      pid: 200,
      ref,
      instanceId: "200:1234",
      paneId: "pane-1",
      terminalId: "term-codex-1",
      agentKind: "codex",
    };

    const calls: { method: string; params?: Record<string, unknown> }[] = [];
    const accepted = await codexAdapter.submitPrompt(target, "Fix lint", {
      signal: new AbortController().signal,
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        return { type: "agent_prompted", agent: sampleAgent() };
      }),
    });
    expect(accepted).toEqual({ type: "accepted" });
    expect(calls).toEqual([
      { method: "pane.read", params: { pane_id: "pane-1", source: "visible", strip_ansi: false } },
      { method: "agent.prompt", params: { target: "pane-1", text: "Fix lint" } },
    ]);

    // Definite backend pre-write rejection (e.g. blocked on approval)
    const rejected = await codexAdapter.submitPrompt(target, "Fix lint", {
      signal: new AbortController().signal,
      request: async () => {
        throw new BackendError("agent_blocked", "Agent is blocked");
      },
    });
    expect(rejected).toEqual({ type: "rejected", message: "Agent is blocked" });

    // Wrong agent kind returned -> uncertain (never resend)
    const wrongAgent = await codexAdapter.submitPrompt(target, "Fix lint", {
      signal: new AbortController().signal,
      request: mockBackendRequest(async () => ({ type: "agent_prompted", agent: sampleAgent({ agent: "claude" }) })),
    });
    expect(wrongAgent.type).toBe("uncertain");

    // Lazy ref (null before turn 1) still accepts valid codex response
    const lazyAccepted = await codexAdapter.submitPrompt({ ...target, ref: null }, "First turn", {
      signal: new AbortController().signal,
      request: mockBackendRequest(async () => ({ type: "agent_prompted", agent: sampleAgent({ agent_session: null }) })),
    });
    expect(lazyAccepted).toEqual({ type: "accepted" });
  });

  it("sends Esc via pane.send_keys on interrupt through MuxHarnessSession with mock backend", async () => {
    const events: ProviderEvent[] = [];
    const sent: { method: string; params?: Record<string, unknown> }[] = [];
    let currentAgent = sampleAgent({ agent_status: "idle", agent_session: null });
    const adapterWithFakePid = {
      ...codexAdapter,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}:fixed` }),
    };

    const binding = bindingOf(currentAgent, adapterWithFakePid);
    const session = new MuxHarnessSession("sess-codex-int", binding, {
      adapter: adapterWithFakePid,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async (method, params) => {
        sent.push({ method, params });
        if (method === "agent.get") return { type: "agent_info", agent: currentAgent };
        if (method === "agent.list") return { type: "agent_list", agents: [currentAgent] };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "pane-1",
              shell_pid: 100,
              foreground_process_group_id: 200,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 200, name: "codex", argv0: "codex", argv: ["codex"] }],
            },
          };
        }
        if (method === "agent.prompt") {
          currentAgent = sampleAgent({ agent_status: "working", state_change_seq: 2, agent_session: null });
          return { type: "agent_prompted", agent: currentAgent };
        }
        if (method === "pane.send_keys") return { type: "ok" };
        return { type: "ok" };
      }),
      subscribe: async () => ({
        [Symbol.asyncIterator]: async function* () {},
        close() {},
      }),
      emit: (event) => { events.push(event); },
      bindHistoryDelayMs: 5,
    });

    try {
      await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
      await session.live.reconcile();
      expect(events.some((e) => e.type === "session.opened")).toBe(true);

      await session.prompt({
        clientMessageId: "m1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Run build" }] },
      });
      expect(sent.some((c) => c.method === "agent.prompt")).toBe(true);

      await session.interrupt("req-stop");
      expect(sent).toContainEqual({ method: "pane.send_keys", params: { pane_id: "pane-1", keys: ["esc"] } });
      expect(events).toContainEqual({ type: "request.completed", requestId: "req-stop" });
    } finally {
      session.close();
    }
  });

  it("discovers built-in Codex commands plus local prompts and skills while rejecting symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-mux-codex-cmds-"));
    tempDirs.push(root);
    const codexDir = join(root, "codex-home");
    const repoDir = join(root, "repo");

    await mkdir(join(codexDir, "prompts", "ops"), { recursive: true });
    await mkdir(join(codexDir, "skills", "triage"), { recursive: true });
    await mkdir(join(codexDir, "skills", "shared"), { recursive: true });
    await mkdir(join(repoDir, ".agents", "skills", "shared"), { recursive: true });
    await mkdir(join(repoDir, ".agents", "skills", "repo-check"), { recursive: true });

    await writeFile(
      join(codexDir, "prompts", "ops", "deploy-check.md"),
      "---\ndescription: Verify deployment readiness\nargument-hint: <env>\n---\nBody text\n",
      "utf8",
    );
    await writeFile(
      join(codexDir, "skills", "triage", "SKILL.md"),
      "---\nname: triage\ndescription: >-\n  Triage failing CI runs\n---\nInstructions\n",
      "utf8",
    );
    await writeFile(
      join(codexDir, "skills", "shared", "SKILL.md"),
      "---\nname: shared\ndescription: User-level shared skill\n---\n",
      "utf8",
    );
    await writeFile(
      join(repoDir, ".agents", "skills", "shared", "SKILL.md"),
      "---\nname: shared\ndescription: Project-level shared skill\n---\n",
      "utf8",
    );
    await writeFile(
      join(repoDir, ".agents", "skills", "repo-check", "SKILL.md"),
      "# Run repository sanity checks\nDetails...\n",
      "utf8",
    );

    // Symlinked prompt and symlinked skill directory must be ignored
    const outsideMd = join(root, "outside.md");
    await writeFile(outsideMd, "---\ndescription: Outside\n---\n", "utf8");
    await symlink(outsideMd, join(codexDir, "prompts", "evil-link.md"));
    const outsideSkillDir = join(root, "outside-skill");
    await mkdir(outsideSkillDir, { recursive: true });
    await writeFile(join(outsideSkillDir, "SKILL.md"), "---\nname: evil-skill\ndescription: Outside\n---\n", "utf8");
    await symlink(outsideSkillDir, join(codexDir, "skills", "evil-skill"));

    const commands = await codexAdapter.listCommands!({
      cwd: repoDir,
      host: { home: root, env: { CODEX_HOME: codexDir } },
    });

    for (const builtin of CODEX_BUILTIN_COMMANDS) {
      expect(commands.some((cmd) => cmd.name === builtin.name && !cmd.name.startsWith("/"))).toBe(true);
    }
    expect(commands).toContainEqual({
      name: "ops:deploy-check",
      description: "Verify deployment readiness",
      argumentHint: "<env>",
      kind: "command",
    });
    expect(commands).toContainEqual({
      name: "triage",
      description: "Triage failing CI runs",
      kind: "skill",
    });
    expect(commands).toContainEqual({
      name: "shared",
      description: "Project-level shared skill",
      kind: "skill",
    });
    expect(commands).toContainEqual({
      name: "repo-check",
      description: "Run repository sanity checks",
      kind: "skill",
    });
    expect(commands.some((cmd) => cmd.name === "evil-link" || cmd.name === "evil-skill")).toBe(false);
  });
});
