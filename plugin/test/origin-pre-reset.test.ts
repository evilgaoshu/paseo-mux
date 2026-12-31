import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { AgentListResultSchema } from "../server/backend/protocol.js";
import { OpenSessions } from "../server/bound-sessions.js";
import {
  createPreResetStore,
  PRE_RESET_ARCHIVE_WINDOW_MS,
  settleFreshPane,
  takePreReset,
  type EagerFreshProcess,
} from "../server/origin-pre-reset.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter as realPiAdapter } from "../server/harness/pi/adapter.js";
import { resetAgentInPane, type ResetOrigin } from "../server/reset.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { createSocketProvider } from "./support/socket-backend.js";
import { owning, savedChat } from "./support/origin-owner.js";
import { noChats } from "./support/paseo-handles.js";

const fakeBackends: FakeBackend[] = [];
const openConnections: ProviderConnection[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const conn of openConnections.splice(0)) await conn.close();
  for (const backend of fakeBackends.splice(0)) await backend.close();
});

const BASE_CONFIG: ProviderSessionConfig = { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true };
const ORIGIN = { terminalId: "tmux:%1", paneId: "tmux:%1", agentId: "paseo-1" };
const ref = (id: string) => ({ kind: "path" as const, value: `/sessions/${id}.jsonl` });

type Archive = { kind: "at"; at: () => string | null } | { kind: "throws" } | { kind: "none" };

async function setupRig(
  archive: Archive,
  options: { reportRef?: boolean; onReset?: () => Promise<void> } = {},
) {
  const transcript = new FakeTranscript();
  const adapter = makeFakeAdapter(transcript, { launch: { kind: "fake", args: () => [] } });
  let activeSessionId = "sess-old";
  const resets: ProviderSessionConfig[] = [];
  const resetOrigins: ResetOrigin[] = [];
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
                  return { agent: { id, archivedAt: archive.at(), persistence: savedChat("fake", "tmux:%1", ref("sess-old")) } };
                },
              }),
              list: noChats,
            },
          }),
        }),
    // Stands in for `resetAgentInPane`: binds `freshSessionRef` while the pane still runs it, resets while it runs the
    // origin chat's session, and leaves it alone otherwise.
    resetInPane: async (cfg, origin) => {
      const current = `/sessions/${activeSessionId}.jsonl`;
      if (origin.freshSessionRef?.value === current) reuses.push(current);
      else if (!origin.owner?.sessionRefs.every((owned) => owned.value === current)) return null;
      else {
        resets.push(cfg);
        resetOrigins.push(origin);
        if (options.onReset) await options.onReset();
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

  let probeSeq = 0;
  const probe = async (config: Partial<ProviderSessionConfig> = {}, originOverride: Record<string, unknown> = {}) => {
    const reqId = `draft-probe-${++probeSeq}`;
    await connection.send({
      type: "session.open",
      requestId: reqId,
      sessionId: `probe-${probeSeq}`,
      config: {
        ...BASE_CONFIG,
        ...config,
        env: {},
        providerOptions: { [MUX_ORIGIN_OPTION]: { ...ORIGIN, ...originOverride } },
      },
      history: "skip",
    });
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "session.ready" && e.requestId === reqId)).toBe(true),
    );
  };
  const send = async (config: Partial<ProviderSessionConfig> = {}, originOverride: Record<string, unknown> = {}) => {
    await connection.send({
      type: "session.open",
      requestId: "open-2",
      sessionId: "s2",
      config: {
        ...BASE_CONFIG,
        ...config,
        env: { PASEO_AGENT_ID: "paseo-2" },
        providerOptions: { [MUX_ORIGIN_OPTION]: { ...ORIGIN, ...originOverride } },
      },
      history: "skip",
    });
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-2")).toBe(true),
    );
  };
  return {
    events,
    resets,
    resetOrigins,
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

  it("never resets from a probe when the archive is old, unreadable or not reported; the first message reuses only a known archive", async () => {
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
      if (archive.kind === "at") {
        await rig.send();
        expect(rig.resets).toHaveLength(1);
        continue;
      }
      // Unreadable is unknown for the first message too: it launches in a new pane (which this rig refuses).
      void rig.send().catch(() => {});
      await vi.waitFor(() => expect(rig.launches).toHaveLength(1));
      expect(rig.resets).toEqual([]);
    }
  });

  it("does not reuse the eager reset when the pane moved to another conversation meanwhile", async () => {
    const rig = await setupRig({ kind: "at", at: recently });
    await rig.probe();
    await vi.waitFor(() => expect(rig.resets).toHaveLength(1));
    rig.switchTerminalSession("sess-resumed-elsewhere");
    void rig.send().catch(() => {});
    await vi.waitFor(() => expect(rig.launches).toHaveLength(1));
    expect(rig.reuses).toEqual([]);
    expect(rig.resets).toHaveLength(1);
  });

  it("uses the latest hydrated draft probe payload when a newer probe arrives before archive confirmation (#476)", async () => {
    let archivedAt: string | null = null;
    const rig = await setupRig({ kind: "at", at: () => archivedAt });
    // Early pre-/clear or unhydrated probe reserves the slot while archive is still pending.
    await rig.probe({ model: NATIVE_DEFAULT_MODEL }, { model: "claude-sonnet-4-5" });
    await vi.waitFor(() => expect(rig.refreshes()).toBeGreaterThan(0));
    expect(rig.resets).toEqual([]);

    // Hydrated /clear draft probe arrives before `archivedRecently` sees the archive.
    await rig.probe(
      { model: "claude-sonnet-4-5", thinkingOption: "high", mode: "default" },
      { model: "claude-sonnet-4-5", mode: "default" },
    );
    archivedAt = recently();

    await vi.waitFor(() => expect(rig.resets).toHaveLength(1));
    expect(rig.resets[0]).toMatchObject({
      model: "claude-sonnet-4-5",
      thinkingOption: "high",
      mode: "default",
    });
    expect(rig.resetOrigins[0]).toMatchObject({ model: "claude-sonnet-4-5", mode: "default" });

    await rig.send(
      { model: "claude-sonnet-4-5", thinkingOption: "high", mode: "default" },
      { model: "claude-sonnet-4-5", mode: "default" },
    );
    expect(rig.resets).toHaveLength(1);
    expect(rig.reuses).toEqual(["/sessions/sess-new-1.jsonl"]);
  });

  it("does not mutate an in-flight eager pre-reset when a late probe arrives after archive confirmation (#476)", async () => {
    let releaseReset!: () => void;
    const resetStarted = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });
    let resumeReset!: () => void;
    const resetGate = new Promise<void>((resolve) => {
      resumeReset = resolve;
    });
    const rig = await setupRig(
      { kind: "at", at: recently },
      {
        onReset: async () => {
          releaseReset();
          await resetGate;
        },
      },
    );
    await rig.probe({ model: "claude-sonnet-4-5", thinkingOption: "high" }, { model: "claude-sonnet-4-5" });
    await resetStarted;

    // A late probe arriving while reset is already in flight must not mutate it or spawn a second reset.
    await rig.probe({ model: "opus", thinkingOption: "low" }, { model: "claude-sonnet-4-5" });
    resumeReset();

    await rig.send({ model: "claude-sonnet-4-5", thinkingOption: "high" }, { model: "claude-sonnet-4-5" });
    expect(rig.resets).toHaveLength(1);
    expect(rig.resets[0]).toMatchObject({ model: "claude-sonnet-4-5", thinkingOption: "high" });
    expect(rig.reuses).toEqual(["/sessions/sess-new-1.jsonl"]);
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

  it("leaves a pane that moved to another conversation alone", async () => {
    const { deps, adapter, prompts, signals } = rig({ sessionId: "claude-elsewhere" });
    const origin = { terminalId: "hc:t1", paneId: "hc:t1", owner: owning("claude-old-1111"), freshSessionRef: fresh };
    expect(await resetAgentInPane(deps, adapter, config, origin, new AbortController().signal)).toBeNull();
    expect(prompts).toEqual([]);
    expect(signals).toEqual([]);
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

  it("keeps Stage 1 /clear in-place and binds freshSessionRef without second reset when Paseo auto-populates catalog default thinking (#476)", async () => {
    const claudeCatalog = [
      { id: "claude-sonnet-4-5", label: "claude-sonnet-4-5", thinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "high" },
    ];
    const { deps, adapter, prompts, signals } = rig({
      sessionId: "claude-old-1111",
      argv: ["node", "/bin/claude"],
    });
    const depsWithCatalog = { ...deps, catalogModels: claudeCatalog, nativeDefaultSelectable: false };
    const origin = { terminalId: "hc:t1", paneId: "hc:t1", model: "claude-sonnet-4-5", mode: "default", owner: owning("claude-old-1111") };
    const paseo022Config: ProviderSessionConfig = {
      ...config,
      model: "claude-sonnet-4-5",
      thinkingOption: "high",
      mode: "default",
    };

    // 1. Eager pre-reset stays Stage 1 (`/clear`, zero SIGTERM) instead of restarting.
    const eager = await resetAgentInPane(depsWithCatalog, adapter, paseo022Config, origin, new AbortController().signal);
    expect(prompts).toEqual([{ target: "hc:t1", text: "/clear", expected_pid: 200 }]);
    expect(signals).toEqual([]);
    expect(eager?.sessionRef).toEqual({ kind: "id", value: "claude-new-3333" });

    // 2. First message binds `freshSessionRef` with zero extra writes and zero restarts.
    const bound = await resetAgentInPane(
      depsWithCatalog,
      adapter,
      paseo022Config,
      { ...origin, freshSessionRef: eager!.sessionRef! },
      new AbortController().signal,
    );
    expect(prompts).toHaveLength(1);
    expect(signals).toEqual([]);
    expect(bound?.sessionRef).toEqual({ kind: "id", value: "claude-new-3333" });

    // 3. Explicit non-default thinking (`low`) still triggers Stage 2 restart (reaches writability guard).
    await expect(
      resetAgentInPane(
        depsWithCatalog,
        adapter,
        { ...paseo022Config, thinkingOption: "low" },
        { ...origin, freshSessionRef: eager!.sessionRef! },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/not writable before restart/);
  });

  it("binds Stage 2 freshSessionRef without second restart when eager restart left bare argv and 1st message carries catalog default thinking (#476)", async () => {
    const claudeCatalog = [
      { id: "claude-sonnet-4-5", label: "claude-sonnet-4-5", thinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "high" },
    ];
    // Simulate a pane right after Stage 2 eager restart stripped `--resume` (bare `claude`, no `--effort` flag).
    const { deps, adapter, prompts, signals } = rig({
      sessionId: fresh.value,
      argv: ["node", "/bin/claude"],
    });
    const result = await resetAgentInPane(
      { ...deps, catalogModels: claudeCatalog, nativeDefaultSelectable: false },
      adapter,
      { ...config, model: "claude-sonnet-4-5", thinkingOption: "high", mode: "default" },
      { terminalId: "hc:t1", paneId: "hc:t1", model: "claude-sonnet-4-5", mode: "default", freshSessionRef: fresh },
      new AbortController().signal,
    );
    expect(prompts).toEqual([]);
    expect(signals).toEqual([]);
    expect(result?.sessionRef).toEqual(fresh);
  });

  it("keeps Codex sibling Stage 1 /new in-place and binds freshSessionRef on tmux when catalog default thinking is auto-populated (#476)", async () => {
    const codexCatalog = [
      { id: "gpt-5.4-codex", label: "gpt-5.4-codex", thinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "medium" },
    ];
    const prompts: Array<Record<string, unknown>> = [];
    const signals: number[] = [];
    let sessionId = "codex-old-1111";
    let clock = 0;
    const agent = () => ({
      terminal_id: "tmux:%1",
      name: "paseo-codex",
      agent: "codex",
      agent_status: "idle",
      agent_session: { source: "tmux:codex-pid", agent: "codex", kind: "id", value: sessionId },
      workspace_id: "tmux:ws:$0",
      tab_id: "tmux:tab:@0",
      pane_id: "tmux:%1",
      focused: true,
      interactive_ready: true,
      cwd: "/repo",
      revision: 1,
    });
    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "tmux:%1", terminal_id: "tmux:%1", workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") return { type: "agent_list", agents: [agent()] };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: { pane_id: "tmux:%1", shell_pid: 100, foreground_process_group_id: 220, foreground_processes: [{ pid: 220, name: "codex", argv0: "codex", argv: ["codex"] }] },
        };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 220, instanceId: "220@start", tty: "/dev/ttys002" };
      }
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "tmux:%1", text: "› \n  gpt-5.4-codex medium · 100% left\n" } };
      if (method === "agent.prompt") {
        prompts.push(params ?? {});
        if (params?.text === "/new") sessionId = "codex-new-2222";
        return { type: "agent_prompted", agent: agent() };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const adapter = {
      ...codexAdapter,
      checkResetInput: async () => null,
      submitPrompt: async (_target: unknown, text: string) => {
        prompts.push({ text });
        if (text === "/new") sessionId = "codex-new-2222";
        return { type: "accepted" as const };
      },
      confirmInProcessReset: undefined,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }),
    };
    const deps = {
      request,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      signal: (pid: number) => signals.push(pid),
      checkDirectory: async () => {},
      readProcessInstanceId: async (pid: number) => `${pid}@start`,
      catalogModels: codexCatalog,
      nativeDefaultSelectable: false,
    };
    const codexOrigin = { terminalId: "tmux:%1", paneId: "tmux:%1", model: "gpt-5.4-codex", owner: owning("codex-old-1111") };
    const codexConfig: ProviderSessionConfig = { ...config, model: "gpt-5.4-codex", thinkingOption: "medium" };

    const eager = await resetAgentInPane(deps, adapter, codexConfig, codexOrigin, new AbortController().signal);
    expect(prompts).toEqual([{ text: "/new" }]);
    expect(signals).toEqual([]);
    expect(eager?.sessionRef).toEqual({ kind: "id", value: "codex-new-2222" });

    const bound = await resetAgentInPane(
      deps,
      adapter,
      codexConfig,
      { ...codexOrigin, freshSessionRef: eager!.sessionRef! },
      new AbortController().signal,
    );
    expect(prompts).toHaveLength(1);
    expect(signals).toEqual([]);
    expect(bound?.sessionRef).toEqual({ kind: "id", value: "codex-new-2222" });
  });

  /**
   * A herdr-core-like pane running agy, which has no in-process reset: every `/clear` is a Stage 2 restart that reports
   * no session ref. `state` is what the backend reports; tests change it between the eager reset and the first message.
   */
  function lazyRig() {
    const state = {
      phase: "old" as "old" | "shell" | "fresh",
      ref: null as { source: string; agent: string; kind: "id"; value: string } | null,
      sessionUnreadable: false,
      pid: 300,
      instanceId: "300@t1",
      seq: 1,
      completionSeq: null as number | null,
      history: "",
      failedReads: 0,
      /** Statuses the restarted agent reports before it settles on `idle`. */
      startup: [] as Array<{ agent_status: string; blocked_unconfirmed?: boolean }>,
      reported: "",
    };
    let clock = 0;
    const signals: number[] = [];
    const starts: Array<Record<string, unknown>> = [];
    const agyConfig: ProviderSessionConfig = { ...config, model: "gemini-4-neon", thinkingOption: "high", mode: "full-access" };
    const agyOrigin = { terminalId: "hc:t9", paneId: "hc:t9", model: "gemini-4-neon", thinkingOption: "high", mode: "full-access", owner: owning("ae034b36-old") };
    const oldRef = { source: "herdr-core:agy-pid", agent: "agy", kind: "id" as const, value: "ae034b36-old" };
    const processInfo = (pid: number, name: string, argv: string[]) => ({
      type: "pane_process_info",
      process_info: { pane_id: "hc:t9", shell_pid: 100, foreground_process_group_id: pid, foreground_processes: [{ pid, name, argv0: name, argv }] },
    });

    const request = mockBackendRequest(async (method: string) => {
      if (method === "pane.list") {
        const pane = { pane_id: "hc:t9", terminal_id: "hc:t9", workspace_id: "hc:ws:repo", tab_id: "hc:tab:repo:main" };
        return { type: "pane_list", panes: [{ ...pane, focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }] };
      }
      if (method === "agent.list" || method === "agent.get") {
        if (state.phase === "shell") return method === "agent.list" ? { type: "agent_list", agents: [] } : { type: "agent_info", agent: null };
        const startup = method === "agent.get" ? state.startup.shift() : undefined;
        if (method === "agent.get") state.reported = startup?.agent_status ?? "idle";
        const agent = {
          terminal_id: "hc:t9",
          name: "paseo-agy",
          agent: "agy",
          agent_status: "idle",
          agent_session: state.phase === "old" ? oldRef : state.ref,
          ...(state.sessionUnreadable ? { agent_session_unreadable: true } : {}),
          workspace_id: "hc:ws:repo",
          tab_id: "hc:tab:repo:main",
          pane_id: "hc:t9",
          focused: true,
          interactive_ready: true,
          state_change_seq: state.seq,
          completion_seq: state.completionSeq,
          cwd: "/repo",
          revision: 1,
          ...startup,
        };
        return method === "agent.list" ? { type: "agent_list", agents: [agent] } : { type: "agent_info", agent };
      }
      if (method === "pane.process_info") {
        if (state.phase === "shell") return processInfo(100, "bash", ["-bash"]);
        const argv = ["agy", "--model", "gemini-4-neon", "--effort", "high", "--dangerously-skip-permissions"];
        return processInfo(state.pid, "agy", argv);
      }
      if (method === "pane.process_identity") {
        const shell = state.phase === "shell";
        const identity = { pid: shell ? 100 : state.pid, instanceId: shell ? "100@t0" : state.instanceId };
        return { type: "pane_process_identity", supported: true, remote: false, host: null, tty: "/dev/pts/3", ...identity };
      }
      if (method === "pane.read") {
        if (state.failedReads > 0) {
          state.failedReads--;
          throw new Error("read failed");
        }
        const composer = "───\n> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n───\n? for shortcuts\n";
        return { type: "pane_read", read: { pane_id: "hc:t9", text: state.history + composer } };
      }
      if (method === "pane.send_keys") return { type: "ok" };
      if (method === "agent.start") {
        starts.push({});
        state.phase = "fresh";
        state.ref = null;
        state.pid = 400 + starts.length;
        state.instanceId = `${state.pid}@t2`;
        return { type: "agent_started", agent: { terminal_id: "hc:t9", pane_id: "hc:t9", agent: "agy", agent_status: "idle" } };
      }
      throw new Error(`unexpected method: ${method}`);
    });

    const deps = {
      request,
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
      signal: (pid: number) => {
        signals.push(pid);
        state.phase = "shell";
      },
      checkDirectory: async () => {},
      readProcessInstanceId: async (pid: number) => (pid === state.pid ? state.instanceId : `${pid}@t0`),
      inspectLocalProcess: async (pid: number) => ({ pid, name: "bash", argv: ["-bash"], cmdline: "-bash", instanceId: `${pid}@t0` }),
    };
    const adapter = { ...agyAdapter, inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }) };
    const reset = (origin: ResetOrigin) => resetAgentInPane(deps, adapter, agyConfig, origin, new AbortController().signal);
    const listAgents = async () => {
      const reply = (await request("agent.list")) as { agents: Array<Record<string, unknown>> };
      return AgentListResultSchema.parse(reply).agents;
    };
    /** The eager `/clear` as the provider runs it, returning the first message's origin. */
    const eagerClear = async () => {
      const launched = await reset(agyOrigin);
      const settled = await settleFreshPane({ listAgents, request }, launched!, new AbortController().signal);
      const freshProcess: EagerFreshProcess = {
        ...launched!.freshProcess!,
        activity: settled!.activity,
        previousRef: { kind: oldRef.kind, value: oldRef.value },
      };
      return { launched, origin: { ...agyOrigin, freshProcess } };
    };
    return { state, signals, starts, reset, eagerClear, listAgents, request, oldRef };
  }

  it("reuses a lazy-ref Stage 2 eager /clear restart (e.g. agy at turn 0 with sessionRef: null) without restarting twice", async () => {
    const { signals, starts, reset, eagerClear } = lazyRig();
    const { launched, origin } = await eagerClear();
    expect(launched).toMatchObject({ terminalId: "hc:t9", sessionRef: null, freshProcess: { pid: 401, instanceId: "401@t2" } });

    expect(await reset(origin)).toMatchObject({ terminalId: "hc:t9", sessionRef: null });
    expect(signals).toEqual([300]);
    expect(starts).toHaveLength(1);
  });

  it("binds a session ref that arrived after the eager restart, while nothing happened in the pane", async () => {
    const { state, starts, reset, eagerClear } = lazyRig();
    const { origin } = await eagerClear();
    state.ref = { source: "herdr-core:agy-pid", agent: "agy", kind: "id", value: "late-conv" };

    expect(await reset(origin)).toMatchObject({ sessionRef: { kind: "id", value: "late-conv" } });
    expect(starts).toHaveLength(1);
  });

  it("restarts again when the previous conversation is reported", async () => {
    const { state, starts, reset, eagerClear, oldRef } = lazyRig();
    const { origin } = await eagerClear();
    state.ref = oldRef;
    await reset(origin);
    expect(starts).toHaveLength(2);
  });

  type Rig = ReturnType<typeof lazyRig>;
  it.each<[string, (rig: Rig) => void]>([
    ["a turn ran in the terminal", ({ state }) => { state.seq = 6; state.completionSeq = 6; }],
    ["the output changed without the counters moving", ({ state }) => { state.history = "> remember 42\n  Noted.\n"; }],
    ["the output cannot be read", ({ state }) => { state.failedReads = 1; }],
    ["the session ref is unreadable", ({ state }) => { state.sessionUnreadable = true; }],
    ["the process was replaced", ({ state }) => { state.instanceId = "replaced"; }],
  ])("leaves the restarted pane alone when %s", async (_name, change) => {
    const rig = lazyRig();
    const { origin } = await rig.eagerClear();
    change(rig);
    expect(await rig.reset(origin)).toBeNull();
    expect(rig.signals).toEqual([300]);
    expect(rig.starts).toHaveLength(1);
  });

  it("takes no baseline from a pane that never holds still or cannot be read", async () => {
    const { state, listAgents, request, eagerClear } = lazyRig();
    await eagerClear();
    const pane = { terminalId: "hc:t9", paneId: "hc:t9" };
    let paints = 0;
    const painting = mockBackendRequest(async () => ({ type: "pane_read", read: { pane_id: "hc:t9", text: `frame ${paints++}` } }));
    vi.useFakeTimers();
    try {
      const never = settleFreshPane({ listAgents, request: painting }, pane, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await never).toBeNull();
      state.failedReads = Number.POSITIVE_INFINITY;
      const unreadable = settleFreshPane({ listAgents, request }, pane, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await unreadable).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not take the restarted agent for ready on one unconfirmed sign-in block", async () => {
    const { state, reset } = lazyRig();
    state.startup = [{ agent_status: "blocked", blocked_unconfirmed: true }];
    const launched = await reset({ terminalId: "hc:t9", paneId: "hc:t9", owner: owning("ae034b36-old") });
    expect(launched?.sessionRef).toBeNull();
    expect(state.reported).toBe("idle");
  });

  it("eager /clear provider flow skips the 10s waitForFreshRef stall and reuses freshProcess for lazy-ref agy", async () => {
    const transcript = new FakeTranscript();
    const adapter = {
      ...makeFakeAdapter(transcript, { launch: { kind: "agy", args: () => [] } }),
      sessionRefTiming: "lazy" as const,
    };
    let phase: "old" | "fresh" = "old";
    const resets: ResetOrigin[] = [];
    const reuses: EagerFreshProcess[] = [];

    const backend = await FakeBackend.create();
    fakeBackends.push(backend);
    backend.handle("agent.list", (req, stream) => {
      const agents = [
        {
          terminal_id: "hc:t9",
          name: "agy-one",
          agent: "agy",
          agent_status: "idle",
          agent_session: phase === "old" ? { source: "hc:agy-pid", agent: "agy", kind: "id", value: "old-conv" } : null,
          workspace_id: "hc:ws:repo",
          tab_id: "hc:tab:repo:main",
          pane_id: "hc:t9",
          focused: true,
          interactive_ready: true,
          cwd: "/repo",
          revision: 1,
        },
      ];
      stream.end(`${JSON.stringify({ id: req.id, result: { type: "agent_list", agents } })}\n`);
    });
    backend.handle("pane.process_info", (req, stream) => {
      const pid = phase === "old" ? 300 : 401;
      stream.end(
        `${JSON.stringify({
          id: req.id,
          result: {
            type: "pane_process_info",
            process_info: { pane_id: "hc:t9", foreground_process_group_id: pid, foreground_processes: [{ pid, name: "agy" }] },
          },
        })}\n`,
      );
    });

    backend.handle("pane.read", (req, stream) => {
      stream.end(`${JSON.stringify({ id: req.id, result: { type: "pane_read", read: { pane_id: "hc:t9", text: "> \n" } } })}\n`);
    });

    const provider = createSocketProvider(adapter, async () => backend.socketPath, {
      ignoreDraftControlsProbe: true,
      openSessions: new OpenSessions(),
      isAgentArchived: () => false,
      getPaseo: () => ({
        agents: {
          ref: (id: string) => ({
            respondToPermission: async () => {},
            refresh: async () => ({
              agent: { id, archivedAt: recently(), persistence: savedChat("fake", "hc:t9", { kind: "id", value: "old-conv" }) },
            }),
          }),
          list: noChats,
        },
      }),
      resetInPane: async (cfg, origin) => {
        if (origin.freshProcess?.pid === 401 && origin.freshProcess.instanceId === "401@start") {
          reuses.push(origin.freshProcess);
        } else {
          resets.push(origin);
          phase = "fresh";
        }
        return {
          agentName: "agy-one",
          terminalId: origin.terminalId,
          paneId: origin.paneId ?? origin.terminalId,
          tabId: "hc:tab:repo:main",
          workspaceId: "hc:ws:repo",
          createdWorkspace: false,
          cwd: cfg.cwd,
          sessionRef: null,
          freshProcess: { pid: 401, instanceId: "401@start" },
        };
      },
      launch: async () => {
        throw new Error("unexpected launch in a new pane");
      },
    });

    const connection = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message"],
    });
    openConnections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((e) => events.push(e));

    const lazyOrigin = { terminalId: "hc:t9", paneId: "hc:t9", agentId: "paseo-agy-1" };
    await connection.send({
      type: "session.open",
      requestId: "probe-agy",
      sessionId: "p-agy",
      config: { ...BASE_CONFIG, env: {}, providerOptions: { [MUX_ORIGIN_OPTION]: lazyOrigin } },
      history: "skip",
    });
    await vi.waitFor(() => expect(resets).toHaveLength(1));

    const t0 = Date.now();
    await connection.send({
      type: "session.open",
      requestId: "open-agy",
      sessionId: "s-agy",
      config: { ...BASE_CONFIG, env: { PASEO_AGENT_ID: "paseo-agy-2" }, providerOptions: { [MUX_ORIGIN_OPTION]: lazyOrigin } },
      history: "skip",
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "session.ready" && e.requestId === "open-agy")).toBe(true));

    // Must complete promptly (no 10s waitForFreshRef stall) and reuse the fresh process with zero second reset.
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(resets).toHaveLength(1);
    expect(reuses).toEqual([
      { pid: 401, instanceId: "401@start", activity: expect.any(String), previousRef: { kind: "id", value: "old-conv" } },
    ]);
  });
});
