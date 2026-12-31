import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agyPastSessions } from "../server/harness/agy/past-sessions.js";
import { readAgyPidSessionIds } from "../server/harness/agy/paths.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { claudePastSessions } from "../server/harness/claude/past-sessions.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { codexPastSessions } from "../server/harness/codex/past-sessions.js";
import { readCodexPidSessionIds } from "../server/harness/codex/paths.js";
import { newestFiles, readFileEdges, ScanBudget } from "../server/harness/kit/past-session-scan.js";
import type { PastSessionSupport, SessionProcess } from "../server/harness/past-session-types.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { createPiPastSessions } from "../server/harness/pi/past-sessions.js";
import { isSessionFree } from "../server/past-sessions.js";
import { mockBackendRequest } from "./fake-backend.js";
import { codexUserMessage, GOAL_ROLLOUT } from "./support/codex-goal-rollout.js";

let root: string;
let home: string;
let cwd: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "past-sessions-")));
  home = join(root, "home");
  cwd = join(root, "work", "a-b");
  await mkdir(cwd, { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const jsonl = (entries: readonly unknown[]) => entries.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n") + "\n";
/** Write a session file last modified `minutes` after a fixed time. */
async function put(path: string, entries: readonly unknown[], minutes = 0): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, jsonl(entries));
  const at = new Date(Date.UTC(2026, 0, 1, 0, minutes));
  await utimes(path, at, at);
  return path;
}
const list = (support: PastSessionSupport, limit = 30, folder = cwd) => support.list({ cwd: folder, host: { home, env: {} }, limit });
const ids = async (support: PastSessionSupport, limit?: number) => (await list(support, limit)).sessions.map((session) => session.id);

const proc = (over: Partial<SessionProcess> = {}): SessionProcess => ({
  pid: 4_194_301, ppid: 1, name: "agent", argv: [], cwd: async () => cwd, env: async () => ({ HOME: home }), ...over,
});

it("every resumable adapter lists its sessions, and accepts nothing but a full lower-case UUID as an id", () => {
  for (const support of [claudePastSessions, codexPastSessions, agyPastSessions, piAdapter.pastSessions!]) {
    expect(support.isSessionId(uuid(1))).toBe(true);
    for (const hostile of [
      "", "abc", "last", "--dangerously-skip-permissions", "-c", `--resume=${uuid(1)}`, `${uuid(1)}; touch /tmp/x`, `$(id)${uuid(1)}`,
      `${uuid(1)}\n`, `\n${uuid(1)}`, ` ${uuid(1)}`, `../${uuid(1)}`, `/etc/passwd`, `${uuid(1)}/..`, `${uuid(1)}.jsonl`, uuid(1).slice(0, 8), "ABCDEF00-0000-4000-8000-000000000001",
      `${uuid(1)}\0`,
    ]) expect(support.isSessionId(hostile), JSON.stringify(hostile)).toBe(false);
  }
});

describe("Claude Code", () => {
  const dir = () => join(home, ".claude", "projects", encodeClaudeCwd(cwd));
  const user = (text: string, over: object = {}) => ({ type: "user", cwd, isSidechain: false, message: { role: "user", content: text }, uuid: "u", ...over });
  const reply = (over: object = {}) => ({ type: "assistant", cwd, isSidechain: false, message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, ...over });

  it("lists the folder's sessions newest first, named by title or first prompt, capped", async () => {
    await put(join(dir(), `${uuid(1)}.jsonl`), [user("first prompt\nsecond line"), reply()], 1);
    await put(join(dir(), `${uuid(2)}.jsonl`), [user("prompt"), reply(), { type: "ai-title", aiTitle: "Generated" }], 3);
    await put(join(dir(), `${uuid(3)}.jsonl`), [user("prompt"), { type: "custom-title", customTitle: "Mine" }, { type: "ai-title", aiTitle: "Generated" }], 2);
    const listing = await list(claudePastSessions);
    expect(listing.sessions.map(({ id, title }) => [id, title])).toEqual([[uuid(2), "Generated"], [uuid(3), "Mine"], [uuid(1), "first prompt"]]);
    expect(listing.sessions[0]!.ref).toEqual({ kind: "id", value: uuid(2) });
    expect(listing.truncated).toBe(false);
    expect(await list(claudePastSessions, 2)).toMatchObject({ sessions: [{ id: uuid(2) }, { id: uuid(3) }], truncated: true });
  });

  it("skips sub-agents, other folders that share the encoded name, links, empty and malformed files", async () => {
    await put(join(dir(), `${uuid(1)}.jsonl`), ["{broken", user("good"), "null", reply()], 1);
    await put(join(dir(), `${uuid(2)}.jsonl`), [user("side", { isSidechain: true })], 2);
    await put(join(dir(), `agent-${uuid(3)}.jsonl`), [user("agent")], 3);
    await put(join(dir(), uuid(1), "subagents", `${uuid(4)}.jsonl`), [user("nested")], 4);
    const collision = join(root, "work", "a", "b");
    expect(encodeClaudeCwd(collision)).toBe(encodeClaudeCwd(cwd));
    await put(join(dir(), `${uuid(5)}.jsonl`), [user("other folder", { cwd: collision }), reply({ cwd: collision })], 5);
    await put(join(dir(), `${uuid(6)}.jsonl`), ["not json at all"], 6);
    await put(join(dir(), `${uuid(7)}.jsonl`), [], 7);
    await put(join(dir(), `${uuid(8)}.jsonl`), [{ type: "summary", summary: "no message", cwd }], 8);
    const outside = await put(join(root, "elsewhere.jsonl"), [user("linked"), reply()], 9);
    await symlink(outside, join(dir(), `${uuid(9)}.jsonl`));
    await mkdir(join(dir(), `${uuid(10)}.jsonl`));
    expect(await ids(claudePastSessions)).toEqual([uuid(1)]);
  });

  it("reads only the edges of a huge transcript and still finds its title", async () => {
    const path = await put(join(dir(), `${uuid(1)}.jsonl`), [user("start"), reply()]);
    await truncate(path, 1024 ** 3); // sparse
    await appendFile(path, `\n${JSON.stringify({ type: "custom-title", customTitle: "At the end" })}\n`);
    const started = performance.now();
    expect((await list(claudePastSessions)).sessions).toMatchObject([{ title: "At the end" }]);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("tells which session a process has open, and says unknown rather than none when it can't", async () => {
    const ctx = { cwd, host: { home, env: {} } };
    // No readable record for this process in the picked folder: it may be starting up on any session here.
    expect(await claudePastSessions.openSessions(proc(), ctx)).toBeNull();
    expect(await claudePastSessions.openSessions(proc({ cwd: async () => null, env: async () => null }), ctx)).toBeNull();
    // Other folder, or another configuration directory: none of this folder's sessions.
    expect(await claudePastSessions.openSessions(proc({ cwd: async () => "/elsewhere" }), ctx)).toEqual([]);
    expect(await claudePastSessions.openSessions(proc({ env: async () => ({ HOME: join(root, "other") }) }), ctx)).toEqual([]);
  });

  it("counts a session as free once the process that names it on its command line has moved on", async () => {
    await put(join(dir(), `${uuid(1)}.jsonl`), [user("first prompt"), reply()]);
    const pid = 4_194_301;
    const record = (sessionId: string) => put(join(home, ".claude", "sessions", `${pid}.json`), [{ pid, sessionId }]);
    const free = () => isSessionFree(claudeAdapter, { kind: "id", value: uuid(1) }, cwd, {
      host: { home, env: {} },
      request: mockBackendRequest(async () => ({ type: "agent_list", agents: [] })),
      listProcesses: async () => [{ pid, ppid: 1, name: "claude", argv: ["claude", "--resume", uuid(1)] }],
      processAlive: () => true,
    });
    await record(uuid(2));
    expect(await free()).toBe(true);
    await record(uuid(1));
    expect(await free()).toBe(false);
  });
});

describe("Codex", () => {
  const path = (n: number, day = "05") => join(home, ".codex", "sessions", "2026", "12", day, `rollout-2026-12-${day}T10-00-00-${uuid(n)}.jsonl`);
  const meta = (n: number, over: object = {}) => ({ type: "session_meta", payload: { id: uuid(n), cwd, source: "cli", thread_source: "user", ...over } });
  const prompt = (text: string) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });

  it("titles a session that only ever had a goal with the goal, not with Codex's hidden messages", async () => {
    const { set, updated, started, objective, next } = GOAL_ROLLOUT;
    await put(path(1), [meta(1), set, updated, started, objective, next]);
    expect((await list(codexPastSessions)).sessions).toMatchObject([{ title: "/goal PROBE-ONE make the fake widget" }]);
    // Codex says who wrote a message, also one without the wrapper.
    await put(path(1), [meta(1), codexUserMessage("2026-12-31T15:00:00.000Z", 1, "msg_1", "user.goal", "User cleared the goal."), prompt("fix the bug")]);
    expect((await list(codexPastSessions)).sessions).toMatchObject([{ title: "fix the bug" }]);
  });

  it("lists interactive sessions of the folder, not sub-agents, exec runs, other folders or mismatched files", async () => {
    await put(path(1), [meta(1), prompt("<environment_context>\n<cwd>/x</cwd>\n</environment_context>"), prompt("fix the bug")], 1);
    await put(path(2, "06"), [meta(2, { source: "vscode" }), prompt("newer")], 2);
    await put(path(3), [meta(3, { source: { subagent: { thread_spawn: { parent_thread_id: uuid(1) } } } }), prompt("child")], 3);
    await put(path(4), [meta(4, { thread_source: "subagent" }), prompt("child")], 4);
    await put(path(5), [meta(5, { source: "exec" }), prompt("exec")], 5);
    await put(path(6), [meta(6, { cwd: "/elsewhere" }), prompt("other folder")], 6);
    await put(path(7), [meta(8), prompt("id differs from the file name")], 7);
    await put(path(9), ["{broken"], 9);
    await put(join(home, ".codex", "archived_sessions", `rollout-2026-12-05T10-00-00-${uuid(10)}.jsonl`), [meta(10), prompt("archived")], 10);
    const { sessions, truncated } = await list(codexPastSessions);
    expect(sessions.map(({ id, title }) => [id, title])).toEqual([[uuid(2), "newer"], [uuid(1), "fix the bug"]]);
    expect(truncated).toBe(false);
  });

  it("reads past long injected context to the first prompt", async () => {
    await put(path(1), [meta(1), { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "x".repeat(200_000) }] } }, prompt("after the context")]);
    expect((await list(codexPastSessions)).sessions).toMatchObject([{ title: "after the context" }]);
  });

  it("asks for every session a process has open, and an unreadable process is unknown", async () => {
    const ctx = { home, env: {} };
    const files = [path(1), join(home, ".codex", "thread-writer-locks", `${uuid(2)}.lock`), "/elsewhere/x.jsonl"];
    expect(await readCodexPidSessionIds(1, { ...ctx, listOpenFiles: async () => files })).toEqual([uuid(1), uuid(2)]);
    await expect(readCodexPidSessionIds(1, { ...ctx, listOpenFiles: async () => null })).rejects.toThrow();
  });
});

describe("agy", () => {
  const data = () => join(home, ".gemini", "antigravity-cli");
  const transcript = (n: number, minutes: number, text = "hello") =>
    put(join(data(), "brain", uuid(n), ".system_generated", "logs", "transcript_full.jsonl"), [{ type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }], minutes);
  const caches = async (conversations: Record<string, unknown>, last: Record<string, unknown> = {}) => {
    await mkdir(join(data(), "cache"), { recursive: true });
    await writeFile(join(data(), "cache", "conversation_metadata.json"), JSON.stringify({ conversations }));
    await writeFile(join(data(), "cache", "last_conversations.json"), JSON.stringify(last));
  };
  const entry = (over: object = {}, outer: object = {}) => ({ summary: { WorkspaceURIs: [`file://${cwd}`], Title: "", Preview: "", ...over }, ...outer });

  it("lists the folder's conversations that have a transcript, without internal, archived and sub-agent ones", async () => {
    await caches({
      [uuid(1)]: entry({ Title: "Titled" }),
      [uuid(2)]: entry(),
      [uuid(3)]: entry({ WorkspaceURIs: ["file:///elsewhere"] }),
      [uuid(4)]: entry({}, { is_internal: true }),
      [uuid(5)]: entry({ Archived: true }),
      [uuid(6)]: entry({ Title: "no transcript" }),
      [uuid(7)]: entry({ Title: "child" }),
      "../../etc": entry(),
      [uuid(8)]: null,
    }, { [cwd]: uuid(9), "/elsewhere": uuid(10) });
    for (const [n, minutes] of [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [7, 7], [8, 8], [9, 9], [10, 10]] as const) await transcript(n, minutes, `prompt ${n}`);
    await put(join(data(), "brain", uuid(1), ".system_generated", "subagents", `${uuid(7)}.json`), ["{}"]);
    const { sessions } = await list(agyPastSessions);
    expect(sessions.map(({ id, title }) => [id, title])).toEqual([[uuid(9), "prompt 9"], [uuid(2), "prompt 2"], [uuid(1), "Titled"]]);
  });

  it("asks for every conversation a process has open, and an unreadable process is unknown", async () => {
    const files = [1, 2].map((n) => join(data(), "presence", `${uuid(n)}.lock`));
    expect(await readAgyPidSessionIds(1, { home, env: {}, listOpenFiles: async () => files })).toEqual([uuid(1), uuid(2)]);
    await expect(readAgyPidSessionIds(1, { home, env: {}, listOpenFiles: async () => null })).rejects.toThrow();
  });

  it("lists nothing without or with broken caches", async () => {
    await transcript(1, 1);
    expect(await ids(agyPastSessions)).toEqual([]);
    await caches({});
    await writeFile(join(data(), "cache", "conversation_metadata.json"), "{");
    expect(await ids(agyPastSessions)).toEqual([]);
  });
});

describe("Pi", () => {
  const dir = () => join(home, ".pi", "agent", "sessions", `--${cwd.slice(1).replace(/\//g, "-")}--`);
  const header = (n: number, over: object = {}) => ({ type: "session", version: 3, id: uuid(n), timestamp: "2026-12-05T10:00:00.000Z", cwd, ...over });
  const message = (text: string) => ({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-05T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text }] } });
  const support = createPiPastSessions(async () => null);

  it("resumes by the session's own file and leaves out other folders, short ids and duplicate ids", async () => {
    const first = await put(join(dir(), `a_${uuid(1)}.jsonl`), [header(1), message("hello pi")], 1);
    await put(join(dir(), `b_${uuid(2)}.jsonl`), [header(2, { cwd: "/elsewhere" }), message("x")], 2);
    await put(join(dir(), "c.jsonl"), [{ ...header(3), id: "short" }, message("x")], 3);
    await put(join(dir(), "d.jsonl"), [header(4), message("copy one")], 4);
    await put(join(dir(), "e.jsonl"), [header(4), message("copy two")], 5);
    await put(join(dir(), "f.jsonl"), ["{broken"], 6);
    expect((await list(support)).sessions).toMatchObject([{ id: uuid(1), ref: { kind: "path", value: first }, title: "hello pi" }]);
  });

  it("needs the current companion, and treats a Pi it can't ask as unknown", async () => {
    expect(await support.unavailableReason!({ home, env: {} })).toMatch(/Pi input companion/);
    expect(await support.openSessions(proc(), { cwd, host: { home, env: {} } })).toBeNull();
    const failing = createPiPastSessions(async () => { throw new Error("socket"); });
    expect(await failing.openSessions(proc(), { cwd, host: { home, env: {} } })).toBeNull();
    const open = createPiPastSessions(async () => ({ kind: "path", value: "/s/x.jsonl" }));
    expect(await open.openSessions(proc(), { cwd, host: { home, env: {} } })).toContain("/s/x.jsonl");
  });
});

describe("scan limits", () => {
  const limits = { files: 2, bytes: 100, ms: 1000, entries: 3 };
  it("stops at the file, byte, entry and time limits and reports it", async () => {
    const files = await Promise.all([1, 2, 3, 4].map((n) => put(join(root, `${n}.jsonl`), ["x".repeat(30)], n)));
    const entries = new ScanBudget(limits);
    expect(await newestFiles(files.map((path) => ({ path, data: null })), entries)).toHaveLength(3);
    expect(entries.exhausted).toBe(true);

    const opened = new ScanBudget(limits);
    expect(await readFileEdges(files[0]!, opened, 1000)).not.toBeNull();
    expect(await readFileEdges(files[1]!, opened, 1000)).not.toBeNull();
    expect(await readFileEdges(files[2]!, opened, 1000)).toBeNull();
    expect(opened.exhausted).toBe(true);

    const bytes = new ScanBudget({ ...limits, bytes: 40 });
    expect(await readFileEdges(files[0]!, bytes, 1000)).not.toBeNull();
    expect(await readFileEdges(files[1]!, bytes, 1000)).toBeNull();

    let now = 0;
    const time = new ScanBudget(limits, undefined, () => now);
    expect(time.takeFile()).toBe(true);
    now = 1000;
    expect(time.takeFile()).toBe(false);
  });

  it("returns complete lines only, and never the same line twice", async () => {
    const path = await put(join(root, "lines.jsonl"), ["aaaa", "bbbb", "cccc", "dddd"]);
    expect(await readFileEdges(path, new ScanBudget(), 7, 7)).toEqual({ head: ["aaaa"], tail: ["dddd"] });
    expect(await readFileEdges(path, new ScanBudget(), 1000, 1000)).toEqual({ head: ["aaaa", "bbbb", "cccc", "dddd"], tail: [] });
  });
});
