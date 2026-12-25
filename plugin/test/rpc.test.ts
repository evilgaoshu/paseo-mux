import { registerSocketRpcs, type SocketRpcDeps } from "./support/socket-backend.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodePluginPersistence, muxChats } from "../server/rpc-chats.js";
import { holdSession } from "../server/past-sessions.js";
import { RestartError } from "../server/restart.js";
import { persistenceOf } from "../server/binding.js";
import { createResolver } from "../server/harness/resolve.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { makeFakeAdapter } from "./fake-harness.js";
import type { z } from "zod";
import { muxAgentRestartRpc, muxDiagnosticsRpc, muxDuplicatesArchiveRpc, muxOverviewRpc, muxPaneCloseRpc, muxPaneCreateRpc, muxCompanionRpc, muxWorkspaceCreateRpc } from "../shared/rpc.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { FakeBackend } from "./fake-backend.js";

let fake: FakeBackend;
let dir: string;
beforeEach(async () => { fake = await FakeBackend.create(); dir = await mkdtemp(join(tmpdir(), "rpc-test-")); });
afterEach(async () => { await fake.close(); await rm(dir, { recursive: true, force: true }); });

type Handler = (input: unknown, ctx: unknown) => Promise<unknown> | unknown;
function setup(overrides: Partial<SocketRpcDeps> = {}) {
  const handlers = new Map<string, Handler>();
  registerSocketRpcs({ handle: ((contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler); }) as never }, {
    socketPath: fake.socketPath,
    readSettings: async () => ({ piEnabled: true }),
    connect: async () => ({ version: "0.9.3" }),
    harnesses: [piAdapter],
    companionStatus: async () => ({ state: "current", path: "/fake/ext/paseo-mux-pi-input.ts" }),
    ...overrides,
  });
  return {
    handlers,
    call: <TOut>(rpc: { name: string; output: z.ZodType<TOut> }, input: unknown, paseo: unknown = {}): Promise<TOut> =>
      handlers.get(rpc.name)!(input, { paseo }) as Promise<TOut>,
  };
}

const pane = (id: string, tab: string, cwd: string) => ({ pane_id: id, terminal_id: `t-${id}`, workspace_id: "w1", tab_id: tab, focused: false, cwd, agent_status: "idle", revision: 1 });
const agent = (id: string, tab: string, kind: string | null, name: string | null) => ({ terminal_id: `t-${id}`, name, agent: kind, agent_status: "working", workspace_id: "w1", tab_id: tab, pane_id: id, focused: false, cwd: "/a", revision: 1 });

function seed() {
  fake.reply("workspace.list", { type: "workspace_list", workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, pane_count: 3, tab_count: 2, active_tab_id: "tab1", agent_status: "working" }] });
  fake.reply("tab.list", { type: "tab_list", tabs: [
    { tab_id: "tab2", workspace_id: "w1", number: 2, label: "two", focused: false, pane_count: 1, agent_status: "idle" },
    { tab_id: "tab1", workspace_id: "w1", number: 1, label: "one", focused: true, pane_count: 2, agent_status: "working" },
  ] });
  fake.reply("pane.list", { type: "pane_list", panes: [pane("p2", "tab2", "/second"), pane("p1", "tab1", "/first")] });
  fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", "tab1", "pi", "paseo-abc"), agent("p2", "tab2", "claude", null)] });
}

const paseoAgent = (id: string, provider: string, terminalId: string, extra: object = {}) => ({
  id, provider, archivedAt: null,
  title: id, cwd: "/a", status: "idle", updatedAt: "2026-10-13T10:00:00Z", lastUserMessageAt: null,
  persistence: { provider, sessionId: "x", metadata: { pluginProviderPersistence: persistenceOf({ harness: "pi", terminalId, agentName: null, sessionRef: null, cwd: "/a", submittedMessages: {} }) } },
  ...extra,
});
const list = (entries: unknown[], pages?: unknown[][]) => {
  const all = pages ?? [entries];
  let i = 0;
  return { agents: { list: async () => { const e = all[i++]; return { entries: e.map((agent) => ({ agent })), pageInfo: { hasMore: i < all.length, nextCursor: i < all.length ? `c${i}` : null, prevCursor: null } }; } } };
};

it("does not register the retired mux.target RPC", () => {
  const { handlers } = setup();
  expect(handlers.has("mux.target")).toBe(false);
});

it("overview builds workspaces/tabs/agents with provider, cwd and paseo binding", async () => {
  seed();
  const { call } = setup();
  const result = await call(muxOverviewRpc, {}, list([
    paseoAgent("pa1", "mux-pi", "t-p1"),
  ]));
  expect(result.connection).toEqual({ status: "connected", version: "0.9.3" });
  const [ws] = result.workspaces;
  expect(ws.cwd).toBe("/first");
  expect(ws.tabs.map((x) => x.tabId)).toEqual(["tab1", "tab2"]);
  const [a1] = ws.tabs[0].agents;
  expect(a1).toMatchObject({ terminalId: "t-p1", name: "paseo-abc", kind: "pi", provider: "mux-pi", paseoAgentId: "pa1", status: "working" });
  // The fake backend's ids belong to no current backend CLI, so there is nothing to attach with.
  expect(a1.attachCommand).toBe("");
  expect(a1.attach).toBeNull();
  expect(ws.tabs[1].agents[0]).toMatchObject({ kind: "claude", provider: null, paseoAgentId: null });
});

it("overview survives paseo.agents.list failure", async () => {
  seed();
  const { call } = setup();
  const result = await call(muxOverviewRpc, {}, { agents: { list: async () => { throw new Error("boom"); } } });
  expect(result.workspaces[0].tabs[0].agents[0].paseoAgentId).toBeNull();
  expect(result.chatError).toBe("boom");
});

it("overview reports unavailable instead of throwing", async () => {
  const { call } = setup({ connect: async () => { throw new Error("The backend is not running"); } });
  const result = await call(muxOverviewRpc, {});
  expect(result.connection).toEqual({ status: "unavailable", error: "The backend is not running" });
  expect(result.workspaces).toEqual([]);
  expect(fake.requests).toHaveLength(0);
});

it("muxChats skips archived, foreign providers, bad persistence; follows pages; reads sessionId fallback", async () => {
  const p = persistenceOf({ harness: "pi", terminalId: "tx", agentName: null, sessionRef: null, cwd: "", submittedMessages: {} });
  const chats = await muxChats(list([], [
    [paseoAgent("a", "mux-pi", "t1", { archivedAt: "2026-01-01" }), paseoAgent("b", "claude", "t2"), { id: "c", provider: "mux-pi", persistence: { provider: "mux-pi", sessionId: "junk" } }],
    [{ id: "d", provider: "mux-pi", archivedAt: null, persistence: { provider: "mux-pi", sessionId: `plugin:${JSON.stringify(p)}` } }],
  ]) as never, [piAdapter]);
  expect(chats.map((chat) => [chat.agentId, chat.terminalId, chat.harnessId])).toEqual([["d", "tx", "pi"]]);
});

it("decodePluginPersistence handles metadata, sessionId and garbage", () => {
  const p = { version: 1, data: { a: 1 } };
  expect(decodePluginPersistence({ sessionId: "s", metadata: { pluginProviderPersistence: p } })).toEqual(p);
  expect(decodePluginPersistence({ sessionId: `plugin:${JSON.stringify(p)}` })).toEqual(p);
  expect(decodePluginPersistence({ sessionId: "plugin:{bad" })).toBeNull();
  expect(decodePluginPersistence({ sessionId: "nope" })).toBeNull();
  expect(decodePluginPersistence(null)).toBeNull();
});

it("workspace.create validates the path and creates once", async () => {
  fake.handle("workspace.create", (req, s) => s.end(JSON.stringify({ id: req.id, result: { type: "workspace_created", workspace: { workspace_id: "w9" }, tab: { tab_id: "t9" }, root_pane: { pane_id: "p", terminal_id: "tt", workspace_id: "w9", tab_id: "t9" } } }) + "\n"));
  const { call } = setup();
  await expect(call(muxWorkspaceCreateRpc, { cwd: "relative" })).rejects.toThrow(/absolute/);
  await expect(call(muxWorkspaceCreateRpc, { cwd: join(dir, "missing") })).rejects.toThrow(/existing folder/);
  await writeFile(join(dir, "file"), "x");
  await expect(call(muxWorkspaceCreateRpc, { cwd: join(dir, "file") })).rejects.toThrow(/existing folder/);
  expect(fake.requestsFor("workspace.create")).toHaveLength(0);
  await mkdir(join(dir, "proj"));
  const out = await call(muxWorkspaceCreateRpc, { cwd: join(dir, "proj") });
  expect(out).toMatchObject({ workspaceId: "w9", label: "proj" });
  const [req] = fake.requestsFor("workspace.create");
  expect(req.params).toMatchObject({ label: "proj", focus: false });
  expect(await call(muxWorkspaceCreateRpc, { cwd: join(dir, "proj"), label: "Custom" })).toMatchObject({ label: "Custom" });
});

it("workspace.create also returns the first pane, to open it as a terminal", async () => {
  fake.handle("workspace.create", (req, s) => s.end(JSON.stringify({ id: req.id, result: { type: "workspace_created", workspace: { workspace_id: "w9" }, tab: { tab_id: "t9" }, root_pane: { pane_id: "w9:p1", terminal_id: "tt", workspace_id: "w9", tab_id: "t9" } } }) + "\n"));
  const { call } = setup({ checkDirectory: async (p) => p });
  expect(await call(muxWorkspaceCreateRpc, { cwd: "/x" })).toMatchObject({ workspaceId: "w9", paneId: "w9:p1", terminalId: "tt" });
});

describe("mux.pane.create", () => {
  const reply = () => fake.handle("tab.create", (req, s) => s.end(JSON.stringify({ id: req.id, result: { type: "tab_created", tab: { tab_id: "tab7", workspace_id: "w1" }, root_pane: { pane_id: "w1:p7", terminal_id: "t-7", workspace_id: "w1", tab_id: "tab7", cwd: "/proj" } } }) + "\n"));
  it("opens one new tab in the workspace and starts no program in it", async () => {
    reply();
    const open = setup();
    expect(await open.call(muxPaneCreateRpc, { workspaceId: "w1" })).toEqual({ workspaceId: "w1", tabId: "tab7", paneId: "w1:p7", terminalId: "t-7", cwd: "/proj", attach: null });
    const [req] = fake.requestsFor("tab.create");
    expect(req!.params).toEqual({ workspace_id: "w1", focus: false });
    for (const method of ["agent.start", "pane.run", "pane.send_text", "pane.split"]) expect(fake.requestsFor(method)).toHaveLength(0);
  });
  it("propagates a readiness failure without asking the backend, and does not retry a backend error", async () => {
    await expect(setup({ connect: async () => { throw new Error("target down"); } }).call(muxPaneCreateRpc, { workspaceId: "w1" })).rejects.toThrow("target down");
    expect(fake.requests).toHaveLength(0);
    fake.replyError("tab.create", "workspace_not_found");
    await expect(setup().call(muxPaneCreateRpc, { workspaceId: "nope" })).rejects.toThrow();
    expect(fake.requestsFor("tab.create")).toHaveLength(1);
  });
});

it("workspace.create propagates readiness failure and does not retry a backend error", async () => {
  const { call } = setup({ connect: async () => { throw new Error("target down"); }, checkDirectory: async (p) => p });
  await expect(call(muxWorkspaceCreateRpc, { cwd: "/x" })).rejects.toThrow("target down");
  expect(fake.requests).toHaveLength(0);
  fake.replyError("workspace.create", "boom");
  const ok = setup({ checkDirectory: async (p) => p });
  await expect(ok.call(muxWorkspaceCreateRpc, { cwd: "/x" })).rejects.toThrow();
  expect(fake.requestsFor("workspace.create")).toHaveLength(1);
});

it("reports the backend unavailable without failing the overview", async () => {
  const { call } = setup({ connect: async () => { throw new Error("The backend is not running"); } });
  const result = muxOverviewRpc.output.parse(await call(muxOverviewRpc, {}, list([paseoAgent("pa1", "mux-pi", "t-p1")])));
  expect(result).toMatchObject({ connection: { status: "unavailable", error: "The backend is not running" }, workspaces: [], chatError: null });
});

it("parses an overview row from a daemon that lacks duplicateChatIds, and strips keys the client no longer reads", () => {
  const { duplicateChatIds: _dupes, ...oldRow } = {
    terminalId: "t", paneId: "p", name: null, title: null, kind: null, harness: null, provider: null, status: "idle", cwd: null,
    paseoAgentId: "a", duplicateChatIds: ["x"], attachCommand: "herdr", attach: null, inputReady: null, canRestart: false,
  };
  const overview = muxOverviewRpc.output.parse({
    target: { socketPath: "/s", source: "default", autoStart: false, autoStartDisabledReason: null }, piEnabled: true,
    connection: { status: "connected", version: "0.9.3", autoStarted: false }, chatError: null,
    workspaces: [{ workspaceId: "w", number: 1, label: "w", focused: true, cwd: null, status: "idle", tabs: [{ tabId: "t", number: 1, label: "t", focused: true, status: "idle", agents: [oldRow] }] }],
  });
  expect(overview.workspaces[0]!.tabs[0]!.agents[0]!.duplicateChatIds).toEqual([]);
  const diagnostics = muxDiagnosticsRpc.output.parse({
    pluginVersion: "1", target: { socketPath: "/s", source: "default", autoStart: false }, piEnabled: true,
    herdr: { connected: true, version: "0.9.3", autoStarted: false, error: null }, backend: { connected: true, version: "0.9.3", error: null }, companion: { state: "current" }, agents: [], counts: { agents: 0, inputReady: 0, readOnly: 0, unknown: 0 },
  });
  expect(diagnostics).not.toHaveProperty("target");
  expect(diagnostics).not.toHaveProperty("herdr");
  expect(diagnostics.cliVersions).toBeUndefined();

  const diagnosticsWithCli = muxDiagnosticsRpc.output.parse({
    pluginVersion: "1", piEnabled: true,
    backend: { connected: true, version: "0.9.3", error: null }, companion: { state: "current" },
    cliVersions: {
      backends: { herdrCore: "hc 0.1.23", rex: null, tmux: "tmux 3.8", extra: "stripped" },
      agents: { claude: "2.1.332 (Claude Code)", pi: "1.8.0" },
      extraTop: "stripped",
    },
    agents: [], counts: { agents: 0, inputReady: 0, readOnly: 0, unknown: 0 },
  });
  expect(diagnosticsWithCli.cliVersions).toEqual({
    backends: { herdrCore: "hc 0.1.23", rex: null, tmux: "tmux 3.8" },
    agents: { claude: "2.1.332 (Claude Code)", pi: "1.8.0" },
  });
});

it("reports the backend unavailable if it disconnects after readiness", async () => {
  seed();
  fake.replyError("agent.list", "unavailable", "The backend disconnected");
  const { call } = setup();
  const result = await call(muxOverviewRpc, {}, list([]));
  expect(result.connection).toEqual({ status: "unavailable", error: "The backend disconnected" });
  expect(muxOverviewRpc.output.safeParse(result).success).toBe(true);
});

it("offers Open chat for the current native conversation when older chats share its terminal", async () => {
  seed();
  const nativeRef = { kind: "path", value: "/sessions/new.jsonl" };
  fake.reply("agent.list", { type: "agent_list", agents: [{ ...agent("p1", "tab1", "pi", null), agent_session: { ...nativeRef, source: "herdr:pi", agent: "pi" } }] });
  const withRef = (id: string, value: string) => paseoAgent(id, "mux-pi", "t-p1", {
    persistence: { sessionId: "x", metadata: { pluginProviderPersistence: persistenceOf({ harness: "pi", terminalId: "t-p1", agentName: null, cwd: "/a", sessionRef: { kind: "path", value }, submittedMessages: {} }) } },
  });
  const { call } = setup();
  const result = await call(muxOverviewRpc, {}, list([withRef("current", nativeRef.value), withRef("old", "/sessions/old.jsonl")]));
  expect(result.workspaces[0].tabs[0].agents[0].paseoAgentId).toBe("current");
});

it("counts an arriving reply as recent activity and compares dates across time zones", async () => {
  const chats = await muxChats(list([paseoAgent("a", "mux-pi", "t1", {
    lastUserMessageAt: "2026-10-13T09:00:00Z", updatedAt: "2026-10-13T10:00:00Z",
  })]) as never, [piAdapter]);
  expect(chats[0].lastActivityAt).toBe("2026-10-13T10:00:00Z");
});

it("flags agents without an input endpoint and offers an in-place restart", async () => {
  seed();
  fake.reply("pane.process_info", { type: "pane_process_info", process_info: { pane_id: "p1", foreground_process_group_id: 41, foreground_processes: [{ pid: 41, name: "pi" }] } });
  fake.reply("agent.list", { type: "agent_list", agents: [{ ...agent("p1", "tab1", "pi", null), agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/s.jsonl" } }] });
  const adapter = { ...piAdapter, inputReachable: async (pid: number) => pid !== 41 };
  const { call } = setup({ harnesses: [adapter] });
  const [row] = (await call(muxOverviewRpc, {}, list([]))).workspaces[0].tabs[0].agents;
  expect(row).toMatchObject({ inputReady: false, inputMode: "readonly", canRestart: true });
});

it("surfaces degraded fallback inputMode distinctly from companion-ready in mux.overview", async () => {
  seed();
  fake.reply("pane.process_info", { type: "pane_process_info", process_info: { pane_id: "p1", foreground_process_group_id: 41, foreground_processes: [{ pid: 41, name: "pi" }] } });
  fake.reply("agent.list", { type: "agent_list", agents: [{ ...agent("p1", "tab1", "pi", null), agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: "/s.jsonl" } }] });
  const degradedAdapter = { ...piAdapter, inputReachable: async () => "degraded" as const };
  const { call } = setup({ harnesses: [degradedAdapter] });
  const [row] = (await call(muxOverviewRpc, {}, list([]))).workspaces[0].tabs[0].agents;
  expect(row).toMatchObject({ inputReady: false, inputMode: "degraded", canRestart: true });
});

it("restarts through the injected routine and refuses an agent that is gone", async () => {
  seed();
  const { call } = setup({ restart: async (_deps, adapter) => { expect(adapter.id).toBe("pi"); return { pid: 99 }; } });
  expect(await call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]))).toEqual({ pid: 99 });
  await expect(call(muxAgentRestartRpc, { terminalId: "t-gone", paneId: "p9" }, list([]))).rejects.toThrow(/no longer running/);
});

it("keeps the session from being resumed by + New while its agent restarts", async () => {
  seed();
  const ref = { kind: "path", value: "/s/a.jsonl" } as const;
  fake.reply("agent.list", { type: "agent_list", agents: [{ ...agent("p1", "tab1", "pi", null), agent_session: { source: "herdr:pi", agent: "pi", ...ref } }] });
  const { call } = setup({ restart: async () => { expect(holdSession(piAdapter, ref)).toBeNull(); return { pid: 99 }; } });
  expect(await call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]))).toEqual({ pid: 99 });
  holdSession(piAdapter, ref)!();
});

describe("mux.agent.restart in-flight guard", () => {
  it("rejects a concurrent restart for the same terminalId while the first is in async pre-checks or restarting", async () => {
    seed();
    let releaseSettings!: () => void;
    let releaseRestart!: () => void;
    let settingsBlocked = true;
    const readSettings = vi.fn(async () => {
      if (settingsBlocked) {
        await new Promise<void>((resolve) => { releaseSettings = resolve; });
      }
      return { piEnabled: true };
    });
    const restart = vi.fn(async () => {
      await new Promise<void>((resolve) => { releaseRestart = resolve; });
      return { pid: 101 };
    });
    const { call } = setup({ readSettings, restart });

    const first = call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]));
    await vi.waitFor(() => expect(readSettings).toHaveBeenCalledTimes(1));

    // Second call while first is still blocked in async pre-checks (before deps.restart)
    const duringPrecheck = call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]));
    await expect(duringPrecheck).rejects.toBeInstanceOf(RestartError);
    await expect(duringPrecheck).rejects.toThrow(/already in progress/);
    expect(readSettings).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledTimes(0);

    // Advance first call into deps.restart
    settingsBlocked = false;
    releaseSettings();
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));

    // Third call while first is blocked inside deps.restart
    const duringRestart = call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]));
    await expect(duringRestart).rejects.toBeInstanceOf(RestartError);
    await expect(duringRestart).rejects.toThrow(/already in progress/);
    expect(restart).toHaveBeenCalledTimes(1);

    releaseRestart();
    expect(await first).toEqual({ pid: 101 });
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("allows concurrent restarts for different terminalIds", async () => {
    seed();
    fake.reply("agent.list", {
      type: "agent_list",
      agents: [agent("p1", "tab1", "pi", "paseo-1"), agent("p2", "tab2", "pi", "paseo-2")],
    });
    const releases = new Map<string, () => void>();
    const started: string[] = [];
    const { call } = setup({
      restart: async (_deps, _adapter, target) => {
        started.push(target.terminalId);
        await new Promise<void>((resolve) => { releases.set(target.terminalId, resolve); });
        return { pid: target.terminalId === "t-p1" ? 11 : 22 };
      },
    });

    const first = call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]));
    const second = call(muxAgentRestartRpc, { terminalId: "t-p2", paneId: "p2" }, list([]));
    await vi.waitFor(() => expect(started.sort()).toEqual(["t-p1", "t-p2"]));

    releases.get("t-p2")!();
    releases.get("t-p1")!();
    expect(await Promise.all([first, second])).toEqual([{ pid: 11 }, { pid: 22 }]);
  });

  it("releases the lock after both success and failure so subsequent restarts succeed", async () => {
    seed();
    let attempt = 0;
    const { call } = setup({
      restart: async () => {
        attempt++;
        if (attempt === 2) throw new RestartError("simulated restart failure");
        return { pid: 200 + attempt };
      },
    });

    // 1. Success -> lock released
    expect(await call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]))).toEqual({ pid: 201 });
    // 2. Failure in deps.restart -> lock released
    await expect(call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]))).rejects.toThrow("simulated restart failure");
    // 3. Failure in pre-check (chat list unavailable) -> lock released
    await expect(
      call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, { agents: { list: async () => { throw new Error("offline"); } } }),
    ).rejects.toThrow(/chat list is unavailable/);
    // 4. Subsequent restart succeeds
    expect(await call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]))).toEqual({ pid: 203 });
  });
});

// --- F3 routing + F4 duplicates -----------------------------------------------------------------------------
const chatWith = (id: string, harnessId: string, terminalId: string, extra: object = {}) => ({
  id, provider: `mux-${harnessId}`, archivedAt: null,
  title: id, cwd: "/a", status: "idle", updatedAt: "2026-10-13T10:00:00Z", lastUserMessageAt: null,
  persistence: { provider: `mux-${harnessId}`, sessionId: "x", metadata: { pluginProviderPersistence: persistenceOf({ harness: harnessId, terminalId, agentName: null, sessionRef: null, cwd: "/a", submittedMessages: {} }) } },
  ...extra,
});

it("two live chats on one terminal keep the newest as paseoAgentId and report the older as duplicate", async () => {
  seed();
  const { call } = setup();
  const result = await call(muxOverviewRpc, {}, list([
    chatWith("older", "pi", "t-p1", { updatedAt: "2026-10-13T09:00:00Z" }),
    chatWith("newer", "pi", "t-p1", { updatedAt: "2026-10-13T10:00:00Z" }),
  ]));
  const [row] = result.workspaces[0].tabs[0].agents;
  expect(row.paseoAgentId).toBe("newer");
  expect(row.duplicateChatIds).toEqual(["older"]);
  expect(muxOverviewRpc.output.safeParse(result).success).toBe(true);
});

describe("mux.duplicates.archive (server compare-and-archive)", () => {
  const chats = () => [
    chatWith("older", "pi", "t-p1", { updatedAt: "2026-10-13T09:00:00Z" }),
    chatWith("oldest", "pi", "t-p1", { updatedAt: "2026-10-13T08:00:00Z" }),
    chatWith("newer", "pi", "t-p1", { updatedAt: "2026-10-13T10:00:00Z" }),
  ];
  function paseoWith(entries: unknown[], failing: string[] = []) {
    const archived: string[] = [];
    const api = {
      agents: {
        list: async () => ({ entries: entries.map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }),
        ref: (id: string) => ({ archive: async () => { if (failing.includes(id)) throw new Error(`busy ${id}`); archived.push(id); } }),
      },
    };
    return { api, archived };
  }
  const input = (over: object = {}) => ({ terminalId: "t-p1", paneId: "p1", ownerId: "newer", ids: ["older", "oldest"], ...over });

  it("archives the shown duplicates while the owner is unchanged, and reports each failed archive", async () => {
    seed();
    const { call } = setup();
    const ok = paseoWith(chats());
    expect(await call(muxDuplicatesArchiveRpc, input(), ok.api)).toEqual({ skip: null, archived: ["older", "oldest"], failures: [] });
    expect(ok.archived).toEqual(["older", "oldest"]);
    const partial = paseoWith(chats(), ["oldest"]);
    expect(await call(muxDuplicatesArchiveRpc, input(), partial.api)).toEqual({ skip: null, archived: ["older"], failures: [{ id: "oldest", error: "busy oldest" }] });
  });

  it("archives nothing when another chat became the owner since the list was shown, even though the shown ids are still duplicates", async () => {
    seed();
    const { call } = setup();
    // `older` got a reply after the client's fresh check: it is now the newest, so the shown owner `newer` is a duplicate.
    const entries = [chatWith("older", "pi", "t-p1", { updatedAt: "2026-10-13T11:00:00Z" }), chatWith("oldest", "pi", "t-p1", { updatedAt: "2026-10-13T08:00:00Z" }), chatWith("newer", "pi", "t-p1")];
    const paseo = paseoWith(entries);
    expect(await call(muxDuplicatesArchiveRpc, input(), paseo.api)).toEqual({ skip: "owner-changed", archived: [], failures: [] });
    expect(paseo.archived).toEqual([]);
  });

  it("archives only ids that are still duplicates of this terminal, never the owner or another terminal's chat", async () => {
    seed();
    const { call } = setup();
    const paseo = paseoWith([...chats(), chatWith("other-terminal", "pi", "t-p2")]);
    expect(await call(muxDuplicatesArchiveRpc, input({ ids: ["older", "newer", "other-terminal", "gone"] }), paseo.api)).toEqual({ skip: null, archived: ["older"], failures: [] });
    expect(await call(muxDuplicatesArchiveRpc, input({ ids: ["newer", "gone"] }), paseo.api)).toEqual({ skip: "none-left", archived: [], failures: [] });
    expect(paseo.archived).toEqual(["older"]);
  });

  it("never archives the owner even when the client sends its id, and a chat listed twice across pages is one chat", async () => {
    seed();
    const { call } = setup();
    // `newer` appears on both pages, as when the list order shifts while paging; the older copy has a stale timestamp.
    const pages = [[...chats().slice(0, 2), chatWith("newer", "pi", "t-p1", { updatedAt: "2026-10-13T07:00:00Z" })], [chats()[2]!]];
    const archived: string[] = [];
    const api = { agents: {
      list: async (q: { page?: { cursor?: string } }) => {
        const index = q.page?.cursor ? 1 : 0;
        return { entries: pages[index]!.map((agent) => ({ agent })), pageInfo: { hasMore: index === 0, nextCursor: index === 0 ? "c1" : null, prevCursor: null } };
      },
      ref: (id: string) => ({ archive: async () => { archived.push(id); } }),
    } };
    expect(await call(muxDuplicatesArchiveRpc, input({ ids: ["newer", "older", "oldest"] }), api)).toEqual({ skip: null, archived: ["older", "oldest"], failures: [] });
    expect(archived).toEqual(["older", "oldest"]);
    const deduped = await muxChats({ agents: { ...api.agents, list: api.agents.list } } as never, [piAdapter]);
    expect(deduped.filter((chat) => chat.agentId === "newer")).toHaveLength(1);
    expect(deduped.find((chat) => chat.agentId === "newer")!.lastActivityAt).toBe("2026-10-13T10:00:00Z");
  });

  it("turns a synchronous throw from ref() for one id into that id's failure while the others are archived", async () => {
    seed();
    const { call } = setup();
    const archived: string[] = [];
    const api = { agents: {
      list: async () => ({ entries: chats().map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }),
      ref: (id: string) => { if (id === "older") throw new Error("ref rejected older"); return { archive: async () => { archived.push(id); } }; },
    } };
    expect(await call(muxDuplicatesArchiveRpc, input(), api)).toEqual({ skip: null, archived: ["oldest"], failures: [{ id: "older", error: "ref rejected older" }] });
    expect(archived).toEqual(["oldest"]);
  });

  it("archives nothing when the pane is gone or is a different pane", async () => {
    seed();
    const { call } = setup();
    const paseo = paseoWith(chats());
    expect(await call(muxDuplicatesArchiveRpc, input({ terminalId: "t-gone" }), paseo.api)).toMatchObject({ skip: "agent-gone" });
    expect(await call(muxDuplicatesArchiveRpc, input({ paneId: "p9" }), paseo.api)).toMatchObject({ skip: "agent-gone" });
    expect(paseo.archived).toEqual([]);
  });

  it("fails closed with the real reason when Paseo's chat list is unavailable or the backend isn't reachable", async () => {
    seed();
    const { call } = setup();
    const paseo = paseoWith(chats());
    const noList = { agents: { ...paseo.api.agents, list: async () => { throw new Error("boom"); } } };
    await expect(call(muxDuplicatesArchiveRpc, input(), noList)).rejects.toThrow(/Paseo's chat list is unavailable \(boom\)/);
    const down = setup({ connect: async () => { throw new Error("The backend is not running"); } });
    await expect(down.call(muxDuplicatesArchiveRpc, input(), paseo.api)).rejects.toThrow("The backend is not running");
    expect(paseo.archived).toEqual([]);
  });
});

it("a saved fallback chat keeps its provider after the pane is detected as a specific kind", async () => {
  seed();
  fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", "tab1", "fake", null)] });
  const generic = makeFakeAdapter(undefined, { id: "generic", nativeKinds: "any", binding: "pane" });
  const specific = makeFakeAdapter(undefined, { id: "fake", nativeKinds: ["fake"] });
  const { call } = setup({ harnesses: [generic, specific], resolver: createResolver([generic, specific]) });
  const [row] = (await call(muxOverviewRpc, {}, list([chatWith("saved", "generic", "t-p1")]))).workspaces[0].tabs[0].agents;
  expect(row.paseoAgentId).toBe("saved");
  expect(row.provider).toBe("mux-generic");
});

it("a pane-mode chat with a null session ref still counts as live", async () => {
  seed();
  fake.reply("agent.list", { type: "agent_list", agents: [{ ...agent("p1", "tab1", "panefake", null), agent_session: { source: "herdr:panefake", agent: "panefake", kind: "id", value: "s-1" } }] });
  const paneAdapter = makeFakeAdapter(undefined, { id: "panefake", nativeKinds: ["panefake"], binding: "pane" });
  const { call } = setup({ harnesses: [paneAdapter], resolver: createResolver([paneAdapter]) });
  const [row] = (await call(muxOverviewRpc, {}, list([chatWith("pane-chat", "panefake", "t-p1")]))).workspaces[0].tabs[0].agents;
  expect(row.paseoAgentId).toBe("pane-chat");
});

it("the restart RPC refuses an adapter that cannot launch, before touching the pane", async () => {
  seed();
  const generic = makeFakeAdapter(undefined, { id: "generic", nativeKinds: "any", launch: null });
  const { call } = setup({ harnesses: [generic], resolver: createResolver([generic]) });
  await expect(call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]))).rejects.toThrow(/can't be restarted from Paseo/);
  expect(fake.requestsFor("agent.start")).toHaveLength(0);
  expect(fake.requestsFor("pane.process_info")).toHaveLength(0);
});

it("the restart RPC refuses a disabled adapter before restarting anything", async () => {
  seed();
  let restarted = false;
  const { call } = setup({
    readSettings: async () => ({ piEnabled: false, enabled: (adapterId: string) => adapterId !== "pi" }),
    restart: async () => { restarted = true; return { pid: 1 }; },
  });
  await expect(call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, list([]))).rejects.toThrow(/turned off in the Mux plugin settings/);
  expect(restarted).toBe(false);
});

it("the restart RPC refuses to guess the owner adapter when the chat list fails", async () => {
  seed();
  let restarted = false;
  const { call } = setup({ restart: async () => { restarted = true; return { pid: 1 }; } });
  const failing = { agents: { list: async () => { throw new Error("paseo offline"); } } };
  await expect(call(muxAgentRestartRpc, { terminalId: "t-p1", paneId: "p1" }, failing)).rejects.toThrow(/chat list is unavailable \(paseo offline\)/);
  expect(restarted).toBe(false);
});

// --- B6: pane-mode liveness follows the process, not just the terminal ---------------------------------------
const paneChat = (id: string, occupant: { pid: number; tty: string | null } | null, extra: object = {}) => ({
  id, provider: "mux-panefake", archivedAt: null,
  title: id, cwd: "/a", status: "idle", updatedAt: "2026-10-13T10:00:00Z", lastUserMessageAt: null,
  persistence: { provider: "mux-panefake", sessionId: "x", metadata: { pluginProviderPersistence: persistenceOf({
    harness: "panefake", terminalId: "t-p1", agentName: null, sessionRef: null, cwd: "/a", submittedMessages: {},
    ...(occupant ? { occupant: { ...occupant, instanceId: "fake-instance" } } : {}),
  }) } },
  ...extra,
});
function paneRow(foreground: { pid: number; tty?: string } | "unreadable") {
  seed();
  fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", "tab1", "panefake", null)] });
  if (foreground === "unreadable") fake.replyError("pane.process_info", "pane_not_found");
  else fake.reply("pane.process_info", { type: "pane_process_info", process_info: { pane_id: "p1", foreground_process_group_id: foreground.pid, tty: foreground.tty ?? "/dev/pts/1", foreground_processes: [{ pid: foreground.pid, name: "panefake" }] } });
  const paneAdapter = makeFakeAdapter(undefined, { id: "panefake", nativeKinds: ["panefake"], binding: "pane" });
  const { call } = setup({ harnesses: [paneAdapter], resolver: createResolver([paneAdapter]) });
  return async (chats: unknown[]) => (await call(muxOverviewRpc, {}, list(chats))).workspaces[0].tabs[0].agents[0];
}

it("a pane-mode chat whose agent was replaced in the terminal no longer owns the row, nor is reported as a duplicate", async () => {
  const row = await paneRow({ pid: 99 })([
    paneChat("replaced", { pid: 41, tty: "/dev/pts/1" }, { updatedAt: "2026-10-13T11:00:00Z" }),
    paneChat("current", { pid: 99, tty: "/dev/pts/1" }, { updatedAt: "2026-10-13T09:00:00Z" }),
  ]);
  // The newest chat is the frozen one: it must neither win "Open chat" nor push the live chat into duplicates.
  expect(row.paseoAgentId).toBe("current");
  expect(row.duplicateChatIds).toEqual([]);
});

it("a terminal whose pane-mode chats were all replaced offers a fresh bind instead of a frozen chat", async () => {
  const row = await paneRow({ pid: 99 })([paneChat("replaced", { pid: 41, tty: "/dev/pts/1" })]);
  expect(row.paseoAgentId).toBeNull();
  expect(row.provider).toBe("mux-panefake");
});

it("a pane-mode chat is replaced by a different tty even at the same pid", async () => {
  const row = await paneRow({ pid: 41, tty: "/dev/pts/9" })([paneChat("old", { pid: 41, tty: "/dev/pts/1" })]);
  expect(row.paseoAgentId).toBeNull();
});

it("a pane-mode chat stays live when the process cannot be read", async () => {
  const row = await paneRow("unreadable")([paneChat("bound", { pid: 41, tty: "/dev/pts/1" })]);
  expect(row.paseoAgentId).toBe("bound");
});

it("a pane-mode chat that never bound a process stays live and costs no reconciliation process read", async () => {
  const row = await paneRow({ pid: 99 })([paneChat("never-validated", null)]);
  expect(row.paseoAgentId).toBe("never-validated");
  // Overview performs at most one deduplicated cached read for `closeIdentity`, never an extra paneProcesses read.
  const p1Reads = fake.requestsFor("pane.process_info").filter((request) => request.params.pane_id === "p1");
  expect(p1Reads).toHaveLength(1);
  expect(p1Reads[0]?.params.cached).toBe(true);
});

it("overview reports the companion state, including when the check fails or the backend is unavailable", async () => {
  seed();
  const states = [
    { state: "missing", path: "/fake/ext/paseo-mux-pi-input.ts" },
    { state: "outdated", path: "/fake/ext/paseo-mux-input.ts" },
    { state: "foreign", path: "/fake/ext/paseo-mux-pi-input.ts" },
  ] as const;
  for (const status of states) {
    const { call } = setup({ companionStatus: async () => status });
    const result = muxOverviewRpc.output.parse(await call(muxOverviewRpc, {}, list([])));
    expect(result.companion).toEqual(status);
  }
  const failing = setup({ companionStatus: async () => { throw new Error("EACCES: /secret/dir"); } });
  const broken = muxOverviewRpc.output.parse(await failing.call(muxOverviewRpc, {}, list([])));
  expect(broken.companion).toEqual({ state: "unknown" });
  expect(broken.workspaces).toHaveLength(1);
  const offline = setup({ connect: async () => { throw new Error("The backend is not running"); }, companionStatus: async () => states[0] });
  expect(muxOverviewRpc.output.parse(await offline.call(muxOverviewRpc, {}, list([]))).companion).toEqual(states[0]);
});

it("overview schema requires a known companion state when one is sent, and accepts a response from a daemon that sends none", () => {
  const base = { piEnabled: true, connection: { status: "unavailable", error: "x" }, workspaces: [], chatError: null };
  expect(muxOverviewRpc.output.safeParse({ ...base, companion: { state: "current" } }).success).toBe(true);
  expect(muxOverviewRpc.output.safeParse({ ...base, companion: { state: "broken" } }).success).toBe(false);
  expect(muxOverviewRpc.output.safeParse(base).success).toBe(true);
});

it("the server always sends the companion state in the overview", async () => {
  const { call } = setup();
  expect(muxOverviewRpc.output.parse(await call(muxOverviewRpc, {}, list([]))).companion).toBeDefined();
});

const withCompanion = (companion: Pick<typeof piAdapter, "companionStatus" | "installCompanion"> & Partial<Pick<typeof piAdapter, "reloadCompanion">>) => ({ ...piAdapter, ...companion });

it("the companion RPC only reads status unless asked to install, and passes replace through", async () => {
  const calls: boolean[] = [];
  const { call } = setup({
    harnesses: [withCompanion({
      companionStatus: async () => ({ state: "missing", path: "/p/ext/paseo-mux-pi-input.ts" }),
      installCompanion: async (_ctx, { replace }) => { calls.push(replace); return { state: "current", path: "/p/ext/paseo-mux-pi-input.ts" }; },
    })],
  });
  expect(await call(muxCompanionRpc, { action: "status" })).toEqual({ state: "missing", path: "/p/ext/paseo-mux-pi-input.ts" });
  expect(calls).toEqual([]);
  expect(await call(muxCompanionRpc, { action: "install" })).toMatchObject({ state: "current" });
  await call(muxCompanionRpc, { action: "replace" });
  expect(calls).toEqual([false, true]);
});

it("a failed status check reads as unknown, and a failed install surfaces its error", async () => {
  const { call } = setup({
    harnesses: [withCompanion({
      companionStatus: async () => { throw new Error("EACCES"); },
      installCompanion: async () => { throw new Error("Pi isn't set up yet"); },
    })],
  });
  expect(await call(muxCompanionRpc, { action: "status" })).toEqual({ state: "unknown" });
  await expect(call(muxCompanionRpc, { action: "install" })).rejects.toThrow("Pi isn't set up yet");
});

it("mux.companion auto-reloads an idle local target pane on install/reload and skips safely when busy or remote", async () => {
  const reloadCalls: Array<{ terminalId: string; paneId: string; pid: number }> = [];
  const installCalls: boolean[] = [];
  const { call } = setup({
    harnesses: [withCompanion({
      companionStatus: async () => ({ state: "current", path: "/p/ext/paseo-mux-pi-input.ts" }),
      installCompanion: async (_ctx, { replace }) => {
        installCalls.push(replace);
        return { state: "current", path: "/p/ext/paseo-mux-pi-input.ts" };
      },
      reloadCompanion: async (target) => {
        reloadCalls.push({ terminalId: target.terminalId, paneId: target.paneId, pid: target.pid });
        return { status: "reloaded" };
      },
    })],
  });

  // Idle local target -> installs AND reloads.
  fake.reply("agent.list", {
    type: "agent_list",
    agents: [{ ...agent("p1", "tab-1", "pi", null), agent_status: "idle" }],
  });
  fake.reply("pane.process_info", {
    type: "pane_process_info",
    process_info: {
      pane_id: "p1",
      tty: "/dev/ttys001",
      shell_pid: 100,
      foreground_process_group_id: 4242,
      foreground_processes: [{ pid: 4242, name: "pi" }],
    },
  });
  expect(await call(muxCompanionRpc, { action: "install", target: { terminalId: "t-p1", paneId: "p1" } })).toEqual({
    state: "current",
    path: "/p/ext/paseo-mux-pi-input.ts",
    reload: { status: "reloaded" },
  });
  expect(installCalls).toEqual([false]);
  expect(reloadCalls).toEqual([{ terminalId: "t-p1", paneId: "p1", pid: 4242 }]);

  // Explicit reload action does not call installCompanion again.
  expect(await call(muxCompanionRpc, { action: "reload", target: { terminalId: "t-p1", paneId: "p1" } })).toEqual({
    state: "current",
    path: "/p/ext/paseo-mux-pi-input.ts",
    reload: { status: "reloaded" },
  });
  expect(installCalls).toEqual([false]);
  expect(reloadCalls).toHaveLength(2);

  // Working pane -> install still succeeds, reload skipped cleanly without calling reloadCompanion.
  fake.reply("agent.list", {
    type: "agent_list",
    agents: [{ ...agent("p1", "tab-1", "pi", null), agent_status: "working" }],
  });
  expect(await call(muxCompanionRpc, { action: "install", target: { terminalId: "t-p1", paneId: "p1" } })).toEqual({
    state: "current",
    path: "/p/ext/paseo-mux-pi-input.ts",
    reload: { status: "skipped", reason: "Agent is currently working." },
  });
  expect(reloadCalls).toHaveLength(2);

  // Remote pane -> skipped before hitting backend.
  expect(await call(muxCompanionRpc, { action: "reload", target: { terminalId: "hc:box/t1", paneId: "hc:box/t1" } })).toEqual({
    state: "current",
    path: "/p/ext/paseo-mux-pi-input.ts",
    reload: { status: "skipped", reason: "Remote panes cannot be reloaded locally." },
  });
  expect(reloadCalls).toHaveLength(2);
});

describe("mux.pane.close", () => {
  const seedLivePane = () => {
    fake.reply("pane.list", {
      type: "pane_list",
      panes: [pane("p1", "tab1", "/first")],
    });
  };
  const replyCloseOk = () => {
    seedLivePane();
    fake.reply("pane.close", { type: "ok" });
  };

  it("closes matching remote panes via the backend while rejecting mismatched local/remote IDs without touching pane.close", async () => {
    fake.reply("pane.list", {
      type: "pane_list",
      panes: [
        pane("p1", "tab1", "/first"),
        { pane_id: "hc:box/t1", terminal_id: "hc:box/t1", workspace_id: "hc:box/ws:1", tab_id: "hc:box/tab:1", focused: false, cwd: "/remote", agent_status: "unknown", revision: 1 },
      ],
    });
    fake.reply("pane.close", { type: "ok" });
    const { call } = setup();

    // Mixed local/remote terminalId vs paneId is refused immediately with status: "changed" and zero pane.close calls.
    const mixed = muxPaneCloseRpc.output.parse(
      await call(muxPaneCloseRpc, { terminalId: "t-local", paneId: "rex:dev@host/block:b1" }),
    );
    expect(mixed).toMatchObject({ closed: false, status: "changed", archived: [], archiveFailures: [] });
    expect(fake.requestsFor("pane.close")).toHaveLength(0);

    // Matching remote herdr-core pane closes cleanly through backend pane.close.
    const remoteRes = muxPaneCloseRpc.output.parse(
      await call(muxPaneCloseRpc, { terminalId: "hc:box/t1", paneId: "hc:box/t1", archiveChat: false }),
    );
    expect(remoteRes).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(fake.requestsFor("pane.close").at(-1)?.params).toEqual({ pane_id: "hc:box/t1" });
  });

  it("closes the pane, clears finishedUnseen, and skips chat archival when archiveChat is false or omitted", async () => {
    replyCloseOk();
    const finishedUnseen = new FinishedUnseenStore();
    finishedUnseen.markTurnCompleted("t-p1", null);
    expect(finishedUnseen.isUnseen("t-p1", null)).toBe(true);

    const listSpy = vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }));
    const { call } = setup({ finishedUnseen });

    const res1 = muxPaneCloseRpc.output.parse(
      await call(muxPaneCloseRpc, { terminalId: "t-p1", paneId: "p1", archiveChat: false }, { agents: { list: listSpy } }),
    );
    expect(res1).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(fake.requestsFor("pane.close").at(-1)?.params).toEqual({ pane_id: "p1" });
    expect(finishedUnseen.isUnseen("t-p1", null)).toBe(false);
    expect(listSpy).not.toHaveBeenCalled();

    // Omitted archiveChat also defaults to not archiving.
    const res2 = muxPaneCloseRpc.output.parse(
      await call(muxPaneCloseRpc, { terminalId: "t-p1", paneId: "p1" }, { agents: { list: listSpy } }),
    );
    expect(res2).toEqual({ closed: true, archived: [], archiveFailures: [] });
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("archives unarchived mux-* chats bound to terminalId when archiveChat is true", async () => {
    replyCloseOk();
    const finishedUnseen = new FinishedUnseenStore();
    finishedUnseen.markTurnCompleted("t-p1", null);
    const archivedIds: string[] = [];
    const paseo = {
      agents: {
        ...list([
          paseoAgent("chat-1", "mux-pi", "t-p1"),
          paseoAgent("chat-2", "mux-pi", "t-p1"),
          paseoAgent("chat-archived", "mux-pi", "t-p1", { archivedAt: "2026-01-01T00:00:00Z" }),
          paseoAgent("chat-other", "mux-pi", "t-p2"),
          paseoAgent("chat-foreign", "claude", "t-p1"),
        ]).agents,
        ref: (id: string) => ({
          archive: async () => { archivedIds.push(id); },
        }),
      },
    };
    const { call } = setup({ finishedUnseen });

    const res = muxPaneCloseRpc.output.parse(
      await call(muxPaneCloseRpc, { terminalId: "t-p1", paneId: "p1", archiveChat: true }, paseo),
    );
    expect(res).toEqual({ closed: true, archived: ["chat-1", "chat-2"], archiveFailures: [] });
    expect(archivedIds).toEqual(["chat-1", "chat-2"]);
    expect(finishedUnseen.isUnseen("t-p1", null)).toBe(false);
  });

  it("reports partial archive failures and chat listing failure after the pane is already closed", async () => {
    replyCloseOk();
    const { call } = setup();

    // Partial archive failure (one succeeds, one rejects)
    const partialPaseo = {
      agents: {
        ...list([
          paseoAgent("chat-ok", "mux-pi", "t-p1"),
          paseoAgent("chat-fail", "mux-pi", "t-p1"),
        ]).agents,
        ref: (id: string) => ({
          archive: async () => {
            if (id === "chat-fail") throw new Error("disk full");
          },
        }),
      },
    };
    const partial = muxPaneCloseRpc.output.parse(
      await call(muxPaneCloseRpc, { terminalId: "t-p1", paneId: "p1", archiveChat: true }, partialPaseo),
    );
    expect(partial).toEqual({
      closed: true,
      archived: ["chat-ok"],
      archiveFailures: [{ id: "chat-fail", error: "disk full" }],
    });

    // Listing failure after pane.close already succeeded: still returns closed: true with failure recorded.
    const brokenListPaseo = {
      agents: {
        list: async () => { throw new Error("paseo list unavailable"); },
      },
    };
    const listFailed = muxPaneCloseRpc.output.parse(
      await call(muxPaneCloseRpc, { terminalId: "t-p1", paneId: "p1", archiveChat: true }, brokenListPaseo),
    );
    expect(listFailed.closed).toBe(true);
    expect(listFailed.archived).toEqual([]);
    expect(listFailed.archiveFailures).toEqual([
      { id: "t-p1", error: expect.stringContaining("paseo list unavailable") },
    ]);
  });

  it("propagates backend close failure without clearing finishedUnseen or archiving chats", async () => {
    seedLivePane();
    fake.replyError("pane.close", "pane_not_found", "pane already gone");
    const finishedUnseen = new FinishedUnseenStore();
    finishedUnseen.markTurnCompleted("t-p1", null);
    const listSpy = vi.fn();
    const { call } = setup({ finishedUnseen });

    await expect(
      call(muxPaneCloseRpc, { terminalId: "t-p1", paneId: "p1", archiveChat: true }, { agents: { list: listSpy } }),
    ).rejects.toThrow("pane already gone");
    expect(finishedUnseen.isUnseen("t-p1", null)).toBe(true);
    expect(listSpy).not.toHaveBeenCalled();
  });
});

it("mux.overview surfaces blockingSubprocess for local working agents only, skips remote/idle panes, and deduplicates pane.process_info", async () => {
  seed();
  fake.reply("pane.list", {
    type: "pane_list",
    panes: [
      pane("p1", "tab1", "/first"),
      pane("p2", "tab2", "/second"),
      { pane_id: "hc:remote-box/pane-9", terminal_id: "hc:remote-box/term-9", workspace_id: "w1", tab_id: "tab2", focused: false, cwd: "/remote", agent_status: "working", revision: 1 },
    ],
  });
  fake.reply("agent.list", {
    type: "agent_list",
    agents: [
      agent("p1", "tab1", "pi", "paseo-abc"),
      { ...agent("p2", "tab2", "claude", null), agent_status: "idle" },
      { ...agent("hc:remote-box/pane-9", "tab2", "claude", null), terminal_id: "hc:remote-box/term-9", pane_id: "hc:remote-box/pane-9", agent_status: "working" },
    ],
  });
  fake.reply("pane.process_info", {
    type: "pane_process_info",
    process_info: { pane_id: "p1", foreground_process_group_id: 5100, foreground_processes: [{ pid: 5100, name: "pi" }] },
  });
  const probedPids: number[] = [];
  const { call } = setup({
    readBlockingSubprocess: async (pid) => {
      probedPids.push(pid);
      return pid === 5100 ? { command: "npm test", elapsedSec: 42 } : null;
    },
  });
  const overview = muxOverviewRpc.output.parse(await call(muxOverviewRpc, {}, list([])));
  const rows = overview.workspaces[0]!.tabs.flatMap((tab) => tab.agents);
  expect(rows.find((r) => r.paneId === "p1")?.blockingSubprocess).toEqual({ command: "npm test", elapsedSec: 42 });
  expect(rows.find((r) => r.paneId === "p2")?.blockingSubprocess).toBeNull();
  expect(rows.find((r) => r.paneId === "hc:remote-box/pane-9")?.blockingSubprocess).toBeNull();
  // Only the local working agent pid was probed, and pane.process_info was deduplicated with readInputReady.
  expect(probedPids).toEqual([5100]);
  expect(fake.requestsFor("pane.process_info").filter((r) => r.params.pane_id === "p1")).toHaveLength(1);
});

it("mux.overview sets canRestart=false for known direct-launch panes (shell_pid === fgPid) and true for shell-hosted, missing shell_pid, or failed process_info", async () => {
  fake.reply("workspace.list", {
    type: "workspace_list",
    workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, pane_count: 4, tab_count: 1, active_tab_id: "tab1", agent_status: "idle" }],
  });
  fake.reply("tab.list", {
    type: "tab_list",
    tabs: [{ tab_id: "tab1", workspace_id: "w1", number: 1, label: "one", focused: true, pane_count: 4, agent_status: "idle" }],
  });
  const mkAgent = (id: string) => ({
    ...agent(id, "tab1", "pi", `paseo-${id}`),
    agent_status: "idle",
    agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: `/sessions/${id}.jsonl` },
  });
  fake.reply("pane.list", {
    type: "pane_list",
    panes: [pane("p-direct", "tab1", "/a"), pane("p-shell", "tab1", "/a"), pane("p-unknown", "tab1", "/a"), pane("p-fail", "tab1", "/a")],
  });
  fake.reply("agent.list", {
    type: "agent_list",
    agents: [mkAgent("p-direct"), mkAgent("p-shell"), mkAgent("p-unknown"), mkAgent("p-fail")],
  });
  fake.handle("pane.process_info", (req, stream) => {
    const paneId = String(req.params.pane_id);
    if (paneId === "p-fail") {
      stream.end(JSON.stringify({ id: req.id, error: { code: "pane_not_found", message: "gone" } }) + "\n");
      return;
    }
    const byPane: Record<string, object> = {
      "p-direct": { pane_id: "p-direct", shell_pid: 400, foreground_process_group_id: 400, foreground_processes: [{ pid: 400, name: "node", argv0: "pi" }] },
      "p-shell": { pane_id: "p-shell", shell_pid: 100, foreground_process_group_id: 500, foreground_processes: [{ pid: 500, name: "node", argv0: "pi" }] },
      "p-unknown": { pane_id: "p-unknown", shell_pid: null, foreground_process_group_id: 600, foreground_processes: [{ pid: 600, name: "node", argv0: "pi" }] },
    };
    stream.end(JSON.stringify({ id: req.id, result: { type: "pane_process_info", process_info: byPane[paneId] } }) + "\n");
  });

  const { call } = setup({
    harnesses: [{ ...piAdapter, inputReachable: async () => "companion" as const }],
  });
  const overview = muxOverviewRpc.output.parse(await call(muxOverviewRpc, {}, list([])));
  const rows = new Map(overview.workspaces[0]!.tabs[0]!.agents.map((row) => [row.paneId, row]));

  expect(rows.get("p-direct")?.canRestart).toBe(false);
  expect(rows.get("p-shell")?.canRestart).toBe(true);
  expect(rows.get("p-unknown")?.canRestart).toBe(true);
  expect(rows.get("p-fail")?.canRestart).toBe(true);

  // Every pane.process_info call uses cached: true and is deduplicated once per pane via processCache.
  const procReqs = fake.requestsFor("pane.process_info");
  for (const paneId of ["p-direct", "p-shell", "p-unknown", "p-fail"]) {
    const matching = procReqs.filter((r) => r.params.pane_id === paneId);
    expect(matching, paneId).toHaveLength(1);
    expect(matching[0]?.params.cached, paneId).toBe(true);
  }
});

describe("Rex copy attachCommand quoting & backend remote count sync (QA-19, QA-25)", () => {
  it("quotes resolved absolute rex binary paths with spaces in attachCommand and falls back to bare rex when unresolved (QA-25)", async () => {
    fake.reply("workspace.list", {
      type: "workspace_list",
      workspaces: [
        { workspace_id: "rex:session:s1", number: 1, label: "local-rex", focused: true, agent_status: "idle" },
        { workspace_id: "rex:homelab/session:s2", number: 2, label: "remote-rex", focused: false, agent_status: "idle" },
      ],
    });
    fake.reply("tab.list", {
      type: "tab_list",
      tabs: [
        { tab_id: "rex:window:w1", workspace_id: "rex:session:s1", number: 1, label: "w1", focused: true, agent_status: "idle" },
        { tab_id: "rex:homelab/window:w2", workspace_id: "rex:homelab/session:s2", number: 1, label: "w2", focused: false, agent_status: "idle" },
      ],
    });
    fake.reply("pane.list", {
      type: "pane_list",
      panes: [
        { pane_id: "rex:block:b1", terminal_id: "rex:block:b1", workspace_id: "rex:session:s1", tab_id: "rex:window:w1", focused: true, cwd: "/repo", agent_status: "idle", revision: 1 },
        { pane_id: "rex:homelab/block:b2", terminal_id: "rex:homelab/block:b2", workspace_id: "rex:homelab/session:s2", tab_id: "rex:homelab/window:w2", focused: false, cwd: "/srv", agent_status: "idle", revision: 1 },
      ],
    });
    fake.reply("agent.list", { type: "agent_list", agents: [] });

    const { rexFocusArgs } = await import("../server/rex/ids.js");

    // 1. macOS Rex Server.app path with spaces -> shell-quoted absolute path.
    const macPath = "/Applications/Rex Server.app/Contents/MacOS/rex";
    const { call: callMac } = setup({
      findRex: async () => macPath,
      rexFocusArgs,
    });
    const macOverview = muxOverviewRpc.output.parse(await callMac(muxOverviewRpc, {}, list([])));
    const macLocal = macOverview.workspaces[0]!.tabs[0]!.agents[0]!;
    const macRemote = macOverview.workspaces[1]!.tabs[0]!.agents[0]!;
    expect(macLocal.attachCommand).toBe(`'${macPath}' --autostart=false block focus -s session:s1 block:b1`);
    // Rex is local-only: a host-prefixed id from an older version gets no focus command.
    expect(macRemote.attachCommand).toBe("");
    expect(macLocal.attach).toBeNull();

    // 2. Simple absolute path without spaces -> unquoted absolute path.
    const simplePath = "/Users/yue/.local/bin/rex";
    const { call: callSimple } = setup({
      findRex: async () => simplePath,
      rexFocusArgs,
    });
    const simpleOverview = muxOverviewRpc.output.parse(await callSimple(muxOverviewRpc, {}, list([])));
    expect(simpleOverview.workspaces[0]!.tabs[0]!.agents[0]!.attachCommand).toBe(
      `${simplePath} --autostart=false block focus -s session:s1 block:b1`,
    );

    // 3. Unresolved binary (null) -> falls back to bare `rex`.
    const { call: callNull } = setup({
      findRex: async () => null,
      rexFocusArgs,
    });
    const nullOverview = muxOverviewRpc.output.parse(await callNull(muxOverviewRpc, {}, list([])));
    expect(nullOverview.workspaces[0]!.tabs[0]!.agents[0]!.attachCommand).toBe(
      "rex --autostart=false block focus -s session:s1 block:b1",
    );
  });

  it("syncs remoteTerminals for herdr-core in mux.overview and keeps Rex counts local (QA-19)", async () => {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const server = {
      handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => {
        handlers.set(c.name, h);
      }) as never,
    };
    const hcClient = {
      ping: async () => ({ type: "pong" as const, version: "0.2.0", protocol: 1, capabilities: { backend: "herdr-core", liveTerminals: 2 } }),
      integrationList: async () => ({ type: "integration_list" as const, integrations: [] }),
      subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "hc:ws:1", number: 1, label: "hc", focused: true, agent_status: "idle" }] };
        if (method === "tab.list") return { type: "tab_list", tabs: [{ tab_id: "hc:tab:1:1", workspace_id: "hc:ws:1", number: 1, label: "t1", focused: true, agent_status: "idle" }] };
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: [
              { pane_id: "hc:t1", terminal_id: "hc:t1", workspace_id: "hc:ws:1", tab_id: "hc:tab:1:1", focused: true, cwd: "/repo", agent_status: "idle", revision: 1 },
              { pane_id: "hc:homelab/t2", terminal_id: "hc:homelab/t2", workspace_id: "hc:homelab/ws:1", tab_id: "hc:homelab/tab:1:1", focused: false, cwd: "/srv", agent_status: "idle", revision: 1 },
              { pane_id: "hc:homelab/t3", terminal_id: "hc:homelab/t3", workspace_id: "hc:homelab/ws:1", tab_id: "hc:homelab/tab:1:1", focused: false, cwd: "/srv", agent_status: "idle", revision: 1 },
            ],
          };
        }
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: String(params?.pane_id ?? "hc:t1"), foreground_processes: [{ pid: 100, name: "zsh" }] },
          };
        }
        if (method === "agent.list") return { type: "agent_list", agents: [] };
        return {};
      },
    };
    const rexClient = {
      ping: async () => ({ type: "pong" as const, version: "1.0.1", protocol: 1, capabilities: { backend: "rex", sessions: 1 } }),
      integrationList: async () => ({ type: "integration_list" as const, integrations: [] }),
      subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      request: async (method: string) => {
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "rex:session:s1", number: 1, label: "rex", focused: false, agent_status: "idle" }] };
        if (method === "tab.list") return { type: "tab_list", tabs: [] };
        if (method === "pane.list") return { type: "pane_list", panes: [] };
        if (method === "agent.list") return { type: "agent_list", agents: [] };
        return {};
      },
    };
    const tmuxClient = {
      ping: async () => ({ type: "pong" as const, version: "3.4", protocol: 1, capabilities: { backend: "tmux", sessions: 0 } }),
      integrationList: async () => ({ type: "integration_list" as const, integrations: [] }),
      subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      request: async (method: string) => {
        if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
        if (method === "tab.list") return { type: "tab_list", tabs: [] };
        if (method === "pane.list") return { type: "pane_list", panes: [] };
        if (method === "agent.list") return { type: "agent_list", agents: [] };
        return {};
      },
    };

    const { registerManagementRpcs } = await import("../server/rpc.js");
    const stop = registerManagementRpcs(server, {
      readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
      herdrCoreClient: hcClient as never,
      rexClient: rexClient as never,
      tmuxClient: tmuxClient as never,
      harnesses: [piAdapter],
      paseoUsageGuard: async () => ({ configPath: "/tmp/paseo/config.json", usageEnabled: false, safe: true, warning: null }),
    });
    try {
      const overview = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: list([]) }));
      expect(overview.connection).toEqual({ status: "connected", version: expect.any(String) });
      expect(overview.backends?.herdrCore?.terminals).toBe(2);
      expect(overview.backends?.herdrCore?.remoteTerminals).toBe(2);
      expect(overview.backends?.rex?.sessions).toBe(1);
    } finally {
      stop();
    }
  });
});
