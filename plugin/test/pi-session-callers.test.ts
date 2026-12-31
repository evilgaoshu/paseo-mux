import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { muxPaneCloseRpc } from "../shared/rpc.js";
import { MUX_ORIGIN_OPTION } from "../shared/model.js";
import type { PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo, AgentSessionRef } from "../server/backend/protocol.js";
import { sessionMatcher } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { canConsumeDeferredSessionSwitch, disarmPendingSessionSwitchIfOldTranscriptAdvanced, tryArmDeferredLazyReset } from "../server/deferred-session-rebind.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { FORK_SCAN_INTERVAL_MS } from "../server/forks.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { createResolver } from "../server/harness/resolve.js";
import type { NativeFork, TranscriptSnapshot } from "../server/harness/types.js";
import { holdSession } from "../server/past-sessions.js";
import { createMuxNotifier } from "../server/notifications.js";
import { waitForFreshRef } from "../server/origin-pre-reset.js";
import { verifyPaneCloseIdentity } from "../server/pane-close-verify.js";
import { classifyPromptDelivery } from "../server/prompt.js";
import { matchesEagerFreshOrigin } from "../server/reset-config.js";
import { resetAgentInPane } from "../server/reset.js";
import { liveChat, type MuxChat } from "../server/rpc-chats.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { createSocketProvider } from "./support/socket-backend.js";
import { noChats, paseoWithoutChats } from "./support/paseo-handles.js";
import { closeResumeSessions, OLD, paneOf, prompt, World } from "./support/resume-world.js";
import { owning } from "./support/origin-owner.js";

const UUID = "01a2c45a-5736-739f-9dc9-b91b79665733";
const OTHER = "01a2c45a-9999-7000-9dc9-b91b79660000";
const PATH: AgentSessionRef = { kind: "path", value: `/h/.pi/agent/sessions/--work--/2026-12-30T00-29-44-631Z_${UUID}.jsonl` };
const ID: AgentSessionRef = { kind: "id", value: UUID };
const OTHER_ID: AgentSessionRef = { kind: "id", value: OTHER };
const NEW_PATH: AgentSessionRef = { kind: "path", value: `/h/.pi/agent/sessions/--work--/2026-12-30T01-00-00-000Z_${OTHER}.jsonl` };
const same = sessionMatcher([piAdapter]);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  closeResumeSessions();
  for (const close of closers.splice(0)) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const agentWith = (ref: AgentSessionRef | null, over: Partial<AgentInfo> = {}): AgentInfo => ({
  terminal_id: "hc:t1", pane_id: "hc:t1", agent: "pi", name: "pi-main", agent_status: "idle", revision: 1, interactive_ready: true,
  workspace_id: "w", tab_id: "t", focused: false, agent_session: ref ? { source: "hc:pi", agent: "pi", ...ref } : null, ...over,
} as AgentInfo);

describe("comparisons of one Pi session written as a path and as an id", () => {
  it("accepts a delivery reply naming the session either way", () => {
    const reply = { type: "agent_prompted", agent: agentWith(ID) };
    const expectation = { terminalId: "hc:t1", sessionRef: PATH, accepts: () => true };
    expect(classifyPromptDelivery(reply, undefined, { ...expectation, adapter: piAdapter })).toEqual({ type: "accepted" });
    expect(classifyPromptDelivery({ ...reply, agent: agentWith(OTHER_ID) }, undefined, { ...expectation, adapter: piAdapter }).type).toBe("uncertain");
  });

  it("accepts it from a prompt typed through the backend, without the input companion", async () => {
    const screen = readFileSync(fileURLToPath(new URL("./fixtures/tui/pi/idle.screen.txt", import.meta.url)), "utf8");
    const send = (reported: AgentSessionRef) => submitPiPrompt(
      { pid: 4242, ref: PATH, instanceId: "backend:4242@1", paneId: "tmux:%1", terminalId: "tmux:%1" }, "hello",
      { delivery: "auto", signal: new AbortController().signal,
        request: mockBackendRequest(async (method: string) => method === "pane.read"
          ? { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } }
          : { type: "agent_prompted", agent: agentWith(reported, { terminal_id: "tmux:%1", pane_id: "tmux:%1" }) }),
        capabilities: () => ({ closePane: true, processIdentity: { local: true, remote: false }, guardedWrite: "best-effort", terminalAttach: true,
          ansiScreenRead: true, nativeInterrupt: false, liveSessionRef: false, requireRecognisedInputBox: false }) });
    expect(await send(ID)).toEqual({ type: "accepted" });
    expect((await send(OTHER_ID)).type).toBe("uncertain");
  });

  it("lets only one start hold it, whichever way each start names it", () => {
    const release = holdSession(piAdapter, ID);
    expect(release).not.toBeNull();
    expect(holdSession(piAdapter, PATH)).toBeNull();
    const other = holdSession(piAdapter, OTHER_ID);
    expect(other).not.toBeNull();
    other!();
    release!(true);
    expect(holdSession(piAdapter, PATH)).toBeNull();
    const later = holdSession(piAdapter, PATH, () => Date.now() + 3_600_000);
    expect(later).not.toBeNull();
    later!();
  });

  it("still finds the pane's chat", () => {
    const chat = { agentId: "a", terminalId: "hc:t1", harnessId: "pi", sessionRef: PATH, outcome: "active" } as unknown as MuxChat;
    const resolver = createResolver([piAdapter]);
    expect(liveChat(chat, new Map([["hc:t1", agentWith(ID)]]), resolver)).toBeDefined();
    expect(liveChat(chat, new Map([["hc:t1", agentWith(OTHER_ID)]]), resolver)).toBeUndefined();
  });

  it("does not take the old session's id for a fresh one after /clear", async () => {
    const eager = (liveRef: AgentSessionRef, origin: Parameters<typeof matchesEagerFreshOrigin>[0]["origin"]) =>
      matchesEagerFreshOrigin({ adapter: piAdapter, origin, liveRef, pid: 1, liveInstanceId: "1@1", liveActivity: "a" });
    expect(eager(ID, { freshSessionRef: PATH })).toBe(true);
    const freshProcess = { pid: 1, instanceId: "1@1", activity: "a", previousRef: PATH };
    expect(eager(ID, { freshProcess })).toBe(false);
    expect(eager(OTHER_ID, { freshProcess })).toBe(true);

    let clock = 0;
    const waited = await waitForFreshRef(async () => [agentWith(ID)], { terminalId: "hc:t1", paneId: "hc:t1" }, PATH,
      new AbortController().signal, () => (clock += 20_000), piAdapter);
    expect(waited).toBeNull();
  });

  it("treats the id as the same session in a deferred rebind", async () => {
    // No shipped adapter has both this and two ways of writing a ref; the two are combined here.
    const pending = { fromRef: PATH, pid: 1, tty: null, instanceId: "i", baselineChainHead: "h", submittedAtMs: 1, armedAtMs: 9 };
    const make = (bound: AgentSessionRef) => ({
      lazySessionRef: true,
      adapter: { nativeKinds: ["pi"], sameSessionRef: piAdapter.sameSessionRef, lazySessionReset: { commands: ["/clear"], createdAtMs: () => 5 } },
      state: { pendingSessionSwitch: { ...pending } as typeof pending | null, binding: { sessionRef: bound } },
    });
    type Session = Parameters<typeof canConsumeDeferredSessionSwitch>[0];
    const session = (made: ReturnType<typeof make>) => made as unknown as Session;
    expect(canConsumeDeferredSessionSwitch(session(make(PATH)), ID)).toBeNull();
    expect(canConsumeDeferredSessionSwitch(session(make(ID)), NEW_PATH)).not.toBeNull();

    const armed = make(ID);
    disarmPendingSessionSwitchIfOldTranscriptAdvanced(session(armed), { chainHead: "h" } as TranscriptSnapshot);
    expect(armed.state.pendingSessionSwitch).not.toBeNull();

    const arming = make(PATH);
    Object.assign(arming.state, { binding: { sessionRef: PATH, terminalId: "hc:t1", occupant: { pid: 1, tty: null, instanceId: "i" } }, outcome: "active", snapshot: null });
    Object.assign(arming, { deps: { listAgents: async () => [agentWith(ID)] }, current: () => true, now: () => 9, signal: new AbortController().signal });
    await expect(tryArmDeferredLazyReset({ session: session(arming), generation: 0, rawText: "/clear", submittedAtMs: 1,
      oldRef: PATH, occupantPid: 1, verifySameOccupantPid: async () => ({ ok: true }) })).resolves.toBe("armed");
  });

  it("does not refuse to close a pane for it", () => {
    const verify = (live: AgentSessionRef, match?: typeof same) => verifyPaneCloseIdentity({
      expected: { plain: false, agentKind: "pi", sessionRef: PATH, pid: 1, processInstanceId: "1@1" },
      agentListOk: true, liveAgent: agentWith(live), liveShellInstanceId: null,
      liveIdentity: { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 1, instanceId: "1@1", tty: null },
      liveProcess: { pane_id: "hc:t1", foreground_process_group_id: 1, foreground_processes: [{ pid: 1, name: "pi" }] },
      ...(match ? { sameSession: match } : {}),
    }).outcome;
    expect(verify(ID, same)).toBe("match");
    expect(verify(OTHER_ID, same)).toBe("changed");
  });

  it.each([["the same session", ID, 1], ["another one", OTHER_ID, 0]])("closes a pane through the RPC when it reports %s", async (_name, live, closed) => {
    const calls: string[] = [];
    const client = {
      ping: async () => ({ type: "pong", version: "1", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      request: mockBackendRequest(async (method: string) => {
        calls.push(method);
        if (method === "agent.list") return { type: "agent_list", agents: [agentWith(live)] };
        if (method === "pane.list") return { type: "pane_list", panes: [{ pane_id: "hc:t1", terminal_id: "hc:t1", workspace_id: "w", tab_id: "t", focused: false, agent_status: "idle", revision: 1 }] };
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "hc:t1", foreground_process_group_id: 1, foreground_processes: [{ pid: 1, name: "pi" }] } };
        if (method === "pane.process_identity") return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 1, instanceId: "1@1", tty: null };
        return { type: "ok" };
      }),
    } as unknown as PaneBackendClient;
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    closers.push(registerManagementRpcs(
      { handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(contract.name, handler)) as never },
      { readSettings: async () => ({ piEnabled: true, backendMode: "herdr-core" }), findHerdrCore: async () => null, harnesses: [piAdapter],
        herdrCoreClient: client, readProcessInstanceId: async () => "1@1" },
    ));
    await handlers.get(muxPaneCloseRpc.name)!(
      { terminalId: "hc:t1", paneId: "hc:t1", expected: { plain: false, agentKind: "pi", sessionRef: PATH, pid: 1, processInstanceId: "1@1" } },
      { paseo: paseoWithoutChats },
    );
    expect(calls.filter((method) => method === "pane.close")).toHaveLength(closed);
  });

  const observed = (sessionRef: AgentSessionRef, status: "idle" | "working") =>
    ({ terminalId: "hc:t1", sessionRef, status, plain: false, agentKind: "pi" });

  it("marks the finished turn and keeps the dot across the two forms", () => {
    const store = new FinishedUnseenStore({ sameSession: same });
    store.observePane(observed(PATH, "working"));
    expect(store.observePane(observed(ID, "idle"))).toBe(true);
    expect(store.isUnseen("hc:t1", PATH)).toBe(true);
    store.markTurnCompleted("hc:t1", PATH);
    expect(store.listEntries()).toHaveLength(1);
    expect(store.isUnseen("hc:t1", ID)).toBe(true);
    store.prune([{ terminalId: "hc:t1", sessionRef: ID, plain: false, agentKind: "pi" }], "all");
    expect(store.listEntries()).toHaveLength(1);
    store.prune([{ terminalId: "hc:t1", sessionRef: NEW_PATH, plain: false, agentKind: "pi" }], "all");
    expect(store.listEntries()).toEqual([]);
  });

  it("keeps a pane's viewer through a plain moment followed by the other form", () => {
    const store = new FinishedUnseenStore({ sameSession: same });
    store.observePane(observed(PATH, "working"));
    store.setViewing({ terminalId: "hc:t1", viewing: true, viewerId: "v" });
    store.prune([{ terminalId: "hc:t1", sessionRef: null, plain: true }], "all");
    store.observePane(observed(ID, "working"));
    expect(store.hasActiveViewerLease("hc:t1")).toBe(true);
  });

  it("sends the finished notification across the two forms", () => {
    const notifier = createMuxNotifier({ send: vi.fn(async () => ({ status: "sent" as const, notificationId: "n" })), sameSession: same });
    const sample = (sessionRef: AgentSessionRef, status: "idle" | "working") =>
      ({ ...observed(sessionRef, status), notificationsEnabled: true, newlyFinishedUnseen: false, title: "t" });
    notifier.observePane(sample(PATH, "working"));
    expect(notifier.observePane({ ...sample(ID, "idle"), newlyFinishedUnseen: true })).toBe(true);
  });
});

/** An open chat over a Pi-like adapter that compares refs the way Pi does, bound to `bound`. */
async function openChat(bound: AgentSessionRef, over: (world: World) => object) {
  const world = new World(false);
  world.processId = async (pid) => `instance-${pid}`;
  const resolveTranscript = async (ref: AgentSessionRef | null) => {
    const key = ref?.value.includes(OTHER) ? OTHER : UUID;
    return ref ? { path: `memory://${key}`, nativeSessionKey: key } : null;
  };
  Object.assign(world.adapter, { sameSessionRef: piAdapter.sameSessionRef, resolveTranscript, ...over(world) });
  const report = (ref: AgentSessionRef) => {
    for (const agent of world.agents) agent.agent_session = { source: "hc:fake", agent: "fake", ...ref };
  };
  world.panes.push(paneOf(OLD, "old-pane"));
  world.agents.push(world.agent(OLD, "old-pane", UUID));
  report(bound);
  const session = await world.reopen({ binding: { sessionRef: bound } });
  return { world, report, session };
}

describe("an open chat whose pane reports its session the other way", () => {
  it.each([["the old session's id", ID, PATH], ["a new session", NEW_PATH, NEW_PATH]])("after /new, reporting %s", async (_name, then, binding) => {
    let report = (_ref: AgentSessionRef) => {};
    const chat = await openChat(PATH, () => ({
      sessionRefTiming: "lazy",
      inProcessResetCommand: "/new",
      classifySlashInput: piAdapter.classifySlashInput,
      submitInProcessReset: async () => { report(then); return { type: "accepted" }; },
    }));
    report = chat.report;
    Object.assign(chat.session.deps, { sessionSwitchTimeoutMs: 80 });
    await chat.session.prompt(prompt("m1", "/new"));
    expect(chat.session.state.binding.sessionRef).toEqual(binding);
    expect(chat.session.state.outcome).toBe("active");
  });

  it("keeps watching for forks and does not report its own session as one", async () => {
    vi.useFakeTimers();
    const forks: NativeFork[] = [];
    const chat = await openChat(ID, () => ({ findForks: async () => forks, sameSessionRef: piAdapter.sameSessionRef }));
    await chat.session.live.reconcile();
    await vi.advanceTimersByTimeAsync(0);
    chat.report(PATH);
    forks.push({ path: "/s/own.jsonl", sessionId: UUID }, { path: "/s/fork.jsonl", sessionId: OTHER });
    for (let scan = 0; scan < 2; scan++) await vi.advanceTimersByTimeAsync(FORK_SCAN_INTERVAL_MS);
    expect(chat.world.notices().map((notice) => notice.id)).toEqual([`fork-${OTHER}`]);
  });
});

describe("resetAgentInPane when /new leaves only the old session's id", () => {
  it("counts neither the in-process reset nor the restarted agent as a new session", async () => {
    let phase: "old" | "shell" | "restarted" = "old";
    let clock = 0;
    let typed = false;
    const signals: number[] = [];
    const pidOf = () => ({ old: 210, shell: 10, restarted: 610 })[phase];
    const info = () => agentWith(phase === "old" && !typed ? PATH : ID, { terminal_id: "hc:p1", pane_id: "hc:p1", cwd: "/repo" });
    const request = mockBackendRequest(async (method: string) => {
      if (method === "pane.list") return { type: "pane_list", panes: [{ pane_id: "hc:p1", terminal_id: "hc:p1", workspace_id: "w", tab_id: "t", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }] };
      if (method === "agent.list") return { type: "agent_list", agents: phase === "shell" ? [] : [info()] };
      if (method === "agent.get") return { type: "agent_info", agent: phase === "shell" ? null : info() };
      if (method === "pane.process_info") {
        const name = phase === "shell" ? "zsh" : "pi";
        return { type: "pane_process_info", process_info: { pane_id: "hc:p1", shell_pid: 10, foreground_process_group_id: pidOf(), foreground_processes: [{ pid: pidOf(), name, argv0: name, argv: [name] }] } };
      }
      if (method === "pane.process_identity") return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: pidOf(), instanceId: `${pidOf()}@1`, tty: null };
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:p1", text: "> \n" } };
      if (method === "agent.prompt") { typed = true; return { type: "agent_prompted", agent: info() }; }
      if (method === "agent.start") { phase = "restarted"; return { type: "agent_started", agent: info() }; }
      return { type: "ok" };
    });
    const adapter = { ...piAdapter, checkResetInput: async () => null, inputReachable: async () => "companion" as const,
      inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `pi-${pid}` }) };
    const result = await resetAgentInPane(
      { request, now: () => clock, sleep: async (ms) => { clock += ms; }, signal: (pid) => { signals.push(pid); phase = "shell"; },
        checkDirectory: async () => {}, inProcessTimeoutMs: 450, readProcessInstanceId: async (pid) => `${pid}@1`,
        inspectLocalProcess: async (pid) => ({ pid, name: "zsh", argv: ["-zsh"], cmdline: "-zsh", instanceId: `${pid}@1` }) },
      adapter, { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, { terminalId: "hc:p1", paneId: "hc:p1", owner: owning(PATH.value, "path") }, new AbortController().signal,
    ).catch(() => "failed" as const);
    expect(signals).toEqual([210]);
    expect(result === "failed" ? null : result?.sessionRef ?? null).toBeNull();
  });
});

describe("the eager reset after /clear", () => {
  const PREVIOUS = PATH;
  const config: ProviderSessionConfig = { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true };
  const origin = { terminalId: "hc:t9", paneId: "hc:t9", agentId: "paseo-1" };

  it.each([
    ["the launch returns the id", { launched: ID, fresh: true, live: null }],
    ["the new process shows the id", { launched: null, fresh: true, live: ID }],
    ["the pane keeps reporting the id", { launched: null, fresh: false, live: ID }],
  ])("does not hand the old session on as a fresh one: %s", async (_name, scenario) => {
    let reset = false;
    const origins: Array<{ freshSessionRef?: AgentSessionRef }> = [];
    const adapter = { ...makeFakeAdapter(new FakeTranscript(), { launch: { kind: "pi", args: () => [] } }),
      sessionRefTiming: "lazy" as const, sameSessionRef: piAdapter.sameSessionRef };
    const backend = await FakeBackend.create();
    closers.push(() => backend.close());
    const reply = (method: string, result: () => object) => backend.handle(method, (req, stream) => {
      stream.end(`${JSON.stringify({ id: req.id, result: result() })}\n`);
    });
    reply("agent.list", () => {
      const ref = reset ? scenario.live : PREVIOUS;
      return { type: "agent_list", agents: [agentWith(ref, { terminal_id: "hc:t9", pane_id: "hc:t9", agent: "fake", cwd: "/repo" })] };
    });
    reply("pane.process_info", () => ({ type: "pane_process_info", process_info: { pane_id: "hc:t9", foreground_process_group_id: reset ? 401 : 300, foreground_processes: [{ pid: reset ? 401 : 300, name: "agy" }] } }));
    reply("pane.read", () => ({ type: "pane_read", read: { pane_id: "hc:t9", text: "> \n" } }));
    const provider = createSocketProvider(adapter, async () => backend.socketPath, {
      ignoreDraftControlsProbe: true,
      openSessions: new OpenSessions(),
      isAgentArchived: () => false,
      getPaseo: () => ({ agents: { list: noChats, ref: (id: string) => ({ respondToPermission: async () => {}, refresh: async () => ({ agent: { id, archivedAt: new Date(Date.now() - 1_000).toISOString() } }) }) } }),
      resetInPane: async (cfg, from) => {
        origins.push(from);
        if (!reset) {
          reset = true;
          // Let the wait for a fresh ref run out at once.
          let now = Date.now();
          vi.spyOn(Date, "now").mockImplementation(() => (now += 4_000));
        }
        return { agentName: "a", terminalId: "hc:t9", paneId: "hc:t9", tabId: "t", workspaceId: "w", createdWorkspace: false, cwd: cfg.cwd,
          sessionRef: scenario.launched, ...(scenario.fresh ? { freshProcess: { pid: 401, instanceId: "401@start" } } : {}) };
      },
      launch: async () => { throw new Error("unexpected launch"); },
    });
    const connection: ProviderConnection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message"] });
    closers.unshift(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    const open = (requestId: string, agentId: string) => connection.send({
      type: "session.open", requestId, sessionId: requestId, history: "skip",
      config: { ...config, env: agentId ? { PASEO_AGENT_ID: agentId } : {}, providerOptions: { [MUX_ORIGIN_OPTION]: origin } },
    });
    await open("probe", "");
    await vi.waitFor(() => expect(origins).toHaveLength(1));
    await open("replacement", "paseo-2");
    await vi.waitFor(() => expect(origins.length).toBeGreaterThan(1), { timeout: 3_000 });
    expect(origins[1]!.freshSessionRef).toBeUndefined();
  });
});
