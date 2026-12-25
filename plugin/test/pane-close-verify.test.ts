import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  muxOverviewRpc,
  muxPaneCloseRpc,
  type PaneCloseIdentity,
} from "../shared/rpc.js";
import type { AgentInfo, PaneProcessIdentityResult, PaneProcessInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { verifyPaneCloseIdentity } from "../server/pane-close-verify.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { persistenceOf } from "../server/binding.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { createRexClient } from "../server/rex/client.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { makeFakeAdapter, FAKE_HARNESS_ID } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";
import { buildLocalProcessIdentity } from "../server/backend/process-identity.js";
import * as processInstanceMod from "../server/backend/process-instance.js";

const SEP = TMUX_FIELD_SEP;

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    name: "agent-1",
    agent: "claude",
    title: "Claude",
    terminal_title: "Claude",
    terminal_title_stripped: "Claude",
    display_agent: "claude",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: "sess-1" },
    workspace_id: "tmux:$0",
    tab_id: "tmux:@0",
    pane_id: "tmux:%1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 1,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

function makeProc(overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
  return {
    pane_id: "tmux:%1",
    shell_pid: 100,
    foreground_process_group_id: 200,
    tty: "/dev/pts/1",
    foreground_processes: [{ pid: 200, name: "claude", argv0: "claude", argv: ["claude"], cmdline: "claude" }],
    ...overrides,
  };
}

function makeIdentity(overrides: Partial<PaneProcessIdentityResult> = {}): PaneProcessIdentityResult {
  return {
    type: "pane_process_identity",
    supported: true,
    remote: false,
    host: null,
    pid: 200,
    instanceId: "200@start-a",
    tty: "/dev/pts/1",
    ...overrides,
  };
}

function makePaseoWithChat(chatId: string, provider: string, harness: string, terminalId: string) {
  const archivedIds: string[] = [];
  const paseo = {
    agents: {
      list: vi.fn(async () => ({
        entries: [
          {
            agent: {
              id: chatId,
              provider,
              status: "idle",
              archivedAt: null,
              cwd: "/work",
              updatedAt: "2026-12-12T10:00:00.000Z",
              persistence: {
                sessionId: "",
                metadata: {
                  pluginProviderPersistence: persistenceOf({
                    harness,
                    terminalId,
                    agentName: "agent-1",
                    sessionRef: { kind: "id", value: "sess-1" },
                    cwd: "/work",
                    submittedMessages: {},
                    decisions: [],
                  }),
                },
              },
            },
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      })),
      ref: (id: string) => ({
        archive: async () => {
          archivedIds.push(id);
        },
      }),
    },
  };
  return { paseo, archivedIds };
}

function createFakeHcServer(handlers: Record<string, (params: Record<string, unknown>) => unknown>) {
  let dir = "";
  let server: Server;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    async start(): Promise<string> {
      dir = await mkdtemp(join(tmpdir(), "hc-close-guard-"));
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
              calls.push({ method: req.method, params });
              if (req.method === "hello") {
                sock.write(
                  JSON.stringify({
                    id: req.id,
                    result: { generation: 1, version: "0.1.23", framed: false, features: ["events", "status"] },
                  }) + "\n",
                );
              } else {
                const fn = handlers[req.method];
                if (!fn) {
                  sock.write(
                    JSON.stringify({
                      id: req.id,
                      error: { code: -32601, message: `unknown method: ${req.method}`, data: { kind: "unknown_method" } },
                    }) + "\n",
                  );
                } else {
                  try {
                    const result = fn(params);
                    sock.write(JSON.stringify({ id: req.id, result }) + "\n");
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    const kind = (err as { kind?: string })?.kind ?? "hc_error";
                    sock.write(JSON.stringify({ id: req.id, error: { code: -32000, message: msg, data: { kind } } }) + "\n");
                  }
                }
              }
            }
            nl = buf.indexOf("\n");
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      return socketPath;
    },
    async close(): Promise<void> {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

describe("verifyPaneCloseIdentity (pure unit matrix)", () => {
  const baseAgentExpected: PaneCloseIdentity = {
    plain: false,
    agentKind: "claude",
    sessionRef: { kind: "id", value: "sess-1" },
    pid: 200,
    processInstanceId: "200@start-a",
    shellPid: 100,
    shellInstanceId: "100@shell-a",
  };

  it("matches an unchanged agent pane", () => {
    const res = verifyPaneCloseIdentity({
      expected: baseAgentExpected,
      agentListOk: true,
      liveAgent: makeAgent(),
      liveProcess: makeProc(),
      liveIdentity: makeIdentity(),
      liveShellInstanceId: "100@shell-a",
    });
    expect(res).toEqual({ outcome: "match", verifiedPid: 200 });
  });

  it("reports changed when agent exited, switched kind, exited to shell, or changed sessionRef", () => {
    // Agent gone
    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: makeProc(),
        liveIdentity: makeIdentity(),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Different agent kind
    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: true,
        liveAgent: makeAgent({ agent: "codex" }),
        liveProcess: makeProc(),
        liveIdentity: makeIdentity(),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Exited to shell (even when agent.list failed -> confirmed mismatch wins!)
    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: false,
        agentListError: "timeout",
        liveAgent: null,
        liveProcess: makeProc({
          foreground_process_group_id: 100,
          foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
        }),
        liveIdentity: makeIdentity({ pid: 100, instanceId: "100@shell-a" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Session ref changed
    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: true,
        liveAgent: makeAgent({
          agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: "sess-2" },
        }),
        liveProcess: makeProc(),
        liveIdentity: makeIdentity(),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");
  });

  it("allows lazy sessionRef adoption when expected.sessionRef was null and kind + processInstanceId still match", () => {
    const res = verifyPaneCloseIdentity({
      expected: { ...baseAgentExpected, sessionRef: null },
      agentListOk: true,
      liveAgent: makeAgent({
        agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: "lazy-adopted" },
      }),
      liveProcess: makeProc(),
      liveIdentity: makeIdentity(),
      liveShellInstanceId: "100@shell-a",
    });
    expect(res).toEqual({ outcome: "match", verifiedPid: 200 });
  });

  it("catches PID change AND same PID with different start time (PID reuse)", () => {
    // PID changed
    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: true,
        liveAgent: makeAgent(),
        liveProcess: makeProc({ foreground_process_group_id: 201, foreground_processes: [{ pid: 201, name: "claude" }] }),
        liveIdentity: makeIdentity({ pid: 201, instanceId: "201@start-b" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Same PID 200, different start time!
    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: true,
        liveAgent: makeAgent(),
        liveProcess: makeProc(),
        liveIdentity: makeIdentity({ pid: 200, instanceId: "200@start-reused" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Missing expected.processInstanceId: cannot rule out PID reuse -> unverified when PID matches, changed when PID differs
    expect(
      verifyPaneCloseIdentity({
        expected: { ...baseAgentExpected, processInstanceId: null },
        agentListOk: true,
        liveAgent: makeAgent(),
        liveProcess: makeProc(),
        liveIdentity: makeIdentity(),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("unverified");

    expect(
      verifyPaneCloseIdentity({
        expected: { ...baseAgentExpected, processInstanceId: null },
        agentListOk: true,
        liveAgent: makeAgent(),
        liveProcess: makeProc({ foreground_process_group_id: 999, foreground_processes: [{ pid: 999, name: "claude" }] }),
        liveIdentity: makeIdentity({ pid: 999, instanceId: "999@start-z" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");
  });

  it("verifies plain interactive shell panes: matches after command returns to prompt, rejects vim / agent / restarted shell / nested subshell", () => {
    const shellExpected: PaneCloseIdentity = {
      plain: true,
      isShell: true,
      program: "zsh",
      pid: 100,
      processInstanceId: "100@shell-a",
      shellPid: 100,
      shellInstanceId: "100@shell-a",
    };
    const shellProc = makeProc({
      shell_pid: 100,
      foreground_process_group_id: 100,
      foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
    });

    // Matches after a finished command returns to the exact same shell prompt
    expect(
      verifyPaneCloseIdentity({
        expected: shellExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: shellProc,
        liveIdentity: makeIdentity({ pid: 100, instanceId: "100@shell-a" }),
        liveShellInstanceId: "100@shell-a",
      }),
    ).toEqual({ outcome: "match", verifiedPid: 100 });

    // Running vim in the shell -> changed
    expect(
      verifyPaneCloseIdentity({
        expected: shellExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: makeProc({
          shell_pid: 100,
          foreground_process_group_id: 350,
          foreground_processes: [{ pid: 350, name: "vim", argv: ["vim", "file.ts"] }],
        }),
        liveIdentity: makeIdentity({ pid: 350, instanceId: "350@vim-a" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Agent started in the shell -> changed
    expect(
      verifyPaneCloseIdentity({
        expected: shellExpected,
        agentListOk: true,
        liveAgent: makeAgent(),
        liveProcess: makeProc(),
        liveIdentity: makeIdentity(),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Shell restarted with same PID 100 but new start time -> changed
    expect(
      verifyPaneCloseIdentity({
        expected: shellExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: shellProc,
        liveIdentity: makeIdentity({ pid: 100, instanceId: "100@shell-restarted" }),
        liveShellInstanceId: "100@shell-restarted",
      }).outcome,
    ).toBe("changed");

    // Nested interactive subshell (root shell 100@shell-a, foreground bash 420@subshell) -> changed
    expect(
      verifyPaneCloseIdentity({
        expected: shellExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: makeProc({
          shell_pid: 100,
          foreground_process_group_id: 420,
          foreground_processes: [{ pid: 420, name: "bash", argv0: "bash", argv: ["bash"] }],
        }),
        liveIdentity: makeIdentity({ pid: 420, instanceId: "420@subshell" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");
  });

  it("verifies plain non-shell program panes: matches same program instance, rejects exit to shell / different program / new instance", () => {
    const vimExpected: PaneCloseIdentity = {
      plain: true,
      isShell: false,
      program: "vim",
      pid: 350,
      processInstanceId: "350@vim-a",
      shellPid: 100,
      shellInstanceId: "100@shell-a",
    };

    // Match
    expect(
      verifyPaneCloseIdentity({
        expected: vimExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: makeProc({
          shell_pid: 100,
          foreground_process_group_id: 350,
          foreground_processes: [{ pid: 350, name: "/usr/bin/vim", argv: ["vim", "a.ts"] }],
        }),
        liveIdentity: makeIdentity({ pid: 350, instanceId: "350@vim-a" }),
        liveShellInstanceId: "100@shell-a",
      }),
    ).toEqual({ outcome: "match", verifiedPid: 350 });

    // Exited to shell -> changed
    expect(
      verifyPaneCloseIdentity({
        expected: vimExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: makeProc({
          shell_pid: 100,
          foreground_process_group_id: 100,
          foreground_processes: [{ pid: 100, name: "zsh", argv: ["-zsh"] }],
        }),
        liveIdentity: makeIdentity({ pid: 100, instanceId: "100@shell-a" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");

    // Different program -> changed
    expect(
      verifyPaneCloseIdentity({
        expected: vimExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: makeProc({
          shell_pid: 100,
          foreground_process_group_id: 350,
          foreground_processes: [{ pid: 350, name: "less", argv: ["less"] }],
        }),
        liveIdentity: makeIdentity({ pid: 350, instanceId: "350@vim-a" }),
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("changed");
  });

  it("reports unverified on foreground_unknown or read errors when no mismatch is proven", () => {
    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: true,
        liveAgent: makeAgent(),
        liveProcess: makeProc({ foreground_unknown: true, foreground_process_group_id: null, foreground_processes: [] }),
        liveIdentity: null,
        liveIdentityError: "unavailable",
        liveShellInstanceId: "100@shell-a",
      }).outcome,
    ).toBe("unverified");

    expect(
      verifyPaneCloseIdentity({
        expected: baseAgentExpected,
        agentListOk: false,
        agentListError: "socket timeout",
        liveAgent: null,
        liveProcess: null,
        liveProcessError: "socket timeout",
        liveIdentity: null,
        liveIdentityError: "socket timeout",
        liveShellInstanceId: null,
      }).outcome,
    ).toBe("unverified");
  });
});

describe("buildLocalProcessIdentity freshness", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls processInstanceId(pid, { fresh: true }) for live (uncached) lookups", async () => {
    const spy = vi.spyOn(processInstanceMod, "processInstanceId").mockResolvedValue("4242@fresh-token");
    const result = await buildLocalProcessIdentity({ pid: 4242, tty: "/dev/ttys001", cached: false });
    expect(result).toMatchObject({ pid: 4242, instanceId: "4242@fresh-token", remote: false, supported: true });
    expect(spy).toHaveBeenCalledWith(4242, { fresh: true });
  });
});

describe("mux.overview closeIdentity population", () => {
  it("populates closeIdentity for local agent & plain panes only, skips remote panes without touching local OS, and omits pid when foreground_unknown", async () => {
    const readIds: number[] = [];
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true }),
        harnesses: [piAdapter, claudeAdapter],
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => ({ configPath: "/tmp/c.json", usageEnabled: false, safe: true, warning: null }),
        readProcessInstanceId: async (pid) => {
          readIds.push(pid);
          return `${pid}@start`;
        },
        backend: {
          connect: async () => ({ version: "1.0.0" }),
          request: mockBackendRequest(async (method, params) => {
            if (method === "workspace.list") {
              return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:$0", number: 1, label: "w", focused: true, agent_status: "idle" }] };
            }
            if (method === "tab.list") {
              return { type: "tab_list", tabs: [{ tab_id: "tmux:@0", workspace_id: "tmux:$0", number: 1, label: "t", focused: true, agent_status: "idle" }] };
            }
            if (method === "pane.list") {
              return {
                type: "pane_list",
                panes: [
                  { pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:$0", tab_id: "tmux:@0", focused: true, cwd: "/work", agent_status: "idle", revision: 1 },
                  { pane_id: "tmux:%2", terminal_id: "tmux:%2", workspace_id: "tmux:$0", tab_id: "tmux:@0", focused: false, cwd: "/work", agent_status: "unknown", revision: 1 },
                  { pane_id: "tmux:%3", terminal_id: "tmux:%3", workspace_id: "tmux:$0", tab_id: "tmux:@0", focused: false, cwd: "/work", agent_status: "unknown", revision: 1 },
                  { pane_id: "tmux:%4", terminal_id: "tmux:%4", workspace_id: "tmux:$0", tab_id: "tmux:@0", focused: false, cwd: "/work", agent_status: "unknown", revision: 1 },
                  { pane_id: "hc:box/t9", terminal_id: "hc:box/t9", workspace_id: "tmux:$0", tab_id: "tmux:@0", focused: false, cwd: "/remote", agent_status: "idle", revision: 1 },
                ],
              };
            }
            if (method === "agent.list") {
              return {
                type: "agent_list",
                agents: [
                  makeAgent({ pane_id: "tmux:%1", terminal_id: "tmux:%1" }),
                  makeAgent({ pane_id: "hc:box/t9", terminal_id: "hc:box/t9" }),
                ],
              };
            }
            if (method === "pane.process_info") {
              const pidMap: Record<string, PaneProcessInfo> = {
                "tmux:%1": makeProc({ pane_id: "tmux:%1", shell_pid: 100, foreground_process_group_id: 200 }),
                "tmux:%2": {
                  pane_id: "tmux:%2",
                  shell_pid: 300,
                  foreground_process_group_id: 300,
                  tty: "/dev/pts/2",
                  foreground_processes: [{ pid: 300, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
                },
                "tmux:%3": {
                  pane_id: "tmux:%3",
                  shell_pid: 400,
                  foreground_process_group_id: 400,
                  foreground_unknown: true,
                  tty: "/dev/pts/3",
                  foreground_processes: [],
                },
                "tmux:%4": {
                  pane_id: "tmux:%4",
                  shell_pid: 500,
                  foreground_process_group_id: 501,
                  tty: "/dev/pts/4",
                  foreground_processes: [{ pid: 501, name: "node", argv0: "node", argv: ["node", "/usr/local/bin/gemini"] }],
                },
                "hc:box/t9": makeProc({ pane_id: "hc:box/t9", shell_pid: 900, foreground_process_group_id: 901 }),
              };
              return { type: "pane_process_info", process_info: pidMap[String((params as { pane_id?: string })?.pane_id)] };
            }
            throw new BackendError("unknown_method", `unknown: ${method}`);
          }),
        },
      },
    );
    try {
      const overview = muxOverviewRpc.output.parse(
        await handlers.get(muxOverviewRpc.name)!({}, {
          paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } },
        }),
      );
      const byPane = new Map(overview.workspaces[0]!.tabs[0]!.agents.map((row) => [row.paneId, row]));
      expect(byPane.get("tmux:%1")?.closeIdentity).toEqual({
        plain: false,
        agentKind: "claude",
        sessionRef: { kind: "id", value: "sess-1" },
        pid: 200,
        processInstanceId: "200@start",
        shellPid: 100,
        shellInstanceId: "100@start",
      });
      expect(byPane.get("tmux:%2")?.closeIdentity).toEqual({
        plain: true,
        agentKind: null,
        sessionRef: null,
        isShell: true,
        program: "zsh",
        pid: 300,
        processInstanceId: "300@start",
        shellPid: 300,
        shellInstanceId: "300@start",
      });
      expect(byPane.get("tmux:%3")?.closeIdentity).toEqual({
        plain: true,
        agentKind: null,
        sessionRef: null,
        isShell: false,
        program: null,
        pid: null,
        processInstanceId: null,
        shellPid: 400,
        shellInstanceId: "400@start",
      });
      // A CLI without an adapter is an ordinary terminal: shown by its own name, closed by the kernel's process name.
      expect(byPane.get("tmux:%4")).toMatchObject({ plain: true, isShell: false, program: "gemini", kind: null, harness: null, provider: null, status: "unknown", canRestart: false, finishedUnseen: false });
      expect(byPane.get("tmux:%4")?.closeIdentity).toMatchObject({ plain: true, isShell: false, program: "node", pid: 501, processInstanceId: "501@start" });
      // Remote pane gets baseline closeIdentity (PIDs only, null instanceIds) and NEVER probes local OS PIDs 900/901!
      expect(byPane.get("hc:box/t9")?.closeIdentity).toEqual({
        plain: false,
        agentKind: "claude",
        sessionRef: { kind: "id", value: "sess-1" },
        pid: 901,
        processInstanceId: null,
        shellPid: 900,
        shellInstanceId: null,
      });
      expect(readIds).not.toContain(900);
      expect(readIds).not.toContain(901);
    } finally {
      stop();
    }
  });
});

describe("mux.pane.close + real backend clients (TmuxClient, HerdrCoreClient, RexClient)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function registerWithSingleClient(
    client: Parameters<typeof registerManagementRpcs>[1]["tmuxClient"],
    mode: "tmux" | "herdr-core" | "rex",
    extra: Partial<Parameters<typeof registerManagementRpcs>[1]> = {},
  ) {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const finishedUnseen = new FinishedUnseenStore();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: mode }),
        harnesses: [claudeAdapter, codexAdapter, piAdapter],
        finishedUnseen,
        ...(mode === "tmux" ? { tmuxClient: client } : {}),
        ...(mode === "herdr-core" ? { herdrCoreClient: client } : {}),
        ...(mode === "rex" ? { rexClient: client } : {}),
        ...extra,
      },
    );
    cleanups.push(stop);
    const callClose = async (input: unknown, paseo: unknown) =>
      muxPaneCloseRpc.output.parse(await handlers.get(muxPaneCloseRpc.name)!(input, { paseo }));
    return { callClose, finishedUnseen };
  }

  it("TmuxClient: closes matching identity with live expected_pid, refuses changed / reused PID / race without killing or archiving, and supports confirmUnverified only for unverified", async () => {
    let fgPid = 200;
    let fgName = "claude";
    let fgUnknown = false;
    let instanceToken = "start-a";
    let listPanesCount = 0;
    const killed: string[] = [];

    const readInstanceId = async (pid: number) => `${pid}@${pid === 100 ? "shell-a" : instanceToken}`;
    const tmuxClient = createTmuxClient({
      snapshotCacheTtlMs: 60_000,
      readProcessInstanceId: readInstanceId,
      execTmux: async (args) => {
        if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
        if (args[0] === "list-sessions") return { stdout: `$0${SEP}dev${SEP}1${SEP}1\n`, stderr: "" };
        if (args[0] === "list-panes") {
          listPanesCount++;
          return {
            stdout: [`%1`, `$0`, `dev`, `@0`, `main`, `0`, `1`, `/work`, `100`, `/dev/pts/1`, fgName, `agent-1`].join(SEP) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "capture-pane") return { stdout: "Ready\n", stderr: "" };
        if (args[0] === "kill-pane") {
          killed.push(args[2]!);
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: fgUnknown ? null : fgPid,
        ...(fgUnknown ? { foreground_unknown: true } : {}),
        tty: "/dev/pts/1",
        foreground_processes: fgUnknown ? [] : [{ pid: fgPid, name: fgName, argv0: fgName, argv: [fgName] }],
      }),
    });
    cleanups.push(() => tmuxClient.dispose());

    const { callClose, finishedUnseen } = registerWithSingleClient(tmuxClient, "tmux", {
      readProcessInstanceId: readInstanceId,
    });

    // Warm snapshot cache and confirm `pane.list({ fresh: true })` bypasses it!
    await tmuxClient.listPanes();
    const listBefore = listPanesCount;
    await tmuxClient.request("pane.list", { fresh: true });
    expect(listPanesCount).toBeGreaterThan(listBefore);

    const expected: PaneCloseIdentity = {
      plain: false,
      agentKind: "claude",
      sessionRef: null,
      pid: 200,
      processInstanceId: "200@start-a",
      shellPid: 100,
      shellInstanceId: "100@shell-a",
    };

    // 1. Same PID 200 with different start time (PID reuse) -> refuses with status:"changed", NEVER kills/archives/clears!
    instanceToken = "start-reused";
    finishedUnseen.markTurnCompleted("tmux:%1", null);
    const { paseo: p1, archivedIds: a1 } = makePaseoWithChat("chat-1", "mux-claude", "claude", "tmux:%1");
    const reusedRes = await callClose(
      { terminalId: "tmux:%1", paneId: "tmux:%1", archiveChat: true, expected, confirmUnverified: true },
      p1,
    );
    expect(reusedRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(killed).toEqual([]);
    expect(a1).toEqual([]);
    expect(finishedUnseen.isUnseen("tmux:%1", null)).toBe(true);

    // 2. Agent switched to codex -> refuses with status:"changed" even with confirmUnverified:true!
    instanceToken = "start-a";
    fgName = "codex";
    const swappedRes = await callClose(
      { terminalId: "tmux:%1", paneId: "tmux:%1", archiveChat: true, expected, confirmUnverified: true },
      p1,
    );
    expect(swappedRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(killed).toEqual([]);
    expect(a1).toEqual([]);

    // 3. terminalId !== paneId -> refuses with status:"changed" even without `expected` and with confirmUnverified:true!
    fgName = "claude";
    const mismatchRes = await callClose(
      { terminalId: "tmux:%99", paneId: "tmux:%1", archiveChat: true, confirmUnverified: true },
      p1,
    );
    expect(mismatchRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(killed).toEqual([]);

    // 4. foreground_unknown -> status:"unverified" without confirmUnverified, closes WITH confirmUnverified!
    fgUnknown = true;
    const unverifiedRes = await callClose(
      { terminalId: "tmux:%1", paneId: "tmux:%1", archiveChat: true, expected },
      p1,
    );
    expect(unverifiedRes).toMatchObject({ closed: false, status: "unverified", archived: [], archiveFailures: [] });
    expect(killed).toEqual([]);
    expect(a1).toEqual([]);
    expect(finishedUnseen.isUnseen("tmux:%1", null)).toBe(true);

    const confirmedRes = await callClose(
      { terminalId: "tmux:%1", paneId: "tmux:%1", archiveChat: true, expected, confirmUnverified: true },
      p1,
    );
    expect(confirmedRes).toEqual({ closed: true, archived: ["chat-1"], archiveFailures: [] });
    expect(killed).toEqual(["%1"]);
    expect(a1).toEqual(["chat-1"]);
    expect(finishedUnseen.isUnseen("tmux:%1", null)).toBe(false);

    // 5. Matching identity closes cleanly and backend closePane({ expectedPid }) rejects live PID change right before kill!
    fgUnknown = false;
    killed.length = 0;
    const { paseo: p2, archivedIds: a2 } = makePaseoWithChat("chat-2", "mux-claude", "claude", "tmux:%1");
    const okRes = await callClose(
      { terminalId: "tmux:%1", paneId: "tmux:%1", archiveChat: true, expected },
      p2,
    );
    expect(okRes).toEqual({ closed: true, archived: ["chat-2"], archiveFailures: [] });
    expect(killed).toEqual(["%1"]);
    expect(a2).toEqual(["chat-2"]);

    // Direct backend closePane({ expectedPid }) live re-check: PID changes to 999 right before kill!
    killed.length = 0;
    fgPid = 999;
    await expect(tmuxClient.closePane("tmux:%1", { expectedPid: 200 })).rejects.toMatchObject({
      code: "process_changed",
    });
    expect(killed).toEqual([]);

    // Direct backend closePane({ expectedPid }) rejects unavailable when foreground_unknown!
    fgUnknown = true;
    await expect(tmuxClient.closePane("tmux:%1", { expectedPid: 200 })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(killed).toEqual([]);
  });

  it("HerdrCoreClient: live pane.list({ fresh: true }), closePane({ expectedPid }) pre-kill check, and full mux.pane.close verification", async () => {
    let fgPid = 300;
    let fgApp: string | null = "claude";
    let fgCmd = "claude";
    let termListCalls = 0;
    let fgMissing = false;
    const killed: string[] = [];

    const makeHcTerm = () => ({
      address: "t1",
      pid: 150,
      cwd: "/work",
      state: "running",
      status: "idle",
      turn: 2,
      labels: { "herdr.space": "dev", "herdr.tab": "tab1" },
      ...(fgMissing
        ? {}
        : {
            foreground: {
              pid: fgPid,
              name: fgCmd,
              argv: [fgCmd],
              cwd: "/work",
              ...(fgApp ? { app: fgApp } : {}),
            },
          }),
    });

    const server = createFakeHcServer({
      "server.status": () => ({ version: "0.1.23", live: 1 }),
      "doc.get": () => ({ value: { spaces: [] }, version: 1 }),
      "terminal.list": () => {
        termListCalls++;
        return { terminals: [makeHcTerm()] };
      },
      "terminal.get": () => makeHcTerm(),
      "terminal.kill": (params) => {
        killed.push(String(params.terminal));
        return { ok: true };
      },
    });
    const socketPath = await server.start();
    cleanups.push(() => server.close());

    const readInstanceId = async (pid: number) => `${pid}@hc-start`;
    const hcClient = createHerdrCoreClient({
      socketPath,
      snapshotCacheTtlMs: 60_000,
      resolveTty: async () => "/dev/ttys009",
      readProcessInstanceId: readInstanceId,
    });
    cleanups.push(() => hcClient.dispose());

    // Verify `pane.list({ fresh: true })` bypasses snapshot cache
    await hcClient.listPanes();
    const listBefore = termListCalls;
    await hcClient.request("pane.list", { fresh: true });
    expect(termListCalls).toBe(listBefore + 1);

    const { callClose, finishedUnseen } = registerWithSingleClient(hcClient, "herdr-core", {
      readProcessInstanceId: readInstanceId,
    });
    const { paseo, archivedIds } = makePaseoWithChat("hc-chat-1", "mux-claude", "claude", "hc:t1");

    const expected: PaneCloseIdentity = {
      plain: false,
      agentKind: "claude",
      sessionRef: null,
      pid: 300,
      processInstanceId: "300@hc-start",
      shellPid: 150,
      shellInstanceId: "150@hc-start",
    };

    // Matching identity closes cleanly
    finishedUnseen.markTurnCompleted("hc:t1", null);
    const okRes = await callClose(
      { terminalId: "hc:t1", paneId: "hc:t1", archiveChat: true, expected },
      paseo,
    );
    expect(okRes).toEqual({ closed: true, archived: ["hc-chat-1"], archiveFailures: [] });
    expect(killed).toEqual(["t1"]);
    expect(archivedIds).toEqual(["hc-chat-1"]);
    expect(finishedUnseen.isUnseen("hc:t1", null)).toBe(false);

    // Exited to shell -> refuses with status:"changed" and NEVER calls terminal.kill
    killed.length = 0;
    fgPid = 150;
    fgApp = null;
    fgCmd = "zsh";
    const changedRes = await callClose(
      { terminalId: "hc:t1", paneId: "hc:t1", archiveChat: true, expected, confirmUnverified: true },
      paseo,
    );
    expect(changedRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(killed).toEqual([]);

    // Direct backend closePane({ expectedPid }) catches PID mismatch right before terminal.kill
    await expect(hcClient.closePane("hc:t1", { expectedPid: 300 })).rejects.toMatchObject({
      code: "process_changed",
    });
    expect(killed).toEqual([]);

    // Direct backend closePane({ expectedPid }) throws unavailable when foreground is missing
    fgMissing = true;
    await expect(hcClient.closePane("hc:t1", { expectedPid: 300 })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(killed).toEqual([]);
  });

  it("RexClient: live pane.list({ fresh: true }), closePane({ expectedPid }) pre-kill check, and full mux.pane.close verification", async () => {
    let fgPid = 500;
    let fgCmd = "claude";
    let fgUnknown = false;
    let lsCalls = 0;
    const closedBlocks: string[] = [];

    const readInstanceId = async (pid: number) => `${pid}@rex-start`;
    const rexClient = createRexClient({
      localCacheTtlMs: 60_000,
      readProcessInstanceId: readInstanceId,
      readProcArgv: async () => [fgCmd],
      readProcTty: async () => "/dev/ttys011",
      execRex: async (args) => {
        const cleaned = args.filter((a) => a !== "--autostart=false");
        if (cleaned[0] === "version") return { stdout: JSON.stringify({ version: "1.0.1" }), stderr: "" };
        if (cleaned[0] === "server" && cleaned[1] === "status") {
          return { stdout: JSON.stringify({ rex_version: "1.0.1", sessions: 1, blocks: 1 }), stderr: "" };
        }
        if (cleaned[0] === "ls") {
          lsCalls++;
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
                  layers: [{ blocks: [{ block_id: "block:b1", creator_name: "com.superlogical.terminal", label: "term" }] }],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (cleaned[0] === "block" && cleaned[1] === "call") {
          const method = cleaned[6];
          if (method === "process") {
            if (fgUnknown) return { stdout: JSON.stringify({}), stderr: "" };
            return {
              stdout: JSON.stringify({
                shell_pid: 400,
                foreground: { pid: fgPid, name: fgCmd, argv: [fgCmd] },
              }),
              stderr: "",
            };
          }
          if (method === "pwd") return { stdout: JSON.stringify({ pwd: "/work" }), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
          if (method === "program_status") {
            return {
              stdout: JSON.stringify(fgCmd === "claude" ? { app: "claude", state: "idle" } : {}),
              stderr: "",
            };
          }
          if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
        }
        if (cleaned[0] === "block" && cleaned[1] === "close") {
          closedBlocks.push(cleaned[4]!);
          return { stdout: "{}", stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    cleanups.push(() => rexClient.dispose());

    // Verify `pane.list({ fresh: true })` bypasses local snapshot cache!
    await rexClient.listPanes();
    const lsBefore = lsCalls;
    await rexClient.request("pane.list", { fresh: true });
    expect(lsCalls).toBe(lsBefore + 1);

    const { callClose, finishedUnseen } = registerWithSingleClient(rexClient, "rex", {
      readProcessInstanceId: readInstanceId,
    });
    const { paseo, archivedIds } = makePaseoWithChat("rex-chat-1", "mux-claude", "claude", "rex:block:b1");

    const expected: PaneCloseIdentity = {
      plain: false,
      agentKind: "claude",
      sessionRef: null,
      pid: 500,
      processInstanceId: "500@rex-start",
      shellPid: 400,
      shellInstanceId: "400@rex-start",
    };

    // Matching identity closes cleanly
    finishedUnseen.markTurnCompleted("rex:block:b1", null);
    const okRes = await callClose(
      { terminalId: "rex:block:b1", paneId: "rex:block:b1", archiveChat: true, expected },
      paseo,
    );
    expect(okRes).toEqual({ closed: true, archived: ["rex-chat-1"], archiveFailures: [] });
    expect(closedBlocks).toEqual(["block:b1"]);
    expect(archivedIds).toEqual(["rex-chat-1"]);
    expect(finishedUnseen.isUnseen("rex:block:b1", null)).toBe(false);

    // Agent exited to shell -> refuses with status:"changed" and NEVER calls `block close`
    closedBlocks.length = 0;
    fgPid = 400;
    fgCmd = "zsh";
    const exitedRes = await callClose(
      { terminalId: "rex:block:b1", paneId: "rex:block:b1", archiveChat: true, expected, confirmUnverified: true },
      paseo,
    );
    expect(exitedRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(closedBlocks).toEqual([]);

    // Direct backend closePane({ expectedPid }) catches PID change right before `block close`
    closedBlocks.length = 0;
    fgCmd = "claude";
    fgPid = 555;
    await expect(rexClient.closePane("rex:block:b1", { expectedPid: 500 })).rejects.toMatchObject({
      code: "process_changed",
    });
    expect(closedBlocks).toEqual([]);

    // Direct backend closePane({ expectedPid }) throws unavailable when foreground is unknown
    fgUnknown = true;
    await expect(rexClient.closePane("rex:block:b1", { expectedPid: 500 })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(closedBlocks).toEqual([]);
  });

  it("handles TOCTOU process_changed from pane.close, legacy clients without expected, and non-prefixed remote panes without touching local OS", async () => {
    const readIds: number[] = [];
    let closeThrows: BackendError | null = null;
    let identityRemote = false;
    let listPanesResp = [{ pane_id: "p1", terminal_id: "t1", workspace_id: "w1", tab_id: "tb1", focused: true, cwd: "/work", agent_status: "idle" as const, revision: 1 }];
    let closeCalls = 0;

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const finishedUnseen = new FinishedUnseenStore();
    const fakeAdapter = makeFakeAdapter();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true }),
        harnesses: [fakeAdapter],
        finishedUnseen,
        readProcessInstanceId: async (pid) => {
          readIds.push(pid);
          return `${pid}@local`;
        },
        backend: {
          connect: async () => ({ version: "1.0.0" }),
          request: mockBackendRequest(async (method) => {
            if (method === "pane.list") return { type: "pane_list", panes: listPanesResp };
            if (method === "agent.list") {
              return { type: "agent_list", agents: [makeAgent({ pane_id: "p1", terminal_id: "t1", agent: FAKE_HARNESS_ID })] };
            }
            if (method === "pane.process_info") {
              return { type: "pane_process_info", process_info: makeProc({ pane_id: "p1", shell_pid: 100, foreground_process_group_id: 200 }) };
            }
            if (method === "pane.process_identity") {
              if (identityRemote) {
                return {
                  type: "pane_process_identity",
                  supported: false,
                  remote: true,
                  host: "ssh-box",
                  pid: process.pid,
                  instanceId: null,
                  tty: null,
                };
              }
              return makeIdentity({ pid: 200, instanceId: "200@local" });
            }
            if (method === "pane.close") {
              closeCalls++;
              if (closeThrows) throw closeThrows;
              return { type: "ok" };
            }
            throw new BackendError("unknown_method", `unknown: ${method}`);
          }),
        },
      },
    );
    cleanups.push(stop);

    const callClose = async (input: unknown, paseo: unknown) =>
      muxPaneCloseRpc.output.parse(await handlers.get(muxPaneCloseRpc.name)!(input, { paseo }));
    const { paseo, archivedIds } = makePaseoWithChat("c1", `mux-${FAKE_HARNESS_ID}`, FAKE_HARNESS_ID, "t1");

    // 1. Non-prefixed remote pane reported via `pane.process_identity` -> throws remote error & NEVER touches local OS or pane.close!
    identityRemote = true;
    await expect(
      callClose(
        {
          terminalId: "t1",
          paneId: "p1",
          expected: { plain: false, agentKind: FAKE_HARNESS_ID, pid: 200, processInstanceId: "200@local" },
        },
        paseo,
      ),
    ).rejects.toThrow(/remote host ssh-box/i);
    expect(readIds).toEqual([]);
    expect(closeCalls).toBe(0);

    // 2. TOCTOU race: identity matched in Step 3, then `pane.close({ expected_pid: 200 })` throws `process_changed`!
    identityRemote = false;
    closeThrows = new BackendError("process_changed", "process changed");
    finishedUnseen.markTurnCompleted("t1", null);
    const raceRes = await callClose(
      {
        terminalId: "t1",
        paneId: "p1",
        archiveChat: true,
        expected: { plain: false, agentKind: FAKE_HARNESS_ID, sessionRef: { kind: "id", value: "sess-1" }, pid: 200, processInstanceId: "200@local" },
      },
      paseo,
    );
    expect(raceRes).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(archivedIds).toEqual([]);
    expect(finishedUnseen.isUnseen("t1", null)).toBe(true);

    // 3. Old client omitting `expected`: closes cleanly when terminalId <-> paneId matches, refuses when mismatched!
    closeThrows = null;
    closeCalls = 0;
    const legacyOk = await callClose({ terminalId: "t1", paneId: "p1" }, paseo);
    expect(legacyOk).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(closeCalls).toBe(1);

    listPanesResp = [{ pane_id: "p1", terminal_id: "t-other", workspace_id: "w1", tab_id: "tb1", focused: true, cwd: "/work", agent_status: "idle", revision: 1 }];
    const legacyMismatch = await callClose({ terminalId: "t1", paneId: "p1", confirmUnverified: true }, paseo);
    expect(legacyMismatch).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(closeCalls).toBe(1);
  });

  it("closes remote herdr-core & Rex panes with live verification (expectedPid), rejects changed/mismatched panes, supports confirmUnverified, and never probes local OS PIDs", async () => {
    // Pure unit checks for remote verification
    const remoteShellExpected: PaneCloseIdentity = {
      plain: true,
      agentKind: null,
      sessionRef: null,
      isShell: true,
      program: "bash",
      pid: 982,
      processInstanceId: null,
      shellPid: 982,
      shellInstanceId: null,
    };
    const remoteShellProc: PaneProcessInfo = {
      pane_id: "hc:lacc/t5",
      shell_pid: 982,
      foreground_process_group_id: 982,
      tty: "/dev/pts/4",
      foreground_processes: [{ pid: 982, name: "bash", argv0: "-bash", argv: ["-bash"] }],
    };
    const remoteIdentity: PaneProcessIdentityResult = {
      type: "pane_process_identity",
      supported: false,
      remote: true,
      host: "lacc",
      pid: 982,
      instanceId: null,
      tty: "/dev/pts/4",
      reason: "Remote backend does not expose a stable process start-time or instance identity",
    };

    expect(
      verifyPaneCloseIdentity({
        expected: remoteShellExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: remoteShellProc,
        liveIdentity: remoteIdentity,
        liveShellInstanceId: null,
        remoteHost: "lacc",
      }),
    ).toEqual({ outcome: "match", verifiedPid: 982 });

    // Foreground program started in remote shell -> changed (never bypassable)
    expect(
      verifyPaneCloseIdentity({
        expected: remoteShellExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: {
          ...remoteShellProc,
          foreground_process_group_id: 999,
          foreground_processes: [{ pid: 999, name: "vim", argv0: "vim", argv: ["vim"] }],
        },
        liveIdentity: { ...remoteIdentity, pid: 999 },
        liveShellInstanceId: null,
        remoteHost: "lacc",
      }).outcome,
    ).toBe("changed");

    // Unknown foreground on remote shell -> unverified (prompts confirmUnverified)
    expect(
      verifyPaneCloseIdentity({
        expected: remoteShellExpected,
        agentListOk: true,
        liveAgent: null,
        liveProcess: { ...remoteShellProc, foreground_unknown: true, foreground_processes: [] },
        liveIdentity: { ...remoteIdentity, pid: null },
        liveShellInstanceId: null,
        remoteHost: "lacc",
      }).outcome,
    ).toBe("unverified");

    // Full RPC flow against fake backend for remote herdr-core pane: NEVER touches local readProcessInstanceId!
    const readIds: number[] = [];
    const closeCalls: Array<Record<string, unknown>> = [];
    let liveFgPid: number | null = 982;
    let liveFgUnknown = false;

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true }),
        harnesses: [claudeAdapter],
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => ({ configPath: "/tmp/c.json", usageEnabled: false, safe: true, warning: null }),
        readProcessInstanceId: async (pid) => {
          readIds.push(pid);
          return `${pid}@local`;
        },
        backend: {
          connect: async () => ({ version: "1.0.0" }),
          request: mockBackendRequest(async (method, params) => {
            if (method === "pane.list") {
              return {
                type: "pane_list",
                panes: [
                  {
                    pane_id: "hc:lacc/t5",
                    terminal_id: "hc:lacc/t5",
                    workspace_id: "hc:lacc/ws:1",
                    tab_id: "hc:lacc/tab:1",
                    focused: false,
                    cwd: "/root/repo/paseo-mux",
                    agent_status: "unknown",
                    revision: 1,
                  },
                ],
              };
            }
            if (method === "pane.process_identity") {
              return { ...remoteIdentity, pid: liveFgPid };
            }
            if (method === "agent.list") {
              return { type: "agent_list", agents: [] };
            }
            if (method === "pane.process_info") {
              return {
                type: "pane_process_info",
                process_info: {
                  pane_id: "hc:lacc/t5",
                  shell_pid: 982,
                  foreground_process_group_id: liveFgPid,
                  foreground_unknown: liveFgUnknown,
                  tty: "/dev/pts/4",
                  foreground_processes: liveFgUnknown ? [] : [{ pid: liveFgPid ?? 982, name: "bash", argv0: "-bash", argv: ["-bash"] }],
                },
              };
            }
            if (method === "pane.close") {
              closeCalls.push((params as Record<string, unknown>) ?? {});
              return { type: "ok" };
            }
            throw new BackendError("unknown_method", `unknown: ${method}`);
          }),
        },
      },
    );
    cleanups.push(stop);

    const callClose = async (input: unknown) =>
      muxPaneCloseRpc.output.parse(
        await handlers.get(muxPaneCloseRpc.name)!(input, {
          paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } },
        }),
      );

    // 1. Live match -> closes with expected_pid: 982 and ZERO local OS PID reads.
    const okRes = await callClose({
      terminalId: "hc:lacc/t5",
      paneId: "hc:lacc/t5",
      archiveChat: false,
      expected: remoteShellExpected,
    });
    expect(okRes).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(closeCalls).toEqual([{ pane_id: "hc:lacc/t5", expected_pid: 982 }]);
    expect(readIds).toEqual([]);

    // 2. Unverified foreground -> prompts unverified; confirmUnverified: true proceeds without expected_pid.
    liveFgUnknown = true;
    liveFgPid = null;
    const unverifiedRes = await callClose({
      terminalId: "hc:lacc/t5",
      paneId: "hc:lacc/t5",
      archiveChat: false,
      expected: remoteShellExpected,
    });
    expect(unverifiedRes).toMatchObject({ closed: false, status: "unverified" });
    expect(closeCalls).toHaveLength(1);

    const forcedRes = await callClose({
      terminalId: "hc:lacc/t5",
      paneId: "hc:lacc/t5",
      archiveChat: false,
      expected: remoteShellExpected,
      confirmUnverified: true,
    });
    expect(forcedRes).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(closeCalls).toHaveLength(2);
    expect(closeCalls[1]).toEqual({ pane_id: "hc:lacc/t5" });
    expect(readIds).toEqual([]);
  });
});
