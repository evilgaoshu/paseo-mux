/** Agents with no `Agent` call to announce them (skills that run forked): found through their meta file alone. */
import { appendFile, mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { cleanUpClaudeEnvs, j, makeTempClaudeEnv, openLiveClaudeSession, waitFor } from "./claude-live-subagent-harness.js";

const support = claudeAdapter.subagents!;

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUpClaudeEnvs();
});

type Env = Awaited<ReturnType<typeof makeTempClaudeEnv>>;

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const user = (uuid: string, parentUuid: string | null, content: unknown, second = 0, extra: Record<string, unknown> = {}) =>
  j({ type: "user", uuid, parentUuid, timestamp: at(second), message: { role: "user", content }, ...extra });
const assistant = (uuid: string, parentUuid: string, content: unknown[], stop: string | null = "tool_use", second = 0) =>
  j({ type: "assistant", uuid, parentUuid, timestamp: at(second), message: { id: uuid, role: "assistant", stop_reason: stop, content } });
const say = (text: string) => ({ type: "text", text });
const call = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });
const result = (uuid: string, parentUuid: string, toolId: string, toolUseResult: Record<string, unknown>, second = 0) =>
  user(uuid, parentUuid, [{ type: "tool_result", tool_use_id: toolId, content: "ok" }], second, { toolUseResult });
/** What a `Skill` call that runs forked in the background answers at once: a launch, not an outcome. */
const forkedAck = (agentId: string) => ({ success: true, commandName: "sample-skill", status: "forked", background: true, agentId });
/** The only row a typed `/skill` that runs forked leaves in the parent. */
const typedLaunch = (uuid: string, parentUuid: string, agentId: string) =>
  j({
    type: "system", subtype: "local_command", uuid, parentUuid, timestamp: at(1),
    content: `<local-command-stdout>Running in the background as @sample-skill</local-command-stdout>\n<forked-skill-launch>{"agentId":"${agentId}","skillName":"sample-skill","description":"/sample-skill"}</forked-skill-launch>`,
  });
const noticeText = (agentId: string, status: string) => `<task-notification><task-id>${agentId}</task-id><status>${status}</status></task-notification>`;
const notification = (uuid: string, parentUuid: string, agentId: string, status: string, second: number) =>
  user(uuid, parentUuid, noticeText(agentId, status), second, { origin: { kind: "task-notification" } });
const queuedNotification = (uuid: string, parentUuid: string, agentId: string, status: string, second: number) =>
  j({ type: "attachment", uuid, parentUuid, timestamp: at(second), attachment: { type: "queued_command", commandMode: "task-notification", prompt: noticeText(agentId, status) } });

const forkedMeta = (extra: Record<string, unknown> = {}) =>
  ({ agentType: "general-purpose", name: "sample-skill", description: "/sample-skill", requestShape: "background", ...extra });
const running = (second = 2) => [user("c0", null, "task", second)];
const finished = () => [...running(), assistant("c1", "c0", [say("done")], "end_turn", 3)];
/** A report handed back ends a run without an `end_turn` line, so only outside evidence completes it. */
const handedBack = () => [
  ...running(),
  assistant("h", "c0", [call("hb", "SubagentHandback", { message: "report" })], "tool_use", 3),
  result("hr", "h", "hb", {}, 3),
];

const childPath = (env: Env, agentId: string) => join(env.subagentsDir, `agent-${agentId}.jsonl`);
const append = (path: string, ...lines: string[]) => appendFile(path, `${lines.join("\n")}\n`);
/** Claude marks every line of a sub-agent transcript as a sidechain line. */
const appendChild = (env: Env, agentId: string, ...lines: string[]) =>
  append(childPath(env, agentId), ...lines.map((line) => j({ ...JSON.parse(line), isSidechain: true })));
async function writeChild(env: Env, agentId: string, meta: Record<string, unknown> | null, lines: string[], modified?: number) {
  await mkdir(env.subagentsDir, { recursive: true });
  await writeFile(childPath(env, agentId), "");
  await appendChild(env, agentId, ...lines);
  if (modified !== undefined) await utimes(childPath(env, agentId), new Date(at(modified)), new Date(at(modified)));
  if (meta) await writeFile(join(env.subagentsDir, `agent-${agentId}.meta.json`), j(meta));
}
async function setUp(sessionId: string, parent: string[] = []) {
  const env = await makeTempClaudeEnv(sessionId);
  await writeFile(env.sessionPath, `${[user("u1", null, "go"), ...parent].join("\n")}\n`);
  return env;
}
const open = (env: Env, sessionId: string, extra: { subsessionMaxCount?: number } = {}) =>
  openLiveClaudeSession({ sessionId, cwd: env.cwd, configDir: env.configDir, ...extra });
const settle = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

type Opened = Extract<ProviderEvent, { type: "session.opened" }>;
const opens = (events: ProviderEvent[]) => events.filter((e): e is Opened => e.type === "session.opened" && Boolean(e.parentSessionId));
const tree = (events: ProviderEvent[]) => opens(events).map((e) => `${e.parentSessionId}>${e.sessionId}`);
const turns = (events: ProviderEvent[], sessionId: string) =>
  events.flatMap((e) => (e.type === "session.turn" && e.sessionId === sessionId ? [`${e.turnId.split(":").at(-1)}:${e.state}`] : []));
const texts = (events: ProviderEvent[], sessionId: string) =>
  events.flatMap((e) => (e.type === "timeline.item" && e.sessionId === sessionId && e.item.type === "assistant_message" ? [e.item.text] : []));
const cardLinks = (events: ProviderEvent[]) =>
  events.flatMap((e) => (e.type === "timeline.item" && e.item.type === "tool_call" && e.item.detail.type === "sub_agent" && e.item.detail.childSessionId
    ? [e.item.detail.childSessionId] : []));
const closeChild = (session: { subsessions: unknown }, id: string) =>
  (session.subsessions as { live: { handleExternalClose(id: string): boolean } }).live.handleExternalClose(id);

describe("Claude sub-agents without an Agent call", () => {
  it("replays them from their meta files, and ignores ones with no meta or an unmatched toolUseId", async () => {
    const env = await setUp("sess-fork-replay", [typedLaunch("s1", "u1", "fdone"), typedLaunch("s2", "s1", "frun")]);
    await writeChild(env, "frun", forkedMeta(), running(), 20);
    await writeChild(env, "fdone", forkedMeta({ finished: true }), finished(), 10);
    await writeChild(env, "nometa", null, running());
    await writeChild(env, "rewound", forkedMeta({ toolUseId: "toolu-gone" }), running());
    await writeChild(env, "badmeta", null, running());
    await writeFile(join(env.subagentsDir, "agent-badmeta.meta.json"), "{partial");

    const { session, events } = await open(env, "sess-fork-replay");
    try {
      expect(tree(events)).toEqual(["claude-live>fdone", "claude-live>frun"]);
      expect(opens(events)[0]).toMatchObject({ title: "sample-skill", description: "/sample-skill", capabilities: [] });
      expect(opens(events)[0]).not.toHaveProperty("toolCallId");
      expect(turns(events, "fdone")).toEqual(["1:completed"]);
      expect(turns(events, "frun")).toEqual(["1:started"]);
      expect(texts(events, "fdone")).toEqual(["done"]);
    } finally { session.close(); }
  });

  it("shows one launched while the chat is open, without rescanning a session that has none", async () => {
    const env = await setUp("sess-fork-live");
    const discover = vi.spyOn(support, "discover");
    const { session, events, pushParentUpdate } = await open(env, "sess-fork-live");
    try {
      discover.mockClear();
      await append(env.sessionPath, assistant("a1", "u1", [say("hello")], "end_turn"));
      await pushParentUpdate();
      await settle();
      expect(discover).not.toHaveBeenCalled();

      await append(env.sessionPath, typedLaunch("s1", "a1", "fork1"));
      await pushParentUpdate();
      await writeChild(env, "fork1", forkedMeta(), running());
      await waitFor(() => turns(events, "fork1").includes("1:started"));

      await appendChild(env, "fork1", ...handedBack().slice(1));
      await settle();
      expect(turns(events, "fork1")).toEqual(["1:started"]);
      await append(env.sessionPath, notification("n1", "s1", "fork1", "completed", 4));
      await pushParentUpdate();
      await waitFor(() => turns(events, "fork1").includes("1:completed"));
      expect(texts(events, "fork1")).toEqual(["report"]);
      expect(tree(events)).toEqual(["claude-live>fork1"]);
    } finally { session.close(); }
  });

  it("needs no parent update at all to show one", async () => {
    const env = await setUp("sess-fork-silent");
    const { session, events } = await open(env, "sess-fork-silent");
    try {
      await writeChild(env, "fork1", forkedMeta(), running());
      await waitFor(() => tree(events).includes("claude-live>fork1"), 8000);
    } finally { session.close(); }
  }, 10_000);

  it("keeps a Skill launch running until the notification, not the launch acknowledgement", async () => {
    const env = await setUp("sess-fork-skill", [assistant("a1", "u1", [call("sk", "Skill")]), result("r1", "a1", "sk", forkedAck("fork1"), 1)]);
    await writeChild(env, "fork1", forkedMeta(), handedBack());
    const { session, events, pushParentUpdate } = await open(env, "sess-fork-skill");
    try {
      expect(turns(events, "fork1")).toEqual(["1:started"]);
      await append(env.sessionPath, queuedNotification("q1", "r1", "fork1", "completed", 4));
      await pushParentUpdate();
      await waitFor(() => turns(events, "fork1").includes("1:completed"));
      expect(tree(events)).toEqual(["claude-live>fork1"]);
    } finally { session.close(); }
  });

  it.each(["live", "replay"])("cancels a killed one on the parent's word (%s), and follows it when resumed", async (when) => {
    const sid = `sess-fork-killed-${when}`;
    const killed = notification("n1", "s1", "fork1", "killed", 4);
    const env = await setUp(sid, [typedLaunch("s1", "u1", "fork1"), ...(when === "replay" ? [killed] : [])]);
    await writeChild(env, "fork1", forkedMeta(), running());
    const { session, events, pushParentUpdate } = await open(env, sid);
    try {
      if (when === "live") {
        expect(turns(events, "fork1")).toEqual(["1:started"]);
        await append(env.sessionPath, killed);
        await pushParentUpdate();
      }
      await waitFor(() => turns(events, "fork1").includes("1:canceled"));
      await appendChild(env, "fork1", assistant("c1", "c0", [say("back")], null, 9));
      await waitFor(() => turns(events, "fork1").includes("2:started"));
      await settle();
      expect(turns(events, "fork1")).toEqual([...(when === "live" ? ["1:started"] : []), "1:canceled", "2:started"]);
    } finally { session.close(); }
  });

  it("does not read a notification older than the child's last row as this run's", async () => {
    const env = await setUp("sess-fork-stale", [typedLaunch("s1", "u1", "fork1"), notification("n1", "s1", "fork1", "killed", 4)]);
    await writeChild(env, "fork1", forkedMeta(), [...running(), assistant("c1", "c0", [say("resumed")], null, 9)]);
    const { session, events } = await open(env, "sess-fork-stale");
    try {
      expect(turns(events, "fork1")).toEqual(["1:started"]);
    } finally { session.close(); }
  });

  it("leaves it running when the parent turn is stopped", async () => {
    const env = await setUp("sess-fork-stop", [assistant("a1", "u1", [call("sk", "Skill")]), result("r1", "a1", "sk", forkedAck("fork1"), 1)]);
    await writeChild(env, "fork1", forkedMeta(), running());
    const { session, events, pushParentUpdate } = await open(env, "sess-fork-stop");
    try {
      await append(env.sessionPath, user("int", "r1", [say("[Request interrupted by user]")], 5, { rowSource: "harness" }));
      await pushParentUpdate();
      session.subsessions.onParentTurnCanceled();
      await settle();
      expect(turns(events, "fork1")).toEqual(["1:started"]);
    } finally { session.close(); }
  });

  it("replays nested ones only under their own parent agent", async () => {
    const env = await setUp("sess-fork-nested", [
      assistant("a1", "u1", [call("t1", "Agent", { description: "Worker" })]),
      result("r1", "a1", "t1", { isAsync: true, status: "async_launched", agentId: "worker" }),
    ]);
    // Under an ordinary agent, launched by its own `Skill` call; under a forked one, with the outcome in that one's transcript.
    await writeChild(env, "worker", { toolUseId: "t1" }, [
      ...running(), assistant("w1", "c0", [call("sk", "Skill")]), result("w2", "w1", "sk", forkedAck("inner")),
    ]);
    await writeChild(env, "inner", { agentType: "general-purpose", parentAgentId: "worker" }, finished());
    await writeChild(env, "forked", forkedMeta(), [...running(), queuedNotification("q", "c0", "deep", "killed", 8)]);
    await writeChild(env, "deep", forkedMeta({ parentAgentId: "forked" }), running());
    await writeChild(env, "lost", forkedMeta({ parentAgentId: "nobody" }), running());

    const { session, events } = await open(env, "sess-fork-nested");
    try {
      expect(tree(events).sort()).toEqual(["claude-live>forked", "claude-live>t1", "forked>deep", "t1>inner"]);
      expect(turns(events, "inner")).toEqual(["1:completed"]);
      expect(turns(events, "deep")).toEqual(["1:canceled"]);
    } finally { session.close(); }
  });

  it("shows a nested one that starts while its parent agent runs", async () => {
    const env = await setUp("sess-fork-nested-live", [typedLaunch("s1", "u1", "outer")]);
    await writeChild(env, "outer", forkedMeta(), running());
    const { session, events } = await open(env, "sess-fork-nested-live");
    try {
      await writeChild(env, "inner", forkedMeta({ parentAgentId: "outer" }), running(5));
      await waitFor(() => turns(events, "inner").includes("1:started"));
      await appendChild(env, "outer", queuedNotification("q", "c0", "inner", "killed", 8));
      await waitFor(() => turns(events, "inner").includes("1:canceled"));
      expect(tree(events)).toEqual(["claude-live>outer", "outer>inner"]);
    } finally { session.close(); }
  });

  it.each(["kept", "closed"])("opens an agent once when a spawn link appears after it was shown (%s)", async (state) => {
    const sid = `sess-fork-late-${state}`;
    const env = await setUp(sid, [assistant("a1", "u1", [call("t1", "Agent", { description: "Old style" })])]);
    // Meta without `toolUseId`: only the tool result will say which call launched it.
    await writeChild(env, "old1", { agentType: "general-purpose" }, running());
    const { session, events, pushParentUpdate } = await open(env, sid);
    try {
      expect(tree(events)).toEqual(["claude-live>old1"]);
      if (state === "closed") closeChild(session, "old1");
      await append(env.sessionPath, result("r1", "a1", "t1", { isAsync: true, status: "async_launched", agentId: "old1" }));
      await pushParentUpdate();
      await appendChild(env, "old1", assistant("c1", "c0", [say("more")], null));
      await settle(600);
      expect(tree(events)).toEqual(["claude-live>old1"]);
      if (state === "kept") {
        expect(cardLinks(events)).toContain("old1");
        expect(texts(events, "old1")).toEqual(["more"]);
      }
    } finally { session.close(); }
  });

  it("keeps the most recent ones at the count cap, and a closed one closed", async () => {
    const env = await setUp("sess-fork-cap");
    for (const [index, id] of ["old", "mid", "new"].entries()) await writeChild(env, id, forkedMeta(), running(), 10 + index);
    const { session, events } = await open(env, "sess-fork-cap", { subsessionMaxCount: 2 });
    try {
      expect(tree(events)).toEqual(["claude-live>mid", "claude-live>new"]);
      closeChild(session, "new");
      await writeChild(env, "later", forkedMeta(), running());
      await waitFor(() => tree(events).includes("claude-live>later"));
      await settle();
      expect(tree(events)).toEqual(["claude-live>mid", "claude-live>new", "claude-live>later"]);
    } finally { session.close(); }
  });
});
