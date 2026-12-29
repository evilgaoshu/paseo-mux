import { appendFile, mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import type { TranscriptReader } from "../server/harness/types.js";
import { cleanUpClaudeEnvs, j, makeTempClaudeEnv, openLiveClaudeSession, waitFor } from "./claude-live-subagent-harness.js";

const support = claudeAdapter.subagents!;

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUpClaudeEnvs();
});

type Env = Awaited<ReturnType<typeof makeTempClaudeEnv>>;
type Child = { meta: Record<string, unknown>; lines: string[]; metaAt?: number };

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const user = (uuid: string, parentUuid: string | null, text: string, second = 0, extra: Record<string, unknown> = {}) =>
  j({ type: "user", uuid, parentUuid, timestamp: at(second), message: { role: "user", content: text }, ...extra });
const assistant = (uuid: string, parentUuid: string, content: unknown[], stop: string | null = "tool_use", second = 0) =>
  j({ type: "assistant", uuid, parentUuid, timestamp: at(second), message: { id: uuid, role: "assistant", stop_reason: stop, content } });
const say = (text: string) => ({ type: "text", text });
const call = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });
const result = (uuid: string, parentUuid: string, toolId: string, toolUseResult?: Record<string, unknown>, isError = false, second = 0) =>
  j({
    type: "user", uuid, parentUuid, timestamp: at(second), ...(toolUseResult ? { toolUseResult } : {}),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "ok", ...(isError ? { is_error: true } : {}) }] },
  });
const notification = (uuid: string, parentUuid: string, agentId: string, toolId: string, status: string, second: number) =>
  user(uuid, parentUuid, `<task-notification><task-id>${agentId}</task-id><tool-use-id>${toolId}</tool-use-id><status>${status}</status></task-notification>`, second, { origin: { kind: "task-notification" } });

/** The line `SendMessage` leaves in a resumed agent's transcript. */
const resumed = (uuid: string, parentUuid: string, second: number) =>
  user(uuid, parentUuid, "follow up", second, { isMeta: true, origin: { kind: "coordinator" } });

const finished = (text = "done"): string[] => [user("c0", null, "task"), assistant("c1", "c0", [say(text)], "end_turn")];
const running = (): string[] => [user("c0", null, "task")];

/** Parent lines that launch background agents `k<i>` through tool calls `t<i>`. */
function launches(ids: number[], parentUuid = "u1"): { lines: string[]; last: string } {
  const lines: string[] = [];
  let last = parentUuid;
  for (const i of ids) {
    lines.push(assistant(`a${i}`, last, [call(`t${i}`, "Agent", { description: `Worker ${i}`, run_in_background: true })]));
    lines.push(result(`r${i}`, `a${i}`, `t${i}`, { isAsync: true, status: "async_launched", agentId: `k${i}` }));
    last = `r${i}`;
  }
  return { lines, last };
}

const childPath = (env: Env, agentId: string) => join(env.subagentsDir, `agent-${agentId}.jsonl`);
async function writeChild(env: Env, agentId: string, child: Child): Promise<void> {
  const metaPath = join(env.subagentsDir, `agent-${agentId}.meta.json`);
  await writeFile(childPath(env, agentId), "");
  await appendChild(env, agentId, ...child.lines);
  await writeFile(metaPath, j(child.meta));
  if (child.metaAt !== undefined) await utimes(metaPath, new Date(at(child.metaAt)), new Date(at(child.metaAt)));
}
async function setUp(sessionId: string, parent: string[], children: Record<string, Child>): Promise<Env> {
  const env = await makeTempClaudeEnv(sessionId);
  await mkdir(env.subagentsDir, { recursive: true });
  await writeFile(env.sessionPath, `${parent.join("\n")}\n`);
  for (const [agentId, child] of Object.entries(children)) await writeChild(env, agentId, child);
  return env;
}
const append = (path: string, ...lines: string[]) => appendFile(path, `${lines.join("\n")}\n`);
/** Claude marks every line of a sub-agent transcript as a sidechain line. */
const appendChild = (env: Env, agentId: string, ...lines: string[]) =>
  append(childPath(env, agentId), ...lines.map((line) => j({ ...JSON.parse(line), isSidechain: true })));
const settle = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

const opened = (events: ProviderEvent[]) => events.flatMap((e) => (e.type === "session.opened" && e.parentSessionId ? [e.sessionId] : []));
const turns = (events: ProviderEvent[], sessionId: string) =>
  events.flatMap((e) => (e.type === "session.turn" && e.sessionId === sessionId ? [`${e.turnId.split(":").at(-1)}:${e.state}`] : []));
const items = (events: ProviderEvent[], sessionId: string) => events.flatMap((e) => (e.type === "timeline.item" && e.sessionId === sessionId ? [e.item] : []));
const texts = (events: ProviderEvent[], sessionId: string) => items(events, sessionId).flatMap((i) => (i.type === "assistant_message" ? [i.text] : []));

/** Hold the result of the next `discover` call that `match` accepts until released. */
function holdDiscovery(match: (parentCanonicalId: string | null, found: number) => boolean) {
  const original = support.discover.bind(support);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = { armed: false, entered: false, release };
  vi.spyOn(support, "discover").mockImplementation(async (ctx) => {
    const found = await original(ctx);
    if (state.armed && !state.entered && match(ctx.parentCanonicalId, found.length)) {
      state.entered = true;
      await gate;
    }
    return found;
  });
  return state;
}

/** Run `before` ahead of every child transcript read; it can wait or throw. Optional `after` runs once a read completes. */
function interceptReads(
  before: (path: string, readerNumber: number) => Promise<void>,
  after?: (path: string, readerNumber: number) => void,
): void {
  const original = support.openSubagentTranscript.bind(support);
  let readers = 0;
  vi.spyOn(support, "openSubagentTranscript").mockImplementation((locator, options): TranscriptReader => {
    const reader = original(locator, options);
    const readerNumber = ++readers;
    return {
      ...reader,
      snapshot: async (signal) => {
        await before(locator.path, readerNumber);
        const snap = await reader.snapshot(signal);
        after?.(locator.path, readerNumber);
        return snap;
      },
    };
  });
}
const closeChild = (session: { subsessions: unknown }, id: string) =>
  (session.subsessions as { live: { handleExternalClose(id: string): boolean } }).live.handleExternalClose(id);

describe("Claude live sub-agents across conversations", () => {
  it.each(["root", "nested"])("drops %s discovery results that arrive after the parent switched conversations", async (level) => {
    const env = await setUp(`sess-life-rebind-${level}`, [user("u1", null, "go"), ...launches([1, 2]).lines], {
      k1: { meta: { toolUseId: "t1", requestShape: "background" }, lines: [...running(), assistant("c1", "c0", [call("g1", "Agent")])] },
    });
    const hold = holdDiscovery((parent, found) => (level === "root" ? parent === null && found === 2 : parent === "t1" && found > 0));
    const { session, events } = await openLiveClaudeSession({ sessionId: `sess-life-rebind-${level}`, cwd: env.cwd, configDir: env.configDir });
    try {
      hold.armed = true;
      if (level === "root") await writeChild(env, "k2", { meta: { toolUseId: "t2" }, lines: running() });
      else await writeChild(env, "kg", { meta: { toolUseId: "g1", parentAgentId: "k1" }, lines: running() });
      await waitFor(() => hold.entered);
      session.subsessions.onParentRebind();
      await waitFor(() => events.some((e) => e.type === "session.closed" && e.sessionId === "t1"));
      hold.release();
      await settle();
      expect(opened(events)).toEqual(["t1"]);
    } finally { session.close(); }
  });

  it("never opens a nested child under a parent that closed while it was being discovered", async () => {
    const env = await setUp("sess-life-orphan", [user("u1", null, "go"), ...launches([1]).lines], {
      k1: { meta: { toolUseId: "t1", requestShape: "background" }, lines: [...running(), assistant("c1", "c0", [call("g1", "Agent")])] },
    });
    const hold = holdDiscovery((parent, found) => parent === "t1" && found > 0);
    const { session, events } = await openLiveClaudeSession({ sessionId: "sess-life-orphan", cwd: env.cwd, configDir: env.configDir });
    try {
      hold.armed = true;
      await writeChild(env, "kg", { meta: { toolUseId: "g1", parentAgentId: "k1" }, lines: running() });
      await waitFor(() => hold.entered);
      closeChild(session, "t1");
      hold.release();
      await settle();
      // Paseo answers an open that names a closed parent by dropping the whole provider connection.
      expect(opened(events)).toEqual(["t1"]);
    } finally { session.close(); }
  });

  it("closes the old child before reopening it when a switch lands on the same conversation", async () => {
    const env = await setUp("sess-life-same", [user("u1", null, "go"), ...launches([1]).lines], {
      k1: { meta: { toolUseId: "t1", requestShape: "background" }, lines: running() },
    });
    let readers = 0;
    let switchedAt = Number.POSITIVE_INFINITY;
    interceptReads(async (_path, reader) => {
      readers = Math.max(readers, reader);
      // The old child's final flush is still waiting when the new conversation finds the same child.
      if (reader <= switchedAt && switchedAt !== Number.POSITIVE_INFINITY) await settle(400);
    });
    const { session, events, pushParentUpdate } = await openLiveClaudeSession({ sessionId: "sess-life-same", cwd: env.cwd, configDir: env.configDir });
    try {
      await settle();
      events.length = 0;
      switchedAt = readers;
      session.subsessions.onParentRebind();
      await pushParentUpdate();
      await waitFor(() => opened(events).length === 1);
      await settle(400);
      const kinds = events.flatMap((e) => ((e.type === "session.opened" || e.type === "session.closed") && e.sessionId === "t1" ? [e.type] : []));
      expect(kinds).toEqual(["session.closed", "session.opened"]);
    } finally { session.close(); }
  });

  it("opens a child once, and catches up with it, when history is held back on bind", async () => {
    const env = await setUp("sess-life-bind", [user("u1", null, "go"), ...launches([1]).lines], {
      k1: { meta: { toolUseId: "t1", requestShape: "background" }, lines: running() },
    });
    const openSubagent = support.openSubagentTranscript.bind(support);
    vi.spyOn(support, "openSubagentTranscript").mockImplementation((locator, options) => openSubagent(locator, { ...options, pollMs: 60_000 }));
    const { session, events, pushParentUpdate } = await openLiveClaudeSession({
      sessionId: "sess-life-bind", cwd: env.cwd, configDir: env.configDir, history: "replay-live", bindHistoryDelayMs: 300,
    });
    try {
      await pushParentUpdate();
      await appendChild(env, "k1", assistant("c1", "c0", [say("finished while held")], "end_turn"));
      // Proves catch-up came from `adoptReplayed` (not the reader's 60 s fallback poll), without a tight wall-clock cap.
      await waitFor(() => turns(events, "t1").includes("1:completed"));
      await settle();
      expect(opened(events)).toEqual(["t1"]);
      expect(turns(events, "t1")).toEqual(["1:started", "1:completed"]);
      expect(texts(events, "t1")).toEqual(["finished while held"]);
    } finally { session.close(); }
  });

  it("keeps a child closed once it was closed on its own", async () => {
    const env = await setUp("sess-life-closed", [user("u1", null, "go"), ...launches([1, 2]).lines], {
      k1: { meta: { toolUseId: "t1" }, lines: running() },
      k2: { meta: { toolUseId: "t2" }, lines: running() },
    });
    const { session, events } = await openLiveClaudeSession({ sessionId: "sess-life-closed", cwd: env.cwd, configDir: env.configDir });
    try {
      closeChild(session, "t1");
      await appendChild(env, "k2", assistant("c1", "c0", [say("still going")], null));
      await waitFor(() => texts(events, "t2").length === 1);
      await settle();
      expect(opened(events)).toEqual(["t1", "t2"]);
    } finally { session.close(); }
  });
});

describe("Claude live sub-agent turns", () => {
  it.each(["completed", "failed"])("shows a resume after a %s turn as one turn, ended by the resumed run's own notification", async (earlier) => {
    const { lines, last } = launches([1]);
    const env = await setUp(`sess-life-resume-${earlier}`, [
      user("u1", null, "go"), ...lines, notification("n1", last, "k1", "t1", earlier, 10), assistant("a9", "n1", [call("sm", "SendMessage", { to: "k1" })], "tool_use", 20),
    ], { k1: { meta: { toolUseId: "t1", requestShape: "background", finished: true }, lines: finished(), metaAt: 10 } });
    const { session, events, pushParentUpdate } = await openLiveClaudeSession({ sessionId: `sess-life-resume-${earlier}`, cwd: env.cwd, configDir: env.configDir });
    try {
      await appendChild(env, "k1", resumed("c2", "c1", 21));
      let head = "c2";
      for (let i = 0; i < 3; i++) {
        await appendChild(env, "k1", assistant(`s${i}`, head, [say(`step ${i}`)], null, 22 + 2 * i));
        await waitFor(() => texts(events, "t1").includes(`step ${i}`));
        await appendChild(env, "k1", assistant(`b${i}`, `s${i}`, [call(`x${i}`, "Bash", { command: "true" })], "tool_use", 23 + 2 * i), result(`o${i}`, `b${i}`, `x${i}`, undefined, false, 23 + 2 * i));
        await settle(80);
        head = `o${i}`;
      }
      expect(turns(events, "t1")).toEqual([`1:${earlier}`, "2:started"]);

      // `SubagentHandback` leaves no `end_turn`, and the notification names the `SendMessage` call, not the original `Agent` one.
      await appendChild(env, "k1", assistant("h", head, [call("hb", "SubagentHandback", { message: "second report" })], "tool_use", 30), result("hr", "h", "hb", undefined, false, 30));
      await append(env.sessionPath, result("smr", "a9", "sm", undefined, false, 21), notification("n2", "smr", "k1", "sm", "completed", 31));
      await waitFor(() => texts(events, "t1").includes("second report"));
      await pushParentUpdate();
      await waitFor(() => turns(events, "t1").includes("2:completed"));
      expect(turns(events, "t1")).toEqual([`1:${earlier}`, "2:started", "2:completed"]);
    } finally { session.close(); }
  });

  it("shows a resumed run that is first seen when it is already over", async () => {
    const { lines, last } = launches([1]);
    const env = await setUp("sess-life-fast", [user("u1", null, "go"), ...lines, notification("n1", last, "k1", "t1", "failed", 10), assistant("a9", "n1", [call("sm", "SendMessage")], "tool_use", 20)], {
      k1: { meta: { toolUseId: "t1", requestShape: "background" }, lines: finished() },
    });
    const { session, events } = await openLiveClaudeSession({ sessionId: "sess-life-fast", cwd: env.cwd, configDir: env.configDir });
    try {
      await appendChild(env, "k1", resumed("c2", "c1", 21), assistant("c3", "c2", [say("worked this time")], "end_turn", 22));
      await waitFor(() => turns(events, "t1").includes("2:completed"));
      expect(turns(events, "t1")).toEqual(["1:failed", "2:started", "2:completed"]);
    } finally { session.close(); }
  });

  it("does not take trailing lines of a finished turn for a new one", async () => {
    const env = await setUp("sess-life-tail", [user("u1", null, "go"), ...launches([1, 2]).lines], {
      k1: { meta: { toolUseId: "t1", finished: true }, lines: finished() },
      k2: { meta: { toolUseId: "t2" }, lines: running() },
    });
    const { session, events } = await openLiveClaudeSession({ sessionId: "sess-life-tail", cwd: env.cwd, configDir: env.configDir });
    try {
      await appendChild(env, "k1", assistant("c2", "c1", [say("late line")], "end_turn"));
      await waitFor(() => texts(events, "t1").includes("late line"));
      expect(turns(events, "t1")).toEqual(["1:completed"]);
    } finally { session.close(); }
  });

  it("does not cancel a foreground agent that moved to the background when the parent stops", async () => {
    const launch = assistant("a1", "u1", [call("t1", "Agent", { description: "Started in the foreground" })]);
    const env = await setUp("sess-life-moved", [user("u1", null, "go"), launch], {
      k1: { meta: { toolUseId: "t1", requestShape: "foreground" }, lines: running() },
    });
    const { session, events, pushParentUpdate } = await openLiveClaudeSession({ sessionId: "sess-life-moved", cwd: env.cwd, configDir: env.configDir });
    try {
      await append(env.sessionPath, result("r1", "a1", "t1", { isAsync: true, status: "async_launched", agentId: "k1" }));
      await pushParentUpdate();
      session.subsessions.onParentTurnCanceled();
      await settle();
      // Again after discovery read the metadata, which still says "foreground".
      session.subsessions.onParentTurnCanceled();
      await settle();
      expect(turns(events, "t1")).toEqual(["1:started"]);
    } finally { session.close(); }
  });
});

describe("Claude live sub-agent limits and cost", () => {
  it("counts an updated row once, keeps updating shown rows and always shows the final reply", async () => {
    const env = await setUp("sess-life-items", [user("u1", null, "go"), ...launches([1]).lines], {
      k1: { meta: { toolUseId: "t1", requestShape: "background" }, lines: running() },
    });
    const { session, events } = await openLiveClaudeSession({ sessionId: "sess-life-items", cwd: env.cwd, configDir: env.configDir, subsessionMaxItems: 5 });
    try {
      const toolStates = () => new Map(items(events, "t1").flatMap((i) => (i.type === "tool_call" ? [[i.callId, i.status] as const] : [])));
      let head = "c0";
      // With the prompt that makes exactly 5 rows; counting each status update as well would stop after the second tool.
      for (let i = 0; i < 4; i++) {
        await appendChild(env, "k1", assistant(`b${i}`, head, [call(`x${i}`, "Bash", { command: "true" })]));
        await waitFor(() => toolStates().get(`x${i}`) === "running");
        head = `b${i}`;
        if (i < 3) {
          await appendChild(env, "k1", result(`o${i}`, `b${i}`, `x${i}`));
          await waitFor(() => toolStates().get(`x${i}`) === "completed");
          head = `o${i}`;
        }
      }
      // Over the cap while a shown tool is still running: the new row is withheld, the status update is not.
      await appendChild(env, "k1", assistant("m1", head, [say("withheld")], null));
      await waitFor(() => items(events, "t1").some((i) => i.type === "notification"));
      await appendChild(env, "k1", result("o3", "m1", "x3"));
      await waitFor(() => toolStates().get("x3") === "completed");
      await appendChild(env, "k1", assistant("m2", "o3", [say("final answer")], "end_turn"));
      await waitFor(() => turns(events, "t1").includes("1:completed"));
      expect(texts(events, "t1")).toEqual(["final answer"]);
      expect(items(events, "t1").filter((i) => i.type === "notification").map((i) => i.id)).toEqual(["t1:truncated:live"]);
      expect(events.findIndex((e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "final answer"))
        .toBeLessThan(events.findIndex((e) => e.type === "session.turn" && e.sessionId === "t1" && e.state === "completed"));
    } finally { session.close(); }
  });

  it("does not read finished children again while another one writes", async () => {
    const ids = [1, 2, 3, 4];
    const children = Object.fromEntries(ids.map((i) => [`k${i}`, { meta: { toolUseId: `t${i}`, finished: i !== 4 }, lines: i === 4 ? running() : finished() }]));
    const env = await setUp("sess-life-cost", [user("u1", null, "go"), ...launches(ids).lines], children);
    const { session, events } = await openLiveClaudeSession({ sessionId: "sess-life-cost", cwd: env.cwd, configDir: env.configDir });
    try {
      await settle();
      const open = vi.spyOn(support, "openSubagentTranscript");
      for (let i = 0; i < 3; i++) {
        await appendChild(env, "k4", assistant(`s${i}`, i ? `s${i - 1}` : "c0", [say(`step ${i}`)], null));
        await waitFor(() => texts(events, "t4").includes(`step ${i}`));
        await settle(100);
      }
      expect(open).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("makes room for a new child by closing the oldest finished one, and never brings omitted ones back", async () => {
    const { lines, last } = launches([1, 2, 3]);
    const done = (i: number): Child => ({ meta: { toolUseId: `t${i}`, finished: true }, lines: finished() });
    const env = await setUp("sess-life-cap", [user("u1", null, "go"), ...lines], { k1: done(1), k2: done(2), k3: done(3) });
    let directoryChangesReported = true;
    const watch = support.watchForNewSubagents!.bind(support);
    vi.spyOn(support, "watchForNewSubagents").mockImplementation((ctx) => watch({ ...ctx, onChange: () => { if (directoryChangesReported) ctx.onChange(); } }));
    const { session, events, pushParentUpdate } = await openLiveClaudeSession({ sessionId: "sess-life-cap", cwd: env.cwd, configDir: env.configDir, subsessionMaxCount: 2 });
    try {
      const closed = () => events.flatMap((e) => (e.type === "session.closed" ? [e.sessionId] : []));
      expect(opened(events)).toEqual(["t2", "t3"]);
      for (const i of [4, 5, 6]) await writeChild(env, `k${i}`, { meta: { toolUseId: `t${i}` }, lines: running() });
      for (const i of [4, 5]) {
        await append(env.sessionPath, ...launches([i], i === 4 ? last : "r4").lines);
        await pushParentUpdate();
        await waitFor(() => opened(events).includes(`t${i}`));
        await settle(100);
      }
      expect(closed()).toEqual(["t2", "t3"]);

      // Both places are taken by running children: the next one waits for a place instead of being lost.
      await append(env.sessionPath, ...launches([6], "r5").lines);
      await pushParentUpdate();
      await waitFor(() => events.some((e) => e.type === "session.notice" && e.notice.id === "subagent-count-running"));
      await settle();
      expect(opened(events)).toEqual(["t2", "t3", "t4", "t5"]);
      // The freed place alone must be enough: no directory change has to follow.
      directoryChangesReported = false;
      await appendChild(env, "k4", assistant("c1", "c0", [say("done")], "end_turn"));
      await waitFor(() => opened(events).includes("t6"));
      await settle();
      expect(opened(events)).toEqual(["t2", "t3", "t4", "t5", "t6"]);
      expect(closed()).toEqual(["t2", "t3", "t4"]);
    } finally { session.close(); }
  });

  it("retries a failed read before reporting it, and recovers afterwards", async () => {
    const env = await setUp("sess-life-read", [user("u1", null, "go"), ...launches([1]).lines], {
      k1: { meta: { toolUseId: "t1", requestShape: "background" }, lines: running() },
    });
    let failures = 0;
    let initialCatchUpDone = false;
    interceptReads(
      async () => { if (failures > 0) { failures--; throw new Error("EMFILE"); } },
      (_path, reader) => { if (reader >= 2) initialCatchUpDone = true; },
    );
    const { session, events } = await openLiveClaudeSession({ sessionId: "sess-life-read", cwd: env.cwd, configDir: env.configDir });
    try {
      const notes = () => items(events, "t1").flatMap((i) => (i.type === "notification" ? [`${i.level}: ${i.message}`] : []));
      await waitFor(() => initialCatchUpDone);
      failures = 1;
      await appendChild(env, "k1", assistant("c1", "c0", [say("one")], null));
      await waitFor(() => texts(events, "t1").includes("one"));
      expect(notes()).toEqual([]);

      failures = 3;
      await appendChild(env, "k1", assistant("c2", "c1", [say("two")], null));
      await waitFor(() => notes().length === 1);
      await appendChild(env, "k1", assistant("c3", "c2", [say("three")], "end_turn"));
      await waitFor(() => turns(events, "t1").includes("1:completed"));
      expect(texts(events, "t1")).toEqual(["one", "two", "three"]);
      expect(notes()).toEqual(["warning: Sub-agent transcript could not be read.", "info: Sub-agent transcript is readable again."]);
    } finally { session.close(); }
  });

  it("does not look for a failed launch again on later parent updates", async () => {
    const env = await setUp("sess-life-failed", [
      user("u1", null, "go"), assistant("a1", "u1", [call("t1", "Agent")]), result("r1", "a1", "t1", undefined, true), assistant("a2", "r1", [say("gave up")], "end_turn"),
    ], {});
    let watching = 0;
    const original = support.watchForNewSubagents!.bind(support);
    vi.spyOn(support, "watchForNewSubagents").mockImplementation((ctx) => {
      const stop = original(ctx);
      watching++;
      return () => { watching--; stop?.(); };
    });
    const discover = vi.spyOn(support, "discover");
    const { session, pushParentUpdate } = await openLiveClaudeSession({ sessionId: "sess-life-failed", cwd: env.cwd, configDir: env.configDir });
    try {
      await pushParentUpdate();
      await waitFor(() => discover.mock.calls.length > 0);
      await settle();
      discover.mockClear();
      await pushParentUpdate();
      await settle();
      expect(discover).not.toHaveBeenCalled();
      // One watch stays for agents that no spawn announces; it is the only one, and it goes with the chat.
      expect(watching).toBe(1);
    } finally { session.close(); }
    expect(watching).toBe(0);
  });
});
