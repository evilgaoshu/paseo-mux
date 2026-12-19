import { describe, expect, it } from "vitest";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import { createAgyIncrementalParser, parseAgySnapshot } from "../server/harness/agy/adapter.js";
import { mapAgyEntriesToProviderItems } from "../server/harness/agy/to-provider-items.js";
import { observeAgyEntries, parseAgyEntries } from "../server/harness/agy/transcript.js";
import type { ParsedJsonlSnapshot } from "../server/harness/jsonl-tail.js";
import type { TranscriptSnapshot } from "../server/harness/types.js";
import { diffTimeline, emptyTimelineState, seedTimeline } from "../server/timeline.js";

function toTranscriptSnapshot(snap: ParsedJsonlSnapshot): TranscriptSnapshot {
  return {
    ...snap,
    extendsPrevious: snap.extendsPrevious ?? (() => true),
  };
}

describe("Antigravity update_steps -> Paseo todo timeline mapping", () => {
  it("maps array args.steps with all 5 statuses and silently consumes paired GENERIC OK", () => {
    const entries = parseAgyEntries([
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-19T08:00:00.000Z",
        content: "Implement todo support",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T08:00:01.000Z",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: [
                { title: "Inspect transcript parser", status: "done" },
                { title: "Map update_steps to todo", status: "in_progress" },
                { title: "Add unit tests", status: "pending" },
                { title: "Touch unrelated docs", status: "skipped" },
                { title: "Run flaky e2e", status: "failed" },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-19T08:00:02.000Z",
        content: "OK",
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T08:00:03.000Z",
        content: "Plan recorded.",
      }),
    ]);

    const { items, timestamps } = mapAgyEntriesToProviderItems(entries, "agy:s1");
    const observed = observeAgyEntries(entries);

    expect(items.map((item) => item.type)).toEqual(["user_message", "todo", "assistant_message"]);
    expect(items.filter((item) => item.type === "tool_call")).toHaveLength(0);

    expect(items[1]).toEqual({
      type: "todo",
      id: 'agy:s1:[2,"todo",0]',
      items: [
        { id: "0", text: "Inspect transcript parser", status: "completed", completed: true },
        { id: "1", text: "Map update_steps to todo", status: "in_progress", completed: false },
        { id: "2", text: "Add unit tests", status: "pending", completed: false },
        { id: "3", text: "Touch unrelated docs (skipped)", status: "completed", completed: true },
        { id: "4", text: "Run flaky e2e (failed)", status: "pending", completed: false },
      ],
    });
    expect(timestamps[items[1]!.id]).toBe("2026-12-19T08:00:01.000Z");

    expect(observed.turnState).toBe("idle");
    expect(observed.lastTurnEnd).toBe("completed");
    expect(observed.lastTurnEndId).toBe("4");
  });

  it("parses JSON-stringified args.steps from compact transcript.jsonl fallback identically", () => {
    const steps = [
      { title: "Read files", status: "done" },
      { title: "Write code", status: "in_progress" },
      { title: "Verify tests", status: "pending" },
    ];
    const entries = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Do work" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "update_steps", args: { steps: JSON.stringify(steps) } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "OK" }),
    ]);

    const { items } = mapAgyEntriesToProviderItems(entries, "agy:compact");
    const observed = observeAgyEntries(entries);

    expect(items.map((item) => item.type)).toEqual(["user_message", "todo"]);
    expect(items[1]).toEqual({
      type: "todo",
      id: 'agy:compact:[2,"todo",0]',
      items: [
        { id: "0", text: "Read files", status: "completed", completed: true },
        { id: "1", text: "Write code", status: "in_progress", completed: false },
        { id: "2", text: "Verify tests", status: "pending", completed: false },
      ],
    });
    expect(observed.turnState).toBe("working");
  });

  it("preserves FIFO and ID-based queue pairing with sibling tools before and after update_steps", () => {
    const entries = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Work" }),
      // FIFO batch without tool call IDs
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/work/a.ts" } },
          { name: "update_steps", args: { steps: [{ title: "Step 1", status: "in_progress" }] } },
          { name: "run_command", args: { CommandLine: "npm test" } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "const a = 1;" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "PASS" }),
      // Out-of-order batch with explicit tool_call_id
      JSON.stringify({
        step_index: 6,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "c-todo", name: "update_steps", args: { steps: [{ title: "Step 1", status: "done" }] } },
          { id: "c-read", name: "read_file", args: { Path: "/work/b.ts" } },
        ],
      }),
      JSON.stringify({ step_index: 7, type: "GENERIC", tool_call_id: "c-read", status: "DONE", content: "const b = 2;" }),
      JSON.stringify({ step_index: 8, type: "GENERIC", tool_call_id: "c-todo", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 9, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." }),
    ]);

    const { items } = mapAgyEntriesToProviderItems(entries, "agy:pair");
    expect(items.map((item) => item.type)).toEqual([
      "user_message",
      "tool_call",
      "todo",
      "tool_call",
      "todo",
      "tool_call",
      "assistant_message",
    ]);
    expect(items[1]).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "completed",
      detail: { type: "read", filePath: "/work/a.ts", content: "const a = 1;" },
    });
    expect(items[3]).toMatchObject({
      type: "tool_call",
      name: "run_command",
      status: "completed",
      detail: { type: "shell", command: "npm test", output: "PASS" },
    });
    expect(items[5]).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "completed",
      detail: { type: "read", filePath: "/work/b.ts", content: "const b = 2;" },
    });
    expect(observeAgyEntries(entries)).toMatchObject({ turnState: "idle", lastTurnEnd: "completed" });
  });

  it("emits distinct deterministic todo IDs across sequential updates in live diffTimeline and full replay", () => {
    const chunk1 = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Start" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T08:01:00.000Z",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: [
                { title: "Step A", status: "in_progress" },
                { title: "Step B", status: "pending" },
              ],
            },
          },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "OK" }),
    ];
    const chunk2 = [
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T08:02:00.000Z",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: [
                { title: "Step A", status: "done" },
                { title: "Step B", status: "skipped" },
              ],
            },
          },
        ],
      }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", status: "DONE", content: "Finished" }),
    ];

    const parser = createAgyIncrementalParser("agy:seq");
    const path = "/tmp/transcript_full.jsonl";
    const state = parser.createState({ path });
    const diffState = emptyTimelineState();

    parser.fold(state, chunk1, 0, { path, updatedAt: "2026-12-19T08:01:00.000Z" });
    const snap1 = toTranscriptSnapshot(parser.toSnapshot(state, { path, updatedAt: "2026-12-19T08:01:00.000Z" }));
    const rows1 = diffTimeline(snap1, diffState, {}, { onEntry: (id, e) => diffState.set(id, e) });

    parser.fold(state, chunk2, chunk1.length, { path, updatedAt: "2026-12-19T08:02:00.000Z" });
    const snap2 = toTranscriptSnapshot(parser.toSnapshot(state, { path, updatedAt: "2026-12-19T08:02:00.000Z" }));
    const rows2 = diffTimeline(snap2, diffState, {}, { onEntry: (id, e) => diffState.set(id, e) });

    expect(rows1.map((r) => r.item.type)).toEqual(["user_message", "todo"]);
    expect(rows2.map((r) => r.item.type)).toEqual(["todo", "assistant_message"]);

    const todo1 = rows1[1]!.item;
    const todo2 = rows2[0]!.item;
    expect(todo1.id).toBe('agy:seq:[2,"todo",0]');
    expect(todo2.id).toBe('agy:seq:[4,"todo",0]');
    expect(todo1.id).not.toBe(todo2.id);

    // Per-step IDs remain stable across status transitions (including skipped suffix).
    if (todo1.type === "todo" && todo2.type === "todo") {
      expect(todo1.items.map((i) => i.id)).toEqual(["0", "1"]);
      expect(todo2.items.map((i) => i.id)).toEqual(["0", "1"]);
      expect(todo2.items[1]).toEqual({
        id: "1",
        text: "Step B (skipped)",
        status: "completed",
        completed: true,
      });
    }

    // Full replay produces identical snapshot items & zero spurious diffs.
    const replaySnap = toTranscriptSnapshot(
      parseAgySnapshot([...chunk1, ...chunk2], "agy:seq", "2026-12-19T08:02:00.000Z"),
    );
    const seeded = seedTimeline(replaySnap);
    expect(diffTimeline(snap2, seeded.state)).toEqual([]);
  });

  it("does not emit bogus todo on canceled or failed PLANNER_RESPONSE", () => {
    const canceled = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Go" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        tool_calls: [{ name: "update_steps", args: { steps: [{ title: "Never ran", status: "in_progress" }] } }],
      }),
    ]);
    const canceledItems = mapAgyEntriesToProviderItems(canceled, "agy:cancel").items;
    expect(canceledItems.map((i) => i.type)).toEqual(["user_message"]);
    expect(observeAgyEntries(canceled)).toMatchObject({ turnState: "idle", lastTurnEnd: "aborted" });

    const failed = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Go" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        error: "Stream interrupted",
        tool_calls: [{ name: "update_steps", args: { steps: [{ title: "Never ran", status: "pending" }] } }],
      }),
    ]);
    const failedItems = mapAgyEntriesToProviderItems(failed, "agy:fail").items;
    expect(failedItems.map((i) => i.type)).toEqual(["user_message", "error"]);
    expect(observeAgyEntries(failed)).toMatchObject({ turnState: "idle", lastTurnEnd: "error" });
  });

  it("handles GENERIC ERROR/INVALID and CANCELED paired with update_steps safely", () => {
    const failedGeneric = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Go" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "update_steps", args: { steps: "not-valid-json" } },
          { name: "read_file", args: { Path: "/work/c.ts" } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "INVALID",
        error: "Invalid steps payload",
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        content: "export const c = 3;",
      }),
    ]);

    const { items: failedItems } = mapAgyEntriesToProviderItems(failedGeneric, "agy:gfail");
    // Sibling read_file still paired cleanly with step 4; update_steps failure surfaced cleanly.
    expect(failedItems.map((i) => i.type)).toEqual(["user_message", "tool_call", "tool_call"]);
    expect(failedItems[1]).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "completed",
      detail: { type: "read", filePath: "/work/c.ts", content: "export const c = 3;" },
    });
    expect(failedItems[2]).toMatchObject({
      type: "tool_call",
      name: "update_steps",
      status: "failed",
      error: "Invalid steps payload",
    });

    const canceledGeneric = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Go" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "update_steps", args: { steps: [{ title: "Step 1", status: "pending" }] } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "CANCELED", content: "Canceled" }),
    ]);

    const { items: canceledItems } = mapAgyEntriesToProviderItems(canceledGeneric, "agy:gcancel");
    expect(canceledItems.map((i) => i.type)).toEqual(["user_message", "todo"]);
    expect(observeAgyEntries(canceledGeneric)).toMatchObject({ turnState: "idle", lastTurnEnd: "aborted" });
  });

  it("handles malformed, empty, and oversized args.steps without crashing or breaking queue pairing", () => {
    const longTitle = "x".repeat(600);
    const entries = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Edge cases" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "update_steps", args: { steps: [] } },
          { name: "update_steps", args: { steps: "[]" } },
          { name: "update_steps", args: { steps: '[{"title":"truncated' } },
          { name: "update_steps", args: { steps: '{"not":"an-array"}' } },
          { name: "update_steps", args: {} },
          { name: "update_steps", args: { steps: [null, { title: "   " }, { title: longTitle, status: "skipped" }] } },
          { name: "read_file", args: { Path: "/work/ok.ts" } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 6, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 7, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 8, type: "GENERIC", status: "DONE", content: "OK" }),
      JSON.stringify({ step_index: 9, type: "GENERIC", status: "DONE", content: "ok-content" }),
    ]);

    const { items } = mapAgyEntriesToProviderItems(entries, "agy:malformed");
    expect(items.map((i) => i.type)).toEqual(["user_message", "todo", "tool_call"]);

    const todo = items[1]!;
    expect(todo.type).toBe("todo");
    if (todo.type === "todo") {
      expect(todo.items).toHaveLength(1);
      expect(todo.items[0]!.id).toBe("2");
      expect(todo.items[0]!.status).toBe("completed");
      expect(todo.items[0]!.completed).toBe(true);
      expect(todo.items[0]!.text.endsWith("… (skipped)")).toBe(true);
      expect(todo.items[0]!.text.length).toBeLessThanOrEqual(512);
    }

    // Sibling read_file after 6 update_steps calls still paired with step 9.
    expect(items[2]).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "completed",
      detail: { type: "read", filePath: "/work/ok.ts", content: "ok-content" },
    });
  });

  it("leaves emitted todo items unfolded in compactTimelineSnapshot while folding surrounding activity", () => {
    const snapshot = parseAgySnapshot(
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Build feature" }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T08:10:00.000Z",
          thinking: "Inspecting codebase first.",
          tool_calls: [{ name: "read_file", args: { Path: "/work/index.ts" } }],
        }),
        JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "export {};" }),
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T08:10:05.000Z",
          tool_calls: [
            {
              name: "update_steps",
              args: {
                steps: [
                  { title: "Inspect", status: "done" },
                  { title: "Implement", status: "in_progress" },
                ],
              },
            },
          ],
        }),
        JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "OK" }),
        JSON.stringify({
          step_index: 6,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-19T08:10:10.000Z",
          tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
        }),
        JSON.stringify({ step_index: 7, type: "GENERIC", status: "DONE", content: "ok" }),
        JSON.stringify({ step_index: 8, type: "PLANNER_RESPONSE", status: "DONE", content: "All good." }),
      ],
      "agy:compact-view",
    );

    const compacted = compactTimelineSnapshot(toTranscriptSnapshot(snapshot), { cwd: "/work" });
    expect(compacted.items.map((item) => item.type)).toEqual([
      "user_message",
      "plugin",
      "todo",
      "plugin",
      "assistant_message",
    ]);
    expect(compacted.items[2]).toEqual({
      type: "todo",
      id: 'agy:compact-view:[4,"todo",0]',
      items: [
        { id: "0", text: "Inspect", status: "completed", completed: true },
        { id: "1", text: "Implement", status: "in_progress", completed: false },
      ],
    });
    expect(compacted.timestamps['agy:compact-view:[4,"todo",0]']).toBe("2026-12-19T08:10:05.000Z");
  });
});
