import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { createPreResetStore, PRE_RESET_ARCHIVE_WINDOW_MS, takePreReset } from "../server/origin-pre-reset.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import { resetAgentInPane } from "../server/reset.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { createSocketProvider } from "./support/socket-backend.js";

const fakeBackends: FakeBackend[] = [];
const openConnections: ProviderConnection[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const conn of openConnections.splice(0)) await conn.close();
  for (const backend of fakeBackends.splice(0)) await backend.close();
});

const BASE_CONFIG: ProviderSessionConfig = { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true };
const ORIGIN = { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-1" };

type Archive = { kind: "at"; at: () => string | null } | { kind: "throws" } | { kind: "none" };

async function setupRig(archive: Archive, options: { reportRef?: boolean } = {}) {
  const transcript = new FakeTranscript();
  const adapter = makeFakeAdapter(transcript, { launch: { kind: "fake", args: () => [] } });
  let activeSessionId = "sess-old";
  const resets: ProviderSessionConfig[] = [];
  const reuses: string[] = [];
  const launches: ProviderSessionConfig[] = [];
  let refreshes = 0;

  const backend = await FakeBackend.create();
  fakeBackends.push(backend);
  backend.handle("agent.list", (req, stream) => {
    const agents = [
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
    ];
    stream.end(`${JSON.stringify({ id: req.id, result: { type: "agent_list", agents } })}\n`);
  });
  backend.handle("pane.process_info", (req, stream) => {
    const result = {
      type: "pane_process_info",
      process_info: { pane_id: "tmux:%1", foreground_process_group_id: 42, foreground_processes: [{ pid: 42, name: "fake" }] },
    };
    stream.end(`${JSON.stringify({ id: req.id, result })}\n`);
  });

  const provider = createSocketProvider(adapter, async () => backend.socketPath, {
    ignoreDraftControlsProbe: true,
    openSessions: new OpenSessions(),
    isAgentArchived: () => false,
    ...(archive.kind === "none"
      ? {}
      : {
          getPaseo: () => ({
            agents: {
              ref: (id: string) => ({
                respondToPermission: async () => {},
                refresh: async () => {
                  refreshes++;
                  if (archive.kind === "throws") throw new Error("refresh failed");
                  return { agent: { id, archivedAt: archive.at() } };
                },
              }),
            },
          }),
        }),
    // Stands in for `resetAgentInPane`: binds `freshSessionRef` while the pane still runs it, resets otherwise.
    resetInPane: async (cfg, origin) => {
      const current = `/sessions/${activeSessionId}.jsonl`;
      if (origin.freshSessionRef?.value === current) reuses.push(current);
      else {
        resets.push(cfg);
        activeSessionId = `sess-new-${resets.length}`;
      }
      return {
        agentName: "agent-one",
        terminalId: origin.terminalId,
        paneId: origin.paneId ?? origin.terminalId,
        tabId: "tmux:tab:@0",
        workspaceId: "tmux:ws:$0",
        createdWorkspace: false,
        cwd: cfg.cwd,
        // A Stage 2 restart can return before the backend reports the new session.
        sessionRef: options.reportRef === false ? null : { kind: "path", value: `/sessions/${activeSessionId}.jsonl` },
      };
    },
    launch: async (cfg) => {
      launches.push(cfg);
      throw new Error("unexpected launch in a new pane");
    },
  });

  const connection = await provider.connect({
    versions: [1],
    capabilities: ["session.list", "session.persistence", "prompt.message"],
  });
  openConnections.push(connection);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  const probe = async (config: Partial<ProviderSessionConfig> = {}) => {
    await connection.send({
      type: "session.open",
      requestId: "draft-probe",
      sessionId: "probe-1",
      config: { ...BASE_CONFIG, ...config, env: {}, providerOptions: { [MUX_ORIGIN_OPTION]: ORIGIN } },
      history: "skip",
    });
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "session.ready" && e.requestId === "draft-probe")).toBe(true),
    );
  };
  const send = async (config: Partial<ProviderSessionConfig> = {}) => {
    await connection.send({
      type: "session.open",
      requestId: "open-2",
      sessionId: "s2",
      config: { ...BASE_CONFIG, ...config, env: { PASEO_AGENT_ID: "paseo-2" }, providerOptions: { [MUX_ORIGIN_OPTION]: ORIGIN } },
      history: "skip",
    });
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-2")).toBe(true),
    );
  };
  return {
    events,
    resets,
    reuses,
    launches,
    probe,
    send,
    refreshes: () => refreshes,
    switchTerminalSession: (id: string) => {
      activeSessionId = id;
    },
  };
}

const recently = () => new Date(Date.now() - 1_000).toISOString();

describe("eager /clear: the draft probe resets the origin pane without waiting for a message", () => {
  it("resets as soon as Paseo reports the origin chat archived, and the first message binds that fresh session", async () => {
    const rig = await setupRig({ kind: "at", at: recently });
    await rig.probe();
    await vi.waitFor(() => expect(rig.resets).toHaveLength(1));
    // A second probe of the same draft (config change, remount) never resets again.
    await rig.probe();

    await rig.send();
    expect(rig.resets).toHaveLength(1);
    expect(rig.reuses).toEqual(["/sessions/sess-new-1.jsonl"]);
    expect(rig.launches).toEqual([]);
    const opened = rig.events.find((e) => e.type === "session.opened" && e.sessionId === "s2");
    expect(opened).toMatchObject({
      persistence: { data: { terminalId: "tmux:%1", sessionRef: { value: "/sessions/sess-new-1.jsonl" } } },
    });
  });

  it("binds the fresh session on the first message even when the restart returned before its ref was reported", async () => {
    const rig = await setupRig({ kind: "at", at: recently }, { reportRef: false });
    await rig.probe();
    await vi.waitFor(() => expect(rig.resets).toHaveLength(1));
    await rig.send();
    expect(rig.resets).toHaveLength(1);
    expect(rig.reuses).toEqual(["/sessions/sess-new-1.jsonl"]);
  });

  it("waits for an archive that lands after the probe (Paseo opens the draft before archiving)", async () => {
    let archivedAt: string | null = null;
    const rig = await setupRig({ kind: "at", at: () => archivedAt });
    await rig.probe();
    await vi.waitFor(() => expect(rig.refreshes()).toBeGreaterThan(0));
    expect(rig.resets).toEqual([]);
    archivedAt = recently();
    await vi.waitFor(() => expect(rig.resets).toHaveLength(1));
  });

  it("lets a later probe start again when an earlier one saw no recent archive", async () => {
    let archivedAt: string | null = new Date(Date.now() - PRE_RESET_ARCHIVE_WINDOW_MS - 60_000).toISOString();
    const rig = await setupRig({ kind: "at", at: () => archivedAt });
    await rig.probe();
    await vi.waitFor(() => expect(rig.refreshes()).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(rig.resets).toEqual([]);
    archivedAt = recently();
    await rig.probe();
    await vi.waitFor(() => expect(rig.resets).toHaveLength(1));
  });

  it("never resets from a probe when the archive is old, unreadable or not reported; the first message resets as before", async () => {
    for (const archive of [
      { kind: "at", at: () => new Date(Date.now() - PRE_RESET_ARCHIVE_WINDOW_MS - 60_000).toISOString() },
      { kind: "throws" },
      { kind: "none" },
    ] satisfies Archive[]) {
      const rig = await setupRig(archive);
      await rig.probe();
      if (archive.kind !== "none") await vi.waitFor(() => expect(rig.refreshes()).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rig.resets).toEqual([]);
      if (archive.kind === "none") continue;
      await rig.send();
      expect(rig.resets).toHaveLength(1);
    }
  });

  it("does not reuse the eager reset when the pane moved to another conversation meanwhile", async () => {
    const rig = await setupRig({ kind: "at", at: recently });
    await rig.probe();
    await vi.waitFor(() => expect(rig.resets).toHaveLength(1));
    rig.switchTerminalSession("sess-resumed-elsewhere");
    await rig.send();
    expect(rig.reuses).toEqual([]);
    expect(rig.resets).toHaveLength(2);
  });
});

describe("takePreReset", () => {
  const ref = { kind: "path" as const, value: "/sessions/fresh.jsonl" };

  it("hands an entry out once and returns null without one or when the reset failed", async () => {
    const store = createPreResetStore();
    const signal = new AbortController().signal;
    expect(await takePreReset(store, "a1", signal)).toBeNull();
    store.start("a1", { result: Promise.resolve(ref) });
    expect(store.start("a1", { result: Promise.resolve(null) })).toBe(false);
    expect(await takePreReset(store, "a1", signal)).toEqual(ref);
    expect(await takePreReset(store, "a1", signal)).toBeNull();
    store.start("a2", { result: Promise.reject(new Error("boom")) });
    expect(await takePreReset(store, "a2", signal)).toBeNull();
    const mine = { result: Promise.resolve(ref) };
    store.start("a3", mine);
    store.release("a3", { result: Promise.resolve(null) });
    expect(store.has("a3")).toBe(true);
    store.release("a3", mine);
    expect(store.has("a3")).toBe(false);
  });

  it("stops waiting when the first message is cancelled", async () => {
    const store = createPreResetStore();
    store.start("a1", { result: new Promise(() => {}) });
    const controller = new AbortController();
    const pending = takePreReset(store, "a1", controller.signal);
    controller.abort();
    expect(await pending).toBeNull();
  });
});

describe("resetAgentInPane with freshSessionRef", () => {
  function rig(options: { sessionId: string; argv?: string[] }) {
    const prompts: Array<Record<string, unknown>> = [];
    const signals: number[] = [];
    let sessionId = options.sessionId;
    let clock = 0;
    const agent = () => ({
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
    });
    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        const pane = { pane_id: "hc:t1", terminal_id: "hc:t1", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo:main" };
        return { type: "pane_list", panes: [{ ...pane, focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }] };
      }
      if (method === "agent.list") return { type: "agent_list", agents: [agent()] };
      if (method === "pane.process_info") {
        const argv = options.argv ?? ["claude"];
        const proc = { pid: 200, name: "claude", argv0: "claude", argv };
        return {
          type: "pane_process_info",
          process_info: { pane_id: "hc:t1", shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [proc] },
        };
      }
      if (method === "pane.process_identity") {
        const identity = { supported: true, remote: false, host: null, pid: 200, instanceId: "200@start", tty: "/dev/ttys001" };
        return { type: "pane_process_identity", ...identity };
      }
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: "❯ \n" } };
      if (method === "agent.prompt") {
        prompts.push(params ?? {});
        if (params?.text === "/clear") sessionId = "claude-new-3333";
        return { type: "agent_prompted", agent: agent() };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const deps = {
      request,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      signal: (pid: number) => signals.push(pid),
      checkDirectory: async () => {},
      readProcessInstanceId: async (pid: number) => `${pid}@start`,
      inspectLocalProcess: async (pid: number) => ({ pid, name: "zsh", argv: ["-zsh"], cmdline: "-zsh", instanceId: `${pid}@start` }),
    };
    const adapter = { ...claudeAdapter, inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }) };
    return { deps, adapter, prompts, signals };
  }
  const config: ProviderSessionConfig = { ...BASE_CONFIG, env: { PASEO_AGENT_ID: "agent-2" } };
  const fresh = { kind: "id" as const, value: "claude-fresh-2222" };

  it("binds the fresh conversation without writing or signalling when nothing needs a restart", async () => {
    const { deps, adapter, prompts, signals } = rig({ sessionId: fresh.value });
    const origin = { terminalId: "hc:t1", paneId: "hc:t1", freshSessionRef: fresh };
    const result = await resetAgentInPane(deps, adapter, config, origin, new AbortController().signal);
    expect(prompts).toEqual([]);
    expect(signals).toEqual([]);
    expect(result).toMatchObject({ terminalId: "hc:t1", paneId: "hc:t1", agentName: "paseo-claude", sessionRef: fresh });
  });

  it("resets as usual when the pane moved to another conversation", async () => {
    const { deps, adapter, prompts } = rig({ sessionId: "claude-elsewhere" });
    const origin = { terminalId: "hc:t1", paneId: "hc:t1", freshSessionRef: fresh };
    const result = await resetAgentInPane(deps, adapter, config, origin, new AbortController().signal);
    expect(prompts).toEqual([{ target: "hc:t1", text: "/clear", expected_pid: 200 }]);
    expect(result?.sessionRef).toEqual({ kind: "id", value: "claude-new-3333" });
  });

  it("does not bind the fresh conversation when the draft asks for a model that needs a restart", async () => {
    const { deps, adapter, prompts } = rig({ sessionId: fresh.value });
    const origin = { terminalId: "hc:t1", paneId: "hc:t1", model: "sonnet", freshSessionRef: fresh };
    // Claude can't switch model in place, so the reset goes straight to the Stage 2 restart (whose first step, the
    // writability check, this mock backend does not implement).
    await expect(
      resetAgentInPane(deps, adapter, { ...config, model: "opus" }, origin, new AbortController().signal),
    ).rejects.toThrow(/not writable before restart/);
    expect(prompts).toEqual([]);
  });

  it("re-syncs Pi companion config on freshSessionRef bind only when live config drifted, skips degraded and native-default", async () => {
    const freshPi = { kind: "path" as const, value: "/sessions/pi-fresh.jsonl" };
    const runPiFresh = async (scenario: {
      liveModel: string | null;
      liveThinking: string | null;
      config: ProviderSessionConfig;
      origin: { terminalId: string; paneId: string; model?: string; thinkingOption?: string };
      degraded?: boolean;
      nativeDefaultSelectable?: boolean;
    }) => {
      const prompts: Array<Record<string, unknown>> = [];
      const signals: number[] = [];
      const configured: Array<{ model?: string; thinkingLevel?: string }> = [];
      let clock = 0;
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
            agents: [{ terminal_id: "hc:p1", name: "pi-main", agent: "pi", agent_status: "idle", agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: freshPi.value }, workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo", pane_id: "hc:p1", focused: true, interactive_ready: true, cwd: "/repo", revision: 1 }],
          };
        }
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: { pane_id: "hc:p1", shell_pid: 10, foreground_process_group_id: 210, foreground_processes: [{ pid: 210, name: "node", argv0: "pi", argv: ["pi"] }] },
          };
        }
        if (method === "pane.process_identity") {
          return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 210, instanceId: "210@1", tty: null };
        }
        if (method === "agent.prompt") {
          prompts.push(params ?? {});
          return { type: "agent_prompted", agent: {} };
        }
        throw new Error(`unexpected method: ${method}`);
      });

      const adapter = {
        ...realPiAdapter,
        inspectInput: async ({ pid }: { pid: number }) => ({
          pid,
          instanceId: scenario.degraded ? `backend:${pid}@1` : `pi-inst-${pid}`,
        }),
        readConfig: async () => ({ model: scenario.liveModel, thinkingLevel: scenario.liveThinking, models: [] }),
        configure: async (_target: unknown, changes: { model?: string; thinkingLevel?: string }) => {
          configured.push(changes);
          return { type: "configured" as const, config: { model: changes.model ?? scenario.liveModel, thinkingLevel: changes.thinkingLevel ?? scenario.liveThinking, models: [] } };
        },
      };

      const result = await resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms: number) => {
            clock += ms;
          },
          signal: (pid: number) => signals.push(pid),
          checkDirectory: async () => {},
          readProcessInstanceId: async (pid: number) => `${pid}@1`,
          ...(scenario.nativeDefaultSelectable !== undefined ? { nativeDefaultSelectable: scenario.nativeDefaultSelectable } : {}),
        },
        adapter,
        scenario.config,
        { ...scenario.origin, freshSessionRef: freshPi },
        new AbortController().signal,
      );
      return { result, prompts, signals, configured };
    };

    // 1. Background pre-reset left Pi on startup default -> freshSessionRef bind re-syncs both without `/new` or SIGTERM.
    const driftedBoth = await runPiFresh({
      liveModel: "anthropic/claude-opus-5-5",
      liveThinking: "medium",
      config: { ...config, model: "anthropic/claude-fable-5", thinkingOption: "high" },
      origin: { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
    });
    expect(driftedBoth.prompts).toEqual([]);
    expect(driftedBoth.signals).toEqual([]);
    expect(driftedBoth.configured).toEqual([{ model: "anthropic/claude-fable-5", thinkingLevel: "high" }]);
    expect(driftedBoth.result?.sessionRef).toEqual(freshPi);

    // 2. Only thinking drifted -> re-syncs thinkingLevel only.
    const driftedThinking = await runPiFresh({
      liveModel: "anthropic/claude-fable-5",
      liveThinking: "medium",
      config: { ...config, model: "anthropic/claude-fable-5", thinkingOption: "high" },
      origin: { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
    });
    expect(driftedThinking.prompts).toEqual([]);
    expect(driftedThinking.configured).toEqual([{ thinkingLevel: "high" }]);

    // 3. Background pre-reset already synced -> zero extra configure calls.
    const alreadySynced = await runPiFresh({
      liveModel: "anthropic/claude-fable-5",
      liveThinking: "high",
      config: { ...config, model: "anthropic/claude-fable-5", thinkingOption: "high" },
      origin: { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
    });
    expect(alreadySynced.prompts).toEqual([]);
    expect(alreadySynced.configured).toEqual([]);

    // 4. Degraded Pi -> zero configure calls.
    const degraded = await runPiFresh({
      liveModel: "anthropic/claude-opus-5-5",
      liveThinking: "medium",
      config: { ...config, model: "anthropic/claude-fable-5", thinkingOption: "high" },
      origin: { terminalId: "hc:p1", paneId: "hc:p1", model: "anthropic/claude-fable-5", thinkingOption: "high" },
      degraded: true,
    });
    expect(degraded.configured).toEqual([]);

    // 5. Legacy origin + native-default -> never passes `native-default` to `configure`.
    const nativeDefault = await runPiFresh({
      liveModel: "anthropic/claude-opus-5-5",
      liveThinking: "medium",
      config: { ...config, model: NATIVE_DEFAULT_MODEL },
      origin: { terminalId: "hc:p1", paneId: "hc:p1" },
    });
    expect(nativeDefault.configured).toEqual([]);
  });
});
