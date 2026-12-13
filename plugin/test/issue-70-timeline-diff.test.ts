import { appendFile, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderEvent, ProviderSessionConfig, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { openClaudeTranscript } from "../server/harness/claude/adapter.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import type { HarnessAdapter, TranscriptSnapshot } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { diffTimeline, emptyTimelineState, hashItem, seedTimeline } from "../server/timeline.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const dirs: string[] = [];
const sessions: MuxHarnessSession[] = [];

async function makeTmpDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function makePiSandbox(): Promise<string> {
  const root = await realpath(new URL("../node_modules/", import.meta.url));
  const dir = await mkdtemp(join(root, "issue-70-pi-timeline-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions.splice(0)) session.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeSnapshot(
  items: ProviderTimelineItem[],
  overrides: Partial<TranscriptSnapshot> = {},
): TranscriptSnapshot {
  const timestamps: Record<string, string> = {};
  for (let i = 0; i < items.length; i++) {
    timestamps[items[i]!.id] = `2026-10-01T10:00:${String(i % 60).padStart(2, "0")}.000Z`;
  }
  const chainIds = items.map((item) => item.id);
  return {
    items,
    timestamps,
    updatedAt: "2026-10-01T10:00:00.000Z",
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: "idle",
    extendsPrevious: () => true,
    ...overrides,
  };
}

function makePiHeader(id = "pi-70-session"): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T09:00:00.000Z",
    cwd: "/workspace/example",
  });
}

function makePiMessage(id: string, parentId: string | null, role: "user" | "assistant", text: string): string {
  if (role === "user") {
    return JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: "2026-01-01T09:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T09:00:02.000Z",
    message: {
      role: "assistant",
      provider: "example",
      model: "plain-chat",
      stopReason: "stop",
      content: [{ type: "text", text }],
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    },
  });
}

function makePiToolCall(id: string, parentId: string | null, toolCallId: string, command: string): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T09:00:03.000Z",
    message: {
      role: "assistant",
      provider: "example",
      model: "plain-chat",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command } }],
    },
  });
}

function makePiToolResult(id: string, parentId: string | null, toolCallId: string, output: string): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T09:00:04.000Z",
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      content: [{ type: "text", text: output }],
      isError: false,
    },
  });
}

describe("Issue #70 item 2: incremental diffTimeline and compact digests", () => {
  it("skips JSON.stringify for unchanged item references in long transcripts and only hashes new/changed items", () => {
    const baseItems: ProviderTimelineItem[] = [];
    for (let i = 0; i < 500; i++) {
      baseItems.push(
        i % 2 === 0
          ? { id: `item:${i}`, type: "user_message", text: `prompt ${i}` }
          : { id: `item:${i}`, type: "assistant_message", text: `answer ${i}` },
      );
    }
    baseItems.push({
      id: "tool:500",
      type: "tool_call",
      callId: "call-500",
      name: "bash",
      detail: { type: "shell", command: "echo hi" },
      status: "running",
      error: null,
    });

    const initial = makeSnapshot(baseItems);
    const { state } = seedTimeline(initial);
    expect(state.size).toBe(501);
    expect(emptyTimelineState().size).toBe(0);

    const stringifySpy = vi.spyOn(JSON, "stringify");

    // Append 1 new item while keeping the first 501 references intact.
    const appendedItem: ProviderTimelineItem = { id: "item:501", type: "user_message", text: "follow-up" };
    const snap2 = makeSnapshot([...baseItems, appendedItem]);
    const rows2 = diffTimeline(snap2, state, {}, {
      onEntry: (id, entry) => { state.set(id, entry); },
    });

    expect(rows2).toHaveLength(1);
    expect(rows2[0]!.item).toEqual(appendedItem);
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    // Update the in-place running tool call to completed (new object reference for that single item only).
    stringifySpy.mockClear();
    const updatedTool: ProviderTimelineItem = {
      id: "tool:500",
      type: "tool_call",
      callId: "call-500",
      name: "bash",
      detail: { type: "shell", command: "echo hi", output: "hi" },
      status: "completed",
      error: null,
    };
    const items3 = [...snap2.items];
    items3[500] = updatedTool;
    const snap3 = makeSnapshot(items3);
    const rows3 = diffTimeline(snap3, state, {}, {
      onEntry: (id, entry) => { state.set(id, entry); },
    });

    expect(rows3).toHaveLength(1);
    expect(rows3[0]!.item).toEqual(updatedTool);
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    // Next diff with no changes does zero JSON.stringify calls.
    stringifySpy.mockClear();
    const rows4 = diffTimeline(snap3, state);
    expect(rows4).toHaveLength(0);
    expect(stringifySpy).toHaveBeenCalledTimes(0);
  });

  it("does not re-emit on updatedAt or timestamp changes alone, and refreshes cached refs on cloned identical items", () => {
    const items: ProviderTimelineItem[] = [
      { id: "m:1", type: "user_message", text: "hello" },
      { id: "m:2", type: "assistant_message", text: "world" },
    ];
    const snap1 = makeSnapshot(items, { updatedAt: "2026-10-01T10:00:00.000Z" });
    const { state } = seedTimeline(snap1);

    const stringifySpy = vi.spyOn(JSON, "stringify");

    // Same refs, changed updatedAt and timestamps -> 0 rows, 0 stringify calls.
    const snap2 = makeSnapshot(items, {
      updatedAt: "2026-10-01T10:05:00.000Z",
      timestamps: { "m:1": "2026-10-01T10:05:01.000Z", "m:2": "2026-10-01T10:05:02.000Z" },
    });
    expect(diffTimeline(snap2, state)).toEqual([]);
    expect(stringifySpy).toHaveBeenCalledTimes(0);

    // Cloned identical objects (e.g., full re-read) with changed updatedAt -> still 0 emitted rows,
    // and onEntry refreshes cached object refs so a subsequent diff skips JSON.stringify again.
    const clonedItems: ProviderTimelineItem[] = items.map((item) => ({ ...item }));
    const snap3 = makeSnapshot(clonedItems, { updatedAt: "2026-10-01T10:06:00.000Z" });
    const rows3 = diffTimeline(snap3, state, {}, {
      onEntry: (id, entry) => { state.set(id, entry); },
    });
    expect(rows3).toEqual([]);
    expect(stringifySpy).toHaveBeenCalledTimes(2);

    stringifySpy.mockClear();
    const snap4 = makeSnapshot(clonedItems, { updatedAt: "2026-10-01T10:07:00.000Z" });
    expect(diffTimeline(snap4, state)).toEqual([]);
    expect(stringifySpy).toHaveBeenCalledTimes(0);
  });

  it("preserves clientMessageId correlation on user_message without re-emitting correlated rows", () => {
    const u1: ProviderTimelineItem = { id: "u:1", type: "user_message", text: "first" };
    const u2: ProviderTimelineItem = { id: "u:2", type: "user_message", text: "second" };
    const a1: ProviderTimelineItem = { id: "a:1", type: "assistant_message", text: "reply" };

    const seeded = seedTimeline(makeSnapshot([u1]), { "u:1": "client-1" });
    expect(seeded.rows[0]!.item).toMatchObject({ id: "u:1", clientMessageId: "client-1" });
    // TimelineState keeps the raw item ref (without caller-supplied clientMessageId).
    expect(seeded.state.get("u:1")!.item).toBe(u1);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const snap2 = makeSnapshot([u1, a1, u2]);
    const rows2 = diffTimeline(snap2, seeded.state, { "u:1": "client-1", "u:2": "client-2" }, {
      onEntry: (id, entry) => { seeded.state.set(id, entry); },
    });

    expect(rows2).toHaveLength(2);
    expect(rows2[0]!.item).toEqual(a1);
    expect(rows2[1]!.item).toMatchObject({ id: "u:2", text: "second", clientMessageId: "client-2" });
    // Only the 2 new items were stringified; u1 hit reference equality.
    expect(stringifySpy).toHaveBeenCalledTimes(2);

    // Subsequent diff with the same raw refs does not re-emit u1 or u2 and calls JSON.stringify 0 times.
    stringifySpy.mockClear();
    expect(diffTimeline(snap2, seeded.state, { "u:1": "client-1", "u:2": "client-2" })).toEqual([]);
    expect(stringifySpy).toHaveBeenCalledTimes(0);
  });

  it("stores compact fixed-size digests instead of retaining full serialized JSON", () => {
    const bigText = "X".repeat(20_000);
    const bigItem: ProviderTimelineItem = { id: "big:1", type: "assistant_message", text: bigText };
    const { state } = seedTimeline(makeSnapshot([bigItem]));
    const entry = state.get("big:1")!;

    expect(entry.digest).toBe(hashItem(bigItem));
    expect(entry.digest.length).toBeLessThan(64);
    expect(entry.digest).not.toContain("XXXX");

    const modified: ProviderTimelineItem = { ...bigItem, text: `${bigText}!` };
    expect(hashItem(modified)).not.toBe(entry.digest);
  });

  it("LiveSession reconcile over a long incremental Claude transcript stringifies only newly appended items", async () => {
    const dir = await makeTmpDir("issue-70-live-claude-");
    const file = join(dir, "session.jsonl");

    const lines: string[] = [];
    let prevUuid: string | null = null;
    for (let i = 0; i < 200; i++) {
      const uUuid = `u-${i}`;
      const aUuid = `a-${i}`;
      lines.push(JSON.stringify({
        type: "user",
        uuid: uUuid,
        parentUuid: prevUuid,
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: `turn ${i}` },
      }));
      lines.push(JSON.stringify({
        type: "assistant",
        uuid: aUuid,
        parentUuid: uUuid,
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: `msg-${i}`,
          model: "claude-opus-4-6",
          role: "assistant",
          content: [{ type: "text", text: `response ${i} ${"payload ".repeat(20)}` }],
          stop_reason: "end_turn",
        },
      }));
      prevUuid = aUuid;
    }
    await writeFile(file, `${lines.join("\n")}\n`);

    const agent: AgentInfo = {
      terminal_id: "term-70-1",
      pane_id: "pane-70-1",
      agent: "fake",
      name: "demo",
      agent_status: "idle",
      agent_session: { source: "herdr:fake", agent: "fake", kind: "path", value: file },
      workspace_id: "w1",
      tab_id: "t1",
      focused: true,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 0,
      completion_seq: null,
      cwd: "/work",
      revision: 0,
    };

    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      resolveTranscript: async () => ({ path: file, nativeSessionKey: "claude-70" }),
      openTranscript: (locator) => openClaudeTranscript(locator, { pollMs: 60_000 }),
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-70", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/70",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return { type: "agent_prompted", agent };
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);

    const config: ProviderSessionConfig = {
      cwd: "/work",
      env: { PASEO_AGENT_ID: "agent-70" },
      mcpServers: {},
      settings: {},
      persist: true,
    };
    await session.open(config, "skip");
    await session.live.reconcile();
    expect(session.state.timeline.size).toBe(400);

    // Append 1 new turn (2 items) and spy on JSON.stringify during reconcile.
    await appendFile(
      file,
      [
        JSON.stringify({
          type: "user",
          uuid: "u-200",
          parentUuid: prevUuid,
          timestamp: "2026-10-01T10:05:00.000Z",
          message: { role: "user", content: "new turn" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-200",
          parentUuid: "u-200",
          timestamp: "2026-10-01T10:05:01.000Z",
          message: {
            id: "msg-200",
            model: "claude-opus-4-6",
            role: "assistant",
            content: [{ type: "text", text: "new reply" }],
            stop_reason: "end_turn",
          },
        }),
      ].join("\n") + "\n",
    );

    const stringifySpy = vi.spyOn(JSON, "stringify");
    await session.live.reconcile();

    const emittedItems = events
      .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
      .map((e) => e.item);
    expect(emittedItems).toHaveLength(2);
    expect(emittedItems[0]).toMatchObject({ type: "user_message", text: "new turn" });
    expect(emittedItems[1]).toMatchObject({ type: "assistant_message", text: "new reply" });
    expect(session.state.timeline.size).toBe(402);

    // Each new item calls JSON.stringify once for its id inside foldClaudeTimeline and once for hashItem,
    // plus tiny telemetry keys — orders of magnitude below 402 historical items.
    expect(stringifySpy.mock.calls.length).toBeLessThan(15);
  });

  it("Pi incremental append preserves unchanged item object references and handles branch switches and full re-reads", async () => {
    const dir = await makePiSandbox();
    const path = join(dir, "session.jsonl");

    const lines: string[] = [makePiHeader()];
    let prevId: string | null = null;
    for (let i = 0; i < 60; i++) {
      const uid = `u-${i}`;
      const aid = `a-${i}`;
      lines.push(makePiMessage(uid, prevId, "user", `user ${i}`));
      lines.push(makePiMessage(aid, uid, "assistant", `assistant ${i}`));
      prevId = aid;
    }
    lines.push(makePiToolCall("tc-1", prevId, "call-1", "echo 1"));
    prevId = "tc-1";
    await writeFile(path, `${lines.join("\n")}\n`);
    const past = new Date(Date.now() - 10_000);
    await utimes(path, past, past);

    let liveLeaf: string | null | undefined = undefined;
    const reader = openPiTranscript(
      { path, nativeSessionKey: "pi-70", expectedSessionId: "pi-70-session" },
      { liveLeaf: () => liveLeaf },
    );

    try {
      const snap1 = await reader.snapshot();
      expect(snap1.items).toHaveLength(121);
      const { state } = seedTimeline(snap1);

      // Append a toolResult (updates tc-1 in place with a new object) + a new assistant message.
      await appendFile(
        path,
        `${makePiToolResult("tr-1", "tc-1", "call-1", "1")}\n${makePiMessage("a-60", "tr-1", "assistant", "done")}\n`,
      );
      const snap2 = await reader.snapshot();
      expect(snap2.items).toHaveLength(122);

      // All 120 earlier unchanged items keep exact object reference identity.
      for (let i = 0; i < 120; i++) {
        expect(snap2.items[i]).toBe(snap1.items[i]);
      }
      // The completed tool call got a new object reference, without mutating snap1's running item.
      expect(snap1.items[120]).toMatchObject({ type: "tool_call", status: "running" });
      expect(snap2.items[120]).toMatchObject({ type: "tool_call", status: "completed" });
      expect(snap2.items[120]).not.toBe(snap1.items[120]);

      // diffTimeline only stringifies the 2 changed/new items (completed tool + new assistant message).
      const stringifySpy = vi.spyOn(JSON, "stringify");
      const rows2 = diffTimeline(snap2, state, {}, {
        onEntry: (id, entry) => { state.set(id, entry); },
      });
      expect(rows2).toHaveLength(2);
      expect(stringifySpy).toHaveBeenCalledTimes(2);

      // Simulate a `/tree` branch switch back to an earlier node and verify rebuilt branch is exact.
      liveLeaf = "a-10";
      const snapBranch = await reader.snapshot();
      expect(snapBranch.items).toHaveLength(22);
      expect(snapBranch.chainHead).toBe("a-10");

      // Switch back to the full tip and then trigger a full re-read (rewrite/truncate).
      liveLeaf = undefined;
      const snapTip = await reader.snapshot();
      expect(snapTip.items).toHaveLength(122);

      await writeFile(
        path,
        `${makePiHeader()}\n${makePiMessage("u-reset", null, "user", "fresh")}\n`,
      );
      const snapReset = await reader.snapshot();
      expect(snapReset.items).toHaveLength(1);
      expect(snapReset.items[0]).toMatchObject({ type: "user_message", text: "fresh" });
    } finally {
      reader.close();
    }
  });
});
