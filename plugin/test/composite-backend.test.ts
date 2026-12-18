import { registerManagementRpcs } from "../server/rpc.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompositeBackend, isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId, type PaneBackendClient } from "../server/backend/composite.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { createAttachCommands } from "../server/rpc-attach.js";
import { mergeSubscriptions } from "../server/backend/observer.js";
import { checkBackendStatus } from "../server/backend/status.js";
import { BackendError, type BackendSubscription, type SubscriptionEventEnvelope } from "../server/backend/types.js";
import { createHerdrCoreClient, hcAttachArgs } from "../server/herdr-core/client.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { detectPiScreenDraft, reloadPiCompanion } from "../server/harness/pi/input-routing.js";
import { installPiCompanion } from "../server/harness/pi/companion-install.js";
import { createRexClient } from "../server/rex/client.js";
import { createTmuxClient, TMUX_FIELD_SEP, tmuxAttachArgs } from "../server/tmux/client.js";
import type { ManagementDeps } from "../server/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import {
  diagnosticsSchema,
  muxCompanionRpc,
  muxOverviewRpc,
  muxPaneCreateRpc,
  muxWorkspaceCreateRpc,
} from "../shared/rpc.js";
import { muxSettings } from "../shared/settings.js";
import { herdrCoreClientAttachSpec, openMuxTerminal, tmuxClientAttachSpec } from "../client/actions.js";
import { backendModeLabel } from "../client/backend-health.js";
import { backendLabel, backendOf } from "../client/helpers-backend.js";
import { mockBackendRequest } from "./fake-backend.js";

function mockBackend(handlers: {
  ping?: () => Promise<{ type: "pong"; version: string; protocol: number; capabilities?: Record<string, unknown> }>;
  request?: (method: string, params?: object) => Promise<unknown>;
  subscribe?: () => BackendSubscription;
  capabilities?: (paneId?: string) => BackendCapabilities;
}): PaneBackendClient {
  const req = handlers.request ?? (async (method: string) => { throw new Error(`unhandled ${method}`); });
  return {
    ...(handlers.capabilities ? { capabilities: handlers.capabilities } : {}),
    request: mockBackendRequest((method: string, params: Record<string, unknown> = {}) => (method === "ping" && handlers.ping ? handlers.ping() : req(method, params))),
    ping: handlers.ping ?? (async () => ({ type: "pong", version: "0.9.5", protocol: 1 })),
    integrationList: async () => (await req("integration.list", {})) as { type: "integration_list"; integrations: [] },
    subscribe: handlers.subscribe ?? (() => ({ [Symbol.asyncIterator]: async function* () {}, close() {} })),
  };
}

function scriptedSubscription(events: SubscriptionEventEnvelope[]): BackendSubscription & { closed: boolean } {
  let closed = false;
  return {
    get closed() { return closed; },
    [Symbol.asyncIterator]() {
      let i = 0;
      return {
        async next() {
          if (closed || i >= events.length) return { value: undefined, done: true };
          return { value: events[i++]!, done: false };
        },
        async return() {
          closed = true;
          return { value: undefined, done: true };
        },
      };
    },
    close() { closed = true; },
  };
}

const sampleAgent = (id: string, kind: string, paneId: string, wsId: string, tabId: string, cwd = "/work") => ({
  terminal_id: id,
  name: null,
  agent: kind,
  agent_status: "idle" as const,
  workspace_id: wsId,
  tab_id: tabId,
  pane_id: paneId,
  focused: false,
  cwd,
  agent_session: null,
  state_change_seq: 1,
  completion_seq: 0,
  revision: 1,
});

const samplePane = (id: string, paneId: string, wsId: string, tabId: string, cwd = "/work", agent: string | null = null) => ({
  pane_id: paneId,
  terminal_id: id,
  workspace_id: wsId,
  tab_id: tabId,
  focused: false,
  cwd,
  agent,
  agent_status: "idle" as const,
  revision: 1,
});

describe("mergeSubscriptions", () => {
  it("multiplexes herdr-core + Rex + tmux streams, staying connected while at least one backend is connected", async () => {
    const s1 = scriptedSubscription([
      { event: "observer.connected", data: undefined },
      { event: "pane.agent_status_changed", data: { pane_id: "hc:t1", agent_status: "working" } },
      { event: "observer.disconnected", data: undefined },
    ]);
    const s2 = scriptedSubscription([
      { event: "observer.connected", data: undefined },
      { event: "pane.agent_status_changed", data: { pane_id: "rex:b1", agent_status: "idle" } },
    ]);
    const s3 = scriptedSubscription([
      { event: "observer.connected", data: undefined },
      { event: "pane.agent_status_changed", data: { pane_id: "tmux:%1", agent_status: "idle" } },
    ]);
    const merged = mergeSubscriptions([s1, s2, s3]);
    const received: SubscriptionEventEnvelope[] = [];
    for await (const ev of merged) received.push(ev);

    expect(received.filter((e) => e.event === "observer.connected")).toHaveLength(1);
    // `s1`'s disconnect is masked by the others; the only disconnect comes once every stream has ended.
    expect(received.filter((e) => e.event === "observer.disconnected")).toHaveLength(1);
    expect(received.at(-1)?.event).toBe("observer.disconnected");
    const paneIds = received
      .filter((e) => e.event === "pane.agent_status_changed")
      .map((e) => (e.data as { pane_id: string }).pane_id)
      .sort();
    expect(paneIds).toEqual(["hc:t1", "rex:b1", "tmux:%1"]);
  });
});

describe("CompositeBackendClient", () => {
  it("merges workspaces, tabs, panes, agents from herdr-core + tmux in auto mode and deduplicates shared pid+tty in favor of herdr-core", async () => {
    const herdrCore = mockBackend({
      ping: async () => ({
        type: "pong",
        version: "0.1.23",
        protocol: 1,
        capabilities: { herdrCoreVersion: "0.1.23", terminals: 1 },
      }),
      request: async (method, params) => {
        const p = params as Record<string, unknown>;
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "hc:ws:default", number: 1, label: "repo", focused: true, agent_status: "idle" }] };
        if (method === "tab.list") return { type: "tab_list", tabs: [{ tab_id: "hc:tab:default:1", workspace_id: "hc:ws:default", number: 1, label: "1", focused: true, agent_status: "idle" }] };
        if (method === "pane.list") return { type: "pane_list", panes: [samplePane("hc:t1", "hc:t1", "hc:ws:default", "hc:tab:default:1", "/work", "claude")] };
        if (method === "agent.list") return { type: "agent_list", agents: [sampleAgent("hc:t1", "claude", "hc:t1", "hc:ws:default", "hc:tab:default:1")] };
        if (method === "pane.process_info" && p.pane_id === "hc:t1") {
          return { type: "pane_process_info", process_info: { pane_id: "hc:t1", shell_pid: 100, foreground_process_group_id: 200, tty: "/dev/pts/1", foreground_processes: [{ pid: 200, name: "claude" }] } };
        }
        throw new Error(`unexpected hc ${method}`);
      },
    });
    const tmux = mockBackend({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
      request: async (method, params) => {
        const p = params as Record<string, unknown>;
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:ws:$0", number: 1, label: "dev", focused: false, agent_status: "idle" }] };
        if (method === "tab.list") return { type: "tab_list", tabs: [{ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 1, label: "win0", focused: false, agent_status: "idle" }] };
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: [
              samplePane("tmux:%1", "tmux:%1", "tmux:ws:$0", "tmux:tab:@0", "/work", "claude"),
              samplePane("tmux:%2", "tmux:%2", "tmux:ws:$0", "tmux:tab:@0", "/work", "codex"),
            ],
          };
        }
        if (method === "agent.list") {
          return {
            type: "agent_list",
            agents: [
              sampleAgent("tmux:%1", "claude", "tmux:%1", "tmux:ws:$0", "tmux:tab:@0"),
              sampleAgent("tmux:%2", "codex", "tmux:%2", "tmux:ws:$0", "tmux:tab:@0"),
            ],
          };
        }
        if (method === "pane.process_info") {
          if (p.pane_id === "tmux:%1") {
            return { type: "pane_process_info", process_info: { pane_id: "tmux:%1", shell_pid: 100, foreground_process_group_id: 200, tty: "/dev/pts/1", foreground_processes: [{ pid: 200, name: "claude" }] } };
          }
          return { type: "pane_process_info", process_info: { pane_id: "tmux:%2", shell_pid: 300, foreground_process_group_id: 301, tty: "/dev/pts/2", foreground_processes: [{ pid: 301, name: "codex" }] } };
        }
        throw new Error(`unexpected tmux ${method}`);
      },
    });

    const composite = createCompositeBackend({ mode: "auto", herdrCore, tmux });
    const agents = (await composite.request("agent.list")) as { agents: Array<{ terminal_id: string }> };
    expect(agents.agents.map((a) => a.terminal_id)).toEqual(["hc:t1", "tmux:%2"]);

    const workspaces = (await composite.request("workspace.list")) as { workspaces: Array<{ workspace_id: string; number: number }> };
    expect(workspaces.workspaces.map((w) => [w.workspace_id, w.number])).toEqual([["hc:ws:default", 1], ["tmux:ws:$0", 2]]);

    const health = await composite.checkHealth();
    expect(health).toEqual({
      mode: "auto",
      herdrCore: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "0.1.23", terminals: 1, error: null },
      tmux: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "3.4", sessions: 1, error: null },
    });
  });

  it("gracefully degrades when herdr-core and Rex are down in auto mode: returns tmux panes and falls back workspace.create to tmux", async () => {
    const herdrCore = mockBackend({
      ping: async () => { throw new Error("ENOENT default.sock"); },
      request: async () => { throw new Error("ENOENT default.sock"); },
    });
    const rex = mockBackend({
      ping: async () => { throw new Error("rex not installed"); },
      request: async () => { throw new Error("rex not installed"); },
    });
    const tmuxCalls: string[] = [];
    const tmux = mockBackend({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
      request: async (method, params) => {
        tmuxCalls.push(method);
        if (method === "agent.list") return { type: "agent_list", agents: [sampleAgent("tmux:%5", "codex", "tmux:%5", "tmux:ws:$1", "tmux:tab:@1")] };
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
        if (method === "workspace.create") {
          return {
            type: "workspace_created",
            workspace: { workspace_id: "tmux:ws:$2" },
            tab: { tab_id: "tmux:tab:@2" },
            root_pane: { pane_id: "tmux:%9", terminal_id: "tmux:%9", workspace_id: "tmux:ws:$2", tab_id: "tmux:tab:@2", cwd: (params as { cwd: string }).cwd },
          };
        }
        throw new Error(`unexpected ${method}`);
      },
    });

    const composite = createCompositeBackend({ mode: "auto", herdrCore, rex, tmux });
    const pong = await composite.ping();
    expect(pong.version).toBe("3.4.0");

    const listed = (await composite.request("agent.list")) as { agents: Array<{ terminal_id: string }> };
    expect(listed.agents.map((a) => a.terminal_id)).toEqual(["tmux:%5"]);

    const created = (await composite.request("workspace.create", { cwd: "/work", label: "proj" })) as { workspace: { workspace_id: string } };
    expect(created.workspace.workspace_id).toBe("tmux:ws:$2");
    expect(tmuxCalls).toContain("workspace.create");
  });

  it("routes targeted requests strictly by ID prefix (hc: -> herdr-core, rex: -> Rex, tmux: -> tmux)", async () => {
    const hcHit = vi.fn(async () => ({ type: "ok", from: "hc" }));
    const rexHit = vi.fn(async () => ({ type: "ok", from: "rex" }));
    const tmuxHit = vi.fn(async () => ({ type: "ok", from: "tmux" }));
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({ request: hcHit }),
      rex: mockBackend({ request: rexHit }),
      tmux: mockBackend({ request: tmuxHit }),
    });

    await composite.request("pane.send_keys", { pane_id: "hc:t1", keys: ["esc"] });
    await composite.request("pane.send_keys", { pane_id: "rex:b2", keys: ["esc"] });
    await composite.request("pane.send_keys", { pane_id: "tmux:%3", keys: ["esc"] });
    expect(hcHit).toHaveBeenCalledTimes(1);
    expect(rexHit).toHaveBeenCalledTimes(1);
    expect(tmuxHit).toHaveBeenCalledTimes(1);
    expect(isHerdrCoreBackendId("hc:t1")).toBe(true);
    expect(isRexBackendId("rex:b2")).toBe(true);
    expect(isTmuxBackendId("tmux:%3")).toBe(true);
    expect(isRexBackendId("hc:t1")).toBe(false);
    expect(isTmuxBackendId("rex:b2")).toBe(false);
  });

  it("respects herdr-core, rex, and tmux single-backend mode overrides and defaults to auto", async () => {
    const hcHit = vi.fn(async () => ({ type: "agent_list", agents: [] }));
    const rexHit = vi.fn(async () => ({ type: "agent_list", agents: [] }));
    const tmuxHit = vi.fn(async () => ({ type: "agent_list", agents: [] }));

    const hcOnly = createCompositeBackend({
      mode: "herdr-core",
      herdrCore: mockBackend({ request: hcHit }),
      rex: mockBackend({ request: rexHit }),
      tmux: mockBackend({ request: tmuxHit }),
    });
    await hcOnly.request("agent.list");
    expect(hcHit).toHaveBeenCalledTimes(1);
    expect(rexHit).toHaveBeenCalledTimes(0);
    expect(tmuxHit).toHaveBeenCalledTimes(0);
    await expect(hcOnly.request("pane.read", { pane_id: "tmux:%1" })).rejects.toThrow(/tmux backend is disabled/);
    await expect(hcOnly.request("pane.read", { pane_id: "rex:b1" })).rejects.toThrow(/rex backend is disabled/i);

    const rexOnly = createCompositeBackend({
      mode: "rex",
      herdrCore: mockBackend({ request: hcHit }),
      rex: mockBackend({ request: rexHit }),
      tmux: mockBackend({ request: tmuxHit }),
    });
    await rexOnly.request("agent.list");
    expect(rexHit).toHaveBeenCalledTimes(1);
    expect(hcHit).toHaveBeenCalledTimes(1);
    await expect(rexOnly.request("pane.read", { pane_id: "hc:t1" })).rejects.toThrow(/herdr-core backend is disabled/);

    const tmuxOnly = createCompositeBackend({
      mode: "tmux",
      herdrCore: mockBackend({ request: hcHit }),
      rex: mockBackend({ request: rexHit }),
      tmux: mockBackend({ request: tmuxHit }),
    });
    await tmuxOnly.request("agent.list");
    expect(tmuxHit).toHaveBeenCalledTimes(1);
    expect(hcHit).toHaveBeenCalledTimes(1);
    expect(rexHit).toHaveBeenCalledTimes(1);

    expect(() => muxSettings.schema.parse({ backendMode: "herdr" })).toThrow();
    expect(muxSettings.schema.parse({}).backendMode).toBe("auto");
    expect(muxSettings.schema.parse({}).rexBin).toBe("");
  });

  it("routes prefixed tab.list and pane.list strictly to the owning backend (hc:, rex:, tmux:, remote machine IDs) (#327)", async () => {
    const hcCalls: Array<{ method: string; params?: object }> = [];
    const rexCalls: Array<{ method: string; params?: object }> = [];
    const tmuxCalls: Array<{ method: string; params?: object }> = [];
    const clearCalls = () => {
      hcCalls.length = 0;
      rexCalls.length = 0;
      tmuxCalls.length = 0;
    };

    const hcTab = { tab_id: "hc:tab:default:1", workspace_id: "hc:ws:default", number: 1, label: "hc", focused: true, agent_status: "idle" as const };
    const hcRemoteTab = { tab_id: "hc:homelab/tab:default:1", workspace_id: "hc:homelab/ws:default", number: 2, label: "remote", focused: false, agent_status: "idle" as const };
    const rexTab = { tab_id: "rex:window:w1", workspace_id: "rex:session:s1", number: 1, label: "rex", focused: false, agent_status: "idle" as const };
    const tmuxTab = { tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 0, label: "tmux", focused: false, agent_status: "idle" as const };

    const hcPane = samplePane("hc:t1", "hc:t1", "hc:ws:default", "hc:tab:default:1", "/work/hc", "claude");
    const hcRemotePane = samplePane("hc:homelab/t2", "hc:homelab/t2", "hc:homelab/ws:default", "hc:homelab/tab:default:1", "/work/remote", "codex");
    const rexPane = samplePane("rex:block:b1", "rex:block:b1", "rex:session:s1", "rex:window:w1", "/work/rex", "pi");
    const tmuxPane = samplePane("tmux:%1", "tmux:%1", "tmux:ws:$0", "tmux:tab:@0", "/work/tmux", "claude");

    // Each backend mirrors real dispatchBackendRequest behavior: ignores foreign workspace_id/tab_id
    // and returns all of its own tabs/panes, so fan-out would visibly leak foreign rows.
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method, params) => {
          hcCalls.push({ method, params });
          if (method === "tab.list") return { type: "tab_list", tabs: [hcTab, hcRemoteTab] };
          if (method === "pane.list") return { type: "pane_list", panes: [hcPane, hcRemotePane] };
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: String((params as { pane_id: string }).pane_id), shell_pid: 100, foreground_process_group_id: 101, tty: "/dev/pts/1", foreground_processes: [] } };
          throw new Error(`unexpected hc ${method}`);
        },
      }),
      rex: mockBackend({
        request: async (method, params) => {
          rexCalls.push({ method, params });
          if (method === "tab.list") return { type: "tab_list", tabs: [rexTab] };
          if (method === "pane.list") return { type: "pane_list", panes: [rexPane] };
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: String((params as { pane_id: string }).pane_id), shell_pid: 200, foreground_process_group_id: 201, tty: "/dev/pts/2", foreground_processes: [] } };
          throw new Error(`unexpected rex ${method}`);
        },
      }),
      tmux: mockBackend({
        request: async (method, params) => {
          tmuxCalls.push({ method, params });
          if (method === "tab.list") return { type: "tab_list", tabs: [tmuxTab] };
          if (method === "pane.list") return { type: "pane_list", panes: [tmuxPane] };
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: String((params as { pane_id: string }).pane_id), shell_pid: 300, foreground_process_group_id: 301, tty: "/dev/pts/3", foreground_processes: [] } };
          throw new Error(`unexpected tmux ${method}`);
        },
      }),
    });

    // 1. Prefixed tab.list routes only to the owning backend for all three prefixes + remote IDs.
    const hcTabs = await composite.request("tab.list", { workspace_id: "hc:ws:default" });
    expect(hcTabs.tabs.map((t) => t.tab_id)).toEqual(["hc:tab:default:1", "hc:homelab/tab:default:1"]);
    expect(hcCalls).toEqual([{ method: "tab.list", params: { workspace_id: "hc:ws:default" } }]);
    expect(rexCalls).toEqual([]);
    expect(tmuxCalls).toEqual([]);

    clearCalls();
    const hcRemoteTabs = await composite.request("tab.list", { workspace_id: "hc:homelab/ws:default" });
    expect(hcRemoteTabs.tabs.map((t) => t.tab_id)).toEqual(["hc:tab:default:1", "hc:homelab/tab:default:1"]);
    expect(hcCalls).toEqual([{ method: "tab.list", params: { workspace_id: "hc:homelab/ws:default" } }]);
    expect(rexCalls).toEqual([]);
    expect(tmuxCalls).toEqual([]);

    clearCalls();
    const rexTabs = await composite.request("tab.list", { workspace_id: "rex:session:s1" });
    expect(rexTabs.tabs.map((t) => t.tab_id)).toEqual(["rex:window:w1"]);
    expect(rexCalls).toEqual([{ method: "tab.list", params: { workspace_id: "rex:session:s1" } }]);
    expect(hcCalls).toEqual([]);
    expect(tmuxCalls).toEqual([]);

    clearCalls();
    await composite.request("tab.list", { workspace_id: "rex:yue@100.112.26.64/session:s1" });
    expect(rexCalls).toEqual([{ method: "tab.list", params: { workspace_id: "rex:yue@100.112.26.64/session:s1" } }]);
    expect(hcCalls).toEqual([]);
    expect(tmuxCalls).toEqual([]);

    clearCalls();
    const tmuxTabs = await composite.request("tab.list", { workspace_id: "tmux:ws:$0" });
    expect(tmuxTabs.tabs.map((t) => t.tab_id)).toEqual(["tmux:tab:@0"]);
    expect(tmuxCalls).toEqual([{ method: "tab.list", params: { workspace_id: "tmux:ws:$0" } }]);
    expect(hcCalls).toEqual([]);
    expect(rexCalls).toEqual([]);

    // 2. Prefixed pane.list (by workspace_id, by tab_id, and remote machine IDs) routes only to the owning backend.
    clearCalls();
    const hcPanes = await composite.request("pane.list", { workspace_id: "hc:ws:default" });
    expect(hcPanes.panes.map((p) => p.pane_id)).toEqual(["hc:t1", "hc:homelab/t2"]);
    expect(hcCalls).toEqual([{ method: "pane.list", params: { workspace_id: "hc:ws:default" } }]);
    expect(rexCalls).toEqual([]);
    expect(tmuxCalls).toEqual([]);

    clearCalls();
    await composite.request("pane.list", { tab_id: "hc:homelab/tab:default:1", fresh: true });
    expect(hcCalls).toEqual([{ method: "pane.list", params: { tab_id: "hc:homelab/tab:default:1", fresh: true } }]);
    expect(rexCalls).toEqual([]);
    expect(tmuxCalls).toEqual([]);

    clearCalls();
    const rexPanes = await composite.request("pane.list", { tab_id: "rex:window:w1" });
    expect(rexPanes.panes.map((p) => p.pane_id)).toEqual(["rex:block:b1"]);
    expect(rexCalls).toEqual([{ method: "pane.list", params: { tab_id: "rex:window:w1" } }]);
    expect(hcCalls).toEqual([]);
    expect(tmuxCalls).toEqual([]);

    clearCalls();
    const tmuxPanes = await composite.request("pane.list", { workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" });
    expect(tmuxPanes.panes.map((p) => p.pane_id)).toEqual(["tmux:%1"]);
    expect(tmuxCalls).toEqual([{ method: "pane.list", params: { workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0" } }]);
    expect(hcCalls).toEqual([]);
    expect(rexCalls).toEqual([]);

    // 3. listPanesWithSources honors prefixed IDs and reports only the owning backend in succeededBackends.
    clearCalls();
    const sourced = await composite.listPanesWithSources({ workspace_id: "tmux:ws:$0" });
    expect(sourced.panes.map((p) => p.pane_id)).toEqual(["tmux:%1"]);
    expect([...sourced.succeededBackends]).toEqual(["tmux"]);
    expect(tmuxCalls).toEqual([{ method: "pane.list", params: { workspace_id: "tmux:ws:$0" } }]);
    expect(hcCalls).toEqual([]);
    expect(rexCalls).toEqual([]);

    // 4. Unscoped and unprefixed/unknown-prefix tab.list & pane.list still fan out to all enabled backends and merge.
    clearCalls();
    const allTabs = await composite.request("tab.list");
    expect(allTabs.tabs.map((t) => t.tab_id)).toEqual(["hc:tab:default:1", "hc:homelab/tab:default:1", "rex:window:w1", "tmux:tab:@0"]);
    expect(hcCalls).toHaveLength(1);
    expect(rexCalls).toHaveLength(1);
    expect(tmuxCalls).toHaveLength(1);

    clearCalls();
    const unknownPrefixTabs = await composite.request("tab.list", { workspace_id: "screen:ws:1" });
    expect(unknownPrefixTabs.tabs.map((t) => t.tab_id)).toEqual(["hc:tab:default:1", "hc:homelab/tab:default:1", "rex:window:w1", "tmux:tab:@0"]);
    expect(hcCalls).toHaveLength(1);
    expect(rexCalls).toHaveLength(1);
    expect(tmuxCalls).toHaveLength(1);

    clearCalls();
    const allPanes = await composite.request("pane.list", {});
    expect(allPanes.panes.map((p) => p.pane_id)).toEqual(["hc:t1", "hc:homelab/t2", "rex:block:b1", "tmux:%1"]);
    expect(hcCalls.filter((c) => c.method === "pane.list")).toHaveLength(1);
    expect(rexCalls.filter((c) => c.method === "pane.list")).toHaveLength(1);
    expect(tmuxCalls.filter((c) => c.method === "pane.list")).toHaveLength(1);

    clearCalls();
    const unprefixedPanes = await composite.request("pane.list", { workspace_id: "plain-ws" });
    expect(unprefixedPanes.panes.map((p) => p.pane_id)).toEqual(["hc:t1", "hc:homelab/t2", "rex:block:b1", "tmux:%1"]);
    expect(hcCalls.filter((c) => c.method === "pane.list")).toHaveLength(1);
    expect(rexCalls.filter((c) => c.method === "pane.list")).toHaveLength(1);
    expect(tmuxCalls.filter((c) => c.method === "pane.list")).toHaveLength(1);
  });

  it("rejects prefixed tab.list/pane.list on disabled, unavailable, or conflicting backends without leaking other backends (#327)", async () => {
    const tmuxHit = vi.fn(async (method: string) =>
      method === "tab.list"
        ? { type: "tab_list", tabs: [{ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 0, label: "win", focused: true, agent_status: "idle" }] }
        : { type: "pane_list", panes: [samplePane("tmux:%1", "tmux:%1", "tmux:ws:$0", "tmux:tab:@0")] },
    );

    // 1. Disabled owning backend throws instead of returning another backend's items.
    const tmuxOnly = createCompositeBackend({
      mode: "tmux",
      herdrCore: mockBackend({ request: async () => { throw new Error("must not be called"); } }),
      rex: mockBackend({ request: async () => { throw new Error("must not be called"); } }),
      tmux: mockBackend({ request: tmuxHit }),
    });
    await expect(tmuxOnly.request("tab.list", { workspace_id: "hc:ws:default" })).rejects.toThrow(/herdr-core backend is disabled/);
    await expect(tmuxOnly.request("pane.list", { tab_id: "rex:window:w1" })).rejects.toThrow(/rex backend is disabled/i);
    await expect(tmuxOnly.listPanesWithSources({ workspace_id: "hc:homelab/ws:default" })).rejects.toThrow(/herdr-core backend is disabled/);
    expect(tmuxHit).not.toHaveBeenCalled();

    // 2. Unavailable/failing owning backend propagates its error strictly (never masked by healthy siblings).
    const autoComposite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({ request: async () => { throw new Error("herdr-core socket timeout"); } }),
      rex: mockBackend({ request: async () => { throw new Error("rex unavailable"); } }),
      tmux: mockBackend({ request: tmuxHit }),
    });
    await expect(autoComposite.request("tab.list", { workspace_id: "hc:homelab/ws:default" })).rejects.toThrow("herdr-core socket timeout");
    await expect(autoComposite.request("pane.list", { workspace_id: "rex:session:s1" })).rejects.toThrow("rex unavailable");
    expect(tmuxHit).not.toHaveBeenCalled();

    // 3. Conflicting backend prefixes or conflicting backend + ID prefix reject without touching any backend.
    await expect(
      autoComposite.request("pane.list", { workspace_id: "hc:ws:default", tab_id: "tmux:tab:@0" }),
    ).rejects.toThrow(/Conflicting backend prefixes/i);
    await expect(
      autoComposite.request("pane.list", { backend: "tmux", workspace_id: "hc:ws:default" }),
    ).rejects.toThrow(/conflicts with requested backend tmux/i);
    await expect(
      autoComposite.listPanesWithSources({ backend: "tmux", tab_id: "rex:window:w1" }),
    ).rejects.toThrow(/conflicts with requested backend tmux/i);
    expect(tmuxHit).not.toHaveBeenCalled();
  });
});

describe("tri-backend RPC overview, diagnostics, and client helpers", () => {
  const stops: (() => void)[] = [];
  afterEach(() => { for (const stop of stops.splice(0)) stop(); });

  it("mux.overview and mux.diagnostics succeed with tmux when herdr-core and Rex are offline in auto mode", async () => {
    const herdrCoreClient = mockBackend({
      ping: async () => { throw new Error("herdr-core offline"); },
      request: async () => { throw new Error("herdr-core offline"); },
    });
    const rexClient = mockBackend({
      ping: async () => { throw new Error("rex not installed"); },
      request: async () => { throw new Error("rex not installed"); },
    });
    const tmuxClient = mockBackend({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
      request: async (method, params) => {
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:ws:$0", number: 1, label: "main", focused: true, agent_status: "idle" }] };
        if (method === "tab.list") return { type: "tab_list", tabs: [{ tab_id: "tmux:tab:@0", workspace_id: "tmux:ws:$0", number: 1, label: "shell", focused: true, agent_status: "idle" }] };
        if (method === "pane.list") return { type: "pane_list", panes: [samplePane("tmux:%1", "tmux:%1", "tmux:ws:$0", "tmux:tab:@0", "/tmp", "claude")] };
        if (method === "agent.list") return { type: "agent_list", agents: [sampleAgent("tmux:%1", "claude", "tmux:%1", "tmux:ws:$0", "tmux:tab:@0", "/tmp")] };
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "tmux:%1", shell_pid: 50, foreground_process_group_id: 51, tty: "/dev/pts/5", foreground_processes: [{ pid: 51, name: "claude" }] } };
        if (method === "tab.create") return { type: "tab_created", tab: { tab_id: "tmux:tab:@1", workspace_id: (params as { workspace_id: string }).workspace_id }, root_pane: { pane_id: "tmux:%2", terminal_id: "tmux:%2", workspace_id: (params as { workspace_id: string }).workspace_id, tab_id: "tmux:tab:@1", cwd: "/tmp" } };
        if (method === "workspace.create") return { type: "workspace_created", workspace: { workspace_id: "tmux:ws:$1" }, tab: { tab_id: "tmux:tab:@2" }, root_pane: { pane_id: "tmux:%3", terminal_id: "tmux:%3", workspace_id: "tmux:ws:$1", tab_id: "tmux:tab:@2", cwd: (params as { cwd: string }).cwd } };
        throw new Error(`unexpected ${method}`);
      },
    });

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
        harnesses,
        herdrCoreClient,
        rexClient,
        tmuxClient,
        findTmux: async () => "/usr/bin/tmux",
        paseoUsageGuard: async () => ({ configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
      } satisfies ManagementDeps,
    );
    stops.push(stop);

    const noChats = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };
    expect(handlers.has("mux.target")).toBe(false);

    const overview = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    expect(overview.connection.status).toBe("connected");
    expect(overview.backends).toMatchObject({
      mode: "auto",
      herdrCore: { enabled: true, available: false },
      rex: { enabled: true, available: false },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 1 },
    });
    expect(overview.workspaces[0]).toMatchObject({ backend: "tmux", workspaceId: "tmux:ws:$0" });
    const row = overview.workspaces[0]!.tabs[0]!.agents[0]!;
    expect(row).toMatchObject({
      backend: "tmux",
      terminalId: "tmux:%1",
      provider: "mux-claude",
      attach: { command: "/usr/bin/tmux", args: ["attach-session", "-t", "$0", ";", "select-pane", "-t", "%1"] },
    });

    const diag = diagnosticsSchema.parse(await handlers.get("mux.diagnostics")!({}, { paseo: noChats }));
    expect(diag.backends).toMatchObject({
      mode: "auto",
      herdrCore: { enabled: true, available: false },
      rex: { enabled: true, available: false },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 1 },
    });

    const paneCreated = muxPaneCreateRpc.output.parse(await handlers.get("mux.pane.create")!({ workspaceId: "tmux:ws:$0" }, { paseo: noChats }));
    expect(paneCreated.terminalId).toBe("tmux:%2");
    expect(paneCreated.attach).toEqual({ command: "/usr/bin/tmux", args: ["attach-session", "-t", "$0", ";", "select-pane", "-t", "%2"] });

    const wsCreated = muxWorkspaceCreateRpc.output.parse(await handlers.get("mux.workspace.create")!({ cwd: "/tmp" }, { paseo: noChats }));
    expect(wsCreated.terminalId).toBe("tmux:%3");
    expect(wsCreated.attach?.command).toBe("/usr/bin/tmux");

    // Client helpers & actions
    expect(backendOf(row)).toBe("tmux");
    expect(backendOf({ terminalId: "rex:b1" })).toBe("rex");
    expect(backendOf({ terminalId: "hc:t6" })).toBe("herdr-core");
    expect(backendLabel("tmux")).toBe("tmux");
    expect(backendLabel("herdr-core")).toBe("herdr-core");
    expect(backendLabel("rex")).toBe("Rex (Experimental)");
    expect(backendModeLabel(overview.backends!.mode)).toBe("Auto (herdr-core + Rex (Experimental) + tmux)");
    expect(tmuxClientAttachSpec("tmux:%1", "tmux:ws:$0")).toEqual({ command: "tmux", args: ["attach-session", "-t", "$0", ";", "select-pane", "-t", "%1"] });
    expect(tmuxClientAttachSpec("tmux:bad-pane")).toBeNull();
    expect(herdrCoreClientAttachSpec("hc:t6")).toEqual({ command: "herdr-core", args: ["attach", "t6"] });
    expect(herdrCoreClientAttachSpec("hc:machine/t7")).toEqual({ command: "herdr-core", args: ["attach", "machine/t7"] });
    expect(herdrCoreClientAttachSpec("hc:-bad")).toBeNull();
    expect(herdrCoreClientAttachSpec("hc:../etc")).toBeNull();
    expect(herdrCoreClientAttachSpec("hc:t1;rm -rf")).toBeNull();

    const createTerminal = vi.fn(async () => ({}));
    const paseo = { workspaces: { open: async () => ({ id: "ws-1", terminals: { create: createTerminal } }) } } as never;
    await openMuxTerminal(paseo, { cwd: "/tmp", attach: null, name: "tmux: claude", terminalId: "tmux:%1", workspaceId: "tmux:ws:$0" });
    expect(createTerminal).toHaveBeenCalledWith({
      name: "tmux: claude",
      command: "tmux",
      args: ["attach-session", "-t", "$0", ";", "select-pane", "-t", "%1"],
    });

    // Rex panes are GUI-managed and not attachable in Paseo terminal tabs
    await expect(
      openMuxTerminal(paseo, { cwd: "/tmp", attach: null, name: "rex: claude", terminalId: "rex:b1" }),
    ).rejects.toThrow(/Rex panes don't support interactive CLI terminal attach/i);
  });

  it("runs herdr-core + Rex + tmux simultaneously in auto mode with priority dedup (herdr-core > Rex > tmux), prefix routing, and fallback creation", async () => {
    const calls: string[] = [];
    const herdrCore = mockBackend({
      ping: async () => ({ type: "pong", version: "0.1.23", protocol: 1, capabilities: { herdrCoreVersion: "0.1.23", terminals: 1 } }),
      request: async (method, params) => {
        calls.push(`hc:${method}`);
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "hc:ws:default", label: "repo", number: 1, focused: true, agent_status: "idle" }] };
        if (method === "agent.list") return { type: "agent_list", agents: [sampleAgent("hc:t1", "pi", "hc:t1", "hc:ws:default", "hc:tab:default:1")] };
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "hc:t1", tty: "/dev/pts/1", shell_pid: 100, foreground_process_group_id: 101, foreground_processes: [] } };
        if (method === "agent.prompt") return { type: "agent_prompted", target: (params as Record<string, unknown>).target };
        if (method === "workspace.create") throw new Error("hc workspace.create unavailable");
        throw new Error(`unexpected hc ${method}`);
      },
    });
    const rex = mockBackend({
      ping: async () => ({ type: "pong", version: "0.4.0", protocol: 1, capabilities: { rexVersion: "0.4.0", sessions: 1 } }),
      request: async (method, params) => {
        calls.push(`rex:${method}`);
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "rex:ws:s1", label: "Rex", number: 1, focused: false, agent_status: "idle" }] };
        if (method === "agent.list") {
          return {
            type: "agent_list",
            agents: [
              // Same PID 101 as hc:t1 -> deduplicated in favor of herdr-core!
              sampleAgent("rex:b1", "pi", "rex:b1", "rex:ws:s1", "rex:tab:t1"),
              // Unique Rex Claude agent (PID 202)
              sampleAgent("rex:b2", "claude", "rex:b2", "rex:ws:s1", "rex:tab:t1"),
            ],
          };
        }
        if (method === "pane.process_info") {
          const paneId = (params as Record<string, unknown>).pane_id;
          return {
            type: "pane_process_info",
            process_info: paneId === "rex:b1"
              ? { pane_id: "rex:b1", tty: "/dev/pts/1", shell_pid: 100, foreground_process_group_id: 101, foreground_processes: [] }
              : { pane_id: "rex:b2", tty: "/dev/pts/6", shell_pid: 200, foreground_process_group_id: 202, foreground_processes: [] },
          };
        }
        if (method === "agent.prompt") return { type: "agent_prompted", target: (params as Record<string, unknown>).target };
        if (method === "workspace.create") return { type: "workspace_created", workspace: { workspace_id: "rex:ws:new" } };
        throw new Error(`unexpected rex ${method}`);
      },
    });
    const tmux = mockBackend({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
      request: async (method, params) => {
        calls.push(`tmux:${method}`);
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:ws:$0", label: "dev", number: 1, focused: false, agent_status: "idle" }] };
        if (method === "agent.list") {
          return {
            type: "agent_list",
            agents: [
              // Same PID 202 + tty /dev/pts/6 as rex:b2 -> deduplicated in favor of Rex!
              sampleAgent("tmux:%1", "claude", "tmux:%1", "tmux:ws:$0", "tmux:tab:@0"),
              // Unique tmux Codex agent (PID 303)
              sampleAgent("tmux:%2", "codex", "tmux:%2", "tmux:ws:$0", "tmux:tab:@0"),
            ],
          };
        }
        if (method === "pane.process_info") {
          const paneId = (params as Record<string, unknown>).pane_id;
          return {
            type: "pane_process_info",
            process_info: paneId === "tmux:%1"
              ? { pane_id: "tmux:%1", tty: "/dev/pts/6", shell_pid: 200, foreground_process_group_id: 202, foreground_processes: [] }
              : { pane_id: "tmux:%2", tty: "/dev/pts/9", shell_pid: 300, foreground_process_group_id: 303, foreground_processes: [] },
          };
        }
        if (method === "agent.prompt") return { type: "agent_prompted", target: (params as Record<string, unknown>).target };
        if (method === "workspace.create") return { type: "workspace_created", workspace: { workspace_id: "tmux:ws:new" } };
        throw new Error(`unexpected tmux ${method}`);
      },
    });

    const composite = createCompositeBackend({ mode: "auto", herdrCore, rex, tmux });
    expect(composite.herdrCoreEnabled).toBe(true);
    expect(composite.rexEnabled).toBe(true);
    expect(composite.tmuxEnabled).toBe(true);

    // Workspaces renumbered sequentially: herdr-core (1), Rex (2), tmux (3)
    const ws = (await composite.request("workspace.list")) as { workspaces: Array<{ workspace_id: string; number: number }> };
    expect(ws.workspaces.map((w) => [w.workspace_id, w.number])).toEqual([
      ["hc:ws:default", 1],
      ["rex:ws:s1", 2],
      ["tmux:ws:$0", 3],
    ]);

    // Dedup priority: herdr-core (hc:t1) > Rex (rex:b2) > tmux (tmux:%2)
    const agents = (await composite.request("agent.list")) as { agents: Array<{ pane_id: string }> };
    expect(agents.agents.map((a) => a.pane_id)).toEqual(["hc:t1", "rex:b2", "tmux:%2"]);

    // Prefix routing
    calls.length = 0;
    await composite.request("agent.prompt", { target: "hc:t1", text: "hi hc" });
    await composite.request("agent.prompt", { target: "rex:b2", text: "hi rex" });
    await composite.request("agent.prompt", { target: "tmux:%2", text: "hi tmux" });
    expect(calls).toEqual(["hc:agent.prompt", "rex:agent.prompt", "tmux:agent.prompt"]);

    // Creation fallback: herdr-core fails -> prefers attachable tmux before unattachable Rex
    const created = (await composite.request("workspace.create", { cwd: "/tmp" })) as { workspace: { workspace_id: string } };
    expect(created.workspace.workspace_id).toBe("tmux:ws:new");

    // Health surfaces all 3 modern backends (no legacy herdr field)
    const health = await composite.checkHealth();
    expect(health).toEqual({
      mode: "auto",
      herdrCore: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "0.1.23", terminals: 1, error: null },
      rex: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "0.4.0", sessions: 1, error: null },
      tmux: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "3.4", sessions: 1, error: null },
    });

    // Overview RPC + openMuxTerminal with herdr-core
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "herdr-core" }),
        harnesses,
        herdrCoreClient: herdrCore,
        findHerdrCore: async () => "/home/u/.local/bin/herdr-core",
        paseoUsageGuard: async () => ({ configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null }),
        companionStatus: async () => ({ state: "current" }),
      } satisfies ManagementDeps,
    );
    stops.push(stop);

    const noChats = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };
    const hcDiag = diagnosticsSchema.parse(await handlers.get("mux.diagnostics")!({}, { paseo: noChats }));
    expect(hcDiag.backends?.herdrCore).toEqual({
      enabled: true,
      available: true,
      reason: "ready",
      configured: true,
      wasAvailable: true,
      version: "0.1.23",
      terminals: 1,
      error: null,
    });

    const createTerminal = vi.fn(async () => ({}));
    const paseo = { workspaces: { open: async () => ({ id: "ws-hc", terminals: { create: createTerminal } }) } } as never;
    await openMuxTerminal(paseo, { cwd: "/tmp", attach: null, name: "herdr-core: claude", terminalId: "hc:t6" });
    expect(createTerminal).toHaveBeenCalledWith({
      name: "herdr-core: claude",
      command: "herdr-core",
      args: ["attach", "t6"],
    });
  });

  it("composes real HerdrCoreClient + real RexClient + real TmuxClient end-to-end (100% offline mocked sockets/runners)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tri-composite-"));
    const hcSocket = join(dir, "default.sock");
    const hcSent: Array<{ terminal: string; text: string }> = [];
    const tmuxSent: string[][] = [];
    const hcSockets: Array<{ destroy(): void }> = [];
    const hcServer = createServer((conn) => {
      hcSockets.push(conn);
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
          let result: unknown = {};
          if (msg.method === "hello") {
            result = { generation: 1, version: "0.1.23", features: ["events", "status"] };
          } else if (msg.method === "server.status") {
            result = { version: "0.1.23", live: 1 };
          } else if (msg.method === "terminal.list") {
            result = {
              terminals: [
                {
                  address: "t6",
                  name: "claude-hc",
                  pid: 6000,
                  cwd: "/work/hc",
                  state: "live",
                  turn: 4,
                  title: "Claude",
                  labels: { "herdr.space": "s1", "herdr.tab": "tab1" },
                  foreground: { pid: 6001, name: "claude", argv: ["claude"], cwd: "/work/hc" },
                  status: { app: "claude-code", state: "done" },
                },
              ],
            };
          } else if (msg.method === "terminal.get") {
            result = {
              address: "t6",
              name: "claude-hc",
              pid: 6000,
              cwd: "/work/hc",
              state: "live",
              turn: 4,
              title: "Claude",
              labels: { "herdr.space": "s1", "herdr.tab": "tab1" },
              foreground: { pid: 6001, name: "claude", argv: ["claude"], cwd: "/work/hc" },
              status: { app: "claude-code", state: "done" },
            };
          } else if (msg.method === "doc.get") {
            result = { doc: { spaces: [{ id: "s1", name: "Main", tabs: [{ id: "tab1", name: "Agents" }] }] } };
          } else if (msg.method === "terminal.send") {
            hcSent.push({ terminal: String(msg.params?.terminal), text: String(msg.params?.text) });
            result = { ok: true };
          }
          conn.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
        }
      });
    });
    await new Promise<void>((resolve) => hcServer.listen(hcSocket, resolve));

    try {
      const SEP = TMUX_FIELD_SEP;
      const tmuxClient = createTmuxClient({
        promptEnterDelayMs: 0,
        execTmux: async (args) => {
          if (args[0] === "-V") return { stdout: "tmux 3.4\n", stderr: "" };
          if (args[0] === "list-sessions") return { stdout: [`$0`, "tmux-dev", "1", "1"].join(SEP) + "\n", stderr: "" };
          if (args[0] === "list-windows") return { stdout: [`@0`, "$0", "0", "win", "1", "1"].join(SEP) + "\n", stderr: "" };
          if (args[0] === "list-panes") return { stdout: ["%9", "$0", "tmux-dev", "@0", "win", "0", "1", "/work/tmux", "9000", "/dev/pts/9", "codex", "codex-tmux"].join(SEP) + "\n", stderr: "" };
          if (args[0] === "capture-pane") return { stdout: "codex> \n", stderr: "" };
          if (args[0] === "send-keys") {
            tmuxSent.push([...args]);
            return { stdout: "", stderr: "" };
          }
          throw new Error(`unexpected tmux args: ${args.join(" ")}`);
        },
        inspectProcess: async () => ({
          pane_id: "tmux:%9",
          tty: "/dev/pts/9",
          shell_pid: 9000,
          foreground_process_group_id: 9001,
          foreground_processes: [{ pid: 9001, ppid: 9000, pgid: 9001, name: "codex", command: "codex", argv: ["codex"] }],
        }),
      });
      const rexCalls: Array<{ args: readonly string[]; stdin?: string }> = [];
      const rexClient = createRexClient({
        home: dir,
        hookStateDir: join(dir, "rex-hooks"),
        env: {},
        execRex: async (args, opts) => {
          rexCalls.push({ args: [...args], stdin: opts?.stdin });
          const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
          const cmd = rest[0];
          if (cmd === "version") return { stdout: JSON.stringify({ rex_version: "0.5.2" }), stderr: "" };
          if (cmd === "server" && rest[1] === "status") {
            return { stdout: JSON.stringify({ rex_version: "0.5.2", session_count: 1 }), stderr: "" };
          }
          if (cmd === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "rex-main" }] }), stderr: "" };
          }
          if (cmd === "window" && rest[1] === "ls") {
            return { stdout: JSON.stringify({ windows: [{ window_id: "window:w-1", session_id: "session:s-1", label: "Agents", index: 0, active: true }] }), stderr: "" };
          }
          if (cmd === "block" && rest[1] === "ls") {
            return {
              stdout: JSON.stringify({
                blocks: [
                  { block_id: "block:b-pi", session_id: "session:s-1", window_id: "window:w-1", creator_name: "com.superlogical.terminal", index: 0, focused: true },
                ],
              }),
              stderr: "",
            };
          }
          if (cmd === "block" && rest[1] === "call") {
            const method = rest[rest.indexOf("-b") + 2];
            if (method === "pwd") return { stdout: JSON.stringify("file://host/work/rex"), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify("pi"), stderr: "" };
            if (method === "program_status") return { stdout: JSON.stringify({ state: "idle", app: "pi" }), stderr: "" };
            if (method === "program_resume_records") return { stdout: JSON.stringify({ records: [] }), stderr: "" };
            if (method === "process") {
              return { stdout: JSON.stringify({ shell_pid: 7000, tty: "/dev/pts/7", foreground: { pid: 7001, name: "pi", argv: ["pi"], cwd: "/work/rex" } }), stderr: "" };
            }
          }
          return { stdout: "", stderr: "" };
        },
      });
      const hcClient = createHerdrCoreClient({
        socketPath: hcSocket,
        home: dir,
        stateDir: join(dir, "hc-state"),
        hookStateDir: join(dir, "hc-hooks"),
        resolveTty: async () => "/dev/pts/6",
      });

      const composite = createCompositeBackend({ mode: "auto", herdrCore: hcClient, rex: rexClient, tmux: tmuxClient });
      const health = await composite.checkHealth();
      expect(health).toEqual({
        mode: "auto",
        herdrCore: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "0.1.23", terminals: 1, error: null },
        rex: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "0.5.2", sessions: 1, error: null },
        tmux: { enabled: true, available: true, reason: "ready", configured: false, wasAvailable: true, version: "3.4", sessions: 1, error: null },
      });

      const agents = (await composite.request("agent.list")) as { agents: Array<{ pane_id: string; agent: string | null }> };
      expect(agents.agents.map((a) => `${a.pane_id}:${a.agent}`)).toEqual(["hc:t6:claude", "rex:block:b-pi:pi", "tmux:%9:codex"]);

      await composite.request("agent.prompt", { target: "hc:t6", text: "hello hc" });
      expect(hcSent).toEqual([{ terminal: "t6", text: "hello hc" }]);
      expect(hcAttachArgs("hc:t6")).toEqual(["attach", "t6"]);

      await composite.request("agent.prompt", { target: "tmux:%9", text: "hello tmux" });
      expect(tmuxSent).toContainEqual(["send-keys", "-l", "-t", "%9", "--", "hello tmux"]);
      expect(tmuxSent).toContainEqual(["send-keys", "-t", "%9", "Enter"]);
      expect(tmuxAttachArgs("tmux:%9", { workspaceId: "tmux:ws:$0", tabId: "tmux:tab:@0" })).toEqual([
        "attach-session", "-t", "$0", ";", "select-window", "-t", "@0", ";", "select-pane", "-t", "%9",
      ]);

      await composite.request("agent.prompt", { target: "rex:block:b-pi", text: "hello rex" });
      expect(
        rexCalls.some(
          (c) =>
            c.stdin === "hello rex" ||
            (c.args.includes("block.event") && c.args.some((a) => a.includes("hello rex"))),
        ),
      ).toBe(true);
    } finally {
      for (const s of hcSockets) s.destroy();
      await new Promise<void>((resolve) => hcServer.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("checkBackendStatus keeps dedicated providers available on herdr-core, Rex, and tmux without optional hooks", async () => {
    const notInstalled = (target: string) => ({
      type: "integration_list" as const,
      integrations: [{ target, label: target, command: target, available: true, state: "not_installed" as const }],
    });

    const hcStatus = await checkBackendStatus(
      {
        ping: async () => ({ type: "pong", version: "0.1.23", protocol: 1, capabilities: { backend: "herdr-core" } }),
        integrationList: async () => notInstalled("claude"),
      },
      "claude",
    );
    expect(hcStatus.available).toBe(true);
    expect(hcStatus.diagnostic).toContain("Optional herdr-core session hook");

    const rexStatus = await checkBackendStatus(
      {
        ping: async () => ({ type: "pong", version: "0.4.0", protocol: 1, capabilities: { backend: "rex" } }),
        integrationList: async () => notInstalled("codex"),
      },
      "codex",
    );
    expect(rexStatus.available).toBe(true);
    expect(rexStatus.diagnostic).toContain("Optional rex session hook");

    const tmuxStatus = await checkBackendStatus(
      {
        ping: async () => ({ type: "pong", version: "3.4", protocol: 1, capabilities: { backend: "tmux" } }),
        integrationList: async () => notInstalled("antigravity-cli"),
      },
      "antigravity-cli",
    );
    expect(tmuxStatus.available).toBe(true);
    expect(tmuxStatus.diagnostic).toContain("Optional tmux session hook");

    // CompositeBackend when only herdr-core is up -> propagates backend capability -> available: true
    const hcOnlyComposite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        ping: async () => ({ type: "pong", version: "0.1.23", protocol: 1 }),
        request: async (method) => (method === "integration.list" ? notInstalled("pi") : {}),
      }),
      rex: mockBackend({ ping: async () => { throw new Error("rex missing"); } }),
      tmux: mockBackend({ ping: async () => { throw new Error("tmux missing"); } }),
    });
    const compositeStatus = await checkBackendStatus(hcOnlyComposite, "pi");
    expect(compositeStatus.available).toBe(true);
    expect(compositeStatus.diagnostic).toContain("Optional herdr-core session hook");

    // No backend answers ping -> unavailable, naming the failure
    const downStatus = await checkBackendStatus(
      {
        ping: async () => { throw new Error("connect ENOENT"); },
        integrationList: async () => notInstalled("claude"),
      },
      "claude",
    );
    expect(downStatus.available).toBe(false);
    expect(downStatus.diagnostic).toContain("No terminal backend is reachable");
  });

  it("piAdapter falls back gracefully to backend prompt/esc when backend capabilities support guarded writes, not by pane-id prefix (#326)", async () => {
    const pid = process.pid;
    const ref = { kind: "id" as const, value: "01a236fc-c5d8-7246-b655-79ae266be8ec" };
    const procInfo = {
      pane_id: "hc:t7",
      tty: "/dev/pts/7",
      shell_pid: pid,
      foreground_process_group_id: pid,
      foreground_processes: [{ pid, ppid: 1, pgid: pid, name: "pi", command: "pi", argv: ["pi"] }],
    };
    const fallbackCaps: BackendCapabilities = {
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach: true,
      ansiScreenRead: false,
    };
    const atomicCaps: BackendCapabilities = {
      ...fallbackCaps,
      guardedWrite: "atomic",
    };
    const noFallbackCaps: BackendCapabilities = {
      closePane: false,
      processIdentity: { local: false, remote: false },
      guardedWrite: "none",
      terminalAttach: false,
      ansiScreenRead: false,
    };

    // On a backend with guardedWrite !== "none" without any /tmp/pi-input-<pid>/sock: reported as degraded (not ready)
    expect(await piAdapter.inputReachable!(pid, { paneId: "hc:t7", terminalId: "hc:t7", capabilities: fallbackCaps })).toBe("degraded");
    const hcIdentity = await piAdapter.inspectInput({
      pid,
      ref,
      pane: { paneId: "hc:t7", terminalId: "hc:t7", process: procInfo },
      capabilities: fallbackCaps,
    });
    expect(hcIdentity.pid).toBe(pid);
    expect(hcIdentity.instanceId.startsWith("backend:")).toBe(true);
    expect(hcIdentity.degraded).toMatchObject({
      title: expect.stringMatching(/degraded/i),
      description: expect.stringMatching(/draft/i),
    });

    const emptyPiScreen = [
      "Assistant: Done.",
      "────────────────────────────────────────",
      "",
      "────────────────────────────────────────",
      "~/repo (main)",
    ].join("\n");
    const reqCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const fakeReq = async (method: string, params?: Record<string, unknown>) => {
      reqCalls.push({ method, params });
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: String(params?.pane_id ?? "hc:t7"), text: emptyPiScreen } };
      }
      if (method === "agent.prompt") {
        const targetId = String(params?.target ?? "hc:t7");
        return {
          type: "agent_prompted",
          agent: {
            ...sampleAgent(targetId, "pi", targetId, "hc:ws:default", "hc:tab:default:1"),
            agent_session: { kind: ref.kind, value: ref.value, source: "hc:pi", agent: "pi" },
          },
        };
      }
      if (method === "pane.send_keys") return { type: "ok" };
      throw new Error(`unexpected ${method}`);
    };

    const delivery = await piAdapter.submitPrompt(
      { pid, ref, instanceId: hcIdentity.instanceId, paneId: "hc:t7", terminalId: "hc:t7" },
      "hello pi",
      { signal: new AbortController().signal, request: mockBackendRequest(fakeReq), capabilities: () => fallbackCaps },
    );
    expect(delivery).toEqual({ type: "accepted" });
    expect(reqCalls.find((call) => call.method === "agent.prompt")).toEqual({
      method: "agent.prompt",
      params: { target: "hc:t7", text: "hello pi", expected_pid: pid },
    });

    const interruptRes = await piAdapter.interrupt!(
      { pid, ref, instanceId: hcIdentity.instanceId },
      new AbortController().signal,
    );
    expect(interruptRes).toEqual({ type: "fallback", keys: ["esc"] });

    await expect(piAdapter.readConfig!({ pid, ref, instanceId: hcIdentity.instanceId })).rejects.toThrow(/companion/i);
    const cfgRes = await piAdapter.configure!({ pid, ref, instanceId: hcIdentity.instanceId }, { model: "x" });
    expect(cfgRes).toMatchObject({
      type: "rejected",
      code: "companion_unavailable",
      message: expect.stringMatching(/HC_TERMINAL_ID.*REX_BLOCK.*TMUX_PANE/),
    });

    // On Rex (rex:b7), tmux (tmux:%7), AND a custom non-prefixed pane ID ("custom:p9") whose backend declares guardedWrite:
    // all fall back cleanly based purely on capabilities.
    for (const [paneId, caps] of [
      ["rex:b7", fallbackCaps],
      ["tmux:%7", fallbackCaps],
      ["custom:p9", atomicCaps],
    ] as const) {
      expect(await piAdapter.inputReachable!(pid, { paneId, terminalId: paneId, capabilities: caps })).toBe("degraded");
      const identity = await piAdapter.inspectInput({
        pid,
        ref,
        pane: { paneId, terminalId: paneId, process: { ...procInfo, pane_id: paneId } },
        capabilities: caps,
      });
      expect(identity.instanceId.startsWith("backend:")).toBe(true);
      expect(identity.degraded).toBeDefined();
    }

    // Even without a `backend:` instanceId, submitPiPrompt routes a custom pane ID via capabilities (never prefix).
    reqCalls.length = 0;
    const customSubmit = await piAdapter.submitPrompt(
      { pid, ref, instanceId: "non-backend-token", paneId: "custom:p9", terminalId: "custom:p9" },
      "hello custom backend",
      { signal: new AbortController().signal, request: mockBackendRequest(fakeReq), capabilities: () => atomicCaps },
    );
    expect(customSubmit).toEqual({ type: "accepted" });
    expect(reqCalls.find((call) => call.method === "agent.prompt")).toEqual({
      method: "agent.prompt",
      params: { target: "custom:p9", text: "hello custom backend", expected_pid: pid },
    });

    // When backend capabilities declare guardedWrite: "none" (or are absent), EVEN hc:/tmux:/rex: panes stay strict read-only!
    for (const paneId of ["pane-1", "hc:t7", "tmux:%7", "rex:b7"]) {
      expect(await piAdapter.inputReachable!(pid, { paneId, terminalId: paneId, capabilities: noFallbackCaps })).toBe("readonly");
      expect(await piAdapter.inputReachable!(pid, { paneId, terminalId: paneId })).toBe("readonly");
      await expect(
        piAdapter.inspectInput({
          pid,
          ref,
          pane: { paneId, terminalId: paneId, process: { ...procInfo, pane_id: paneId } },
          capabilities: noFallbackCaps,
        }),
      ).rejects.toThrow(/No private Pi input socket/i);
    }

    // Remote panes: this host can't see their companion, so input mode is unknown and no local remedy is suggested.
    expect(await piAdapter.inputReachable!(pid, { paneId: "hc:box/t7", terminalId: "hc:box/t7", capabilities: fallbackCaps })).toBeNull();
    expect(await piAdapter.inputReachable!(pid, { paneId: "rex:host/block:b7", terminalId: "rex:host/block:b7", capabilities: fallbackCaps })).toBeNull();
    const remoteIdentity = await piAdapter.inspectInput({
      pid,
      ref,
      pane: { paneId: "hc:box/t7", terminalId: "hc:box/t7", process: { ...procInfo, pane_id: "hc:box/t7" } },
      capabilities: fallbackCaps,
    });
    expect(remoteIdentity.instanceId.startsWith("backend:")).toBe(true);
    expect(remoteIdentity.degraded?.description).toMatch(/another machine/);
    expect(remoteIdentity.degraded?.description).not.toMatch(/\/reload/);
    // A remote pid is never looked up in local /proc: one with no local process still validates, one colliding with a local pid
    // gets no local start time.
    const absentPid = 2_147_483_000;
    const absentIdentity = await piAdapter.inspectInput({
      pid: absentPid,
      ref,
      pane: { paneId: "rex:host/block:b7", terminalId: "rex:host/block:b7", process: { ...procInfo, pane_id: "rex:host/block:b7" } },
      capabilities: fallbackCaps,
    });
    expect(absentIdentity).toMatchObject({ pid: absentPid, instanceId: `backend:remote:host:${absentPid}` });
    expect(remoteIdentity.instanceId).toBe(`backend:remote:box:${pid}`);
    // Remote pane with guardedWrite: "none" is refused even when pane ID has an `hc:` prefix.
    await expect(
      piAdapter.inspectInput({
        pid,
        ref,
        pane: { paneId: "hc:box/t7", terminalId: "hc:box/t7", process: { ...procInfo, pane_id: "hc:box/t7" } },
        capabilities: noFallbackCaps,
      }),
    ).rejects.toThrow(/local input companion/i);
    await expect(
      piAdapter.inspectInput({ pid, ref, pane: { paneId: "pane-1", terminalId: "term-1", process: { ...procInfo, pane_id: "pane-1" } } }),
    ).rejects.toThrow(/No private Pi input socket/i);
  });

  it("refuses degraded Pi fallback submit when a terminal draft is visible and tailors configure() hint to install state", async () => {
    const emptyBox = [
      "────────────────────────────────────────",
      "█",
      "────────────────────────────────────────",
      "~/repo",
    ].join("\n");
    const draftBox = [
      "────────────────────────────────────────",
      "half-typed user prompt in terminal",
      "────────────────────────────────────────",
      "~/repo",
    ].join("\n");
    const scrollDraftBox = [
      "──── ↑ 2 more ──────────────────────────",
      "\u001b[36mcontinued draft line\u001b[0m",
      "────────────────────────────────────────",
      "~/repo",
    ].join("\n");

    expect(detectPiScreenDraft(emptyBox)).toBe("empty");
    expect(detectPiScreenDraft(draftBox)).toBe("draft");
    expect(detectPiScreenDraft(scrollDraftBox)).toBe("draft");
    expect(detectPiScreenDraft("pi> unfinished text")).toBe("draft");
    expect(detectPiScreenDraft("pi> ")).toBe("empty");
    expect(detectPiScreenDraft("> markdown blockquote")).toBe("unknown");
    // Slash/@file autocomplete renders below the editor box, pushing it far from the screen bottom.
    const autocompleteDraftBox = [
      "────────────────────────────────────────",
      "/mo",
      "────────────────────────────────────────",
      "  /model     Select model",
      "  /mode      Toggle mode",
      "  /more-a    a",
      "  /more-b    b",
      "  /more-c    c",
      "  /more-d    d",
      "~/repo",
      "claude-opus · 12%",
    ].join("\n");
    expect(detectPiScreenDraft(autocompleteDraftBox)).toBe("draft");

    const ref = { kind: "id" as const, value: "01a236fc-c5d8-7246-b655-79ae266be8ec" };
    const calls: string[] = [];
    const draftReq = async (method: string) => {
      calls.push(method);
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t7", text: draftBox } };
      throw new Error(`unexpected ${method}`);
    };
    const rejected = await piAdapter.submitPrompt(
      { pid: process.pid, ref, instanceId: "backend:test", paneId: "hc:t7", terminalId: "hc:t7" },
      "remote prompt",
      { signal: new AbortController().signal, request: mockBackendRequest(draftReq) },
    );
    expect(rejected).toMatchObject({ type: "rejected", message: expect.stringMatching(/unsent draft/i) });
    expect(calls).toEqual(["pane.read"]);

    // configure() distinguishes missing vs already-installed companion in degraded fallback mode.
    const prevDir = process.env.PI_CODING_AGENT_DIR;
    const tmp = await mkdtemp(join(tmpdir(), "pi-cfg-hint-"));
    try {
      process.env.PI_CODING_AGENT_DIR = join(tmp, "missing-profile");
      const missingRes = await piAdapter.configure!({ pid: process.pid, ref, instanceId: "backend:test" }, { model: "x" });
      expect(missingRes).toMatchObject({
        type: "rejected",
        code: "companion_unavailable",
        message: expect.stringMatching(/Install or update.*HC_TERMINAL_ID.*REX_BLOCK.*TMUX_PANE/i),
      });

      const profile = join(tmp, "installed-profile");
      await mkdir(profile, { recursive: true });
      await installPiCompanion({ env: { PI_CODING_AGENT_DIR: profile }, home: tmp });
      process.env.PI_CODING_AGENT_DIR = profile;
      const installedRes = await piAdapter.configure!({ pid: process.pid, ref, instanceId: "backend:test" }, { model: "x" });
      expect(installedRes).toMatchObject({
        type: "rejected",
        code: "companion_unavailable",
        message: expect.stringMatching(/installed but not active.*\/reload.*reopen/i),
      });
    } finally {
      if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevDir;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reloadPiCompanion guards unsent drafts, sends /reload on empty editor, branches on capabilities, and polls until current (#326)", async () => {
    const emptyBox = ["────────────────────", "", "────────────────────"].join("\n");
    const draftBox = ["────────────────────", "half typed prompt", "────────────────────"].join("\n");
    const fallbackCaps = (): BackendCapabilities => ({
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach: true,
      ansiScreenRead: false,
    });
    const noFallbackCaps = (): BackendCapabilities => ({
      closePane: false,
      processIdentity: { local: false, remote: false },
      guardedWrite: "none",
      terminalAttach: false,
      ansiScreenRead: false,
    });

    // 0. Capability gating (never pane-id prefix):
    //    - `hc:` pane with `guardedWrite: "none"` (or omitted capabilities) skips without calling backend.
    const blockedCalls: string[] = [];
    for (const caps of [noFallbackCaps, undefined]) {
      const refused = await reloadPiCompanion(
        { terminalId: "hc:t1", paneId: "hc:t1", pid: 1234, ref: null },
        {
          signal: new AbortController().signal,
          ...(caps ? { capabilities: caps } : {}),
          request: mockBackendRequest(async (method) => {
            blockedCalls.push(method);
            return {};
          }),
        },
        { probe: async () => ({ reachable: false, current: false }), pollMs: 5, timeoutMs: 50 },
      );
      expect(refused).toEqual({ status: "skipped", reason: "This terminal backend cannot deliver /reload." });
    }
    expect(blockedCalls).toEqual([]);

    //    - Custom non-prefixed pane ID with `guardedWrite: "best-effort"` delivers /reload cleanly.
    const customSent: Array<{ method: string; params: unknown }> = [];
    let customProbes = 0;
    const customReloaded = await reloadPiCompanion(
      { terminalId: "custom:p9", paneId: "custom:p9", pid: 1234, ref: null },
      {
        signal: new AbortController().signal,
        capabilities: fallbackCaps,
        request: mockBackendRequest(async (method, params) => {
          customSent.push({ method, params });
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "custom:p9", text: emptyBox } };
          if (method === "agent.prompt") return { delivered: true };
          return {};
        }),
      },
      {
        probe: async () => {
          customProbes += 1;
          return customProbes >= 2 ? { reachable: true, current: true } : { reachable: false, current: false };
        },
        pollMs: 5,
        timeoutMs: 200,
      },
    );
    expect(customReloaded).toEqual({ status: "reloaded" });
    expect(customSent).toEqual([
      { method: "pane.read", params: { pane_id: "custom:p9", source: "visible", lines: 25, strip_ansi: true } },
      { method: "agent.prompt", params: { target: "custom:p9", text: "/reload", expected_pid: 1234 } },
    ]);

    // 1. Unsent terminal draft -> skipped, never calls agent.prompt.
    const draftCalls: string[] = [];
    const skipped = await reloadPiCompanion(
      { terminalId: "hc:t1", paneId: "hc:t1", pid: 1234, ref: null },
      {
        signal: new AbortController().signal,
        capabilities: fallbackCaps,
        request: mockBackendRequest(async (method) => {
          draftCalls.push(method);
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: draftBox } };
          return { delivered: true };
        }),
      },
      { probe: async () => ({ reachable: false, current: false }), pollMs: 5, timeoutMs: 50 },
    );
    expect(skipped).toMatchObject({ status: "skipped", reason: expect.stringMatching(/unsent draft/i) });
    expect(draftCalls).toEqual(["pane.read"]);

    // 2. Empty editor -> sends /reload via agent.prompt and polls until companion reports current.
    const sent: Array<{ method: string; params: unknown }> = [];
    let probeCalls = 0;
    const reloaded = await reloadPiCompanion(
      { terminalId: "hc:t1", paneId: "hc:t1", pid: 1234, ref: null },
      {
        signal: new AbortController().signal,
        capabilities: fallbackCaps,
        request: mockBackendRequest(async (method, params) => {
          sent.push({ method, params });
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: emptyBox } };
          if (method === "agent.prompt") return { delivered: true };
          return {};
        }),
      },
      {
        probe: async () => {
          probeCalls += 1;
          return probeCalls >= 3 ? { reachable: true, current: true } : { reachable: false, current: false };
        },
        pollMs: 5,
        timeoutMs: 200,
      },
    );
    expect(reloaded).toEqual({ status: "reloaded" });
    expect(sent).toEqual([
      { method: "pane.read", params: { pane_id: "hc:t1", source: "visible", lines: 25, strip_ansi: true } },
      { method: "agent.prompt", params: { target: "hc:t1", text: "/reload", expected_pid: 1234 } },
    ]);

    // 3. Already current -> short-circuits without sending /reload.
    const noCalls: string[] = [];
    const already = await reloadPiCompanion(
      { terminalId: "hc:t1", paneId: "hc:t1", pid: 1234, ref: null },
      {
        signal: new AbortController().signal,
        capabilities: fallbackCaps,
        request: mockBackendRequest(async (method) => {
          noCalls.push(method);
          return {};
        }),
      },
      { probe: async () => ({ reachable: true, current: true }), pollMs: 5, timeoutMs: 50 },
    );
    expect(already).toEqual({ status: "reloaded" });
    expect(noCalls).toEqual([]);

    // 4. Timeout after /reload -> reports failed without throwing.
    const timedOut = await reloadPiCompanion(
      { terminalId: "tmux:%1", paneId: "tmux:%1", pid: 1234, ref: null },
      {
        signal: new AbortController().signal,
        capabilities: fallbackCaps,
        request: mockBackendRequest(async (method, params) => {
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: emptyBox } };
          if (method === "agent.prompt") {
            expect(params).toEqual({ target: "tmux:%1", text: "/reload", expected_pid: 1234 });
            return { delivered: true };
          }
          return {};
        }),
      },
      { probe: async () => ({ reachable: false, current: false }), pollMs: 5, timeoutMs: 20 },
    );
    expect(timedOut).toMatchObject({ status: "failed", reason: expect.stringMatching(/did not connect/i) });

    // 5. Non-tmux backends (herdr-core & Rex) pass expected_pid on /reload, /new, and degraded submitPrompt,
    //    and treat BackendError("process_changed") as a definite pre-write rejection (never uncertain).
    for (const paneId of ["hc:t9", "rex:block:b-pi"]) {
      const seen: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const rejectProcessChanged = mockBackendRequest(async (method, params) => {
        seen.push({ method, params });
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: emptyBox } };
        if (method === "agent.prompt") {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
        return {};
      });

      const reloadRes = await reloadPiCompanion(
        { terminalId: paneId, paneId, pid: 7777, ref: null },
        { signal: new AbortController().signal, capabilities: fallbackCaps, request: rejectProcessChanged },
        { probe: async () => ({ reachable: false, current: false }), pollMs: 5, timeoutMs: 20 },
      );
      expect(reloadRes).toEqual({ status: "skipped", reason: "The foreground process in the terminal changed" });

      const resetRes = await piAdapter.submitInProcessReset!(
        { pid: 7777, ref: null, instanceId: `backend:${paneId}`, paneId, terminalId: paneId },
        { signal: new AbortController().signal, capabilities: fallbackCaps, request: rejectProcessChanged },
      );
      expect(resetRes).toEqual({ type: "rejected", message: "The foreground process in the terminal changed" });

      const promptRes = await piAdapter.submitPrompt(
        { pid: 7777, ref: null, instanceId: `backend:${paneId}`, paneId, terminalId: paneId },
        "hello pi",
        { signal: new AbortController().signal, capabilities: fallbackCaps, request: rejectProcessChanged },
      );
      expect(promptRes).toEqual({ type: "rejected", message: "The foreground process in the terminal changed" });

      expect(seen.filter((entry) => entry.method === "agent.prompt").map((entry) => entry.params)).toEqual([
        { target: paneId, text: "/reload", expected_pid: 7777 },
        { target: paneId, text: "/new", expected_pid: 7777 },
        { target: paneId, text: "hello pi", expected_pid: 7777 },
      ]);
    }
  });

  it("passes pane.send_text bracketed:true through to herdr-core, Rex, and tmux", async () => {
    const seen: Record<string, Record<string, unknown>> = {};
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (_method, params) => { seen.hc = params as Record<string, unknown>; return { type: "ok" }; },
      }),
      rex: mockBackend({
        request: async (_method, params) => { seen.rex = params as Record<string, unknown>; return { type: "ok" }; },
      }),
      tmux: mockBackend({
        request: async (_method, params) => { seen.tmux = params as Record<string, unknown>; return { type: "ok" }; },
      }),
    });

    await composite.request("pane.send_text", { pane_id: "hc:t1", text: "/tmp/a.png", bracketed: true, expected_pid: 101 });
    await composite.request("pane.send_text", { pane_id: "rex:b1", text: "/tmp/a.png", bracketed: true, expected_pid: 202 });
    await composite.request("pane.send_text", { pane_id: "tmux:%0", text: "/tmp/a.png", bracketed: true, expected_pid: 303 });

    expect(seen.hc).toEqual({ pane_id: "hc:t1", text: "/tmp/a.png", bracketed: true, expected_pid: 101 });
    expect(seen.rex).toEqual({ pane_id: "rex:b1", text: "/tmp/a.png", bracketed: true, expected_pid: 202 });
    expect(seen.tmux).toEqual({ pane_id: "tmux:%0", text: "/tmp/a.png", bracketed: true, expected_pid: 303 });
  });

  it("never deduplicates panes on different hosts even when PID matches and tty is null", async () => {
    const localHcPane = {
      pane_id: "hc:t1",
      terminal_id: "hc:t1",
      workspace_id: "hc:ws:default",
      tab_id: "hc:tab:default:main",
      focused: true,
      number: 1,
      cwd: "/Users/yue",
      foreground_cwd: "/Users/yue",
      restore_error: null,
      label: "local",
      agent: "pi",
      title: "local",
      terminal_title: "local",
      terminal_title_stripped: "local",
      display_agent: "pi",
      agent_status: "idle",
      state_labels: {},
      tokens: {},
      agent_session: null,
      scroll: null,
      revision: 1,
    };
    const remoteRexPane = {
      ...localHcPane,
      pane_id: "rex:yue@100.112.26.64/block:b-1",
      terminal_id: "rex:yue@100.112.26.64/block:b-1",
      workspace_id: "rex:yue@100.112.26.64/session:s-1",
      tab_id: "rex:yue@100.112.26.64/window:w-1",
      label: "remote",
    };

    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method) => {
          if (method === "pane.list") return { type: "pane_list", panes: [localHcPane] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: { pane_id: "hc:t1", shell_pid: 4200, foreground_process_group_id: 4200, tty: null, foreground_processes: [] },
            };
          }
          throw new Error(`unexpected ${method}`);
        },
      }),
      rex: mockBackend({
        request: async (method) => {
          if (method === "pane.list") return { type: "pane_list", panes: [remoteRexPane] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "rex:yue@100.112.26.64/block:b-1",
                shell_pid: 4200,
                foreground_process_group_id: 4200,
                tty: null,
                foreground_processes: [],
              },
            };
          }
          throw new Error(`unexpected ${method}`);
        },
      }),
    });

    const result = (await composite.request("pane.list", {})) as { panes: Array<{ pane_id: string }> };
    expect(result.panes.map((p) => p.pane_id)).toEqual(["hc:t1", "rex:yue@100.112.26.64/block:b-1"]);
  });

  it("reports closePane: true for herdr-core, rex, and tmux and routes pane.close by ID prefix", async () => {
    const closed: string[] = [];
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        request: async (method, params) => {
          if (method === "pane.close") { closed.push(`hc:${(params as { pane_id: string }).pane_id}`); return { type: "ok" }; }
          throw new Error(`unexpected ${method}`);
        },
      }),
      rex: mockBackend({
        request: async (method, params) => {
          if (method === "pane.close") { closed.push(`rex:${(params as { pane_id: string }).pane_id}`); return { type: "ok" }; }
          throw new Error(`unexpected ${method}`);
        },
      }),
      tmux: mockBackend({
        request: async (method, params) => {
          if (method === "pane.close") { closed.push(`tmux:${(params as { pane_id: string }).pane_id}`); return { type: "ok" }; }
          throw new Error(`unexpected ${method}`);
        },
      }),
    });

    expect(composite.capabilities().closePane).toBe(true);
    expect(composite.capabilities("hc:t1").closePane).toBe(true);
    expect(composite.capabilities("rex:block:b1").closePane).toBe(true);
    expect(composite.capabilities("tmux:%1").closePane).toBe(true);

    await composite.request("pane.close", { pane_id: "hc:t1" });
    await composite.request("pane.close", { pane_id: "rex:block:b1" });
    await composite.request("pane.close", { pane_id: "tmux:%1" });
    expect(closed).toEqual(["hc:hc:t1", "rex:rex:block:b1", "tmux:tmux:%1"]);
  });

  it("auto mode creation routing prefers attachable backends via capabilities ({rex+tmux}, {hc+rex+tmux}, {rex only}, explicit rex, and rpc-attach consistency) (#154)", async () => {
    const makeWorkspaceReply = (prefix: string, cwd: string) => ({
      type: "workspace_created" as const,
      workspace: { workspace_id: `${prefix}:ws:1` },
      tab: { tab_id: `${prefix}:tab:1` },
      root_pane: {
        pane_id: `${prefix}:p1`,
        terminal_id: `${prefix}:p1`,
        workspace_id: `${prefix}:ws:1`,
        tab_id: `${prefix}:tab:1`,
        cwd,
      },
    });
    const capsWithAttach = (terminalAttach: boolean): BackendCapabilities => ({
      closePane: true,
      processIdentity: { local: true, remote: false },
      guardedWrite: "best-effort",
      terminalAttach,
      ansiScreenRead: true,
    });

    // 1. {rex + tmux} in auto mode (no herdr-core): routes workspace.create to attachable tmux, never touching Rex.
    {
      const rexCreate = vi.fn(async () => makeWorkspaceReply("rex", "/tmp"));
      const tmuxCreate = vi.fn(async () => makeWorkspaceReply("tmux", "/tmp"));
      const rex = mockBackend({
        capabilities: () => capsWithAttach(false),
        ping: async () => ({ type: "pong", version: "0.5.0", protocol: 1 }),
        request: async (method) => {
          if (method === "workspace.create") return rexCreate();
          if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
          throw new Error(`unexpected rex ${method}`);
        },
      });
      const tmux = mockBackend({
        capabilities: () => capsWithAttach(true),
        ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
        request: async (method) => {
          if (method === "workspace.create") return tmuxCreate();
          if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
          throw new Error(`unexpected tmux ${method}`);
        },
      });

      const composite = createCompositeBackend({ mode: "auto", rex, tmux });
      const created = await composite.request("workspace.create", { cwd: "/tmp", label: "proj" });
      expect(created.workspace.workspace_id).toBe("tmux:ws:1");
      expect(tmuxCreate).toHaveBeenCalledTimes(1);
      expect(rexCreate).not.toHaveBeenCalled();

      // End-to-end via mux.workspace.create RPC: returns an attachable tmux terminal spec.
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const stop = registerManagementRpcs(
        { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
        {
          readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
          harnesses,
          rexClient: rex,
          tmuxClient: tmux,
          findTmux: async () => "/usr/bin/tmux",
          checkDirectory: async (p) => p,
        } satisfies ManagementDeps,
      );
      stops.push(stop);
      const rpcCreated = muxWorkspaceCreateRpc.output.parse(
        await handlers.get("mux.workspace.create")!({ cwd: "/tmp" }, { paseo: { agents: { list: async () => ({ entries: [] }) } } }),
      );
      expect(rpcCreated.terminalId).toBe("tmux:p1");
      expect(rpcCreated.attach).toEqual({
        command: "/usr/bin/tmux",
        args: ["attach-session", "-t", "1", ";", "select-pane", "-t", "p1"],
      });
    }

    // 2. {herdr-core + rex + tmux} in auto mode: tries herdr-core -> tmux -> rex.
    {
      const order: string[] = [];
      let hcFail = false;
      let tmuxFail = false;
      const hc = mockBackend({
        capabilities: () => ({ ...capsWithAttach(true), ansiScreenRead: false }),
        request: async (method) => {
          if (method === "workspace.create") {
            order.push("hc");
            if (hcFail) throw new Error("hc offline");
            return makeWorkspaceReply("hc", "/tmp");
          }
          throw new Error(`unexpected hc ${method}`);
        },
      });
      const rex = mockBackend({
        capabilities: () => capsWithAttach(false),
        request: async (method) => {
          if (method === "workspace.create") {
            order.push("rex");
            return makeWorkspaceReply("rex", "/tmp");
          }
          throw new Error(`unexpected rex ${method}`);
        },
      });
      const tmux = mockBackend({
        capabilities: () => capsWithAttach(true),
        request: async (method) => {
          if (method === "workspace.create") {
            order.push("tmux");
            if (tmuxFail) throw new Error("tmux offline");
            return makeWorkspaceReply("tmux", "/tmp");
          }
          throw new Error(`unexpected tmux ${method}`);
        },
      });

      const composite = createCompositeBackend({ mode: "auto", herdrCore: hc, rex, tmux });
      expect((await composite.request("workspace.create", { cwd: "/tmp" })).workspace.workspace_id).toBe("hc:ws:1");
      expect(order).toEqual(["hc"]);

      order.length = 0;
      hcFail = true;
      expect((await composite.request("workspace.create", { cwd: "/tmp" })).workspace.workspace_id).toBe("tmux:ws:1");
      expect(order).toEqual(["hc", "tmux"]);

      order.length = 0;
      tmuxFail = true;
      expect((await composite.request("workspace.create", { cwd: "/tmp" })).workspace.workspace_id).toBe("rex:ws:1");
      expect(order).toEqual(["hc", "tmux", "rex"]);
    }

    // 3. {rex only} in auto mode: falls back cleanly to Rex.
    {
      const rex = mockBackend({
        capabilities: () => capsWithAttach(false),
        request: async (method) => {
          if (method === "workspace.create") return makeWorkspaceReply("rex", "/tmp");
          throw new Error(`unexpected rex ${method}`);
        },
      });
      const composite = createCompositeBackend({ mode: "auto", rex });
      const created = await composite.request("workspace.create", { cwd: "/tmp" });
      expect(created.workspace.workspace_id).toBe("rex:ws:1");
    }

    // 4. Explicit backendMode: "rex" routes to Rex even when attachable backends are supplied.
    {
      const hcCreate = vi.fn(async () => makeWorkspaceReply("hc", "/tmp"));
      const tmuxCreate = vi.fn(async () => makeWorkspaceReply("tmux", "/tmp"));
      const rexCreate = vi.fn(async () => makeWorkspaceReply("rex", "/tmp"));
      const composite = createCompositeBackend({
        mode: "rex",
        herdrCore: mockBackend({ capabilities: () => capsWithAttach(true), request: hcCreate }),
        rex: mockBackend({ capabilities: () => capsWithAttach(false), request: rexCreate }),
        tmux: mockBackend({ capabilities: () => capsWithAttach(true), request: tmuxCreate }),
      });
      const created = await composite.request("workspace.create", { cwd: "/tmp" });
      expect(created.workspace.workspace_id).toBe("rex:ws:1");
      expect(rexCreate).toHaveBeenCalledTimes(1);
      expect(hcCreate).not.toHaveBeenCalled();
      expect(tmuxCreate).not.toHaveBeenCalled();
    }

    // 5. Capability-driven proof: inverting terminalAttach flips selection without hard-coded IDs.
    {
      const order: string[] = [];
      const composite = createCompositeBackend({
        mode: "auto",
        rex: mockBackend({
          capabilities: () => capsWithAttach(true),
          request: async () => { order.push("rex"); return makeWorkspaceReply("rex", "/tmp"); },
        }),
        tmux: mockBackend({
          capabilities: () => capsWithAttach(false),
          request: async () => { order.push("tmux"); return makeWorkspaceReply("tmux", "/tmp"); },
        }),
      });
      const created = await composite.request("workspace.create", { cwd: "/tmp" });
      expect(created.workspace.workspace_id).toBe("rex:ws:1");
      expect(order).toEqual(["rex"]);
    }

    // 6. rpc-attach.ts honors BackendCapabilities.terminalAttach consistently.
    {
      const attach = createAttachCommands(
        {
          readSettings: async () => ({ piEnabled: true }),
          harnesses,
          findTmux: async () => "/usr/bin/tmux",
          findHerdrCore: async () => "/usr/local/bin/herdr-core",
        },
        Date.now,
      );
      expect(await attach.terminalAttachFor("rex:block:b1")).toBeNull();
      expect(await attach.terminalAttachFor("tmux:%1", { workspaceId: "tmux:ws:$0" }, capsWithAttach(true))).toEqual({
        command: "/usr/bin/tmux",
        args: ["attach-session", "-t", "$0", ";", "select-pane", "-t", "%1"],
      });
      expect(await attach.terminalAttachFor("tmux:%1", { workspaceId: "tmux:ws:$0" }, capsWithAttach(false))).toBeNull();
      expect(await attach.terminalAttachFor("hc:t1", undefined, capsWithAttach(false))).toBeNull();
    }
  });

  it("checkHealth propagates optional remoteTerminals and remoteSessions separately from local counts and stays backwards compatible (QA-19)", async () => {
    const composite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        ping: async () => ({
          type: "pong",
          version: "0.2.0",
          protocol: 1,
          capabilities: { backend: "herdr-core", hcVersion: "0.2.0", liveTerminals: 7, remoteTerminals: 17 },
        }),
      }),
      rex: mockBackend({
        ping: async () => ({
          type: "pong",
          version: "1.0.1",
          protocol: 1,
          capabilities: { backend: "rex", rexVersion: "1.0.1", sessions: 2, remoteSessions: 4 },
        }),
      }),
      tmux: mockBackend({
        ping: async () => ({
          type: "pong",
          version: "3.4",
          protocol: 1,
          capabilities: { backend: "tmux", tmuxVersion: "3.4", sessions: 1 },
        }),
      }),
    });

    const health = await composite.checkHealth({ force: true });
    expect(health.herdrCore).toEqual({
      enabled: true,
      available: true,
      reason: "ready",
      configured: false,
      wasAvailable: true,
      version: "0.2.0",
      terminals: 7,
      remoteTerminals: 17,
      error: null,
    });
    expect(health.rex).toEqual({
      enabled: true,
      available: true,
      reason: "ready",
      configured: false,
      wasAvailable: true,
      version: "1.0.1",
      sessions: 2,
      remoteSessions: 4,
      error: null,
    });
    expect(health.tmux).toEqual({
      enabled: true,
      available: true,
      reason: "ready",
      configured: false,
      wasAvailable: true,
      version: "3.4",
      sessions: 1,
      error: null,
    });

    // When remote counts are absent (older daemon or cold cache), fields stay omitted rather than coerced to 0.
    const coldComposite = createCompositeBackend({
      mode: "auto",
      herdrCore: mockBackend({
        ping: async () => ({
          type: "pong",
          version: "0.2.0",
          protocol: 1,
          capabilities: { backend: "herdr-core", liveTerminals: 3 },
        }),
      }),
      rex: mockBackend({
        ping: async () => ({
          type: "pong",
          version: "1.0.1",
          protocol: 1,
          capabilities: { backend: "rex", sessions: 1 },
        }),
      }),
      tmux: mockBackend({
        ping: async () => ({
          type: "pong",
          version: "3.4",
          protocol: 1,
          capabilities: { backend: "tmux", sessions: 0 },
        }),
      }),
    });
    const coldHealth = await coldComposite.checkHealth({ force: true });
    expect(coldHealth.herdrCore?.remoteTerminals).toBeUndefined();
    expect(coldHealth.rex?.remoteSessions).toBeUndefined();
  });

  it("checkHealth preserves wasAvailable: true after a previously reachable backend drops", async () => {
    let hcOnline = true;
    const composite = createCompositeBackend({
      mode: "auto",
      healthCacheTtlMs: 0,
      herdrCore: mockBackend({
        ping: async () => {
          if (!hcOnline) {
            throw new BackendError("hc_unavailable", "connect ENOENT /tmp/hc.sock", { healthReason: "not_running" });
          }
          return { type: "pong", version: "0.2.0", protocol: 1, capabilities: { backend: "herdr-core", liveTerminals: 1 } };
        },
      }),
      tmux: mockBackend({
        ping: async () => ({ type: "pong", version: "3.4", protocol: 1, capabilities: { backend: "tmux", sessions: 1 } }),
      }),
    });

    const before = await composite.checkHealth({ force: true });
    expect(before.herdrCore).toMatchObject({ available: true, reason: "ready", wasAvailable: true });

    hcOnline = false;
    const after = await composite.checkHealth({ force: true });
    expect(after.herdrCore).toMatchObject({ available: false, reason: "not_running", wasAvailable: true });
  });

  it("threads active backend capabilities through mux.overview readInputReady and mux.companion reload (#326)", async () => {
    const pid = process.pid;
    const emptyBox = ["────────────────────", "", "────────────────────"].join("\n");
    const prompted: Array<{ target?: unknown; text?: unknown; expected_pid?: unknown }> = [];
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const server = {
      handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      }) as never,
    };
    const agents = [
      sampleAgent("custom:p1", "pi", "custom:p1", "ws:1", "tab:1"),
      sampleAgent("hc:t-readonly", "pi", "hc:t-readonly", "ws:1", "tab:1"),
    ];
    const panes = [
      samplePane("custom:p1", "custom:p1", "ws:1", "tab:1"),
      samplePane("hc:t-readonly", "hc:t-readonly", "ws:1", "tab:1"),
    ];
    const stop = registerManagementRpcs(server, {
      readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
      harnesses: [{ ...piAdapter, companionStatus: async () => ({ state: "current" as const }), installCompanion: async () => ({ state: "current" as const }) }],
      paseoUsageGuard: async () => ({ configPath: "/tmp/c.json", usageEnabled: false, safe: true, warning: null }),
      backend: {
        connect: async () => ({ version: "1.0.0" }),
        capabilities: (paneId?: string): BackendCapabilities => ({
          closePane: true,
          processIdentity: { local: true, remote: false },
          // Deliberately invert prefix expectation: custom pane supports guardedWrite, hc: pane does not.
          guardedWrite: paneId === "custom:p1" ? "best-effort" : "none",
          terminalAttach: false,
          ansiScreenRead: false,
        }),
        request: mockBackendRequest(async (method, params) => {
          if (method === "workspace.list") {
            return { type: "workspace_list", workspaces: [{ workspace_id: "ws:1", number: 1, label: "w", focused: true, agent_status: "idle" }] };
          }
          if (method === "tab.list") {
            return { type: "tab_list", tabs: [{ tab_id: "tab:1", workspace_id: "ws:1", number: 1, label: "t", focused: true, agent_status: "idle" }] };
          }
          if (method === "pane.list") return { type: "pane_list", panes };
          if (method === "agent.list") return { type: "agent_list", agents };
          if (method === "pane.process_info") {
            const paneId = String(params?.pane_id ?? "");
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: paneId,
                tty: "/dev/pts/1",
                shell_pid: 100,
                foreground_process_group_id: pid,
                foreground_processes: [{ pid, ppid: 100, pgid: pid, name: "pi", command: "pi", argv: ["pi"] }],
              },
            };
          }
          if (method === "pane.read") {
            return { type: "pane_read", read: { pane_id: String(params?.pane_id ?? ""), text: emptyBox } };
          }
          if (method === "agent.prompt") {
            prompted.push({ target: params?.target, text: params?.text, expected_pid: params?.expected_pid });
            throw new BackendError("process_changed", "stop after verifying /reload reached backend");
          }
          return { type: "ok" };
        }),
      },
    });
    try {
      const overview = muxOverviewRpc.output.parse(
        await handlers.get("mux.overview")!({}, {
          paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } },
        }),
      );
      const rows = overview.workspaces[0]!.tabs[0]!.agents;
      expect(rows.find((row) => row.paneId === "custom:p1")).toMatchObject({ inputMode: "degraded", inputReady: false });
      expect(rows.find((row) => row.paneId === "hc:t-readonly")).toMatchObject({ inputMode: "readonly", inputReady: false });

      const reloadHc = muxCompanionRpc.output.parse(
        await handlers.get("mux.companion")!({ action: "reload", target: { terminalId: "hc:t-readonly", paneId: "hc:t-readonly" } }, {}),
      );
      expect(reloadHc.reload).toEqual({ status: "skipped", reason: "This terminal backend cannot deliver /reload." });
      expect(prompted).toEqual([]);

      const reloadCustom = muxCompanionRpc.output.parse(
        await handlers.get("mux.companion")!({ action: "reload", target: { terminalId: "custom:p1", paneId: "custom:p1" } }, {}),
      );
      expect(reloadCustom.reload).toEqual({ status: "skipped", reason: "stop after verifying /reload reached backend" });
      expect(prompted).toEqual([{ target: "custom:p1", text: "/reload", expected_pid: pid }]);
    } finally {
      stop();
    }
  });
});
