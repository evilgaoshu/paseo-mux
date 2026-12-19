import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import { openClaudeTranscript, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { createClaudeTimelineState, foldClaudeTimeline } from "../server/harness/claude/to-provider-items.js";
import { parseClaudeTranscript } from "../server/harness/claude/transcript.js";
import { diffTimeline, emptyTimelineState } from "../server/timeline.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-todo-timeline-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const line = (value: unknown) => JSON.stringify(value);

function assertValidTimelineEvents(items: ReturnType<typeof parseClaudeSnapshot>["items"]): void {
  for (const item of items) {
    expect(() =>
      ProviderEventSchema.parse({
        type: "timeline.item",
        sessionId: "sess-1",
        item,
      }),
    ).not.toThrow();
  }
}

describe("Claude Code todo & task timeline mapping", () => {
  it("maps TodoWrite updates into native todo items, silently consumes successful tool_results, and supports empty clear", () => {
    const lines = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "Plan and implement auth fix" },
      }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-todo-1",
              name: "TodoWrite",
              input: {
                todos: [
                  { id: "t1", content: "Inspect auth.ts", status: "in_progress", activeForm: "Inspecting auth.ts" },
                  { id: "t2", content: "Add regression tests", status: "pending", activeForm: "Adding regression tests" },
                ],
              },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr1",
        parentUuid: "a1",
        timestamp: "2026-10-01T10:00:01.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-todo-1", content: "Todos have been modified successfully." }],
        },
      }),
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "tr1",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          id: "m2",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-todo-2",
              name: "TodoWrite",
              input: {
                todos: [
                  { id: "t1", content: "Inspect auth.ts", status: "completed" },
                  { id: "t2", content: "Add regression tests", status: "in_progress", activeForm: "Adding regression tests" },
                  { content: "Verify lint", status: "unknown-future-status" },
                ],
              },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr2",
        parentUuid: "a2",
        timestamp: "2026-10-01T10:00:02.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-todo-2", content: "Todos have been modified successfully." }],
        },
      }),
      // Clearing todos with an empty array emits an empty todo item (clears composer pill).
      line({
        type: "assistant",
        uuid: "a3",
        parentUuid: "tr2",
        timestamp: "2026-10-01T10:00:03.000Z",
        message: {
          id: "m3",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-todo-3", name: "TodoWrite", input: { todos: [] } }],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr3",
        parentUuid: "a3",
        timestamp: "2026-10-01T10:00:03.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-todo-3", content: "Todos cleared." }],
        },
      }),
      line({
        type: "assistant",
        uuid: "a4",
        parentUuid: "tr3",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: {
          id: "m4",
          role: "assistant",
          content: [{ type: "text", text: "All done." }],
          stop_reason: "end_turn",
        },
      }),
    ];

    const snapshot = parseClaudeSnapshot(lines, "claude:todo-1");
    assertValidTimelineEvents(snapshot.items);

    expect(snapshot.turnState).toBe("idle");
    expect(snapshot.items.map((item) => item.type)).toEqual([
      "user_message",
      "todo",
      "todo",
      "todo",
      "assistant_message",
    ]);
    // Zero orphan tool_call rows emitted for paired TodoWrite results.
    expect(snapshot.items.filter((item) => item.type === "tool_call")).toHaveLength(0);

    const todos = snapshot.items.filter((item) => item.type === "todo");
    expect(todos[0]).toEqual({
      type: "todo",
      id: 'claude:todo-1:["a1","todo",0]',
      items: [
        { id: "t1", text: "Inspect auth.ts", completed: false, status: "in_progress", activeForm: "Inspecting auth.ts" },
        { id: "t2", text: "Add regression tests", completed: false, status: "pending", activeForm: "Adding regression tests" },
      ],
    });
    expect(todos[1]).toEqual({
      type: "todo",
      id: 'claude:todo-1:["a2","todo",0]',
      items: [
        { id: "t1", text: "Inspect auth.ts", completed: true, status: "completed" },
        { id: "t2", text: "Add regression tests", completed: false, status: "in_progress", activeForm: "Adding regression tests" },
        { text: "Verify lint", completed: false, status: "pending" },
      ],
    });
    expect(todos[2]).toEqual({
      type: "todo",
      id: 'claude:todo-1:["a3","todo",0]',
      items: [],
    });
  });

  it("handles malformed TodoWrite inputs, TodoWrite errors, and TodoWrite interrupts cleanly", () => {
    const lines = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "Run edge cases" },
      }),
      // 1. Malformed TodoWrite (missing todos array) falls back to regular tool_call.
      line({
        type: "assistant",
        uuid: "a-malformed",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-bad", name: "TodoWrite", input: { wrong: true } }],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-malformed",
        parentUuid: "a-malformed",
        timestamp: "2026-10-01T10:00:01.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-bad", content: "Validation error", is_error: true }],
        },
      }),
      // 2. Valid TodoWrite whose tool_result fails (is_error: true) becomes a failed tool_call, not a bogus todo.
      line({
        type: "assistant",
        uuid: "a-err",
        parentUuid: "tr-malformed",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          id: "m2",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-err",
              name: "TodoWrite",
              input: { todos: [{ content: "Should not silently succeed", status: "pending" }] },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-err",
        parentUuid: "a-err",
        timestamp: "2026-10-01T10:00:02.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-err", content: "Permission denied", is_error: true }],
        },
      }),
      // 3. Valid TodoWrite whose tool_result is interrupted becomes canceled tool_call.
      line({
        type: "assistant",
        uuid: "a-int",
        parentUuid: "tr-err",
        timestamp: "2026-10-01T10:00:03.000Z",
        message: {
          id: "m3",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-int",
              name: "TodoWrite",
              input: { todos: [{ content: "Interrupted write", status: "pending" }] },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-int",
        parentUuid: "a-int",
        toolUseResult: { interrupted: true },
        timestamp: "2026-10-01T10:00:03.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-int", content: "interrupted" }],
        },
      }),
      // 4. Malformed TodoWrite (all-empty entries), malformed TaskCreate (empty subject), and malformed TaskUpdate (missing taskId) fall back to tool_call.
      line({
        type: "assistant",
        uuid: "a-bad-shapes",
        parentUuid: "tr-int",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: {
          id: "m4",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-empty-todo", name: "TodoWrite", input: { todos: [{ content: "   ", status: "pending" }] } },
            { type: "tool_use", id: "tu-empty-create", name: "TaskCreate", input: { subject: "" } },
            { type: "tool_use", id: "tu-empty-update", name: "TaskUpdate", input: { status: "completed" } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-bad-shapes",
        parentUuid: "a-bad-shapes",
        timestamp: "2026-10-01T10:00:04.100Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-empty-todo", content: "Invalid todo", is_error: true },
            { type: "tool_result", tool_use_id: "tu-empty-create", content: "Missing subject", is_error: true },
            { type: "tool_result", tool_use_id: "tu-empty-update", content: "Missing taskId", is_error: true },
          ],
        },
      }),
      // 5. Dangling TodoWrite followed by Esc interrupt marker clears pending and ends the turn cleanly.
      line({
        type: "assistant",
        uuid: "a-esc-todo",
        parentUuid: "tr-bad-shapes",
        timestamp: "2026-10-01T10:00:05.000Z",
        message: {
          id: "m5",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-esc-todo", name: "TodoWrite", input: { todos: [{ content: "Before esc", status: "pending" }] } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "int-esc-todo",
        parentUuid: "a-esc-todo",
        rowSource: "harness",
        timestamp: "2026-10-01T10:00:05.100Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
    ];

    const snapshot = parseClaudeSnapshot(lines, "claude:todo-err");
    assertValidTimelineEvents(snapshot.items);

    expect(snapshot.turnState).toBe("idle");
    expect(snapshot.lastTurnEnd).toBe("aborted");
    expect(snapshot.items.filter((item) => item.type === "todo")).toHaveLength(1);
    const tools = snapshot.items.filter((item) => item.type === "tool_call");
    expect(tools).toHaveLength(6);
    expect(tools[0]).toMatchObject({ name: "TodoWrite", callId: "tu-bad", status: "failed", error: "Validation error" });
    expect(tools[1]).toMatchObject({ name: "TodoWrite", callId: "tu-err", status: "failed", error: "Permission denied" });
    expect(tools[2]).toMatchObject({ name: "TodoWrite", callId: "tu-int", status: "canceled", error: null });
    expect(tools[3]).toMatchObject({ name: "TodoWrite", callId: "tu-empty-todo", status: "failed" });
    expect(tools[4]).toMatchObject({ name: "TaskCreate", callId: "tu-empty-create", status: "failed" });
    expect(tools[5]).toMatchObject({ name: "TaskUpdate", callId: "tu-empty-update", status: "failed" });
    // Timestamp was updated from the replaced todo id to the new tool-result id.
    expect(snapshot.timestamps['claude:todo-err:["a-err","todo",0]']).toBeUndefined();
    expect(snapshot.timestamps[tools[1]!.id]).toBe("2026-10-01T10:00:02.100Z");
  });

  it("tracks TaskCreate, TaskUpdate (in_progress/completed/deleted), and silently consumes successful TaskList", () => {
    const lines = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "Work through tasks" },
      }),
      // TaskCreate #1 with structured toolUseResult.task.id
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-c1",
              name: "TaskCreate",
              input: { subject: "Write parser", description: "Parse task tools", activeForm: "Writing parser" },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-c1",
        parentUuid: "a1",
        timestamp: "2026-10-01T10:00:01.100Z",
        toolUseResult: { task: { id: "10", subject: "Write parser" } },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-c1", content: "Task #10 created successfully: Write parser" }],
        },
      }),
      // TaskCreate #2 with text-only result ("Task #11 created...")
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "tr-c1",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          id: "m2",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-c2",
              name: "TaskCreate",
              input: { subject: "Write tests", activeForm: "Writing tests" },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-c2",
        parentUuid: "a2",
        timestamp: "2026-10-01T10:00:02.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-c2", content: "Task #11 created successfully: Write tests" }],
        },
      }),
      // TaskCreate #3 with no ID anywhere -> sequential fallback picks "12" (never colliding with 10/11!)
      line({
        type: "assistant",
        uuid: "a3",
        parentUuid: "tr-c2",
        timestamp: "2026-10-01T10:00:03.000Z",
        message: {
          id: "m3",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-c3", name: "TaskCreate", input: { subject: "Ship PR" } }],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-c3",
        parentUuid: "a3",
        timestamp: "2026-10-01T10:00:03.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-c3", content: "Created." }],
        },
      }),
      // TaskList (read-only) -> silently consumed
      line({
        type: "assistant",
        uuid: "a4",
        parentUuid: "tr-c3",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: {
          id: "m4",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-list", name: "TaskList", input: {} }],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-list",
        parentUuid: "a4",
        timestamp: "2026-10-01T10:00:04.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-list", content: "#10 [pending] Write parser" }],
        },
      }),
      // TaskUpdate: start task 10
      line({
        type: "assistant",
        uuid: "a5",
        parentUuid: "tr-list",
        timestamp: "2026-10-01T10:00:05.000Z",
        message: {
          id: "m5",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-u1",
              name: "TaskUpdate",
              input: { taskId: "10", status: "in_progress", activeForm: "Implementing parser" },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-u1",
        parentUuid: "a5",
        timestamp: "2026-10-01T10:00:05.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-u1", content: "Updated task #10 status" }],
        },
      }),
      // TaskUpdate with non-display metadata only (addBlockedBy) -> silently consumed without duplicate todo
      line({
        type: "assistant",
        uuid: "a5b",
        parentUuid: "tr-u1",
        timestamp: "2026-10-01T10:00:05.500Z",
        message: {
          id: "m5b",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-u-meta", name: "TaskUpdate", input: { taskId: "11", addBlockedBy: ["10"] } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-u-meta",
        parentUuid: "a5b",
        timestamp: "2026-10-01T10:00:05.600Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-u-meta", content: "Updated task #11 blockedBy" }],
        },
      }),
      // TaskUpdate: complete task 10 and rename subject
      line({
        type: "assistant",
        uuid: "a6",
        parentUuid: "tr-u-meta",
        timestamp: "2026-10-01T10:00:06.000Z",
        message: {
          id: "m6",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-u2",
              name: "TaskUpdate",
              input: { taskId: "10", status: "completed", subject: "Write Claude todo parser" },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-u2",
        parentUuid: "a6",
        timestamp: "2026-10-01T10:00:06.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-u2", content: "Updated task #10" }],
        },
      }),
      // TaskUpdate: delete tasks 11, 12, then 10 -> final todo has items: []
      line({
        type: "assistant",
        uuid: "a7",
        parentUuid: "tr-u2",
        timestamp: "2026-10-01T10:00:07.000Z",
        message: {
          id: "m7",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-d1", name: "TaskUpdate", input: { taskId: "11", status: "deleted" } },
            { type: "tool_use", id: "tu-d2", name: "TaskUpdate", input: { taskId: "12", status: "deleted" } },
            { type: "tool_use", id: "tu-d3", name: "TaskUpdate", input: { taskId: "10", status: "deleted" } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-d",
        parentUuid: "a7",
        timestamp: "2026-10-01T10:00:07.100Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-d1", content: "Deleted task #11" },
            { type: "tool_result", tool_use_id: "tu-d2", content: "Deleted task #12" },
            { type: "tool_result", tool_use_id: "tu-d3", content: "Deleted task #10" },
          ],
        },
      }),
      line({
        type: "assistant",
        uuid: "a8",
        parentUuid: "tr-d",
        timestamp: "2026-10-01T10:00:08.000Z",
        message: {
          id: "m8",
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          stop_reason: "end_turn",
        },
      }),
    ];

    const snapshot = parseClaudeSnapshot(lines, "claude:tasks");
    assertValidTimelineEvents(snapshot.items);

    expect(snapshot.turnState).toBe("idle");
    expect(snapshot.items.filter((item) => item.type === "tool_call")).toHaveLength(0);

    const todos = snapshot.items.filter((item) => item.type === "todo");
    expect(todos).toHaveLength(8);
    // Distinct IDs for every todo update (required by diffTimeline + replay).
    expect(new Set(todos.map((t) => t.id)).size).toBe(todos.length);

    expect(todos[0]!.items).toEqual([
      { id: "10", text: "Write parser", completed: false, status: "pending", activeForm: "Writing parser" },
    ]);
    expect(todos[1]!.items).toEqual([
      { id: "10", text: "Write parser", completed: false, status: "pending", activeForm: "Writing parser" },
      { id: "11", text: "Write tests", completed: false, status: "pending", activeForm: "Writing tests" },
    ]);
    expect(todos[2]!.items).toEqual([
      { id: "10", text: "Write parser", completed: false, status: "pending", activeForm: "Writing parser" },
      { id: "11", text: "Write tests", completed: false, status: "pending", activeForm: "Writing tests" },
      { id: "12", text: "Ship PR", completed: false, status: "pending" },
    ]);
    expect(todos[3]!.items[0]).toEqual({
      id: "10",
      text: "Write parser",
      completed: false,
      status: "in_progress",
      activeForm: "Implementing parser",
    });
    expect(todos[4]!.items[0]).toEqual({
      id: "10",
      text: "Write Claude todo parser",
      completed: true,
      status: "completed",
      activeForm: "Implementing parser",
    });
    expect(todos[5]!.items.map((i) => i.id)).toEqual(["10", "12"]);
    expect(todos[6]!.items.map((i) => i.id)).toEqual(["10"]);
    expect(todos[7]!.items).toEqual([]);
  });

  it("extracts JSON task IDs, isolates multi-block tool_results, hydrates post-compaction TaskUpdate, and surfaces Task* errors", () => {
    const lines = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "Edge cases for task tools" },
      }),
      // Two parallel TaskCreates answered in a single user message -> entry.raw.toolUseResult must not bleed across both blocks
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-j1", name: "TaskCreate", input: { subject: "JSON task" } },
            { type: "tool_use", id: "tu-j2", name: "TaskCreate", input: { subject: "Text task" } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr1",
        parentUuid: "a1",
        timestamp: "2026-10-01T10:00:01.100Z",
        toolUseResult: { task: { id: "stale-single-id" } },
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-j1", content: JSON.stringify({ task: { id: "json-1" } }) },
            { type: "tool_result", tool_use_id: "tu-j2", content: [{ type: "text", text: "Task #2 created successfully: Text task" }] },
          ],
        },
      }),
      // Failed TaskCreate, TaskUpdate, and TaskList must surface as failed tool_calls and NOT mutate tracked tasks.
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "tr1",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          id: "m2",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-fail-c", name: "TaskCreate", input: { subject: "Will fail" } },
            { type: "tool_use", id: "tu-fail-u", name: "TaskUpdate", input: { taskId: "json-1", status: "deleted" } },
            { type: "tool_use", id: "tu-fail-l", name: "TaskList", input: {} },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr2",
        parentUuid: "a2",
        timestamp: "2026-10-01T10:00:02.100Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-fail-c", content: "Create failed", is_error: true },
            { type: "tool_result", tool_use_id: "tu-fail-u", content: "Delete failed", is_error: true },
            { type: "tool_result", tool_use_id: "tu-fail-l", content: "List failed", is_error: true },
          ],
        },
      }),
      // Post-compaction TaskUpdate for an unseen task hydrated via toolUseResult.task
      line({
        type: "assistant",
        uuid: "a3",
        parentUuid: "tr2",
        timestamp: "2026-10-01T10:00:03.000Z",
        message: {
          id: "m3",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-hyd", name: "TaskUpdate", input: { taskId: "99", status: "in_progress" } }],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr3",
        parentUuid: "a3",
        timestamp: "2026-10-01T10:00:03.100Z",
        toolUseResult: { task: { id: "99", subject: "Earlier compacted task", status: "in_progress" } },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-hyd", content: "Updated task #99" }],
        },
      }),
    ];

    const snapshot = parseClaudeSnapshot(lines, "claude:task-edge");
    assertValidTimelineEvents(snapshot.items);

    const todos = snapshot.items.filter((item) => item.type === "todo");
    expect(todos).toHaveLength(3);
    expect(todos[0]!.items.map((i) => i.id)).toEqual(["json-1"]);
    expect(todos[1]!.items.map((i) => i.id)).toEqual(["json-1", "2"]);
    // Failed create/delete did NOT add "Will fail" or delete "json-1"; hydrated task 99 appended cleanly.
    expect(todos[2]!.items).toEqual([
      { id: "json-1", text: "JSON task", completed: false, status: "pending" },
      { id: "2", text: "Text task", completed: false, status: "pending" },
      { id: "99", text: "Earlier compacted task", completed: false, status: "in_progress" },
    ]);

    const failedTools = snapshot.items.filter((item) => item.type === "tool_call");
    expect(failedTools).toHaveLength(3);
    expect(failedTools.map((t) => [t.name, t.status, t.error])).toEqual([
      ["TaskCreate", "failed", "Create failed"],
      ["TaskUpdate", "failed", "Delete failed"],
      ["TaskList", "failed", "List failed"],
    ]);
  });

  it("preserves incremental foldClaudeTimeline task state across chunks, handles interrupts, and keeps todo cards unfolded in compact mode", async () => {
    const projectDir = join(dir, "projects", encodeClaudeCwd("/repo"));
    const sessionId = "incremental-claude-todo";
    const file = join(projectDir, `${sessionId}.jsonl`);
    await mkdir(projectDir, { recursive: true });

    const sequence = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Start" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-read", name: "Read", input: { file_path: "/repo/a.ts" } },
            { type: "tool_use", id: "tu-c1", name: "TaskCreate", input: { subject: "Step 1", activeForm: "Doing step 1" } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr1",
        parentUuid: "a1",
        timestamp: "2026-10-01T10:00:01.200Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-read", content: "export const a = 1;" },
            { type: "tool_result", tool_use_id: "tu-c1", content: "Task #1 created successfully: Step 1" },
          ],
        },
      }),
      // Dangling TaskCreate + Bash interrupted by user before tool_result
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "tr1",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          id: "m2",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-c-aborted", name: "TaskCreate", input: { subject: "Aborted task" } },
            { type: "tool_use", id: "tu-bash-aborted", name: "Bash", input: { command: "sleep 60" } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "int-1",
        parentUuid: "a2",
        rowSource: "harness",
        timestamp: "2026-10-01T10:00:02.500Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
      // Recovery turn updates existing task #1 from earlier chunk
      line({ type: "user", uuid: "u2", parentUuid: "int-1", timestamp: "2026-10-01T10:00:03.000Z", message: { role: "user", content: "Finish step 1" } }),
      line({
        type: "assistant",
        uuid: "a3",
        parentUuid: "u2",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: {
          id: "m3",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-u1", name: "TaskUpdate", input: { taskId: "1", status: "completed" } }],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr3",
        parentUuid: "a3",
        timestamp: "2026-10-01T10:00:04.100Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-u1", content: "Updated task #1" }],
        },
      }),
      line({
        type: "assistant",
        uuid: "a4",
        parentUuid: "tr3",
        timestamp: "2026-10-01T10:00:05.000Z",
        message: {
          id: "m4",
          role: "assistant",
          content: [{ type: "text", text: "Step 1 completed." }],
          stop_reason: "end_turn",
        },
      }),
    ];

    // Also test direct multi-chunk foldClaudeTimeline equivalence.
    const fullBranch = parseClaudeTranscript(sequence).branch;
    const chunkState = createClaudeTimelineState(`claude:${sessionId}`);
    for (const entry of fullBranch) {
      foldClaudeTimeline(chunkState, [entry]);
    }

    await writeFile(file, "");
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: sessionId }, { pollMs: 20 });
    const diffState = emptyTimelineState();
    const emittedTodoIds: string[] = [];

    try {
      const prefix: string[] = [];
      for (const entryLine of sequence) {
        prefix.push(entryLine);
        await appendFile(file, `${entryLine}\n`);
        const inc = await reader.snapshot();
        const full = parseClaudeSnapshot(prefix, `claude:${sessionId}`, inc.updatedAt);

        expect(inc.turnState).toBe(full.turnState);
        expect(inc.lastTurnEnd).toBe(full.lastTurnEnd);
        expect(inc.chainIds).toEqual(full.chainIds);
        expect(inc.items).toEqual(full.items);
        expect(inc.timestamps).toEqual(full.timestamps);

        const rows = diffTimeline(inc, diffState, {}, { onEntry: (k, v) => diffState.set(k, v) });
        for (const row of rows) {
          if (row.item.type === "todo") emittedTodoIds.push(row.item.id);
        }
      }

      const finalSnapshot = await reader.snapshot();
      expect(chunkState.items).toEqual(finalSnapshot.items);
      expect(finalSnapshot.turnState).toBe("idle");
      // Exactly 2 todo updates emitted over the live diff stream (create #1, complete #1); aborted TaskCreate never leaked.
      expect(emittedTodoIds).toHaveLength(2);
      expect(new Set(emittedTodoIds).size).toBe(2);

      const todos = finalSnapshot.items.filter((item) => item.type === "todo");
      expect(todos).toHaveLength(2);
      expect(todos[0]!.items).toEqual([
        { id: "1", text: "Step 1", completed: false, status: "pending", activeForm: "Doing step 1" },
      ]);
      expect(todos[1]!.items).toEqual([
        { id: "1", text: "Step 1", completed: true, status: "completed", activeForm: "Doing step 1" },
      ]);
      // Aborted Bash tool_call was canceled cleanly on interrupt.
      expect(
        finalSnapshot.items.find((item) => item.type === "tool_call" && item.callId === "tu-bash-aborted"),
      ).toMatchObject({ status: "canceled" });

      // Compact timeline leaves todo items unfolded.
      const compacted = compactTimelineSnapshot(finalSnapshot, { cwd: "/repo" });
      expect(compacted.items.filter((item) => item.type === "todo")).toEqual(todos);
    } finally {
      reader.close();
    }
  });
});
