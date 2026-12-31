import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import type { LocalProcess } from "../server/backend/local-processes.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { parseBinding, type Binding } from "../server/binding.js";
import type { PaneBackendClient } from "../server/backend/composite.js";
import { isUuidSessionId } from "../server/harness/kit/past-session-scan.js";
import type { PastSession, PastSessionSupport } from "../server/harness/past-session-types.js";
import { createResolver } from "../server/harness/resolve.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { handleSessionsDiscovery, type SessionsDiscoveryContext } from "../server/provider-catalog.js";
import { ENDED_TERMINAL_ID_PREFIX } from "../shared/persisted-names.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { closeResumeSessions, CWD, paneOf, prompt, World } from "./support/resume-world.js";

afterEach(() => { closeResumeSessions(); });

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const saved = (n: number, title: string | null = `title ${n}`): PastSession =>
  ({ id: id(n), ref: { kind: "id", value: id(n) }, title, updatedAtMs: n * 1000 });

function adapterWith(sessions: readonly PastSession[], open: Record<number, string[] | null> = {}, over: Partial<PastSessionSupport> = {}): HarnessAdapter {
  return {
    ...makeFakeAdapter(),
    launch: { kind: "fake", args: () => [] },
    resumeArgs: (ref) => ["--resume", ref.value],
    pastSessions: {
      processNames: ["fake"],
      isSessionId: isUuidSessionId,
      list: async () => ({ sessions, truncated: false }),
      openSessions: async ({ pid }) => open[pid] ?? null,
      ...over,
    },
  };
}
const inPane = (n: number, session: string, cwd = CWD) => ({
  ...paneOf(`term-${n}`, `p${n}`), cwd, foreground_cwd: cwd, name: null, agent: "fake", agent_status: "idle", interactive_ready: true,
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: session },
}) as AgentInfo;
const proc = (pid: number): LocalProcess => ({ pid, ppid: 1, name: "fake", argv: ["fake"] });

async function list(
  adapter: HarnessAdapter,
  options: { agents?: AgentInfo[]; processes?: LocalProcess[]; cwd?: string | null; limit?: number; enabled?: boolean } = {},
): Promise<ProviderSessionSummary[]> {
  const events: ProviderEvent[] = [];
  const request = mockBackendRequest(async () => ({ type: "agent_list", agents: options.agents ?? [] }));
  const ctx: SessionsDiscoveryContext = {
    adapter,
    resolver: createResolver([adapter]),
    client: async () => ({ request }) as unknown as PaneBackendClient,
    isEnabled: async () => options.enabled ?? true,
    isClosed: () => false,
    emit: (event) => events.push(event),
    endedSessions: { host: { home: "/h", env: {} }, listProcesses: async () => options.processes ?? [], processAlive: () => true },
  };
  const cwd = options.cwd === undefined ? CWD : options.cwd;
  await handleSessionsDiscovery(ctx, {
    type: "sessions", requestId: "r", ...(cwd ? { cwd } : {}), ...(options.limit === undefined ? {} : { limit: options.limit }),
  }, new AbortController().signal);
  const [event] = events;
  if (event?.type !== "sessions") throw new Error("no sessions event");
  return event.sessions;
}
const bindingOfRow = (row: ProviderSessionSummary, adapter: HarnessAdapter): Binding => parseBinding(row.persistence, adapter);
const refs = (rows: ProviderSessionSummary[], adapter: HarnessAdapter) => rows.map((row) => bindingOfRow(row, adapter).sessionRef!.value);

describe("ended sessions in the Import list", () => {
  it("come after the live rows, without the running and the untitled ones", async () => {
    const adapter = adapterWith([saved(1), saved(2), saved(3, null), saved(4)], { 7: [id(4)] });
    // The pane in another folder is no live row here, and its session is still not an ended one.
    const rows = await list(adapter, { agents: [inPane(1, id(1)), inPane(2, id(2), "/elsewhere")], processes: [proc(7)] });
    expect(refs(rows, adapter)).toEqual([id(1)]);
    const all = adapterWith([saved(1), saved(5)]);
    const [live, ended, ...more] = await list(all, { agents: [inPane(1, id(1))] });
    expect(more).toEqual([]);
    expect(bindingOfRow(live!, all).terminalId).toBe("term-1");
    expect(bindingOfRow(ended!, all)).toEqual({
      harness: "fake", terminalId: `${ENDED_TERMINAL_ID_PREFIX}fake:${id(5)}`, agentName: null,
      sessionRef: { kind: "id", value: id(5) }, cwd: CWD, submittedMessages: {},
    });
    expect(ended).toMatchObject({
      cwd: CWD, title: "title 5", updatedAt: new Date(5000).toISOString(),
      description: "Fake · not running · resumes in a new pane when you send a message",
    });
  });

  it("keeps a session it can't tell about, and does not call it stopped", async () => {
    const adapter = adapterWith([saved(1)], { 7: null });
    const rows = await list(adapter, { processes: [proc(7)] });
    expect(refs(rows, adapter)).toEqual([id(1)]);
    expect(rows[0]!.description).toMatch(/may be running/);
    expect(rows[0]!.description).not.toMatch(/not running/);
  });

  it("stays within the limit, live rows first", async () => {
    const adapter = adapterWith([saved(3), saved(2), saved(1)]);
    const agents = [inPane(1, id(1))];
    expect(refs(await list(adapter, { agents, limit: 2 }), adapter)).toEqual([id(1), id(3)]);
    expect(refs(await list(adapter, { agents, limit: 1 }), adapter)).toEqual([id(1)]);
  });

  it("need a folder, an enabled agent and a listing that works; live rows stay", async () => {
    const listed = vi.fn(async () => ({ sessions: [saved(2)], truncated: false }));
    const adapter = adapterWith([], {}, { list: listed });
    const agents = [inPane(1, id(1))];
    expect(refs(await list(adapter, { agents, cwd: null }), adapter)).toEqual([id(1)]);
    expect(await list(adapter, { agents, enabled: false })).toEqual([]);
    expect(listed).not.toHaveBeenCalled();
    const broken = adapterWith([], {}, { list: async () => { throw new Error("unreadable"); } });
    expect(refs(await list(broken, { agents }), broken)).toEqual([id(1)]);
    const unavailable = adapterWith([saved(2)], {}, { unavailableReason: async () => "Install the helper." });
    expect(refs(await list(unavailable, { agents }), unavailable)).toEqual([id(1)]);
  });
});

describe("opening an imported ended session", () => {
  /** The binding of the row the Import list offers for the world's saved session. */
  async function imported(world: World): Promise<Binding> {
    const [row] = await list(world.adapter);
    return bindingOfRow(row!, world.adapter);
  }
  const open = async (world: World, saved: Binding) => world.reopen({ saved });

  it("shows the history and starts nothing until a message resumes the session, once", async () => {
    const world = new World();
    const session = await open(world, await imported(world));
    expect(session.resume.parked).toBe(true);
    expect(session.state.outcome).toBe("readonly");
    expect(world.rows()).toEqual(["Earlier question", "Earlier answer"]);
    expect(world.notices()).toEqual([expect.objectContaining({
      title: "Fake is not running", description: "No terminal pane is running it. Sending a message resumes this session in a new pane.",
    })]);
    expect([world.writes(), world.subscriptions]).toEqual([0, 0]);

    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([]);
    expect(world.paramsOf("agent.start")).toEqual([expect.objectContaining({ args: ["--resume", world.ref] })]);
    expect(world.paramsOf("agent.prompt")).toEqual([expect.objectContaining({ target: "new-pane-1", text: "hello" })]);
    expect(world.persisted()).toMatchObject({ terminalId: "new-term-1", occupant: { pid: 200 } });
  });

  it("attaches to the pane that runs the session by then, and starts nothing", async () => {
    const world = new World();
    const binding = await imported(world);
    world.agents = [world.agent("old-term", "old-pane", world.ref)];
    const session = await open(world, binding);
    expect(session.state).toMatchObject({ outcome: "active", connected: true, paneId: "old-pane" });
    expect(world.persisted()).toMatchObject({ terminalId: "old-term", occupant: { pid: 100 } });
    await session.prompt(prompt("m1"));
    expect(world.paramsOf("agent.prompt")).toEqual([expect.objectContaining({ target: "old-pane" })]);
    expect(world.count("agent.start") + world.count("workspace.create")).toBe(0);
  });

  it("starts no second process when the session starts in a pane after the chat was imported", async () => {
    const world = new World();
    const session = await open(world, await imported(world));
    expect(session.resume.parked).toBe(true);
    world.agents = [world.agent("old-term", "old-pane", world.ref)];
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written" })]);
    expect(world.writes()).toBe(0);
  });

  it("does not attach on a session kept from an earlier read", async () => {
    const world = new World();
    const binding = await imported(world);
    world.agents = [{ ...world.agent("old-term", "old-pane", world.ref), stale: true }];
    const session = await open(world, binding);
    expect([session.resume.parked, session.state.connected]).toEqual([false, false]);
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written" })]);
    expect(world.writes()).toBe(0);
  });

  it("stays read-only when two panes report the session", async () => {
    const world = new World();
    const binding = await imported(world);
    world.agents = [world.agent("x", "px", world.ref), world.agent("y", "py", world.ref)];
    const session = await open(world, binding);
    expect([session.resume.parked, session.state.outcome]).toEqual([false, "readonly"]);
    await session.prompt(prompt("m1"));
    expect(world.writes()).toBe(0);
  });

  it("starts nothing when the check at open fails", async () => {
    const world = new World();
    const binding = await imported(world);
    world.down = new BackendError("unavailable", "backend down");
    const session = await open(world, binding);
    expect([session.resume.parked, session.state.connected]).toEqual([false, false]);
    await session.prompt(prompt("m1"));
    expect(world.refused()).toEqual([expect.objectContaining({ code: "not_written" })]);
    expect(world.writes()).toBe(0);
  });
});
