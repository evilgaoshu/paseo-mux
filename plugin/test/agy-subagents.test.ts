import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaneBackendClient } from "../server/backend/composite.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { agyAdapter, parseAgySnapshot } from "../server/harness/agy/adapter.js";
import { createMuxProvider } from "../server/provider.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { mockBackendRequest } from "./fake-backend.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function j(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (!predicate()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function makeTempAgyEnv(parentId: string, cwd = "/work/agy-repo") {
  const root = await mkdtemp(join(tmpdir(), "pmx-agy-sub-"));
  tempDirs.push(root);
  const dataDir = join(root, "agy-data");
  const brainRoot = join(dataDir, "brain");
  const parentLogs = join(brainRoot, parentId, ".system_generated", "logs");
  const parentSubagents = join(brainRoot, parentId, ".system_generated", "subagents");
  await mkdir(parentLogs, { recursive: true });
  const parentPath = join(parentLogs, "transcript_full.jsonl");
  return { root, dataDir, brainRoot, parentLogs, parentSubagents, parentPath, cwd };
}

async function writeAgyChildTranscript(
  brainRoot: string,
  childId: string,
  lines: readonly string[],
  opts: { compactOnly?: boolean; partialTail?: string } = {},
): Promise<string> {
  const logsDir = join(brainRoot, childId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const file = join(logsDir, opts.compactOnly ? "transcript.jsonl" : "transcript_full.jsonl");
  await writeFile(file, `${lines.join("\n")}\n${opts.partialTail ?? ""}`);
  return file;
}

function makeAgyAgent(sessionId: string, cwd: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%2",
    name: "agy",
    agent: "agy",
    title: "Antigravity",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "agy",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:agy", agent: "agy", kind: "id", value: sessionId },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "tmux:%2",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 1,
    cwd,
    foreground_cwd: cwd,
    revision: 1,
    ...overrides,
  };
}

function makeConfig(cwd: string): ProviderSessionConfig {
  return { cwd, env: {}, mcpServers: {}, settings: {}, persist: true };
}

async function openAgySession(params: {
  sessionId: string;
  cwd: string;
  dataDir: string;
  alive?: boolean;
  agentOverrides?: Partial<AgentInfo>;
  subsessionMaxCount?: number;
  subsessionMaxItems?: number;
}) {
  const prev = process.env.AGY_DATA_DIR;
  process.env.AGY_DATA_DIR = params.dataDir;
  const agent = makeAgyAgent(params.sessionId, params.cwd, params.agentOverrides);
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("agy-main", bindingOf(agent, agyAdapter), {
    adapter: agyAdapter,
    host: { home: params.dataDir, env: { AGY_DATA_DIR: params.dataDir } },
    subsessionMaxCount: params.subsessionMaxCount,
    subsessionMaxItems: params.subsessionMaxItems,
    listAgents: async () => (params.alive === false ? [] : [agent]),
    request: mockBackendRequest(async () => ({
      type: "pane_process_info",
      process_info: {
        pane_id: agent.pane_id,
        foreground_process_group_id: process.pid,
        tty: "/dev/pts/2",
        foreground_processes: [{ pid: process.pid, name: "agy", argv: ["agy"] }],
      },
    })),
    readProcessInstanceId: async () => `pid:${process.pid}:2000`,
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (ev) => events.push(ev),
  });
  try {
    await session.open(makeConfig(params.cwd), "replay");
  } finally {
    if (prev === undefined) delete process.env.AGY_DATA_DIR;
    else process.env.AGY_DATA_DIR = prev;
  }
  const pushParentUpdate = async () => {
    if (!session.state.reader) return;
    const snap = await session.state.reader.snapshot();
    const prevSnap = session.state.snapshot;
    session.state.snapshot = snap;
    session.refreshParentSubagentItems();
    session.onSnapshot(prevSnap, snap);
  };
  return { session, events, pushParentUpdate };
}

function createdSubagentContent(childId: string, logUri?: string): string {
  return [
    "Created At: 2026-12-19T12:00:00.000Z",
    "Completed At: 2026-12-19T12:00:01.000Z",
    "Created the following subagent:",
    JSON.stringify({
      conversationId: childId,
      logAbsoluteUri: logUri ?? `file:///outside/should/be/ignored/${childId}/transcript.jsonl`,
      workspaceUris: ["file:///work/agy-repo"],
    }),
    "The subagent will send you a message when it finishes.",
  ].join("\n");
}

describe("Antigravity (agy) sub-agent timelines", () => {
  it("replays parallel & nested depth-2 sub-agents, prefers transcript_full.jsonl, ignores failed spawns, and supports multi-turn send_message resume", async () => {
    const parentId = "11111111-1111-4111-8111-111111111111";
    const child1 = "22222222-2222-4222-8222-222222222222";
    const child2 = "33333333-3333-4333-8333-333333333333";
    const grand1 = "44444444-4444-4444-8444-444444444444";
    const env = await makeTempAgyEnv(parentId);
    await mkdir(env.parentSubagents, { recursive: true });

    await writeFile(
      env.parentPath,
      `${[
        j({ type: "USER_INPUT", step_index: 0, status: "DONE", content: "<USER_REQUEST>Run parallel, nested, and invalid spawn</USER_REQUEST>" }),
        j({
          type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", model: "gemini-4-carbon-low",
          tool_calls: [
            { name: "invoke_subagent", args: { TypeName: "research", Role: "Alpha Reader", Prompt: "Read alpha.txt" } },
            { name: "invoke_subagent", args: { TypeName: "self", Role: "Nested Coordinator", Prompt: "Spawn depth-2" } },
            { name: "invoke_subagent", args: { TypeName: "general", Role: "Bad Type", Prompt: "Should fail" } },
          ],
        }),
        j({ type: "GENERIC", step_index: 2, status: "DONE", content: createdSubagentContent(child1) }),
        j({ type: "GENERIC", step_index: 3, status: "DONE", content: createdSubagentContent(child2) }),
        j({ type: "GENERIC", step_index: 4, status: "ERROR", error: 'subagent "general" not found or not allowed to be invoked' }),
        j({ type: "PLANNER_RESPONSE", step_index: 5, status: "DONE", content: "Waiting for sub-agents." }),
      ].join("\n")}\n`,
    );

    // Parent subagents/*.json with identical spawnStepIndex (3) — verifies we do NOT use spawnStepIndex to disambiguate!
    await writeFile(join(env.parentSubagents, `${child1}.json`), j({ conversationId: child1, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 3, subagentDescriptor: { typeName: "research", role: "Alpha Reader" } }));
    await writeFile(join(env.parentSubagents, `${child2}.json`), j({ conversationId: child2, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 3, subagentDescriptor: { typeName: "self", role: "Nested Coordinator" } }));

    // Child 1 messages/*.json matching step 2 + BOTH transcript.jsonl (compact) and transcript_full.jsonl (full, preferred!)
    const c1MsgDir = join(env.brainRoot, child1, ".system_generated", "messages");
    await mkdir(c1MsgDir, { recursive: true });
    await writeFile(join(c1MsgDir, "m1.json"), j({ sourceMetadata: { tool: { stepIndex: 2 } } }));
    await writeAgyChildTranscript(env.brainRoot, child1, [
      j({ type: "PLANNER_RESPONSE", step_index: 0, status: "DONE", content: "COMPACT_SHOULD_NOT_BE_USED" }),
    ], { compactOnly: true });
    const c1Full = await writeAgyChildTranscript(env.brainRoot, child1, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T12:00:01Z sender=${parentId} priority=HIGH content=Read alpha.txt now\n</SYSTEM_MESSAGE>` }),
      j({ type: "SYSTEM_MESSAGE", step_index: 1, status: "DONE", content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T12:00:01Z sender=unrelated-peer priority=LOW content=IGNORE_NON_ANCESTOR\n</SYSTEM_MESSAGE>" }),
      j({ type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", content: "ALPHA_FULL_RESULT" }),
    ]);

    // Child 2 spawns Grandchild 1 (depth-2)
    await writeAgyChildTranscript(env.brainRoot, child2, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=Delegate to depth-2\n</SYSTEM_MESSAGE>` }),
      j({ type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", tool_calls: [{ name: "invoke_subagent", args: { TypeName: "research", Role: "Gamma Reader", Prompt: "Read gamma.txt" } }] }),
      j({ type: "GENERIC", step_index: 2, status: "DONE", content: createdSubagentContent(grand1) }),
      j({ type: "PLANNER_RESPONSE", step_index: 3, status: "DONE", content: "Depth-1 done" }),
    ]);
    await writeAgyChildTranscript(env.brainRoot, grand1, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${child2} content=Read gamma.txt\n</SYSTEM_MESSAGE>` }),
      j({ type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", content: "GAMMA_RESULT" }),
    ]);

    const { session, events, pushParentUpdate } = await openAgySession({ sessionId: parentId, cwd: env.cwd, dataDir: env.dataDir });
    try {
      const childOpens = events.filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId !== "agy-main");
      expect(childOpens.map((e) => e.sessionId)).toEqual([child1, child2, grand1]);
      expect(childOpens.find((e) => e.sessionId === child1)?.capabilities).toEqual([]);
      expect(childOpens.find((e) => e.sessionId === child2)?.capabilities).toEqual(["session.subsession"]);
      expect(childOpens.find((e) => e.sessionId === grand1)?.parentSessionId).toBe(child2);
      expect(childOpens.find((e) => e.sessionId === grand1)?.capabilities).toEqual([]);

      // Child 1 read transcript_full.jsonl (NOT compact), surfaced ancestor SYSTEM_MESSAGE as user_message, and dropped non-ancestor SYSTEM_MESSAGE!
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === child1 && e.item.type === "assistant_message" && e.item.text === "ALPHA_FULL_RESULT")).toBe(true);
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === child1 && e.item.type === "assistant_message" && e.item.text === "COMPACT_SHOULD_NOT_BE_USED")).toBe(false);
      expect(events.filter((e) => e.type === "timeline.item" && e.sessionId === child1 && e.item.type === "user_message").map((e) => (e.type === "timeline.item" && e.item.type === "user_message" ? e.item.text : ""))).toEqual(["Read alpha.txt now"]);

      // All 3 completed cleanly.
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: child1, turnId: `${child1}:turn:1`, state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: child2, turnId: `${child2}:turn:1`, state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: grand1, turnId: `${grand1}:turn:1`, state: "completed" }));

      // Multi-turn send_message resume on settled Child 1 -> turn 2!
      await appendFile(env.parentPath, `${j({ type: "USER_INPUT", step_index: 6, status: "DONE", content: "<USER_REQUEST>Wake child 1</USER_REQUEST>" })}\n`);
      await pushParentUpdate();
      await appendFile(
        c1Full,
        `${[
          j({ type: "SYSTEM_MESSAGE", step_index: 3, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=Second check please\n</SYSTEM_MESSAGE>` }),
          j({ type: "PLANNER_RESPONSE", step_index: 4, status: "DONE", content: "TURN_2_RESULT" }),
        ].join("\n")}\n`,
      );
      await writeFile(join(env.parentSubagents, `${child1}.json`), j({ conversationId: child1, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 3, wake: 2 }));
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === child1 && e.turnId === `${child1}:turn:2` && e.state === "completed"));
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === child1 && e.item.type === "assistant_message" && e.item.text === "TURN_2_RESULT")).toBe(true);

      for (const ev of events) expect(() => ProviderEventSchema.parse(ev)).not.toThrow();
    } finally {
      session.close();
    }
  });

  it("keeps running agy sub-agents alive on parent Escape, honors manage_subagents kill & SUBAGENT_STATE_KILLED, tolerates half-line JSON, and flushes/cancels on freeze", async () => {
    const parentId = "55555555-5555-4555-8555-555555555555";
    const childRun = "66666666-6666-4666-8666-666666666666";
    const childKill = "77777777-7777-4777-8777-777777777777";
    const childSlow = "88888888-8888-4888-8888-888888888888";
    const env = await makeTempAgyEnv(parentId);
    await mkdir(env.parentSubagents, { recursive: true });

    await writeFile(
      env.parentPath,
      `${[
        j({ type: "USER_INPUT", step_index: 0, status: "DONE", content: "<USER_REQUEST>Spawn three</USER_REQUEST>" }),
        j({
          type: "PLANNER_RESPONSE", step_index: 1, status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { TypeName: "research", Role: "Runner" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "KillTarget" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "SlowTarget" } },
          ],
        }),
        j({ type: "GENERIC", step_index: 2, status: "DONE", content: createdSubagentContent(childRun) }),
        j({ type: "GENERIC", step_index: 3, status: "DONE", content: createdSubagentContent(childKill) }),
        j({ type: "GENERIC", step_index: 4, status: "DONE", content: createdSubagentContent(childSlow) }),
      ].join("\n")}\n`,
    );

    const runPath = await writeAgyChildTranscript(env.brainRoot, childRun, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=work fast\n</SYSTEM_MESSAGE>` }),
    ], { partialTail: '{"type":"PLANNER_RESPONSE","step_index":1' });
    await writeAgyChildTranscript(env.brainRoot, childKill, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=wait to be killed\n</SYSTEM_MESSAGE>` }),
    ]);
    await writeAgyChildTranscript(env.brainRoot, childSlow, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=still running at exit\n</SYSTEM_MESSAGE>` }),
    ]);

    const { session, events, pushParentUpdate } = await openAgySession({ sessionId: parentId, cwd: env.cwd, dataDir: env.dataDir });
    try {
      // All 3 started running (half-line JSON on childRun tolerated!).
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: childRun, state: "started" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: childKill, state: "started" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: childSlow, state: "started" }));

      // 1. Parent Escape (`onParentTurnCanceled`) MUST NOT cancel running agy sub-agents!
      session.subsessions.onParentTurnCanceled();
      await new Promise((r) => setTimeout(r, 80));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === childRun && e.state === "canceled")).toBe(false);
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === childKill && e.state === "canceled")).toBe(false);
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === childSlow && e.state === "canceled")).toBe(false);

      // 2. Explicit `manage_subagents` kill + `SUBAGENT_STATE_KILLED` cancels childKill ONLY!
      await writeFile(join(env.parentSubagents, `${childKill}.json`), j({ conversationId: childKill, state: "SUBAGENT_STATE_KILLED" }));
      await appendFile(
        env.parentPath,
        `${[
          j({ type: "PLANNER_RESPONSE", step_index: 5, status: "DONE", tool_calls: [{ name: "manage_subagents", args: { Action: "kill", ConversationId: childKill } }] }),
          j({ type: "GENERIC", step_index: 6, status: "DONE", content: "Successfully killed 1 subagent(s) and their descendants." }),
        ].join("\n")}\n`,
      );
      await pushParentUpdate();
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === childKill && e.state === "canceled"));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === childRun && e.state === "canceled")).toBe(false);

      // 3. Complete childRun's half-line JSON right before parent process exits (`freeze`):
      //    final flush emits `completed` for childRun, `canceled` (NEVER completed) for childSlow, and `session.closed` for all!
      await appendFile(runPath, ',"status":"DONE","content":"FINISHED_BEFORE_EXIT"}\n');
      session.freeze("Agent exited", "Antigravity process exited.");
      await waitFor(() => events.some((e) => e.type === "session.closed" && e.sessionId === childSlow));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: childRun, state: "completed" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: childSlow, state: "canceled" }));
      expect(events.some((e) => e.type === "session.turn" && e.sessionId === childSlow && e.state === "completed")).toBe(false);
    } finally {
      session.close();
    }
  });

  it("rejects malicious logAbsoluteUri, symlink escapes, conflicting message stepIndex, self-cycles, and enforces remote no-op, caps, 0-write routing & reopen dedup", async () => {
    const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const symChild = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const conflictChild = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const goodChild = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const cappedChild = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const env = await makeTempAgyEnv(parentId);

    // Outside secret file that malicious logAbsoluteUri and symlink point to!
    const outsideSecret = join(env.root, "secret.jsonl");
    await writeFile(outsideSecret, `${j({ type: "PLANNER_RESPONSE", step_index: 0, status: "DONE", content: "SECRET_ESCAPE" })}\n`);

    await writeFile(
      env.parentPath,
      `${[
        j({ type: "USER_INPUT", step_index: 0, status: "DONE", content: "<USER_REQUEST>Security checks</USER_REQUEST>" }),
        j({
          type: "PLANNER_RESPONSE", step_index: 1, status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { TypeName: "research", Role: "SelfCycle" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "SymlinkEscape" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "ConflictStep" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "TraversalId" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "CappedChild" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "GoodChild" } },
          ],
        }),
        j({ type: "GENERIC", step_index: 2, status: "DONE", content: createdSubagentContent(parentId, `file://${outsideSecret}`) }),
        j({ type: "GENERIC", step_index: 3, status: "DONE", content: createdSubagentContent(symChild, `file://${outsideSecret}`) }),
        j({ type: "GENERIC", step_index: 4, status: "DONE", content: createdSubagentContent(conflictChild) }),
        j({ type: "GENERIC", step_index: 5, status: "DONE", content: createdSubagentContent("../../etc/passwd", `file://${outsideSecret}`) }),
        j({ type: "GENERIC", step_index: 6, status: "DONE", content: createdSubagentContent(cappedChild) }),
        j({ type: "GENERIC", step_index: 7, status: "DONE", content: createdSubagentContent(goodChild, `file://${outsideSecret}`) }),
      ].join("\n")}\n`,
    );

    // 1. Symlink escape inside brain/<symChild>/.system_generated/logs/transcript_full.jsonl -> outsideSecret
    const symLogs = join(env.brainRoot, symChild, ".system_generated", "logs");
    await mkdir(symLogs, { recursive: true });
    await symlink(outsideSecret, join(symLogs, "transcript_full.jsonl"));

    // 2. Conflicting message stepIndex (message says step 99, parent GENERIC was step 4) -> rejected!
    await writeAgyChildTranscript(env.brainRoot, conflictChild, [
      j({ type: "PLANNER_RESPONSE", step_index: 0, status: "DONE", content: "WRONG_STEP" }),
    ]);
    const conflictMsgDir = join(env.brainRoot, conflictChild, ".system_generated", "messages");
    await mkdir(conflictMsgDir, { recursive: true });
    await writeFile(join(conflictMsgDir, "m1.json"), j({ sourceMetadata: { tool: { stepIndex: 99 } } }));

    // 3. Good child (with malicious logAbsoluteUri pointing to outsideSecret — MUST read confined brain/<goodChild>, NOT outsideSecret!)
    await writeAgyChildTranscript(env.brainRoot, goodChild, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=confined task\n</SYSTEM_MESSAGE>` }),
      j({ type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", content: "CONFINED_OK" }),
    ]);
    await writeAgyChildTranscript(env.brainRoot, cappedChild, [
      j({ type: "PLANNER_RESPONSE", step_index: 0, status: "DONE", content: "CAPPED_OUT" }),
    ]);

    // A. Remote pane MUST emit zero subsessions.
    const remote = await openAgySession({
      sessionId: parentId, cwd: env.cwd, dataDir: env.dataDir,
      agentOverrides: { terminal_id: "hc:remote-box/t2", pane_id: "hc:remote-box/p2" },
    });
    try {
      expect(remote.events.filter((e) => e.type === "session.opened" && e.sessionId !== "agy-main")).toEqual([]);
    } finally {
      remote.session.close();
    }

    // B. Local capped session (maxCount=1): ONLY goodChild opens (all 4 invalid/malicious spawns rejected, cappedChild omitted with notice),
    //    and content is CONFINED_OK (never SECRET_ESCAPE!).
    const local = await openAgySession({
      sessionId: parentId, cwd: env.cwd, dataDir: env.dataDir,
      subsessionMaxCount: 1,
    });
    try {
      const opened = local.events.filter((e): e is Extract<ProviderEvent, { type: "session.opened" }> => e.type === "session.opened" && e.sessionId !== "agy-main");
      expect(opened.map((e) => e.sessionId)).toEqual([goodChild]);
      expect(local.events.some((e) => e.type === "timeline.item" && e.sessionId === goodChild && e.item.type === "assistant_message" && e.item.text === "CONFINED_OK")).toBe(true);
      expect(JSON.stringify(local.events)).not.toContain("SECRET_ESCAPE");
      expect(local.events).toContainEqual(expect.objectContaining({ type: "session.notice", notice: expect.objectContaining({ id: "subagent-count-capped" }) }));
    } finally {
      local.session.close();
    }

    // C. Provider 0-write routing & reopen dedup on mux-agy.
    const prevEnv = process.env.AGY_DATA_DIR;
    process.env.AGY_DATA_DIR = env.dataDir;
    const reqs: Array<{ method: string }> = [];
    const agent = makeAgyAgent(parentId, env.cwd);
    const client: PaneBackendClient = {
      ping: async () => ({ type: "pong", version: "0.1.0", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      request: mockBackendRequest(async (method) => {
        reqs.push({ method });
        if (method === "agent.list") return { type: "agents", agents: [agent] };
        if (method === "pane.list") return { type: "panes", panes: [] };
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: agent.pane_id, foreground_process_group_id: process.pid, tty: "/dev/pts/2", foreground_processes: [{ pid: process.pid, name: "agy", argv: ["agy"] }] } };
        }
        return { type: "ok" };
      }),
      subscribe: () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      dispose: () => {},
    };
    const provider = createMuxProvider(agyAdapter, async () => "/tmp/agy-sub.sock", { createClient: async () => client });
    const conn = await provider.connect({ versions: [1], capabilities: [...capabilitiesFor(agyAdapter)] });
    const evs: ProviderEvent[] = [];
    conn.onEvent((e) => evs.push(e));
    try {
      const binding = bindingOf(agent, agyAdapter);
      await conn.send({
        type: "session.open", requestId: "agy-open-1", sessionId: "agy-prov-main", config: makeConfig(env.cwd),
        persistence: { version: 1, data: binding as unknown as Record<string, never> }, history: "replay",
      });
      await waitFor(() => evs.some((e) => e.type === "session.ready" && e.sessionId === "agy-prov-main"));
      reqs.length = 0;
      await conn.send({
        type: "session.prompt", sessionId: goodChild,
        prompt: { clientMessageId: "agy-cm-1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "blocked" }] } },
      });
      await conn.send({ type: "session.interrupt", requestId: "agy-int-1", sessionId: goodChild });
      await new Promise((r) => setTimeout(r, 30));
      expect(reqs.filter((r) => ["pane.send_text", "pane.send_keys", "pane.guarded_send_keys", "pane.interrupt", "agent.prompt", "agent.start"].includes(r.method))).toEqual([]);
      expect(evs).toContainEqual(expect.objectContaining({ type: "session.prompt_result", sessionId: goodChild, clientMessageId: "agy-cm-1" }));
      expect(evs).toContainEqual(expect.objectContaining({ type: "request.failed", requestId: "agy-int-1" }));

      // Reopen: deterministic IDs, no duplicates.
      await conn.send({ type: "session.close", requestId: "agy-close-1", sessionId: "agy-prov-main" });
      await new Promise((r) => setTimeout(r, 20));
      evs.length = 0;
      await conn.send({
        type: "session.open", requestId: "agy-open-2", sessionId: "agy-prov-main", config: makeConfig(env.cwd),
        persistence: { version: 1, data: binding as unknown as Record<string, never> }, history: "replay",
      });
      await waitFor(() => evs.some((e) => e.type === "session.ready" && e.sessionId === "agy-prov-main"));
      const reopened = evs.filter((e) => e.type === "session.opened" && e.sessionId !== "agy-prov-main").map((e) => (e.type === "session.opened" ? e.sessionId : ""));
      expect(reopened).toEqual([cappedChild, goodChild]);
    } finally {
      await conn.close();
      if (prevEnv === undefined) delete process.env.AGY_DATA_DIR;
      else process.env.AGY_DATA_DIR = prevEnv;
    }

    // Verify main parseAgySnapshot never leaks SYSTEM_MESSAGE as user_message by default.
    const mainSnap = parseAgySnapshot([
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", content: "<SYSTEM_MESSAGE>\n[Message] sender=abc content=HIDDEN\n</SYSTEM_MESSAGE>" }),
      j({ type: "USER_INPUT", step_index: 1, status: "DONE", content: "<USER_REQUEST>Real user</USER_REQUEST>" }),
    ], "agy:main");
    expect(mainSnap.items.filter((i) => i.type === "user_message").map((i) => i.text)).toEqual(["Real user"]);
  });

  it("matches agy linkedChildId spawns in live runner: kill without metadata touch, idle watcher stop, and parent-driven resume", async () => {
    const parentId = "91111111-1111-4111-8111-111111111111";
    const childKill = "92222222-2222-4222-8222-222222222222";
    const childResume = "93333333-3333-4333-8333-333333333333";
    const env = await makeTempAgyEnv(parentId);
    await mkdir(env.parentSubagents, { recursive: true });

    await writeFile(
      env.parentPath,
      `${[
        j({ type: "USER_INPUT", step_index: 0, status: "DONE", content: "<USER_REQUEST>Spawn two children</USER_REQUEST>" }),
        j({
          type: "PLANNER_RESPONSE", step_index: 1, status: "DONE",
          tool_calls: [
            { name: "invoke_subagent", args: { TypeName: "research", Role: "KillViaTranscriptOnly" } },
            { name: "invoke_subagent", args: { TypeName: "research", Role: "ResumeViaParentOnly" } },
          ],
        }),
        j({ type: "GENERIC", step_index: 2, status: "DONE", content: createdSubagentContent(childKill) }),
        j({ type: "GENERIC", step_index: 3, status: "DONE", content: createdSubagentContent(childResume) }),
        j({ type: "PLANNER_RESPONSE", step_index: 4, status: "DONE", content: "Both spawned." }),
      ].join("\n")}\n`,
    );

    await writeAgyChildTranscript(env.brainRoot, childKill, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", created_at: "2026-12-19T12:00:01.000Z", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=keep running\n</SYSTEM_MESSAGE>` }),
    ]);
    const resumePath = await writeAgyChildTranscript(env.brainRoot, childResume, [
      j({ type: "SYSTEM_MESSAGE", step_index: 0, status: "DONE", created_at: "2026-12-19T12:00:01.000Z", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=turn 1\n</SYSTEM_MESSAGE>` }),
      j({ type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", created_at: "2026-12-19T12:00:02.000Z", content: "TURN_1_DONE" }),
    ]);

    let watching = 0;
    const support = agyAdapter.subagents!;
    const origWatch = support.watchForNewSubagents!.bind(support);
    vi.spyOn(support, "watchForNewSubagents").mockImplementation((ctx) => {
      const stop = origWatch(ctx);
      if (stop) watching++;
      return stop ? () => { watching--; stop(); } : null;
    });
    const discoverSpy = vi.spyOn(support, "discover");

    const { session, events, pushParentUpdate } = await openAgySession({ sessionId: parentId, cwd: env.cwd, dataDir: env.dataDir });
    try {
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: childKill, state: "started" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: childResume, state: "completed" }));

      // 1. `manage_subagents kill` in parent transcript WITHOUT touching `subagents/<id>.json` cancels childKill via `applySpawnUpdates`.
      await appendFile(
        env.parentPath,
        `${[
          j({ type: "PLANNER_RESPONSE", step_index: 5, status: "DONE", tool_calls: [{ name: "manage_subagents", args: { Action: "kill", ConversationId: childKill } }] }),
          j({ type: "GENERIC", step_index: 6, status: "DONE", created_at: "2026-12-19T12:00:05.000Z", content: "Successfully killed 1 subagent(s)." }),
          j({ type: "PLANNER_RESPONSE", step_index: 7, status: "DONE", content: "Stopped worker." }),
        ].join("\n")}\n`,
      );
      await pushParentUpdate();
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === childKill && e.state === "canceled"));

      // 2. Once all agy children are settled and parent is idle, watcher MUST stop and further idle parent updates MUST NOT re-trigger discovery.
      await waitFor(() => watching === 0);
      // Let any debounced discovery scheduled while childKill was still unsettled drain before asserting zero new calls.
      await new Promise((r) => setTimeout(r, 80));
      discoverSpy.mockClear();
      await pushParentUpdate();
      await new Promise((r) => setTimeout(r, 80));
      expect(watching).toBe(0);
      expect(discoverSpy).not.toHaveBeenCalled();

      // 3. Multi-turn resume on settled childResume WITHOUT touching `subagents/<id>.json`: parent snapshot alone triggers checkForResume!
      await appendFile(
        resumePath,
        `${[
          j({ type: "SYSTEM_MESSAGE", step_index: 2, status: "DONE", created_at: "2026-12-19T12:00:10.000Z", content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=turn 2\n</SYSTEM_MESSAGE>` }),
          j({ type: "PLANNER_RESPONSE", step_index: 3, status: "DONE", created_at: "2026-12-19T12:00:11.000Z", content: "TURN_2_NO_META_TOUCH" }),
        ].join("\n")}\n`,
      );
      await appendFile(
        env.parentPath,
        `${j({ type: "PLANNER_RESPONSE", step_index: 8, status: "DONE", content: "Parent noticed reply." })}\n`,
      );
      await pushParentUpdate();
      await waitFor(() => events.some((e) => e.type === "session.turn" && e.sessionId === childResume && e.turnId === `${childResume}:turn:2` && e.state === "completed"));
      expect(events.some((e) => e.type === "timeline.item" && e.sessionId === childResume && e.item.type === "assistant_message" && e.item.text === "TURN_2_NO_META_TOUCH")).toBe(true);
    } finally {
      session.close();
    }
  });
});
