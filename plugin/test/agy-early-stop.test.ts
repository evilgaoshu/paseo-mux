import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import {
  agyAdapter,
  createAgyIncrementalParser,
  openAgyTranscript,
  parseAgySnapshot,
} from "../server/harness/agy/adapter.js";
import { mapAgyEntriesToProviderItems } from "../server/harness/agy/to-provider-items.js";
import { observeAgyEntries, parseAgyEntries } from "../server/harness/agy/transcript.js";
import { MuxHarnessSession } from "../server/session.js";
import { FakeBackend } from "./fake-backend.js";
import { SocketBackendClient } from "./support/socket-backend-client.js";

let tempDir: string;
let savedAgyDataDir: string | undefined;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "agy-early-stop-test-"));
  savedAgyDataDir = process.env.AGY_DATA_DIR;
  process.env.AGY_DATA_DIR = tempDir;
});

afterEach(async () => {
  if (savedAgyDataDir === undefined) delete process.env.AGY_DATA_DIR;
  else process.env.AGY_DATA_DIR = savedAgyDataDir;
  await rm(tempDir, { recursive: true, force: true });
});

function jsonl(records: Record<string, unknown>[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function makeAgyAgent(convId: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "term-agy-stop",
    name: "agy-stop-demo",
    agent: "agy",
    title: "Antigravity Stop Demo",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "agy",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:agy", agent: "agy", kind: "id", value: convId },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "pane-agy-stop",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function makeAgyProc(pid: number = process.pid): PaneProcessInfo {
  return {
    pane_id: "pane-agy-stop",
    shell_pid: pid + 1000,
    tty: "/dev/pts/1",
    foreground_process_group_id: pid,
    foreground_processes: [
      { pid, name: "agy", argv0: "/home/alice/.local/bin/agy", argv: ["/home/alice/.local/bin/agy"] },
    ],
  };
}

describe("Antigravity transcript cancel, error, and step-index rollback handling (#395)", () => {
  it("settles PLANNER_RESPONSE CANCELED (without tools) to idle/aborted while keeping unknown statuses fail-closed", () => {
    // Sanitized from real agy transcript: USER_INPUT -> PLANNER_RESPONSE(CANCELED, thinking only).
    const canceled = parseAgyEntries([
      JSON.stringify({ step_index: 58, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Inspect diff" }),
      JSON.stringify({
        step_index: 59,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        model: "gemini-4-neon-high",
        thinking: "Checking the diff...",
      }),
    ]);
    expect(observeAgyEntries(canceled)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "aborted",
      lastTurnEndId: "59",
      model: "gemini-4-neon",
      thinkingLevel: "high",
    });

    // Defensive double-L spelling.
    const cancelledUk = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "hi" }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "CANCELLED" }),
    ]);
    expect(observeAgyEntries(cancelledUk)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "aborted",
      lastTurnEndId: "2",
    });

    // Unrecognized future status MUST remain fail-closed ("unknown"), never silently idle.
    const unknownNoTools = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "hi" }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "PAUSED" }),
    ]);
    expect(observeAgyEntries(unknownNoTools)).toMatchObject({
      turnState: "unknown",
      lastTurnEnd: undefined,
      lastTurnEndId: undefined,
    });

    const unknownWithTools = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "hi" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "PAUSED",
        tool_calls: [{ name: "read_file", args: { Path: "/work/a.ts" } }],
      }),
    ]);
    expect(observeAgyEntries(unknownWithTools)).toMatchObject({
      turnState: "unknown",
      lastTurnEnd: undefined,
      lastTurnEndId: undefined,
    });
  });

  it("settles PLANNER_RESPONSE CANCELED and ERROR with tool_calls without queuing stale pending tools", () => {
    // Sanitized from real agy transcripts: PLANNER_RESPONSE(CANCELED) carrying serialized tool_calls that never ran.
    const canceledWithTools = parseAgyEntries([
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Check files" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        model: "gemini-4-neon-high",
        thinking: "Let me read the files.",
        tool_calls: [
          { name: "read_file", args: { Path: "/work/a.ts" } },
          { name: "run_command", args: { CommandLine: "git status" } },
        ],
      }),
    ]);
    expect(observeAgyEntries(canceledWithTools)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "aborted",
      lastTurnEndId: "1",
    });
    const canceledTimeline = mapAgyEntriesToProviderItems(canceledWithTools, "agy:c1");
    expect(canceledTimeline.items.filter((item) => item.type === "tool_call")).toMatchObject([
      { name: "read_file", status: "canceled", error: null },
      { name: "run_command", status: "canceled", error: null },
    ]);

    // Sanitized from real agy stream EOF error: PLANNER_RESPONSE(ERROR) with unexecuted tool_calls,
    // followed by a retry PLANNER_RESPONSE(DONE) whose GENERIC result must pair with the retry tool, not the failed one.
    const errorWithToolsAndRetry = parseAgyEntries([
      JSON.stringify({ step_index: 10, type: "USER_INPUT", status: "DONE", content: "Run check" }),
      JSON.stringify({
        step_index: 11,
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        error: "stream reading error: unexpected EOF",
        tool_calls: [{ name: "read_file", args: { Path: "/work/stale.ts" } }],
      }),
    ]);
    expect(observeAgyEntries(errorWithToolsAndRetry)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "error",
      lastTurnEndId: "11",
    });

    const retryLines = [
      ...errorWithToolsAndRetry,
      ...parseAgyEntries([
        JSON.stringify({
          step_index: 12,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "run_command", args: { CommandLine: "echo retry" } }],
        }),
        JSON.stringify({ step_index: 13, type: "GENERIC", status: "DONE", content: "retry-output" }),
        JSON.stringify({ step_index: 14, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." }),
      ]),
    ];
    const retryTimeline = mapAgyEntriesToProviderItems(retryLines, "agy:err-retry");
    const retryTools = retryTimeline.items.filter((item) => item.type === "tool_call");
    expect(retryTools).toHaveLength(2);
    expect(retryTools[0]).toMatchObject({
      name: "read_file",
      status: "failed",
      error: "stream reading error: unexpected EOF",
    });
    expect(retryTools[1]).toMatchObject({
      name: "run_command",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "echo retry", output: "retry-output" },
    });
    expect(observeAgyEntries(retryLines)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "14",
    });
  });

  it("handles GENERIC CANCELED (clearing sibling pending tools and marking canceled) and GENERIC INVALID", () => {
    // Sanitized from real agy transcript: 3 parallel tools, first finishes DONE, second gets GENERIC CANCELED,
    // third never emits a GENERIC result.
    const midBatchCancel = parseAgyEntries([
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Inspect repo" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/work/a.ts" } },
          { name: "run_command", args: { CommandLine: "sleep 30" } },
          { name: "read_file", args: { Path: "/work/b.ts" } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "file-a" }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "CANCELED",
        content: "Created At: 2026-12-04T10:55:07+08:00\nCompleted At: 2026-12-04T10:55:10+08:00\nStep was canceled",
      }),
    ]);

    expect(observeAgyEntries(midBatchCancel)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "aborted",
      lastTurnEndId: "3",
    });

    const { items } = mapAgyEntriesToProviderItems(midBatchCancel, "agy:gc");
    const tools = items.filter((item) => item.type === "tool_call");
    expect(tools[0]).toMatchObject({ name: "read_file", status: "completed", error: null });
    expect(tools[1]).toMatchObject({ name: "run_command", status: "canceled", error: null });
    expect(tools[2]).toMatchObject({ name: "read_file", status: "running", error: null });

    // GENERIC INVALID (even without explicit error field) marks tool failed and keeps turn working for model recovery.
    const invalidTool = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "run" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "INVALID", content: "invalid arguments" }),
    ]);
    expect(observeAgyEntries(invalidTool)).toMatchObject({
      turnState: "working",
      lastTurnEnd: undefined,
    });
    expect(mapAgyEntriesToProviderItems(invalidTool, "agy:inv").items[1]).toMatchObject({
      type: "tool_call",
      status: "failed",
      error: "invalid arguments",
    });
  });

  it("clears stale pendingQueue on next USER_INPUT and disambiguates rolled-back step_index identically in full and incremental parsers", () => {
    // Sanitized from real agy rollback transcripts:
    // Turn 1 starts 2 tools, only 1 finishes before interrupt; Turn 2 rolls back step_index to 0 and runs 1 tool.
    const turn1Lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "First prompt" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/work/old-1.ts" } },
          { name: "read_file", args: { Path: "/work/old-2.ts" } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "old-1-body" }),
    ];
    const turn2Lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Second prompt" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "echo fresh" } }],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "fresh-output" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "All set." }),
    ];

    const fullSnap = parseAgySnapshot([...turn1Lines, ...turn2Lines], "agy:rb");

    const inc = createAgyIncrementalParser("agy:rb");
    const incCtx = { path: "/tmp/transcript_full.jsonl" };
    const incState = inc.createState(incCtx);
    inc.fold(incState, turn1Lines, 0, incCtx);
    const snap1 = inc.toSnapshot(incState, incCtx);
    inc.fold(incState, turn2Lines, turn1Lines.length, incCtx);
    const snap2 = inc.toSnapshot(incState, incCtx);

    // Full and incremental parsers produce identical snapshots.
    expect(snap2).toEqual(fullSnap);

    // chainIds stay strictly append-only (extendsPrevious === true) with unique rolled-back entries.
    expect(snap1.chainIds).toEqual(["0:USER_INPUT", "1:PLANNER_RESPONSE", "2:GENERIC"]);
    expect(snap2.chainIds).toEqual([
      "0:USER_INPUT",
      "1:PLANNER_RESPONSE",
      "2:GENERIC",
      "0:USER_INPUT#1",
      "1:PLANNER_RESPONSE#1",
      "2:GENERIC#1",
      "3:PLANNER_RESPONSE",
    ]);
    expect(snap2.chainIds.slice(0, snap1.chainIds.length)).toEqual(snap1.chainIds);

    // User messages have unique IDs despite both carrying step_index: 0.
    const users = snap2.items.filter((item) => item.type === "user_message");
    expect(users).toEqual([
      { type: "user_message", id: 'agy:rb:[0,"user"]', messageId: "0", text: "First prompt" },
      { type: "user_message", id: 'agy:rb:[0,"user"]#1', messageId: "0#1", text: "Second prompt" },
    ]);

    // Turn 2's GENERIC result pairs with Turn 2's run_command (not Turn 1's unfinished old-2.ts read_file).
    const tools = snap2.items.filter((item) => item.type === "tool_call");
    expect(tools).toHaveLength(3);
    expect(tools[0]).toMatchObject({ name: "read_file", status: "completed", detail: { type: "read", filePath: "/work/old-1.ts" } });
    expect(tools[1]).toMatchObject({ name: "read_file", status: "running", detail: { type: "read", filePath: "/work/old-2.ts" } });
    expect(tools[2]).toMatchObject({
      id: 'agy:rb:[1,"tool",0]#1',
      name: "run_command",
      status: "completed",
      detail: { type: "shell", command: "echo fresh", output: "fresh-output" },
    });
    expect(snap2.turnState).toBe("idle");
    expect(snap2.lastTurnEnd).toBe("completed");
    expect(snap2.lastTurnEndId).toBe("3");
  });

  it("keeps incremental openAgyTranscript extendsPrevious true across rolled-back step_index appends", async () => {
    const convId = "11111111-2222-3333-4444-555555555555";
    const host = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", convId, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      fullPath,
      jsonl([
        { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Attempt 1" },
        { step_index: 1, type: "PLANNER_RESPONSE", status: "CANCELED", tool_calls: [{ name: "read_file", args: { Path: "/a" } }] },
      ]),
    );

    const reader = openAgyTranscript(
      { path: fullPath, nativeSessionKey: convId, agyRef: { kind: "id", value: convId }, agyHost: host },
      { pollMs: 50 },
    );
    try {
      const s1 = await reader.snapshot();
      expect(s1.turnState).toBe("idle");
      expect(s1.lastTurnEnd).toBe("aborted");
      expect(s1.lastTurnEndId).toBe("1");

      await appendFile(
        fullPath,
        jsonl([
          { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Attempt 2" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "OK" },
        ]),
      );
      const s2 = await reader.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(true);
      expect(s2.turnState).toBe("idle");
      expect(s2.lastTurnEnd).toBe("completed");
      expect(s2.lastTurnEndId).toBe("1#1");
    } finally {
      reader.close();
    }
  });
});

describe("MuxHarnessSession + agyAdapter early-stop & interrupt lifecycle (#395)", () => {
  async function createAgySession(
    convId: string,
    initialRecords: Record<string, unknown>[],
    options: { transcriptIdleSettleMs?: number } = {},
  ) {
    const fake = await FakeBackend.create();
    const logsDir = join(tempDir, "brain", convId, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    await mkdir(logsDir, { recursive: true });
    await writeFile(fullPath, initialRecords.length > 0 ? jsonl(initialRecords) : "");

    let currentAgent = makeAgyAgent(convId, { agent_status: "idle", state_change_seq: 1, completion_seq: 0 });
    const proc = makeAgyProc(process.pid);
    const events: ProviderEvent[] = [];

    fake.handle("agent.list", (req, sock) => {
      sock.end(`${JSON.stringify({ id: req.id, result: { type: "agent_list", agents: [currentAgent] } })}\n`);
    });
    fake.handle("pane.process_info", (req, sock) => {
      sock.end(`${JSON.stringify({ id: req.id, result: { type: "pane_process_info", process_info: proc } })}\n`);
    });
    fake.handle("agent.prompt", (req, sock) => {
      sock.end(`${JSON.stringify({ id: req.id, result: { type: "agent_prompted", agent: currentAgent } })}\n`);
    });
    fake.reply("pane.read", { type: "pane_read", read: { pane_id: "pane-agy-stop", text: "" } });
    fake.reply("pane.send_keys", { type: "keys_sent" });

    const client = new SocketBackendClient(fake.socketPath);
    const session = new MuxHarnessSession(
      `sess-${convId.slice(0, 8)}`,
      {
        harness: "agy",
        terminalId: currentAgent.terminal_id,
        agentName: currentAgent.name ?? null,
        sessionRef: { kind: "id", value: convId },
        cwd: "/work",
        submittedMessages: {},
      },
      {
        adapter: agyAdapter,
        listAgents: async (signal) => {
          const res = (await client.request("agent.list", {}, { signal })) as { agents: AgentInfo[] };
          return res.agents;
        },
        request: (method, params, opts) => client.request(method, params, opts),
        subscribe: async (subs, opts) => client.subscribe(subs, opts),
        emit: (event) => {
          events.push(event);
        },
        ...(options.transcriptIdleSettleMs !== undefined ? { transcriptIdleSettleMs: options.transcriptIdleSettleMs } : {}),
      },
    );

    await session.bind({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "req-open");
    await session.live.reconcile();

    return {
      fake,
      session,
      events,
      fullPath,
      setAgent: (overrides: Partial<AgentInfo>) => {
        currentAgent = makeAgyAgent(convId, { ...currentAgent, ...overrides });
      },
      close: async () => {
        await session.close();
        await fake.close();
      },
    };
  }

  it("cancels cleanly on PLANNER_RESPONSE CANCELED (with or without tools), releases nativeBusy, and completes rolled-back Turn 2", async () => {
    const convId = "aaaaaaaa-1111-2222-3333-444444444444";
    const rig = await createAgySession(convId, []);
    try {
      // Turn 1: send prompt, backend works, user stops, agy writes PLANNER_RESPONSE CANCELED with unexecuted tools.
      await rig.session.prompt({
        clientMessageId: "cmsg-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Check repo" }] },
      });
      await appendFile(
        rig.fullPath,
        jsonl([{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Check repo" }]),
      );
      rig.setAgent({ agent_status: "working", state_change_seq: 2 });
      await rig.session.live.reconcile();

      await rig.session.interrupt("req-stop-1");
      await appendFile(
        rig.fullPath,
        jsonl([
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "CANCELED",
            model: "gemini-4-neon-high",
            tool_calls: [{ name: "read_file", args: { Path: "/work/README.md" } }],
          },
        ]),
      );
      rig.setAgent({ agent_status: "idle", state_change_seq: 3 });
      await rig.session.live.reconcile();

      // Settled immediately as canceled with zero turn-state-unknown warning and session still active.
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.session.state.outcome).toBe("active");
      expect(
        rig.events.some((e) => e.type === "session.turn" && e.state === "canceled"),
      ).toBe(true);
      expect(
        rig.events.some((e) => e.type === "session.notice" && e.notice.id === "turn-state-unknown" && !e.notice.dismissed),
      ).toBe(false);
      // Native CANCELED settles immediately (not via idle-settle), so neither restored-prompt nor synthetic :interrupted is emitted.
      expect(rig.events.filter((e) => e.type === "session.notice" && e.notice.id === "restored-prompt")).toEqual([]);
      expect(
        rig.events.filter((e) => e.type === "timeline.item" && e.item.type === "notification"),
      ).toEqual([]);

      // Turn 2: follow-up from Paseo is admitted immediately (no agent_busy lock),
      // agy rolls back step_index to 0/1, correlates clientMessageId, and completes via native turn end.
      await rig.session.prompt({
        clientMessageId: "cmsg-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Reply OK" }] },
      });
      expect(
        rig.events.some(
          (e) => e.type === "session.prompt_result" && e.clientMessageId === "cmsg-2" && e.result.type === "turn",
        ),
      ).toBe(true);

      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Reply OK" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "OK" },
        ]),
      );
      rig.setAgent({ agent_status: "idle", state_change_seq: 4 });
      await rig.session.live.reconcile();

      // Turn 2 settled cleanly as completed (lastTurnEndId "1#1" !== baseline "1") without freezing.
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.events.some((e) => e.type === "session.turn" && e.state === "completed")).toBe(true);

      const userItems = rig.events.flatMap((e) =>
        e.type === "timeline.item" && e.item.type === "user_message"
          ? [[e.item.id, e.item.text, e.item.clientMessageId] as const]
          : [],
      );
      expect(userItems).toEqual([
        [`agy:${convId}:[0,"user"]`, "Check repo", "cmsg-1"],
        [`agy:${convId}:[0,"user"]#1`, "Reply OK", "cmsg-2"],
      ]);
    } finally {
      await rig.close();
    }
  });

  it("cancels cleanly on GENERIC CANCELED mid-tool and admits the next Paseo prompt", async () => {
    const convId = "bbbbbbbb-1111-2222-3333-444444444444";
    const rig = await createAgySession(convId, []);
    try {
      await rig.session.prompt({
        clientMessageId: "cmsg-g1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Run long command" }] },
      });
      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Run long command" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              { name: "read_file", args: { Path: "/work/a.ts" } },
              { name: "run_command", args: { CommandLine: "sleep 60" } },
            ],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "a-body" },
        ]),
      );
      rig.setAgent({ agent_status: "working", state_change_seq: 2 });
      await rig.session.live.reconcile();

      await rig.session.interrupt("req-stop-g1");
      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 3, type: "GENERIC", status: "CANCELED", content: "Step was canceled" },
        ]),
      );
      rig.setAgent({ agent_status: "idle", state_change_seq: 3 });
      await rig.session.live.reconcile();

      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.session.state.outcome).toBe("active");
      expect(rig.events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);

      await rig.session.prompt({
        clientMessageId: "cmsg-g2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Next task" }] },
      });
      expect(
        rig.events.some(
          (e) => e.type === "session.prompt_result" && e.clientMessageId === "cmsg-g2" && e.result.type === "turn",
        ),
      ).toBe(true);
    } finally {
      await rig.close();
    }
  });

  it("releases settledWorkingHead and correlates Turn 2 when early Stop leaves USER_INPUT and agy reuses the same step_index", async () => {
    const convId = "cccccccc-1111-2222-3333-444444444444";
    const rig = await createAgySession(convId, [], { transcriptIdleSettleMs: 10 });
    try {
      await rig.session.prompt({
        clientMessageId: "cmsg-u1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Aborted early" }] },
      });
      await appendFile(
        rig.fullPath,
        jsonl([{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Aborted early" }]),
      );
      rig.setAgent({ agent_status: "working", state_change_seq: 2 });
      await rig.session.live.reconcile();

      await rig.session.interrupt("req-stop-u1");
      rig.setAgent({ agent_status: "idle", state_change_seq: 3 });
      await rig.session.live.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 25));
      await rig.session.live.reconcile();

      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.session.state.settledWorkingHead).toBe("0:USER_INPUT");

      // Terminal-originated follow-up reusing step_index: 0 must advance chainHead and clear settledWorkingHead.
      await appendFile(
        rig.fullPath,
        jsonl([{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "Follow up from terminal" }]),
      );
      await rig.session.live.reconcile();
      expect(rig.session.state.snapshot?.chainHead).toBe("0:USER_INPUT#1");
      expect(rig.session.state.settledWorkingHead).toBeNull();
      expect(rig.session.state.outcome).toBe("active");

      await appendFile(
        rig.fullPath,
        jsonl([{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done" }]),
      );
      rig.setAgent({ agent_status: "idle", state_change_seq: 4 });
      await rig.session.live.reconcile();
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.session.state.outcome).toBe("active");
    } finally {
      await rig.close();
    }
  });

  it("releases nativeBusy after mid-tool interrupt without CANCELED record and keeps Turn 2 tool pairing and correlation clean", async () => {
    const convId = "dddddddd-1111-2222-3333-444444444444";
    const rig = await createAgySession(convId, [], { transcriptIdleSettleMs: 10 });
    try {
      await rig.session.prompt({
        clientMessageId: "cmsg-m1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Run two tools" }] },
      });
      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Run two tools" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              { name: "read_file", args: { Path: "/work/first.ts" } },
              { name: "run_command", args: { CommandLine: "sleep 60" } },
            ],
          },
          // Only 1 of 2 tools completed before interrupt; no CANCELED entry is written.
          { step_index: 2, type: "GENERIC", status: "DONE", content: "first-body" },
        ]),
      );
      rig.setAgent({ agent_status: "working", state_change_seq: 2 });
      await rig.session.live.reconcile();

      await rig.session.interrupt("req-stop-m1");
      rig.setAgent({ agent_status: "idle", state_change_seq: 3 });
      await rig.session.live.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 25));
      await rig.session.live.reconcile();

      // Core settledWorkingHead settles non-user tail and releases nativeBusy.
      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.session.state.settledWorkingHead).toBe("2:GENERIC");
      // Flush async discardRestoredPrompt microtasks and verify NO contradicting restored-prompt notice
      // is emitted, and ONE explicit mid-turn cancel confirmation notification is emitted (#442).
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(rig.events.filter((e) => e.type === "session.notice" && e.notice.id === "restored-prompt")).toEqual([]);
      expect(
        rig.events.flatMap((e) =>
          e.type === "timeline.item" && e.item.type === "notification" ? [e.item] : [],
        ),
      ).toEqual([
        {
          type: "notification",
          id: `agy:${convId}:[0,"user"]:interrupted`,
          level: "info",
          message: "Stopped Antigravity — turn interrupted.",
        },
      ]);

      // Follow-up from Paseo is admitted; agy rolls back step_index to 0..3.
      await rig.session.prompt({
        clientMessageId: "cmsg-m2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Run fresh tool" }] },
      });
      expect(
        rig.events.some(
          (e) => e.type === "session.prompt_result" && e.clientMessageId === "cmsg-m2" && e.result.type === "turn",
        ),
      ).toBe(true);

      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Run fresh tool" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: "echo ok" } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "ok" },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." },
        ]),
      );
      rig.setAgent({ agent_status: "idle", state_change_seq: 4 });
      await rig.session.live.reconcile();

      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.session.state.outcome).toBe("active");
      const snapTools = rig.session.state.snapshot?.items.filter((item) => item.type === "tool_call") ?? [];
      expect(snapTools[2]).toMatchObject({
        id: `agy:${convId}:[1,"tool",0]#1`,
        name: "run_command",
        status: "completed",
        detail: { type: "shell", command: "echo ok", output: "ok" },
      });
    } finally {
      await rig.close();
    }
  });

  it("keeps unknown PLANNER_RESPONSE status fail-closed while allowing PLANNER_RESPONSE CANCELED without tools", async () => {
    const convId = "eeeeeeee-1111-2222-3333-444444444444";
    const rig = await createAgySession(convId, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Early cancel" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Stopped." },
    ]);
    try {
      // CANCELED without tools is idle on open/bind and immediately admits prompts.
      await rig.session.prompt({
        clientMessageId: "cmsg-k1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Continue" }] },
      });
      expect(
        rig.events.some(
          (e) => e.type === "session.prompt_result" && e.clientMessageId === "cmsg-k1" && e.result.type === "turn",
        ),
      ).toBe(true);

      // Complete turn 2, then simulate an unrecognized future status -> must remain fail-closed ("unknown").
      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 2, type: "USER_INPUT", status: "DONE", content: "Continue" },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "OK" },
        ]),
      );
      rig.setAgent({ agent_status: "idle", state_change_seq: 2 });
      await rig.session.live.reconcile();
      expect(rig.session.state.tracker.activeTurn).toBeNull();

      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 4, type: "USER_INPUT", status: "DONE", content: "Unknown status test" },
          { step_index: 5, type: "PLANNER_RESPONSE", status: "SUSPENDED" },
        ]),
      );
      rig.setAgent({ agent_status: "idle", state_change_seq: 3 });
      await rig.session.live.reconcile();
      expect(rig.session.state.snapshot?.turnState).toBe("unknown");

      // Prompt admission must fail closed while turnState is unknown.
      await rig.session.prompt({
        clientMessageId: "cmsg-k2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Should be blocked" }] },
      });
      expect(
        rig.events.some(
          (e) => e.type === "session.prompt_result" && e.clientMessageId === "cmsg-k2" && e.result.type === "failed",
        ),
      ).toBe(true);
    } finally {
      await rig.close();
    }
  });

  it("keeps the uncertain restored-prompt notice when transcript state is unknown on mid-turn Stop (#442)", async () => {
    const convId = "ffffffff-1111-2222-3333-444444444444";
    const rig = await createAgySession(convId, [], { transcriptIdleSettleMs: 10 });
    try {
      await rig.session.prompt({
        clientMessageId: "cmsg-unk-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Run check" }] },
      });
      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Run check" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "PAUSED" },
        ]),
      );
      rig.setAgent({ agent_status: "working", state_change_seq: 2 });
      await rig.session.live.reconcile();
      expect(rig.session.state.snapshot?.turnState).toBe("unknown");

      await rig.session.interrupt("req-stop-unk");
      rig.setAgent({ agent_status: "idle", state_change_seq: 3 });
      await rig.session.live.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 25));
      await rig.session.live.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);
      expect(
        rig.events.flatMap((e) =>
          e.type === "session.notice" && e.notice.id === "restored-prompt" ? [e.notice.title] : [],
        ),
      ).toEqual(["Antigravity may not have received your message"]);
      expect(
        rig.events.filter((e) => e.type === "timeline.item" && e.item.type === "notification"),
      ).toEqual([]);
    } finally {
      await rig.close();
    }
  });

  it("emits a single cancel confirmation without restored-prompt when a terminal-initiated turn is stopped mid-turn (#442)", async () => {
    const convId = "99999999-1111-2222-3333-444444444444";
    const rig = await createAgySession(convId, [], { transcriptIdleSettleMs: 10 });
    try {
      await appendFile(
        rig.fullPath,
        jsonl([
          { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Terminal prompt" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 30" } }],
          },
        ]),
      );
      rig.setAgent({ agent_status: "working", state_change_seq: 2 });
      await rig.session.live.reconcile();
      expect(rig.session.state.pending).toBeNull();

      await rig.session.interrupt("req-stop-term");
      rig.setAgent({ agent_status: "idle", state_change_seq: 3 });
      await rig.session.live.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 25));
      await rig.session.live.reconcile();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(rig.session.state.tracker.activeTurn).toBeNull();
      expect(rig.events.some((e) => e.type === "session.turn" && e.state === "canceled")).toBe(true);
      expect(rig.events.filter((e) => e.type === "session.notice" && e.notice.id === "restored-prompt")).toEqual([]);
      expect(
        rig.events.flatMap((e) =>
          e.type === "timeline.item" && e.item.type === "notification" ? [e.item] : [],
        ),
      ).toEqual([
        {
          type: "notification",
          id: "1:PLANNER_RESPONSE:interrupted",
          level: "info",
          message: "Stopped Antigravity — turn interrupted.",
        },
      ]);
    } finally {
      await rig.close();
    }
  });
});
