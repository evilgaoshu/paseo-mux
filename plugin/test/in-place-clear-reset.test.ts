import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MUX_BIND_OPTION, MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { MuxHarnessSession } from "../server/session.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { parseAgyModelsOutput } from "../server/harness/agy/models.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { buildClaudeCatalog } from "../server/harness/claude/models.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import { ModelCache } from "../server/config.js";
import type { HarnessAdapter, HarnessConfig } from "../server/harness/types.js";
import { resetAgentInPane, stripSessionArgsFromArgv, type ResetInPaneDeps } from "../server/reset.js";
import type { LiveLocalProcess, ProcessIdentityReadOptions } from "../server/backend/process-instance.js";
import { LaunchError } from "../server/launch.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { createSocketProvider } from "./support/socket-backend.js";
import { noChats, paseoWithoutChats } from "./support/paseo-handles.js";
import { owning, owningProcess } from "./support/origin-owner.js";

const tempDirs: string[] = [];
const fakeBackends: FakeBackend[] = [];
const openConnections: ProviderConnection[] = [];
async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(join(tmpdir(), "pmx-clear-reset-"));
  const resolved = await realpath(raw);
  tempDirs.push(resolved);
  return resolved;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const conn of openConnections.splice(0)) await conn.close();
  for (const backend of fakeBackends.splice(0)) await backend.close();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/repo",
  env: { PASEO_AGENT_ID: "agent-2" },
  mcpServers: {},
  settings: {},
  persist: true,
};

// Socket-backed provider tests can stall past Vitest's 1s `waitFor` default when the full suite runs concurrently on a busy VM.
const SOCKET_EVENT_WAIT_OPTS = { timeout: 5_000 } as const;

describe("stripSessionArgsFromArgv", () => {
  it("strips session/resume/continue flags while preserving custom user flags across claude, codex, pi, and agy", () => {
    expect(
      stripSessionArgsFromArgv("claude", [
        "claude",
        "--dangerously-skip-permissions",
        "--resume",
        "11111111-2222-3333-4444-555555555555",
        "--mcp-config",
        "/etc/mcp.json",
        "--continue",
      ]),
    ).toEqual(["--dangerously-skip-permissions", "--mcp-config", "/etc/mcp.json"]);

    expect(
      stripSessionArgsFromArgv("claude", ["claude", "--session-id=old-id", "-r", "old-2", "--verbose"]),
    ).toEqual(["--verbose"]);

    expect(
      stripSessionArgsFromArgv("codex", ["codex", "--full-auto", "resume", "thread-123"]),
    ).toEqual(["--full-auto"]);

    expect(
      stripSessionArgsFromArgv("codex", [
        "node",
        "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
        "--full-auto",
        "resume",
        "--last",
      ]),
    ).toEqual(["--full-auto"]);

    expect(
      stripSessionArgsFromArgv(
        "pi",
        ["pi", "--no-tools", "--session", "/tmp/old.jsonl", "--model", "anthropic/old", "-c"],
        ["--model", "anthropic/new", "--thinking", "high"],
      ),
    ).toEqual(["--no-tools", "--model", "anthropic/new", "--thinking", "high"]);

    expect(
      stripSessionArgsFromArgv("agy", ["agy", "--conversation", "conv-old-1", "--some-flag"]),
    ).toEqual(["--some-flag"]);
  });
});

describe("resetAgentInPane: Stage 1 in-process reset and Stage 2 in-pane restart fallback", () => {
  it("resets Claude Code in-process via /clear without SIGTERM when sessionRef switches cleanly", async () => {
    const signals: number[] = [];
    const prompts: Array<Record<string, unknown>> = [];
    let sessionId = "claude-old-1111";
    let clock = 0;

    const adapter = {
      ...claudeAdapter,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }),
    };

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [
            {
              pane_id: "hc:t1",
              terminal_id: "hc:t1",
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              focused: true,
              agent_status: "idle",
              cwd: "/repo",
              foreground_cwd: "/repo",
              revision: 1,
            },
          ],
        };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [
            {
              terminal_id: "hc:t1",
              name: "paseo-claude",
              agent: "claude",
              agent_status: "idle",
              agent_session: { source: "herdr-core:claude-pid", agent: "claude", kind: "id", value: sessionId },
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              pane_id: "hc:t1",
              focused: true,
              interactive_ready: true,
              cwd: "/repo",
              revision: 1,
            },
          ],
        };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:t1",
            shell_pid: 100,
            foreground_process_group_id: 200,
            foreground_processes: [{ pid: 200, name: "claude", argv0: "claude", argv: ["claude"] }],
          },
        };
      }
      if (method === "pane.process_identity") {
        return {
          type: "pane_process_identity",
          supported: true,
          remote: false,
          host: null,
          pid: 200,
          instanceId: "200@start",
          tty: "/dev/ttys001",
        };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:t1", text: "❯ \n" } };
      }
      if (method === "agent.prompt") {
        prompts.push(params ?? {});
        if (params?.text === "/clear") {
          sessionId = "claude-new-2222";
        }
        return {
          type: "agent_prompted",
          agent: {
            terminal_id: "hc:t1",
            name: "paseo-claude",
            agent: "claude",
            agent_status: "idle",
            agent_session: { source: "herdr-core:claude-pid", agent: "claude", kind: "id", value: sessionId },
            workspace_id: "hc:ws:repo",
            tab_id: "hc:tab:repo:main",
            pane_id: "hc:t1",
            focused: true,
            interactive_ready: true,
            revision: 2,
          },
        };
      }
      throw new Error(`unexpected method: ${method}`);
    });

    const result = await resetAgentInPane(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        signal: (pid) => signals.push(pid),
        checkDirectory: async () => {},
        readProcessInstanceId: async (pid) => `${pid}@start`,
        inspectLocalProcess: async (pid) => ({
          pid,
          name: "zsh",
          argv: ["-zsh"],
          cmdline: "-zsh",
          instanceId: `${pid}@start`,
        }),
      },
      adapter,
      BASE_CONFIG,
      { terminalId: "hc:t1", paneId: "hc:t1", owner: owning("claude-old-1111") },
      new AbortController().signal,
    );

    expect(signals).toEqual([]);
    expect(prompts).toEqual([{ target: "hc:t1", text: "/clear", expected_pid: 200 }]);
    expect(result).toEqual({
      agentName: "paseo-claude",
      terminalId: "hc:t1",
      paneId: "hc:t1",
      tabId: "hc:tab:repo:main",
      workspaceId: "hc:ws:repo",
      createdWorkspace: false,
      cwd: "/repo",
      sessionRef: { kind: "id", value: "claude-new-2222" },
    });
  });

  it("keeps Stage 1 in-process /clear for Claude Code when Paseo clones unchanged model/thinkingOption, and restarts only when changed", async () => {
    const runScenario = async (scenario: {
      origin: { terminalId: string; paneId: string; model?: string; thinkingOption?: string };
      config: ProviderSessionConfig;
      leaderArgv?: string[];
    }) => {
      const signals: number[] = [];
      const prompts: Array<Record<string, unknown>> = [];
      const starts: Array<Record<string, unknown>> = [];
      let phase: "old" | "shell" | "restarted" = "old";
      let sessionId = "claude-old-1111";
      let clock = 0;

      const adapter = {
        ...claudeAdapter,
        inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }),
      };

      const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: [
              {
                pane_id: "hc:t1",
                terminal_id: "hc:t1",
                workspace_id: "hc:ws:repo",
                tab_id: "hc:tab:repo:main",
                focused: true,
                agent_status: "idle",
                cwd: "/repo",
                foreground_cwd: "/repo",
                revision: 1,
              },
            ],
          };
        }
        if (method === "agent.list" || method === "agent.get") {
          const agents =
            phase === "shell"
              ? []
              : [
                  {
                    terminal_id: "hc:t1",
                    name: "paseo-claude",
                    agent: "claude",
                    agent_status: "idle",
                    agent_session: { source: "herdr-core:claude-pid", agent: "claude", kind: "id", value: sessionId },
                    workspace_id: "hc:ws:repo",
                    tab_id: "hc:tab:repo:main",
                    pane_id: "hc:t1",
                    focused: true,
                    interactive_ready: true,
                    cwd: "/repo",
                    revision: 1,
                  },
                ];
          if (method === "agent.get") {
            if (!agents[0]) throw new BackendError("agent_not_found", "gone");
            return { type: "agent_info", agent: agents[0] };
          }
          return { type: "agent_list", agents };
        }
        if (method === "pane.process_info") {
          const pid = phase === "old" ? 200 : phase === "shell" ? 100 : 201;
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t1",
              shell_pid: 100,
              foreground_process_group_id: pid,
              foreground_processes: [
                phase === "shell"
                  ? { pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }
                  : { pid, name: "claude", argv0: "claude", argv: scenario.leaderArgv ?? ["claude"] },
              ],
            },
          };
        }
        if (method === "pane.process_identity") {
          const pid = phase === "old" ? 200 : phase === "shell" ? 100 : 201;
          return { type: "pane_process_identity", supported: true, remote: false, host: null, pid, instanceId: `${pid}@s`, tty: "/dev/ttys001" };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:t1", text: "❯ \n" } };
        }
        if (method === "pane.send_keys") {
          return { type: "ok" };
        }
        if (method === "agent.prompt") {
          prompts.push(params ?? {});
          if (params?.text === "/clear") sessionId = "claude-new-2222";
          return {
            type: "agent_prompted",
            agent: {
              terminal_id: "hc:t1",
              name: "paseo-claude",
              agent: "claude",
              agent_status: "idle",
              agent_session: { source: "herdr-core:claude-pid", agent: "claude", kind: "id", value: sessionId },
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              pane_id: "hc:t1",
              focused: true,
              interactive_ready: true,
              revision: 2,
            },
          };
        }
        if (method === "agent.start") {
          starts.push(params ?? {});
          phase = "restarted";
          sessionId = "claude-restarted-3333";
          return {
            type: "agent_started",
            agent: {
              terminal_id: "hc:t1",
              name: "paseo-claude",
              agent: null,
              agent_status: "unknown",
              agent_session: null,
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              pane_id: "hc:t1",
              focused: true,
              launch_pending: true,
              interactive_ready: false,
              revision: 2,
            },
          };
        }
        throw new Error(`unexpected method: ${method}`);
      });

      const result = await resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          signal: (pid) => {
            signals.push(pid);
            phase = "shell";
          },
          checkDirectory: async () => {},
          readProcessInstanceId: async (pid) => `${pid}@s`,
          inspectLocalProcess: async (pid) => ({
            pid,
            name: "zsh",
            argv: ["-zsh"],
            cmdline: "-zsh",
            instanceId: `${pid}@s`,
          }),
        },
        adapter,
        scenario.config,
        { owner: owning("claude-old-1111"), ...scenario.origin },
        new AbortController().signal,
      );
      return { signals, prompts, starts, result };
    };

    // 1. Unchanged cloned model + thinkingOption (common Paseo `/clear` case): in-process `/clear`, zero SIGTERM.
    const unchanged = await runScenario({
      origin: { terminalId: "hc:t1", paneId: "hc:t1", model: "claude-opus-4-6", thinkingOption: "high" },
      config: { ...BASE_CONFIG, model: "claude-opus-4-6", thinkingOption: "high" },
    });
    expect(unchanged.signals).toEqual([]);
    expect(unchanged.starts).toEqual([]);
    expect(unchanged.prompts).toEqual([{ target: "hc:t1", text: "/clear", expected_pid: 200 }]);
    expect(unchanged.result?.sessionRef).toEqual({ kind: "id", value: "claude-new-2222" });

    // 2. Unchanged model with thinkingOption omitted on replacement config: still in-process `/clear`.
    const unchangedModelOnly = await runScenario({
      origin: { terminalId: "hc:t1", paneId: "hc:t1", model: "claude-sonnet-4-6", thinkingOption: "high" },
      config: { ...BASE_CONFIG, model: "claude-sonnet-4-6" },
    });
    expect(unchangedModelOnly.signals).toEqual([]);
    expect(unchangedModelOnly.prompts).toEqual([{ target: "hc:t1", text: "/clear", expected_pid: 200 }]);

    // 3. Legacy origin without model/thinkingOption, but running CLI argv already matches: still in-process `/clear`.
    const argvMatch = await runScenario({
      origin: { terminalId: "hc:t1", paneId: "hc:t1" },
      config: { ...BASE_CONFIG, model: "sonnet", thinkingOption: "high" },
      leaderArgv: ["claude", "--model", "sonnet", "--effort", "high"],
    });
    expect(argvMatch.signals).toEqual([]);
    expect(argvMatch.prompts).toEqual([{ target: "hc:t1", text: "/clear", expected_pid: 200 }]);

    // 4. User explicitly changed model in replacement draft: skip Stage 1 and restart with new flags.
    const changedModel = await runScenario({
      origin: { terminalId: "hc:t1", paneId: "hc:t1", model: "sonnet", thinkingOption: "high" },
      config: { ...BASE_CONFIG, model: "opus", thinkingOption: "high" },
      leaderArgv: ["claude", "--model", "sonnet", "--effort", "high"],
    });
    expect(changedModel.prompts).toEqual([]);
    expect(changedModel.signals).toEqual([200]);
    expect(changedModel.starts[0]).toMatchObject({
      kind: "claude",
      pane_id: "hc:t1",
      args: ["--model", "opus", "--effort", "high"],
    });
    expect(changedModel.result?.sessionRef).toEqual({ kind: "id", value: "claude-restarted-3333" });

    // 5. Terminal switched model to opus (recorded in origin) while launch argv still says sonnet:
    //    switching back to sonnet in Paseo must still restart rather than trusting stale launch argv.
    const staleArgv = await runScenario({
      origin: { terminalId: "hc:t1", paneId: "hc:t1", model: "claude-opus-4-6", thinkingOption: "high" },
      config: { ...BASE_CONFIG, model: "sonnet", thinkingOption: "high" },
      leaderArgv: ["claude", "--model", "sonnet", "--effort", "high"],
    });
    expect(staleArgv.prompts).toEqual([]);
    expect(staleArgv.signals).toEqual([200]);
    expect(staleArgv.starts[0]).toMatchObject({
      kind: "claude",
      args: ["--model", "sonnet", "--effort", "high"],
    });

    // 6. Switching to native-default or Claude `off` (empty launch args) skips Stage 1, restarts,
    //    and strips prior --model/--effort flags while keeping custom user flags.
    const toNativeDefault = await runScenario({
      origin: { terminalId: "hc:t1", paneId: "hc:t1", model: "claude-opus-4-6", thinkingOption: "high" },
      config: { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "off" },
      leaderArgv: ["claude", "--dangerously-skip-permissions", "--model", "opus", "--effort", "high"],
    });
    expect(toNativeDefault.prompts).toEqual([]);
    expect(toNativeDefault.signals).toEqual([200]);
    expect(toNativeDefault.starts[0]).toMatchObject({
      kind: "claude",
      pane_id: "hc:t1",
      args: ["--dangerously-skip-permissions"],
    });
    expect(toNativeDefault.result?.sessionRef).toEqual({ kind: "id", value: "claude-restarted-3333" });
  });

  it("keeps Stage 1 in-process /new for Codex and degraded Pi when cloned model/thinkingOption is unchanged", async () => {
    // Codex with cloned model + reasoning effort matching origin (and argv fallback).
    for (const scenario of [
      {
        label: "codex matching origin",
        origin: { terminalId: "hc:c1", paneId: "hc:c1", model: "gpt-5.4", thinkingOption: "high" },
        argv: ["codex"],
      },
      {
        label: "codex legacy origin matching argv -c",
        origin: { terminalId: "hc:c1", paneId: "hc:c1" },
        argv: ["codex", "-c", "approval_policy=on-request", "--model", "gpt-5.4", "-c", "model_reasoning_effort=high"],
      },
    ]) {
      const signals: number[] = [];
      const prompts: Array<Record<string, unknown>> = [];
      let sessionId = "codex-old-1";
      let clock = 0;

      const adapter = {
        ...codexAdapter,
        inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }),
      };

      const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: [{ pane_id: "hc:c1", terminal_id: "hc:c1", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
          };
        }
        if (method === "agent.list") {
          return {
            type: "agent_list",
            agents: [{ terminal_id: "hc:c1", name: "codex-main", agent: "codex", agent_status: "idle", agent_session: { source: "hc:codex-hook", agent: "codex", kind: "id", value: sessionId }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:c1", focused: true, interactive_ready: true, cwd: "/repo", revision: 1 }],
          };
        }
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: "hc:c1", shell_pid: 10, foreground_process_group_id: 310, foreground_processes: [{ pid: 310, name: "codex", argv0: "codex", argv: scenario.argv }] } };
        }
        if (method === "pane.process_identity") {
          return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 310, instanceId: "310@1", tty: null };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:c1", text: "› \n" } };
        }
        if (method === "agent.prompt") {
          prompts.push(params ?? {});
          if (params?.text === "/new") sessionId = "codex-new-2";
          return {
            type: "agent_prompted",
            agent: { terminal_id: "hc:c1", name: "codex-main", agent: "codex", agent_status: "idle", agent_session: { source: "hc:codex-hook", agent: "codex", kind: "id", value: sessionId }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:c1", focused: true, interactive_ready: true, revision: 2 },
          };
        }
        throw new Error(`unexpected ${method}`);
      });

      const res = await resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          signal: (pid) => signals.push(pid),
          checkDirectory: async () => {},
          readProcessInstanceId: async (pid) => `${pid}@1`,
        },
        adapter,
        { ...BASE_CONFIG, model: "gpt-5.4", thinkingOption: "high" },
        { owner: owning("codex-old-1"), ...scenario.origin },
        new AbortController().signal,
      );
      expect(signals, scenario.label).toEqual([]);
      expect(prompts, scenario.label).toEqual([{ target: "hc:c1", text: "/new", expected_pid: 310 }]);
      expect(res?.sessionRef, scenario.label).toEqual({ kind: "id", value: "codex-new-2" });
    }

    // Degraded Pi (no companion) with unchanged cloned model/thinkingOption: still uses in-process `/new`.
    const piSignals: number[] = [];
    const piPrompts: Array<Record<string, unknown>> = [];
    let piSession = "/sessions/pi-old.jsonl";
    let piClock = 0;

    const degradedPi = {
      ...realPiAdapter,
      checkResetInput: async () => null,
      inputReachable: async () => "degraded" as const,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `backend:${pid}@1` }),
    };
    const piRequest = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "hc:p2", terminal_id: "hc:p2", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [{ terminal_id: "hc:p2", name: "pi-deg", agent: "pi", agent_status: "idle", agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: piSession }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:p2", focused: true, interactive_ready: true, cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: { pane_id: "hc:p2", shell_pid: 10, foreground_process_group_id: 410, foreground_processes: [{ pid: 410, name: "node", argv0: "pi", argv: ["pi"] }] } };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 410, instanceId: "410@1", tty: null };
      }
      if (method === "agent.prompt") {
        piPrompts.push(params ?? {});
        if (params?.text === "/new") piSession = "/sessions/pi-new.jsonl";
        return {
          type: "agent_prompted",
          agent: { terminal_id: "hc:p2", name: "pi-deg", agent: "pi", agent_status: "idle", agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: piSession }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:p2", focused: true, interactive_ready: true, revision: 2 },
        };
      }
      throw new Error(`unexpected ${method}`);
    });

    const piRes = await resetAgentInPane(
      {
        request: piRequest,
        now: () => piClock,
        sleep: async (ms) => {
          piClock += ms;
        },
        signal: (pid) => piSignals.push(pid),
        checkDirectory: async () => {},
        readProcessInstanceId: async (pid) => `${pid}@1`,
      },
      degradedPi,
      { ...BASE_CONFIG, model: "anthropic/claude-sonnet-4-5", thinkingOption: "high" },
      { terminalId: "hc:p2", paneId: "hc:p2", model: "anthropic/claude-sonnet-4-5", thinkingOption: "high", owner: owning("/sessions/pi-old.jsonl", "path") },
      new AbortController().signal,
    );
    expect(piSignals).toEqual([]);
    expect(piPrompts).toEqual([{ target: "hc:p2", text: "/new", expected_pid: 410 }]);
    expect(piRes?.sessionRef).toEqual({ kind: "path", value: "/sessions/pi-new.jsonl" });
  });

  it("resets Pi in-process via /new and syncs live model/thinking via companion configure without SIGTERM", async () => {
    const signals: number[] = [];
    const prompts: Array<Record<string, unknown>> = [];
    const configured: Array<{ model?: string; thinkingLevel?: string }> = [];
    let sessionPath = "/sessions/pi-old.jsonl";
    let clock = 0;

    const adapter = {
      ...realPiAdapter,
      checkResetInput: async () => null,
      inputReachable: async () => "companion" as const,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `pi-inst-${pid}` }),
      configure: async (_target: unknown, changes: { model?: string; thinkingLevel?: string }) => {
        configured.push(changes);
        return { type: "configured" as const, config: { model: changes.model ?? null, thinkingLevel: changes.thinkingLevel ?? null, models: [] } };
      },
    };

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [{ terminal_id: "hc:p1", name: "pi-main", agent: "pi", agent_status: "idle", agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionPath }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:p1", focused: true, interactive_ready: true, cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: { pane_id: "hc:p1", shell_pid: 10, foreground_process_group_id: 210, foreground_processes: [{ pid: 210, name: "node", argv0: "pi", argv: ["pi"] }] } };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 210, instanceId: "210@1", tty: null };
      }
      if (method === "agent.prompt") {
        prompts.push(params ?? {});
        if (params?.text === "/new") sessionPath = "/sessions/pi-new.jsonl";
        return {
          type: "agent_prompted",
          agent: { terminal_id: "hc:p1", name: "pi-main", agent: "pi", agent_status: "idle", agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionPath }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:p1", focused: true, interactive_ready: true, revision: 2 },
        };
      }
      throw new Error(`unexpected ${method}`);
    });

    const result = await resetAgentInPane(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        signal: (pid) => signals.push(pid),
        checkDirectory: async () => {},
        readProcessInstanceId: async (pid) => `${pid}@1`,
        inspectLocalProcess: async (pid) => ({
          pid,
          name: "zsh",
          argv: ["-zsh"],
          cmdline: "-zsh",
          instanceId: `${pid}@1`,
        }),
      },
      adapter,
      { ...BASE_CONFIG, model: "anthropic/claude-sonnet-4-5", thinkingOption: "high" },
      { terminalId: "hc:p1", paneId: "hc:p1", owner: owning("/sessions/pi-old.jsonl", "path") },
      new AbortController().signal,
    );

    expect(signals).toEqual([]);
    expect(prompts).toEqual([{ target: "hc:p1", text: "/new", expected_pid: 210 }]);
    expect(configured).toEqual([{ model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high" }]);
    expect(result?.sessionRef).toEqual({ kind: "path", value: "/sessions/pi-new.jsonl" });

    // Switching Pi to native-default when model is unchanged (legacy origin, clean argv) keeps Stage 1 `/new`
    // and never passes `native-default` to `adapter.configure` (only syncs `thinkingLevel`).
    configured.length = 0;
    prompts.length = 0;
    sessionPath = "/sessions/pi-old-2.jsonl";
    const nativeWithThinking = await resetAgentInPane(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        signal: (pid) => signals.push(pid),
        checkDirectory: async () => {},
        readProcessInstanceId: async (pid) => `${pid}@1`,
        inspectLocalProcess: async (pid) => ({
          pid,
          name: "zsh",
          argv: ["-zsh"],
          cmdline: "-zsh",
          instanceId: `${pid}@1`,
        }),
      },
      adapter,
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL, thinkingOption: "medium" },
      { terminalId: "hc:p1", paneId: "hc:p1", owner: owning("/sessions/pi-old-2.jsonl", "path") },
      new AbortController().signal,
    );
    expect(signals).toEqual([]);
    expect(prompts).toEqual([{ target: "hc:p1", text: "/new", expected_pid: 210 }]);
    expect(configured).toEqual([{ thinkingLevel: "medium" }]);
    expect(nativeWithThinking?.sessionRef).toEqual({ kind: "path", value: "/sessions/pi-new.jsonl" });
  });

  it("re-syncs Pi model and thinking after /new even when unchanged from origin, respects companion caps, and never sends native-default", async () => {
    const signals: number[] = [];
    const prompts: Array<Record<string, unknown>> = [];
    const configured: Array<{ model?: string; thinkingLevel?: string }> = [];
    let sessionPath = "/sessions/pi-old-1.jsonl";
    let nextIndex = 1;
    let clock = 0;

    const makeAdapter = (overrides: Partial<HarnessAdapter> = {}): HarnessAdapter => ({
      ...realPiAdapter,
      checkResetInput: async () => null,
      inputReachable: async () => "companion" as const,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `pi-inst-${pid}` }),
      configure: async (_target: unknown, changes: { model?: string; thinkingLevel?: string }) => {
        configured.push(changes);
        return {
          type: "configured" as const,
          config: { model: changes.model ?? null, thinkingLevel: changes.thinkingLevel ?? null, models: [] },
        };
      },
      ...overrides,
    });

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [{ terminal_id: "hc:p1", name: "pi-main", agent: "pi", agent_status: "idle", agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionPath }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:p1", focused: true, interactive_ready: true, cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: { pane_id: "hc:p1", shell_pid: 10, foreground_process_group_id: 210, foreground_processes: [{ pid: 210, name: "node", argv0: "pi", argv: ["pi"] }] } };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 210, instanceId: "210@1", tty: null };
      }
      if (method === "agent.prompt") {
        prompts.push(params ?? {});
        if (params?.text === "/new") sessionPath = `/sessions/pi-new-${nextIndex++}.jsonl`;
        return {
          type: "agent_prompted",
          agent: { terminal_id: "hc:p1", name: "pi-main", agent: "pi", agent_status: "idle", agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionPath }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:p1", focused: true, interactive_ready: true, revision: 2 },
        };
      }
      throw new Error(`unexpected ${method}`);
    });

    const runCase = async (
      config: ProviderSessionConfig,
      origin: { terminalId: string; paneId: string; model?: string; thinkingOption?: string },
      opts?: { adapter?: HarnessAdapter; nativeDefaultSelectable?: boolean },
    ) => {
      configured.length = 0;
      prompts.length = 0;
      signals.length = 0;
      const result = await resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          signal: (pid) => signals.push(pid),
          checkDirectory: async () => {},
          readProcessInstanceId: async (pid) => `${pid}@1`,
          ...(opts?.nativeDefaultSelectable !== undefined ? { nativeDefaultSelectable: opts.nativeDefaultSelectable } : {}),
        },
        opts?.adapter ?? makeAdapter(),
        config,
        // The chat that runs `/clear` owns the session the pane is on at that moment.
        { owner: owning(sessionPath, "path"), ...origin },
        new AbortController().signal,
      );
      return { result, configured: [...configured], prompts: [...prompts], signals: [...signals] };
    };

    // 1. Both model & thinking match origin (switched live before `/clear`): must still re-sync after `/new`.
    const bothUnchanged = await runCase(
      { ...BASE_CONFIG, model: "anthropic/claude-fable-5", thinkingOption: "high" },
      { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
    );
    expect(bothUnchanged.signals).toEqual([]);
    expect(bothUnchanged.prompts).toEqual([{ target: "hc:p1", text: "/new", expected_pid: 210 }]);
    expect(bothUnchanged.configured).toEqual([{ model: "anthropic/claude-fable-5", thinkingLevel: "high" }]);

    // 2. Model-only unchanged from origin.
    const modelOnly = await runCase(
      { ...BASE_CONFIG, model: "anthropic/claude-fable-5" },
      { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5" },
    );
    expect(modelOnly.signals).toEqual([]);
    expect(modelOnly.configured).toEqual([{ model: "anthropic/claude-fable-5" }]);

    // 3. Thinking-only unchanged from origin.
    const thinkingOnly = await runCase(
      { ...BASE_CONFIG, thinkingOption: "high" },
      { terminalId: "hc:p1", paneId: "hc:p1", thinkingOption: "high" },
    );
    expect(thinkingOnly.signals).toEqual([]);
    expect(thinkingOnly.configured).toEqual([{ thinkingLevel: "high" }]);

    // 4. Draft config omitting model/thinking or carrying non-selectable native-default still re-syncs origin,
    //    never passing `native-default` to `adapter.configure`.
    const carriedNativeDefault = await runCase(
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
      { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
      { nativeDefaultSelectable: false },
    );
    expect(carriedNativeDefault.signals).toEqual([]);
    expect(carriedNativeDefault.configured).toEqual([{ model: "anthropic/claude-fable-5", thinkingLevel: "high" }]);

    const omittedDraftConfig = await runCase(
      { ...BASE_CONFIG },
      { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
    );
    expect(omittedDraftConfig.signals).toEqual([]);
    expect(omittedDraftConfig.configured).toEqual([{ model: "anthropic/claude-fable-5", thinkingLevel: "high" }]);

    // 5. Legacy origin + native-default: never passes `native-default` to `adapter.configure`.
    const legacyNativeDefault = await runCase(
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
      { terminalId: "hc:p1", paneId: "hc:p1" },
    );
    expect(legacyNativeDefault.signals).toEqual([]);
    expect(legacyNativeDefault.configured).toEqual([]);

    // 6. Non-companion (`tui-slash`) adapter does not call `adapter.configure` on Stage 1 `/new`.
    const tuiSlash = await runCase(
      { ...BASE_CONFIG, model: "anthropic/claude-fable-5", thinkingOption: "high" },
      { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
      { adapter: makeAdapter({ configureCapabilities: { model: true, thinking: false, transport: "tui-slash" } }) },
    );
    expect(tuiSlash.signals).toEqual([]);
    expect(tuiSlash.configured).toEqual([]);

    // 7. Model-only companion adapter filters out unsupported thinkingLevel during post-`/new` sync.
    const modelOnlyCompanion = await runCase(
      { ...BASE_CONFIG, model: "anthropic/claude-fable-5", thinkingOption: "high" },
      { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
      { adapter: makeAdapter({ configureCapabilities: { model: true, thinking: false, transport: "companion" } }) },
    );
    expect(modelOnlyCompanion.signals).toEqual([]);
    expect(modelOnlyCompanion.configured).toEqual([{ model: "anthropic/claude-fable-5" }]);
  });

  it("falls back to Stage 2 in-pane restart when in-process /new does not switch sessionRef (e.g. Codex without hooks)", async () => {
    const signals: number[] = [];
    const starts: Array<Record<string, unknown>> = [];
    const prompts: Array<Record<string, unknown>> = [];
    let phase: "old" | "shell" | "restarted" = "old";
    let clock = 0;

    const adapter = {
      ...codexAdapter,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }),
    };

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [
            {
              pane_id: "tmux:%5",
              terminal_id: "tmux:%5",
              workspace_id: "tmux:ws:$0",
              tab_id: "tmux:tab:@1",
              focused: true,
              agent_status: "idle",
              cwd: "/repo",
              foreground_cwd: "/repo",
              revision: 1,
            },
          ],
        };
      }
      if (method === "agent.list" || method === "agent.get") {
        const agents =
          phase === "shell"
            ? []
            : [
                {
                  terminal_id: "tmux:%5",
                  name: "codex-main",
                  agent: "codex",
                  agent_status: "idle",
                  // Old phase keeps returning stale `old-thread` even after `/new`; restarted phase starts lazy-null.
                  agent_session:
                    phase === "old"
                      ? { source: "tmux:codex", agent: "codex", kind: "id", value: "old-thread" }
                      : null,
                  workspace_id: "tmux:ws:$0",
                  tab_id: "tmux:tab:@1",
                  pane_id: "tmux:%5",
                  focused: true,
                  interactive_ready: true,
                  cwd: "/repo",
                  revision: phase === "old" ? 1 : 2,
                },
              ];
        if (method === "agent.get") {
          if (!agents[0]) throw new BackendError("agent_not_found", "not found");
          return { type: "agent_info", agent: agents[0] };
        }
        return { type: "agent_list", agents };
      }
      if (method === "pane.process_info") {
        const proc =
          phase === "old"
            ? {
                pane_id: "tmux:%5",
                shell_pid: 50,
                foreground_process_group_id: 500,
                foreground_processes: [{ pid: 500, name: "codex", argv0: "codex", argv: ["codex", "--full-auto"] }],
              }
            : phase === "shell"
              ? {
                  pane_id: "tmux:%5",
                  shell_pid: 50,
                  foreground_process_group_id: 50,
                  foreground_processes: [{ pid: 50, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
                }
              : {
                  pane_id: "tmux:%5",
                  shell_pid: 50,
                  foreground_process_group_id: 600,
                  foreground_processes: [{ pid: 600, name: "codex", argv0: "codex", argv: ["codex", "--full-auto"] }],
                };
        return { type: "pane_process_info", process_info: proc };
      }
      if (method === "pane.process_identity") {
        const pid = phase === "old" ? 500 : phase === "shell" ? 50 : 600;
        return {
          type: "pane_process_identity",
          supported: true,
          remote: false,
          host: null,
          pid,
          instanceId: `${pid}@t`,
          tty: "/dev/ttys005",
        };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "tmux:%5", text: "› \n" } };
      }
      if (method === "agent.prompt") {
        prompts.push(params ?? {});
        return {
          type: "agent_prompted",
          agent: {
            terminal_id: "tmux:%5",
            name: "codex-main",
            agent: "codex",
            agent_status: "idle",
            agent_session: { source: "tmux:codex", agent: "codex", kind: "id", value: "old-thread" },
            workspace_id: "tmux:ws:$0",
            tab_id: "tmux:tab:@1",
            pane_id: "tmux:%5",
            focused: true,
            interactive_ready: true,
            revision: 1,
          },
        };
      }
      if (method === "pane.send_keys") {
        return { type: "ok" };
      }
      if (method === "agent.start") {
        starts.push(params ?? {});
        phase = "restarted";
        return {
          type: "agent_started",
          agent: {
            terminal_id: "tmux:%5",
            name: String(params?.name ?? "codex-main"),
            agent: null,
            agent_status: "unknown",
            agent_session: null,
            workspace_id: "tmux:ws:$0",
            tab_id: "tmux:tab:@1",
            pane_id: "tmux:%5",
            focused: true,
            launch_pending: true,
            interactive_ready: false,
            revision: 2,
          },
        };
      }
      throw new Error(`unexpected method: ${method}`);
    });

    const instanceIdCalls: Array<{ pid: number; options?: ProcessIdentityReadOptions }> = [];
    const result = await resetAgentInPane(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        signal: (pid) => {
          signals.push(pid);
          phase = "shell";
        },
        checkDirectory: async () => {},
        inProcessTimeoutMs: 450,
        readProcessInstanceId: async (pid, options) => {
          instanceIdCalls.push({ pid, options });
          return `${pid}@t`;
        },
        inspectLocalProcess: async (pid) => ({
          pid,
          name: "zsh",
          argv: ["-zsh"],
          cmdline: "-zsh",
          instanceId: `${pid}@t`,
        }),
      },
      adapter,
      BASE_CONFIG,
      { terminalId: "tmux:%5", paneId: "tmux:%5", owner: owning("old-thread") },
      new AbortController().signal,
    );

    expect(instanceIdCalls.filter((c) => c.pid === 500).length).toBeGreaterThanOrEqual(2);
    expect(instanceIdCalls.some((c) => c.pid === 600)).toBe(true);
    for (const call of instanceIdCalls) {
      expect(call.options).toEqual({ fresh: true });
    }

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ target: "tmux:%5", text: "/new", expected_pid: 500 });
    expect(signals).toEqual([500]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      name: "codex-main",
      kind: "codex",
      pane_id: "tmux:%5",
      args: ["--full-auto"],
    });
    expect(result).toEqual({
      agentName: "codex-main",
      terminalId: "tmux:%5",
      paneId: "tmux:%5",
      tabId: "tmux:tab:@1",
      workspaceId: "tmux:ws:$0",
      createdWorkspace: false,
      cwd: "/repo",
      sessionRef: null,
      freshProcess: { pid: 600, instanceId: "600@t" },
    });
  });

  it("skips Stage 1 and strips --resume flags for argv-pinned processes and for Antigravity (agy)", async () => {
    for (const scenario of [
      {
        label: "argv-pinned claude",
        adapter: { ...claudeAdapter, inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}` }) },
        kind: "claude",
        oldArgv: ["claude", "--dangerously-skip-permissions", "--resume", "old-sess-id"],
        expectedStartArgs: ["--dangerously-skip-permissions"],
        newRef: { source: "herdr-core:claude-pid", agent: "claude", kind: "id" as const, value: "fresh-sess-id" },
      },
      {
        label: "agy (no inProcessResetCommand)",
        adapter: { ...agyAdapter, inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}` }) },
        kind: "agy",
        oldArgv: ["agy", "--conversation", "old-conv-id"],
        expectedStartArgs: [],
        newRef: null,
      },
    ]) {
      const signals: number[] = [];
      const starts: Array<Record<string, unknown>> = [];
      const prompts: Array<Record<string, unknown>> = [];
      let phase: "old" | "shell" | "new" = "old";
      let clock = 0;

      const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: [
              {
                pane_id: "hc:t2",
                terminal_id: "hc:t2",
                workspace_id: "hc:ws:repo",
                tab_id: "hc:tab:repo:main",
                focused: false,
                agent_status: "idle",
                cwd: "/repo",
                revision: 1,
              },
            ],
          };
        }
        if (method === "agent.list" || method === "agent.get") {
          const agents =
            phase === "shell"
              ? []
              : [
                  {
                    terminal_id: "hc:t2",
                    name: "paseo-1",
                    agent: scenario.kind,
                    agent_status: "idle",
                    agent_session:
                      phase === "old"
                        ? { source: `hc:${scenario.kind}`, agent: scenario.kind, kind: "id", value: "old-id-1234" }
                        : scenario.newRef,
                    workspace_id: "hc:ws:repo",
                    tab_id: "hc:tab:repo:main",
                    pane_id: "hc:t2",
                    focused: false,
                    interactive_ready: true,
                    cwd: "/repo",
                    revision: 1,
                  },
                ];
          if (method === "agent.get") {
            if (!agents[0]) throw new BackendError("agent_not_found", "gone");
            return { type: "agent_info", agent: agents[0] };
          }
          return { type: "agent_list", agents };
        }
        if (method === "pane.process_info") {
          const pid = phase === "old" ? 300 : phase === "shell" ? 30 : 301;
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t2",
              shell_pid: 30,
              foreground_process_group_id: pid,
              foreground_processes: [
                phase === "shell"
                  ? { pid: 30, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }
                  : { pid, name: scenario.kind, argv0: scenario.kind, argv: scenario.oldArgv },
              ],
            },
          };
        }
        if (method === "pane.process_identity") {
          const pid = phase === "old" ? 300 : phase === "shell" ? 30 : 301;
          return { type: "pane_process_identity", supported: true, remote: false, host: null, pid, instanceId: `${pid}@x`, tty: null };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:t2", text: "" } };
        }
        if (method === "agent.prompt") {
          prompts.push(params ?? {});
          throw new Error("must not send in-process prompt");
        }
        if (method === "pane.send_keys") {
          return { type: "ok" };
        }
        if (method === "agent.start") {
          starts.push(params ?? {});
          phase = "new";
          return {
            type: "agent_started",
            agent: {
              terminal_id: "hc:t2",
              name: "paseo-1",
              agent: null,
              agent_status: "unknown",
              agent_session: null,
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              pane_id: "hc:t2",
              focused: false,
              launch_pending: true,
              interactive_ready: false,
              revision: 2,
            },
          };
        }
        throw new Error(`unexpected ${method}`);
      });

      const res = await resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          signal: (pid) => {
            signals.push(pid);
            phase = "shell";
          },
          checkDirectory: async () => {},
          readProcessInstanceId: async (pid) => `${pid}@x`,
          inspectLocalProcess: async (pid) => ({
            pid,
            name: "zsh",
            argv: ["-zsh"],
            cmdline: "-zsh",
            instanceId: `${pid}@x`,
          }),
        },
        scenario.adapter,
        BASE_CONFIG,
        { terminalId: "hc:t2", owner: owning("old-id-1234") },
        new AbortController().signal,
      );

      expect(prompts, scenario.label).toEqual([]);
      expect(signals, scenario.label).toEqual([300]);
      expect(starts[0], scenario.label).toMatchObject({
        pane_id: "hc:t2",
        kind: scenario.kind,
        args: scenario.expectedStartArgs,
      });
      expect(res?.terminalId, scenario.label).toBe("hc:t2");
    }
  });

  it("refuses without typing or sending SIGTERM when the terminal holds an unsent draft or active turn", async () => {
    const signals: number[] = [];
    const writes: string[] = [];
    let clock = 0;
    let status: "idle" | "working" = "idle";

    const draftScreen = [
      "────────────────────────────────────────",
      "❯\u00a0\x1b[39munsent user draft in terminal\x1b[0m",
      "────────────────────────────────────────",
    ].join("\n");

    const request = mockBackendRequest(async (method: string) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "tmux:%8", terminal_id: "tmux:%8", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@1", focused: true, agent_status: status, cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [{ terminal_id: "tmux:%8", name: "c1", agent: "claude", agent_status: status, agent_session: { source: "tmux:claude-pid", agent: "claude", kind: "id", value: "s1" }, workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@1", pane_id: "tmux:%8", focused: true, interactive_ready: true, cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: { pane_id: "tmux:%8", shell_pid: 80, foreground_process_group_id: 800, foreground_processes: [{ pid: 800, name: "claude", argv0: "claude", argv: ["claude"] }] } };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 800, instanceId: "800@1", tty: null };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "tmux:%8", text: draftScreen } };
      }
      if (method === "agent.prompt" || method === "pane.send_text" || method === "agent.start") {
        writes.push(method);
      }
      throw new Error(`unexpected ${method}`);
    });

    const run = () =>
      resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          signal: (pid) => signals.push(pid),
          checkDirectory: async () => {},
          readProcessInstanceId: async (pid) => `${pid}@1`,
          inspectLocalProcess: async (pid) => ({
            pid,
            name: "zsh",
            argv: ["-zsh"],
            cmdline: "-zsh",
            instanceId: `${pid}@1`,
          }),
        },
        claudeAdapter,
        BASE_CONFIG,
        { terminalId: "tmux:%8", paneId: "tmux:%8", owner: owning("s1") },
        new AbortController().signal,
      );

    await expect(run()).rejects.toThrow(/draft|unsent|terminal/i);
    expect(signals).toEqual([]);
    expect(writes).toEqual([]);

    status = "working";
    await expect(run()).rejects.toThrow(/working in the terminal/i);
    expect(signals).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("launches directly in an already-exited idle shell pane and returns null for closed, moved-cwd, or foreign-occupied panes", async () => {
    let clock = 0;
    let mode: "shell" | "closed" | "moved-cwd" | "vim" = "shell";
    const starts: Array<Record<string, unknown>> = [];
    let started = false;

    const adapter = {
      ...realPiAdapter,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `pi-${pid}` }),
    };

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        if (mode === "closed") return { type: "pane_list", panes: [] };
        return {
          type: "pane_list",
          panes: [
            {
              pane_id: "hc:t9",
              terminal_id: "hc:t9",
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              focused: false,
              agent_status: "idle",
              cwd: mode === "moved-cwd" ? "/other-repo" : "/repo",
              revision: 1,
            },
          ],
        };
      }
      if (method === "agent.list" || method === "agent.get") {
        if (!started) {
          if (method === "agent.get") throw new BackendError("agent_not_found", "none");
          return { type: "agent_list", agents: [] };
        }
        const agent = {
          terminal_id: "hc:t9",
          name: "paseo-shell",
          agent: "pi",
          agent_status: "idle",
          agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: "/tmp/s.jsonl" },
          workspace_id: "hc:ws:repo",
          tab_id: "hc:tab:repo:main",
          pane_id: "hc:t9",
          focused: false,
          interactive_ready: true,
          cwd: "/repo",
          revision: 2,
        };
        return method === "agent.get" ? { type: "agent_info", agent } : { type: "agent_list", agents: [agent] };
      }
      if (method === "pane.process_info") {
        if (mode === "vim") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t9",
              shell_pid: 90,
              foreground_process_group_id: 950,
              foreground_processes: [{ pid: 950, name: "vim", argv0: "vim", argv: ["vim", "README.md"] }],
            },
          };
        }
        const pid = started ? 960 : 90;
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:t9",
            shell_pid: 90,
            foreground_process_group_id: pid,
            foreground_processes: [
              started
                ? { pid: 960, name: "node", argv0: "pi", argv: ["pi"] }
                : { pid: 90, name: "zsh", argv0: "-zsh", argv: ["-zsh"] },
            ],
          },
        };
      }
      if (method === "pane.process_identity") {
        const pid = mode === "vim" ? 950 : started ? 960 : 90;
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid, instanceId: `${pid}@x`, tty: null };
      }
      if (method === "agent.start") {
        starts.push(params ?? {});
        started = true;
        return {
          type: "agent_started",
          agent: {
            terminal_id: "hc:t9",
            name: "paseo-shell",
            agent: null,
            agent_status: "unknown",
            agent_session: null,
            workspace_id: "hc:ws:repo",
            tab_id: "hc:tab:repo:main",
            pane_id: "hc:t9",
            focused: false,
            launch_pending: true,
            interactive_ready: false,
            revision: 2,
          },
        };
      }
      throw new Error(`unexpected ${method}`);
    });

    const run = () =>
      resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          makeName: () => "paseo-shell",
          checkDirectory: async () => {},
        },
        adapter,
        BASE_CONFIG,
        { terminalId: "hc:t9" },
        new AbortController().signal,
      );

    mode = "closed";
    expect(await run()).toBeNull();
    mode = "moved-cwd";
    expect(await run()).toBeNull();
    mode = "vim";
    expect(await run()).toBeNull();
    expect(starts).toEqual([]);

    mode = "shell";
    const launched = await run();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ pane_id: "hc:t9", kind: "pi" });
    expect(launched?.terminalId).toBe("hc:t9");
  });

  it("keeps Stage 1 in-process /clear working on direct-launch panes (shell_pid === fgPid) with zero SIGTERM", async () => {
    const signals: number[] = [];
    const prompts: Array<Record<string, unknown>> = [];
    let sessionId = "claude-direct-1";
    let clock = 0;

    const adapter = {
      ...claudeAdapter,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }),
    };

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "hc:direct1", terminal_id: "hc:direct1", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo:main", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [{ terminal_id: "hc:direct1", name: "direct-claude", agent: "claude", agent_status: "idle", agent_session: { source: "hc:claude", agent: "claude", kind: "id", value: sessionId }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo:main", pane_id: "hc:direct1", focused: true, interactive_ready: true, cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:direct1",
            shell_pid: 400,
            foreground_process_group_id: 400,
            foreground_processes: [{ pid: 400, name: "claude", argv0: "claude", argv: ["claude"] }],
          },
        };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 400, instanceId: "400@t", tty: "/dev/ttys001" };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:direct1", text: "❯ \n" } };
      }
      if (method === "agent.prompt") {
        prompts.push(params ?? {});
        if (params?.text === "/clear") sessionId = "claude-direct-2";
        return {
          type: "agent_prompted",
          agent: { terminal_id: "hc:direct1", name: "direct-claude", agent: "claude", agent_status: "idle", agent_session: { source: "hc:claude", agent: "claude", kind: "id", value: sessionId }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo:main", pane_id: "hc:direct1", focused: true, interactive_ready: true, revision: 2 },
        };
      }
      throw new Error(`unexpected ${method}`);
    });

    const result = await resetAgentInPane(
      {
        request,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        signal: (pid) => signals.push(pid),
        checkDirectory: async () => {},
        readProcessInstanceId: async (pid) => `${pid}@t`,
        inspectLocalProcess: async () => {
          throw new Error("should not inspect parent shell when Stage 1 succeeds");
        },
      },
      adapter,
      BASE_CONFIG,
      { terminalId: "hc:direct1", paneId: "hc:direct1", owner: owning("claude-direct-1") },
      new AbortController().signal,
    );

    expect(signals).toEqual([]);
    expect(prompts).toEqual([{ target: "hc:direct1", text: "/clear", expected_pid: 400 }]);
    expect(result?.sessionRef).toEqual({ kind: "id", value: "claude-direct-2" });
  });

  it("guards Stage 2 SIGTERM against direct-launch, non-shell/wrapper roots, unverifiable parent shells, PID reuse, unreadable identity, and late working transitions", async () => {
    const makeStage2Rig = (opts: {
      shellPid?: number | null;
      stage1Writes?: boolean;
      stage1Throws?: boolean;
      preKillStatus?: "idle" | "working";
      inspectLocalProcess?: ResetInPaneDeps["inspectLocalProcess"];
      readProcessInstanceId?: ResetInPaneDeps["readProcessInstanceId"];
    }) => {
      const signals: number[] = [];
      const starts: Array<Record<string, unknown>> = [];
      let clock = 0;
      let listCount = 0;
      const baseAdapter = opts.stage1Writes || opts.stage1Throws ? claudeAdapter : agyAdapter;
      const kind = baseAdapter.launch!.kind;
      const adapter = {
        ...baseAdapter,
        inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}@t` }),
        ...(opts.stage1Throws
          ? {
              submitInProcessReset: async () => {
                throw new Error("socket reset mid-write");
              },
            }
          : {}),
      };
      const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: [{ pane_id: "hc:g1", terminal_id: "hc:g1", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo:main", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
          };
        }
        if (method === "agent.list") {
          listCount += 1;
          const status = listCount > 1 && opts.preKillStatus ? opts.preKillStatus : "idle";
          return {
            type: "agent_list",
            agents: [{
              terminal_id: "hc:g1",
              name: "guard-agent",
              agent: kind,
              agent_status: status,
              agent_session: { source: `hc:${kind}`, agent: kind, kind: "id", value: "old-session" },
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              pane_id: "hc:g1",
              focused: true,
              interactive_ready: true,
              cwd: "/repo",
              revision: 1,
            }],
          };
        }
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:g1",
              ...(opts.shellPid !== undefined ? { shell_pid: opts.shellPid } : {}),
              foreground_process_group_id: 700,
              foreground_processes: [{ pid: 700, name: kind, argv0: kind, argv: [kind] }],
            },
          };
        }
        if (method === "pane.process_identity") {
          return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 700, instanceId: "700@t", tty: "/dev/ttys002" };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: "hc:g1", text: "❯ \n" } };
        }
        if (method === "agent.prompt") {
          return {
            type: "agent_prompted",
            agent: {
              terminal_id: "hc:g1",
              name: "guard-agent",
              agent: kind,
              agent_status: "idle",
              agent_session: { source: `hc:${kind}`, agent: kind, kind: "id", value: "old-session" },
              workspace_id: "hc:ws:repo",
              tab_id: "hc:tab:repo:main",
              pane_id: "hc:g1",
              focused: true,
              interactive_ready: true,
              revision: 1,
            },
          };
        }
        if (method === "agent.start") {
          starts.push(params ?? {});
          throw new Error("agent.start must not be called when Stage 2 SIGTERM is refused");
        }
        throw new Error(`unexpected ${method}`);
      });

      const run = () =>
        resetAgentInPane(
          {
            request,
            now: () => clock,
            sleep: async (ms) => { clock += ms; },
            signal: (pid) => signals.push(pid),
            checkDirectory: async () => {},
            inProcessTimeoutMs: 300,
            readProcessInstanceId: opts.readProcessInstanceId ?? (async (pid) => `${pid}@t`),
            inspectLocalProcess: opts.inspectLocalProcess ?? (async (pid): Promise<LiveLocalProcess> => ({
              pid,
              name: "zsh",
              argv: ["-zsh"],
              cmdline: "-zsh",
              instanceId: `${pid}@t`,
            })),
          },
          adapter,
          BASE_CONFIG,
          { terminalId: "hc:g1", paneId: "hc:g1", owner: owning("old-session") },
          new AbortController().signal,
        );

      return { run, signals, starts };
    };

    // 1. Direct launch (`shell_pid === pid`) with stage1Wrote=false -> returns null (caller opens a new pane), zero signals
    const directUntouched = makeStage2Rig({ shellPid: 700, stage1Writes: false });
    expect(await directUntouched.run()).toBeNull();
    expect(directUntouched.signals).toEqual([]);
    expect(directUntouched.starts).toEqual([]);

    // 2. Direct launch with stage1Wrote=true (normal write or thrown write) -> LaunchError("not_ready"), zero signals
    for (const cfg of [{ stage1Writes: true }, { stage1Throws: true }]) {
      const directWritten = makeStage2Rig({ shellPid: 700, ...cfg });
      const err = await directWritten.run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LaunchError);
      expect((err as LaunchError).code).toBe("not_ready");
      expect(String(err)).toMatch(/running directly as the pane's root process.*already wrote to the terminal/);
      expect(directWritten.signals).toEqual([]);
      expect(directWritten.starts).toEqual([]);
    }

    // 3. Wrapper root (`sh -c ...`, `bash wrapper.sh`) with stage1Wrote=false -> null; with stage1Wrote=true -> LaunchError("not_ready")
    for (const root of [
      { name: "sh", argv: ["/bin/sh", "-c", "claude"] },
      { name: "bash", argv: ["/bin/bash", "/tmp/wrapper.sh"] },
    ]) {
      const inspectWrapper: ResetInPaneDeps["inspectLocalProcess"] = async (pid) => ({
        pid,
        name: root.name,
        argv: root.argv,
        cmdline: root.argv.join(" "),
        instanceId: `${pid}@t`,
      });
      const wrapperUntouched = makeStage2Rig({ shellPid: 70, stage1Writes: false, inspectLocalProcess: inspectWrapper });
      expect(await wrapperUntouched.run(), root.name).toBeNull();
      expect(wrapperUntouched.signals).toEqual([]);

      const wrapperWritten = makeStage2Rig({ shellPid: 70, stage1Writes: true, inspectLocalProcess: inspectWrapper });
      const err = await wrapperWritten.run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LaunchError);
      expect((err as LaunchError).code).toBe("not_ready");
      expect(String(err)).toMatch(/root process is not an interactive shell.*already wrote to the terminal/);
      expect(wrapperWritten.signals).toEqual([]);
    }

    // 4. Missing shell_pid or throwing parent read -> LaunchError("not_ready") saying could not confirm (and truthful suffix when stage1Wrote=true)
    for (const cfg of [
      { shellPid: null },
      { shellPid: 70, inspectLocalProcess: async () => { throw new Error("EPERM"); } },
    ]) {
      const unverifiable = makeStage2Rig({ stage1Writes: false, ...cfg });
      const err = await unverifiable.run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LaunchError);
      expect((err as LaunchError).code).toBe("not_ready");
      expect(String(err)).toMatch(/Could not confirm a surviving interactive shell.*; nothing was changed/);
      expect(unverifiable.signals).toEqual([]);
    }
    const unverifiableWritten = makeStage2Rig({ stage1Writes: true, shellPid: null });
    const uvWrittenErr = await unverifiableWritten.run().catch((e: unknown) => e);
    expect(uvWrittenErr).toBeInstanceOf(LaunchError);
    expect((uvWrittenErr as LaunchError).code).toBe("not_ready");
    expect(String(uvWrittenErr)).toMatch(/Could not confirm a surviving interactive shell.*no signal was sent, but an in-process reset already wrote to the terminal/);
    expect(String(uvWrittenErr)).not.toMatch(/nothing was changed/);
    expect(unverifiableWritten.signals).toEqual([]);

    // 5. Same PID, changed start time (instanceId) before SIGTERM -> LaunchError("not_ready"), zero signals
    let reads = 0;
    const reusedPid = makeStage2Rig({
      shellPid: 70,
      stage1Writes: false,
      readProcessInstanceId: async (pid) => (++reads === 1 ? `${pid}@t` : `${pid}@t2`),
    });
    const reuseErr = await reusedPid.run().catch((e: unknown) => e);
    expect(reuseErr).toBeInstanceOf(LaunchError);
    expect((reuseErr as LaunchError).code).toBe("not_ready");
    expect(String(reuseErr)).toMatch(/foreground process.*changed before restart; nothing was changed/);
    expect(reusedPid.signals).toEqual([]);

    // 6. readProcessInstanceId throws -> LaunchError("not_ready") saying could not verify, zero signals
    const unreadableId = makeStage2Rig({
      shellPid: 70,
      stage1Writes: false,
      readProcessInstanceId: async () => { throw new Error("ps timeout"); },
    });
    const idErr = await unreadableId.run().catch((e: unknown) => e);
    expect(idErr).toBeInstanceOf(LaunchError);
    expect((idErr as LaunchError).code).toBe("not_ready");
    expect(String(idErr)).toMatch(/Could not verify the agent process identity before restart.*ps timeout.*nothing was changed/);
    expect(unreadableId.signals).toEqual([]);

    // 7. Agent becomes working before Stage 2 SIGTERM -> LaunchError("not_ready"), zero signals
    const lateWorking = makeStage2Rig({ shellPid: 70, stage1Writes: false, preKillStatus: "working" });
    const workErr = await lateWorking.run().catch((e: unknown) => e);
    expect(workErr).toBeInstanceOf(LaunchError);
    expect((workErr as LaunchError).code).toBe("not_ready");
    expect(String(workErr)).toMatch(/working in the terminal/);
    expect(lateWorking.signals).toEqual([]);
  });

  it("returns null without starting an agent for a direct-launch non-agent pane (vim with shell_pid === fgPid)", async () => {
    const starts: Array<Record<string, unknown>> = [];
    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "hc:vim", terminal_id: "hc:vim", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo:main", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") {
        return { type: "agent_list", agents: [] };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:vim",
            shell_pid: 950,
            foreground_process_group_id: 950,
            foreground_processes: [{ pid: 950, name: "vim", argv0: "vim", argv: ["vim", "README.md"] }],
          },
        };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 950, instanceId: "950@t", tty: null };
      }
      if (method === "agent.start") {
        starts.push(params ?? {});
      }
      throw new Error(`unexpected ${method}`);
    });

    const result = await resetAgentInPane(
      {
        request,
        checkDirectory: async () => {},
      },
      claudeAdapter,
      BASE_CONFIG,
      { terminalId: "hc:vim", paneId: "hc:vim" },
      new AbortController().signal,
    );

    expect(result).toBeNull();
    expect(starts).toEqual([]);
  });
});

describe("createMuxProvider muxOrigin lifecycle: Paseo /clear & /new vs Fork vs + New", () => {
  async function setupProviderRig(options: {
    archived?: Set<string>;
    paseoArchivedAt?: (agentId: string) => string | null;
  } = {}) {
    const oldTranscript = new FakeTranscript();
    oldTranscript.set([{ id: "u1", kind: "user", text: "Old message" }, { id: "a1", kind: "assistant", text: "Old reply" }]);
    const newTranscript = new FakeTranscript();
    let activeSessionId = "sess-old";

    const oldAdapter = makeFakeAdapter(oldTranscript, { launch: { kind: "fake", args: () => [] } });
    const newAdapter = makeFakeAdapter(newTranscript, { launch: { kind: "fake", args: () => [] } });
    const adapter = {
      ...oldAdapter,
      resolveTranscript: async (ref: { kind: "path" | "id"; value: string } | null) => {
        if (!ref) return null;
        return ref.value.includes("sess-new")
          ? { path: "/sessions/sess-new.jsonl", nativeSessionKey: "sess-new" }
          : { path: "/sessions/sess-old.jsonl", nativeSessionKey: "sess-old" };
      },
      openTranscript: (locator: { path: string; nativeSessionKey: string }) =>
        locator.nativeSessionKey === "sess-new" ? newAdapter.openTranscript(locator) : oldAdapter.openTranscript(locator),
    };

    const openSessions = new OpenSessions();
    const resets: Array<{ terminalId: string; agentId?: string; model?: string; thinkingOption?: string }> = [];
    const resetConfigs: ProviderSessionConfig[] = [];
    const launches: ProviderSessionConfig[] = [];

    const backend = await FakeBackend.create();
    fakeBackends.push(backend);
    backend.handle("agent.list", (req, stream) => {
      const result = {
        type: "agent_list",
        agents: [
          {
            terminal_id: "tmux:%1",
            name: "agent-one",
            agent: "fake",
            agent_status: "idle",
            agent_session: { source: "tmux:fake", agent: "fake", kind: "path", value: `/sessions/${activeSessionId}.jsonl` },
            workspace_id: "tmux:ws:$0",
            tab_id: "tmux:tab:@0",
            pane_id: "tmux:%1",
            focused: true,
            interactive_ready: true,
            cwd: "/repo",
            revision: 1,
          },
          {
            terminal_id: "tmux:%2",
            name: "agent-two",
            agent: "fake",
            agent_status: "idle",
            agent_session: { source: "tmux:fake", agent: "fake", kind: "path", value: "/sessions/sess-new.jsonl" },
            workspace_id: "tmux:ws:$0",
            tab_id: "tmux:tab:@1",
            pane_id: "tmux:%2",
            focused: false,
            interactive_ready: true,
            cwd: "/repo",
            revision: 1,
          },
        ],
      };
      stream.end(`${JSON.stringify({ id: req.id, result })}\n`);
    });
    backend.handle("pane.process_info", (req, stream) => {
      const paneId = String(req.params.pane_id ?? "tmux:%1");
      const result = {
        type: "pane_process_info",
        process_info: {
          pane_id: paneId,
          foreground_process_group_id: paneId === "tmux:%2" ? 43 : 42,
          foreground_processes: [{ pid: paneId === "tmux:%2" ? 43 : 42, name: "fake" }],
        },
      };
      stream.end(`${JSON.stringify({ id: req.id, result })}\n`);
    });

    const provider = createSocketProvider(adapter, async () => backend.socketPath, {
      ignoreDraftControlsProbe: true,
      openSessions,
      isAgentArchived: (id) => options.archived?.has(id) ?? false,
      getPaseo: () => ({
        agents: {
          ref: (id: string) => ({
            respondToPermission: async () => {},
            // Agrees with `isAgentArchived`, or the draft probe's eager reset waits 5 s for an archive that never shows.
            // The archive is old, so the probe does not start that reset.
            refresh: async () => ({
              agent: {
                id,
                archivedAt: options.paseoArchivedAt?.(id) ?? (options.archived?.has(id) ? "2026-01-01T00:00:00Z" : null),
              },
            }),
          }),
          list: noChats,
        },
      }),
      resetInPane: async (cfg, origin) => {
        resetConfigs.push(cfg);
        resets.push({
          terminalId: origin.terminalId,
          agentId: cfg.env?.PASEO_AGENT_ID,
          ...(origin.model ? { model: origin.model } : {}),
          ...(origin.thinkingOption ? { thinkingOption: origin.thinkingOption } : {}),
        });
        activeSessionId = "sess-new";
        return {
          agentName: "agent-one",
          terminalId: origin.terminalId,
          paneId: origin.paneId ?? origin.terminalId,
          tabId: "tmux:tab:@0",
          workspaceId: "tmux:ws:$0",
          createdWorkspace: false,
          cwd: cfg.cwd,
          sessionRef: { kind: "path", value: "/sessions/sess-new.jsonl" },
        };
      },
      launch: async (cfg) => {
        launches.push(cfg);
        return {
          agentName: "agent-two",
          terminalId: "tmux:%2",
          paneId: "tmux:%2",
          tabId: "tmux:tab:@1",
          workspaceId: "tmux:ws:$0",
          createdWorkspace: false,
          cwd: cfg.cwd,
          sessionRef: { kind: "path", value: "/sessions/sess-new.jsonl" },
        };
      },
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    openConnections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    return { connection, events, resets, resetConfigs, launches, oldTranscript };
  }

  it("publishes muxOrigin on bind, preserves it across draft probes, and resets the original pane in-place after /clear", async () => {
    const archived = new Set<string>();
    const { connection, events, resets, launches } = await setupProviderRig({ archived });

    // 1. Bind existing pane `tmux:%1` as Paseo agent `paseo-1`.
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "s1",
      config: {
        ...BASE_CONFIG,
        env: { PASEO_AGENT_ID: "paseo-1" },
        providerOptions: { [MUX_BIND_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1" } },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    const s1Config = events.find((e) => e.type === "session.config" && e.sessionId === "s1");
    expect(s1Config).toMatchObject({
      type: "session.config",
      config: {
        providerOptions: {
          [MUX_BIND_OPTION]: null,
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-1" },
        },
      },
    });
    const inheritedOrigin = (
      s1Config as Extract<ProviderEvent, { type: "session.config" }>
    ).config.providerOptions?.[MUX_ORIGIN_OPTION];

    // 2. User types `/clear` or `/new` in Paseo: Paseo opens a draft (running listDraftControls probe without PASEO_AGENT_ID)
    //    and archives `paseo-1` (closing `s1`).
    await connection.send({
      type: "session.open",
      requestId: "draft-probe",
      sessionId: "probe-1",
      config: {
        ...BASE_CONFIG,
        env: {},
        providerOptions: { [MUX_ORIGIN_OPTION]: inheritedOrigin },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "draft-probe")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    // The probe must NOT clear `muxOrigin` and must NOT trigger reset or launch.
    expect(events.some((e) => e.type === "session.config" && e.sessionId === "probe-1")).toBe(false);
    expect(resets).toEqual([]);
    expect(launches).toEqual([]);

    archived.add("paseo-1");
    await connection.send({ type: "session.close", requestId: "close-1", sessionId: "s1" });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "request.completed" && e.requestId === "close-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    // 3. User sends first message in the cleared draft (`paseo-2`): reuses `tmux:%1` in place instead of launching a new pane!
    await connection.send({
      type: "session.open",
      requestId: "open-2",
      sessionId: "s2",
      config: {
        ...BASE_CONFIG,
        env: { PASEO_AGENT_ID: "paseo-2" },
        providerOptions: { [MUX_ORIGIN_OPTION]: inheritedOrigin },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-2")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    expect(resets).toEqual([{ terminalId: "tmux:%1", agentId: "paseo-2" }]);
    expect(launches).toEqual([]);
    // Old history ("Old message") must NOT be replayed into `s2`.
    expect(events.filter((e) => e.type === "timeline.item" && e.sessionId === "s2")).toEqual([]);
    // `s2` publishes its own updated `muxOrigin` (`agentId: "paseo-2"`) so a subsequent `/clear` chains cleanly.
    expect(events.find((e) => e.type === "session.config" && e.sessionId === "s2")).toMatchObject({
      config: {
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-2" },
        },
      },
    });

    await connection.close();
  }, 15_000);

  it("does NOT reset the original pane on live Fork or cold unarchived Fork (launches a separate pane instead)", async () => {
    const { connection, events, resets, launches } = await setupProviderRig({
      paseoArchivedAt: () => null,
    });

    // Open `paseo-1` on `tmux:%1`.
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "s1",
      config: {
        ...BASE_CONFIG,
        env: { PASEO_AGENT_ID: "paseo-1" },
        providerOptions: { [MUX_BIND_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1" } },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    const origin = { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-1" };

    // Live Fork: `s1` is still open while `paseo-fork-live` opens with inherited `muxOrigin`.
    await connection.send({
      type: "session.open",
      requestId: "fork-live",
      sessionId: "s-fork-1",
      config: {
        ...BASE_CONFIG,
        env: { PASEO_AGENT_ID: "paseo-fork-live" },
        providerOptions: { [MUX_ORIGIN_OPTION]: origin },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "fork-live")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    expect(resets).toEqual([]);
    expect(launches).toHaveLength(1);
    expect(events.find((e) => e.type === "session.config" && e.sessionId === "s-fork-1")).toMatchObject({
      config: {
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%2", paneId: "tmux:%2", agentId: "paseo-fork-live" },
        },
      },
    });

    // Cold Fork: `s1` and `s-fork-1` closed (daemon restart simulation), but `paseo-1` is NOT archived (`archivedAt: null`).
    await connection.send({ type: "session.close", requestId: "c1", sessionId: "s1" });
    await connection.send({ type: "session.close", requestId: "c2", sessionId: "s-fork-1" });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "request.completed" && e.requestId === "c2")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    await connection.send({
      type: "session.open",
      requestId: "fork-cold",
      sessionId: "s-fork-2",
      config: {
        ...BASE_CONFIG,
        env: { PASEO_AGENT_ID: "paseo-fork-cold" },
        providerOptions: { [MUX_ORIGIN_OPTION]: origin },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "fork-cold")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    expect(resets).toEqual([]);
    expect(launches).toHaveLength(2);

    await connection.close();
  }, 15_000);

  it("propagates initial and transcript-updated model/thinkingOption on muxOrigin into resetInPane on /clear", async () => {
    const archived = new Set<string>();
    const { connection, events, resets, launches, oldTranscript } = await setupProviderRig({ archived });
    oldTranscript.model = "claude-opus-4-6";
    oldTranscript.thinkingLevel = "high";

    await connection.send({
      type: "session.open",
      requestId: "open-cfg-1",
      sessionId: "s-cfg-1",
      config: {
        ...BASE_CONFIG,
        model: "sonnet",
        thinkingOption: "medium",
        env: { PASEO_AGENT_ID: "paseo-cfg-1" },
        providerOptions: { [MUX_BIND_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1" } },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-cfg-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    const cfgEvents = events.filter(
      (e): e is Extract<ProviderEvent, { type: "session.config" }> => e.type === "session.config" && e.sessionId === "s-cfg-1",
    );
    const latestOrigin = cfgEvents.at(-1)?.config.providerOptions?.[MUX_ORIGIN_OPTION];
    expect(latestOrigin).toEqual({
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      agentId: "paseo-cfg-1",
      model: "claude-opus-4-6",
      thinkingOption: "high",
    });

    archived.add("paseo-cfg-1");
    await connection.send({ type: "session.close", requestId: "close-cfg-1", sessionId: "s-cfg-1" });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "request.completed" && e.requestId === "close-cfg-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    await connection.send({
      type: "session.open",
      requestId: "open-cfg-2",
      sessionId: "s-cfg-2",
      config: {
        ...BASE_CONFIG,
        model: "claude-opus-4-6",
        thinkingOption: "high",
        env: { PASEO_AGENT_ID: "paseo-cfg-2" },
        providerOptions: { [MUX_ORIGIN_OPTION]: latestOrigin! },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-cfg-2")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    expect(launches).toEqual([]);
    expect(resets).toEqual([
      {
        terminalId: "tmux:%1",
        agentId: "paseo-cfg-2",
        model: "claude-opus-4-6",
        thinkingOption: "high",
      },
    ]);

    // Chained /clear on s-cfg-2 (at Turn 0 before any transcript) also carries model/thinkingOption on muxOrigin.
    const s2Cfg = events.find(
      (e): e is Extract<ProviderEvent, { type: "session.config" }> => e.type === "session.config" && e.sessionId === "s-cfg-2",
    );
    expect(s2Cfg?.config.providerOptions?.[MUX_ORIGIN_OPTION]).toEqual({
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      agentId: "paseo-cfg-2",
      model: "claude-opus-4-6",
      thinkingOption: "high",
    });

    await connection.close();
  }, 15_000);

  it("preserves native-default into resetInPane on /clear while stripping it from session.create and fallback launch", async () => {
    const archived = new Set<string>();
    const { connection, events, resets, resetConfigs, launches, oldTranscript } = await setupProviderRig({ archived });
    oldTranscript.model = "claude-opus-4-6";
    oldTranscript.thinkingLevel = "high";

    await connection.send({
      type: "session.open",
      requestId: "open-nd-1",
      sessionId: "s-nd-1",
      config: {
        ...BASE_CONFIG,
        env: { PASEO_AGENT_ID: "paseo-nd-1" },
        providerOptions: { [MUX_BIND_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1" } },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-nd-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    const origin1 = events
      .filter((e): e is Extract<ProviderEvent, { type: "session.config" }> => e.type === "session.config" && e.sessionId === "s-nd-1")
      .at(-1)?.config.providerOptions?.[MUX_ORIGIN_OPTION];
    expect(origin1).toMatchObject({ terminalId: "tmux:%1", agentId: "paseo-nd-1", model: "claude-opus-4-6" });

    archived.add("paseo-nd-1");
    await connection.send({ type: "session.close", requestId: "close-nd-1", sessionId: "s-nd-1" });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "request.completed" && e.requestId === "close-nd-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    // /clear replacement selects `native-default`: resetInPane must see `NATIVE_DEFAULT_MODEL`,
    // while the replacement session's published `muxOrigin` never contains `native-default`.
    await connection.send({
      type: "session.open",
      requestId: "open-nd-2",
      sessionId: "s-nd-2",
      config: {
        ...BASE_CONFIG,
        model: NATIVE_DEFAULT_MODEL,
        env: { PASEO_AGENT_ID: "paseo-nd-2" },
        providerOptions: { [MUX_ORIGIN_OPTION]: origin1! },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-nd-2")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    expect(resets).toHaveLength(1);
    expect(resetConfigs[0]?.model).toBe(NATIVE_DEFAULT_MODEL);
    expect(resets[0]?.model).toBe("claude-opus-4-6");
    expect(launches).toEqual([]);
    const s2Cfg = events.find(
      (e): e is Extract<ProviderEvent, { type: "session.config" }> => e.type === "session.config" && e.sessionId === "s-nd-2",
    );
    expect(s2Cfg?.config.providerOptions?.[MUX_ORIGIN_OPTION]).toEqual({
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      agentId: "paseo-nd-2",
    });

    // Fresh non-origin launch with `native-default` still strips `NATIVE_DEFAULT_MODEL` before fallback `launch()`.
    await connection.send({
      type: "session.open",
      requestId: "open-nd-fresh",
      sessionId: "s-nd-fresh",
      config: {
        ...BASE_CONFIG,
        model: NATIVE_DEFAULT_MODEL,
        env: { PASEO_AGENT_ID: "paseo-nd-fresh" },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-nd-fresh")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    expect(launches).toHaveLength(1);
    expect(launches[0]?.model).toBeUndefined();

    await connection.close();
  }, 15_000);

  it("refreshes muxOrigin on onSnapshot while state.connected is false during reconnect after initial validation (E-P2-1)", async () => {
    const store = new FakeTranscript();
    store.set([{ id: "u1", kind: "user", text: "hi" }, { id: "a1", kind: "assistant", text: "hello" }]);
    store.model = "claude-sonnet-4-6";
    store.thinkingLevel = "medium";

    const adapter = makeFakeAdapter(store, { launch: { kind: "fake", args: () => [] } });
    const agent = {
      terminal_id: "tmux:%1",
      name: "reconn-agent",
      agent: "fake",
      agent_status: "idle" as const,
      agent_session: { source: "tmux:fake", agent: "fake", kind: "id" as const, value: "fake-session-1" },
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      pane_id: "tmux:%1",
      focused: true,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 0,
      completion_seq: null,
      cwd: "/repo",
      revision: 1,
    };

    // 1. Before initial validation succeeds (transient open failure), onSnapshot must NOT publish muxOrigin.
    const unvalidatedEvents: ProviderEvent[] = [];
    const unvalidatedSession = new MuxHarnessSession("unval-1", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => {
        throw new Error("backend temporarily unavailable");
      },
      request: mockBackendRequest(async () => ({})),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => unvalidatedEvents.push(event),
    });
    try {
      await unvalidatedSession.open({ ...BASE_CONFIG, env: { PASEO_AGENT_ID: "paseo-unval" } }, "skip");
      expect(unvalidatedSession.state.connected).toBe(false);
      expect(unvalidatedSession.isOriginPublishable()).toBe(false);
      const prevSnap = unvalidatedSession.state.snapshot;
      store.model = "claude-opus-4-6";
      const nextSnap = await unvalidatedSession.state.reader!.snapshot(unvalidatedSession.signal);
      unvalidatedSession.onSnapshot(prevSnap, nextSnap);
      const unvalConfig = unvalidatedEvents.filter(
        (e): e is Extract<ProviderEvent, { type: "session.config" }> => e.type === "session.config",
      );
      expect(unvalConfig.some((e) => e.config.providerOptions?.[MUX_ORIGIN_OPTION] !== undefined)).toBe(false);
    } finally {
      unvalidatedSession.close();
    }

    // 2. After initial validation, a reconnect snapshot while `state.connected === false` MUST still refresh `muxOrigin`.
    store.model = "claude-sonnet-4-6";
    store.thinkingLevel = "medium";
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("reconn-1", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "tmux:%1",
          foreground_process_group_id: 100,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 100, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    try {
      await session.open({ ...BASE_CONFIG, env: { PASEO_AGENT_ID: "paseo-reconn" } }, "skip");
      expect(session.state.connected).toBe(true);
      expect(session.isOriginPublishable()).toBe(true);

      // Simulate transient disconnect followed by reconnect's `doReadTranscript()` -> `onSnapshot()`
      // running BEFORE `state.connected = true` is restored.
      session.state.connected = false;
      expect(session.isOriginPublishable()).toBe(true);
      const beforeCount = events.length;
      const prevSnap = session.state.snapshot;
      store.model = "claude-opus-4-6";
      store.thinkingLevel = "high";
      const nextSnap = await session.state.reader!.snapshot(session.signal);
      session.onSnapshot(prevSnap, nextSnap);

      const reconnectConfigs = events
        .slice(beforeCount)
        .filter((e): e is Extract<ProviderEvent, { type: "session.config" }> => e.type === "session.config");
      expect(reconnectConfigs).toHaveLength(1);
      expect(reconnectConfigs[0]?.config.providerOptions?.[MUX_ORIGIN_OPTION]).toEqual({
        terminalId: "tmux:%1",
        paneId: "tmux:%1",
        agentId: "paseo-reconn",
        model: "claude-opus-4-6",
        thinkingOption: "high",
      });

      // After freeze(), originOptionValue() returns null so muxOrigin is never published for readonly sessions.
      session.freeze("The bound agent was restarted", "restarted");
      expect(session.originOptionValue()).toBeNull();
    } finally {
      session.close();
    }
  });
});

describe("pre-Turn-1 missing path transcript locators after /clear or /new", () => {
  it("allows not-yet-written confined .jsonl path refs for Claude and Codex while still rejecting symlinks and outside roots", async () => {
    const root = await makeTempDir();
    const claudeDir = join(root, ".claude", "projects", "-repo");
    const codexDir = join(root, ".codex", "sessions", "2026", "12", "11");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    const missingClaude = join(claudeDir, "fresh-after-clear.jsonl");
    const missingCodex = join(codexDir, "rollout-fresh-after-new.jsonl");

    expect(
      await claudeAdapter.resolveTranscript({ kind: "path", value: missingClaude }, { cwd: "/repo", home: root, env: {} }),
    ).toMatchObject({ path: missingClaude, nativeSessionKey: missingClaude, resolved: false });

    expect(
      await codexAdapter.resolveTranscript({ kind: "path", value: missingCodex }, { cwd: "/repo", home: root, env: {} }),
    ).toMatchObject({ path: missingCodex, nativeSessionKey: missingCodex });

    // Symlinked escape directories with missing leaf files must still be rejected.
    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(root, ".claude", "projects", "escape-link"));
    await symlink(outside, join(root, ".codex", "sessions", "escape-link"));

    expect(
      await claudeAdapter.resolveTranscript(
        { kind: "path", value: join(root, ".claude", "projects", "escape-link", "missing.jsonl") },
        { cwd: "/repo", home: root, env: {} },
      ),
    ).toBeNull();
    expect(
      await codexAdapter.resolveTranscript(
        { kind: "path", value: join(root, ".codex", "sessions", "escape-link", "missing.jsonl") },
        { cwd: "/repo", home: root, env: {} },
      ),
    ).toBeNull();
  });
});

describe("preserving model and thinking across /clear (#438)", () => {
  const SAMPLE_AGY_CATALOG = parseAgyModelsOutput(
    [
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    ].join("\n"),
  )!;

  function makePaneAgent(opts: {
    terminalId?: string;
    name: string;
    agent: string;
    cwd: string;
    sessionRef: { source: string; agent: string; kind: "id"; value: string } | null;
  }) {
    const tid = opts.terminalId ?? "tmux:%1";
    return {
      terminal_id: tid,
      name: opts.name,
      agent: opts.agent,
      agent_status: "idle" as const,
      agent_session: opts.sessionRef,
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      pane_id: tid,
      focused: true,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 1,
      completion_seq: 0,
      cwd: opts.cwd,
      foreground_cwd: opts.cwd,
      revision: 1,
    };
  }

  function makeResetRig(opts: {
    kind: string;
    workDir: string;
    argv: string[];
    initialRef: { source: string; agent: string; kind: "id"; value: string } | null;
    pid?: number;
  }) {
    let running = true;
    let pid = opts.pid ?? 41001;
    let sessionRef = opts.initialRef;
    let sigterms = 0;
    const startArgs: string[][] = [];

    const paneInfo = {
      pane_id: "tmux:%1",
      terminal_id: "tmux:%1",
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      focused: true,
      agent_status: "idle",
      cwd: opts.workDir,
      foreground_cwd: opts.workDir,
      revision: 1,
    };

    const request = mockBackendRequest(async (method, params) => {
      switch (method) {
        case "pane.list":
          return { type: "pane_list", panes: [paneInfo] };
        case "agent.list":
          return {
            type: "agent_list",
            agents: running
              ? [makePaneAgent({ name: `${opts.kind}-1`, agent: opts.kind, cwd: opts.workDir, sessionRef })]
              : [],
          };
        case "agent.get":
          return {
            type: "agent_info",
            agent: makePaneAgent({ name: `${opts.kind}-1`, agent: opts.kind, cwd: opts.workDir, sessionRef }),
          };
        case "pane.process_info":
          return {
            type: "pane_process_info",
            process_info: running
              ? {
                  pane_id: "tmux:%1",
                  shell_pid: 40000,
                  tty: "/dev/pts/1",
                  foreground_process_group_id: pid,
                  foreground_processes: [
                    { pid, ppid: 40000, name: opts.kind, argv0: opts.argv[0]!, argv: opts.argv },
                  ],
                }
              : {
                  pane_id: "tmux:%1",
                  shell_pid: 40000,
                  tty: "/dev/pts/1",
                  foreground_process_group_id: 40000,
                  foreground_processes: [{ pid: 40000, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
                },
          };
        case "pane.process_identity":
          return {
            type: "pane_process_identity",
            supported: true,
            remote: false,
            host: null,
            pid,
            instanceId: `inst-${pid}`,
            tty: "/dev/pts/1",
          };
        case "pane.send_keys":
          return { type: "keys_sent" };
        case "agent.start":
          startArgs.push(((params as { args?: string[] } | undefined)?.args ?? []) as string[]);
          running = true;
          pid += 1;
          sessionRef = null;
          return {
            type: "agent_started",
            agent: makePaneAgent({ name: `${opts.kind}-1`, agent: opts.kind, cwd: opts.workDir, sessionRef }),
          };
        default:
          throw new Error(`unexpected method ${method}`);
      }
    });

    const deps: ResetInPaneDeps = {
      request,
      signal: () => {
        sigterms += 1;
        running = false;
      },
      sleep: async () => {},
      readProcessInstanceId: async (p) => `inst-${p}`,
      inspectLocalProcess: async (p) => ({
        pid: p,
        name: p === 40000 ? "zsh" : opts.kind,
        argv: p === 40000 ? ["-zsh"] : opts.argv,
        cmdline: (p === 40000 ? ["-zsh"] : opts.argv).join(" "),
        instanceId: `inst-${p}`,
      }),
    };

    return {
      deps,
      get sigterms() {
        return sigterms;
      },
      startArgs,
      setSessionRef(next: { source: string; agent: string; kind: "id"; value: string } | null) {
        sessionRef = next;
      },
    };
  }

  async function makeStaticFakeBackend(opts: {
    terminalId?: string;
    kind: string;
    workDir: string;
    argv: string[];
    pid?: number;
  }) {
    const fake = await FakeBackend.create();
    fakeBackends.push(fake);
    const tid = opts.terminalId ?? "tmux:%1";
    const pid = opts.pid ?? 41002;
    fake.reply("agent.list", {
      type: "agent_list",
      agents: [makePaneAgent({ terminalId: tid, name: `${opts.kind}-1`, agent: opts.kind, cwd: opts.workDir, sessionRef: null })],
    });
    fake.reply("pane.process_info", {
      type: "pane_process_info",
      process_info: {
        pane_id: tid,
        shell_pid: 40000,
        tty: "/dev/pts/1",
        foreground_process_group_id: pid,
        foreground_processes: [{ pid, name: opts.kind, argv0: opts.argv[0]!, argv: opts.argv }],
      },
    });
    return fake;
  }

  it("agy Stage 2 /clear with carried-over native-default (cold on_demand cache + legacy suffixed origin) preserves CLI flags, publishes Turn-0 config, and overrides cleanly on Turn 1 without polluting ModelCache", async () => {
    const workDir = await makeTempDir();
    let readCatalogCalls = 0;
    const adapter: HarnessAdapter = {
      ...agyAdapter,
      readCatalog: async () => {
        readCatalogCalls += 1;
        return SAMPLE_AGY_CATALOG;
      },
      inspectInput: async ({ pid }) => ({ pid, instanceId: `inst-${pid}` }),
      checkPromptInput: async () => null,
    };

    // 1. Stage 2 resetAgentInPane with legacy suffixed origin + carried-over native-default keeps `--model`/`--effort`.
    const rig = makeResetRig({
      kind: "agy",
      workDir,
      argv: ["agy", "--model", "gemini-4-neon", "--effort", "high"],
      initialRef: { source: "tmux:agy", agent: "agy", kind: "id", value: "11111111-1111-1111-1111-111111111111" },
    });
    const directRes = await resetAgentInPane(
      { ...rig.deps, nativeDefaultSelectable: false },
      adapter,
      { ...BASE_CONFIG, cwd: workDir, model: NATIVE_DEFAULT_MODEL },
      { terminalId: "tmux:%1", paneId: "tmux:%1", model: "gemini-4-neon-high", owner: owning("11111111-1111-1111-1111-111111111111") },
      new AbortController().signal,
    );
    expect(directRes).toMatchObject({ terminalId: "tmux:%1", sessionRef: null });
    expect(rig.startArgs).toEqual([["--model", "gemini-4-neon", "--effort", "high"]]);

    // 2. Provider-level cold `on_demand` cache: draft probe + Turn-0 publish before session.ready + zero `readCatalog` spawns.
    const fake = await makeStaticFakeBackend({
      kind: "agy",
      workDir,
      argv: ["agy", "--model", "gemini-4-neon", "--effort", "high"],
    });
    const openSessions = new OpenSessions();
    const provider = createSocketProvider(adapter, async () => fake.socketPath, {
      ignoreDraftControlsProbe: true,
      openSessions,
      isAgentArchived: (id) => id === "paseo-old",
      getPaseo: paseoWithoutChats,
      resetInPane: async (cfg, origin) => {
        expect(origin.model).toBe("gemini-4-neon");
        expect(origin.thinkingOption).toBe("high");
        expect(cfg.model).toBe(NATIVE_DEFAULT_MODEL);
        return {
          agentName: "agy-1",
          terminalId: "tmux:%1",
          paneId: "tmux:%1",
          tabId: "tmux:tab:@0",
          workspaceId: "tmux:ws:$0",
          createdWorkspace: false,
          cwd: workDir,
          sessionRef: null,
        };
      },
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    openConnections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((e) => events.push(e));

    await connection.send({
      type: "session.open",
      requestId: "probe-agy",
      sessionId: "s-probe-agy",
      config: {
        ...BASE_CONFIG,
        cwd: workDir,
        model: NATIVE_DEFAULT_MODEL,
        env: {},
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-old", model: "gemini-4-neon-high" },
        },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "probe-agy")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    expect(readCatalogCalls).toBe(0);
    const probeCfg = events.find(
      (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
        e.type === "session.config" && e.sessionId === "s-probe-agy",
    );
    expect(probeCfg?.config.model).toBe("gemini-4-neon");
    expect(probeCfg?.config.thinkingOption).toBe("high");
    expect(probeCfg?.config.providerOptions?.[MUX_ORIGIN_OPTION]).toBeUndefined();

    await connection.send({
      type: "session.open",
      requestId: "open-agy-clear",
      sessionId: "s-agy-clear",
      config: {
        ...BASE_CONFIG,
        cwd: workDir,
        model: NATIVE_DEFAULT_MODEL,
        env: { PASEO_AGENT_ID: "paseo-new" },
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-old", model: "gemini-4-neon-high" },
        },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-agy-clear")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    expect(readCatalogCalls).toBe(0);

    const readyIdx = events.findIndex((e) => e.type === "session.ready" && e.requestId === "open-agy-clear");
    const preReadyConfigs = events
      .slice(0, readyIdx)
      .filter(
        (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
          e.type === "session.config" && e.sessionId === "s-agy-clear",
      );
    expect(preReadyConfigs).toHaveLength(1);
    expect(preReadyConfigs[0]?.config).toMatchObject({
      model: "gemini-4-neon",
      thinkingOption: "high",
      providerOptions: {
        [MUX_ORIGIN_OPTION]: {
          terminalId: "tmux:%1",
          paneId: "tmux:%1",
          agentId: "paseo-new",
          model: "gemini-4-neon",
          thinkingOption: "high",
        },
      },
    });

    // 3. Turn-1 transcript reporting a non-reasoning model clears thinkingOption without polluting ModelCache.
    const liveSession = openSessions.byAgentId("paseo-new")[0]!;
    liveSession.config.cache.update(SAMPLE_AGY_CATALOG);
    const beforeTurn1 = events.length;
    liveSession.config.onSnapshot(null, {
      items: [{ id: "u1", type: "user_message", text: "hi" }],
      timestamps: {},
      turnState: "idle",
      chainHead: "u1",
      chainIds: ["u1"],
      extendsPrevious: () => true,
      model: "gemini-pro-orchestrator-neon",
    });
    const turn1Configs = events
      .slice(beforeTurn1)
      .filter(
        (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
          e.type === "session.config" && e.sessionId === "s-agy-clear",
      );
    expect(turn1Configs).toHaveLength(1);
    expect(turn1Configs[0]?.config.model).toBe("gemini-pro-orchestrator-neon");
    expect(turn1Configs[0]?.config.thinkingOption).toBeUndefined();
    expect(turn1Configs[0]?.config.providerOptions?.[MUX_ORIGIN_OPTION]).toEqual({
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      agentId: "paseo-new",
      model: "gemini-pro-orchestrator-neon",
    });
    expect(
      liveSession.config.cache.catalog().models.find((m) => m.id === "gemini-pro-orchestrator-neon")?.thinkingOptions,
    ).toBeUndefined();
  }, 15_000);

  it("does NOT seed muxOrigin model when resetInPane returns null and falls back to launching a new pane (#438)", async () => {
    const workDir = await makeTempDir();
    const fake = await makeStaticFakeBackend({ terminalId: "tmux:%2", kind: "agy", workDir, argv: ["agy"] });
    const adapter: HarnessAdapter = {
      ...agyAdapter,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `inst-${pid}` }),
    };
    const provider = createSocketProvider(adapter, async () => fake.socketPath, {
      isAgentArchived: () => true,
      getPaseo: paseoWithoutChats,
      resetInPane: async () => null,
      launch: async () => ({
        agentName: "agy-1",
        terminalId: "tmux:%2",
        paneId: "tmux:%2",
        tabId: "tmux:tab:@0",
        workspaceId: "tmux:ws:$0",
        createdWorkspace: false,
        cwd: workDir,
        sessionRef: null,
      }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    openConnections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((e) => events.push(e));

    await connection.send({
      type: "session.open",
      requestId: "open-fallback",
      sessionId: "s-fallback",
      config: {
        ...BASE_CONFIG,
        cwd: workDir,
        model: NATIVE_DEFAULT_MODEL,
        env: { PASEO_AGENT_ID: "paseo-fb" },
        providerOptions: {
          [MUX_ORIGIN_OPTION]: {
            terminalId: "tmux:%1",
            paneId: "tmux:%1",
            agentId: "paseo-old",
            model: "gemini-4-neon",
            thinkingOption: "high",
          },
        },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-fallback")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    const cfg = events.find(
      (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
        e.type === "session.config" && e.sessionId === "s-fallback",
    );
    expect(cfg?.config.model).toBeUndefined();
    expect(cfg?.config.thinkingOption).toBeUndefined();
    expect(cfg?.config.providerOptions?.[MUX_ORIGIN_OPTION]).toEqual({
      terminalId: "tmux:%2",
      paneId: "tmux:%2",
      agentId: "paseo-fb",
    });
  }, 15_000);

  it("keeps Stage 1 in-process reset (zero SIGTERM) and Turn-0 publish on claude (configuredModel), codex, and degraded pi, while preserving explicit native-default on claude without configuredModel (#438)", async () => {
    const workDir = await makeTempDir();
    const cases: Array<{
      name: string;
      baseAdapter: HarnessAdapter;
      catalog: HarnessConfig;
      originModel: string;
      originThinking: string;
      argv: string[];
      expectedStage1: boolean;
      degradedPi?: boolean;
    }> = [
      {
        name: "claude-configured",
        baseAdapter: claudeAdapter,
        catalog: buildClaudeCatalog({ configuredModel: "opus", configuredEffort: "high" }),
        originModel: "claude-opus-4-6",
        originThinking: "high",
        argv: ["claude", "--model", "opus", "--effort", "high"],
        expectedStage1: true,
      },
      {
        name: "claude-default-selectable",
        baseAdapter: claudeAdapter,
        catalog: buildClaudeCatalog({}),
        originModel: "claude-opus-4-6",
        originThinking: "high",
        argv: ["claude", "--model", "opus", "--effort", "high"],
        expectedStage1: false,
      },
      {
        name: "codex",
        baseAdapter: codexAdapter,
        catalog: {
          model: "gpt-5.4",
          thinkingLevel: "high",
          models: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingLevels: ["low", "medium", "high"], allowThinkingOff: false }],
        },
        originModel: "gpt-5.4",
        originThinking: "high",
        argv: ["codex", "-m", "gpt-5.4", "-c", "model_reasoning_effort=high"],
        expectedStage1: true,
      },
      {
        name: "pi-degraded",
        baseAdapter: realPiAdapter,
        catalog: {
          model: "anthropic/claude-sonnet-4-5",
          thinkingLevel: "high",
          models: [{ id: "anthropic/claude-sonnet-4-5", label: "Sonnet", thinkingLevels: ["low", "medium", "high"] }],
        },
        originModel: "anthropic/claude-sonnet-4-5",
        originThinking: "high",
        argv: ["pi", "--model", "anthropic/claude-sonnet-4-5", "--thinking", "high"],
        expectedStage1: true,
        degradedPi: true,
      },
    ];

    for (const tc of cases) {
      let stage1Submits = 0;
      const rig = makeResetRig({
        kind: tc.baseAdapter.id,
        workDir,
        argv: tc.argv,
        initialRef: { source: `tmux:${tc.baseAdapter.id}`, agent: tc.baseAdapter.id, kind: "id", value: `${tc.name}-old` },
      });
      const adapter: HarnessAdapter = {
        ...tc.baseAdapter,
        readCatalog: async () => tc.catalog,
        resolveTranscript: async () => null,
        sessionRefTiming: "lazy",
        inspectInput: async ({ pid }) => ({ pid, instanceId: tc.degradedPi ? `backend:${pid}` : `inst-${pid}` }),
        checkPromptInput: async () => null,
        checkResetInput: async () => null,
        submitPrompt: async () => {
          stage1Submits += 1;
          rig.setSessionRef({ source: `tmux:${tc.baseAdapter.id}`, agent: tc.baseAdapter.id, kind: "id", value: `${tc.name}-new` });
          return { type: "accepted" };
        },
        submitInProcessReset: tc.baseAdapter.submitInProcessReset
          ? async () => {
              stage1Submits += 1;
              rig.setSessionRef({ source: `tmux:${tc.baseAdapter.id}`, agent: tc.baseAdapter.id, kind: "id", value: `${tc.name}-new` });
              return { type: "accepted" };
            }
          : undefined,
        confirmInProcessReset: undefined,
        inputReachable: tc.degradedPi ? async () => "degraded" : tc.baseAdapter.inputReachable,
      };
      const cache = new ModelCache({ canLaunch: true });
      cache.update(tc.catalog);
      const res = await resetAgentInPane(
        { ...rig.deps, nativeDefaultSelectable: cache.hasNativeDefaultModel(), catalogModels: cache.models },
        adapter,
        { ...BASE_CONFIG, cwd: workDir, model: NATIVE_DEFAULT_MODEL, thinkingOption: tc.originThinking },
        { terminalId: "tmux:%1", paneId: "tmux:%1", model: tc.originModel, thinkingOption: tc.originThinking, owner: owning(`${tc.name}-old`) },
        new AbortController().signal,
      );
      expect(res, tc.name).not.toBeNull();
      if (tc.expectedStage1) {
        expect(stage1Submits, `${tc.name}: Stage 1`).toBe(1);
        expect(rig.sigterms, `${tc.name}: zero SIGTERM`).toBe(0);
        expect(rig.startArgs, `${tc.name}: zero Stage 2 restarts`).toEqual([]);
      } else {
        expect(stage1Submits, `${tc.name}: Stage 1 skipped`).toBe(0);
        expect(rig.sigterms, `${tc.name}: Stage 2 SIGTERM`).toBe(1);
        expect(rig.startArgs, `${tc.name}: stripped --model`).toEqual([["--effort", "high"]]);
      }
    }

    // Verify Turn-0 publish + Turn-1 preserving thinkingOption when Claude transcript omits effort,
    // and Turn-0 publish on degraded Pi (backend fallback skips readConfig).
    for (const check of [
      {
        id: "claude",
        adapter: {
          ...claudeAdapter,
          readCatalog: async () => buildClaudeCatalog({ configuredModel: "opus", configuredEffort: "high" }),
          inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }),
        } satisfies HarnessAdapter,
        argv: ["claude", "--model", "opus"],
        originModel: "opus",
        originThinking: "high",
        turn1Model: "claude-opus-4-6",
      },
      {
        id: "pi",
        adapter: {
          ...realPiAdapter,
          inputCompanionStatus: async () => ({ ok: true }),
          readCatalog: async () => ({
            model: "anthropic/claude-sonnet-4-5",
            thinkingLevel: "high",
            models: [{ id: "anthropic/claude-sonnet-4-5", label: "Sonnet", thinkingLevels: ["low", "medium", "high"] }],
          }),
          inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `backend:${pid}` }),
        } satisfies HarnessAdapter,
        argv: ["pi", "--model", "anthropic/claude-sonnet-4-5"],
        originModel: "anthropic/claude-sonnet-4-5",
        originThinking: "high",
        turn1Model: null,
      },
    ]) {
      const fake = await makeStaticFakeBackend({ kind: check.id, workDir, argv: check.argv });
      const openSessions = new OpenSessions();
      const provider = createSocketProvider(check.adapter, async () => fake.socketPath, {
        ignoreDraftControlsProbe: true,
        openSessions,
        isAgentArchived: () => true,
        getPaseo: paseoWithoutChats,
        resetInPane: async () => ({
          agentName: `${check.id}-1`,
          terminalId: "tmux:%1",
          paneId: "tmux:%1",
          tabId: "tmux:tab:@0",
          workspaceId: "tmux:ws:$0",
          createdWorkspace: false,
          cwd: workDir,
          sessionRef: null,
        }),
      });
      const conn = await provider.connect({
        versions: [1],
        capabilities: ["session.list", "session.persistence", "prompt.message"],
      });
      openConnections.push(conn);
      const events: ProviderEvent[] = [];
      conn.onEvent((e) => events.push(e));

      await conn.send({
        type: "session.open",
        requestId: `open-${check.id}`,
        sessionId: `s-${check.id}`,
        config: {
          ...BASE_CONFIG,
          cwd: workDir,
          model: NATIVE_DEFAULT_MODEL,
          env: { PASEO_AGENT_ID: `paseo-${check.id}-2` },
          providerOptions: {
            [MUX_ORIGIN_OPTION]: {
              terminalId: "tmux:%1",
              paneId: "tmux:%1",
              agentId: `paseo-${check.id}-1`,
              model: check.originModel,
              thinkingOption: check.originThinking,
            },
          },
        },
        history: "skip",
      });
      await vi.waitFor(
        () => expect(events.some((e) => e.type === "session.ready" && e.requestId === `open-${check.id}`)).toBe(true),
        SOCKET_EVENT_WAIT_OPTS,
      );
      expect(
        events.find(
          (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
            e.type === "session.config" && e.sessionId === `s-${check.id}`,
        )?.config,
      ).toMatchObject({ model: check.originModel, thinkingOption: check.originThinking });

      if (check.turn1Model) {
        const session = openSessions.byAgentId(`paseo-${check.id}-2`)[0]!;
        const beforeSnap = events.length;
        session.config.onSnapshot(null, {
          items: [{ id: "u1", type: "user_message", text: "hi" }],
          timestamps: {},
          turnState: "idle",
          chainHead: "u1",
          chainIds: ["u1"],
          extendsPrevious: () => true,
          model: check.turn1Model,
        });
        expect(
          events
            .slice(beforeSnap)
            .find(
              (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
                e.type === "session.config" && e.sessionId === `s-${check.id}`,
            )?.config,
        ).toMatchObject({ model: check.turn1Model, thinkingOption: check.originThinking });
      }
    }
  }, 15_000);

  it("handleDraftControlsProbe emits normalized model/thinking for non-selectable native-default, missing, or unnormalized draft models and respects selectable native-default (#438)", async () => {
    const workDir = await makeTempDir();
    const fake = await FakeBackend.create();
    fakeBackends.push(fake);

    // 1. Claude WITHOUT configuredModel: `native-default` IS selectable -> must NOT override explicit `native-default`.
    const defaultProvider = createSocketProvider(
      { ...claudeAdapter, readCatalog: async () => buildClaudeCatalog({}) },
      async () => fake.socketPath,
      { ignoreDraftControlsProbe: true },
    );
    const defaultConn = await defaultProvider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    openConnections.push(defaultConn);
    const defaultEvents: ProviderEvent[] = [];
    defaultConn.onEvent((e) => defaultEvents.push(e));
    await defaultConn.send({
      type: "session.open",
      requestId: "probe-selectable",
      sessionId: "s-probe-selectable",
      config: {
        ...BASE_CONFIG,
        cwd: workDir,
        model: NATIVE_DEFAULT_MODEL,
        env: {},
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", agentId: "paseo-old", model: "claude-opus-4-6", thinkingOption: "high" },
        },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(defaultEvents.some((e) => e.type === "session.ready" && e.requestId === "probe-selectable")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    expect(defaultEvents.some((e) => e.type === "session.config" && e.sessionId === "s-probe-selectable")).toBe(false);

    // 2. Agy with populated catalog: unnormalized draft model, missing model, and non-reasoning origin model.
    const agyProvider = createSocketProvider(
      { ...agyAdapter, readCatalog: async () => SAMPLE_AGY_CATALOG },
      async () => fake.socketPath,
      { ignoreDraftControlsProbe: true },
    );
    const agyConn = await agyProvider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    openConnections.push(agyConn);
    const agyEvents: ProviderEvent[] = [];
    agyConn.onEvent((e) => agyEvents.push(e));
    await agyConn.send({ type: "catalog", requestId: "cat-1" });
    await vi.waitFor(
      () => expect(agyEvents.some((e) => e.type === "catalog" && e.requestId === "cat-1")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );

    await agyConn.send({
      type: "session.open",
      requestId: "probe-unnorm",
      sessionId: "s-probe-unnorm",
      config: {
        ...BASE_CONFIG,
        cwd: workDir,
        model: "gemini-4-neon-high",
        env: {},
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", agentId: "paseo-old", model: "gemini-4-neon", thinkingOption: "medium" },
        },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(agyEvents.some((e) => e.type === "session.ready" && e.requestId === "probe-unnorm")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    expect(
      agyEvents.find(
        (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
          e.type === "session.config" && e.sessionId === "s-probe-unnorm",
      )?.config,
    ).toMatchObject({ model: "gemini-4-neon", thinkingOption: "high" });

    await agyConn.send({
      type: "session.open",
      requestId: "probe-non-reasoning",
      sessionId: "s-probe-non-reasoning",
      config: {
        ...BASE_CONFIG,
        cwd: workDir,
        env: {},
        providerOptions: {
          [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", agentId: "paseo-old", model: "gemini-pro-orchestrator-neon", thinkingOption: "high" },
        },
      },
      history: "skip",
    });
    await vi.waitFor(
      () => expect(agyEvents.some((e) => e.type === "session.ready" && e.requestId === "probe-non-reasoning")).toBe(true),
      SOCKET_EVENT_WAIT_OPTS,
    );
    const nonReasoningCfg = agyEvents.find(
      (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
        e.type === "session.config" && e.sessionId === "s-probe-non-reasoning",
    )?.config;
    expect(nonReasoningCfg?.model).toBe("gemini-pro-orchestrator-neon");
    expect(nonReasoningCfg?.thinkingOption).toBeUndefined();
    expect(nonReasoningCfg?.providerOptions?.[MUX_ORIGIN_OPTION]).toBeUndefined();
  }, 15_000);

  it("Stage 2 resetAgentInPane calls pane.reset_terminal only when capabilities.resetTerminal is true, fails closed on reset error, forwards shell expected_pid, and treats post-write BackendErrors as uncertain without retrying (#498, #501)", async () => {
    const workDir = await makeTempDir();
    const adapter: HarnessAdapter = {
      ...codexAdapter,
      inProcessResetCommand: undefined,
      inspectInput: async ({ pid }) => ({ pid, instanceId: `inst-${pid}` }),
      checkPromptInput: async () => null,
      checkResetInput: async () => null,
    };

    const runScenario = async (opts: {
      resetTerminalCap: boolean;
      resetTerminalError?: Error;
      startError?: Error;
      /** Pre-write rejections served first (nothing was typed), then the call succeeds. */
      resetPreErrors?: BackendError[];
      startPreErrors?: BackendError[];
      /** Polls after SIGTERM that see a prompt hook (`git status`) instead of the idle shell. */
      foreignPolls?: number;
    }) => {
      const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      let phase: "old" | "shell" | "restarted" = "old";
      let clock = 0;
      const request = mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: [
              {
                pane_id: "rex:block:b-1",
                terminal_id: "rex:block:b-1",
                workspace_id: "rex:session:s-1",
                tab_id: "rex:window:w-1",
                focused: true,
                agent_status: phase === "shell" ? "unknown" : "idle",
                cwd: workDir,
                foreground_cwd: workDir,
                revision: 1,
              },
            ],
          };
        }
        if (method === "agent.list") {
          return {
            type: "agent_list",
            agents:
              phase === "shell"
                ? []
                : [
                    makePaneAgent({
                      terminalId: "rex:block:b-1",
                      name: "codex-1",
                      agent: "codex",
                      cwd: workDir,
                      sessionRef: null,
                    }),
                  ],
          };
        }
        if (method === "agent.get") {
          if (phase !== "restarted") throw new BackendError("agent_not_found", "not yet");
          return {
            type: "agent_info",
            agent: makePaneAgent({
              terminalId: "rex:block:b-1",
              name: "codex-1",
              agent: "codex",
              cwd: workDir,
              sessionRef: null,
            }),
          };
        }
        if (method === "pane.process_info") {
          const pid = phase === "old" ? 4100 : phase === "shell" ? 4000 : 4200;
          if (phase === "shell" && (opts.foreignPolls ?? 0) > 0) {
            opts.foreignPolls = (opts.foreignPolls ?? 0) - 1;
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "rex:block:b-1",
                shell_pid: 4000,
                tty: "/dev/ttys001",
                foreground_process_group_id: 4999,
                foreground_processes: [{ pid: 4999, name: "git", argv0: "git", argv: ["git", "status"] }],
              },
            };
          }
          const proc =
            phase === "shell"
              ? { pid: 4000, name: "sh", argv0: "/bin/sh", argv: ["/bin/sh"] }
              : { pid, name: "codex", argv0: "codex", argv: ["codex", "--no-daemon"] };
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "rex:block:b-1",
              shell_pid: 4000,
              tty: "/dev/ttys001",
              foreground_process_group_id: pid,
              foreground_processes: [proc],
            },
          };
        }
        if (method === "pane.process_identity") {
          return {
            type: "pane_process_identity",
            supported: true,
            remote: false,
            host: null,
            pid: 4100,
            instanceId: "inst-4100",
            tty: "/dev/ttys001",
          };
        }
        if (method === "pane.send_keys") return { type: "ok" };
        if (method === "pane.reset_terminal") {
          const pre = opts.resetPreErrors?.shift();
          if (pre) throw pre;
          if (opts.resetTerminalError) throw opts.resetTerminalError;
          return { type: "ok" };
        }
        if (method === "agent.start") {
          const pre = opts.startPreErrors?.shift();
          if (pre) throw pre;
          phase = "restarted";
          if (opts.startError) throw opts.startError;
          return {
            type: "agent_started",
            agent: {
              ...makePaneAgent({
                terminalId: "rex:block:b-1",
                name: "codex-1",
                agent: "codex",
                cwd: workDir,
                sessionRef: null,
              }),
              agent: null,
              launch_pending: true,
              interactive_ready: false,
            },
          };
        }
        throw new Error(`unexpected ${method}`);
      });

      const deps: ResetInPaneDeps = {
        request,
        capabilities: () => ({
          closePane: true,
          processIdentity: { local: true, remote: false },
          guardedWrite: "best-effort",
          terminalAttach: false,
          ansiScreenRead: true,
          resetTerminal: opts.resetTerminalCap,
        }),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        signal: () => {
          phase = "shell";
        },
        readProcessInstanceId: async (p) => `inst-${p}`,
        inspectLocalProcess: async (p) => ({
          pid: p,
          name: "sh",
          argv: ["/bin/sh"],
          cmdline: "/bin/sh",
          instanceId: `inst-${p}`,
        }),
      };

      const result = await resetAgentInPane(
        deps,
        adapter,
        { ...BASE_CONFIG, cwd: workDir },
        { terminalId: "rex:block:b-1", paneId: "rex:block:b-1", owner: owningProcess(4100, "inst-4100") },
        new AbortController().signal,
      ).catch((err: unknown) => err);

      return { result, calls };
    };

    // 1. resetTerminal: true -> calls pane.reset_terminal with expected_pid: 4000 BEFORE agent.start, and passes expected_pid: 4000 to agent.start.
    const withReset = await runScenario({ resetTerminalCap: true });
    expect(withReset.result).toMatchObject({ terminalId: "rex:block:b-1", paneId: "rex:block:b-1" });
    const resetIdx = withReset.calls.findIndex((c) => c.method === "pane.reset_terminal");
    const startIdx = withReset.calls.findIndex((c) => c.method === "agent.start");
    expect(resetIdx).toBeGreaterThan(-1);
    expect(startIdx).toBeGreaterThan(resetIdx);
    expect(withReset.calls[resetIdx]?.params).toEqual({ pane_id: "rex:block:b-1", expected_pid: 4000 });
    expect(withReset.calls[startIdx]?.params).toMatchObject({ pane_id: "rex:block:b-1", expected_pid: 4000 });

    // 2. resetTerminal: false -> skips pane.reset_terminal completely.
    const withoutReset = await runScenario({ resetTerminalCap: false });
    expect(withoutReset.result).toMatchObject({ terminalId: "rex:block:b-1" });
    expect(withoutReset.calls.some((c) => c.method === "pane.reset_terminal")).toBe(false);

    // 3. pane.reset_terminal failure -> fails closed BEFORE agent.start with manual command.
    const failedReset = await runScenario({
      resetTerminalCap: true,
      resetTerminalError: new BackendError("process_changed", "The foreground process in the terminal changed"),
    });
    expect(failedReset.result).toBeInstanceOf(LaunchError);
    expect(String(failedReset.result)).toContain("Codex stopped, but resetting the terminal failed:");
    expect(String(failedReset.result)).toContain("Run `codex --no-daemon` in the pane");
    expect(failedReset.calls.some((c) => c.method === "agent.start")).toBe(false);

    // 3b. A brief foreground change (prompt hook running an external command) is rejected before any write:
    //     retried within the window, re-verified live by the backend each time, and never once a byte was written.
    const transient = () => new BackendError("process_changed", "The foreground process in the terminal changed");
    const retriedReset = await runScenario({
      resetTerminalCap: true,
      resetPreErrors: [transient(), transient()],
      startPreErrors: [transient(), new BackendError("agent_pane_busy", "busy"), transient()],
    });
    expect(retriedReset.result).toMatchObject({ terminalId: "rex:block:b-1" });
    expect(retriedReset.calls.filter((c) => c.method === "pane.reset_terminal")).toHaveLength(3);
    expect(retriedReset.calls.filter((c) => c.method === "agent.start")).toHaveLength(4);
    for (const call of retriedReset.calls.filter((c) => c.method === "agent.start")) {
      expect(call.params).toMatchObject({ expected_pid: 4000 });
    }
    // A foreground that never goes back to the shell gives up when the window ends (no unbounded retry, no write).
    const stuck = await runScenario({
      resetTerminalCap: false,
      startPreErrors: Array.from({ length: 200 }, transient),
    });
    expect(stuck.result).toBeInstanceOf(LaunchError);
    expect(String(stuck.result)).toContain("process_changed");
    const stuckStarts = stuck.calls.filter((c) => c.method === "agent.start").length;
    expect(stuckStarts).toBeGreaterThan(3);
    expect(stuckStarts).toBeLessThan(40);

    // 3c. A prompt hook owning the foreground on the first polls after SIGTERM is waited out; the relaunch then
    //     targets the verified idle shell. A foreground that never becomes the shell fails closed, nothing written.
    const hooked = await runScenario({ resetTerminalCap: true, foreignPolls: 3 });
    expect(hooked.result).toMatchObject({ terminalId: "rex:block:b-1" });
    expect(hooked.calls.find((c) => c.method === "pane.reset_terminal")?.params).toEqual({ pane_id: "rex:block:b-1", expected_pid: 4000 });
    expect(hooked.calls.find((c) => c.method === "agent.start")?.params).toMatchObject({ expected_pid: 4000 });
    const neverShell = await runScenario({ resetTerminalCap: true, foreignPolls: 1000 });
    expect(neverShell.result).toBeInstanceOf(LaunchError);
    expect(String(neverShell.result)).toContain("is not at an idle shell prompt after stopping");
    expect(neverShell.calls.some((c) => c.method === "agent.start" || c.method === "pane.reset_terminal")).toBe(false);

    // 4. Uncertain post-write BackendErrors on agent.start -> observes and succeeds WITHOUT retrying agent.start.
    for (const code of ["hc_timeout", "hc_closed", "hc_unavailable", "rex_timeout"]) {
      const uncertain = await runScenario({
        resetTerminalCap: false,
        startError: new BackendError(code, `simulated ${code}`),
      });
      expect(uncertain.result, code).toMatchObject({ terminalId: "rex:block:b-1" });
      expect(uncertain.calls.filter((c) => c.method === "agent.start"), code).toHaveLength(1);
    }
  });
});
