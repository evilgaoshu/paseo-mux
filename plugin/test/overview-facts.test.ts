import { registerSocketRpcs, type SocketRpcDeps } from "./support/socket-backend.js";
import { SocketBackendClient } from "./support/socket-backend-client.js";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptSummaryCache } from "../server/activity.js";
import type { PaneBackendClient } from "../server/backend/composite.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { muxOverviewRpc, muxPaneSeenRpc } from "../shared/rpc.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";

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
  const overview = async (paseo: unknown = noChats, input: { noAutoStart?: boolean } = {}) => {
    const result = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!(input, { paseo }));
    return result;
  };
  const paneSeen = async (input: { terminalId?: string; agentId?: string; viewing?: boolean; viewerId?: string }, paseo: unknown = noChats) => {
    return muxPaneSeenRpc.output.parse(await handlers.get("mux.pane.seen")!(input, { paseo }));
  };
  return { overview, paneSeen, stop };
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
    let stopped = false;
    let agentListAfterStop = 0;
    const baseClient = new SocketBackendClient(fake.socketPath);
    const { overview, stop } = setup({
      statePollMs: 10,
      request: mockBackendRequest((method, params, options) => {
        // Count client-side issuance after stop() rather than FakeBackend server receipt so a packet already
        // queued in the kernel UDS buffer by a pre-stop tick cannot race the post-stop baseline.
        if (stopped && method === "agent.list") agentListAfterStop += 1;
        return baseClient.request(method, params, options);
      }),
    });
    await overview();
    stop();
    stopped = true;
    await overview();
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The overview's own agent.list is the only one initiated after stop(): no timer is sampling.
    expect(agentListAfterStop).toBe(1);
  });

  it("stop aborts an in-flight state-poll sample cleanly without logging a failure", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      seed([pane("p1")], [agent("p1")]);
      const inFlightSignals: AbortSignal[] = [];
      let agentListCalls = 0;
      let paneListCalls = 0;
      let bothInFlightResolve: (() => void) | null = null;
      const bothInFlight = new Promise<void>((resolve) => {
        bothInFlightResolve = resolve;
      });
      const markInFlight = () => {
        if (agentListCalls >= 3 && paneListCalls >= 3) bothInFlightResolve?.();
      };
      const baseClient = new SocketBackendClient(fake.socketPath);
      const { overview, stop } = setup({
        statePollMs: 5_000,
        request: mockBackendRequest((method, params, options) => {
          if (method === "agent.list") {
            agentListCalls += 1;
            // Calls 1 & 2 come from initial ensure() + overview(); call 3 is the scheduled sampleStates() tick.
            if (agentListCalls === 3) {
              if (options?.signal) inFlightSignals.push(options.signal);
              markInFlight();
              return new Promise((_resolve, reject) => {
                options?.signal?.addEventListener(
                  "abort",
                  () => reject(Object.assign(new Error("aborted"), { code: "aborted" })),
                  { once: true },
                );
              });
            }
          }
          if (method === "pane.list") {
            paneListCalls += 1;
            if (paneListCalls === 3) {
              if (options?.signal) inFlightSignals.push(options.signal);
              markInFlight();
              return new Promise((_resolve, reject) => {
                options?.signal?.addEventListener(
                  "abort",
                  () => reject(Object.assign(new Error("aborted"), { code: "aborted" })),
                  { once: true },
                );
              });
            }
          }
          return baseClient.request(method, params, options);
        }),
      });

      await overview();
      expect(agentListCalls).toBe(2);
      expect(paneListCalls).toBe(2);

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        vi.advanceTimersByTime(5_000);
        await bothInFlight;
        expect(inFlightSignals).toHaveLength(2);
        expect(inFlightSignals.every((signal) => !signal.aborted)).toBe(true);

        stop();
        // Stopping synchronously aborts both in-flight backend list requests.
        expect(inFlightSignals.every((signal) => signal.aborted)).toBe(true);

        // Flush microtasks & confirm no further ticks run and no shutdown state_poll_failed warning is logged.
        await vi.advanceTimersByTimeAsync(15_000);
        expect(agentListCalls).toBe(3);
        expect(paneListCalls).toBe(3);
        const logged = [...errorSpy.mock.calls, ...logSpy.mock.calls].flat().map(String).join("\n");
        expect(logged).not.toContain("state_poll_failed");
      } finally {
        errorSpy.mockRestore();
        logSpy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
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

describe("overview finishedUnseen integration", () => {
  const boundChat = (agentId: string, terminalId: string, sessionPath: string, extra: object = {}) => ({
    agent: {
      id: agentId,
      provider: "mux-pi",
      title: "Chat",
      cwd: "/a",
      updatedAt: "2026-11-12T12:00:00.000Z",
      lastUserMessageAt: "2026-11-12T12:00:00.000Z",
      archivedAt: null,
      persistence: {
        sessionId: `plugin:${JSON.stringify({
          version: 1,
          data: {
            harness: "pi",
            terminalId,
            agentName: null,
            cwd: "/a",
            sessionRef: { kind: "path", value: sessionPath },
            submittedMessages: {},
          },
        })}`,
      },
      ...extra,
    },
  });

  const paseoWith = (entries: object[]) => ({
    agents: {
      list: async () => ({ entries, pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }),
    },
  });

  it("sets finishedUnseen on working -> idle, clears via mux.pane.seen, and keeps plain panes false", async () => {
    const sessionPath = await writeSession("unseen-1.jsonl", [header]);
    seed([pane("p1"), pane("p2")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "working" })]);
    fake.reply("pane.process_info", {
      type: "pane_process_info",
      process_info: { pane_id: "p2", shell_pid: 100, foreground_process_group_id: 100, tty: "ttys1", foreground_processes: [{ pid: 100, name: "zsh" }] },
    });
    const { overview, paneSeen } = setup();

    // First sight while working: not unseen.
    expect(agents(await overview())[0]).toMatchObject({ paneId: "p1", status: "working", finishedUnseen: false });

    // Transitions to idle: marked finishedUnseen; plain pane stays false.
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    const rows = agents(await overview());
    expect(rows[0]).toMatchObject({ paneId: "p1", status: "idle", finishedUnseen: true });
    expect(rows[1]).toMatchObject({ paneId: "p2", plain: true, finishedUnseen: false });

    // One-shot clear by terminalId.
    expect(await paneSeen({ terminalId: "t-p1" })).toEqual({ cleared: true });
    expect(await paneSeen({ terminalId: "t-p1" })).toEqual({ cleared: false });
    expect(agents(await overview())[0]).toMatchObject({ paneId: "p1", finishedUnseen: false });
  });

  it("keeps the dot while agent.list omits a pane that pane.list still lists, and prunes it once the pane closes (#86)", async () => {
    const sessionPath = await writeSession("unseen-omitted.jsonl", [header]);
    const ref = { kind: "path" as const, value: sessionPath };
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "working" })]);
    fake.reply("pane.process_info", {
      type: "pane_process_info",
      process_info: { pane_id: "p1", shell_pid: 100, foreground_process_group_id: 100, tty: "ttys1", foreground_processes: [{ pid: 100, name: "node" }] },
    });
    const store = new FinishedUnseenStore();
    const { overview } = setup({ finishedUnseen: store });
    await overview();
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    expect(agents(await overview())[0]).toMatchObject({ paneId: "p1", finishedUnseen: true });

    // Detection fails for a sample (e.g. a failed process scan): the pane shows as plain, its dot is kept.
    fake.reply("agent.list", { type: "agent_list", agents: [] });
    expect(agents(await overview())[0]).toMatchObject({ paneId: "p1", plain: true, finishedUnseen: false });
    expect(store.isUnseen("t-p1", ref)).toBe(true);

    // Detection recovers with the same session: the dot is back.
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    expect(agents(await overview())[0]).toMatchObject({ paneId: "p1", plain: false, finishedUnseen: true });

    // The pane closes: gone from pane.list as well, so the dot is pruned.
    seed([], []);
    await overview();
    expect(store.isUnseen("t-p1", ref)).toBe(false);
  });

  it("clears via mux.pane.seen by agentId and suppresses completion while viewing lease is active", async () => {
    const sessionPath = await writeSession("unseen-2.jsonl", [header]);
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "working" })]);
    const paseo = paseoWith([boundChat("chat-1", "t-p1", sessionPath)]);
    const clock = Date.parse("2026-11-12T12:00:00.000Z");
    const { overview, paneSeen } = setup({ now: () => clock });

    // Working -> idle sets finishedUnseen.
    await overview(paseo);
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    expect(agents(await overview(paseo))[0]).toMatchObject({ paseoAgentId: "chat-1", finishedUnseen: true });

    // Active viewing by agentId clears unseen and holds a viewing lease.
    expect(await paneSeen({ agentId: "chat-1", viewing: true, viewerId: "desktop" }, paseo)).toEqual({ cleared: true });
    expect(agents(await overview(paseo))[0]).toMatchObject({ finishedUnseen: false });

    // Next turn completes while actively viewing -> suppressed (remains false).
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "working" })] });
    await overview(paseo);
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    expect(agents(await overview(paseo))[0]).toMatchObject({ finishedUnseen: false });

    // Stop viewing -> subsequent turn completion marks finishedUnseen again.
    expect(await paneSeen({ agentId: "chat-1", viewing: false, viewerId: "desktop" }, paseo)).toEqual({ cleared: false });
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "working" })] });
    await overview(paseo);
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    expect(agents(await overview(paseo))[0]).toMatchObject({ finishedUnseen: true });
  });

  it("clears finishedUnseen when a bound chat transitions requiresAttention true -> false", async () => {
    const sessionPath = await writeSession("unseen-3.jsonl", [header]);
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "working" })]);
    const { overview } = setup();

    // Turn finishes with requiresAttention: true.
    await overview(paseoWith([boundChat("chat-1", "t-p1", sessionPath, { requiresAttention: false })]));
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    expect(agents(await overview(paseoWith([boundChat("chat-1", "t-p1", sessionPath, { requiresAttention: true })])))[0]).toMatchObject({
      finishedUnseen: true,
    });

    // Paseo clears requiresAttention (true -> false) when the user opens the chat -> clears finishedUnseen.
    expect(agents(await overview(paseoWith([boundChat("chat-1", "t-p1", sessionPath, { requiresAttention: false })])))[0]).toMatchObject({
      finishedUnseen: false,
    });
  });

  it("prunes vanished panes from the FinishedUnseenStore on overview", async () => {
    const sessionPath = await writeSession("unseen-4.jsonl", [header]);
    const store = new FinishedUnseenStore();
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "working" })]);
    const { overview } = setup({ finishedUnseen: store });

    await overview();
    fake.reply("agent.list", { type: "agent_list", agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })] });
    expect(agents(await overview())[0]).toMatchObject({ finishedUnseen: true });
    expect(store.listEntries()).toHaveLength(1);

    // Pane disappears from backend -> pruned on next overview.
    seed([], []);
    await overview();
    expect(store.listEntries()).toHaveLength(0);
  });

  it("does not falsely mark finishedUnseen after leaving an actively viewed chat whose turn finished", async () => {
    const sessionPath = await writeSession("unseen-5.jsonl", [
      header,
      { type: "message", id: "a1", parentId: null, timestamp: "2026-11-12T10:00:00.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-x" } },
    ]);
    const store = new FinishedUnseenStore();
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle", completion_seq: 5 })]);
    const paseo = paseoWith([boundChat("chat-1", "t-p1", sessionPath)]);
    const { overview, paneSeen } = setup({ finishedUnseen: store });

    // Initial overview records T0 and completion_seq 5.
    expect(agents(await overview(paseo))[0]).toMatchObject({ finishedUnseen: false });

    // User views the chat, turn completes while viewing (transcript advances to T1 and completion_seq to 6).
    await paneSeen({ agentId: "chat-1", viewing: true, viewerId: "desktop" }, paseo);
    store.markTurnCompleted("t-p1", { kind: "path", value: sessionPath }, "chat-1");
    await appendFile(
      sessionPath,
      line({ type: "message", id: "a2", parentId: "a1", timestamp: "2026-11-12T10:05:00.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-x" } }) + "\n",
    );
    fake.reply("agent.list", {
      type: "agent_list",
      agents: [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle", completion_seq: 6 })],
    });

    // User leaves chat and returns to overview -> MUST stay finishedUnseen: false.
    await paneSeen({ agentId: "chat-1", viewing: false, viewerId: "desktop" }, paseo);
    expect(agents(await overview(paseo))[0]).toMatchObject({ finishedUnseen: false });
  });

  it("emits finishedUnseen: false for unknown status even on noAutoStart read-only overview", async () => {
    const sessionPath = await writeSession("unseen-6.jsonl", [header]);
    const store = new FinishedUnseenStore();
    store.markTurnCompleted("t-p1", { kind: "path", value: sessionPath });
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "unknown" })]);
    const { overview } = setup({ finishedUnseen: store });
    expect(agents(await overview(noChats, { noAutoStart: true }))[0]).toMatchObject({
      status: "unknown",
      finishedUnseen: false,
    });
  });

  it("does not emit a fake green dot when an initial transcript read fails/times out and succeeds on the next poll", async () => {
    const sessionPath = await writeSession("unseen-read-fail.jsonl", [
      header,
      { type: "message", id: "a1", parentId: null, timestamp: "2026-11-12T10:00:00.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-x" } },
    ]);
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })]);
    const transcripts = new TranscriptSummaryCache();
    const realReadWithin = transcripts.readWithin.bind(transcripts);
    let failRead = true;
    transcripts.readWithin = (path, roots, ms, fold) =>
      failRead ? Promise.resolve(null) : realReadWithin(path, roots, ms, fold);

    const { overview } = setup({ transcripts });

    // Poll 1: transcript read fails/times out (returns null) -> baseline must keep lastAssistantAt=undefined, not null.
    expect(agents(await overview())[0]).toMatchObject({ status: "idle", lastAssistantAt: null, finishedUnseen: false });

    // Poll 2: transcript read succeeds and sees the pre-existing reply -> establishes baseline without false unseen.
    failRead = false;
    expect(agents(await overview())[0]).toMatchObject({
      status: "idle",
      lastAssistantAt: "2026-11-12T10:00:00.000Z",
      finishedUnseen: false,
    });

    // Poll 3: a genuinely new assistant reply arrives -> NOW marks finishedUnseen.
    await appendFile(
      sessionPath,
      line({ type: "message", id: "a2", parentId: "a1", timestamp: "2026-11-12T10:05:00.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-x" } }) + "\n",
    );
    expect(agents(await overview())[0]).toMatchObject({
      status: "idle",
      lastAssistantAt: "2026-11-12T10:05:00.000Z",
      finishedUnseen: true,
    });
  });

  it("does not emit a fake green dot when an adapter is enabled after idle panes were already observed", async () => {
    const sessionPath = await writeSession("unseen-adapter-enable.jsonl", [
      header,
      { type: "message", id: "a1", parentId: null, timestamp: "2026-11-12T10:00:00.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-x" } },
    ]);
    seed([pane("p1")], [agent("p1", { ...sessionOf(sessionPath), agent_status: "idle" })]);
    let piEnabled = false;
    const { overview } = setup({
      readSettings: async () => ({ piEnabled, enabled: () => piEnabled }),
    });

    // Poll 1: adapter disabled -> transcript not read.
    expect(agents(await overview())[0]).toMatchObject({ status: "idle", lastAssistantAt: null, finishedUnseen: false });

    // Poll 2: user enables adapter -> transcript read succeeds for the first time; must NOT falsely mark unseen.
    piEnabled = true;
    expect(agents(await overview())[0]).toMatchObject({
      status: "idle",
      lastAssistantAt: "2026-11-12T10:00:00.000Z",
      finishedUnseen: false,
    });
  });

  it("preserves unseen entries and disk state when one backend transiently times out on agent.list while cached health is green", async () => {
    const sessionPath = await writeSession("unseen-partial-outage.jsonl", [header]);
    const stateFile = join(dir, "finished-unseen.json");
    let clock = Date.parse("2026-11-12T12:00:00.000Z");
    const store = new FinishedUnseenStore({ filePath: stateFile, now: () => clock });

    let hcStatus: "working" | "idle" = "working";
    let hcAgentListError: Error | null = null;
    let hcGone = false;

    const makeHcClient = (): PaneBackendClient => ({
      ping: async () => ({ type: "pong", version: "0.9.3", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      request: mockBackendRequest(async (method) => {
        if (method === "workspace.list") {
          return { type: "workspace_list", workspaces: [{ workspace_id: "hc:w1", number: 1, label: "hc-ws", focused: true, agent_status: hcStatus }] };
        }
        if (method === "tab.list") {
          return { type: "tab_list", tabs: [{ tab_id: "hc:tab1", workspace_id: "hc:w1", number: 1, label: "one", focused: true, agent_status: hcStatus }] };
        }
        if (method === "pane.list") {
          return {
            type: "pane_list",
            panes: hcGone ? [] : [pane("hc:p1", { terminal_id: "hc:t1", workspace_id: "hc:w1", tab_id: "hc:tab1", agent_status: hcStatus })],
          };
        }
        if (method === "agent.list") {
          if (hcAgentListError) throw hcAgentListError;
          return {
            type: "agent_list",
            agents: hcGone
              ? []
              : [agent("hc:p1", { terminal_id: "hc:t1", workspace_id: "hc:w1", tab_id: "hc:tab1", ...sessionOf(sessionPath), agent_status: hcStatus })],
          };
        }
        throw new Error(`unexpected hc method ${method}`);
      }),
    });

    const makeTmuxClient = (): PaneBackendClient => ({
      ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      request: mockBackendRequest(async (method) => {
        if (method === "workspace.list") {
          return { type: "workspace_list", workspaces: [{ workspace_id: "tmux:ws:1", number: 1, label: "tmux-ws", focused: false, agent_status: "idle" }] };
        }
        if (method === "tab.list") {
          return { type: "tab_list", tabs: [{ tab_id: "tmux:tab:1", workspace_id: "tmux:ws:1", number: 1, label: "t1", focused: false, agent_status: "idle" }] };
        }
        if (method === "pane.list") {
          return { type: "pane_list", panes: [pane("tmux:%1", { terminal_id: "tmux:%1", workspace_id: "tmux:ws:1", tab_id: "tmux:tab:1", agent_status: "idle" })] };
        }
        if (method === "agent.list") {
          return { type: "agent_list", agents: [agent("tmux:%1", { terminal_id: "tmux:%1", workspace_id: "tmux:ws:1", tab_id: "tmux:tab:1", agent_status: "idle" })] };
        }
        throw new Error(`unexpected tmux method ${method}`);
      }),
    });

    const handlers = new Map<string, Handler>();
    const stop = registerManagementRpcs(
      { handle: ((contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler); }) as never },
      {
        readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
        herdrCoreClient: makeHcClient(),
        tmuxClient: makeTmuxClient(),
        harnesses: [piAdapter],
        sessionRoots: () => [dir],
        companionStatus: async () => ({ state: "current", path: "/fake/ext/paseo-mux-pi-input.ts" }),
        finishedUnseen: store,
        healthCacheTtlMs: 60_000,
        now: () => clock,
      },
    );
    stops.push(stop);

    const runOverview = async () => muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo: noChats }));
    const allAgents = (res: Awaited<ReturnType<typeof runOverview>>) =>
      res.workspaces.flatMap((ws) => ws.tabs.flatMap((tab) => tab.agents));

    // Poll 1 (working) -> Poll 2 (idle): hc:t1 is marked finishedUnseen and persisted to disk.
    await runOverview();
    hcStatus = "idle";
    const afterDone = allAgents(await runOverview());
    expect(afterDone.find((a) => a.terminalId === "hc:t1")).toMatchObject({ finishedUnseen: true });
    await store.flush();
    expect(JSON.parse(await readFile(stateFile, "utf8")).entries).toHaveLength(1);

    // Poll 3: herdr-core transiently times out on agent.list while cached health still reports herdr-core available.
    clock += 1_000;
    hcAgentListError = new Error("herdr-core agent.list timed out");
    const duringOutage = await runOverview();
    expect(duringOutage.connection.status).toBe("connected");
    expect(duringOutage.backends?.herdrCore?.available).toBe(true);
    await store.flush();
    // Unseen entry and persisted disk file MUST NOT be wiped!
    expect(store.isUnseen("hc:t1", { kind: "path", value: sessionPath })).toBe(true);
    expect(JSON.parse(await readFile(stateFile, "utf8")).entries).toHaveLength(1);

    // Poll 4: herdr-core recovers with hc:t1 still idle -> finishedUnseen is preserved!
    hcAgentListError = null;
    const afterRecovery = allAgents(await runOverview());
    expect(afterRecovery.find((a) => a.terminalId === "hc:t1")).toMatchObject({ finishedUnseen: true });

    // Poll 5: herdr-core succeeds and confirms hc:t1 is genuinely gone -> NOW it is pruned.
    hcGone = true;
    await runOverview();
    await store.flush();
    expect(store.isUnseen("hc:t1", { kind: "path", value: sessionPath })).toBe(false);
    expect(JSON.parse(await readFile(stateFile, "utf8")).entries).toHaveLength(0);
  });

  it("preserves unseen entries in sampleStates background polling when one backend transiently fails agent.list", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const sessionPath = await writeSession("unseen-poll-outage.jsonl", [header]);
      const store = new FinishedUnseenStore();
      store.markTurnCompleted("hc:t1", { kind: "path", value: sessionPath });

      let hcFailAgentList = false;
      const hcClient: PaneBackendClient = {
        ping: async () => ({ type: "pong", version: "0.9.3", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        request: mockBackendRequest(async (method) => {
          if (method === "workspace.list") return { type: "workspace_list", workspaces: [{ workspace_id: "hc:w1", number: 1, label: "hc", focused: true, agent_status: "idle" }] };
          if (method === "tab.list") return { type: "tab_list", tabs: [{ tab_id: "hc:tab1", workspace_id: "hc:w1", number: 1, label: "t1", focused: true, agent_status: "idle" }] };
          if (method === "pane.list") return { type: "pane_list", panes: [pane("hc:p1", { terminal_id: "hc:t1", workspace_id: "hc:w1", tab_id: "hc:tab1" })] };
          if (method === "agent.list") {
            if (hcFailAgentList) throw new Error("transient timeout");
            return { type: "agent_list", agents: [agent("hc:p1", { terminal_id: "hc:t1", workspace_id: "hc:w1", tab_id: "hc:tab1", ...sessionOf(sessionPath), agent_status: "idle" })] };
          }
          throw new Error(`unexpected ${method}`);
        }),
      };
      const tmuxClient: PaneBackendClient = {
        ping: async () => ({ type: "pong", version: "3.4", protocol: 1 }),
        integrationList: async () => ({ type: "integration_list", integrations: [] }),
        subscribe: () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        request: mockBackendRequest(async (method) => {
          if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
          if (method === "tab.list") return { type: "tab_list", tabs: [] };
          if (method === "pane.list") return { type: "pane_list", panes: [] };
          if (method === "agent.list") return { type: "agent_list", agents: [] };
          throw new Error(`unexpected ${method}`);
        }),
      };

      const handlers = new Map<string, Handler>();
      const stop = registerManagementRpcs(
        { handle: ((contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler); }) as never },
        {
          readSettings: async () => ({ piEnabled: true, backendMode: "auto" }),
          herdrCoreClient: hcClient,
          tmuxClient,
          harnesses: [piAdapter],
          sessionRoots: () => [dir],
          companionStatus: async () => ({ state: "current", path: "/fake/ext/paseo-mux-pi-input.ts" }),
          finishedUnseen: store,
          statePollMs: 5_000,
          healthCacheTtlMs: 60_000,
        },
      );
      stops.push(stop);

      // Initial overview starts statePoll loop and warms health cache (both backends available).
      await handlers.get("mux.overview")!({}, { paseo: noChats });
      expect(store.isUnseen("hc:t1", { kind: "path", value: sessionPath })).toBe(true);

      // Next background sampleStates tick: herdr-core agent.list fails while tmux returns [] -> hc:t1 MUST survive.
      hcFailAgentList = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(store.isUnseen("hc:t1", { kind: "path", value: sessionPath })).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
