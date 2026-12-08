import { registerSocketRpcs, type SocketRpcDeps } from "./support/socket-backend.js";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TranscriptSummaryCache } from "../server/activity.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { muxOverviewRpc } from "../shared/rpc.js";
import { FakeBackend } from "./fake-backend.js";

let fake: FakeBackend;
let dir: string;
const stops: (() => void)[] = [];
beforeEach(async () => { fake = await FakeBackend.create(); dir = await mkdtemp(join(tmpdir(), "facts-test-")); });
afterEach(async () => { for (const stop of stops.splice(0)) stop(); await fake.close(); await rm(dir, { recursive: true, force: true }); });

type Handler = (input: unknown, ctx: unknown) => Promise<unknown> | unknown;
function setup(overrides: Partial<SocketRpcDeps> = {}) {
  const handlers = new Map<string, Handler>();
  const stop = registerSocketRpcs({ handle: ((contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler); }) as never }, {
    socketPath: fake.socketPath, readSettings: async () => ({ piEnabled: true }),
    connect: async () => ({ version: "0.9.3" }),
    harnesses: [piAdapter],
    sessionRoots: () => [dir],
    companionStatus: async () => ({ state: "current", path: "/fake/ext/paseo-mux-pi-input.ts" }),
    ...overrides,
  });
  stops.push(stop);
  const overview = async (paseo: unknown = noChats) => {
    const result = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo }));
    return result;
  };
  return { overview, stop };
}
const noChats = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } };

const pane = (id: string, extra: object = {}) => ({ pane_id: id, terminal_id: `t-${id}`, workspace_id: "w1", tab_id: "tab1", focused: false, cwd: "/a", agent_status: "idle", revision: 1, ...extra });
const agent = (id: string, extra: object = {}) => ({ terminal_id: `t-${id}`, name: null, agent: "pi", agent_status: "idle", workspace_id: "w1", tab_id: "tab1", pane_id: id, focused: false, cwd: "/a", revision: 1, state_change_seq: 7, ...extra });
const line = (value: object) => JSON.stringify(value);
const header = { type: "session", version: 3, id: "pi-session", cwd: "/a", timestamp: "2026-11-12T10:00:00.000Z" };
const modelChange = (modelId: string, id = "m1", parentId: string | null = null, timestamp = "2026-11-12T10:00:01.000Z") => ({
  type: "model_change", id, parentId, timestamp, provider: "anthropic", modelId,
});
const sessionOf = (path: string) => ({ agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: path } });

function seed(panes: object[], agents: object[]) {
  fake.reply("workspace.list", { type: "workspace_list", workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, agent_status: "idle" }] });
  fake.reply("tab.list", { type: "tab_list", tabs: [{ tab_id: "tab1", workspace_id: "w1", number: 1, label: "one", focused: true, agent_status: "idle" }] });
  fake.reply("pane.list", { type: "pane_list", panes });
  fake.reply("agent.list", { type: "agent_list", agents });
}
const writeSession = async (name: string, lines: object[]) => {
  const path = join(dir, name);
  await writeFile(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
};
const agents = (result: Awaited<ReturnType<ReturnType<typeof setup>["overview"]>>) => result.workspaces[0]!.tabs[0]!.agents;

describe("panes with no agent", () => {
  const processInfo = (paneId: string, name: string, pid = 100) => ({ type: "pane_process_info", process_info: { pane_id: paneId, shell_pid: pid, foreground_process_group_id: pid, tty: "ttys1", foreground_processes: [{ pid, name }] } });

  it("are listed as rows with the program they run, no agent status and no session-file read", async () => {
    seed([pane("p1", { label: "build" }), pane("p2")], [agent("p1")]);
    fake.reply("pane.process_info", processInfo("p2", "-zsh"));
    const reads: string[] = [];
    const transcripts = new TranscriptSummaryCache();
    const readWithin = transcripts.readWithin.bind(transcripts);
    transcripts.readWithin = (path, ...rest) => { reads.push(path); return readWithin(path, ...rest); };
    const { overview } = setup({ harnesses: [piAdapter, genericAdapter], transcripts, env: { HOME: "/home/u", PATH: "/bin" } });
    const rows = agents(await overview());
    expect(rows.map((row) => row.paneId)).toEqual(["p1", "p2"]);
    const [first, shell] = rows;
    expect(first).toMatchObject({ plain: false, paneLabel: "build", program: null, kind: "pi" });
    expect(shell).toMatchObject({
      plain: true, status: "unknown", kind: null, harness: null, program: "zsh", isShell: true, canRestart: false, inputReady: null,
      lastActivityAt: null, lastActivitySource: null, stateChangedAt: null, sessionStartedAt: null, model: null, cache: null, paseoAgentId: null,
    });
    // The fake backend's ids belong to no current backend CLI.
    expect(shell!.attachCommand).toBe("");
    expect(reads).toEqual([]);
  });

  it("a program that is not a shell is named, and an unreadable pane is just a terminal", async () => {
    seed([pane("p1"), pane("p2")], []);
    fake.handle("pane.process_info", (req, s) => {
      const paneId = (req.params as { pane_id: string }).pane_id;
      s.end(JSON.stringify(paneId === "p1" ? { id: req.id, result: processInfo("p1", "vim") } : { id: req.id, error: { code: "pane_not_found", message: "gone" } }) + "\n");
    });
    const rows = agents(await setup({ harnesses: [piAdapter, genericAdapter] }).overview());
    expect(rows[0]).toMatchObject({ plain: true, program: "vim", isShell: false });
    expect(rows[1]).toMatchObject({ plain: true, program: null, isShell: false });
  });
});

describe("overview facts", () => {
  it("numbers panes within their tab (the backend's own number when it sends one) and sends the daemon clock", async () => {
    seed([pane("p1"), pane("p2", { number: 5 }), pane("p3")], [agent("p1"), agent("p2"), agent("p3")]);
    const { overview } = setup({ now: () => Date.parse("2026-11-12T12:00:00Z") });
    const result = await overview();
    expect(agents(result).map((a) => a.paneNumber)).toEqual([1, 5, 3]);
    expect(result.serverNow).toBe("2026-11-12T12:00:00.000Z");
    expect(result.statePollMs).toBeUndefined();
  });

  it("reports times, model and an Anthropic cache estimate from the session file; no state time without the loop", async () => {
    const path = await writeSession("a.jsonl", [
      header,
      { type: "message", id: "a1", parentId: null, timestamp: "2026-11-12T11:00:00.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-x" } },
      { type: "message", id: "t1", parentId: "a1", timestamp: "2026-11-12T11:01:00.000Z", message: { role: "toolResult" } },
    ]);
    seed([pane("p1")], [agent("p1", sessionOf(path))]);
    const [row] = agents(await setup().overview());
    expect(row).toMatchObject({
      paneNumber: 1, sessionStartedAt: "2026-11-12T10:00:00.000Z", lastAssistantAt: "2026-11-12T11:00:00.000Z", model: "anthropic/claude-x",
      lastActivitySource: "session-file", stateChangeSeq: 7, stateChangedAt: null, stateChangedExact: false,
      cache: { provider: "anthropic", anchorAt: "2026-11-12T11:01:00.000Z", ttlSec: 300, ttlKnown: false },
    });
    expect(row!.lastActivityAt).not.toBeNull();
  });

  it("a non-Anthropic model gets no cache estimate, and a missing session file gets no invented times", async () => {
    const path = await writeSession("b.jsonl", [
      header,
      { type: "message", id: "a1", parentId: null, timestamp: "2026-11-12T11:00:00.000Z", message: { role: "assistant", provider: "openai-codex", model: "gpt-6.1-sol" } },
    ]);
    seed([pane("p1"), pane("p2")], [agent("p1", sessionOf(path)), agent("p2", sessionOf(join(dir, "missing.jsonl")))]);
    const [a, b] = agents(await setup().overview());
    expect(a).toMatchObject({ model: "openai-codex/gpt-6.1-sol", cache: null });
    expect(b).toMatchObject({ model: null, cache: null, lastActivityAt: null, lastActivitySource: null, sessionStartedAt: null });
  });

  it("the state loop stamps first sight as a lower bound, then an exact time on a change, and stops on request", async () => {
    seed([pane("p1")], [agent("p1", { agent_status: "working", state_change_seq: 3 })]);
    let clock = Date.parse("2026-11-12T12:00:00Z");
    // A lease longer than the clock jump: the loop keeps sampling, so the change is timed exactly.
    const { overview, stop } = setup({ statePollMs: 10, statePollLeaseMs: 3_600_000, now: () => clock });
    const first = await overview();
    expect(first.statePollMs).toBe(10);
    expect(agents(first)[0]).toMatchObject({ stateChangedAt: "2026-11-12T12:00:00.000Z", stateChangedExact: false });
    clock = Date.parse("2026-11-12T12:05:00Z");
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { agent_status: "blocked", state_change_seq: 4 })] });
    let row = agents(first)[0]!;
    for (let i = 0; i < 100 && !row.stateChangedExact; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      row = agents(await overview())[0]!;
    }
    expect(row).toMatchObject({ status: "blocked", stateChangedAt: "2026-11-12T12:05:00.000Z", stateChangedExact: true, stateChangeSeq: 4 });
    stop();
  });

  it("a change made while the poll lease had lapsed is only a lower bound; sampling again times later changes exactly", async () => {
    seed([pane("p1")], [agent("p1", { agent_status: "working", state_change_seq: 3 })]);
    let clock = Date.parse("2026-11-12T12:00:00Z");
    const { overview, stop } = setup({ statePollMs: 10, statePollLeaseMs: 1_000, now: () => clock });
    expect(agents(await overview())[0]).toMatchObject({ stateChangedAt: "2026-11-12T12:00:00.000Z", stateChangedExact: false });
    // Nobody watches for ten minutes: the lease lapses and the loop stops; meanwhile the agent finishes.
    clock = Date.parse("2026-11-12T12:10:00Z");
    await new Promise((resolve) => setTimeout(resolve, 60));
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { agent_status: "idle", state_change_seq: 4 })] });
    // The change happened somewhere in the gap, not "just now".
    expect(agents(await overview())[0]).toMatchObject({ status: "idle", stateChangedAt: "2026-11-12T12:10:00.000Z", stateChangedExact: false });
    // Back under a live lease, the next change is exact again.
    clock = Date.parse("2026-11-12T12:10:00.500Z");
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { agent_status: "blocked", state_change_seq: 5 })] });
    expect(agents(await overview())[0]).toMatchObject({ status: "blocked", stateChangedAt: "2026-11-12T12:10:00.500Z", stateChangedExact: true });
    stop();
  });

  it("a status change shows an exact time at once, with no gap until the next sample", async () => {
    seed([pane("p1")], [agent("p1", { agent_status: "working", state_change_seq: 3 })]);
    let clock = Date.parse("2026-11-12T12:00:00Z");
    // A long poll interval: only the first sample runs; the overview itself keeps the stamp current.
    const { overview } = setup({ statePollMs: 3_600_000, now: () => clock });
    expect(agents(await overview())[0]).toMatchObject({ stateChangedAt: "2026-11-12T12:00:00.000Z", stateChangedExact: false });
    clock = Date.parse("2026-11-12T12:01:00Z");
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { agent_status: "idle", state_change_seq: 4 })] });
    expect(agents(await overview())[0]).toMatchObject({ stateChangedAt: "2026-11-12T12:01:00.000Z", stateChangedExact: true });
  });

  it("without the loop there is no state time at all", async () => {
    seed([pane("p1")], [agent("p1")]);
    expect(agents(await setup().overview())[0]).toMatchObject({ stateChangedAt: null, stateChangedExact: false });
  });

  it("a late overview call after stop does not restart the loop", async () => {
    seed([pane("p1")], [agent("p1")]);
    const { overview, stop } = setup({ statePollMs: 10 });
    await overview();
    stop();
    const before = fake.requestsFor("agent.list").length;
    await overview();
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The overview's own agent.list is the only new one: no timer is sampling.
    expect(fake.requestsFor("agent.list").length - before).toBeLessThanOrEqual(1);
  });

  it("never reads a session path outside the harness's own session directory", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "elsewhere-"));
    try {
      const path = join(elsewhere, "a.jsonl");
      await writeFile(path, [JSON.stringify(header), JSON.stringify(modelChange("leak"))].join("\n") + "\n");
      seed([pane("p1")], [agent("p1", sessionOf(path))]);
      const transcripts = new TranscriptSummaryCache();
      // Default roots: Pi's sessions directory under PI_CODING_AGENT_DIR, which is not where the file is.
      const { overview } = setup({ sessionRoots: undefined, env: { PI_CODING_AGENT_DIR: join(dir, "agent") }, transcripts });
      expect(agents(await overview())[0]).toMatchObject({ model: null, cache: null, lastActivityAt: null, sessionStartedAt: null });
      expect(transcripts.reads).toBe(0);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("reads a session inside Pi's default sessions directory", async () => {
    const sessions = join(dir, "agent", "sessions", "proj");
    await mkdir(sessions, { recursive: true });
    const path = join(sessions, "a.jsonl");
    await writeFile(path, [header, modelChange("ok")].map(line).join("\n") + "\n");
    seed([pane("p1")], [agent("p1", sessionOf(path))]);
    const { overview } = setup({ sessionRoots: undefined, env: { PI_CODING_AGENT_DIR: join(dir, "agent") } });
    expect(agents(await overview())[0]).toMatchObject({ model: "anthropic/ok" });
  });

  it("another adapter's agent never gets a session read", async () => {
    const path = await writeSession("c.jsonl", [header, modelChange("example")]);
    seed([pane("p1")], [agent("p1", { ...sessionOf(path), agent: "claude" })]);
    const { overview } = setup();
    expect(agents(await overview())[0]).toMatchObject({ model: null });
  });

  it("a session read that hangs does not stall the overview, and the last facts stay", async () => {
    const file = join(dir, "hung.jsonl");
    await writeFile(file, [header, modelChange("known")].map(line).join("\n") + "\n");
    seed([pane("p1")], [agent("p1", sessionOf(file))]);
    const cache = new TranscriptSummaryCache();
    const { overview } = setup({ transcripts: cache });
    expect(agents(await overview())[0]).toMatchObject({ model: "anthropic/known" });
    (cache as unknown as { readOnce: () => Promise<never> }).readOnce = () => new Promise(() => undefined);
    await appendFile(file, line(modelChange("new", "m2", "m1", "2026-11-12T10:00:02.000Z")) + "\n");
    const started = Date.now();
    const [row] = agents(await overview());
    expect(row).toMatchObject({ model: "anthropic/known", status: "idle" });
    expect(Date.now() - started).toBeLessThan(4000);
    const again = Date.now();
    await overview();
    expect(Date.now() - again).toBeLessThan(500);
  });
});
