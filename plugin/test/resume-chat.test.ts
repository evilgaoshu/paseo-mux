import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { persistenceOf, type Binding } from "../server/binding.js";
import { createResolver } from "../server/harness/resolve.js";
import type { SubagentSupport } from "../server/harness/subagent-types.js";
import { holdSession } from "../server/past-sessions.js";
import { createConsumedOriginTracker, resolveEligibleOrigin } from "../server/provider-origin.js";
import { resetAgentInPane } from "../server/reset.js";
import type { MuxHarnessSession } from "../server/session.js";
import { MUX_BACKEND_OPTION, MUX_ORIGIN_OPTION, MUX_RESUME_OPTION } from "../shared/model.js";
import { FakeBackend } from "./fake-backend.js";
import { FakeApprovals, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { savedChat } from "./support/origin-owner.js";
import { noChats } from "./support/paseo-handles.js";
import { closeResumeSessions, gate, OLD, prompt, World, CWD } from "./support/resume-world.js";
import { createSocketProvider } from "./support/socket-backend.js";

afterEach(() => {
  closeResumeSessions();
  vi.useRealTimers();
});

describe("reopening a chat whose agent is gone", () => {
  it("waits for a message: nothing is started, polled or written by the open or by Stop, configure or metadata", async () => {
    const world = new World();
    const switched = vi.fn();
    world.adapter.switchMode = switched;
    const session = await world.reopen();
    expect(session.resume.parked).toBe(true);
    expect(session.state.outcome).toBe("readonly");
    expect(world.notices().map((notice) => notice.title)).toEqual(["Fake is not running"]);
    await session.interrupt("stop");
    await session.configure("configure", { mode: "acceptEdits" });
    expect(world.events).toContainEqual(expect.objectContaining({
      type: "request.failed", requestId: "configure", error: expect.objectContaining({ message: expect.stringMatching(/send a message to resume/) }),
    }));
    expect(switched).not.toHaveBeenCalled();
    expect(world.calls).toEqual([]);
    expect(world.subscriptions).toBe(0);
    expect(world.persisted()).toBeNull();
  });

  it("resumes on the message, rebinds the same chat, delivers once to the new pane and repeats no history", async () => {
    const world = new World();
    const session = await world.reopen({ binding: { submittedMessages: { "fake:x": "m0" } } });
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(world.paramsOf("agent.start")).toEqual([expect.objectContaining({ args: ["--resume", world.ref] })]);
    expect(world.paramsOf("agent.prompt")).toEqual([expect.objectContaining({ target: "new-pane-1", text: "hello" })]);
    expect(session.state.outcome).toBe("active");
    expect(session.resume.parked).toBe(false);
    expect(world.persisted()).toMatchObject({
      terminalId: "new-term-1", sessionRef: { kind: "id", value: world.ref }, submittedMessages: { "fake:x": "m0" },
      occupant: { pid: 200, instanceId: "instance-200" },
    });
    world.store.append({ id: "u2", kind: "user", text: "hello" });
    world.store.append({ id: "a2", kind: "assistant", text: "resumed reply" });
    await session.live.reconcile();
    await vi.waitFor(() => expect(world.rows()).toContain("resumed reply"));
    expect(world.rows().filter((text) => text.startsWith("Earlier"))).toEqual(["Earlier question", "Earlier answer"]);
    expect(world.notices().at(-1)!.title).toBe("Fake resumed in a new pane");
  });

  it("shows history added elsewhere since the reopen exactly once", async () => {
    const world = new World();
    const session = await world.reopen();
    world.store.append({ id: "u2", kind: "user", text: "typed elsewhere" });
    world.store.append({ id: "a2", kind: "assistant", text: "answered elsewhere" });
    await session.prompt(prompt("m1"));
    await session.live.reconcile();
    expect(world.rows()).toEqual(["Earlier question", "Earlier answer", "typed elsewhere", "answered elsewhere"]);
  });

  it("does not open the sub-agents of the gone process again after the resume", async () => {
    const world = new World();
    const child = new FakeTranscript();
    child.set([{ id: "c1", kind: "user", text: "sub task" }]);
    let changed = () => {};
    const subagents: SubagentSupport = {
      supportsNesting: false,
      discoversUnannounced: true,
      discover: async ({ parentCanonicalId }) => parentCanonicalId ? [] : [{
        canonicalId: "kid", parentCanonicalId: null, toolCallId: "kid", parentTimelineItemId: "a1",
        locator: { path: import.meta.filename, nativeSessionKey: "kid" },
      }],
      openSubagentTranscript: () => makeFakeAdapter(child).openTranscript!({ path: "kid", nativeSessionKey: "kid" }),
      childTurnState: () => "running",
      watchForNewSubagents: ({ onChange }) => { changed = onChange; return () => {}; },
    };
    world.adapter = { ...world.adapter, subagents };
    const session = await world.reopen();
    const opened = () => world.events.filter((event) => event.type === "session.opened" && event.sessionId !== "s");
    await vi.waitFor(() => expect(opened()).toHaveLength(1));
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    world.store.append({ id: "u2", kind: "user", text: "hello" });
    world.store.append({ id: "a2", kind: "assistant", text: "resumed reply" });
    await session.live.reconcile();
    await vi.waitFor(() => expect(world.rows()).toContain("resumed reply"));
    changed();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(opened()).toHaveLength(1);
  });

  it("delivers although the old pane closed in the middle of a turn", async () => {
    const world = new World();
    world.store.set([{ id: "u1", kind: "user", text: "never answered" }]);
    const session = await world.reopen();
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(world.count("agent.prompt")).toBe(1);
  });

  it("starts nothing for a message that could not be sent anyway", async () => {
    const world = new World();
    const session = await world.reopen();
    await session.prompt(prompt("empty", "  "));
    await session.prompt(prompt("control", "a\u0003"));
    await session.prompt(prompt("steer", "hello", "steer"));
    expect(world.refused().map((result) => result.code)).toEqual(["not_written", "not_written", "not_written"]);
    expect(world.calls).toEqual([]);
  });
});

/** After `/clear`: the bound process carries on in its pane with another session, and still names the old one in its argv. */
function movedOn() {
  const world = new World();
  const next = randomUUID();
  world.processId = async (pid) => `instance-${pid}`;
  world.agents = [world.agent(OLD, "old-pane", next, "cleared")];
  world.processes = [{ pid: 100, ppid: 1, name: "fake", argv: ["fake", "--resume", world.ref] }];
  world.open = { 100: [next] };
  return { world, next };
}

const otherProcess = (world: World, open: string[] | null) => {
  world.processes = [...world.processes, { pid: 7, ppid: 1, name: "fake", argv: ["fake"] }];
  world.open = { ...world.open, 7: open };
};

const READS = new Set(["agent.list", "pane.list", "pane.process_info", "pane.process_identity"]);

describe("reopening a chat whose pane moved on to another conversation", () => {
  it("waits for a message: the open and Stop start and type nothing", async () => {
    const { world } = movedOn();
    const session = await world.reopen();
    expect(session.resume.parked).toBe(true);
    expect(session.state.outcome).toBe("readonly");
    expect(world.notices()).toEqual([expect.objectContaining({
      title: "Fake moved to another conversation",
      description: "Its terminal pane now runs another conversation. Sending a message resumes this one in a new pane.",
    })]);
    await session.interrupt("stop");
    expect(world.calls.filter((call) => !READS.has(call.method))).toEqual([]);
    expect(world.subscriptions).toBe(0);
    expect(world.persisted()).toBeNull();
    // The pane may belong to another open chat by now.
    expect(world.claimed).toEqual([]);
  });

  it("resumes the old session in one new pane, delivers once there and leaves the old pane alone", async () => {
    const { world } = movedOn();
    const cleared = vi.fn(() => false);
    world.finishedUnseen = { clearTerminal: cleared, observePane: () => false, markTurnCompleted: () => false, isViewing: () => false } as never;
    const session = await world.reopen();
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(world.count("workspace.create") + world.count("tab.create")).toBe(1);
    expect(world.paramsOf("agent.start")).toEqual([expect.objectContaining({ args: ["--resume", world.ref] })]);
    expect(world.paramsOf("agent.prompt")).toEqual([expect.objectContaining({ target: "new-pane-1", text: "hello" })]);
    const old = world.calls.filter((call) => !READS.has(call.method) && Object.values(call.params).some((value) => value === OLD || value === "old-pane"));
    expect(old).toEqual([]);
    // Neither is the other conversation's finished mark on that pane.
    expect(cleared).not.toHaveBeenCalledWith(OLD);
    expect(new Set(world.claimed)).toEqual(new Set(["new-term-1"]));
    expect(session.state.outcome).toBe("active");
    expect(world.persisted()).toMatchObject({ terminalId: "new-term-1", sessionRef: { kind: "id", value: world.ref }, occupant: { pid: 200 } });
  });

  it.each<[string, (world: World) => () => void, RegExp]>([
    ["a process opened it", (world) => {
      const { processes, open } = world;
      otherProcess(world, [world.ref]);
      return () => Object.assign(world, { processes, open });
    }, /already open .*PID 7/],
    ["a process can't be read", (world) => {
      const { processes, open } = world;
      otherProcess(world, null);
      return () => Object.assign(world, { processes, open });
    }, /couldn't tell which session/],
    ["another pane reports it", (world) => {
      const { agents } = world;
      world.agents = [...agents, world.agent("x", "px", world.ref, "x")];
      return () => { world.agents = agents; };
    }, /already open/],
  ])("refuses the message when %s after the reopen, and stays parked", async (_name, take, message) => {
    const { world } = movedOn();
    const session = await world.reopen();
    const free = take(world);
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written", message: expect.stringMatching(message) })]);
    expect(world.writes()).toBe(0);
    expect(session.resume.parked).toBe(true);
    free();
    await session.prompt(prompt("m1"));
    expect(world.count("agent.start")).toBe(1);
    expect(world.count("agent.prompt")).toBe(1);
  });

  it("does not let /clear on the parked chat reset that pane", async () => {
    const { world } = movedOn();
    (await world.reopen()).close();
    const eligible = await resolveEligibleOrigin({
      adapter: world.adapter,
      resolver: createResolver([world.adapter]),
      deps: { listAgents: async () => world.agents, request: world.deps().request },
      inputConfig: { cwd: CWD, env: { PASEO_AGENT_ID: "new-chat" }, mcpServers: {}, settings: {}, persist: true,
        providerOptions: { [MUX_ORIGIN_OPTION]: { terminalId: OLD, paneId: "old-pane", agentId: "agent-1" } } },
      hasWorkspaceOption: false,
      resetInPane: async () => null,
      consumedOrigins: createConsumedOriginTracker(),
      hooks: {
        getPaseo: () => ({ agents: {
          ref: () => ({ refresh: async () => ({ agent: { id: "agent-1", persistence: savedChat("fake", OLD, { kind: "id", value: world.ref }, { pid: 100, instanceId: "instance-100" }) } }) }),
          list: noChats,
        } }) as never,
        isAgentArchived: () => true,
      },
      isClosed: () => false,
      reqSignal: new AbortController().signal,
    });
    const adapter = { ...world.adapter, launch: { kind: "fake", args: () => [] }, isOccupant: () => true };
    world.calls.length = 0;
    await expect(resetAgentInPane({ request: world.deps().request, checkDirectory: async () => {}, readProcessInstanceId: async (pid) => `instance-${pid}` },
      adapter, { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: true }, eligible!, new AbortController().signal)).resolves.toBeNull();
    expect(world.calls.filter((call) => !READS.has(call.method))).toEqual([]);
  });
});

describe("what still freezes or stays disconnected", () => {
  const frozen = async (world: World, session: MuxHarnessSession, title: string) => {
    expect(session.resume.parked).toBe(false);
    expect(session.state.outcome).toBe("readonly");
    expect(world.notices().map((notice) => notice.title)).toEqual([title]);
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({
      code: "not_written", message: expect.stringMatching(/^This conversation is read-only\. Open current chat opens what the terminal runs now\..*continue it with \+ New → Resume session/),
    })]);
    expect(world.writes()).toBe(0);
  };

  it.each<[string, (world: World, next: string) => void, Partial<Binding>?]>([
    ["another pane reports the old one", (world) => world.agents.push(world.agent("x", "px", world.ref, "x"))],
    ["another process has the old one open", (world) => otherProcess(world, [world.ref])],
    ["the pane's process still has the old one open", (world, next) => { world.open = { 100: [next, world.ref] }; }],
    ["a process can't be read", (world) => otherProcess(world, null)],
    ["the process list can't be read", (world) => { world.processesDown = true; }],
    ["the old session is not saved", (world) => {
      world.adapter = { ...world.adapter, pastSessions: { ...world.adapter.pastSessions!, list: async () => ({ sessions: [], truncated: false }) } };
    }],
    ["the old session is being started", (world) => { holdSession(world.adapter, { kind: "id", value: world.ref }); }],
    ["the backend's data is stale", (world) => { world.agents[0]!.stale = true; }],
    ["the backend reports the process remote", (world) => { world.remoteCapable = true; world.remoteProcess = true; }],
    ["the process has another start time", (world) => { world.processId = async () => "instance-later"; }],
    ["another process is in the pane", () => {}, { occupant: { pid: 99, tty: "/dev/pts/1", instanceId: "instance-99" } }],
    ["no process was ever bound", () => {}, { occupant: undefined }],
  ])("another session in the bound pane while %s", async (_name, arrange, binding) => {
    const { world, next } = movedOn();
    arrange(world, next);
    await frozen(world, await world.reopen(binding ? { binding } : {}), "The native session changed");
  });

  it("another session in a remote pane", async () => {
    const { world, next } = movedOn();
    world.remoteCapable = true;
    world.agents = [world.agent("hc:box/t1", "hc:box/p1", next, "cleared")];
    await frozen(world, await world.reopen({ binding: { terminalId: "hc:box/t1" } }), "The native session changed");
  });

  it("a session the pane's agent does not name", async () => {
    const { world } = movedOn();
    world.agents = [world.agent(OLD, "old-pane", null, "cleared")];
    await frozen(world, await world.reopen(), "The native session changed");
    expect(world.notices()[0]!.description).toMatch(/To continue this conversation instead, use \+ New → Resume session/);
  });

  it("another kind of agent in the bound pane", async () => {
    const { world } = movedOn();
    world.agents[0]!.agent = "other";
    await frozen(world, await world.reopen(), "The bound agent was replaced");
  });

  it("a session ref that can't be read: disconnected", async () => {
    const { world } = movedOn();
    world.agents[0]!.agent_session_unreadable = true;
    const session = await world.reopen();
    expect(session.resume.parked).toBe(false);
    expect(session.state.outcome).toBe("active");
    await session.prompt(prompt("m1"));
    expect(world.writes()).toBe(0);
  });

  it("another session that appears while the chat is open", async () => {
    const { world, next } = movedOn();
    world.agents = [world.agent(OLD, "old-pane", world.ref, "cleared")];
    world.open = { 100: [world.ref] };
    const session = await world.reopen();
    expect(session.state.connected).toBe(true);
    world.agents = [world.agent(OLD, "old-pane", next, "cleared")];
    world.open = { 100: [next] };
    await session.live.reconcile();
    await frozen(world, session, "The native session changed");
  });

  it("two panes that both report the session", async () => {
    const world = new World();
    world.agents = [world.agent("x", "px", world.ref), world.agent("y", "py", world.ref)];
    await frozen(world, await world.reopen(), "Fake agent unavailable");
  });

  it.each([
    ["that can't be checked", false],
    ["whose processes can be identified", true],
  ])("a remote pane %s", async (_name, remoteCapable) => {
    const world = new World();
    world.remoteCapable = remoteCapable;
    const session = await world.reopen({ binding: { terminalId: "hc:box/t1" } });
    expect(session.resume.parked).toBe(false);
    expect(session.state.outcome).toBe("readonly");
    await session.prompt(prompt("m1"));
    expect(world.count("agent.start")).toBe(0);
  });

  it("an agent that goes away while the chat is open", async () => {
    const world = new World();
    world.agents = [world.agent(OLD, "old-pane", world.ref)];
    const session = await world.reopen();
    expect(session.state.connected).toBe(true);
    world.agents = [];
    await session.live.reconcile();
    await frozen(world, session, "Fake agent unavailable");
  });

  it("a read that fails: disconnected, nothing launched, and a later miss freezes as before", async () => {
    const world = new World();
    world.down = new BackendError("unavailable", "backend down");
    const session = await world.reopen();
    expect(session.resume.parked).toBe(false);
    expect(session.state.outcome).toBe("active");
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written" })]);
    expect(world.count("agent.start")).toBe(0);
    world.down = null;
    await session.live.reconcile();
    await vi.waitFor(() => expect(session.state.outcome).toBe("readonly"));
    expect(session.resume.parked).toBe(false);
  });
});

describe("refusals and retries", () => {
  it("refuses a session that is open elsewhere, and resumes it once it is not", async () => {
    const world = new World();
    const session = await world.reopen();
    world.processes = [{ pid: 7, ppid: 1, name: "fake", argv: ["fake"] }];
    world.open = { 7: [world.ref] };
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written", message: expect.stringMatching(/already open .*PID 7/) })]);
    expect(world.count("agent.start") + world.count("workspace.create")).toBe(0);
    expect(session.resume.parked).toBe(true);
    world.processes = [];
    await session.prompt(prompt("m1"));
    expect(world.count("agent.start")).toBe(1);
    expect(world.count("agent.prompt")).toBe(1);
  });

  it("refuses when the folder is gone or the agent is turned off, and says so", async () => {
    const world = new World();
    const session = await world.reopen();
    world.enabled = false;
    await session.prompt(prompt("m1"));
    world.enabled = true;
    world.directoryMissing = true;
    await session.prompt(prompt("m2"));
    expect(world.refused().map((result) => result.message)).toEqual([
      expect.stringMatching(/turned off/), expect.stringMatching(/Working directory does not exist/),
    ]);
    expect(world.count("agent.start") + world.count("workspace.create")).toBe(0);
    expect(session.resume.parked).toBe(true);
  });

  it("launches once for two messages at the same time, and once for a repeated message", async () => {
    const world = new World();
    const start = gate();
    world.startGate = start.promise;
    const session = await world.reopen();
    const first = session.prompt(prompt("m1", "one"));
    const second = session.prompt(prompt("m2", "two"));
    const repeat = session.prompt(prompt("m1", "one"));
    await second;
    start.release();
    await Promise.all([first, repeat]);
    expect(world.refused()).toEqual([expect.objectContaining({ id: "m2", code: "not_written", message: expect.stringMatching(/still being resumed/) })]);
    expect(world.count("agent.start")).toBe(1);
    expect(world.paramsOf("agent.prompt")).toEqual([expect.objectContaining({ text: "one" })]);
  });

  it("never starts a second time after a start with no clear result, even after the start hold expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = new World();
    world.start = "lost";
    const session = await world.reopen();
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written", message: expect.stringMatching(/Couldn't resume.*may still be starting/) })]);
    world.start = "ok";
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await session.prompt(prompt("m1"));
    expect(world.refused().at(-1)).toMatchObject({ code: "not_written", message: expect.stringMatching(/earlier attempt .*new-pane-1.*nothing more was started/) });
    expect(world.count("agent.start")).toBe(1);
    // Reopening the chat does not forget it.
    session.close();
    const again = await world.reopen();
    await again.prompt(prompt("m2"));
    expect(world.count("agent.start")).toBe(1);
    // The pane is closed, so what was typed there can no longer run.
    world.panes = [];
    await again.prompt(prompt("m3"));
    expect(world.count("agent.start")).toBe(2);
    expect(world.count("agent.prompt")).toBe(1);
  });

  it("uses the agent that came up late in the earlier attempt's pane", async () => {
    const world = new World();
    world.start = "lost";
    const session = await world.reopen();
    await session.prompt(prompt("m1"));
    world.agents = [world.agent("new-term-1", "new-pane-1", world.ref)];
    await session.prompt(prompt("m1"));
    expect(world.count("agent.start")).toBe(1);
    expect(world.paramsOf("agent.prompt")).toEqual([expect.objectContaining({ target: "new-pane-1" })]);
    expect(world.persisted()).toMatchObject({ terminalId: "new-term-1" });
  });

  it("does not freeze or relaunch while the resumed agent has not named its session", async () => {
    const world = new World();
    world.start = "silent";
    const session = await world.reopen();
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written", message: expect.stringMatching(/could not confirm it yet/) })]);
    expect(session.state.outcome).toBe("active");
    expect(world.count("agent.prompt")).toBe(0);
    expect(world.persisted()).toMatchObject({ terminalId: "new-term-1", sessionRef: { value: world.ref } });
    world.agents = [world.agent("new-term-1", "new-pane-1", world.ref)];
    await session.live.reconcile();
    await vi.waitFor(() => expect(session.state.connected).toBe(true));
    await session.prompt(prompt("m1"));
    expect(world.count("agent.start")).toBe(1);
    expect(world.count("agent.prompt")).toBe(1);
  });

  it("freezes when the resumed pane then reports another session", async () => {
    const world = new World();
    world.start = "silent";
    const session = await world.reopen();
    await session.prompt(prompt("m1"));
    world.agents = [world.agent("new-term-1", "new-pane-1", randomUUID())];
    await session.live.reconcile();
    await vi.waitFor(() => expect(session.state.outcome).toBe("readonly"));
  });

  it("does not type into an agent that asks something when it starts, and sends once that is answered", async () => {
    const world = new World();
    world.start = "asks";
    world.adapter = { ...makeFakeAdapter(world.store, { approvals: new FakeApprovals() }), ...world.adapter };
    const session = await world.reopen();
    await session.prompt(prompt("m1"));
    expect(world.count("agent.prompt")).toBe(0);
    expect(world.refused()).toEqual([expect.objectContaining({ id: "m1", code: "not_written" })]);
    expect(session.state.outcome).toBe("active");
    world.agents.at(-1)!.agent_status = "idle";
    // The question counts as activity until the agent has been idle for a moment.
    await vi.waitFor(async () => {
      await session.live.reconcile();
      expect(session.state.tracker.activeTurn).toBeNull();
    });
    await session.prompt(prompt("m2"));
    expect(world.refused().filter((refusal) => refusal.id === "m2")).toEqual([]);
    expect(world.count("agent.start")).toBe(1);
    expect(world.count("agent.prompt")).toBe(1);
  });

  it("Stop during the resume is answered at once and the message is not sent", async () => {
    const world = new World();
    const start = gate();
    world.startGate = start.promise;
    const session = await world.reopen();
    const sending = session.prompt(prompt("m1"));
    await vi.waitFor(() => expect(world.count("agent.start")).toBe(1));
    await session.interrupt("stop");
    expect(world.events).toContainEqual({ type: "request.completed", requestId: "stop" });
    start.release();
    await sending;
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written", message: expect.stringMatching(/^Stopped/) })]);
    expect(world.count("agent.prompt")).toBe(0);
    expect(world.persisted()).toMatchObject({ terminalId: "new-term-1" });
    await session.prompt(prompt("m2"));
    expect(world.count("agent.start")).toBe(1);
    expect(world.count("agent.prompt")).toBe(1);
  });

  it("closing the chat during the launch sends nothing and saves nothing", async () => {
    const world = new World();
    const start = gate();
    world.startGate = start.promise;
    const session = await world.reopen();
    const sending = session.prompt(prompt("m1"));
    await vi.waitFor(() => expect(world.count("agent.start")).toBe(1));
    session.close();
    start.release();
    await sending;
    expect(world.count("agent.prompt")).toBe(0);
    expect(world.persisted()).toBeNull();
  });

  it("closing the chat during the launch leaves nothing that a reopen would start again", async () => {
    const world = new World();
    const start = gate();
    world.startGate = start.promise;
    const session = await world.reopen();
    const sending = session.prompt(prompt("m1"));
    await vi.waitFor(() => expect(world.count("agent.start")).toBe(1));
    session.close();
    start.release();
    await sending;
    // The agent is not listed yet when the chat is opened again.
    const late = world.agents.splice(0);
    const again = await world.reopen();
    world.agents = late;
    await again.prompt(prompt("m2"));
    expect(world.count("agent.start")).toBe(1);
    expect(world.paramsOf("agent.prompt")).toEqual([expect.objectContaining({ target: "new-pane-1" })]);
  });
});

describe("what the resumed agent is launched with", () => {
  const launched = async (config: Partial<ProviderSessionConfig>, mode?: string, binding?: Partial<Binding>) => {
    const world = new World();
    if (mode !== undefined) world.store.mode = mode;
    const session = await world.reopen({ config, ...(binding ? { binding } : {}) });
    await session.prompt(prompt("m1"));
    expect(world.count("agent.start")).toBe(1);
    return { world, args: world.paramsOf("agent.start")[0]!.args as string[] };
  };

  it("keeps a mode that asks for approval", async () => {
    expect((await launched({ mode: "acceptEdits" })).args).toEqual(["--resume", expect.any(String), "--mode", "acceptEdits"]);
    expect((await launched({})).args).toEqual(["--resume", expect.any(String)]);
  });

  it.each([
    ["the stored mode", { mode: "bypass" }, undefined],
    ["only the transcript's last mode", {}, "bypass"],
  ])("never carries over a mode that skips approvals (%s), and says so", async (_name, config, recorded) => {
    const { world, args } = await launched(config as Partial<ProviderSessionConfig>, recorded);
    expect(args).toEqual(["--resume", world.ref, "--mode", "default"]);
    expect(world.notices().at(-1)!.description).toMatch(/skips approvals, so it was resumed in Default mode/);
    const modes = world.events.flatMap((event) => (event.type === "session.config" && event.config.mode ? [event.config.mode] : []));
    expect(modes.at(-1)).toBe("default");
  });

  it("asks for the chat's model, but not for a name only a gateway's replies use", async () => {
    const withModel = async (model: string, requestable: boolean) => {
      const world = new World();
      world.adapter = { ...world.adapter, canRequestModel: () => requestable };
      world.store.model = "gateway-name-1214";
      const session = await world.reopen({ config: { model } });
      await session.prompt(prompt("m1"));
      return { args: world.paramsOf("agent.start")[0]!.args, notice: world.notices().at(-1)!.description };
    };
    const dropped = await withModel("gateway-name-1214", false);
    expect(dropped.args).toEqual(["--resume", expect.any(String)]);
    expect(dropped.notice).toMatch(/\(gateway-name-1214\) .* uses its default model/);
    for (const kept of [await withModel("gateway-name-1214", true), await withModel("picked", false)]) {
      expect(kept.args).toEqual(["--resume", expect.any(String), "--model", expect.stringMatching(/^(gateway-name-1214|picked)$/)]);
      expect(kept.notice).not.toMatch(/default model/);
    }
  });

  it("drops one-shot options and asks for the old pane's backend only while that answers", async () => {
    const options = { muxBind: { terminalId: "x" }, muxWorkspaceId: "tmux:$9", [MUX_BACKEND_OPTION]: "rex", [MUX_RESUME_OPTION]: null };
    const old = { terminalId: "tmux:%3" };
    const there = await launched({ providerOptions: options }, undefined, old);
    expect(there.world.paramsOf("workspace.create")).toEqual([expect.objectContaining({ backend: "tmux", cwd: CWD })]);
    const world = new World();
    world.disabledBackend = true;
    const session = await world.reopen({ binding: old });
    await session.prompt(prompt("m1"));
    expect(world.paramsOf("workspace.create")).toHaveLength(1);
    expect(world.paramsOf("workspace.create")[0]).not.toHaveProperty("backend");
  });
});

describe("through the provider", () => {
  it("parks a reopened chat, lets its runtime be stopped, and resumes it on the prompt", async () => {
    const world = new World();
    const fake = await FakeBackend.create();
    const agents: AgentInfo[] = [];
    fake.handle("agent.list", (request, stream) => stream.end(`${JSON.stringify({ id: request.id, result: { type: "agent_list", agents } })}\n`));
    fake.reply("pane.process_info", { type: "pane_process_info", process_info: {
      pane_id: "new-pane-1", foreground_process_group_id: 200, tty: "/dev/pts/9", foreground_processes: [{ pid: 200, name: "fake" }] } });
    fake.handle("agent.prompt", (request, stream) => stream.end(`${JSON.stringify({ id: request.id, result: { type: "agent_prompted", agent: agents[0] } })}\n`));
    let launches = 0;
    const provider = createSocketProvider(world.adapter, async () => fake.socketPath, {
      launch: async (config) => {
        launches += 1;
        expect(config.providerOptions?.[MUX_RESUME_OPTION]).toEqual({ kind: "id", value: world.ref });
        agents.push(world.agent("new-term-1", "new-pane-1", world.ref));
        return { agentName: "paseo-a", terminalId: "new-term-1", paneId: "new-pane-1", tabId: "t1", workspaceId: "w1",
          createdWorkspace: true, cwd: CWD, sessionRef: { kind: "id", value: world.ref } };
      },
    });
    const connection = await provider.connect({ versions: [1], capabilities: ["session.list", "session.persistence", "prompt.message", "session.can_stop_runtime"] });
    try {
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      await connection.send({ type: "session.open", requestId: "open", sessionId: "s", history: "replay", persistence: persistenceOf(world.binding()),
        config: { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: true } });
      await vi.waitFor(() => expect(events.some((event) => event.type === "session.ready")).toBe(true));
      await connection.send({ type: "session.can_stop_runtime", requestId: "stop?", sessionId: "s" });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "session.can_stop_runtime", canStop: true })));
      expect(launches).toBe(0);
      await connection.send({ type: "session.prompt", sessionId: "s", prompt: prompt("m1") });
      await vi.waitFor(() => expect(fake.requestsFor("agent.prompt")).toHaveLength(1));
      expect(launches).toBe(1);
      expect(events.filter((event) => event.type === "timeline.item").map((event) => event.type === "timeline.item" && event.item.id)).toHaveLength(2);
    } finally {
      await connection.close();
      await fake.close();
    }
  });
});
