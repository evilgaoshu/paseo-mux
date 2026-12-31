import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ProviderEvent, ProviderSessionConfig, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { bindingOf } from "../server/binding.js";
import { EMPTY_SUMMARY } from "../server/activity.js";
import { foldClaudeTranscriptLines } from "../server/harness/claude/activity.js";
import { createClaudeIncrementalParser, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { foldCodexTranscriptLines } from "../server/harness/codex/activity.js";
import { createCodexIncrementalParser, parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import { GoalMode } from "../server/goal-mode.js";
import type { GoalState } from "../server/harness/goal-types.js";
import type { AgentMetadataPatch } from "../server/host.js";
import { registerGoalRpc } from "../server/rpc-goal.js";
import { CHAT_ACCESS_REFUSAL } from "../server/rpc-support.js";
import { MuxHarnessSession } from "../server/session.js";
import { MUX_METADATA_KEY, muxAgentMetadataSchema, type MuxAgentMetadata } from "../shared/contracts.js";
import { muxGoalGetRpc } from "../shared/goal.js";
import { callerPaseo } from "./fake-chat-access.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const rows = (items: readonly ProviderTimelineItem[]) =>
  items.flatMap((item) => (item.type === "notification" ? [item.level === "warning" ? `! ${item.message}` : item.message] : []));
const ids = (items: readonly ProviderTimelineItem[]) => items.map((item) => ("id" in item ? item.id : null));

/** `goal_status` payloads as Claude Code 2.1.353 wrote them. */
const set = (condition: string) => ({ type: "goal_status", met: false, sentinel: true, condition });
const notMet = { type: "goal_status", met: false, condition: "PROBE-A done", reason: "probe not done yet" };
const met = { type: "goal_status", met: true, condition: "PROBE-A done", reason: "probe is done", iterations: 3, durationMs: 8941, tokens: 30 };
const cleared = { type: "goal_status", met: true, sentinel: true, condition: "PROBE-STOP forever" };
const failed = {
  type: "goal_status", met: false, failed: true, condition: "PROBE-IMPOSSIBLE thing", reason: "cannot be done here",
  iterations: 1, durationMs: 3034, tokens: 10,
};

const claudeLines = (attachments: readonly object[]) => attachments.map((attachment, i) => JSON.stringify({
  type: "attachment", uuid: `u${i}`, parentUuid: i ? `u${i - 1}` : null, isSidechain: false,
  timestamp: "2026-12-31T10:00:00.000Z", sessionId: "s1", attachment,
}));

const claudeFixture = (name: string): string[] =>
  readFileSync(fileURLToPath(new URL(`./fixtures/claude/goal-${name}-2.1.353.jsonl`, import.meta.url)), "utf8").split("\n").filter(Boolean);

describe("Claude Code goal_status records", () => {
  const readLines = (lines: readonly string[]) => {
    const full = parseClaudeSnapshot(lines, "claude:goal");
    // One line at a time, as the tail delivers them.
    const parser = createClaudeIncrementalParser("claude:goal");
    const ctx = { path: "/tmp/goal.jsonl" };
    const state = parser.createState(ctx);
    lines.forEach((line, i) => {
      parser.fold(state, [line], i, ctx);
      parser.toSnapshot(state, ctx);
    });
    const incremental = parser.toSnapshot(state, ctx);
    expect(incremental.goal).toEqual(full.goal);
    expect(rows(incremental.items)).toEqual(rows(full.items));
    expect(ids(incremental.items)).toEqual(ids(full.items));
    return full;
  };
  const read = (attachments: readonly object[]) => readLines(claudeLines(attachments));

  it("says when Claude Code paused the goal itself, and takes the next message as the resume", () => {
    const lines = claudeFixture("paused");
    const at = lines.findIndex((line) => line.includes("Goal paused · "));
    const paused = readLines(lines.slice(0, at + 2));
    expect(paused.goal).toMatchObject({ status: "paused", condition: "PROBE-STOP keep going" });
    expect(rows(paused.items).at(-1)).toBe(
      "Goal paused: goal checks kept finding it unmet this turn · send a message to continue",
    );
    // Claude Code writes nothing about going on: the goal is active again once it answers the next message.
    const message = lines.findIndex((line, i) => i > at && line.includes("after the pause"));
    expect(readLines(lines.slice(0, message + 1)).goal).toMatchObject({ status: "paused" });
    expect(readLines(lines).goal).toMatchObject({ status: "active" });
  });

  it("stays paused through a ! command, a local command and Claude Code's own stand-in reply", () => {
    const lines = claudeFixture("paused");
    const paused = lines.slice(0, lines.findIndex((line) => line.includes("Goal paused · ")) + 2);
    let parentUuid = (JSON.parse(paused.at(-1)!) as { uuid: string }).uuid;
    const next = (row: Record<string, unknown>) => {
      const uuid = `local-${paused.length}`;
      paused.push(JSON.stringify({ uuid, parentUuid, isSidechain: false, timestamp: "2027-01-01T00:00:00.000Z", ...row }));
      parentUuid = uuid;
    };
    const user = (content: string) => next({ type: "user", rowSource: "local", message: { role: "user", content } });
    user("<bash-input>pwd</bash-input>");
    user("<bash-stdout>/repo</bash-stdout><bash-stderr></bash-stderr>");
    user("<command-name>/cost</command-name>\n            <command-message>cost</command-message>\n            <command-args></command-args>");
    next({ type: "assistant", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } });
    expect(readLines(paused).goal).toMatchObject({ status: "paused" });
  });

  it("starts the count again when the same goal is set again, but not when a compaction writes it again", () => {
    const lines: string[] = [];
    const next = (row: Record<string, unknown>) => lines.push(JSON.stringify({
      uuid: `c${lines.length}`, parentUuid: lines.length ? `c${lines.length - 1}` : null, isSidechain: false,
      timestamp: "2027-01-01T00:00:00.000Z", ...row,
    }));
    const attach = (attachment: object) => next({ type: "attachment", attachment });
    const reply = () => next({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" } });
    attach(set("PROBE-A done"));
    attach(notMet);
    next({ type: "system", subtype: "compact_boundary", content: "Conversation compacted" });
    attach(set("PROBE-A done"));
    expect(readLines(lines).goal).toMatchObject({ checks: 1, reason: "probe not done yet" });
    // As Claude Code 2.1.353 writes a `/goal` run between a reply and the check of the goal: no command record.
    reply();
    attach({ type: "prompt_snapshot" });
    attach(set("PROBE-A done"));
    const again = readLines(lines);
    expect(again.goal).toEqual({ status: "active", condition: "PROBE-A done", checks: 0 });
    expect(rows(again.items).at(-1)).toBe("Goal set: PROBE-A done");
  });

  it("says a goal was set while Claude was working, where Claude Code records no command to show", () => {
    const tool = readLines(claudeFixture("mid-tool"));
    expect(rows(tool.items)).toEqual(["Goal set: PROBE-A steered during a tool", "Goal not met yet: probe not done yet"]);
    expect(tool.goal).toMatchObject({ status: "active", checks: 1 });
    expect(rows(readLines(claudeFixture("mid-stream")).items)).toEqual([
      "Goal set: PROBE-A steered while streaming", "Goal met after 1 check: probe is done",
    ]);
    // Between a reply and the check of the goal it replaces.
    expect(rows(readLines(claudeFixture("mid-turn-replace")).items)).toEqual([
      "Goal not met yet: probe not done yet", "Goal set: PROBE-STOP third (steer)",
    ]);
  });

  it("takes the last of several records written during one tool, with one row per change", () => {
    const replaced = readLines(claudeFixture("mid-tool-replace"));
    expect(rows(replaced.items)).toEqual([
      "Goal set: PROBE-A first of two", "Goal set: PROBE-A second of two", "Goal not met yet: probe not done yet",
    ]);
    expect(replaced.goal).toMatchObject({ status: "active", condition: "PROBE-A second of two" });
    const cleared = readLines(claudeFixture("mid-tool-clear"));
    expect(rows(cleared.items)).toEqual(["Goal set: PROBE-A first of two", "Goal cleared"]);
    expect(cleared.goal).toBeNull();
  });

  it("adds no row for a goal set while idle, where the command shows as the message", () => {
    const idle = readLines(claudeFixture("idle-set"));
    expect(idle.goal).toMatchObject({ status: "active", condition: "resume" });
    expect(rows(idle.items).filter((row) => row.startsWith("Goal set"))).toEqual([]);
    expect(idle.items).toContainEqual(expect.objectContaining({ type: "user_message", text: "/goal resume" }));
    // A turn can end with the Stop hook's summary and no `turn_duration`.
    const after = readLines(claudeFixture("idle-set-after-hook"));
    expect(after.goal).toMatchObject({ status: "active", condition: "pause" });
    expect(rows(after.items).filter((row) => row.startsWith("Goal set"))).toEqual([]);
  });

  it("follows set, not met and met, with one row per check and none for setting it", () => {
    const active = read([set("PROBE-A done"), notMet, notMet]);
    expect(active.goal).toEqual({ status: "active", condition: "PROBE-A done", reason: "probe not done yet", checks: 2 });
    expect(rows(active.items)).toEqual(["Goal not met yet: probe not done yet", "Goal not met yet: probe not done yet"]);

    const done = read([set("PROBE-A done"), notMet, notMet, met]);
    expect(done.goal).toBeNull();
    expect(rows(done.items).at(-1)).toBe("Goal met after 3 checks: probe is done");
  });

  it("ends the goal when it is cleared or cannot be achieved, and ignores unknown shapes", () => {
    const stopped = read([set("PROBE-STOP forever"), cleared]);
    expect(stopped.goal).toBeNull();
    expect(rows(stopped.items)).toEqual(["Goal cleared"]);
    const impossible = read([set("PROBE-IMPOSSIBLE thing"), failed]);
    expect(impossible.goal).toBeNull();
    expect(rows(impossible.items)).toEqual(["! Goal could not be achieved: cannot be done here"]);
    expect(read([{ type: "goal_status", condition: "x" }]).goal).toBeUndefined();
    expect(read([]).goal).toBeUndefined();
  });

  it("flattens and bounds the row text", () => {
    const long = read([set("c"), { type: "goal_status", met: false, condition: "c", reason: `first\n\nsecond ${"x".repeat(900)}` }]);
    const [row] = rows(long.items);
    expect(row).toMatch(/^Goal not met yet: first second x+…$/);
    expect(row).toHaveLength(300);
  });

  it("keeps the condition and reason out of the overview summary", () => {
    const reply = JSON.stringify({ type: "assistant", uuid: "a", timestamp: "2026-12-31T10:00:01.000Z", message: {
      role: "assistant", content: [{ type: "text", text: "visible reply" }], stop_reason: "end_turn",
    } });
    const summary = JSON.stringify(foldClaudeTranscriptLines(EMPTY_SUMMARY, [...claudeLines([set("SECRET-CONDITION"), {
      type: "goal_status", met: false, condition: "SECRET-CONDITION", reason: "SECRET-REASON",
    }]), reply]));
    expect(summary).toContain("visible reply");
    expect(summary).not.toContain("SECRET");
  });
});

const codexFixture = (name: string): string[] =>
  readFileSync(fileURLToPath(new URL(`./fixtures/codex/goal-${name}-0.177.4.jsonl`, import.meta.url)), "utf8").split("\n").filter(Boolean);

describe("Codex goal records from 0.177.4 rollouts", () => {
  const read = (lines: readonly string[]) => {
    const full = parseCodexSnapshot(lines, { namespace: "codex:goal" });
    const parser = createCodexIncrementalParser({ namespace: "codex:goal" });
    const ctx = { path: "/tmp/goal.jsonl" };
    const state = parser.createState(ctx);
    lines.forEach((line, i) => {
      parser.fold(state, [line], i, ctx);
      parser.toSnapshot(state, ctx);
    });
    const incremental = parser.toSnapshot(state, ctx);
    expect(incremental.goal).toEqual(full.goal);
    expect(rows(incremental.items)).toEqual(rows(full.items));
    return full;
  };
  const goalRows = (lines: readonly string[]) => rows(read(lines).items).filter((row) => row.includes("Goal "));

  it("gives one row per real change: not two for message plus event, none for a repeated command", () => {
    const lines = codexFixture("pause-resume");
    expect(goalRows(lines)).toEqual([
      "Goal set: PROBE-PAUSE pause and resume me",
      "Goal paused", "Goal resumed", "Goal paused", "Goal resumed", "Goal paused",
    ]);
    expect(read(lines).goal).toEqual({ status: "paused", condition: "PROBE-PAUSE pause and resume me" });
  });

  it("follows a goal the model creates itself, which no event names", () => {
    const lines = codexFixture("model-create");
    const created = read(lines.slice(0, lines.findIndex((line) => line.includes("goal_objective")) + 1));
    expect(created.goal).toEqual({ status: "active", condition: "PROBE-CREATE made by the model" });
    expect(goalRows(lines)).toEqual(["Goal set: PROBE-CREATE made by the model", "Goal complete"]);
    expect(read(lines).goal).toBeNull();
    // Nor may the objective reach the overview summary.
    const summary = foldCodexTranscriptLines(EMPTY_SUMMARY, lines);
    expect(summary.lastAssistantAt).not.toBeNull();
    expect(JSON.stringify(summary)).not.toContain("PROBE-CREATE");
  });

  it.each(["usageLimited", "budgetLimited"])("shows %s as a limit reached, with a warning", (status) => {
    const event = (goal: object) => JSON.stringify({ type: "event_msg", payload: { type: "thread_goal_updated", goal } });
    const lines = [event({ objective: "ship it", status: "active" }), event({ objective: "ship it", status })];
    expect(read(lines).goal).toEqual({ status: "limited", condition: "ship it" });
    expect(rows(read(lines).items)).toEqual(["Goal set: ship it", "! Goal limit reached"]);
  });

  it("takes an objective that the user's record leaves out from the event that follows", () => {
    // Codex names no objective in the message when it is too long for it.
    const message = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{
      type: "input_text",
      text: '<codex_internal_context source="user_goal">\nUser set the goal: (omitted)\nUser set goal status: "active".\n</codex_internal_context>',
    }] } });
    const objective = `long ${"x".repeat(9_000)}`;
    const event = JSON.stringify({ type: "event_msg", payload: { type: "thread_goal_updated", goal: { objective, status: "active" } } });
    expect(read([message]).goal).toBeUndefined();
    const named = read([message, event]);
    expect(named.goal).toMatchObject({ status: "active" });
    expect(named.goal!.condition).toHaveLength(4_000);
    expect(rows(named.items)).toHaveLength(1);
  });

  it("completes from the update_goal output, and says nothing for a clear with no goal", () => {
    const lines = codexFixture("clear-complete");
    expect(goalRows(lines)).toEqual([
      "Goal set: PROBE-CLEAR clear me mid turn", "Goal cleared", "Goal set: PROBE-DONE then clear idle", "Goal complete",
    ]);
    expect(read(lines).goal).toBeNull();
  });

  it("marks a blocked goal as a warning", () => {
    const blocked = read(codexFixture("blocked"));
    expect(goalRows(codexFixture("blocked")).at(-1)).toBe("! Goal blocked");
    expect(blocked.goal?.status).toBe("blocked");
  });

  it("never takes typed text for a goal change", () => {
    const [recorded] = codexFixture("pause-resume");
    const typed = JSON.parse(recorded!);
    typed.payload.internal_chat_message_metadata_passthrough.content_item_kinds = ["user.text"];
    const around = JSON.parse(recorded!);
    delete around.payload.internal_chat_message_metadata_passthrough;
    around.payload.content[0].text = `see this: ${around.payload.content[0].text}`;
    for (const value of [typed, around]) expect(read([JSON.stringify(value)]).goal).toBeUndefined();
  });
});

const PANE = "tmux:%1";
const sessionConfig: ProviderSessionConfig = {
  cwd: "/work", env: { PASEO_AGENT_ID: "agent-goal" }, mcpServers: {}, settings: {}, persist: true,
};
const agent = (over: Partial<AgentInfo> = {}): AgentInfo => ({
  terminal_id: PANE, pane_id: PANE, agent: "fake", name: "fake-1", cwd: "/work", foreground_cwd: "/work", title: null,
  terminal_title: null, terminal_title_stripped: null, display_agent: "fake", agent_status: "idle",
  screen_detection_skipped: false, state_labels: {}, tokens: {},
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
  workspace_id: "w", tab_id: "t", focused: true, launch_pending: false, interactive_ready: true,
  state_change_seq: 0, completion_seq: 0, revision: 1, ...over,
});

const sessions: MuxHarnessSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
  vi.useRealTimers();
});

/** What the backend refuses, before writing anything. */
interface Refusals { keys?: boolean; prompt?: Promise<never> }

async function rig(staysActiveAfterStop: boolean, initial: GoalState | null = null, refusals: Refusals = {}) {
  const transcript = new FakeTranscript();
  transcript.set([{ id: "u0", kind: "user", text: "init" }, { id: "a0", kind: "assistant", text: "ready" }]);
  let goal: GoalState | null = initial;
  const fake = makeFakeAdapter(transcript, { turnEvidence: "transcript" });
  const adapter = {
    ...fake,
    goal: { clearCommand: "/goal clear", staysActiveAfterStop },
    interruptKeys: ["esc"],
    openTranscript: (locator: Parameters<typeof fake.openTranscript>[0]) => {
      const reader = fake.openTranscript(locator);
      return { ...reader, snapshot: async () => ({ ...(await reader.snapshot()), goal }) };
    },
  };
  const current = agent();
  const events: ProviderEvent[] = [];
  const writes: MuxAgentMetadata[] = [];
  const session = new MuxHarnessSession("s-goal", bindingOf(current, adapter), {
    adapter,
    listAgents: async () => [structuredClone(current)],
    capabilities: () => ({
      closePane: true, processIdentity: { local: true, remote: false }, guardedWrite: "best-effort",
      terminalAttach: true, ansiScreenRead: true, nativeInterrupt: false,
    }),
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        const info: PaneProcessInfo = {
          pane_id: PANE, foreground_process_group_id: 555, tty: "/dev/pts/1", foreground_processes: [{ pid: 555, name: "fake" }],
        };
        return { type: "pane_process_info", process_info: info };
      }
      if (method === "pane.send_keys" && refusals.keys) {
        throw new BackendError("process_changed", "another process", { preWrite: true });
      }
      if (method === "agent.prompt") return refusals.prompt ?? { type: "agent_prompted", agent: current };
      return { type: "ok" };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
    getPaseo: () => ({ agents: { ref: () => ({
      respondToPermission: async () => {},
      setMetadata: async (patch: AgentMetadataPatch) => {
        const mux = patch[MUX_METADATA_KEY] as MuxAgentMetadata | undefined;
        if (mux) writes.push(mux);
      },
    }) } }),
  });
  sessions.push(session);
  await session.open(sessionConfig, "skip");
  await session.live.reconcile();

  const reconcile = async (status: "idle" | "working") => {
    current.agent_status = status;
    current.state_change_seq += 1;
    transcript.notify();
    await session.live.reconcile();
  };
  /** A turn that Paseo stops while the goal is in `state`. */
  const stoppedTurn = async (state: GoalState, end: "aborted" | "completed" = "aborted") => {
    await session.prompt({ clientMessageId: `p-${events.length}`, delivery: "auto", input: { type: "message", content: [{ type: "text", text: "go" }] } });
    transcript.append({ id: `u-${events.length}`, kind: "user", text: "go" });
    goal = state;
    await reconcile("working");
    vi.useFakeTimers();
    await session.interrupt("stop-1");
    transcript.append({ id: `a-${events.length}`, kind: "assistant", text: "", end });
    current.agent_status = "idle";
    current.state_change_seq += 1;
    await vi.advanceTimersByTimeAsync(4_000);
    vi.useRealTimers();
  };
  const notices = () => events.flatMap((e) => (e.type === "session.notice" && e.notice.id === "goal-still-active" ? [e.notice] : []));
  const send = (text: string) => session.prompt({
    clientMessageId: `p-${events.length}`, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] },
  });
  /** A turn that ends on its own while the goal is in `state`. */
  const endedTurn = async (state: GoalState) => {
    goal = state;
    transcript.append({ id: `u-${events.length}`, kind: "user", text: "typed in the terminal" });
    await reconcile("working");
    vi.useFakeTimers();
    transcript.append({ id: `a-${events.length}`, kind: "assistant", text: "done", end: "completed" });
    await reconcile("idle");
    await vi.advanceTimersByTimeAsync(4_000);
    vi.useRealTimers();
  };
  return {
    session, events, writes, stoppedTurn, endedTurn, send, notices, reconcile, transcript,
    setGoal: (next: GoalState | null) => { goal = next; },
  };
}

const ACTIVE: GoalState = { status: "active", condition: "SECRET-CONDITION", reason: "SECRET-REASON", checks: 2 };

describe("goal state of an open chat", () => {
  it("mirrors the status only, never the condition or reason", async () => {
    const r = await rig(true);
    expect(r.writes.at(-1)?.goalStatus).toBeNull();
    r.setGoal(ACTIVE);
    await r.reconcile("idle");
    await vi.waitFor(() => expect(r.writes.at(-1)?.goalStatus).toBe("active"));
    expect(muxAgentMetadataSchema.parse(r.writes.at(-1)).goalStatus).toBe("active");
    expect(JSON.stringify(r.writes)).not.toContain("SECRET");
    r.setGoal(null);
    await r.reconcile("idle");
    await vi.waitFor(() => expect(r.writes.at(-1)?.goalStatus).toBeNull());
  });

  it("shows a goal that was set before the chat was opened, and drops it once it ends", async () => {
    const r = await rig(true, ACTIVE);
    await vi.waitFor(() => expect(r.writes.at(-1)?.goalStatus).toBe("active"));
    r.setGoal(null);
    await r.reconcile("idle");
    await vi.waitFor(() => expect(r.writes.at(-1)?.goalStatus).toBeNull());
  });

  it("serves the detail over mux.goal.get only to a caller who can read the chat", async () => {
    const r = await rig(true);
    r.setGoal(ACTIVE);
    await r.reconcile("idle");
    let handler!: (input: unknown, context: unknown) => Promise<unknown>;
    registerGoalRpc({ handle: ((_rpc: unknown, fn: typeof handler) => { handler = fn; }) as never }, { byAgentId: () => [r.session] }, () => false);
    const reply = muxGoalGetRpc.output.parse(await handler({ agentId: "agent-goal" }, callerPaseo()));
    expect(reply).toEqual({ ...ACTIVE, clearCommand: "/goal clear" });
    await expect(handler({ agentId: "agent-goal" }, callerPaseo(() => null))).rejects.toThrow(CHAT_ACCESS_REFUSAL);
  });

  it("says after a Stop that the goal is still active", async () => {
    const r = await rig(true);
    await r.stoppedTurn(ACTIVE);
    expect(r.events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);
    expect(r.notices()).toEqual([expect.objectContaining({ severity: "info", title: "Stopped, but the goal is still active" })]);
    expect(JSON.stringify(r.notices())).not.toContain("SECRET");
  });

  // herdr-core reports the idle agent before its interrupt call returns, so a stopped turn can end as completed.
  it("says so too when the stopped turn ended as completed", async () => {
    const r = await rig(true);
    await r.stoppedTurn(ACTIVE, "completed");
    expect(r.events.some((e) => e.type === "session.turn" && e.state === "completed")).toBe(true);
    expect(r.notices()).toHaveLength(1);
  });

  it("gives no notice where Stop does not leave the goal active", async () => {
    const paused = await rig(false);
    await paused.stoppedTurn(ACTIVE);
    expect(paused.notices()).toEqual([]);
  });

  it("forgets a Stop whose key was refused: the turn that ends later gets no notice", async () => {
    const r = await rig(true, ACTIVE, { keys: true });
    await r.send("go");
    r.transcript.append({ id: "u-go", kind: "user", text: "go" });
    await r.reconcile("working");
    await r.session.interrupt("stop-1");
    await r.endedTurn(ACTIVE);
    expect(r.events.some((e) => e.type === "session.turn" && e.state === "completed")).toBe(true);
    expect(r.notices()).toEqual([]);
  });

  it("forgets a Stop during a delivery that is then refused", async () => {
    let refuse: (error: Error) => void = () => {};
    const prompt = new Promise<never>((_resolve, reject) => { refuse = reject; });
    const r = await rig(true, ACTIVE, { prompt });
    const sending = r.send("go");
    const stopping = r.session.interrupt("stop-1");
    refuse(new BackendError("process_changed", "another process", { preWrite: true }));
    await Promise.all([sending, stopping]);
    await r.endedTurn(ACTIVE);
    expect(r.notices()).toEqual([]);
  });
});

/** `GoalMode` on a chat in the given state, for what needs no real session. */
function goalMode(over: { paneId?: string; outcome?: string; connected?: boolean; cards?: boolean; overlay?: string } = {}) {
  const paneId = over.paneId ?? PANE;
  return new GoalMode({
    adapter: { goal: { clearCommand: "/goal clear", staysActiveAfterStop: true } },
    state: {
      paneId, binding: { terminalId: paneId }, outcome: over.outcome ?? "active", connected: over.connected ?? true,
      terminalOverlay: over.overlay ?? "closed", snapshot: { goal: ACTIVE },
    },
    approvals: { hasOpenCards: () => over.cards ?? false },
  } as never, () => {});
}

describe("who has a goal to show and clear", () => {
  it.each([
    ["a remote pane", { paneId: "hc:devbox/t1" }],
    ["a read-only chat", { outcome: "readonly" }],
  ])("shows none for %s", (_name, over) => {
    expect(goalMode(over).metadata).toEqual({ goalStatus: null });
    expect(goalMode(over).detail()).toBeNull();
  });

  it.each([
    ["a lost connection", { connected: false }, "This chat is not connected to its terminal."],
    ["an open card", { cards: true }, "A question or approval is waiting."],
    ["a panel", { overlay: "unknown" }, "A panel may be open in the terminal."],
    ["nothing in the way", {}, undefined],
  ])("says why it cannot be cleared with %s", (_name, over, unavailable) => {
    expect(goalMode(over).detail()?.unavailable).toBe(unavailable);
  });
});
