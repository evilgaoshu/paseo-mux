import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { LaunchError, launchAgent } from "../server/launch.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const CWD = "/repo";
const PANE_ID = "hc:t2";
const TERMINAL_ID = "hc:t2";
const WORKSPACE_ID = "hc:ws:repo";
const TAB_ID = "hc:tab:repo:tb0123456789abcdef0123456789abcdef";
const AGENT_NAME = "paseo-occ001";
const LIVE_PID = process.pid;

const sessionConfig: ProviderSessionConfig = {
  cwd: CWD,
  env: { PASEO_AGENT_ID: "agent-occ-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgentInfo(overrides: Record<string, unknown> = {}) {
  return {
    terminal_id: TERMINAL_ID,
    name: AGENT_NAME,
    agent: "claude",
    title: "claude",
    terminal_title: "claude",
    terminal_title_stripped: "claude",
    display_agent: "claude",
    agent_status: "idle" as const,
    screen_detection_skipped: true,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: WORKSPACE_ID,
    tab_id: TAB_ID,
    pane_id: PANE_ID,
    focused: false,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: CWD,
    foreground_cwd: CWD,
    revision: 1,
    ...overrides,
  };
}

function makeEnvProcessInfo(paneId = PANE_ID) {
  return {
    pane_id: paneId,
    shell_pid: 400,
    foreground_process_group_id: LIVE_PID,
    tty: "/dev/ttys012",
    foreground_processes: [
      { pid: LIVE_PID, ppid: 400, pgid: LIVE_PID, name: "env", argv: ["/usr/bin/env", "node", "/tmp/bin/claude"] },
    ],
  };
}

function makeClaudeProcessInfo(paneId = PANE_ID) {
  return {
    pane_id: paneId,
    shell_pid: 400,
    foreground_process_group_id: LIVE_PID,
    tty: "/dev/ttys012",
    foreground_processes: [
      { pid: LIVE_PID, ppid: 400, pgid: LIVE_PID, name: "node", argv: ["node", "/tmp/bin/claude"] },
    ],
  };
}

async function expectLaunchError(promise: Promise<unknown>): Promise<LaunchError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LaunchError);
    return error as LaunchError;
  }
  throw new Error("Expected launchAgent to throw LaunchError");
}

describe("launchAgent live occupant readiness gate (#436)", () => {
  it("Test A: waits past stale env/wrapper foreground until claudeAdapter.isOccupant is true so validateOnOpen stays active", async () => {
    let clock = 1_000;
    let pollTick = 0;
    let processInfoCalls = 0;
    let currentProcessInfo = makeEnvProcessInfo();
    const liveAgent = makeAgentInfo();

    const request = mockBackendRequest(async (method) => {
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "workspace.create") {
        return {
          type: "workspace_created",
          workspace: { workspace_id: WORKSPACE_ID },
          tab: { tab_id: TAB_ID },
          root_pane: {
            pane_id: PANE_ID,
            terminal_id: TERMINAL_ID,
            workspace_id: WORKSPACE_ID,
            tab_id: TAB_ID,
            cwd: CWD,
            foreground_cwd: CWD,
          },
        };
      }
      if (method === "agent.start") return { type: "agent_started", agent: makeAgentInfo({ launch_pending: true, interactive_ready: false }) };
      if (method === "agent.get") return { type: "agent_info", agent: liveAgent };
      if (method === "pane.process_info") {
        processInfoCalls += 1;
        return { type: "pane_process_info", process_info: currentProcessInfo };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const launched = await launchAgent(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          pollTick += 1;
          if (pollTick >= 2) currentProcessInfo = makeClaudeProcessInfo();
        },
        makeName: () => AGENT_NAME,
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
      },
      claudeAdapter,
      sessionConfig,
      new AbortController().signal,
    );

    expect(launched).toMatchObject({ agentName: AGENT_NAME, paneId: PANE_ID, terminalId: TERMINAL_ID });
    expect(pollTick).toBe(2);
    expect(processInfoCalls).toBe(3);

    // Opening MuxHarnessSession immediately after launchAgent runs SessionValidator.validateOnOpen()
    // against the exact same live process_info state and must stay active (never freeze as occupant_replaced).
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-occ-a", bindingOf(liveAgent, claudeAdapter), {
      adapter: claudeAdapter,
      listAgents: async () => [liveAgent],
      request,
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
      readProcessInstanceId: async (pid) => `${pid}@test-start`,
    });

    try {
      await session.open(sessionConfig, "skip", "open-a");
      expect(session.state.outcome).toBe("active");
      expect(session.state.connected).toBe(true);
      const freezeNotices = events.filter(
        (ev) => ev.type === "timeline.item" && ev.item.type === "notification" && /replaced/i.test(ev.item.message),
      );
      expect(freezeNotices).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it("Test B: keeps polling when agent_status is blocked (allowBlocked) while pane.process_info still reports env", async () => {
    let clock = 1_000;
    let pollTick = 0;
    let processInfoCalls = 0;
    const blockedAgent = makeAgentInfo({ agent_status: "blocked", interactive_ready: false });

    const request = mockBackendRequest(async (method) => {
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "workspace.create") {
        return {
          type: "workspace_created",
          workspace: { workspace_id: WORKSPACE_ID },
          tab: { tab_id: TAB_ID },
          root_pane: {
            pane_id: PANE_ID,
            terminal_id: TERMINAL_ID,
            workspace_id: WORKSPACE_ID,
            tab_id: TAB_ID,
            cwd: CWD,
            foreground_cwd: CWD,
          },
        };
      }
      if (method === "agent.start") return { type: "agent_started", agent: makeAgentInfo({ launch_pending: true, interactive_ready: false }) };
      if (method === "agent.get") return { type: "agent_info", agent: blockedAgent };
      if (method === "pane.process_info") {
        processInfoCalls += 1;
        return {
          type: "pane_process_info",
          process_info: pollTick < 2 ? makeEnvProcessInfo() : makeClaudeProcessInfo(),
        };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const launched = await launchAgent(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          pollTick += 1;
        },
        makeName: () => AGENT_NAME,
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
      },
      claudeAdapter,
      sessionConfig,
      new AbortController().signal,
    );

    expect(launched).toMatchObject({ agentName: AGENT_NAME, paneId: PANE_ID });
    expect(pollTick).toBe(2);
    expect(processInfoCalls).toBe(3);
  });

  it("Test C1: retries on foreground_unknown, transient pane.process_info BackendError, pane_id mismatch, null pgid, and malformed reply", async () => {
    let clock = 1_000;
    let attempt = 0;

    const request = mockBackendRequest(async (method) => {
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "workspace.create") {
        return {
          type: "workspace_created",
          workspace: { workspace_id: WORKSPACE_ID },
          tab: { tab_id: TAB_ID },
          root_pane: {
            pane_id: PANE_ID,
            terminal_id: TERMINAL_ID,
            workspace_id: WORKSPACE_ID,
            tab_id: TAB_ID,
            cwd: CWD,
            foreground_cwd: CWD,
          },
        };
      }
      if (method === "agent.start") return { type: "agent_started", agent: makeAgentInfo({ launch_pending: true, interactive_ready: false }) };
      if (method === "agent.get") return { type: "agent_info", agent: makeAgentInfo() };
      if (method === "pane.process_info") {
        attempt += 1;
        if (attempt === 1) {
          return {
            type: "pane_process_info",
            process_info: { ...makeClaudeProcessInfo(), foreground_unknown: true },
          };
        }
        if (attempt === 2) {
          throw new BackendError("backend_busy", "transient process_info error");
        }
        if (attempt === 3) {
          return {
            type: "pane_process_info",
            process_info: makeClaudeProcessInfo("hc:other-pane"),
          };
        }
        if (attempt === 4) {
          return {
            type: "pane_process_info",
            process_info: { ...makeClaudeProcessInfo(), foreground_process_group_id: null },
          };
        }
        if (attempt === 5) {
          return { type: "pane_process_info", process_info: "malformed" };
        }
        return { type: "pane_process_info", process_info: makeClaudeProcessInfo() };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const launched = await launchAgent(
      {
        request,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        makeName: () => AGENT_NAME,
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
      },
      claudeAdapter,
      sessionConfig,
      new AbortController().signal,
    );

    expect(launched).toMatchObject({ agentName: AGENT_NAME, paneId: PANE_ID });
    expect(attempt).toBe(6);
  });

  it("Test C2: times out cleanly when pane.process_info never matches adapter.isOccupant before deadline", async () => {
    let clock = 1_000;
    let processInfoCalls = 0;

    const request = mockBackendRequest(async (method) => {
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "workspace.create") {
        return {
          type: "workspace_created",
          workspace: { workspace_id: WORKSPACE_ID },
          tab: { tab_id: TAB_ID },
          root_pane: {
            pane_id: PANE_ID,
            terminal_id: TERMINAL_ID,
            workspace_id: WORKSPACE_ID,
            tab_id: TAB_ID,
            cwd: CWD,
            foreground_cwd: CWD,
          },
        };
      }
      if (method === "agent.start") return { type: "agent_started", agent: makeAgentInfo({ launch_pending: true, interactive_ready: false }) };
      if (method === "agent.get") return { type: "agent_info", agent: makeAgentInfo() };
      if (method === "pane.process_info") {
        processInfoCalls += 1;
        return { type: "pane_process_info", process_info: makeEnvProcessInfo() };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const error = await expectLaunchError(
      launchAgent(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          makeName: () => AGENT_NAME,
          checkDirectory: async () => undefined,
          realpath: async (p) => p,
        },
        claudeAdapter,
        sessionConfig,
        new AbortController().signal,
      ),
    );

    expect(error.code).toBe("timeout");
    expect(processInfoCalls).toBeGreaterThan(10);
  });

  it("Test C3: fails with unreachable after UNREACHABLE_MS when transport drops starting at pane.process_info", async () => {
    let clock = 1_000;
    let transportDown = false;

    const request = mockBackendRequest(async (method) => {
      if (transportDown) throw new Error("socket closed");
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "workspace.create") {
        return {
          type: "workspace_created",
          workspace: { workspace_id: WORKSPACE_ID },
          tab: { tab_id: TAB_ID },
          root_pane: {
            pane_id: PANE_ID,
            terminal_id: TERMINAL_ID,
            workspace_id: WORKSPACE_ID,
            tab_id: TAB_ID,
            cwd: CWD,
            foreground_cwd: CWD,
          },
        };
      }
      if (method === "agent.start") return { type: "agent_started", agent: makeAgentInfo({ launch_pending: true, interactive_ready: false }) };
      if (method === "agent.get") return { type: "agent_info", agent: makeAgentInfo() };
      if (method === "pane.process_info") {
        transportDown = true;
        throw new Error("socket closed");
      }
      throw new Error(`unexpected method ${method}`);
    });

    const error = await expectLaunchError(
      launchAgent(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          makeName: () => AGENT_NAME,
          checkDirectory: async () => undefined,
          realpath: async (p) => p,
        },
        claudeAdapter,
        sessionConfig,
        new AbortController().signal,
      ),
    );

    expect(error.code).toBe("unreachable");
    expect(clock - 1_000).toBeLessThan(10_000);
  });

  it("Test D: gates the byPane orphan-recovery path on occupantReady for both ready and blocked agents", async () => {
    for (const mode of ["ready", "blocked"] as const) {
      let clock = 1_000;
      let pollTick = 0;
      let renamed = false;
      let renameCalls = 0;
      let processInfoCalls = 0;

      const request = mockBackendRequest(async (method, params) => {
        if (method === "pane.list") return { type: "pane_list", panes: [] };
        if (method === "workspace.create") {
          return {
            type: "workspace_created",
            workspace: { workspace_id: WORKSPACE_ID },
            tab: { tab_id: TAB_ID },
            root_pane: {
              pane_id: PANE_ID,
              terminal_id: TERMINAL_ID,
              workspace_id: WORKSPACE_ID,
              tab_id: TAB_ID,
              cwd: CWD,
              foreground_cwd: CWD,
            },
          };
        }
        if (method === "agent.start") {
          // Simulate lost start reply so `registered` starts false and byPane adopts the unnamed agent.
          throw new Error("reply lost");
        }
        if (method === "agent.get") {
          const target = String(params?.target ?? "");
          if (target === AGENT_NAME && !renamed) {
            throw new BackendError("agent_not_found", "not named yet");
          }
          return {
            type: "agent_info",
            agent: makeAgentInfo({
              name: renamed ? AGENT_NAME : null,
              agent_status: mode === "blocked" ? "blocked" : "idle",
              interactive_ready: mode === "ready",
            }),
          };
        }
        if (method === "agent.rename") {
          renamed = true;
          renameCalls += 1;
          return { type: "agent_info" };
        }
        if (method === "pane.process_info") {
          processInfoCalls += 1;
          return {
            type: "pane_process_info",
            process_info: pollTick < 2 ? makeEnvProcessInfo() : makeClaudeProcessInfo(),
          };
        }
        throw new Error(`unexpected method ${method}`);
      });

      const launched = await launchAgent(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
            pollTick += 1;
          },
          makeName: () => AGENT_NAME,
          checkDirectory: async () => undefined,
          realpath: async (p) => p,
        },
        claudeAdapter,
        sessionConfig,
        new AbortController().signal,
      );

      expect(launched).toMatchObject({ agentName: AGENT_NAME, paneId: PANE_ID });
      expect(renamed).toBe(true);
      expect(renameCalls).toBe(1);
      expect(pollTick).toBe(2);
      expect(processInfoCalls).toBe(3);
    }
  });
});
