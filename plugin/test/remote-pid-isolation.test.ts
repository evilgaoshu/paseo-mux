import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderConnection, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { BackendSubscription } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { discoverSessions } from "../server/discovery.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import { createResolver } from "../server/harness/resolve.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { isRemoteHcAddress } from "../server/herdr-core/ids.js";
import { readHcPersistedResumeRef, resolveHcSessionRef, writeHcSessionHook } from "../server/herdr-core/session-resolve.js";
import { RestartError, restartAgent } from "../server/restart.js";
import { MuxHarnessSession } from "../server/session.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import type { z } from "zod";
import { muxAgentRestartRpc, muxOverviewRpc } from "../shared/rpc.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { createSocketProvider, registerSocketRpcs } from "./support/socket-backend.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: "pi",
    name: "agent-1",
    agent_status: "idle",
    agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: "/s/session.jsonl" },
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

function emptySubscription(): BackendSubscription {
  return {
    [Symbol.asyncIterator]: async function* () {},
    close() {},
  };
}

describe("Issue #16: remote pane PID isolation", () => {
  describe("restartAgent & management RPCs", () => {
    it("rejects restarting remote hc and rex panes before any backend request, process.kill, or inspectInput", async () => {
      const killSpy = vi.spyOn(process, "kill");
      const signalSpy = vi.fn();
      const requestSpy = vi.fn(async () => {
        throw new Error("backend request must not be called for remote restart");
      });
      const inspectSpy = vi.fn(async ({ pid }: { pid: number }) => ({ pid, instanceId: "local" }));
      const adapter = { ...realPiAdapter, inspectInput: inspectSpy };

      for (const target of [
        { terminalId: "hc:m/t1", paneId: "hc:m/t1" },
        { terminalId: "rex:h/block:b-1", paneId: "rex:h/block:b-1" },
        { terminalId: "hc:t1", paneId: "hc:m/t1" },
      ]) {
        const err = await restartAgent(
          { request: requestSpy, signal: signalSpy },
          adapter,
          target,
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RestartError);
        expect(String(err)).toMatch(/remote host/i);
      }

      // Also verify with default signal (`process.kill`) and a colliding local PID (`process.pid`).
      await expect(
        restartAgent({ request: requestSpy }, adapter, { terminalId: "hc:m/t1", paneId: "hc:m/t1" }),
      ).rejects.toThrow(RestartError);
      await expect(
        restartAgent({ request: requestSpy }, adapter, { terminalId: "rex:h/block:b-1", paneId: "rex:h/block:b-1" }),
      ).rejects.toThrow(RestartError);

      expect(requestSpy).not.toHaveBeenCalled();
      expect(signalSpy).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      expect(inspectSpy).not.toHaveBeenCalled();
    });

    it("mux.agent.restart rejects remote hc and rex panes before backend/restart and never calls process.kill; overview sets canRestart=false and skips local inputReachable/readFacts", async () => {
      const fake = await FakeBackend.create();
      cleanups.push(() => fake.close());

      const killSpy = vi.spyOn(process, "kill");
      const restartSpy = vi.fn(async () => ({ pid: 999 }));
      const inputReachableSpy = vi.fn(async (pid: number) => pid === process.pid);
      const summarizeSpy = vi.fn(async () => ({
        summary: {
          sessionStartedAt: "2026-10-01T00:00:00Z",
          lastUserAt: "2026-10-01T00:01:00Z",
          lastAssistantAt: "2026-10-01T00:02:00Z",
          model: "local-model",
          lastAssistantExcerpt: null,
          lastAssistantExcerptAt: null,
          lastUsage: null,
        },
        mtime: "2026-10-01T00:02:00Z",
      }));

      const adapter = {
        ...realPiAdapter,
        inputReachable: inputReachableSpy,
        summarizeTranscript: summarizeSpy,
      };

      const localAgent = makeAgent({
        terminal_id: "hc:t1",
        pane_id: "hc:t1",
        tab_id: "tab1",
        workspace_id: "w1",
      });
      const remoteHcAgent = makeAgent({
        terminal_id: "hc:m/t1",
        pane_id: "hc:m/t1",
        tab_id: "tab1",
        workspace_id: "w1",
      });
      const remoteRexAgent = makeAgent({
        terminal_id: "rex:h/block:b-1",
        pane_id: "rex:h/block:b-1",
        tab_id: "tab1",
        workspace_id: "w1",
      });

      fake.reply("workspace.list", {
        type: "workspace_list",
        workspaces: [{ workspace_id: "w1", number: 1, label: "ws", focused: true, pane_count: 3, tab_count: 1, active_tab_id: "tab1", agent_status: "idle" }],
      });
      fake.reply("tab.list", {
        type: "tab_list",
        tabs: [{ tab_id: "tab1", workspace_id: "w1", number: 1, label: "t1", focused: true, pane_count: 3, agent_status: "idle" }],
      });
      fake.reply("pane.list", {
        type: "pane_list",
        panes: [localAgent, remoteHcAgent, remoteRexAgent].map((a) => ({
          pane_id: a.pane_id,
          terminal_id: a.terminal_id,
          workspace_id: "w1",
          tab_id: "tab1",
          focused: false,
          cwd: "/work",
          agent_status: "idle",
          revision: 1,
        })),
      });
      fake.reply("agent.list", {
        type: "agent_list",
        agents: [localAgent, remoteHcAgent, remoteRexAgent],
      });
      // Collide with local process.pid on every pane
      fake.reply("pane.process_info", {
        type: "pane_process_info",
        process_info: {
          pane_id: "hc:t1",
          foreground_process_group_id: process.pid,
          foreground_processes: [{ pid: process.pid, name: "pi" }],
        },
      });

      type Handler = (input: unknown, ctx: unknown) => Promise<unknown> | unknown;
      const handlers = new Map<string, Handler>();
      registerSocketRpcs(
        { handle: ((contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler); }) as never },
        {
          socketPath: fake.socketPath,
          readSettings: async () => ({ piEnabled: true }),
          connect: async () => ({ version: "1.0.0" }),
          harnesses: [adapter],
          restart: restartSpy,
          companionStatus: async () => ({ state: "current" }),
        },
      );
      const paseo = {
        agents: {
          list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }),
        },
      };

      // 1. mux.agent.restart rejects remote hc and rex panes before invoking restart or process.kill
      await expect(
        handlers.get(muxAgentRestartRpc.name)!({ terminalId: "hc:m/t1", paneId: "hc:m/t1" }, { paseo }),
      ).rejects.toThrow(RestartError);
      await expect(
        handlers.get(muxAgentRestartRpc.name)!({ terminalId: "rex:h/block:b-1", paneId: "rex:h/block:b-1" }, { paseo }),
      ).rejects.toThrow(RestartError);
      expect(restartSpy).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();

      // 2. mux.overview reports canRestart=false, inputReady=null, and skips local inputReachable/readFacts for remote panes
      const overview = (await handlers.get(muxOverviewRpc.name)!({}, { paseo })) as z.infer<typeof muxOverviewRpc.output>;
      const rows = overview.workspaces[0]!.tabs[0]!.agents;
      const byId = new Map(rows.map((r) => [r.terminalId, r]));

      expect(byId.get("hc:t1")).toMatchObject({ canRestart: true, inputReady: true, model: "local-model" });
      expect(byId.get("hc:m/t1")).toMatchObject({ canRestart: false, inputReady: null, model: null });
      expect(byId.get("rex:h/block:b-1")).toMatchObject({ canRestart: false, inputReady: null, model: null });
      expect(inputReachableSpy).toHaveBeenCalledTimes(1);
      expect(inputReachableSpy).toHaveBeenCalledWith(process.pid, { paneId: "hc:t1", terminalId: "hc:t1" });
      expect(summarizeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("discovery & muxBind", () => {
    it("filters remote hc and rex panes out of Import discovery without resolving transcripts or observing panes", async () => {
      const store = new FakeTranscript();
      store.set([{ id: "u1", kind: "user", text: "local prompt" }]);
      const baseAdapter = makeFakeAdapter(store);
      const resolveSpy = vi.fn(baseAdapter.resolveTranscript);
      const adapter = { ...baseAdapter, resolveTranscript: resolveSpy };
      const observeSpy = vi.fn();

      const localHc = makeAgent({
        terminal_id: "hc:t1",
        pane_id: "hc:t1",
        agent: "fake",
        agent_session: { source: "hc:fake", agent: "fake", kind: "id", value: "local-hc" },
      });
      const localRex = makeAgent({
        terminal_id: "rex:block:b-local",
        pane_id: "rex:block:b-local",
        agent: "fake",
        agent_session: { source: "rex:fake", agent: "fake", kind: "id", value: "local-rex" },
      });
      const remoteHc = makeAgent({
        terminal_id: "hc:m/t1",
        pane_id: "hc:m/t1",
        agent: "fake",
        agent_session: { source: "hc:fake", agent: "fake", kind: "id", value: "remote-hc" },
      });
      const remoteRex = makeAgent({
        terminal_id: "rex:h/block:b-1",
        pane_id: "rex:h/block:b-1",
        agent: "fake",
        agent_session: { source: "rex:fake", agent: "fake", kind: "id", value: "remote-rex" },
      });

      const summaries = await discoverSessions(
        adapter,
        [localHc, remoteHc, localRex, remoteRex],
        { type: "sessions", requestId: "req-1", cwd: "/work", limit: 20 },
        { resolver: createResolver([adapter]), observe: observeSpy },
      );

      expect(summaries).toHaveLength(2);
      expect(summaries.map((s) => (s.persistence.data as { terminalId: string }).terminalId)).toEqual([
        "hc:t1",
        "rex:block:b-local",
      ]);
      expect(resolveSpy).toHaveBeenCalledTimes(2);
      expect(resolveSpy.mock.calls.map((c) => c[0]?.value)).toEqual(["local-hc", "local-rex"]);
      expect(observeSpy).not.toHaveBeenCalled();
    });

    it("muxBind rejects remote hc and rex panes before opening a session or calling inspectInput/pane.process_info", async () => {
      const dir = await mkdtemp(join(tmpdir(), "remote-bind-"));
      const socketPath = join(dir, "backend.sock");
      const sentMethods: string[] = [];
      const remoteAgents = [
        makeAgent({ terminal_id: "hc:m/t1", pane_id: "hc:m/t1", agent: "fake" }),
        makeAgent({ terminal_id: "rex:h/block:b-1", pane_id: "rex:h/block:b-1", agent: "fake" }),
      ];

      const server: Server = createServer((stream) => {
        let buf = "";
        stream.setEncoding("utf8");
        stream.on("error", () => {});
        stream.on("data", (chunk: string) => {
          buf += chunk;
          if (!buf.includes("\n")) return;
          const req = JSON.parse(buf.slice(0, buf.indexOf("\n"))) as { id: string; method: string };
          sentMethods.push(req.method);
          const result = req.method === "agent.list"
            ? { type: "agent_list", agents: remoteAgents }
            : { type: "pane_process_info", process_info: { pane_id: "hc:m/t1", foreground_process_group_id: process.pid, foreground_processes: [{ pid: process.pid, name: "fake" }] } };
          stream.end(JSON.stringify({ id: req.id, result }) + "\n");
        });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      cleanups.push(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      });

      const store = new FakeTranscript();
      const baseAdapter = makeFakeAdapter(store);
      const inspectSpy = vi.fn(baseAdapter.inspectInput);
      const launchSpy = vi.fn(async () => {
        throw new Error("must not launch");
      });
      const provider = createSocketProvider(
        { ...baseAdapter, inspectInput: inspectSpy },
        async () => socketPath,
        { launch: launchSpy },
      );
      const connection: ProviderConnection = await provider.connect({
        versions: [1],
        capabilities: ["session.list", "session.persistence", "prompt.message"],
      });
      cleanups.push(() => connection.close());

      const events: ProviderEvent[] = [];
      connection.onEvent((ev) => events.push(ProviderEventSchema.parse(ev)));
      const baseConfig: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };

      for (const [idx, target] of [
        { terminalId: "hc:m/t1", paneId: "hc:m/t1", host: "m" },
        { terminalId: "rex:h/block:b-1", paneId: "rex:h/block:b-1", host: "h" },
        { terminalId: "hc:t1", paneId: "hc:m/t1", host: "m" },
      ].entries()) {
        const reqId = `bind-${idx}`;
        await connection.send({
          type: "session.open",
          requestId: reqId,
          sessionId: `sess-${idx}`,
          config: { ...baseConfig, providerOptions: { [MUX_BIND_OPTION]: { terminalId: target.terminalId, paneId: target.paneId } } },
          history: "skip",
        });
        await vi.waitFor(() => expect(events.some((e) => e.type === "request.failed" && e.requestId === reqId)).toBe(true));
        const failed = events.find((e) => e.type === "request.failed" && e.requestId === reqId);
        expect(failed?.type === "request.failed" ? failed.error.message : "").toMatch(new RegExp(`remote.*${target.host}`, "i"));
      }

      expect(events.some((e) => e.type === "session.opened")).toBe(false);
      expect(sentMethods).toEqual([]);
      expect(inspectSpy).not.toHaveBeenCalled();
      expect(launchSpy).not.toHaveBeenCalled();
    });
  });

  describe("MuxHarnessSession.validateAgent", () => {
    it("freezes remote hc and rex sessions with a clear remote notice, never calling inspectInput or reading local /proc even on local PID collision", async () => {
      for (const target of [
        { terminalId: "hc:m/t1", paneId: "hc:m/t1", host: "m" },
        { terminalId: "rex:h/block:b-1", paneId: "rex:h/block:b-1", host: "h" },
      ]) {
        const store = new FakeTranscript();
        store.set([{ id: "u1", kind: "user", text: "hi" }]);
        const baseAdapter = makeFakeAdapter(store);
        const inspectSpy = vi.fn(async () => {
          throw new Error("inspectInput must not be called for remote pane");
        });
        const requestSpy = vi.fn(async (method: string) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: target.paneId,
                foreground_process_group_id: process.pid,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: process.pid, name: "fake" }],
              },
            };
          }
          return { type: "ok" };
        });

        const agent = makeAgent({
          terminal_id: target.terminalId,
          pane_id: target.paneId,
          agent: "fake",
          agent_session: { source: "remote:fake", agent: "fake", kind: "id", value: "sess-remote-1" },
        });
        const adapter = { ...baseAdapter, inspectInput: inspectSpy };
        const events: ProviderEvent[] = [];
        const session = new MuxHarnessSession("sess-remote", bindingOf(agent, adapter), {
          adapter,
          listAgents: async () => [agent],
          request: mockBackendRequest(requestSpy),
          subscribe: async () => emptySubscription(),
          emit: (ev) => events.push(ev),
        });
        cleanups.push(() => session.close());

        await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");

        expect(session.state.outcome).toBe("readonly");
        expect(session.state.binding.occupant).toBeUndefined();
        expect(inspectSpy).not.toHaveBeenCalled();
        expect(requestSpy).not.toHaveBeenCalled();

        const freezeNotice = events.find(
          (e): e is Extract<ProviderEvent, { type: "session.notice" }> =>
            e.type === "session.notice" && e.notice.id === "history-or-agent-unavailable",
        );
        expect(freezeNotice?.notice.title).toBe("Remote pane cannot be validated locally");
        expect(freezeNotice?.notice.title).not.toBe("Input companion unavailable");
        expect(freezeNotice?.notice.description).toContain(target.host);
      }
    });

    it("never pollutes occupant.instanceId with a real local process starttime on PID collision with a real harness adapter", async () => {
      // Uses the real claudeAdapter (whose inspectInput reads local /proc/<pid>/stat via processInstanceId)
      // and collides the remote pane's PID with `process.pid`.
      const agent = makeAgent({
        terminal_id: "hc:m/t1",
        pane_id: "hc:m/t1",
        agent: "claude",
        agent_session: { source: "hc:claude", agent: "claude", kind: "id", value: "11111111-2222-4333-8444-555555555555" },
      });
      const inspectSpy = vi.spyOn(claudeAdapter, "inspectInput");
      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession("sess-claude-remote", bindingOf(agent, claudeAdapter), {
        adapter: claudeAdapter,
        listAgents: async () => [agent],
        request: mockBackendRequest(async () => ({
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:m/t1",
            foreground_process_group_id: process.pid,
            tty: null,
            foreground_processes: [{ pid: process.pid, name: "claude" }],
          },
        })),
        subscribe: async () => emptySubscription(),
        emit: (ev) => events.push(ev),
      });
      cleanups.push(() => session.close());

      const validated = await session.validateAgent();
      expect(validated).toBeNull();
      expect(session.state.outcome).toBe("readonly");
      expect(session.state.binding.occupant).toBeUndefined();
      expect(inspectSpy).not.toHaveBeenCalled();
    });

    it("does not recover a local binding onto a remote pane sharing the same native session ref", async () => {
      const store = new FakeTranscript();
      const baseAdapter = makeFakeAdapter(store);
      const inspectSpy = vi.fn(baseAdapter.inspectInput);
      const adapter = { ...baseAdapter, inspectInput: inspectSpy };
      const sharedRef = { source: "hc:fake", agent: "fake", kind: "id" as const, value: "shared-session-id" };

      const remoteAgent = makeAgent({
        terminal_id: "rex:h/block:b-1",
        pane_id: "rex:h/block:b-1",
        agent: "fake",
        agent_session: sharedRef,
      });
      const localBinding = {
        harness: "fake",
        terminalId: "hc:t1",
        agentName: "local",
        sessionRef: { kind: "id" as const, value: sharedRef.value },
        cwd: "/work",
        submittedMessages: {},
        occupant: { pid: process.pid, tty: "/dev/pts/1", instanceId: "local-inst" },
      };

      const session = new MuxHarnessSession("sess-recover", localBinding, {
        adapter,
        listAgents: async () => [remoteAgent],
        request: async () => {
          throw new Error("must not query pane.process_info for remote recovery candidate");
        },
        subscribe: async () => emptySubscription(),
        emit: () => {},
      });
      cleanups.push(() => session.close());

      const validated = await session.validateAgent();
      expect(validated).toBeNull();
      expect(session.state.outcome).toBe("readonly");
      expect(inspectSpy).not.toHaveBeenCalled();
    });
  });

  describe("herdr-core remote PID & tty isolation", () => {
    it("skips local hook, Claude PID file, agy /proc fd lock, and persisted terminals.json on remote addresses even with local PID collision", async () => {
      const dir = await mkdtemp(join(tmpdir(), "hc-remote-iso-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));

      const collisionPid = process.pid;
      const fakeHome = join(dir, "home");
      const procRoot = join(dir, "proc");
      const hookStateDir = join(dir, "hc-hooks");
      const hcStateDir = join(dir, "hc-state");

      // Seed colliding local Claude PID file
      await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
      await writeFile(
        join(fakeHome, ".claude", "sessions", `${collisionPid}.json`),
        JSON.stringify({ pid: collisionPid, sessionId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", cwd: "/local" }),
      );

      // Seed colliding local Antigravity /proc/<pid>/fd lock
      const presenceDir = join(fakeHome, ".gemini", "antigravity-cli", "presence");
      const fdDir = join(procRoot, String(collisionPid), "fd");
      await mkdir(presenceDir, { recursive: true });
      await mkdir(fdDir, { recursive: true });
      const lockPath = join(presenceDir, "99999999-8888-4777-8666-555555555555.lock");
      await writeFile(lockPath, "");
      await symlink(lockPath, join(fdDir, "81"));

      // Seed local hook file even for remote filename stem
      await writeHcSessionHook(
        { address: "m/t1", agent: "claude", kind: "id", value: "stale-local-hook-uuid" },
        { hookStateDir },
      );

      // Seed local persisted terminals.json with both local t1 and remote m/t1 entries
      await mkdir(hcStateDir, { recursive: true });
      await writeFile(
        join(hcStateDir, "terminals.json"),
        JSON.stringify({
          terminals: {
            t1: {
              address: "t1",
              resume: {
                words: {
                  [String(collisionPid)]: { time: 1000, record: { argv: ["pi", "--session", "/local/pi-t1.jsonl"] } },
                },
              },
            },
            "m/t1": {
              address: "m/t1",
              resume: {
                words: {
                  [String(collisionPid)]: { time: 1000, record: { argv: ["pi", "--session", "/local/pi-remote.jsonl"] } },
                },
              },
            },
          },
        }),
      );

      const opts = { home: fakeHome, env: {}, procRoot, hookStateDir, hcStateDir };

      expect(isRemoteHcAddress("m/t1")).toBe(true);
      expect(isRemoteHcAddress("hc:m/t1")).toBe(true);
      expect(isRemoteHcAddress("t1")).toBe(false);
      expect(isRemoteHcAddress("hc:t1")).toBe(false);

      // Remote address MUST NOT bind to local Claude PID file, local agy /proc lock, local hook, or local terminals.json
      expect(
        await resolveHcSessionRef(
          { address: "m/t1", agentKind: "claude", foregroundPid: collisionPid, foregroundArgv: ["claude"] },
          opts,
        ),
      ).toBeNull();
      expect(
        await resolveHcSessionRef(
          { address: "hc:m/t1", agentKind: "agy", foregroundPid: collisionPid, foregroundArgv: ["agy"] },
          opts,
        ),
      ).toBeNull();
      expect(
        await resolveHcSessionRef(
          { address: "m/t1", agentKind: "pi", foregroundPid: collisionPid, foregroundArgv: ["pi"] },
          opts,
        ),
      ).toBeNull();
      expect(await readHcPersistedResumeRef("m/t1", "pi", collisionPid, opts)).toBeNull();

      // Layer 2 (in-memory argv flags) still works for remote addresses without local I/O
      expect(
        await resolveHcSessionRef(
          { address: "m/t1", agentKind: "claude", foregroundPid: collisionPid, foregroundArgv: ["claude", "--resume", "remote-arg-uuid-1234"] },
          opts,
        ),
      ).toEqual({ source: "hc:claude", agent: "claude", kind: "id", value: "remote-arg-uuid-1234" });

      // Local address with the exact same PID still resolves normally
      expect(
        await resolveHcSessionRef(
          { address: "t1", agentKind: "claude", foregroundPid: collisionPid, foregroundArgv: ["claude"] },
          opts,
        ),
      ).toEqual({ source: "herdr-core:claude-pid", agent: "claude", kind: "id", value: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
      expect(
        await resolveHcSessionRef(
          { address: "t1", agentKind: "agy", foregroundPid: collisionPid, foregroundArgv: ["agy"] },
          opts,
        ),
      ).toEqual({ source: "herdr-core:agy-pid", agent: "agy", kind: "id", value: "99999999-8888-4777-8666-555555555555" });
      expect(await readHcPersistedResumeRef("t1", "pi", collisionPid, opts)).toEqual({
        source: "hc:pi",
        agent: "pi",
        kind: "path",
        value: "/local/pi-t1.jsonl",
      });
    });

    it("HerdrCoreClient.paneProcessInfo returns tty=null without calling resolveTty for remote panes, and mapTerminal ignores colliding local PID session files", async () => {
      const dir = await mkdtemp(join(tmpdir(), "hc-client-remote-"));
      const socketPath = join(dir, "default.sock");
      const fakeHome = join(dir, "home");
      const collisionPid = process.pid;

      await mkdir(join(fakeHome, ".claude", "sessions"), { recursive: true });
      await writeFile(
        join(fakeHome, ".claude", "sessions", `${collisionPid}.json`),
        JSON.stringify({ pid: collisionPid, sessionId: "12345678-1234-4123-8123-1234567890ab", cwd: "/local" }),
      );

      const localTerm = {
        address: "t1",
        pid: collisionPid,
        cwd: "/local",
        state: "live",
        turn: 1,
        reported: true,
        status: { app: "claude", state: "idle" },
        foreground: { pid: collisionPid, name: "claude", argv: ["claude"], cwd: "/local" },
      };
      const remoteTerm = {
        address: "m/t1",
        pid: collisionPid,
        cwd: "/remote",
        state: "live",
        turn: 1,
        reported: true,
        status: { app: "claude", state: "idle" },
        foreground: { pid: collisionPid, name: "claude", argv: ["claude"], cwd: "/remote" },
      };

      const serverSockets: Array<{ destroy(): void }> = [];
      const server = createServer((sock) => {
        serverSockets.push(sock);
        let buf = "";
        sock.setEncoding("utf8");
        sock.on("error", () => {});
        sock.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line.trim()) continue;
            const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
            if (req.method === "hello") {
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
            } else if (req.method === "terminal.list") {
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { terminals: [localTerm, remoteTerm] } }) + "\n");
            } else if (req.method === "terminal.get") {
              const term = req.params?.terminal === "m/t1" ? remoteTerm : localTerm;
              sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: term }) + "\n");
            }
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      cleanups.push(async () => {
        for (const s of serverSockets) s.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      });

      const resolveTtySpy = vi.fn(async () => "/dev/pts/42");
      const client = createHerdrCoreClient({
        socketPath,
        resolveTty: resolveTtySpy,
        home: fakeHome,
        env: {},
        hookStateDir: join(dir, "hooks"),
        stateDir: join(dir, "state"),
      });

      // Remote paneProcessInfo: tty MUST be null and resolveTty MUST NOT be called
      const remoteProc = await client.paneProcessInfo("hc:m/t1");
      expect(remoteProc.process_info.tty).toBeNull();
      expect(resolveTtySpy).not.toHaveBeenCalled();

      // Local paneProcessInfo: resolves local tty normally
      const localProc = await client.paneProcessInfo("hc:t1");
      expect(localProc.process_info.tty).toBe("/dev/pts/42");
      expect(resolveTtySpy).toHaveBeenCalledTimes(1);
      expect(resolveTtySpy).toHaveBeenCalledWith(collisionPid);

      // agentList / mapTerminal: remote agent must NOT inherit colliding local Claude PID session
      const listed = await client.agentList();
      const byId = new Map(listed.agents.map((a) => [a.terminal_id, a]));
      expect(byId.get("hc:m/t1")?.agent_session).toBeNull();
      expect(byId.get("hc:t1")?.agent_session).toEqual({
        source: "herdr-core:claude-pid",
        agent: "claude",
        kind: "id",
        value: "12345678-1234-4123-8123-1234567890ab",
      });
    });
  });
});
