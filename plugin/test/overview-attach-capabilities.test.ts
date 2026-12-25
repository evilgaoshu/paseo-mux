import { describe, expect, it, vi } from "vitest";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { BackendCapabilities, BackendRequestFn } from "../server/backend/pane-backend.js";
import type { PaneBackendClient } from "../server/backend/composite.js";
import { registerManagementRpcs, type ManagementDeps } from "../server/rpc.js";
import { muxOverviewRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc } from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";

function makeCaps(terminalAttach: boolean): BackendCapabilities {
  return {
    closePane: true,
    processIdentity: { local: true, remote: false },
    guardedWrite: "best-effort",
    terminalAttach,
    ansiScreenRead: true,
    nativeInterrupt: false,
    liveSessionRef: false,
  };
}

const emptyPaseo = {
  agents: {
    list: async () => ({
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
    }),
  },
};

function createRpcHarness(deps: ManagementDeps) {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const stop = registerManagementRpcs(
    {
      handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      }) as never,
    },
    {
      paseoUsageGuard: async () => ({ configPath: "/tmp/paseo/config.json", usageEnabled: false, safe: true, warning: null }),
      ...deps,
    },
  );
  return {
    stop,
    call: async <TOut>(
      rpc: { name: string; output: { parse(v: unknown): TOut } },
      input: unknown,
    ): Promise<TOut> => rpc.output.parse(await handlers.get(rpc.name)!(input, { paseo: emptyPaseo })),
  };
}

function makeCompositeSlotClient(options: {
  backend: "herdr-core" | "rex" | "tmux";
  capabilities: (paneId?: string) => BackendCapabilities;
  workspaces: unknown[];
  tabs: unknown[];
  panes: unknown[];
}): PaneBackendClient {
  const request: BackendRequestFn = mockBackendRequest(async (method) => {
    if (method === "workspace.list") return { type: "workspace_list", workspaces: options.workspaces };
    if (method === "tab.list") return { type: "tab_list", tabs: options.tabs };
    if (method === "pane.list") return { type: "pane_list", panes: options.panes };
    if (method === "agent.list") return { type: "agent_list", agents: [] };
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: { pane_id: "p", foreground_processes: [{ pid: 100, name: "zsh" }] },
      };
    }
    return {};
  });
  return {
    capabilities: options.capabilities,
    ping: async () => ({
      type: "pong",
      version: "1.0.0",
      protocol: 1,
      capabilities: { backend: options.backend },
    }),
    integrationList: async () => ({ type: "integration_list", integrations: [] }),
    subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    request,
  };
}

describe("mux.overview attach capability gating (#359)", () => {
  it("omits attach when composite backends declare terminalAttach: false regardless of backend prefix", async () => {
    const findHerdrCore = vi.fn(async () => "/usr/local/bin/herdr-core");
    const findTmux = vi.fn(async () => "/usr/bin/tmux");
    const hcClient = makeCompositeSlotClient({
      backend: "herdr-core",
      capabilities: () => makeCaps(false),
      workspaces: [{ workspace_id: "hc:ws:1", number: 1, label: "hc", focused: true, agent_status: "idle" }],
      tabs: [{ tab_id: "hc:tab:1:1", workspace_id: "hc:ws:1", number: 1, label: "t1", focused: true, agent_status: "idle" }],
      panes: [{ pane_id: "hc:t1", terminal_id: "hc:t1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1:1", focused: true, cwd: "/repo", agent_status: "idle", revision: 1 }],
    });
    const tmuxClient = makeCompositeSlotClient({
      backend: "tmux",
      capabilities: () => makeCaps(false),
      workspaces: [{ workspace_id: "tmux:ws:$0", number: 2, label: "tmux", focused: false, agent_status: "idle" }],
      tabs: [{ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 1, label: "t0", focused: false, agent_status: "idle" }],
      panes: [{ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: false, cwd: "/repo", agent_status: "idle", revision: 1 }],
    });
    const rexClient = makeCompositeSlotClient({
      backend: "rex",
      capabilities: () => makeCaps(false),
      workspaces: [{ workspace_id: "rex:session:s1", number: 3, label: "rex", focused: false, agent_status: "idle" }],
      tabs: [{ tab_id: "rex:window:w1", workspace_id: "rex:session:s1", number: 1, label: "w1", focused: false, agent_status: "idle" }],
      panes: [{ pane_id: "rex:block:b1", terminal_id: "rex:block:b1", workspace_id: "rex:session:s1", tab_id: "rex:window:w1", focused: false, cwd: "/repo", agent_status: "idle", revision: 1 }],
    });

    const { call, stop } = createRpcHarness({
      readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
      harnesses: [piAdapter],
      herdrCoreClient: hcClient,
      tmuxClient,
      rexClient,
      findHerdrCore,
      findTmux,
      findRex: async () => "/usr/local/bin/rex",
    });

    try {
      const overview = await call(muxOverviewRpc, { noAutoStart: true });
      const rows = new Map(
        overview.workspaces.flatMap((ws) => ws.tabs.flatMap((tab) => tab.agents.map((a) => [a.terminalId, a]))),
      );
      expect(rows.get("hc:t1")?.attach).toBeNull();
      expect(rows.get("tmux:%1")?.attach).toBeNull();
      expect(rows.get("rex:block:b1")?.attach).toBeNull();
      // Copyable shell command stays populated even when interactive terminalAttach is false.
      expect(rows.get("rex:block:b1")?.attachCommand).toBe("/usr/local/bin/rex --autostart=false block focus block:b1");
      // No binary lookup is performed for backends whose panes all declare terminalAttach: false.
      expect(findHerdrCore).not.toHaveBeenCalled();
      expect(findTmux).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("gates attach per pane via capabilities(paneId).terminalAttach and coalesces binary lookups", async () => {
    const seenPaneIds: Array<string | undefined> = [];
    const findTmux = vi.fn(async () => "/usr/bin/tmux");
    const findHerdrCore = vi.fn(async () => "/usr/local/bin/herdr-core");

    const { call, stop } = createRpcHarness({
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [piAdapter],
      findTmux,
      findHerdrCore,
      backend: {
        connect: async () => ({ version: "fake 1.0" }),
        capabilities: (paneId?: string) => {
          seenPaneIds.push(paneId);
          return makeCaps(paneId === "pane-allow-tmux-1" || paneId === "pane-allow-tmux-2" || paneId === "pane-allow-hc" || paneId === "pane-allow-custom" || paneId === "pane-allow-rex");
        },
        request: mockBackendRequest(async (method) => {
          if (method === "workspace.list") {
            return {
              type: "workspace_list",
              workspaces: [
                { workspace_id: "tmux:ws:$0", number: 1, label: "w1", focused: true, agent_status: "idle" },
              ],
            };
          }
          if (method === "tab.list") {
            return {
              type: "tab_list",
              tabs: [
                { tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 1, label: "t1", focused: true, agent_status: "idle" },
              ],
            };
          }
          if (method === "pane.list") {
            return {
              type: "pane_list",
              panes: [
                { pane_id: "pane-allow-tmux-1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, cwd: "/a", agent_status: "idle", revision: 1 },
                { pane_id: "pane-allow-tmux-2", terminal_id: "tmux:%2", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: false, cwd: "/a", agent_status: "idle", revision: 1 },
                { pane_id: "pane-deny-tmux", terminal_id: "tmux:%3", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: false, cwd: "/a", agent_status: "idle", revision: 1 },
                { pane_id: "pane-allow-hc", terminal_id: "hc:t1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: false, cwd: "/a", agent_status: "idle", revision: 1 },
                { pane_id: "pane-deny-hc", terminal_id: "hc:t2", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: false, cwd: "/a", agent_status: "idle", revision: 1 },
                { pane_id: "pane-allow-rex", terminal_id: "rex:block:b1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: false, cwd: "/a", agent_status: "idle", revision: 1 },
                { pane_id: "pane-allow-custom", terminal_id: "custom:p1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: false, cwd: "/a", agent_status: "idle", revision: 1 },
              ],
            };
          }
          if (method === "agent.list") return { type: "agent_list", agents: [] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: { pane_id: "p", foreground_processes: [{ pid: 100, name: "zsh" }] },
            };
          }
          return {};
        }),
      },
    });

    try {
      const overview = await call(muxOverviewRpc, { noAutoStart: true });
      const rows = new Map(overview.workspaces[0]!.tabs[0]!.agents.map((a) => [a.paneId, a]));

      expect(rows.get("pane-allow-tmux-1")?.attach).toEqual({
        command: "/usr/bin/tmux",
        args: ["-u", "attach-session", "-t", "$0", ";", "select-pane", "-t", "%1"],
      });
      expect(rows.get("pane-allow-tmux-2")?.attach).toEqual({
        command: "/usr/bin/tmux",
        args: ["-u", "attach-session", "-t", "$0", ";", "select-pane", "-t", "%2"],
      });
      expect(rows.get("pane-deny-tmux")?.attach).toBeNull();
      expect(rows.get("pane-allow-hc")?.attach).toEqual({
        command: "/usr/local/bin/herdr-core",
        args: ["attach", "t1"],
      });
      expect(rows.get("pane-deny-hc")?.attach).toBeNull();
      // Rex and unknown backend prefixes have no interactive CLI attach command even if terminalAttach is true.
      expect(rows.get("pane-allow-rex")?.attach).toBeNull();
      expect(rows.get("pane-allow-custom")?.attach).toBeNull();

      // capabilities() was queried with pane_id, and binary lookups were coalesced to once per snapshot.
      expect(seenPaneIds).toContain("pane-allow-tmux-1");
      expect(seenPaneIds).toContain("pane-deny-tmux");
      expect(seenPaneIds).toContain("pane-allow-hc");
      expect(seenPaneIds).toContain("pane-deny-hc");
      expect(findTmux).toHaveBeenCalledTimes(1);
      expect(findHerdrCore).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("handles throwing tmuxAttachArgs without failing the overview snapshot", async () => {
    const { call, stop } = createRpcHarness({
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [piAdapter],
      findTmux: async () => "/usr/bin/tmux",
      tmuxAttachArgs: () => {
        throw new Error("bad tmux id");
      },
      backend: {
        connect: async () => ({ version: "fake 1.0" }),
        capabilities: () => makeCaps(true),
        request: mockBackendRequest(async (method) => {
          if (method === "workspace.list") {
            return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:ws:$0", number: 1, label: "w", focused: true, agent_status: "idle" }] };
          }
          if (method === "tab.list") {
            return { type: "tab_list", tabs: [{ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 1, label: "t", focused: true, agent_status: "idle" }] };
          }
          if (method === "pane.list") {
            return { type: "pane_list", panes: [{ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, cwd: "/a", agent_status: "idle", revision: 1 }] };
          }
          if (method === "agent.list") return { type: "agent_list", agents: [] };
          if (method === "pane.process_info") {
            return { type: "pane_process_info", process_info: { pane_id: "tmux:%1", foreground_processes: [{ pid: 100, name: "zsh" }] } };
          }
          return {};
        }),
      },
    });

    try {
      const overview = await call(muxOverviewRpc, { noAutoStart: true });
      const row = overview.workspaces[0]!.tabs[0]!.agents[0]!;
      expect(row.attach).toBeNull();
      expect(row.attachCommand).toBe("");
    } finally {
      stop();
    }
  });

  it("passes pane_id to capabilities() in mux.workspace.create and mux.pane.create", async () => {
    const queriedPaneIds: Array<string | undefined> = [];
    const { call, stop } = createRpcHarness({
      readSettings: async () => ({ piEnabled: true }),
      harnesses: [piAdapter],
      checkDirectory: async (p) => p,
      findTmux: async () => "/usr/bin/tmux",
      backend: {
        connect: async () => ({ version: "fake 1.0" }),
        capabilities: (paneId?: string) => {
          queriedPaneIds.push(paneId);
          return makeCaps(paneId === "pane-ws-allow");
        },
        request: mockBackendRequest(async (method) => {
          if (method === "workspace.create") {
            return {
              type: "workspace_created",
              workspace: { workspace_id: "tmux:ws:$1" },
              tab: { tab_id: "tmux:tab:@1" },
              root_pane: { pane_id: "pane-ws-allow", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$1", tab_id: "tmux:tab:@1" },
            };
          }
          if (method === "tab.create") {
            return {
              type: "tab_created",
              tab: { tab_id: "tmux:tab:@2", workspace_id: "tmux:ws:$1" },
              root_pane: { pane_id: "pane-tab-deny", terminal_id: "tmux:%2", workspace_id: "tmux:ws:$1", tab_id: "tmux:tab:@2", cwd: "/a" },
            };
          }
          return {};
        }),
      },
    });

    try {
      const ws = await call(muxWorkspaceCreateRpc, { cwd: "/a" });
      expect(ws.attach).toEqual({
        command: "/usr/bin/tmux",
        args: ["-u", "attach-session", "-t", "$1", ";", "select-pane", "-t", "%1"],
      });
      const pane = await call(muxPaneCreateRpc, { workspaceId: "tmux:ws:$1" });
      expect(pane.attach).toBeNull();
      expect(queriedPaneIds).toEqual(["pane-ws-allow", "pane-tab-deny"]);
    } finally {
      stop();
    }
  });
});
