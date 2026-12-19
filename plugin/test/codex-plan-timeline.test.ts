import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { EMPTY_SUMMARY } from "../server/activity.js";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import { foldCodexTranscriptLines } from "../server/harness/codex/activity.js";
import {
  CODEX_PLAN_TEXT_LIMIT,
  CODEX_PLAN_TOOL_NAME,
  CODEX_PLAN_TRUNCATION_MARKER,
  boundCodexPlanText,
  extractCodexProposedPlanFromText,
} from "../server/harness/codex/plan.js";
import {
  createCodexIncrementalParser,
  parseCodexSnapshot,
} from "../server/harness/codex/transcript.js";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

function assertValidTimelineEvents(items: ReturnType<typeof parseCodexSnapshot>["items"]): void {
  for (const item of items) {
    expect(() =>
      ProviderEventSchema.parse({
        type: "timeline.item",
        sessionId: "codex-plan-sess",
        item,
      }),
    ).not.toThrow();
  }
}

function assertIncrementalParity(lines: readonly string[], namespace: string): void {
  const parser = createCodexIncrementalParser({ namespace });
  const state = parser.createState({ path: "/tmp/codex-plan.jsonl" });
  for (let i = 0; i < lines.length; i++) {
    parser.fold(state, [lines[i]!], i, { path: "/tmp/codex-plan.jsonl" });
    expect(parser.toSnapshot(state, { path: "/tmp/codex-plan.jsonl" })).toEqual(
      parseCodexSnapshot(lines.slice(0, i + 1), { namespace }),
    );
  }
}

describe("Codex proposed plan timeline mapping", () => {
  it("maps response_item <proposed_plan> + event_msg item_completed(Plan) once with exact batch/incremental parity in both orderings", () => {
    const planBody = "## Add comment to `hello.txt`\n\n- Append `// demo`.\n- Verify file contents.";
    const sessionStart = [
      line({ timestamp: "2026-12-19T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "sess-1" } }),
      line({ timestamp: "2026-12-19T10:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1", collaboration_mode_kind: "plan" } }),
    ];
    const responseMsg = (ordinal: number) =>
      line({
        timestamp: "2026-12-19T10:00:02.000Z",
        ordinal,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_plan_1",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: `<proposed_plan>\n${planBody}\n</proposed_plan>` }],
        },
      });
    const itemCompleted = (ordinal: number) =>
      line({
        timestamp: "2026-12-19T10:00:02.100Z",
        ordinal,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: { type: "Plan", id: "plan_item_1", text: `${planBody}\n` },
        },
      });
    const taskComplete = (ordinal: number) =>
      line({ timestamp: "2026-12-19T10:00:03.000Z", ordinal, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } });

    // Order A: response_item before item_completed
    const linesA = [...sessionStart, responseMsg(2), itemCompleted(3), taskComplete(4)];
    const snapA = parseCodexSnapshot(linesA, { namespace: "codex:s1" });
    assertValidTimelineEvents(snapA.items);
    expect(snapA.items).toEqual([
      {
        type: "tool_call",
        id: 'codex:s1:[2,"plan","msg_plan_1"]',
        callId: 'codex:s1:[2,"plan","msg_plan_1"]',
        name: CODEX_PLAN_TOOL_NAME,
        detail: { type: "plan", text: planBody },
        status: "completed",
        error: null,
      },
    ]);
    assertIncrementalParity(linesA, "codex:s1");

    // Order B: item_completed before response_item (mirror tombstoned on response_item arrival)
    const linesB = [...sessionStart, itemCompleted(2), responseMsg(3), taskComplete(4)];
    const snapB = parseCodexSnapshot(linesB, { namespace: "codex:s1" });
    assertValidTimelineEvents(snapB.items);
    expect(snapB.items).toEqual([
      {
        type: "tool_call",
        id: 'codex:s1:[3,"plan","msg_plan_1"]',
        callId: 'codex:s1:[3,"plan","msg_plan_1"]',
        name: CODEX_PLAN_TOOL_NAME,
        detail: { type: "plan", text: planBody },
        status: "completed",
        error: null,
      },
    ]);
    assertIncrementalParity(linesB, "codex:s1");
  });

  it("emits plan from event_msg item_completed(Plan) alone when response_item has no <proposed_plan>", () => {
    const lines = [
      line({ timestamp: "2026-12-19T10:00:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T10:00:01.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: { type: "Plan", id: "p-only", text: "## Standalone plan\n\n- Step 1" },
        },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:solo" });
    assertValidTimelineEvents(snap.items);
    expect(snap.items).toEqual([
      {
        type: "tool_call",
        id: 'codex:solo:[1,"plan-event","p-only"]',
        callId: 'codex:solo:[1,"plan-event","p-only"]',
        name: "plan",
        detail: { type: "plan", text: "## Standalone plan\n\n- Step 1" },
        status: "completed",
        error: null,
      },
    ]);
    assertIncrementalParity(lines, "codex:solo");
  });

  it("preserves outer prose outside <proposed_plan> and deduplicates agent_message mirrors", () => {
    const planBody = "## Refactor Plan\n\n```ts\n// </proposed_plan> inside fence stays in plan\nconst ok = true;\n```";
    const fullText = `Here is the approach I recommend:\n\n<proposed_plan>\n${planBody}\n</proposed_plan>\n\nReady when you are.`;
    const lines = [
      line({ timestamp: "2026-12-19T10:00:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T10:00:01.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "agent_message", message: fullText },
      }),
      line({
        timestamp: "2026-12-19T10:00:02.000Z",
        ordinal: 2,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_prose",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: fullText }],
        },
      }),
      line({
        timestamp: "2026-12-19T10:00:02.100Z",
        ordinal: 3,
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Plan", id: "p1", text: planBody } },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:prose" });
    assertValidTimelineEvents(snap.items);
    expect(snap.items).toEqual([
      {
        type: "assistant_message",
        id: 'codex:prose:[2,"assistant","msg_prose"]',
        text: "Here is the approach I recommend:\n\nReady when you are.",
      },
      {
        type: "tool_call",
        id: 'codex:prose:[2,"plan","msg_prose"]',
        callId: 'codex:prose:[2,"plan","msg_prose"]',
        name: "plan",
        detail: { type: "plan", text: planBody },
        status: "completed",
        error: null,
      },
    ]);
    assertIncrementalParity(lines, "codex:prose");
  });

  it("handles oversized plans (>32 KiB) cleanly with truncation marker and still deduplicates response_item vs item_completed", () => {
    const oversizedBody = "P".repeat(CODEX_PLAN_TEXT_LIMIT + 4_000);
    const expectedBounded = boundCodexPlanText(oversizedBody)!;
    expect(expectedBounded.length).toBeLessThanOrEqual(CODEX_PLAN_TEXT_LIMIT);
    expect(expectedBounded.endsWith(CODEX_PLAN_TRUNCATION_MARKER)).toBe(true);

    const lines = [
      line({ timestamp: "2026-12-19T10:00:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T10:00:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_big",
          role: "assistant",
          content: [{ type: "output_text", text: `<proposed_plan>\n${oversizedBody}\n</proposed_plan>` }],
        },
      }),
      line({
        timestamp: "2026-12-19T10:00:01.100Z",
        ordinal: 2,
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Plan", id: "p_big", text: oversizedBody } },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:big" });
    assertValidTimelineEvents(snap.items);
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0]).toEqual({
      type: "tool_call",
      id: 'codex:big:[1,"plan","msg_big"]',
      callId: 'codex:big:[1,"plan","msg_big"]',
      name: "plan",
      detail: { type: "plan", text: expectedBounded },
      status: "completed",
      error: null,
    });
    assertIncrementalParity(lines, "codex:big");
  });

  it("emits repeated plan revisions across turns and keeps update_plan as todo", () => {
    const lines = [
      line({ timestamp: "2026-12-19T10:00:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T10:00:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call-todo-1",
          name: "update_plan",
          arguments: JSON.stringify({ plan: [{ step: "Read codebase", status: "completed" }] }),
        },
      }),
      line({
        timestamp: "2026-12-19T10:00:01.100Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call-todo-1", output: "Plan updated" },
      }),
      line({
        timestamp: "2026-12-19T10:00:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v1",
          role: "assistant",
          content: [{ type: "output_text", text: "<proposed_plan>\n## Plan v1\n- Step 1\n</proposed_plan>" }],
        },
      }),
      line({
        timestamp: "2026-12-19T10:00:02.100Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Plan", id: "p_v1", text: "## Plan v1\n- Step 1" } },
      }),
      line({ timestamp: "2026-12-19T10:00:03.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
      line({
        timestamp: "2026-12-19T10:00:04.000Z",
        ordinal: 6,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_v2",
          role: "assistant",
          content: [{ type: "output_text", text: "<proposed_plan>\n## Plan v2\n- Step 1\n- Step 2\n</proposed_plan>" }],
        },
      }),
      line({
        timestamp: "2026-12-19T10:00:04.100Z",
        ordinal: 7,
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Plan", id: "p_v2", text: "## Plan v2\n- Step 1\n- Step 2" } },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:rev" });
    assertValidTimelineEvents(snap.items);
    expect(snap.items.filter((i) => i.type === "todo")).toHaveLength(1);
    const plans = snap.items.filter((i) => i.type === "tool_call" && i.detail.type === "plan");
    expect(plans).toHaveLength(2);
    expect(plans[0]?.type === "tool_call" && plans[0].detail.type === "plan" ? plans[0].detail.text : "").toBe("## Plan v1\n- Step 1");
    expect(plans[1]?.type === "tool_call" && plans[1].detail.type === "plan" ? plans[1].detail.text : "").toBe("## Plan v2\n- Step 1\n- Step 2");

    // Verify compactTimelineSnapshot leaves plan items unfolded
    const compacted = compactTimelineSnapshot({ ...snap, extendsPrevious: () => true });
    expect(compacted.items.filter((i) => i.type === "tool_call" && i.detail.type === "plan")).toHaveLength(2);

    assertIncrementalParity(lines, "codex:rev");
  });

  it("avoids false positives on inline mentions, fenced examples, blank plans, and unclosed tags", () => {
    expect(extractCodexProposedPlanFromText("Wrap output in `<proposed_plan>foo</proposed_plan>` tags.")).toBeNull();
    expect(extractCodexProposedPlanFromText("```xml\n<proposed_plan>\nExample\n</proposed_plan>\n```")).toBeNull();
    expect(extractCodexProposedPlanFromText("<proposed_plan>\n   \n</proposed_plan>")).toBeNull();
    expect(extractCodexProposedPlanFromText("<proposed_plan>\nUnclosed plan")).toBeNull();

    const lines = [
      line({ timestamp: "2026-12-19T10:00:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T10:00:01.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Plan", id: "p_blank", text: "   \n  " } },
      }),
      line({
        timestamp: "2026-12-19T10:00:02.000Z",
        ordinal: 2,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_example",
          role: "assistant",
          content: [{ type: "output_text", text: "```xml\n<proposed_plan>\nNot a real plan\n</proposed_plan>\n```" }],
        },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:fp" });
    expect(snap.items.some((i) => i.type === "tool_call" && i.detail.type === "plan")).toBe(false);
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0]?.type).toBe("assistant_message");
    assertIncrementalParity(lines, "codex:fp");
  });

  it("strips <proposed_plan> content from Codex overview summaries while keeping outer prose", () => {
    const secretPlan = "SECRET_CODEX_PLAN_BODY_DO_NOT_LEAK_4242";
    const linesOnlyPlan = [
      line({
        timestamp: "2026-12-19T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `<proposed_plan>\n${secretPlan}\n</proposed_plan>` }],
        },
      }),
      line({
        timestamp: "2026-12-19T10:00:02.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: `<proposed_plan>\n${secretPlan}\n</proposed_plan>` },
      }),
    ];
    const summaryOnlyPlan = foldCodexTranscriptLines(EMPTY_SUMMARY, linesOnlyPlan);
    expect(summaryOnlyPlan.lastAssistantExcerpt).toBeNull();
    expect(JSON.stringify(summaryOnlyPlan)).not.toContain(secretPlan);

    const linesWithProse = [
      line({
        timestamp: "2026-12-19T10:00:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `Proposed summary note.\n\n<proposed_plan>\n${secretPlan}\n</proposed_plan>` }],
        },
      }),
    ];
    const summaryWithProse = foldCodexTranscriptLines(EMPTY_SUMMARY, linesWithProse);
    expect(summaryWithProse.lastAssistantExcerpt).toBe("Proposed summary note.");
    expect(JSON.stringify(summaryWithProse)).not.toContain(secretPlan);

    // Line-leading inline triple-backtick code span MUST NOT open a markdown fence (CommonMark §4.5)
    const inlineTickProse = "```foo``` is used here:";
    const inlineTickMsg = `${inlineTickProse}\n\n<proposed_plan>\n${secretPlan}\n</proposed_plan>`;
    const inlineLines = [
      line({ timestamp: "2026-12-19T10:00:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T10:00:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: {
          type: "message",
          id: "msg_inline_tick",
          role: "assistant",
          content: [{ type: "output_text", text: inlineTickMsg }],
        },
      }),
      line({
        timestamp: "2026-12-19T10:00:01.100Z",
        ordinal: 2,
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "Plan", id: "p_inline_tick", text: secretPlan } },
      }),
    ];
    const inlineSnap = parseCodexSnapshot(inlineLines, { namespace: "codex:tick" });
    assertValidTimelineEvents(inlineSnap.items);
    expect(inlineSnap.items).toEqual([
      {
        type: "assistant_message",
        id: 'codex:tick:[1,"assistant","msg_inline_tick"]',
        text: inlineTickProse,
      },
      {
        type: "tool_call",
        id: 'codex:tick:[1,"plan","msg_inline_tick"]',
        callId: 'codex:tick:[1,"plan","msg_inline_tick"]',
        name: "plan",
        detail: { type: "plan", text: secretPlan },
        status: "completed",
        error: null,
      },
    ]);
    assertIncrementalParity(inlineLines, "codex:tick");

    const inlineSummary = foldCodexTranscriptLines(EMPTY_SUMMARY, inlineLines);
    expect(inlineSummary.lastAssistantExcerpt).toBe(inlineTickProse);
    expect(JSON.stringify(inlineSummary)).not.toContain(secretPlan);
  });
});
