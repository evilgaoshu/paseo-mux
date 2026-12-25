import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { MuxHarnessSession } from "../server/session.js";
import { bindingOf, parseBinding, persistenceOf, type Binding } from "../server/binding.js";
import { discoverSessions } from "../server/discovery.js";
import { createResolver } from "../server/harness/resolve.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import type { HarnessAdapter, BackendRequestFn } from "../server/harness/types.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { chatTitle } from "../shared/labels.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const pane = (overrides: Partial<AgentInfo> = {}): AgentInfo => ({
  terminal_id: "t1", pane_id: "w3N:p1", agent: "claude", name: null, agent_status: "done", agent_session: null,
  workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: true, state_labels: {}, tokens: {},
  launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0, ...overrides });

/** An agent whose native session was not reported (yet), so the import has no transcript to name it after. */
const fakeAdapter: HarnessAdapter = { ...makeFakeAdapter(undefined, { nativeKinds: ["claude"] }), sessionRefTiming: "lazy" };

const sessions: MuxHarnessSession[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const request: BackendRequestFn = mockBackendRequest(async (method) => {
  if (method === "pane.read") return { type: "pane_read", read: { pane_id: "w3N:p1", text: "$ " } };
  if (method === "pane.process_info") {
    return { type: "pane_process_info", process_info: { pane_id: "w3N:p1", shell_pid: 100, foreground_process_group_id: 200, tty: "/dev/ttys001",
      foreground_processes: [{ pid: 200, name: "claude", argv0: "claude", argv: ["claude"] }] } };
  }
  return { type: "ok" };
});

/** Open `binding` the way Paseo does and return the events up to the open. */
async function open(adapter: HarnessAdapter, binding: Binding, agents: AgentInfo[], history: "replay" | "skip" | "replay-live" = "replay") {
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("s", parseBinding(persistenceOf(binding), adapter), {
    adapter,
    listAgents: async () => agents,
    request,
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
    bindHistoryDelayMs: 0,
  });
  sessions.push(session);
  await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, history);
  session.flushHistory();
  return events;
}

const userRows = (events: ProviderEvent[]) => events.flatMap((e) => e.type === "timeline.item" && e.item.type === "user_message" ? [e.item.text] : []);
/** What Paseo shows on the tab: the first line of the first user message in the replayed history. */
const tabTitle = (events: ProviderEvent[]) => userRows(events)[0]?.split("\n")[0];
const NOTE = "(Title added by the Mux plugin on import. Nothing was sent to the pane.)";

describe("import title of an agent with no readable transcript", () => {
  it("names an agent pane after its terminal title, after session.opened", async () => {
    const agent = pane({ terminal_title_stripped: "Pong reply request" });
    const events = await open(fakeAdapter, bindingOf(agent, fakeAdapter), [agent]);
    expect(userRows(events)).toEqual([`Pong reply request\n${NOTE}`]);
    const opened = events.findIndex((e) => e.type === "session.opened");
    const row = events.findIndex((e) => e.type === "timeline.item" && e.item.type === "user_message");
    expect(opened).toBeGreaterThanOrEqual(0);
    expect(row).toBeGreaterThan(opened);
  });

  it("uses the same title as the Import session list", async () => {
    const agent = pane();
    const [listed] = await discoverSessions(fakeAdapter, [agent], { type: "sessions", requestId: "r", limit: 5 },
      { resolver: createResolver([fakeAdapter]) });
    const events = await open(fakeAdapter, parseBinding(listed.persistence, fakeAdapter), [agent]);
    expect(listed.title).toBe("Fake · pane w3N:p1");
    expect(tabTitle(events)).toBe(listed.title);
  });

  it("names a plain shell pane after its agent name or pane, never its live terminal title", async () => {
    const titled = pane({ agent: null, agent_status: "unknown", terminal_title: "mysql -pSecret", terminal_title_stripped: "mysql -pSecret" });
    expect(tabTitle(await open(fakeAdapter, bindingOf(titled, fakeAdapter), [titled]))).toBe("Fake · pane w3N:p1");
    const named = pane({ agent: null, agent_status: "unknown", name: "dev-shell", terminal_title: "curl -H 'Authorization: Bearer x'" });
    expect(tabTitle(await open(fakeAdapter, bindingOf(named, fakeAdapter), [named]))).toBe("dev-shell");
    const bare = pane({ agent: null, agent_status: "unknown" });
    expect(tabTitle(await open(fakeAdapter, bindingOf(bare, fakeAdapter), [bare]))).toBe("Fake · pane w3N:p1");
  });

  it("still names a chat whose pane is gone, and re-emits the persisted title row identically on resume without querying listAgents again", async () => {
    const events = await open(fakeAdapter, bindingOf(pane(), fakeAdapter), []);
    expect(tabTitle(events)).toBe("Fake agent");
    const opened = events.find((e) => e.type === "session.opened");
    expect(opened?.type).toBe("session.opened");
    if (opened?.type !== "session.opened" || !opened.persistence) throw new Error("expected persistence");
    const persisted = parseBinding(opened.persistence, fakeAdapter);
    expect(persisted.occupant).toBeUndefined();
    expect(persisted.importTitled).toBe(true);
    expect(persisted.importTitle).toEqual({
      id: "mux-import-title:t1",
      text: `Fake agent\n${NOTE}`,
    });
    // Resuming with the persisted binding re-emits the exact persisted synthetic title row so Paseo's
    // provider-history reconciliation stays consistent (no `agent.provider_history.diverged`), without calling listAgents again.
    let listCalls = 0;
    const resumeEvents: ProviderEvent[] = [];
    const resumed = new MuxHarnessSession("s2", persisted, {
      adapter: fakeAdapter,
      listAgents: async () => { listCalls += 1; return []; },
      request,
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => resumeEvents.push(event),
      bindHistoryDelayMs: 0,
    });
    sessions.push(resumed);
    await resumed.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "replay");
    expect(userRows(resumeEvents)).toEqual([`Fake agent\n${NOTE}`]);
    // Only validateAgent calls listAgents once; persisted importTitle must not add a second call.
    expect(listCalls).toBe(1);
  });

  it.each(["skip", "replay-live"] as const)("adds no row when history is %s (create, bind)", async (history) => {
    const agent = pane({ terminal_title_stripped: "Pong reply request" });
    expect(userRows(await open(fakeAdapter, bindingOf(agent, fakeAdapter), [agent], history))).toEqual([]);
  });

  it("adds no row when a conversation that already has an occupant is reopened", async () => {
    const agent = pane({ terminal_title_stripped: "Pong reply request" });
    const binding: Binding = { ...bindingOf(agent, fakeAdapter), occupant: { pid: 200, tty: "/dev/ttys001", instanceId: "i" } };
    expect(userRows(await open(fakeAdapter, binding, [agent]))).toEqual([]);
  });
});

describe("mux-pi import title", () => {
  const timestamp = "2026-11-01T00:00:00.000Z";
  const title = { type: "session_info", id: "title", parentId: null, timestamp, name: "Fix the tests" };

  async function piWith(entries: object[]) {
    const dir = await mkdtemp(join(tmpdir(), "mux-title-"));
    dirs.push(dir);
    const path = join(await realpath(dir), "session.jsonl");
    const rows = [{ type: "session", version: 3, id: "pi-session", cwd: "/work", timestamp }, ...entries];
    await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const adapter: HarnessAdapter = { ...piAdapter,
      inspectInput: async ({ pid }) => ({ pid, instanceId: "i" }) };
    const agent = pane({ agent: "pi", agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: path } });
    return { adapter, agent };
  }

  it("titles an empty conversation from the transcript title", async () => {
    const { adapter, agent } = await piWith([title]);
    const events = await open(adapter, bindingOf(agent, adapter), [agent]);
    expect(userRows(events)).toEqual([`Fix the tests\n${NOTE}`]);
  });

  it("titles an empty, untitled conversation from its pane", async () => {
    const { adapter, agent } = await piWith([]);
    expect(tabTitle(await open(adapter, bindingOf(agent, adapter), [agent]))).toBe("Pi · pane w3N:p1");
  });

  it("adds no row when the history has a user message: Paseo titles the chat from it", async () => {
    const { adapter, agent } = await piWith([
      title,
      { type: "message", id: "a", parentId: title.id, timestamp, message: { role: "user", content: [{ type: "text", text: "make the tests pass" }] } },
    ]);
    expect(userRows(await open(adapter, bindingOf(agent, adapter), [agent]))).toEqual(["make the tests pass"]);
  });
});

describe("chatTitle", () => {
  it("prefers terminal title, then transcript title, then agent name, then the pane", () => {
    const base = { harnessLabel: "Pi", paneId: "w2:p1" };
    expect(chatTitle({ ...base, terminalTitle: "π > Fix tests", transcriptTitle: "t", agentName: "n" })).toBe("Fix tests");
    expect(chatTitle({ ...base, terminalTitle: "  ", transcriptTitle: "t", agentName: "n" })).toBe("t");
    expect(chatTitle({ ...base, agentName: "n" })).toBe("n");
    expect(chatTitle(base)).toBe("Pi · pane w2:p1");
    expect(chatTitle({ harnessLabel: "Pi" })).toBe("Pi agent");
  });

  it("is one clean line and strips bidi and zero-width characters", () => {
    expect(chatTitle({ harnessLabel: "Pi", terminalTitle: "\u001b\u0007\n a\r\nb\u2028c " })).toBe("a b c");
    expect(chatTitle({ harnessLabel: "Pi", terminalTitle: "\ufeff\u202eFix\u200b \u2066tests\u2069" })).toBe("Fix tests");
    expect(chatTitle({ harnessLabel: "Pi", terminalTitle: "\u0007\u200b\u202e\n" })).toBe("Pi agent");
  });
});
