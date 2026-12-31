import type { AgentSessionRef } from "../server/backend/protocol.js";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { sameSession, type Binding } from "../server/binding.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { isSamePiSessionRef } from "../server/harness/pi/session-path.js";
import { isUuidSessionId } from "../server/harness/kit/past-session-scan.js";
import { MuxHarnessSession } from "../server/session.js";
import { MUX_RESUME_OPTION } from "../shared/model.js";
import { closeResumeSessions, CWD, OLD, paneOf, prompt, sessions, World } from "./support/resume-world.js";

const UUID = "01a2c45a-5736-739f-9dc9-b91b79665733";
const OTHER = "01a2c45a-9999-7000-9dc9-b91b79660000";
const STAMP = "2026-12-30T00-29-44-631Z";
const fileRef = (name: string): AgentSessionRef => ({ kind: "path", value: `/h/.pi/agent/sessions/--work--/${name}.jsonl` });
const idRef = (value: string): AgentSessionRef => ({ kind: "id", value });
const PATH = fileRef(`${STAMP}_${UUID}`);
const ID = idRef(UUID);
const NEW_PATH = fileRef(`2026-12-30T01-00-00-000Z_${OTHER}`);

afterEach(() => {
  closeResumeSessions();
});

describe("Pi: one session written as a path or as an id", () => {
  it("matches a path and the full id its file is named for, in either order", () => {
    expect(isSamePiSessionRef(PATH, ID)).toBe(true);
    expect(isSamePiSessionRef(ID, PATH)).toBe(true);
    expect(sameSession(piAdapter, PATH, { ...PATH })).toBe(true);
    expect(sameSession(null, PATH, ID)).toBe(false);
  });

  it.each<[string, AgentSessionRef, AgentSessionRef]>([
    ["another id", PATH, idRef(OTHER)],
    ["another path", PATH, NEW_PATH],
    ["the same file name in another folder", PATH, { kind: "path", value: `/elsewhere/${STAMP}_${UUID}.jsonl` }],
    ["two ids", ID, idRef(OTHER)],
    ["a part of the id", PATH, idRef(UUID.slice(0, 8))],
    ["the end of the id", PATH, idRef(UUID.slice(9))],
    ["a file with something after the id", fileRef(`${STAMP}_${UUID}-copy`), ID],
    ["a file with something before the id", fileRef(`${STAMP}_x${UUID}`), ID],
    ["a file with no timestamp", fileRef(UUID), ID],
    ["a file with another timestamp form", fileRef(`2026-12-30_${UUID}`), ID],
    ["a relative path", { kind: "path", value: `${STAMP}_${UUID}.jsonl` }, ID],
    ["an id that is not a UUID", fileRef(`${STAMP}_my-session`), idRef("my-session")],
  ])("does not match %s", (_name, a, b) => {
    expect(sameSession(piAdapter, a, b)).toBe(false);
    expect(sameSession(piAdapter, b, a)).toBe(false);
  });
});

/** A chat whose agent reports Pi refs: `reported` when it starts, `companion` once the launch waited for its input. */
function piWorld(reported: AgentSessionRef | null, companion?: AgentSessionRef) {
  const world = new World(false);
  const report = (ref: AgentSessionRef | null) => {
    for (const agent of world.agents) {
      if (ref) agent.agent_session = { source: "hc:fake", agent: "fake", ...ref };
      else delete agent.agent_session;
    }
  };
  Object.assign(world.adapter, {
    sessionRefTiming: "lazy",
    sameSessionRef: piAdapter.sameSessionRef,
    unreportedSessionRefIsUnknown: piAdapter.unreportedSessionRefIsUnknown,
    nativeSessionKey: piAdapter.nativeSessionKey,
    resumeArgs: piAdapter.resumeArgs,
    resolveTranscript: async (ref: unknown) => (ref ? { path: `memory://${UUID}`, nativeSessionKey: UUID } : null),
    pastSessions: {
      ...world.adapter.pastSessions!,
      isSessionId: isUuidSessionId,
      list: async () => ({ sessions: [{ id: UUID, ref: PATH, title: "t", updatedAtMs: 1 }], truncated: false }),
    },
    awaitLaunchedInput: async () => { if (companion) report(companion); },
  });
  const agent = world.agent.bind(world);
  world.agent = (terminalId, paneId, session, name) => {
    const made = agent(terminalId, paneId, session, name);
    if (reported) made.agent_session = { source: "hc:fake", agent: "fake", ...reported };
    else delete made.agent_session;
    return made;
  };
  /** Reopen a chat bound to `ref` whose agent still runs in its pane. */
  const open = async (ref: AgentSessionRef, binding: Partial<Binding> = {}) => {
    world.panes.push(paneOf(OLD, "old-pane"));
    world.agents.push(world.agent(OLD, "old-pane", UUID));
    return world.reopen({ binding: { sessionRef: ref, ...binding } });
  };
  return { world, report, open };
}

const sent = (world: World) => world.count("agent.prompt");

describe("a resumed session whose agent first reports the id", () => {
  it.each([["then the file", PATH], ["and keeps to it", undefined]])("resumes an archived chat: id %s", async (_name, companion) => {
    const { world } = piWorld(ID, companion);
    const session = await world.reopen({ binding: { sessionRef: PATH } });
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(session.state.outcome).toBe("active");
    expect(sent(world)).toBe(1);
    expect(session.state.binding.sessionRef).toEqual(PATH);
    expect(world.persisted()?.sessionRef).toEqual(PATH);
  });

  it.each([["then the file", PATH], ["and keeps to it", undefined]])("+ New → Resume session: id %s", async (_name, companion) => {
    const { world } = piWorld(ID, companion);
    const session = new MuxHarnessSession("s", { harness: world.adapter.id, terminalId: "", agentName: null, sessionRef: null, cwd: CWD, submittedMessages: {} }, world.deps());
    sessions.push(session);
    const config: ProviderSessionConfig = { cwd: CWD, env: {}, mcpServers: {}, settings: {}, persist: true, providerOptions: { [MUX_RESUME_OPTION]: UUID } };
    await session.create(config, "skip", "create");
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(session.state.outcome).toBe("active");
    expect(sent(world)).toBe(1);
    expect(session.state.binding.sessionRef).toEqual(PATH);
    expect(world.persisted()?.sessionRef).toEqual(PATH);
  });

  it("resumes a chat bound by id and keeps the id, so its row ids do not change", async () => {
    const { world } = piWorld(ID, PATH);
    const session = await world.reopen({ binding: { sessionRef: ID } });
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(sent(world)).toBe(1);
    expect(world.persisted()?.sessionRef).toEqual(ID);
  });

  // Last: a start with no answer keeps its claim on the session id.
  it("adopts an earlier attempt's agent that reports only the id, and keeps the file", async () => {
    const { world, report } = piWorld(ID);
    world.start = "lost";
    const session = await world.reopen({ binding: { sessionRef: PATH } });
    await session.prompt(prompt("m1"));
    expect(world.refused()).toHaveLength(1);
    const pane = world.panes.at(-1)!;
    world.start = "ok";
    world.agents.push(world.agent(pane.terminal_id, pane.pane_id, UUID));
    report(ID);
    await session.prompt(prompt("m2"));
    expect(world.refused().slice(1)).toEqual([]);
    expect(world.count("agent.start")).toBe(1);
    expect(sent(world)).toBe(1);
    expect(session.state.binding.sessionRef).toEqual(PATH);
  });
});

describe("an open Pi chat", () => {
  it("stays active and can send while its session is reported as the id, and afterwards", async () => {
    const { world, report, open } = piWorld(PATH);
    const session = await open(PATH);
    report(ID);
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(sent(world)).toBe(1);
    expect(session.state.binding.sessionRef).toEqual(PATH);
    report(PATH);
    expect(await session.validateAgent()).not.toBeNull();
    expect(session.state.outcome).toBe("active");
  });

  it("keeps an id binding when the file of that session is then reported, so row ids do not change", async () => {
    const { world, report, open } = piWorld(ID);
    const session = await open(ID);
    report(PATH);
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(sent(world)).toBe(1);
    expect(session.state.binding.sessionRef).toEqual(ID);
  });

  it("finds its moved pane by the id", async () => {
    const { world, open } = piWorld(ID);
    const session = await open(PATH, { occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "instance-100" } });
    world.agents = [world.agent("moved-term", "moved-pane", UUID)];
    expect(await session.validateAgent()).toMatchObject({ terminal_id: "moved-term" });
    expect(session.state.outcome).toBe("active");
  });

  it.each<[string, AgentSessionRef, AgentSessionRef]>([
    ["another id", PATH, idRef(OTHER)],
    ["a /new or /clear made in the terminal", PATH, NEW_PATH],
    ["an id other than the bound one", ID, idRef(OTHER)],
    ["the file of another session than the bound id", ID, NEW_PATH],
    ["an id its file name only ends with", fileRef(`${STAMP}_x${UUID}`), ID],
    ["an id its file name only starts with", fileRef(`${STAMP}_${UUID}x`), ID],
    ["a part of the id in its file name", PATH, idRef(UUID.slice(0, 13))],
  ])("is frozen, with nothing sent, by %s", async (_name, bound, then) => {
    const { world, report, open } = piWorld(bound);
    const session = await open(bound);
    report(then);
    await session.prompt(prompt("m1"));
    expect(session.state.outcome).toBe("readonly");
    await session.prompt(prompt("m2"));
    expect(sent(world)).toBe(0);
  });

  it("is frozen when another kind of agent takes the pane", async () => {
    const { world, open } = piWorld(PATH);
    const session = await open(PATH);
    world.agents[0]!.agent = "other";
    await session.prompt(prompt("m1"));
    expect(session.state.outcome).toBe("readonly");
    expect(sent(world)).toBe(0);
  });
});

describe("an agent that no longer names its session", () => {
  const BOUND = { occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "100@5|token" } };
  const setup = async (instanceId: string | Error = "100@5", occupant = BOUND.occupant) => {
    const made = piWorld(PATH);
    made.world.processId = async () => {
      if (instanceId instanceof Error) throw instanceId;
      return instanceId;
    };
    made.world.adapter.inspectInput = async ({ pid }) => ({ pid, instanceId: occupant.instanceId });
    const session = await made.open(PATH, { occupant });
    expect(session.state.connected).toBe(true);
    made.report(null);
    return { ...made, session };
  };

  it.each(["100@5|token", "backend:100@5", "100@5"])("is kept, but not written to, while the bound process still runs (%s)", async (bound) => {
    const { world, report, session } = await setup("100@5", { ...BOUND.occupant, instanceId: bound });
    await session.prompt(prompt("m1"));
    expect(session.state.outcome).toBe("active");
    expect(world.refused()).toEqual([expect.objectContaining({ id: "m1", code: "not_written" })]);
    expect(sent(world)).toBe(0);
    report(PATH);
    await session.prompt(prompt("m2"));
    expect(sent(world)).toBe(1);
  });

  it("sends no key on Stop", async () => {
    const { world, session } = await setup();
    world.agents[0]!.agent_status = "working";
    await session.interrupt("stop");
    expect(world.calls.filter((call) => /send_keys|interrupt|agent\.prompt/.test(call.method))).toEqual([]);
    expect(session.state.outcome).toBe("active");
  });

  it.each<[string, string | Error]>([["another process has that pid", "100@9"], ["its start time cannot be read", new Error("no /proc")]])(
    "is frozen when %s",
    async (_name, instanceId) => {
      const { world, session } = await setup(instanceId);
      await session.prompt(prompt("m1"));
      expect(session.state.outcome).toBe("readonly");
      expect(sent(world)).toBe(0);
    },
  );

  it("is frozen when another pid runs there, or the adapter does not say a missing ref is unknown", async () => {
    const replaced = await setup();
    replaced.session.state.binding = { ...replaced.session.state.binding, occupant: { ...BOUND.occupant, pid: 101 } };
    await replaced.session.prompt(prompt("m1"));
    expect(replaced.session.state.outcome).toBe("readonly");
    const other = await setup();
    Object.assign(other.world.adapter, { unreportedSessionRefIsUnknown: false });
    await other.session.prompt(prompt("m1"));
    expect(other.session.state.outcome).toBe("readonly");
    expect(sent(other.world) + sent(replaced.world)).toBe(0);
  });
});
