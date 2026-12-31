/**
 * A custom command or skill that Claude Code records as tags is one user row, `/name args`, linked to the Paseo message
 * that sent it (#692), and so is a `/goal` that set a goal. The command lines here are synthetic, in the shape Claude
 * Code 2.1.353 writes them; the goal lines are trimmed from a real 2.1.353 transcript.
 */
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf, type Binding } from "../server/binding.js";
import { claudeAdapter, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { claudePastSessions } from "../server/harness/claude/past-sessions.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { claudeGoalPrompt } from "../server/harness/claude/recorded-prompt.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The record of a command Claude Code ran: no `promptSource`, unlike anything a person typed. */
const tags = (name: string, args?: string) =>
  `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>` +
  (args === undefined ? "" : `\n<command-args>${args}</command-args>`);

/** A `skill_listing` record; a head such as `"dir-name (front-name)"` is a skill listed under another menu name. */
const listing = (...heads: string[]) => ({
  type: "attachment",
  attachment: {
    type: "skill_listing",
    names: heads.map((head) => head.split(" ")[0]),
    content: heads.map((head) => `- ${head}: does things`).join("\n"),
    isInitial: true,
  },
});

function transcript() {
  const lines: string[] = [];
  let last: string | null = null;
  let count = 0;
  const add = (value: Record<string, unknown>) => {
    const uuid = `r${++count}`;
    lines.push(JSON.stringify({ uuid, parentUuid: last, timestamp: "2026-10-01T10:00:00.000Z", cwd: "/work", ...value }));
    last = uuid;
  };
  const user = (content: unknown, extra: Record<string, unknown> = {}) =>
    add({ type: "user", origin: { kind: "human" }, turnOrigin: "human", message: { role: "user", content }, ...extra });
  const typed = (content: string) => user(content, { promptSource: "typed" });
  const answer = () =>
    add({ type: "assistant", message: { id: `m${count}`, role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } });
  return { lines, add, user, typed, answer };
}

const userTexts = (lines: readonly string[]) =>
  parseClaudeSnapshot(lines, "claude:s").items.flatMap((item) => (item.type === "user_message" ? [item.text] : []));

describe("Claude Code command records", () => {
  it("shows the command as typed, with or without arguments, and starts and ends a turn as before", () => {
    const cases: Array<[string, string]> = [
      [tags("simplify"), "/simplify"],
      [tags("simplify", ""), "/simplify"],
      [tags("myplug:greet", "p1"), "/myplug:greet p1"],
      [tags("hello", "a   b\n\nline two <b>x</b>\n</command-args>"), "/hello a   b\n\nline two <b>x</b>\n</command-args>"],
    ];
    for (const [record, shown] of cases) {
      const t = transcript();
      t.user(record);
      expect(parseClaudeSnapshot(t.lines, "claude:s").turnState).toBe("working");
      expect(userTexts(t.lines)).toEqual([shown]);
      t.answer();
      expect(parseClaudeSnapshot(t.lines, "claude:s")).toMatchObject({ turnState: "idle", lastTurnEnd: "completed" });
    }
  });

  it("leaves typed commands, quoted tags and local commands as they were", () => {
    const t = transcript();
    const kept = [
      "/code-review low",
      `look at this:\n${tags("hello", "x")}`,
      `${tags("hello", "x")}\nwhy is it shown?`,
      "<command-message>a</command-message>\n<command-name>/b</command-name>",
    ];
    t.typed(kept[0]!);
    for (const quote of kept.slice(1)) t.user(quote);
    // The whole text in the record's shape, but typed or pasted by a person.
    t.typed(tags("hello", "x"));
    expect(userTexts(t.lines)).toEqual([...kept, tags("hello", "x")]);
    const local = transcript();
    local.user("<command-name>/cost</command-name>\n<command-message>cost</command-message>\n<command-args></command-args>");
    expect(userTexts(local.lines)).toEqual([]);
    expect(parseClaudeSnapshot(local.lines, "claude:s").turnState).toBe("idle");
  });

  it("titles a past session with the command", async () => {
    const root = await mkdtemp(join(tmpdir(), "pmx-command-row-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, ".claude", "projects", encodeClaudeCwd("/work"));
    await mkdir(dir, { recursive: true });
    const t = transcript();
    t.user(tags("hello", "big world"));
    t.answer();
    await writeFile(join(dir, "11111111-2222-3333-4444-555555555555.jsonl"), `${t.lines.join("\n")}\n`);
    const { sessions } = await claudePastSessions.list({ cwd: "/work", host: { home: root, env: {} }, limit: 5 });
    expect(sessions.map((session) => session.title)).toEqual(["/hello big world"]);
  });
});

const config = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
const agentOf = (): AgentInfo => ({ terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: "idle",
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
  workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
  launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 });

/** A session over a transcript file, read by Claude Code's own incremental reader. */
async function chat(file: string, saved?: Binding) {
  const agent = agentOf();
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter(),
    supportsSteer: true,
    unwrapRecordedPrompt: claudeAdapter.unwrapRecordedPrompt,
    openTranscript: () => claudeAdapter.openTranscript({ path: file, nativeSessionKey: "s" }),
    submitPrompt: async () => ({ type: "accepted" }),
  };
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("s", saved ?? bindingOf(agent, adapter), {
    adapter, listAgents: async () => [structuredClone(agent)],
    request: mockBackendRequest(async (method) => method === "pane.process_info"
      ? { type: "pane_process_info", process_info: { pane_id: "pane", foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } }
      : { type: "ok" }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  cleanups.push(() => session.close());
  await session.open(config, saved ? "replay" : "skip");
  if (!saved) await session.live.reconcile();
  return {
    session,
    setStatus: (status: AgentStatus) => { agent.agent_status = status; agent.state_change_seq++; },
    send: (id: string, text: string, delivery: "auto" | "steer" = "auto") => {
      const prompt: ProviderPrompt = { clientMessageId: id, delivery, input: { type: "message", content: [{ type: "text", text }] } };
      return session.prompt(prompt);
    },
    /** `[text, clientMessageId]` of every user row emitted. */
    rows: () => events.flatMap((e) => (e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId]] : [])),
  };
}

async function setup(...skills: string[]) {
  const root = await mkdtemp(join(tmpdir(), "pmx-command-row-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "s.jsonl");
  const t = transcript();
  t.typed("earlier");
  if (skills.length) t.add(listing(...skills));
  t.answer();
  let written = 0;
  const flush = async () => {
    await appendFile(file, t.lines.slice(written).map((line) => `${line}\n`).join(""));
    written = t.lines.length;
  };
  await flush();
  return { file, t, flush, ...(await chat(file)) };
}

/** Send `sent`, record `record` as Claude Code would, and return the user rows of the chat. */
async function sendAndRecord(sent: string, record: string, ...skills: string[]) {
  const s = await setup(...skills);
  await s.send("p1", sent);
  s.setStatus("working");
  s.t.user(record);
  await s.flush();
  await s.session.live.reconcile();
  return s.rows();
}

describe("a command sent from Paseo", () => {
  it("is one row linked to its message, live and after reopening", async () => {
    for (const [sent, record, shown] of [
      ["/simplify", tags("simplify"), "/simplify"],
      ["/hello big world", tags("hello", "big world"), "/hello big world"],
      // Claude Code drops the space between the name and the arguments.
      ["/hello  a   b ", tags("hello", "a   b"), "/hello a   b"],
      ["/hello\nfoo", tags("hello", "foo"), "/hello foo"],
    ]) {
      const s = await setup();
      await s.send("p1", sent!);
      s.setStatus("working");
      s.t.user(record);
      await s.flush();
      await s.session.live.reconcile();
      expect(s.rows()).toEqual([[shown, "p1"]]);
      s.t.answer();
      await s.flush();
      s.setStatus("idle");
      await s.session.live.reconcile();
      const reopened = await chat(s.file, structuredClone(s.session.state.binding));
      expect(reopened.rows().at(-1)).toEqual([shown, "p1"]);
    }
  });

  it("is matched by the name the menu shows for a skill recorded under another", async () => {
    expect(await sendAndRecord("/front-name y", tags("dir-name", "y"), "dir-name (front-name)")).toEqual([["/dir-name y", "p1"]]);
    expect(await sendAndRecord("/dir-name y", tags("dir-name", "y"), "dir-name (front-name)")).toEqual([["/dir-name y", "p1"]]);
  });

  it("is matched when the listing is written after the record", async () => {
    const s = await setup();
    await s.send("p1", "/ship");
    s.setStatus("working");
    s.t.user(tags("ship-local"));
    await s.flush();
    await s.session.live.readTranscript();
    s.t.add(listing("ship-local (ship)"));
    await s.flush();
    await s.session.live.reconcile();
    expect(Object.values(s.session.state.binding.submittedMessages)).toEqual(["p1"]);
  });

  it("never takes a record of another command or other arguments", async () => {
    for (const [sent, record, ...skills] of [
      ["/front-name y", tags("dir-name", "y")],
      ["/front-name y", tags("dir-name", "z"), "dir-name (front-name)"],
      ["/hello a b", tags("hello", "a  b")],
      // `/ship` runs the skill of that name, not the one that also shows it.
      ["/ship", tags("ship-local"), "ship-local (ship)", "ship"],
    ]) {
      const rows = await sendAndRecord(sent!, record!, ...skills);
      expect(rows.map(([, id]) => id)).toEqual([undefined]);
    }
  });

  it("is linked when it was queued during a turn", async () => {
    const s = await setup("dir-name (front-name)");
    await s.send("p1", "start");
    s.setStatus("working");
    s.t.typed("start");
    await s.flush();
    await s.session.live.reconcile();
    await s.send("steer-1", "/front-name  queued", "steer");
    s.t.user(tags("dir-name", "queued"));
    await s.flush();
    await s.session.live.reconcile();
    expect(s.rows()).toEqual([["start", "p1"], ["/dir-name queued", "steer-1"]]);
  });
});

/** The records of `/goal PROBE-A done`, each the child of the one before. */
const goalRecord = (name: string, args: string) =>
  `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`;
const GOAL = {
  set: { type: "attachment", attachment: { type: "goal_status", met: false, sentinel: true, condition: "PROBE-A done" } },
  command: { type: "user", rowSource: "local", message: { role: "user", content: goalRecord("goal", "PROBE-A done") } },
  receipt: { type: "user", rowSource: "local", turnOrigin: "human", message: { role: "user", content: "<local-command-stdout>Goal set: PROBE-A done</local-command-stdout>" } },
  meta: { type: "user", isMeta: true, rowSource: "local", message: { role: "user", content: 'A session-scoped Stop hook is now active with condition: "PROBE-A done".' } },
};
type Transcript = ReturnType<typeof transcript>;
const setGoal = (t: Transcript) => { for (const row of Object.values(GOAL)) t.add(row); };

describe("a /goal that set a goal", () => {
  it("is one user row that starts the turn, also with a condition of several lines and tags", () => {
    const t = transcript();
    setGoal(t);
    expect(parseClaudeSnapshot(t.lines, "claude:s").turnState).toBe("working");
    t.answer();
    expect(userTexts(t.lines)).toEqual(["/goal PROBE-A done"]);
    expect(parseClaudeSnapshot(t.lines, "claude:s")).toMatchObject({ turnState: "idle", lastTurnEnd: "completed" });

    const condition = "line one\nline <b>two</b>\n</command-args>";
    const multi = transcript();
    multi.add({ ...GOAL.set, attachment: { ...GOAL.set.attachment, condition } });
    multi.add({ ...GOAL.command, message: { role: "user", content: goalRecord("goal", condition) } });
    expect(userTexts(multi.lines)).toEqual([`/goal ${condition}`]);
  });

  it("shows nothing for a /goal that set none, or for another command", () => {
    const status = (extra: Record<string, unknown>) => ({ ...GOAL.set, attachment: { ...GOAL.set.attachment, ...extra } });
    for (const before of [null, status({ condition: "another" }), status({ met: true }), status({ sentinel: undefined })]) {
      const t = transcript();
      if (before) t.add(before);
      t.add(GOAL.command);
      expect(userTexts(t.lines)).toEqual([]);
      expect(parseClaudeSnapshot(t.lines, "claude:s").turnState).toBe("idle");
    }
    const other = transcript();
    other.add(GOAL.set);
    other.add({ ...GOAL.command, message: { role: "user", content: goalRecord("cost", "PROBE-A done") } });
    expect(userTexts(other.lines)).toEqual([]);
  });

  it("takes the set record as proof only for its own child, which nobody typed", () => {
    const set = { ...GOAL.set, uuid: "g" };
    const command = { ...GOAL.command, uuid: "c", parentUuid: "g" };
    const cases: Array<[Record<string, unknown>, string | undefined]> = [
      [{}, "/goal PROBE-A done"],
      // Only a past-session scan passes the row before in the file, which need not be the parent.
      [{ parentUuid: "other" }, undefined],
      [{ promptSource: "typed" }, undefined],
    ];
    for (const [change, expected] of cases) expect(claudeGoalPrompt({ ...command, ...change }, set)).toBe(expected);
  });

  it("stays one row linked to its message, live and after reopening, and titles a past session", async () => {
    const s = await setup();
    await s.send("p1", "/goal PROBE-A done");
    s.setStatus("working");
    // The set record arrives in an earlier read than the command.
    s.t.add(GOAL.set);
    await s.flush();
    await s.session.live.reconcile();
    for (const row of [GOAL.command, GOAL.receipt, GOAL.meta]) s.t.add(row);
    await s.flush();
    await s.session.live.reconcile();
    expect(s.rows()).toEqual([["/goal PROBE-A done", "p1"]]);
    s.t.answer();
    await s.flush();
    s.setStatus("idle");
    await s.session.live.reconcile();
    const reopened = await chat(s.file, structuredClone(s.session.state.binding));
    expect(reopened.rows().at(-1)).toEqual(["/goal PROBE-A done", "p1"]);

    const root = await mkdtemp(join(tmpdir(), "pmx-goal-row-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, ".claude", "projects", encodeClaudeCwd("/work"));
    await mkdir(dir, { recursive: true });
    const t = transcript();
    setGoal(t);
    t.answer();
    await writeFile(join(dir, "11111111-2222-3333-4444-555555555555.jsonl"), `${t.lines.join("\n")}\n`);
    const { sessions } = await claudePastSessions.list({ cwd: "/work", host: { home: root, env: {} }, limit: 5 });
    expect(sessions.map((session) => session.title)).toEqual(["/goal PROBE-A done"]);
  });
});

describe("/goal during a turn", () => {
  /**
   * The rows of `/goal` run while a tool runs: the records and the tool's result are both children of the call. Every
   * further `/goal` during that tool is a child of the record before it.
   */
  function duringTool(records: readonly Record<string, unknown>[] = [GOAL.set]) {
    const lines: string[] = [];
    const add = (uuid: string, parentUuid: string | null, value: Record<string, unknown>) =>
      lines.push(JSON.stringify({ uuid, parentUuid, timestamp: "2026-10-01T10:00:00.000Z", ...value }));
    add("u", null, { type: "user", promptSource: "typed", message: { role: "user", content: "run it" } });
    add("a", "u", { type: "assistant", message: { id: "m", role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }], stop_reason: "tool_use" } });
    let last = "a";
    for (const [i, record] of records.entries()) {
      add(`g${i}`, last, record);
      last = `g${i}`;
    }
    const before = lines.length;
    add("r", "a", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } });
    add("q", "r", { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "Goal set: PROBE-A done", origin: { kind: "auto-continuation" } } });
    add("d", "q", { type: "user", origin: { kind: "auto-continuation" }, promptSource: "system", turnOrigin: "auto_continuation", message: { role: "user", content: "Goal set: PROBE-A done" } });
    return { lines, before };
  }

  /** Whether the file, once the tool's result follows the first `before` lines, still extends what was read. */
  async function extendsAfter({ lines, before }: { lines: string[]; before: number }) {
    const root = await mkdtemp(join(tmpdir(), "pmx-goal-row-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const file = join(root, "s.jsonl");
    await writeFile(file, lines.slice(0, before).join("\n") + "\n");
    const reader = claudeAdapter.openTranscript({ path: file, nativeSessionKey: "s" });
    cleanups.push(() => reader.close());
    const previous = await reader.snapshot();
    await appendFile(file, lines.slice(before).join("\n") + "\n");
    return (await reader.snapshot()).extendsPrevious(previous);
  }

  const cleared = { ...GOAL.set, attachment: { ...GOAL.set.attachment, met: true } };
  const typed = { type: "user", promptSource: "typed", message: { role: "user", content: "something else" } };
  const said = { type: "assistant", message: { id: "n", role: "assistant", content: [{ type: "text", text: "other" }] } };
  it.each([
    ["one /goal", [GOAL.set], true],
    ["two", [GOAL.set, GOAL.set], true],
    ["a /goal and its clear", [GOAL.set, cleared], true],
    ["a user record among them", [GOAL.set, typed, GOAL.set], false],
    ["an assistant record among them", [GOAL.set, said, GOAL.set], false],
  ])("does not read as a rewritten history unless a real record is left behind: %s", async (_, records, kept) => {
    expect(await extendsAfter(duringTool(records))).toBe(kept);
  });

  it("keeps a run only while each record is the one child of the one before", async () => {
    const { lines, before } = duringTool([GOAL.set, GOAL.set]);
    // A second child of the first record: what hangs off it is a branch.
    const sibling = JSON.stringify({ uuid: "x", parentUuid: "g0", timestamp: "2026-10-01T10:00:00.000Z", ...typed });
    expect(await extendsAfter({ lines: [...lines.slice(0, before - 1), sibling, ...lines.slice(before - 1)], before: before + 1 })).toBe(false);
  });

  it("shows nothing for the Goal set line Claude Code queues for the model", () => {
    const { lines } = duringTool();
    expect(userTexts(lines)).toEqual(["run it"]);
    expect(parseClaudeSnapshot(lines, "claude:s").turnState).toBe("working");
  });

  it("counts that line as a turn when Claude Code hands it over after the turn", () => {
    const lines = [
      { uuid: "u", type: "user", promptSource: "typed", message: { role: "user", content: "run it" } },
      { uuid: "a", parentUuid: "u", type: "assistant", message: { id: "m", role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } },
      { uuid: "s", parentUuid: "a", type: "system", subtype: "turn_duration" },
      { uuid: "d", parentUuid: "s", type: "user", origin: { kind: "auto-continuation" }, promptSource: "system", turnOrigin: "auto_continuation", message: { role: "user", content: "Goal set: PROBE-A done" } },
    ].map((row) => JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", ...row }));
    expect(parseClaudeSnapshot(lines.slice(0, 3), "claude:s").turnState).toBe("idle");
    expect(parseClaudeSnapshot(lines, "claude:s").turnState).toBe("working");
    expect(userTexts(lines)).toEqual(["run it"]);
  });
});
