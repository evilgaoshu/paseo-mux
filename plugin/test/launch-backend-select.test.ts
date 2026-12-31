import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderEventSchema,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { createCompositeBackend, type PaneBackendClient } from "../server/backend/composite.js";
import { BackendError, type BackendSubscription } from "../server/backend/types.js";
import { LaunchError, launchAgent, type LaunchDeps } from "../server/launch.js";
import { createMuxProvider } from "../server/provider.js";
import { registerManagementRpcs } from "../server/rpc.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { MUX_BACKEND_OPTION, MUX_BIND_OPTION, MUX_ORIGIN_OPTION, MUX_WORKSPACE_OPTION } from "../shared/model.js";
import {
  availableLaunchBackends,
  muxOverviewRpc,
  muxWorkspaceCreateRpc,
  type BackendsHealth,
} from "../shared/rpc.js";
import { muxSettings, type BackendMode, type LaunchBackend } from "../shared/settings.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeConfig, FakeTranscript, FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";

const CWD = "/work/project";
const KIND = FAKE_HARNESS_ID;

const noopSub = (): BackendSubscription => ({
  [Symbol.asyncIterator]: async function* () {},
  close() {},
});

function makeConfig(over: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return {
    cwd: CWD,
    env: { PASEO_AGENT_ID: "agent-1" },
    mcpServers: {},
    settings: {},
    persist: false,
    ...over,
  };
}

interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
}

function makeMockBackend(options: {
  idPrefix: "hc" | "rex" | "tmux";
  version?: string;
  pingError?: Error;
  panes?: Array<{ pane_id: string; terminal_id: string; workspace_id: string; tab_id: string; cwd?: string | null }>;
  onRequest?: (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
}) {
  const calls: RecordedCall[] = [];
  let pingCount = 0;
  let seq = 0;
  const startedByName = new Map<string, { pane_id: string; terminal_id: string; workspace_id: string; tab_id: string; cwd: string }>();

  const client: PaneBackendClient = {
    async ping() {
      pingCount += 1;
      if (options.pingError) throw options.pingError;
      return { type: "pong", version: options.version ?? "1.0.0", protocol: 1 };
    },
    async integrationList() {
      return { type: "integration_list", integrations: [] };
    },
    subscribe: noopSub,
    request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params: { ...params } });
      if (options.onRequest) {
        const handled = await options.onRequest(method, params);
        if (handled !== undefined) return handled;
      }
      if (method === "ping") return client.ping();
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: (options.panes ?? []).map((p) => ({
            focused: false,
            agent_status: "idle",
            revision: 1,
            foreground_cwd: p.cwd ?? null,
            ...p,
          })),
        };
      }
      if (method === "workspace.list") {
        return { type: "workspace_list", workspaces: [] };
      }
      if (method === "tab.list") {
        return { type: "tab_list", tabs: [] };
      }
      if (method === "agent.list") {
        return {
          type: "agent_list",
          agents: [...startedByName.entries()].map(([name, info]) => ({
            terminal_id: info.terminal_id,
            pane_id: info.pane_id,
            workspace_id: info.workspace_id,
            tab_id: info.tab_id,
            name,
            agent: KIND,
            agent_status: "idle",
            focused: true,
            cwd: info.cwd,
            foreground_cwd: info.cwd,
            interactive_ready: true,
            launch_pending: false,
            agent_session: { source: `${options.idPrefix}:${KIND}`, agent: KIND, kind: "id", value: "fake-session-1" },
            state_change_seq: 1,
            completion_seq: null,
            revision: 1,
          })),
        };
      }
      if (method === "workspace.create") {
        seq += 1;
        const wsId = `${options.idPrefix}:ws:${seq}`;
        const tabId = `${options.idPrefix}:tab:${seq}`;
        const paneId = `${options.idPrefix}:p${seq}`;
        const cwd = typeof params.cwd === "string" ? params.cwd : CWD;
        return {
          type: "workspace_created",
          workspace: { workspace_id: wsId },
          tab: { tab_id: tabId },
          root_pane: { pane_id: paneId, terminal_id: paneId, workspace_id: wsId, tab_id: tabId, cwd, foreground_cwd: cwd },
        };
      }
      if (method === "tab.create") {
        seq += 1;
        const wsId = String(params.workspace_id);
        const tabId = `${options.idPrefix}:tab:new-${seq}`;
        const paneId = `${options.idPrefix}:p-tab-${seq}`;
        const cwd = typeof params.cwd === "string" ? params.cwd : CWD;
        return {
          type: "tab_created",
          tab: { tab_id: tabId, workspace_id: wsId },
          root_pane: { pane_id: paneId, terminal_id: paneId, workspace_id: wsId, tab_id: tabId, cwd, foreground_cwd: cwd },
        };
      }
      if (method === "agent.start") {
        const name = String(params.name);
        const paneId = String(params.pane_id);
        const info = {
          pane_id: paneId,
          terminal_id: paneId,
          workspace_id: `${options.idPrefix}:ws:1`,
          tab_id: `${options.idPrefix}:tab:1`,
          cwd: CWD,
        };
        startedByName.set(name, info);
        return {
          type: "agent_started",
          agent: {
            terminal_id: paneId,
            pane_id: paneId,
            workspace_id: info.workspace_id,
            tab_id: info.tab_id,
            name,
            agent: KIND,
            agent_status: "idle",
            focused: true,
            cwd: CWD,
            interactive_ready: true,
            launch_pending: false,
            agent_session: { source: `${options.idPrefix}:${KIND}`, agent: KIND, kind: "id", value: "fake-session-1" },
            state_change_seq: 1,
            completion_seq: null,
            revision: 1,
          },
          argv: [],
        };
      }
      if (method === "agent.get") {
        const target = String(params.target);
        const info = startedByName.get(target);
        if (!info) throw new BackendError("agent_not_found", `not found on ${options.idPrefix}: ${target}`);
        return {
          type: "agent_info",
          agent: {
            terminal_id: info.terminal_id,
            pane_id: info.pane_id,
            workspace_id: info.workspace_id,
            tab_id: info.tab_id,
            name: target,
            agent: KIND,
            agent_status: "idle",
            focused: true,
            cwd: info.cwd,
            interactive_ready: true,
            launch_pending: false,
            agent_session: { source: `${options.idPrefix}:${KIND}`, agent: KIND, kind: "id", value: "fake-session-1" },
            state_change_seq: 1,
            completion_seq: null,
            revision: 1,
          },
        };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: String(params.pane_id),
            shell_pid: 100,
            foreground_process_group_id: 200,
            tty: `/dev/pts/${options.idPrefix}`,
            foreground_processes: [{ pid: 200, name: KIND }],
          },
        };
      }
      if (method === "pane.process_identity") {
        return {
          type: "pane_process_identity",
          pane_id: String(params.pane_id),
          remote: false,
          host: null,
          pid: 200,
          instanceId: `${options.idPrefix}-200`,
          tty: `/dev/pts/${options.idPrefix}`,
        };
      }
      throw new Error(`unexpected ${options.idPrefix} method: ${method}`);
    }),
  };

  return {
    client,
    calls,
    get pingCount() {
      return pingCount;
    },
  };
}

describe("Issue #163 shared settings & availableLaunchBackends", () => {
  it("defaults defaultLaunchBackend to auto and accepts valid backend values", () => {
    expect(muxSettings.schema.parse({}).defaultLaunchBackend).toBe("auto");
    expect(muxSettings.schema.parse({ defaultLaunchBackend: "herdr-core" }).defaultLaunchBackend).toBe("herdr-core");
    expect(muxSettings.schema.parse({ defaultLaunchBackend: "rex" }).defaultLaunchBackend).toBe("rex");
    expect(muxSettings.schema.parse({ defaultLaunchBackend: "tmux" }).defaultLaunchBackend).toBe("tmux");
    expect(muxSettings.schema.safeParse({ defaultLaunchBackend: "screen" }).success).toBe(false);
  });

  it("availableLaunchBackends returns only enabled+available backends in canonical priority order", () => {
    const allHealthy: BackendsHealth = {
      mode: "auto",
      herdrCore: { enabled: true, available: true, version: "0.1.0", terminals: 0, error: null },
      rex: { enabled: true, available: true, version: "0.2.0", sessions: 0, error: null },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 0, error: null },
    };
    expect(availableLaunchBackends(allHealthy)).toEqual(["herdr-core", "rex", "tmux"]);

    const mixed: BackendsHealth = {
      mode: "auto",
      herdrCore: { enabled: true, available: false, version: null, terminals: 0, error: "no socket" },
      rex: { enabled: false, available: true, version: "0.2.0", sessions: 0, error: null },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 0, error: null },
    };
    expect(availableLaunchBackends(mixed)).toEqual(["tmux"]);
    expect(availableLaunchBackends(undefined)).toEqual([]);
  });
});

describe("Issue #163 CompositeBackendClient targeted routing", () => {
  it("routes workspace.create strictly to the requested backend, strips backend param, and never silently falls back", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const rex = makeMockBackend({ idPrefix: "rex" });
    let failTmux = false;
    const tmux = makeMockBackend({
      idPrefix: "tmux",
      onRequest: (method) => {
        if (method === "workspace.create" && failTmux) throw new Error("tmux server failed");
        return undefined;
      },
    });
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: hc.client,
      rex: rex.client,
      tmux: tmux.client,
    });

    // Explicit tmux succeeds without touching herdr-core or rex, and strips `backend` before forwarding.
    const created = await composite.request("workspace.create", { cwd: CWD, label: "proj", focus: false, backend: "tmux" });
    expect(created.workspace.workspace_id).toBe("tmux:ws:1");
    expect(hc.calls).toEqual([]);
    expect(rex.calls).toEqual([]);
    expect(tmux.calls).toEqual([{ method: "workspace.create", params: { cwd: CWD, label: "proj", focus: false } }]);

    // Explicit tmux failure rejects directly — NEVER falls back to herdr-core or rex.
    failTmux = true;
    await expect(
      composite.request("workspace.create", { cwd: CWD, label: "proj", focus: false, backend: "tmux" }),
    ).rejects.toThrow("tmux server failed");
    expect(hc.calls).toEqual([]);
    expect(rex.calls).toEqual([]);
  });

  it("rejects explicit backend disabled under single-backend backendMode without fallback", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmux = makeMockBackend({ idPrefix: "tmux" });
    const composite = createCompositeBackend({
      mode: "herdr-core",
      herdrCore: hc.client,
      tmux: tmux.client,
    });

    await expect(
      composite.request("workspace.create", { cwd: CWD, backend: "tmux" }),
    ).rejects.toThrow(/tmux backend is disabled under backendMode="herdr-core"/);
    expect(hc.calls).toEqual([]);
  });

  it("routes pane.list strictly to the requested backend without querying other backends or falling back", async () => {
    const hc = makeMockBackend({
      idPrefix: "hc",
      panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1", cwd: CWD }],
    });
    const tmux = makeMockBackend({
      idPrefix: "tmux",
      onRequest: (method) => {
        if (method === "pane.list") throw new Error("tmux binary missing");
        return undefined;
      },
    });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });

    await expect(composite.request("pane.list", { backend: "tmux" })).rejects.toThrow("tmux binary missing");
    expect(hc.calls).toEqual([]);
  });

  it("prefers attachable backends for auto workspace.create (herdr-core -> tmux -> rex) when backend is omitted", async () => {
    const hc = makeMockBackend({
      idPrefix: "hc",
      onRequest: (method) => {
        if (method === "workspace.create") throw new Error("hc down");
        return undefined;
      },
    });
    const rex = makeMockBackend({ idPrefix: "rex" });
    let failTmux = false;
    const tmux = makeMockBackend({
      idPrefix: "tmux",
      onRequest: (method) => {
        if (method === "workspace.create" && failTmux) throw new Error("tmux down");
        return undefined;
      },
    });
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: hc.client,
      rex: rex.client,
      tmux: tmux.client,
    });

    // herdr-core fails -> prefers attachable tmux before unattachable rex
    const created = await composite.request("workspace.create", { cwd: CWD, label: "proj", focus: false });
    expect(created.workspace.workspace_id).toBe("tmux:ws:1");
    expect(hc.calls.map((c) => c.method)).toEqual(["workspace.create"]);
    expect(tmux.calls.map((c) => c.method)).toEqual(["workspace.create"]);
    expect(rex.calls).toEqual([]);

    // When both attachable backends (herdr-core and tmux) fail -> falls back to rex
    failTmux = true;
    const rexFallback = await composite.request("workspace.create", { cwd: CWD, label: "proj", focus: false });
    expect(rexFallback.workspace.workspace_id).toBe("rex:ws:1");
    expect(rex.calls.map((c) => c.method)).toEqual(["workspace.create"]);
  });
});

describe("Issue #163 launchAgent workspaceId passthrough, explicit backend & defaultLaunchBackend", () => {
  const adapter: HarnessAdapter = { ...makeFakeAdapter(), launch: { kind: KIND, args: () => [] } };
  const baseLaunchDeps = (composite: PaneBackendClient, over: Partial<LaunchDeps> = {}): LaunchDeps => ({
    request: (method, params, opts) => composite.request(method, params, opts),
    checkDirectory: async () => {},
    makeName: () => "paseo-112233",
    sleep: async () => {},
    ...over,
  });

  it("explicit muxWorkspaceId routes directly to tab.create on that workspace's backend without pane.list cwd lookup", async () => {
    const hc = makeMockBackend({
      idPrefix: "hc",
      panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1", cwd: CWD }],
    });
    const tmux = makeMockBackend({ idPrefix: "tmux" });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });

    const launched = await launchAgent(
      baseLaunchDeps(composite),
      adapter,
      makeConfig({ providerOptions: { [MUX_WORKSPACE_OPTION]: "tmux:ws:$7" } }),
      new AbortController().signal,
    );

    expect(launched.workspaceId).toBe("tmux:ws:$7");
    expect(launched.createdWorkspace).toBe(false);
    expect(launched.paneId).toMatch(/^tmux:/);
    // Never reverse-looked up by cwd via pane.list, and never called workspace.create or touched herdr-core (except agent.get lookup order if needed).
    expect(hc.calls.some((c) => c.method === "pane.list" || c.method === "tab.create" || c.method === "workspace.create")).toBe(false);
    expect(tmux.calls.some((c) => c.method === "pane.list" || c.method === "workspace.create")).toBe(false);
    expect(tmux.calls.find((c) => c.method === "tab.create")?.params).toMatchObject({ workspace_id: "tmux:ws:$7", cwd: CWD });
  });

  it("explicit muxWorkspaceId fails cleanly without falling back when workspace or backend is unavailable", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmux = makeMockBackend({
      idPrefix: "tmux",
      onRequest: (method) => {
        if (method === "tab.create") throw new Error("can't find session: $99");
        return undefined;
      },
    });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });

    await expect(
      launchAgent(
        baseLaunchDeps(composite),
        adapter,
        makeConfig({ providerOptions: { [MUX_WORKSPACE_OPTION]: "tmux:ws:$99" } }),
        new AbortController().signal,
      ),
    ).rejects.toThrow(LaunchError);
    expect(hc.calls).toEqual([]);
    expect(tmux.calls.map((c) => c.method)).toEqual(["tab.create"]);
  });

  it("rejects remote muxWorkspaceId and conflicting muxWorkspaceId + muxBackend", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmux = makeMockBackend({ idPrefix: "tmux" });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });

    await expect(
      launchAgent(
        baseLaunchDeps(composite),
        adapter,
        makeConfig({ providerOptions: { [MUX_WORKSPACE_OPTION]: "hc:box/ws:1" } }),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/remote workspace/);

    await expect(
      launchAgent(
        baseLaunchDeps(composite),
        adapter,
        makeConfig({ providerOptions: { [MUX_WORKSPACE_OPTION]: "rex:user@box/session:s1" } }),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/remote workspace/);

    await expect(
      launchAgent(
        baseLaunchDeps(composite),
        adapter,
        makeConfig({ providerOptions: { [MUX_WORKSPACE_OPTION]: "tmux:ws:$1", [MUX_BACKEND_OPTION]: "herdr-core" } }),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/conflicts with requested backend/);
    expect(hc.calls).toEqual([]);
    expect(tmux.calls).toEqual([]);
  });

  it("explicit muxBackend ignores matching cwd panes on higher-priority backends and creates strictly on the requested backend", async () => {
    const hc = makeMockBackend({
      idPrefix: "hc",
      panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1", cwd: CWD }],
    });
    const tmux = makeMockBackend({ idPrefix: "tmux", panes: [] });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });

    const launched = await launchAgent(
      baseLaunchDeps(composite),
      adapter,
      makeConfig({ providerOptions: { [MUX_BACKEND_OPTION]: "tmux" } }),
      new AbortController().signal,
    );

    expect(launched.workspaceId).toMatch(/^tmux:ws:/);
    expect(launched.createdWorkspace).toBe(true);
    expect(hc.calls.some((c) => c.method === "pane.list" || c.method === "tab.create" || c.method === "workspace.create")).toBe(false);
    expect(tmux.calls.find((c) => c.method === "pane.list")?.params).toEqual({ fresh: true });
    expect(tmux.calls.some((c) => c.method === "workspace.create")).toBe(true);
  });

  it("explicit muxBackend reuses an existing cwd workspace on the SAME requested backend", async () => {
    const hc = makeMockBackend({
      idPrefix: "hc",
      panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1", cwd: CWD }],
    });
    const tmux = makeMockBackend({
      idPrefix: "tmux",
      panes: [{ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$5", tab_id: "tmux:tab:@1", cwd: CWD }],
    });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });

    const launched = await launchAgent(
      baseLaunchDeps(composite),
      adapter,
      makeConfig({ providerOptions: { [MUX_BACKEND_OPTION]: "tmux" } }),
      new AbortController().signal,
    );

    expect(launched.workspaceId).toBe("tmux:ws:$5");
    expect(launched.createdWorkspace).toBe(false);
    expect(hc.calls.some((c) => c.method === "pane.list" || c.method === "tab.create")).toBe(false);
  });

  it("defaultLaunchBackend applies when backendMode === auto, fails without fallback if unavailable, and is ignored under single-backend backendMode", async () => {
    const hc = makeMockBackend({
      idPrefix: "hc",
      panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1", cwd: CWD }],
    });
    let tmuxDown = false;
    const tmux = makeMockBackend({
      idPrefix: "tmux",
      onRequest: (method) => {
        if (tmuxDown && (method === "pane.list" || method === "workspace.create")) throw new Error("tmux unavailable");
        return undefined;
      },
    });
    const autoComposite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });

    // defaultLaunchBackend: "tmux" under backendMode: "auto" targets tmux
    const onTmux = await launchAgent(
      baseLaunchDeps(autoComposite, { backendMode: "auto", defaultLaunchBackend: "tmux" }),
      adapter,
      makeConfig(),
      new AbortController().signal,
    );
    expect(onTmux.workspaceId).toMatch(/^tmux:ws:/);

    // Explicit muxBackend: "auto" overrides defaultLaunchBackend: "tmux" for this single launch
    const overridden = await launchAgent(
      baseLaunchDeps(autoComposite, { backendMode: "auto", defaultLaunchBackend: "tmux" }),
      adapter,
      makeConfig({ providerOptions: { [MUX_BACKEND_OPTION]: "auto" } }),
      new AbortController().signal,
    );
    expect(overridden.workspaceId).toBe("hc:ws:1");

    // When tmux is down, defaultLaunchBackend: "tmux" fails cleanly without falling back to herdr-core
    tmuxDown = true;
    const hcCallsBefore = hc.calls.length;
    await expect(
      launchAgent(
        baseLaunchDeps(autoComposite, { backendMode: "auto", defaultLaunchBackend: "tmux" }),
        adapter,
        makeConfig(),
        new AbortController().signal,
      ),
    ).rejects.toThrow(/tmux unavailable/);
    expect(hc.calls.length).toBe(hcCallsBefore);

    // Under backendMode: "herdr-core", defaultLaunchBackend: "tmux" is ignored
    const hcOnlyComposite = createCompositeBackend({ mode: "herdr-core", herdrCore: hc.client, tmux: tmux.client });
    const onHc = await launchAgent(
      baseLaunchDeps(hcOnlyComposite, { backendMode: "herdr-core", defaultLaunchBackend: "tmux" }),
      adapter,
      makeConfig(),
      new AbortController().signal,
    );
    expect(onHc.workspaceId).toBe("hc:ws:1");
  });
});

describe("Issue #163 management RPCs (mux.workspace.create, mux.overview)", () => {
  const noChats = { agents: { list: async () => ({ agents: [] }) } };

  function setupRpc(options: {
    backendMode: BackendMode;
    defaultLaunchBackend?: LaunchBackend;
    hc: ReturnType<typeof makeMockBackend>;
    rex?: ReturnType<typeof makeMockBackend>;
    tmux: ReturnType<typeof makeMockBackend>;
  }) {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const server = {
      handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      },
    };
    const stop = registerManagementRpcs(server as never, {
      readSettings: async () => ({
        piEnabled: true,
        backendMode: options.backendMode,
        ...(options.defaultLaunchBackend ? { defaultLaunchBackend: options.defaultLaunchBackend } : {}),
      }),
      herdrCoreClient: options.hc.client,
      ...(options.rex ? { rexClient: options.rex.client } : {}),
      tmuxClient: options.tmux.client,
      harnesses: [makeFakeAdapter()],
      checkDirectory: async (p) => p,
      homedir: () => "/home/u",
    });
    return { handlers, stop };
  }

  it("routes mux.workspace.create by explicit backend and defaultLaunchBackend without silent fallback", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    let failTmux = false;
    const tmux = makeMockBackend({
      idPrefix: "tmux",
      onRequest: (method) => {
        if (method === "workspace.create" && failTmux) throw new Error("tmux create failed");
        return undefined;
      },
    });
    const { handlers, stop } = setupRpc({ backendMode: "auto", defaultLaunchBackend: "tmux", hc, tmux });
    try {
      // Omitted backend uses defaultLaunchBackend ("tmux")
      const defCreated = muxWorkspaceCreateRpc.output.parse(
        await handlers.get("mux.workspace.create")!({ cwd: CWD, label: "a" }, { paseo: noChats }),
      );
      expect(defCreated.workspaceId).toMatch(/^tmux:ws:/);
      expect(hc.calls.some((c) => c.method === "workspace.create")).toBe(false);

      // Explicit backend: "auto" overrides defaultLaunchBackend: "tmux" -> falls through to priority order (herdr-core)
      const autoCreated = muxWorkspaceCreateRpc.output.parse(
        await handlers.get("mux.workspace.create")!({ cwd: CWD, label: "b", backend: "auto" }, { paseo: noChats }),
      );
      expect(autoCreated.workspaceId).toMatch(/^hc:ws:/);

      // Explicit backend: "tmux" failure rejects without falling back to herdr-core
      failTmux = true;
      const hcCreatesBefore = hc.calls.filter((c) => c.method === "workspace.create").length;
      await expect(
        handlers.get("mux.workspace.create")!({ cwd: CWD, label: "c", backend: "tmux" }, { paseo: noChats }),
      ).rejects.toThrow("tmux create failed");
      expect(hc.calls.filter((c) => c.method === "workspace.create").length).toBe(hcCreatesBefore);
    } finally {
      stop();
    }
  });

  it("exposes defaultLaunchBackend in mux.overview and ignores it when backendMode !== auto", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmux = makeMockBackend({ idPrefix: "tmux" });
    const { handlers, stop } = setupRpc({ backendMode: "herdr-core", defaultLaunchBackend: "tmux", hc, tmux });
    try {
      const overview = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({ noAutoStart: true }, { paseo: noChats }));
      expect(overview.defaultLaunchBackend).toBe("tmux");

      // Under backendMode: "herdr-core", omitted backend ignores defaultLaunchBackend: "tmux" and creates on herdr-core
      const created = muxWorkspaceCreateRpc.output.parse(
        await handlers.get("mux.workspace.create")!({ cwd: CWD }, { paseo: noChats }),
      );
      expect(created.workspaceId).toMatch(/^hc:ws:/);
    } finally {
      stop();
    }
  });
});

describe("Issue #163 Paseo Composer listDraftControls, session.open & session.configure", () => {
  const connections: ProviderConnection[] = [];
  afterEach(async () => {
    for (const conn of connections.splice(0)) await conn.close();
  });

  async function connectProvider(options: {
    adapter?: HarnessAdapter;
    composite: ReturnType<typeof createCompositeBackend>;
    backendMode?: BackendMode;
    defaultLaunchBackend?: LaunchBackend;
    launch?: (config: ProviderSessionConfig, signal: AbortSignal) => Promise<import("../server/launch.js").LaunchResult>;
  }) {
    const adapter = options.adapter ?? {
      ...makeFakeAdapter(new FakeTranscript(), { config: new FakeConfig() }),
      launch: { kind: KIND, args: () => [] },
    };
    const provider = createMuxProvider(adapter, async () => "multi-backend", {
      createClient: async () => options.composite,
      ignoreDraftControlsProbe: true,
      readLaunchSettings: async () => ({
        backendMode: options.backendMode ?? options.composite.mode,
        defaultLaunchBackend: options.defaultLaunchBackend ?? "auto",
      }),
      ...(options.launch ? { launch: options.launch } : {}),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message", "session.configure"],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(ProviderEventSchema.parse(event)));
    return { connection, events };
  }

  it("emits muxBackend draft select control only when backendMode === auto and >= 2 backends are available, reusing 10s checkHealth cache", async () => {
    let clock = 1_000;
    const hc = makeMockBackend({ idPrefix: "hc" });
    const rex = makeMockBackend({ idPrefix: "rex" });
    const tmux = makeMockBackend({ idPrefix: "tmux", pingError: new Error("tmux not found") });
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: hc.client,
      rex: rex.client,
      tmux: tmux.client,
      healthCacheTtlMs: 10_000,
      now: () => clock,
    });

    const { connection, events } = await connectProvider({
      composite,
      backendMode: "auto",
      defaultLaunchBackend: "rex",
    });

    // Draft probe (no PASEO_AGENT_ID)
    await connection.send({
      type: "session.open",
      requestId: "probe-1",
      sessionId: "draft-1",
      config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === "probe-1")).toBe(true));

    const cfg = events.find((e) => e.type === "session.config" && e.sessionId === "draft-1");
    expect(cfg && cfg.type === "session.config" ? cfg.config.controls : undefined).toEqual([
      {
        type: "select",
        key: MUX_BACKEND_OPTION,
        label: "Backend",
        description: "Terminal backend for the new agent pane",
        defaultValue: "rex",
        choices: [
          { value: "auto", label: "Auto" },
          { value: "herdr-core", label: "herdr-core" },
          { value: "rex", label: "Rex (Experimental)" },
        ],
      },
    ]);
    expect(hc.pingCount).toBe(1);
    expect(rex.pingCount).toBe(1);
    expect(tmux.pingCount).toBe(1);

    // Second draft probe within 10s TTL reuses cached checkHealth() without re-probing backends
    clock += 5_000;
    await connection.send({
      type: "session.open",
      requestId: "probe-2",
      sessionId: "draft-2",
      config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === "probe-2")).toBe(true));
    expect(hc.pingCount).toBe(1);
    expect(rex.pingCount).toBe(1);
    expect(tmux.pingCount).toBe(1);

    // When defaultLaunchBackend is unavailable ("tmux"), control honestly includes it as default with (unavailable) label
    const { connection: conn2, events: events2 } = await connectProvider({
      composite,
      backendMode: "auto",
      defaultLaunchBackend: "tmux",
    });
    await conn2.send({
      type: "session.open",
      requestId: "probe-3",
      sessionId: "draft-3",
      config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await vi.waitFor(() => expect(events2.some((e) => e.type === "session.ready" && e.requestId === "probe-3")).toBe(true));
    const cfg3 = events2.find((e) => e.type === "session.config" && e.sessionId === "draft-3");
    expect(cfg3 && cfg3.type === "session.config" ? cfg3.config.controls : undefined).toEqual([
      {
        type: "select",
        key: MUX_BACKEND_OPTION,
        label: "Backend",
        description: "Terminal backend for the new agent pane",
        defaultValue: "tmux",
        choices: [
          { value: "auto", label: "Auto" },
          { value: "herdr-core", label: "herdr-core" },
          { value: "rex", label: "Rex (Experimental)" },
          { value: "tmux", label: "tmux (unavailable)" },
        ],
      },
    ]);
  });

  it("offers no backend in the draft of `/clear` while the old chat's pane can be reused, and offers it when it cannot", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmux = makeMockBackend({ idPrefix: "tmux" });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });
    let panes: "listed" | "gone" | "unreadable" = "listed";
    const request = composite.request.bind(composite);
    composite.request = (async (method: string, params: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
      if (method !== "agent.list") return request(method as never, params as never, options);
      if (panes === "unreadable") throw new Error("timed out");
      return {
        type: "agent_list",
        agents: panes === "gone" ? [] : [{
          terminal_id: "tmux:%1", pane_id: "tmux:%1", tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", agent: KIND,
          name: null, agent_status: "idle", focused: true, revision: 1,
        }],
      };
    }) as typeof composite.request;
    const { connection, events } = await connectProvider({ composite, defaultLaunchBackend: "herdr-core" });

    let seq = 0;
    const probe = async (providerOptions: Record<string, unknown>) => {
      const id = `origin-probe-${++seq}`;
      await connection.send({
        type: "session.open", requestId: id, sessionId: id, history: "skip",
        config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false, providerOptions } as ProviderSessionConfig,
      });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === id)).toBe(true));
      const cfg = events.find((e) => e.type === "session.config" && e.sessionId === id);
      const state = cfg?.type === "session.config" ? cfg.config : undefined;
      return {
        offersBackend: (state?.controls ?? []).some((control) => control.key === MUX_BACKEND_OPTION),
        dropsOrigin: state?.providerOptions?.[MUX_ORIGIN_OPTION] === null,
      };
    };
    const origin = { [MUX_ORIGIN_OPTION]: { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "old-chat" } };
    const reused = { offersBackend: false, dropsOrigin: false };
    const newPane = { offersBackend: true, dropsOrigin: true };

    expect(await probe(origin)).toEqual(reused);
    expect(await probe({ ...origin, [MUX_BACKEND_OPTION]: "auto" })).toEqual(reused);
    expect(await probe({ ...origin, [MUX_BACKEND_OPTION]: "herdr-core" })).toEqual(newPane);
    expect(await probe({ ...origin, [MUX_WORKSPACE_OPTION]: "tmux:ws:$1" })).toEqual(newPane);
    panes = "unreadable";
    expect(await probe(origin)).toEqual(reused);
    panes = "gone";
    expect(await probe(origin)).toEqual(newPane);
  });

  it("omits muxBackend control when < 2 backends are available, when backendMode !== auto, or for import-only adapters", async () => {
    // 1) Only 1 backend available under auto
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmuxDown = makeMockBackend({ idPrefix: "tmux", pingError: new Error("missing") });
    const singleHealthy = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmuxDown.client });
    const rig1 = await connectProvider({ composite: singleHealthy, backendMode: "auto" });
    await rig1.connection.send({
      type: "session.open",
      requestId: "p1",
      sessionId: "d1",
      config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await vi.waitFor(() => expect(rig1.events.some((e) => e.type === "session.ready" && e.requestId === "p1")).toBe(true));
    expect(rig1.events.some((e) => e.type === "session.config")).toBe(false);

    // 2) backendMode === "herdr-core"
    const tmuxUp = makeMockBackend({ idPrefix: "tmux" });
    const hcOnly = createCompositeBackend({ mode: "herdr-core", herdrCore: hc.client, tmux: tmuxUp.client });
    const rig2 = await connectProvider({ composite: hcOnly, backendMode: "herdr-core" });
    await rig2.connection.send({
      type: "session.open",
      requestId: "p2",
      sessionId: "d2",
      config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await vi.waitFor(() => expect(rig2.events.some((e) => e.type === "session.ready" && e.requestId === "p2")).toBe(true));
    expect(rig2.events.some((e) => e.type === "session.config")).toBe(false);

    // 3) Import-only adapter (no launch)
    const bothHealthy = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmuxUp.client });
    const importOnly: HarnessAdapter = { ...makeFakeAdapter(), launch: undefined };
    const rig3 = await connectProvider({ adapter: importOnly, composite: bothHealthy, backendMode: "auto" });
    await rig3.connection.send({
      type: "session.open",
      requestId: "p3",
      sessionId: "d3",
      config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await vi.waitFor(() => expect(rig3.events.some((e) => e.type === "session.ready" && e.requestId === "p3")).toBe(true));
    expect(rig3.events.some((e) => e.type === "session.config")).toBe(false);
  });

  it("clears one-shot muxWorkspaceId on session.open, hides muxBackend control once open, and rejects session.configure changes to muxBackend", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmux = makeMockBackend({ idPrefix: "tmux" });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });
    const liveConfig = new FakeConfig();
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(new FakeTranscript(), { config: liveConfig }),
      launch: { kind: KIND, args: () => [] },
    };

    const { connection, events } = await connectProvider({
      adapter,
      composite,
      backendMode: "auto",
      launch: async (config) => {
        expect(config.providerOptions).toEqual({
          [MUX_WORKSPACE_OPTION]: "tmux:ws:$1",
          [MUX_BACKEND_OPTION]: "tmux",
        });
        await tmux.client.request("agent.start", { name: "paseo-abc123", kind: KIND, pane_id: "tmux:p1" });
        return {
          agentName: "paseo-abc123",
          terminalId: "tmux:p1",
          paneId: "tmux:p1",
          tabId: "tmux:tab:1",
          workspaceId: "tmux:ws:$1",
          createdWorkspace: false,
          cwd: config.cwd,
          sessionRef: { kind: "id", value: "fake-session-1" },
        };
      },
    });

    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "live-1",
      config: makeConfig({
        providerOptions: { [MUX_WORKSPACE_OPTION]: "tmux:ws:$1", [MUX_BACKEND_OPTION]: "tmux" },
      }),
      history: "skip",
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-1")).toBe(true));

    // Opened session must NOT expose muxBackend control, and must clear one-shot muxWorkspaceId.
    const openConfigs = events.filter((e) => e.type === "session.config" && e.sessionId === "live-1");
    expect(openConfigs.length).toBeGreaterThan(0);
    for (const ev of openConfigs) {
      if (ev.type === "session.config") {
        expect(ev.config.controls).toBeUndefined();
      }
    }
    expect(
      openConfigs.some((ev) => ev.type === "session.config" && ev.config.providerOptions?.[MUX_WORKSPACE_OPTION] === null),
    ).toBe(true);

    // Runtime session.configure must reject muxBackend (including when combined with a model change) without calling adapter.configure.
    await connection.send({
      type: "session.configure",
      requestId: "cfg-backend",
      sessionId: "live-1",
      changes: { model: "fake/plain", providerOptions: { [MUX_BACKEND_OPTION]: "herdr-core" } },
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "request.failed" && e.requestId === "cfg-backend")).toBe(true));
    expect(events.find((e) => e.type === "request.failed" && e.requestId === "cfg-backend")).toMatchObject({
      error: { code: "unsupported", message: expect.stringMatching(/backend cannot be changed/i) },
    });
    expect(liveConfig.configureCalls).toEqual([]);

    // Runtime session.configure also rejects any other unknown providerOptions key.
    await connection.send({
      type: "session.configure",
      requestId: "cfg-other",
      sessionId: "live-1",
      changes: { providerOptions: { otherKey: "value" } },
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "request.failed" && e.requestId === "cfg-other")).toBe(true));
    expect(events.find((e) => e.type === "request.failed" && e.requestId === "cfg-other")).toMatchObject({
      error: { code: "unsupported" },
    });
    expect(liveConfig.configureCalls).toEqual([]);
  });

  it("wires real provider session.open through launchAgent with muxBackend and readLaunchSettings", async () => {
    const hc = makeMockBackend({
      idPrefix: "hc",
      panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1", cwd: "/tmp" }],
    });
    const tmux = makeMockBackend({ idPrefix: "tmux", panes: [] });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmux.client });
    const { connection, events } = await connectProvider({
      composite,
      backendMode: "auto",
      defaultLaunchBackend: "auto",
    });

    await connection.send({
      type: "session.open",
      requestId: "open-real",
      sessionId: "real-1",
      config: makeConfig({
        cwd: "/tmp",
        providerOptions: { [MUX_BACKEND_OPTION]: "tmux" },
      }),
      history: "skip",
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-real")).toBe(true));

    const opened = events.find((e) => e.type === "session.opened" && e.requestId === "open-real");
    expect(opened && opened.type === "session.opened" ? opened.cwd : undefined).toBe("/tmp");
    expect(opened && opened.type === "session.opened" ? (opened.persistence?.data as { terminalId?: string })?.terminalId : undefined).toMatch(/^tmux:/);
    expect(hc.calls.some((c) => c.method === "workspace.create" || c.method === "tab.create")).toBe(false);
    expect(tmux.calls.some((c) => c.method === "workspace.create")).toBe(true);
  });

  it("clears inherited muxWorkspaceId and muxBind during draft probe", async () => {
    const hc = makeMockBackend({ idPrefix: "hc" });
    const tmuxDown = makeMockBackend({ idPrefix: "tmux", pingError: new Error("down") });
    const composite = createCompositeBackend({ mode: "auto", herdrCore: hc.client, tmux: tmuxDown.client });
    const { connection, events } = await connectProvider({ composite, backendMode: "auto" });

    await connection.send({
      type: "session.open",
      requestId: "probe-clear",
      sessionId: "draft-clear",
      config: {
        cwd: CWD,
        env: {},
        mcpServers: {},
        settings: {},
        providerOptions: { [MUX_BIND_OPTION]: { terminalId: "hc:p1" }, [MUX_WORKSPACE_OPTION]: "hc:ws:1" },
        persist: false,
      },
      history: "skip",
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === "probe-clear")).toBe(true));
    const cfg = events.find((e) => e.type === "session.config" && e.sessionId === "draft-clear");
    expect(cfg && cfg.type === "session.config" ? cfg.config.providerOptions : undefined).toEqual({
      [MUX_BIND_OPTION]: null,
      [MUX_WORKSPACE_OPTION]: null,
    });
  });
});
