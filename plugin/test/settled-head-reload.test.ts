/**
 * #658: a turn stopped before the first reply leaves no end record, so the head it settled on has to outlive a plugin
 * reload. Paseo writes a plugin's persistence to disk only at some turn boundaries and a late settle follows the last
 * one, so every reload here starts from the binding as it was before the turn. Every doubt keeps the send refused.
 */
import { readFileSync, readdirSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderPersistence, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf, parseBinding, type Binding } from "../server/binding.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter, openClaudeTranscript } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { codexAdapter, openCodexTranscript } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import type { HarnessAdapter, TranscriptReader, TranscriptSnapshot } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { restoreSettledWorkingHead } from "../server/settled-head.js";
import { SettledHeadStore } from "../server/settled-head-store.js";
import { cleanupStateDirs } from "../server/uninstall-cleanup-core.mjs";
import { mockBackendRequest } from "./fake-backend.js";

const SESSION_ID = "65865865-0000-4000-8000-000000000658";
const HEAD = "u-stopped";
const REFUSED = "The active conversation has an unfinished or unknown turn; finish it in the terminal";

let dir: string;
const sessions: MuxHarnessSession[] = [];

beforeEach(async () => {
  // Resolved because the Pi reader refuses a path that goes through a symlink, as macOS temp directories do.
  dir = await realpath(await mkdtemp(join(tmpdir(), "settled-head-reload-")));
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await rm(dir, { recursive: true, force: true });
});

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

function claudeEntry(uuid: string, parentUuid: string | null, type: "user" | "assistant", text: string): string {
  return line({
    type, uuid, parentUuid, isSidechain: false, timestamp: "2026-12-27T01:00:00.000Z",
    message: type === "user"
      ? { role: "user", content: text }
      : { id: `msg-${uuid}`, role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
  });
}

async function rig() {
  const home = join(dir, "home");
  const cwd = join(dir, "cwd");
  const projectDir = join(home, ".claude", "projects", encodeClaudeCwd(cwd));
  await mkdir(projectDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const file = join(projectDir, `${SESSION_ID}.jsonl`);
  await writeFile(file, claudeEntry("u1", null, "user", "Reply with OK") + claudeEntry("a1", "u1", "assistant", "OK"));

  const agent: AgentInfo = {
    terminal_id: "tmux:%1", pane_id: "tmux:%1", agent: "claude", name: "claude-test", agent_status: "idle",
    agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: SESSION_ID },
    workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, screen_detection_skipped: false,
    state_labels: {}, tokens: {}, launch_pending: false, interactive_ready: true,
    state_change_seq: 1, completion_seq: 1, cwd, revision: 1,
  };
  const state = { instanceId: "200:1", transcriptBroken: false };
  const submitted: string[] = [];
  const stateDir = join(dir, "state");
  const entries = () => {
    try {
      return readdirSync(stateDir).map((name) => JSON.parse(readFileSync(join(stateDir, name), "utf8")) as { chainHead: string });
    } catch {
      return [];
    }
  };
  /** What a real host still holds after an early Stop: the binding as of the last turn boundary it wrote. */
  let hostRecord: ProviderPersistence | undefined;
  const adapter: HarnessAdapter = {
    ...claudeAdapter,
    resolveTranscript: async () => ({
      path: file, nativeSessionKey: SESSION_ID, cwd, resolved: true, pathContext: { home, env: {} },
      ref: { source: "tmux:claude", agent: "claude", kind: "id", value: SESSION_ID },
    }),
    openTranscript: () => {
      const reader = openClaudeTranscript({ path: file, nativeSessionKey: SESSION_ID, resolved: true }, { pollMs: 50 });
      return {
        ...reader,
        snapshot: async (signal?: AbortSignal) => {
          const snapshot = await reader.snapshot(signal);
          return state.transcriptBroken ? { ...snapshot, turnState: "unknown" as const } : snapshot;
        },
      };
    },
    inspectInput: async () => ({ pid: 200, instanceId: state.instanceId }),
    submitPrompt: async (_target, text) => {
      submitted.push(text);
      return { type: "accepted" };
    },
    isOccupant: () => true,
  };

  function start(binding: Binding) {
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-658", binding, {
      adapter,
      transcriptIdleSettleMs: 30,
      settledHeads: new SettledHeadStore(stateDir),
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) =>
        method === "pane.process_info"
          ? {
              type: "pane_process_info",
              process_info: {
                pane_id: agent.pane_id, foreground_process_group_id: 200, tty: "/dev/ttys001",
                foreground_processes: [{ pid: 200, name: "claude" }],
              },
            }
          : { type: "ok" }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    const persisted = () => events.flatMap((e) => (e.type === "session.persistence" || e.type === "session.opened" ? [e.persistence] : []));
    const config: ProviderSessionConfig = { cwd, env: {}, mcpServers: {}, settings: {}, persist: true };
    return {
      session,
      events,
      persisted,
      open: async () => {
        await session.open(config, "skip");
        await session.live.reconcile();
      },
    };
  }

  /** A message stopped before the first reply: the user row is written, nothing else ever is. */
  async function earlyStop() {
    const run = start(bindingOf(agent, adapter));
    await run.open();
    await run.session.prompt(promptOf("m-stopped", "Write an essay"));
    hostRecord = structuredClone(run.persisted().at(-1)!);
    await appendFile(file, claudeEntry(HEAD, "a1", "user", "Write an essay"));
    agent.agent_status = "working";
    agent.state_change_seq = 2;
    await run.session.live.reconcile();
    await run.session.interrupt("stop");
    agent.agent_status = "idle";
    agent.state_change_seq = 3;
    agent.completion_seq = 2;
    await run.session.live.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await run.session.live.reconcile();
    expect(run.session.state.settledWorkingHead).toBe(HEAD);
    expect(entries()).toEqual([{ chainHead: HEAD }]);
    submitted.length = 0;
    return run;
  }

  /** Close the session and build a new one from nothing but what outlives the plugin process. */
  function reload(run: ReturnType<typeof start>) {
    run.session.close();
    return start(parseBinding(structuredClone(hostRecord!), adapter));
  }

  return { agent, state, file, submitted, entries, stateDir, earlyStop, reload };
}

type Rig = Awaited<ReturnType<typeof rig>>;

const promptOf = (id: string, text: string): ProviderPrompt => ({
  clientMessageId: id,
  delivery: "auto",
  input: { type: "message", content: [{ type: "text", text }] },
});

const resultOf = (events: ProviderEvent[], id: string) =>
  events.flatMap((e) => (e.type === "session.prompt_result" && e.clientMessageId === id ? [e.result] : []));

async function expectRefused(
  run: { session: MuxHarnessSession; events: ProviderEvent[] },
  submitted: string[],
  message: unknown = REFUSED,
) {
  await run.session.prompt(promptOf("m-next", "Reply with OK2"));
  expect(resultOf(run.events, "m-next")).toMatchObject([{ type: "failed", error: { code: "not_written", message } }]);
  expect(submitted).toEqual([]);
}

describe("a settled head across a plugin reload (#658)", () => {
  it("sends once after early Stop and reload, keeps the chat on the follow-up branch, and forgets the head", async () => {
    const t = await rig();
    const run = t.reload(await t.earlyStop());
    await run.open();
    expect(run.events.some((e) => e.type === "session.notice" && e.notice.id === "turn-state-unknown")).toBe(false);

    await run.session.prompt(promptOf("m-next", "Reply with OK2"));
    expect(resultOf(run.events, "m-next")).toMatchObject([{ type: "turn" }]);
    expect(t.submitted).toEqual(["Reply with OK2"]);
    expect(t.entries()).toEqual([]);

    await appendFile(t.file, claudeEntry("u-next", "a1", "user", "Reply with OK2") + claudeEntry("a-next", "u-next", "assistant", "OK2"));
    await run.session.live.reconcile();
    expect(run.session.state.outcome).toBe("active");
  });

  it("keeps the head through a second reload with nothing sent in between", async () => {
    const t = await rig();
    const run = t.reload(await t.earlyStop());
    await run.open();

    const again = t.reload(run);
    await again.open();
    await again.session.prompt(promptOf("m-next", "Reply with OK2"));
    expect(t.submitted).toEqual(["Reply with OK2"]);
  });

  it("stays refused when a message typed while the plugin was down moved the head", async () => {
    const t = await rig();
    const stopped = await t.earlyStop();
    stopped.session.close();
    // The status still reads idle: the transcript alone has to show that this is another turn.
    await appendFile(t.file, claudeEntry("u-terminal", "a1", "user", "Typed in the terminal"));
    const run = t.reload(stopped);
    await run.open();
    expect(t.entries()).toEqual([]);
    await expectRefused(run, t.submitted);
  });

  it.each(["working", "blocked"] as const)("drops the head when the first status read is %s", async (status) => {
    const t = await rig();
    const stopped = await t.earlyStop();
    t.agent.agent_status = status;
    const run = t.reload(stopped);
    await run.open();
    expect(run.session.state.settledWorkingHead).toBeNull();
    expect(t.entries()).toEqual([]);
    await expectRefused(run, t.submitted, expect.any(String));

    // Cleared stays cleared: the next reload finds the same idle pane and transcript and still refuses.
    t.agent.agent_status = "idle";
    const again = t.reload(run);
    await again.open();
    await expectRefused(again, t.submitted);
  });

  // The send and settings gates read the transcript right after validating, with no status reconcile in between.
  it.each(["working", "blocked"] as const)("drops an undecided head when a gate's own read finds the agent %s", async (status) => {
    const t = await rig();
    const stopped = await t.earlyStop();
    t.agent.agent_status = "unknown";
    const run = t.reload(stopped);
    await run.open();
    t.agent.agent_status = status;
    await run.session.validateAgent();
    await run.session.live.readTranscript();
    expect(run.session.state.settledWorkingHead).toBeNull();
    expect(t.entries()).toEqual([]);
  });

  it("drops a restored head as soon as the agent works again", async () => {
    const t = await rig();
    const run = t.reload(await t.earlyStop());
    await run.open();
    expect(run.session.state.settledWorkingHead).toBe(HEAD);
    t.agent.agent_status = "working";
    await run.session.live.reconcile();
    expect(run.session.state.settledWorkingHead).toBeNull();
    expect(t.entries()).toEqual([]);
  });

  it("freezes as before, sending nothing, when the process itself was replaced", async () => {
    const t = await rig();
    const stopped = await t.earlyStop();
    t.state.instanceId = "200:2";
    const run = t.reload(stopped);
    await run.open();
    expect(run.session.state.outcome).toBe("readonly");
    await expectRefused(run, t.submitted, expect.any(String));
  });

  it.each([
    ["another process instance", { occupant: { pid: 200, tty: "/dev/ttys001", instanceId: "200:0" } }],
    ["another conversation", { sessionRef: { kind: "id" as const, value: "another-session" } }],
  ])("does not find a head for %s", async (_name, change) => {
    const t = await rig();
    const stopped = await t.earlyStop();
    const run = t.reload(stopped);
    Object.assign(run.session.state.binding, change);
    run.session.state.process = { pid: 200 } as never;
    run.session.state.status = "idle";
    restoreSettledWorkingHead(run.session, { turnState: "working", chainHead: HEAD } as TranscriptSnapshot);
    expect(run.session.state.settledWorkingHead).toBeNull();
    expect(t.entries()).toEqual([{ chainHead: HEAD }]);
  });

  it.each([
    ["missing", null],
    ["not JSON", "u-stopped"],
    ["JSON null", "null"],
    ["without a head", "{}"],
    ["of the wrong type", '{"chainHead":1}'],
  ])("refuses as before when the saved file is %s", async (_name, content) => {
    const t = await rig();
    const stopped = await t.earlyStop();
    const file = join(t.stateDir, readdirSync(t.stateDir)[0]!);
    if (content === null) await rm(file);
    else await writeFile(file, content);
    const run = t.reload(stopped);
    await run.open();
    expect(run.session.state.outcome).toBe("active");
    await expectRefused(run, t.submitted);
  });

  it.each([
    ["a transcript read with no turn state", (t: Rig, broken: boolean) => { t.state.transcriptBroken = broken; }],
    ["an unknown agent status", (t: Rig, broken: boolean) => { t.agent.agent_status = broken ? "unknown" : "idle"; }],
  ])("stays refused on %s, and restores once it can be read", async (_name, set) => {
    const t = await rig();
    const stopped = await t.earlyStop();
    set(t, true);
    const run = t.reload(stopped);
    await run.open();
    expect(run.session.state.settledWorkingHead).toBeNull();
    await expectRefused(run, t.submitted, expect.any(String));
    set(t, false);
    await run.session.prompt(promptOf("m-later", "Reply with OK2"));
    expect(t.submitted).toEqual(["Reply with OK2"]);
  });

  it("removes the saved head when the chat rebinds to a new session", async () => {
    const t = await rig();
    const run = await t.earlyStop();
    await run.session.rebindSessionRef({ kind: "id", value: "another-session" });
    expect(t.entries()).toEqual([]);
  });

  it("keeps only the newest entries, and uninstall removes them", async () => {
    const state = join(dir, "xdg", "paseo-mux");
    const store = new SettledHeadStore(state);
    for (let i = 0; i < 140; i++) store.set(`key-${i}`, `head-${i}`);
    expect(readdirSync(state)).toHaveLength(128);
    expect(store.get("key-139")).toBe("head-139");

    cleanupStateDirs({ env: { XDG_STATE_HOME: join(dir, "xdg") }, home: join(dir, "home") });
    expect(() => readdirSync(state)).toThrow();
  });
});

/** The head a long-lived reader and a fresh one report, before and after a message is added to the same transcript. */
async function heads(open: () => TranscriptReader, file: string, appended: string) {
  const live = open();
  const read = async (reader: TranscriptReader): Promise<TranscriptSnapshot> => reader.snapshot();
  try {
    const before = await read(live);
    const reloaded = open();
    const fresh = await read(reloaded);
    reloaded.close();
    await appendFile(file, appended);
    const after = open();
    const next = await read(after);
    after.close();
    return { before: before.chainHead, fresh: fresh.chainHead, next: next.chainHead, live: (await read(live)).chainHead, seen: before.chainIds };
  } finally {
    live.close();
  }
}

describe("adapters that may keep a settled head", () => {
  it("are those whose heads hold across a fresh read and are not issued again", () => {
    expect([claudeAdapter, codexAdapter, piAdapter].map((a) => a.durableChainHead)).toEqual([true, true, true]);
    // agy numbers heads by counting rows with the same step, which a rewritten transcript would restart.
    expect(agyAdapter.durableChainHead).toBeUndefined();
  });

  it.each([
    [
      "claude",
      claudeEntry("u1", null, "user", "Same words"),
      claudeEntry("u2", null, "user", "Same words"),
      (path: string) => openClaudeTranscript({ path, nativeSessionKey: "k", resolved: true }),
    ],
    [
      "codex",
      line({ type: "session_meta", payload: { id: "c" } }) + line({ type: "event_msg", payload: { type: "user_message", message: "Same words" } }),
      // Identical down to the missing native id: only the position tells them apart.
      line({ type: "event_msg", payload: { type: "user_message", message: "Same words" } }),
      (path: string) => openCodexTranscript({ path, nativeSessionKey: "k" }),
    ],
    [
      "pi",
      line({ type: "session", version: 3, id: "p", timestamp: "2026-12-27T01:00:00.000Z", cwd: "/w" })
        + line({ type: "message", id: "aaaa0001", parentId: null, timestamp: "2026-12-27T01:00:01.000Z", message: { role: "user", content: "Same words" } }),
      line({ type: "message", id: "aaaa0002", parentId: null, timestamp: "2026-12-27T01:00:02.000Z", message: { role: "user", content: "Same words" } }),
      (path: string) => openPiTranscript({ path, nativeSessionKey: path }),
    ],
  ])("%s", async (_name, initial, appended, open) => {
    const file = join(dir, "t.jsonl");
    await writeFile(file, initial);
    const got = await heads(() => open(file), file, appended);
    expect(got.before).not.toBeNull();
    expect(got.fresh).toBe(got.before);
    expect(got.seen).not.toContain(got.next);
    expect(got.live).toBe(got.next);
  });
});
