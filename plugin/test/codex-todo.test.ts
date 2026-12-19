import { describe, expect, it } from "vitest";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import {
  codexTimelineSnapshot,
  createCodexTimelineState,
  foldCodexTimeline,
} from "../server/harness/codex/timeline-fold.js";
import { mapCodexRecordsToProviderItems } from "../server/harness/codex/to-provider-items.js";
import {
  createCodexIncrementalParser,
  parseCodexSnapshot,
} from "../server/harness/codex/transcript.js";
import { parseJsonlRecords } from "../server/harness/jsonl-tail.js";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

function assertIncrementalParity(lines: readonly string[], namespace: string): void {
  const parser = createCodexIncrementalParser({ namespace });
  const state = parser.createState({ path: "/tmp/codex-todo.jsonl" });
  for (let i = 0; i < lines.length; i++) {
    parser.fold(state, [lines[i]!], i, { path: "/tmp/codex-todo.jsonl" });
    expect(parser.toSnapshot(state, { path: "/tmp/codex-todo.jsonl" })).toEqual(
      parseCodexSnapshot(lines.slice(0, i + 1), { namespace }),
    );
  }
}

describe("codex update_plan and plan_update todo mapping", () => {
  it("maps function_call:update_plan to native todo items, silently consumes paired output, and tracks hasPendingToolCalls", () => {
    const lines = [
      line({
        timestamp: "2026-12-19T08:00:00.000Z",
        ordinal: 0,
        type: "session_meta",
        payload: { id: "sess-plan-1" },
      }),
      line({
        timestamp: "2026-12-19T08:00:01.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "task_started", turn_id: "t1" },
      }),
      line({
        timestamp: "2026-12-19T08:00:02.000Z",
        ordinal: 2,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call-plan-1",
          name: "update_plan",
          arguments: JSON.stringify({
            explanation: "Initial plan",
            plan: [
              { step: "Inspect files", status: "completed" },
              { step: "  Implement todo mapping  ", status: "in_progress" },
              { step: "Run verification", status: "pending" },
              { step: "Unknown status step", status: "blocked" },
              { step: "   ", status: "pending" },
              null,
            ],
          }),
        },
      }),
      line({
        timestamp: "2026-12-19T08:00:02.100Z",
        ordinal: 3,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-plan-1",
          output: "Plan updated",
        },
      }),
      line({
        timestamp: "2026-12-19T08:00:03.000Z",
        ordinal: 4,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call-plan-2",
          name: "UPDATE_PLAN",
          arguments: JSON.stringify({
            plan: [
              { step: "Inspect files", status: "completed" },
              { step: "Implement todo mapping", status: "completed" },
              { step: "Run verification", status: "in_progress" },
            ],
          }),
        },
      }),
      line({
        timestamp: "2026-12-19T08:00:03.100Z",
        ordinal: 5,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-plan-2",
          output: JSON.stringify({ output: "Plan updated", metadata: { exit_code: 0 } }),
        },
      }),
      line({
        timestamp: "2026-12-19T08:00:04.000Z",
        ordinal: 6,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t1" },
      }),
    ];

    // Mid-call (before function_call_output): hasPendingToolCalls must be true in both batch and incremental paths.
    const midRecords = parseJsonlRecords(lines.slice(0, 3));
    const midBatch = mapCodexRecordsToProviderItems(midRecords, "codex:sess-plan-1");
    expect(midBatch.hasPendingToolCalls).toBe(true);
    const foldState = createCodexTimelineState("codex:sess-plan-1");
    foldCodexTimeline(foldState, midRecords);
    expect(codexTimelineSnapshot(foldState)).toEqual(midBatch);

    // Immediately after function_call_output: hasPendingToolCalls must drop to false with zero tool_call items.
    const afterOutputRecords = parseJsonlRecords(lines.slice(0, 4));
    const afterOutputBatch = mapCodexRecordsToProviderItems(afterOutputRecords, "codex:sess-plan-1");
    expect(afterOutputBatch.hasPendingToolCalls).toBe(false);
    expect(afterOutputBatch.items).toHaveLength(1);
    expect(afterOutputBatch.items[0]).toEqual({
      type: "todo",
      id: 'codex:sess-plan-1:[2,"todo","call-plan-1"]',
      items: [
        { id: "0", text: "Inspect files", status: "completed", completed: true },
        { id: "1", text: "Implement todo mapping", status: "in_progress", completed: false },
        { id: "2", text: "Run verification", status: "pending", completed: false },
        { id: "3", text: "Unknown status step", status: "pending", completed: false },
      ],
    });
    expect(afterOutputBatch.timestamps['codex:sess-plan-1:[2,"todo","call-plan-1"]']).toBe(
      "2026-12-19T08:00:02.000Z",
    );

    // Full rollout: two distinct todo items, zero tool_call items, idle turn state.
    const snap = parseCodexSnapshot(lines, { namespace: "codex:sess-plan-1" });
    expect(snap.turnState).toBe("idle");
    expect(snap.items).toEqual([
      {
        type: "todo",
        id: 'codex:sess-plan-1:[2,"todo","call-plan-1"]',
        items: [
          { id: "0", text: "Inspect files", status: "completed", completed: true },
          { id: "1", text: "Implement todo mapping", status: "in_progress", completed: false },
          { id: "2", text: "Run verification", status: "pending", completed: false },
          { id: "3", text: "Unknown status step", status: "pending", completed: false },
        ],
      },
      {
        type: "todo",
        id: 'codex:sess-plan-1:[4,"todo","call-plan-2"]',
        items: [
          { id: "0", text: "Inspect files", status: "completed", completed: true },
          { id: "1", text: "Implement todo mapping", status: "completed", completed: true },
          { id: "2", text: "Run verification", status: "in_progress", completed: false },
        ],
      },
    ]);

    // Compact timeline must preserve todo items unfolded even alongside foldable tool calls.
    const compacted = compactTimelineSnapshot({
      items: [
        {
          type: "tool_call",
          id: "codex:sess-plan-1:shell-1",
          callId: "codex:sess-plan-1:shell-1",
          name: "shell",
          detail: { type: "shell", command: "ls" },
          status: "completed",
          error: null,
        },
        ...snap.items,
      ],
      timestamps: snap.timestamps,
      chainHead: snap.chainHead,
      chainIds: snap.chainIds,
      extendsPrevious: () => false,
      turnState: snap.turnState,
    });
    expect(compacted.items.map((item) => item.type)).toEqual(["plugin", "todo", "todo"]);
    expect(compacted.items.slice(1)).toEqual(snap.items);

    assertIncrementalParity(lines, "codex:sess-plan-1");
  });

  it("handles standalone event_msg:plan_update and deduplicates against function_call:update_plan in either order", () => {
    const planA = [
      { step: "Audit schema", status: "completed" },
      { step: "Patch codex mapper", status: "in_progress" },
    ];
    const planB = [
      { step: "Audit schema", status: "completed" },
      { step: "Patch codex mapper", status: "completed" },
    ];
    const planStandalone = [{ step: "Standalone mirror plan", status: "pending" }];

    const lines = [
      line({ timestamp: "2026-12-19T08:10:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      // Order 1: function_call first, then mirrored event_msg:plan_update (normal Codex order)
      line({
        timestamp: "2026-12-19T08:10:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: { type: "function_call", call_id: "c1", name: "update_plan", arguments: JSON.stringify({ plan: planA }) },
      }),
      line({
        timestamp: "2026-12-19T08:10:01.050Z",
        ordinal: 2,
        type: "event_msg",
        payload: { type: "plan_update", explanation: "mirror", plan: planA },
      }),
      line({
        timestamp: "2026-12-19T08:10:01.100Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c1", output: "Plan updated" },
      }),
      // Order 2: event_msg:plan_update BEFORE function_call:update_plan
      line({
        timestamp: "2026-12-19T08:10:02.000Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "plan_update", plan: planB },
      }),
      line({
        timestamp: "2026-12-19T08:10:02.050Z",
        ordinal: 5,
        type: "response_item",
        payload: { type: "function_call", call_id: "c2", name: "update_plan", arguments: JSON.stringify({ plan: planB }) },
      }),
      line({
        timestamp: "2026-12-19T08:10:02.100Z",
        ordinal: 6,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c2", output: "Plan updated" },
      }),
      // Standalone event_msg:plan_update without matching function_call + empty event_msg:plan_update (ignored)
      line({
        timestamp: "2026-12-19T08:10:03.000Z",
        ordinal: 7,
        type: "event_msg",
        payload: { type: "plan_update", plan: planStandalone },
      }),
      line({
        timestamp: "2026-12-19T08:10:03.100Z",
        ordinal: 8,
        type: "event_msg",
        payload: { type: "plan_update", plan: [] },
      }),
      line({ timestamp: "2026-12-19T08:10:04.000Z", ordinal: 9, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:dedup" });
    expect(snap.items).toEqual([
      {
        type: "todo",
        id: 'codex:dedup:[1,"todo","c1"]',
        items: [
          { id: "0", text: "Audit schema", status: "completed", completed: true },
          { id: "1", text: "Patch codex mapper", status: "in_progress", completed: false },
        ],
      },
      {
        type: "todo",
        id: 'codex:dedup:[5,"todo","c2"]',
        items: [
          { id: "0", text: "Audit schema", status: "completed", completed: true },
          { id: "1", text: "Patch codex mapper", status: "completed", completed: true },
        ],
      },
      {
        type: "todo",
        id: 'codex:dedup:[7,"todo-event"]',
        items: [{ id: "0", text: "Standalone mirror plan", status: "pending", completed: false }],
      },
    ]);
    // Tombstoned mirror timestamp must not remain in timestamps
    expect(snap.timestamps['codex:dedup:[4,"todo-event"]']).toBeUndefined();
    expect(snap.timestamps['codex:dedup:[5,"todo","c2"]']).toBe("2026-12-19T08:10:02.050Z");
    expect(snap.timestamps['codex:dedup:[7,"todo-event"]']).toBe("2026-12-19T08:10:03.000Z");

    assertIncrementalParity(lines, "codex:dedup");
  });

  it("deduplicates event_msg:plan_update across an adjacent turn boundary", () => {
    const plan = [{ step: "Cross-turn step", status: "in_progress" }];
    const lines = [
      line({ timestamp: "2026-12-19T08:15:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({ timestamp: "2026-12-19T08:15:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "plan_update", plan } }),
      line({ timestamp: "2026-12-19T08:15:02.000Z", ordinal: 2, type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
      line({
        timestamp: "2026-12-19T08:15:03.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "function_call", call_id: "c-cross", name: "update_plan", arguments: JSON.stringify({ plan }) },
      }),
      line({
        timestamp: "2026-12-19T08:15:03.100Z",
        ordinal: 4,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c-cross", output: "Plan updated" },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:cross" });
    expect(snap.items).toEqual([
      {
        type: "todo",
        id: 'codex:cross:[3,"todo","c-cross"]',
        items: [{ id: "0", text: "Cross-turn step", status: "in_progress", completed: false }],
      },
    ]);
    assertIncrementalParity(lines, "codex:cross");
  });

  it("falls back to normal tool_call on malformed or empty update_plan arguments", () => {
    const lines = [
      line({ timestamp: "2026-12-19T08:20:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T08:20:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: { type: "function_call", call_id: "c-bad-json", name: "update_plan", arguments: "{not-json" },
      }),
      line({
        timestamp: "2026-12-19T08:20:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c-bad-json", output: JSON.stringify({ output: "Invalid JSON", success: false }) },
      }),
      line({
        timestamp: "2026-12-19T08:20:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "function_call", call_id: "c-empty", name: "update_plan", arguments: JSON.stringify({ plan: [] }) },
      }),
      line({
        timestamp: "2026-12-19T08:20:02.100Z",
        ordinal: 4,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c-empty", output: "Plan updated" },
      }),
      line({ timestamp: "2026-12-19T08:20:03.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:fallback" });
    expect(snap.turnState).toBe("idle");
    expect(snap.items).toHaveLength(2);
    expect(snap.items[0]).toMatchObject({
      type: "tool_call",
      name: "update_plan",
      status: "failed",
      error: "Invalid JSON",
    });
    expect(snap.items[1]).toMatchObject({
      type: "tool_call",
      name: "update_plan",
      status: "completed",
      error: null,
    });
    assertIncrementalParity(lines, "codex:fallback");
  });

  it("surfaces failed function_call_output on update_plan as a failed tool_call without keeping rejected todo", () => {
    const lines = [
      line({ timestamp: "2026-12-19T08:30:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T08:30:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c-fail-1",
          name: "update_plan",
          arguments: JSON.stringify({
            explanation: "Two in progress",
            plan: [
              { step: "Step A", status: "in_progress" },
              { step: "Step B", status: "in_progress" },
            ],
          }),
        },
      }),
      line({
        timestamp: "2026-12-19T08:30:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c-fail-1",
          output: JSON.stringify({ output: "At most one step can be in_progress", success: false }),
        },
      }),
      line({
        timestamp: "2026-12-19T08:30:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c-fail-2",
          name: "update_plan",
          arguments: JSON.stringify({ plan: [{ step: "Step C", status: "pending" }] }),
        },
      }),
      line({
        timestamp: "2026-12-19T08:30:02.100Z",
        ordinal: 4,
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c-fail-2",
          is_error: true,
          output: "Plan update rejected",
        },
      }),
      line({ timestamp: "2026-12-19T08:30:03.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:fail" });
    expect(snap.turnState).toBe("idle");
    expect(snap.items).toEqual([
      {
        type: "tool_call",
        id: 'codex:fail:[2,"tool-result","c-fail-1"]',
        callId: 'codex:fail:[2,"tool-result","c-fail-1"]',
        name: "update_plan",
        detail: {
          type: "unknown",
          input: { explanation: "Two in progress" },
          output: "At most one step can be in_progress",
        },
        status: "failed",
        error: "At most one step can be in_progress",
      },
      {
        type: "tool_call",
        id: 'codex:fail:[4,"tool-result","c-fail-2"]',
        callId: 'codex:fail:[4,"tool-result","c-fail-2"]',
        name: "update_plan",
        detail: {
          type: "unknown",
          input: {},
          output: "Plan update rejected",
        },
        status: "failed",
        error: "Plan update rejected",
      },
    ]);
    expect(snap.timestamps['codex:fail:[1,"todo","c-fail-1"]']).toBeUndefined();
    expect(snap.timestamps['codex:fail:[2,"tool-result","c-fail-1"]']).toBe("2026-12-19T08:30:01.100Z");
    expect(snap.timestamps['codex:fail:[3,"todo","c-fail-2"]']).toBeUndefined();
    expect(snap.timestamps['codex:fail:[4,"tool-result","c-fail-2"]']).toBe("2026-12-19T08:30:02.100Z");

    assertIncrementalParity(lines, "codex:fail");
  });

  it("clears pending update_plan on turn_aborted without corrupting emitted todo or leaking hasPendingToolCalls", () => {
    const lines = [
      line({ timestamp: "2026-12-19T08:40:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T08:40:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c-abort",
          name: "update_plan",
          arguments: JSON.stringify({ plan: [{ step: "In-flight step", status: "in_progress" }] }),
        },
      }),
      line({ timestamp: "2026-12-19T08:40:02.000Z", ordinal: 2, type: "event_msg", payload: { type: "turn_aborted", turn_id: "t1" } }),
    ];

    const batch = mapCodexRecordsToProviderItems(parseJsonlRecords(lines), "codex:abort");
    expect(batch.hasPendingToolCalls).toBe(false);
    expect(batch.items).toEqual([
      {
        type: "todo",
        id: 'codex:abort:[1,"todo","c-abort"]',
        items: [{ id: "0", text: "In-flight step", status: "in_progress", completed: false }],
      },
    ]);

    const snap = parseCodexSnapshot(lines, { namespace: "codex:abort" });
    expect(snap.turnState).toBe("idle");
    expect(snap.lastTurnEnd).toBe("aborted");

    assertIncrementalParity(lines, "codex:abort");
  });
});
