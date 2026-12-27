import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import type { DiscoveredSubagent, ParentSubagentSpawn, SubagentTurnState } from "../server/harness/subagent-types.js";
import type { TranscriptReader, TranscriptSnapshot } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { ChildRowBudget, selectEndedChildRows } from "../server/subsessions-bounds.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FAKE_HARNESS_ID, makeFakeAdapter } from "./fake-harness.js";

const MiB = 1024 * 1024;

const prompt = (id: string, text = "Do the task"): ProviderTimelineItem => ({ type: "user_message", id, text });
const reply = (id: string, text = id): ProviderTimelineItem => ({ type: "assistant_message", id, text });
const thought = (id: string): ProviderTimelineItem => ({ type: "reasoning", id, text: "thinking" });
const failure = (id: string): ProviderTimelineItem => ({ type: "error", id, message: "API error" });
const tool = (id: string, status: "running" | "completed" = "completed"): ProviderTimelineItem => ({
  type: "tool_call", id, callId: id, name: "Read", status, error: null, detail: { type: "read", filePath: `/work/${id}` },
});
const spawnRow = (id: string): ProviderTimelineItem => ({
  type: "tool_call", id, callId: id, name: "Agent", status: "completed", error: null, detail: { type: "sub_agent", log: "" },
});

function select(items: ProviderTimelineItem[], maxItems = 200, maxBytes = 2 * MiB) {
  const { rows, withheld } = selectEndedChildRows(items.map((item) => ({ item })), "c", maxItems, maxBytes);
  const notice = rows.find((row) => row.item.id === "c:truncated")?.item;
  return {
    ids: rows.map((row) => row.item.id),
    rows,
    withheld,
    message: notice?.type === "notification" ? notice.message : null,
  };
}

describe("rows replayed for an ended sub-agent", () => {
  it("keeps the task prompt and the final reply, with a notice at the gap that counts what is left out", () => {
    const result = select([
      prompt("p"), thought("t1"), reply("progress"), tool("a"), tool("b"), thought("t2"), reply("answer"),
    ]);
    expect(result.ids).toEqual(["p", "c:truncated", "answer"]);
    expect(result.message).toBe("Omitted 5 entries: this sub-agent has ended, so only its start and outcome are shown.");
    expect(result.withheld).toEqual(["t1", "progress", "a", "b", "t2"]);
  });

  it("says nothing when nothing is left out", () => {
    const result = select([prompt("p"), reply("answer")]);
    expect(result.ids).toEqual(["p", "answer"]);
    expect(result.message).toBeNull();
    expect(select([]).ids).toEqual([]);
  });

  it("keeps a reply written in several parts, and what follows it last", () => {
    const todo: ProviderTimelineItem = { type: "todo", id: "todo", items: [] };
    const parts = select([prompt("p"), tool("a"), reply("part1"), todo, thought("t"), reply("part2"), tool("after"), tool("last")]);
    expect(parts.ids).toEqual(["p", "c:truncated", "part1", "part2", "last"]);
    expect(parts.message).toContain("Omitted 4 entries");
  });

  it("keeps why a failed turn ended, and what a turn without any reply did last", () => {
    expect(select([prompt("p"), tool("a"), reply("progress"), tool("b"), failure("why"), tool("last")]).ids)
      .toEqual(["p", "c:truncated", "progress", "why", "last"]);
    expect(select([prompt("p"), tool("a"), tool("b"), tool("c")]).ids).toEqual(["p", "c:truncated", "c"]);
    // An error an earlier reply already got past is not the outcome.
    expect(select([prompt("p"), failure("old"), tool("a"), reply("answer")]).ids).toEqual(["p", "c:truncated", "answer"]);
  });

  it("keeps a later prompt that no reply answered, so the earlier reply does not read as its answer", () => {
    const result = select([prompt("p"), tool("a"), reply("first"), prompt("again"), tool("b"), failure("why")]);
    expect(result.ids).toEqual(["p", "c:truncated", "first", "again", "why"]);
  });

  it("keeps every row that can link a nested sub-agent", () => {
    const result = select([prompt("p"), tool("a"), spawnRow("nested"), tool("b"), reply("answer")]);
    expect(result.ids).toEqual(["p", "c:truncated", "nested", "answer"]);
  });

  it("still applies the item and byte caps, and never drops the reply for them", () => {
    const items = [prompt("p"), tool("a"), reply("answer"), tool("after"), tool("last")];
    const one = select(items, 1);
    expect(one.ids).toEqual(["c:truncated", "answer"]);
    expect(one.message).toContain("Omitted 4 entries");

    const huge = select([prompt("p"), tool("a"), reply("answer", "x".repeat(4000)), failure("why")], 200, 2048);
    expect(huge.ids).toEqual(["p", "c:truncated", "answer"]);
    expect(huge.message).toBe(
      "Omitted 2 entries: this sub-agent has ended, so only its start and outcome are shown. The item or size limit cut these further.",
    );
    const bytes = huge.rows.filter((row) => row.item.id !== "c:truncated")
      .reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row.item), "utf8"), 0);
    expect(bytes).toBeLessThanOrEqual(2048);
  });

  it("leaves a resumed child its whole live allowance and never sends the left-out rows late", () => {
    const budget = new ChildRowBudget("c", 5, 2 * MiB);
    budget.seed([prompt("p"), tool("a", "running"), tool("b"), tool("c"), tool("d"), tool("e"), reply("answer")]
      .map((item) => ({ item })), true);
    const live = budget.admit([tool("a"), prompt("p2"), tool("f"), reply("answer2")].map((item) => ({ item })));
    expect(live.map((row) => row.item.id)).toEqual(["p2", "f", "answer2"]);
  });
});

const config: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };

const agent: AgentInfo = {
  terminal_id: "term-1", name: "fake-demo", agent: FAKE_HARNESS_ID, title: "Fake Demo", terminal_title: null,
  terminal_title_stripped: null, display_agent: "fake", agent_status: "idle", screen_detection_skipped: false,
  state_labels: {}, tokens: {},
  agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
  workspace_id: "w1", tab_id: "t1", pane_id: "pane-1", focused: true, launch_pending: false, interactive_ready: true,
  state_change_seq: 0, completion_seq: null, cwd: "/work", foreground_cwd: "/work", revision: 0,
};

function snapshot(items: ProviderTimelineItem[], overrides: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot {
  return {
    items, timestamps: {}, chainIds: items.map((item) => item.id), chainHead: items.at(-1)?.id ?? null,
    turnState: "idle", lastTurnEnd: "completed", extendsPrevious: () => true, ...overrides,
  };
}
const running = (items: ProviderTimelineItem[]) => snapshot(items, { turnState: "working", lastTurnEnd: undefined });

const work = (id: string) => [prompt(`${id}:p`), tool(`${id}:a`), tool(`${id}:b`), reply(`${id}:answer`)];

describe("replaying and following ended sub-agents", () => {
  let dir: string;
  let session: MuxHarnessSession | null = null;
  const children = new Map<string, TranscriptSnapshot>();
  let events: ProviderEvent[] = [];
  let writes = 0;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mux-ended-"));
    children.clear();
    events = [];
  });
  afterEach(async () => {
    session?.close();
    session = null;
    await rm(dir, { recursive: true, force: true });
  });

  /** A child is followed only when its file changes, so each version is written to a real file. */
  async function write(id: string, snap: TranscriptSnapshot): Promise<void> {
    children.set(join(dir, id), snap);
    await writeFile(join(dir, id), "x".repeat(++writes));
  }

  const spawnOf = (id: string): ParentSubagentSpawn => ({ toolCallId: id, timelineItemId: `parent:${id}`, parentOutcome: null });
  const parentOf = (ids: string[]) =>
    snapshot([prompt("parent:p"), ...ids.map((id) => spawnRow(`parent:${id}`))], { subagentSpawns: ids.map(spawnOf) });

  async function open(ids: string[], options: { dead?: boolean; maxItems?: number; nested?: Record<string, string> } = {}) {
    const parent = parentOf(ids);
    const reader = (path: () => TranscriptSnapshot): TranscriptReader =>
      ({ snapshot: async () => path(), subscribe: () => () => {}, close() {} });
    const discovered = (id: string, itemId: string, parentId: string | null): DiscoveredSubagent => ({
      canonicalId: id, parentCanonicalId: parentId, toolCallId: id, parentTimelineItemId: itemId,
      locator: { path: join(dir, id), nativeSessionKey: id },
    });
    const adapter = {
      ...makeFakeAdapter(),
      openTranscript: () => reader(() => parent),
      subagents: {
        supportsNesting: Boolean(options.nested),
        discover: async (ctx: { parentCanonicalId: string | null; parentSnapshot: TranscriptSnapshot }) => {
          if (ctx.parentCanonicalId === null) {
            return (ctx.parentSnapshot.subagentSpawns ?? []).map((s) => discovered(s.toolCallId, s.timelineItemId, null));
          }
          const nested = options.nested?.[ctx.parentCanonicalId];
          return nested ? [discovered(nested, `${ctx.parentCanonicalId}:spawn`, ctx.parentCanonicalId)] : [];
        },
        openSubagentTranscript: (locator: { path: string }) => reader(() => children.get(locator.path)!),
        childTurnState: ({ childSnapshot }: { childSnapshot: TranscriptSnapshot }): SubagentTurnState =>
          childSnapshot.lastTurnEnd === "completed" ? "completed" : "running",
      },
    };
    session = new MuxHarnessSession("main", bindingOf(agent, adapter), {
      adapter,
      subsessionMaxItems: options.maxItems,
      listAgents: async () => (options.dead ? [] : [agent]),
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "pane-1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    await session.open(config, "replay");
    return session;
  }

  const items = (sessionId: string) =>
    events.flatMap((event) => (event.type === "timeline.item" && event.sessionId === sessionId ? [event.item] : []));
  const ids = (sessionId: string) => items(sessionId).map((item) => item.id);
  const completedTurn = (turnId: string) =>
    events.some((e) => e.type === "session.turn" && e.turnId === turnId && e.state === "completed");

  async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("waitFor timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("trims a finished child and leaves a running one as it was", async () => {
    await write("done", snapshot(work("done")));
    await write("busy", running(work("busy")));
    await open(["done", "busy"]);
    expect(ids("done")).toEqual(["done:p", "done:truncated", "done:answer"]);
    expect(ids("busy")).toEqual(work("busy").map((item) => item.id));
  });

  it("keeps the steps of a child that only its dead parent cut off", async () => {
    await write("done", snapshot(work("done")));
    await write("cut", running(work("cut")));
    await open(["done", "cut"], { dead: true });
    expect(ids("done")).toEqual(["done:p", "done:truncated", "done:answer"]);
    expect(ids("cut")).toEqual(work("cut").map((item) => item.id));
    expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "cut", state: "canceled" }));
  });

  it("follows a trimmed child that resumes without re-sending its old rows or capping it", async () => {
    const first = [prompt("p"), tool("a", "running"), tool("b"), tool("c"), tool("d"), reply("answer")];
    await write("kid", snapshot(first));
    const current = await open(["kid"], { maxItems: 6 });
    expect(ids("kid")).toEqual(["p", "kid:truncated", "answer"]);
    const replayed = events.length;

    // The same rows again (one of the left-out ones now settled), plus a second turn.
    await write("kid", snapshot([first[0]!, tool("a"), ...first.slice(2), prompt("p2"), tool("e"), reply("answer2")]));
    current.subsessions.onParentSnapshot(current.state.locator, parentOf(["kid"]));
    await waitFor(() => completedTurn("kid:turn:2"));
    expect(events.slice(replayed).flatMap((e) => (e.type === "timeline.item" ? [e.item.id] : []))).toEqual(["p2", "e", "answer2"]);
  });

  it("trims a child that had already finished when live discovery first read it", async () => {
    const current = await open([]);
    await write("late", snapshot(work("late")));
    await write("live", running(work("live")));
    current.subsessions.onParentSnapshot(current.state.locator, parentOf(["late", "live"]));
    await waitFor(() => events.filter((e) => e.type === "session.ready" && e.sessionId !== "main").length === 2);
    expect(ids("late")).toEqual(["late:p", "late:truncated", "late:answer"]);
    expect(ids("live")).toEqual(work("live").map((item) => item.id));
  });

  it("keeps the link from a finished child to its nested sub-agent", async () => {
    await write("outer", snapshot([prompt("p"), tool("a"), spawnRow("outer:spawn"), tool("b"), reply("answer")], {
      subagentSpawns: [{ toolCallId: "inner", timelineItemId: "outer:spawn", parentOutcome: "completed" }],
    }));
    await write("inner", snapshot(work("inner")));
    await open(["outer"], { nested: { outer: "inner" } });
    expect(ids("outer")).toEqual(["p", "outer:truncated", "outer:spawn", "answer"]);
    expect(items("outer")[2]).toMatchObject({ detail: { type: "sub_agent", childSessionId: "inner" } });
    expect(events).toContainEqual(expect.objectContaining({ type: "session.opened", sessionId: "inner", parentSessionId: "outer" }));
  });
});
