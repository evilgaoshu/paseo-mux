import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_SUMMARY, TranscriptSummaryCache } from "../server/activity.js";
import { foldAgyTranscriptLines, foldAgyUsageLines } from "../server/harness/agy/activity.js";
import { openAgyTranscript } from "../server/harness/agy/adapter.js";
import { agyBrainRoot } from "../server/harness/agy/paths.js";
import { cleanAgyUserContent, mapAgyEntriesToProviderItems } from "../server/harness/agy/to-provider-items.js";
import {
  agyContextWindowMaxTokens,
  extractAgyThinkingLevel,
  observeAgyEntries,
  parseAgyEntries,
} from "../server/harness/agy/transcript.js";
import { normalizeAgyModelConfig, splitAgyModelEffort } from "../server/harness/agy/models.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "agy-transcript-test-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function jsonl(records: Record<string, unknown>[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

describe("Antigravity JSONL parser & FIFO pairing", () => {
  it("maps USER_INPUT, PLANNER_RESPONSE (thinking/text/tools), and strict FIFO GENERIC results skipping SYSTEM_MESSAGE", () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-06T08:00:00.000Z",
        content: "<SYSTEM_MESSAGE>internal startup notice</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-06T08:00:01.000Z",
        content: "Inspect README and run tests",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T08:00:02.000Z",
        model: "gemini-3.1-pro",
        input_tokens: 1200,
        output_tokens: 180,
        cache_read_tokens: 900,
        thinking: "Let me read the file and run the command in parallel.",
        content: "Checking README and running tests now.",
        tool_calls: [
          { name: "read_file", args: { Path: "/work/README.md", StartLine: 10, EndLine: 25 } },
          { name: "run_command", args: { CommandLine: "npm test", WaitMsBeforeAsync: 5000 } },
          { name: "edit_file", args: { Path: "/work/a.ts", Target: "old", Replacement: "new" } },
          { name: "write_file", args: { Path: "/work/b.ts", Content: "export const x = 1;\n" } },
          { name: "search_web", args: { query: "paseo", apiToken: "secret-should-hide" } },
        ],
      }),
      // Intervening SYSTEM_MESSAGE mid-batch must NOT break FIFO pairing or leak into items.
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-06T08:00:03.000Z",
        content: "<SYSTEM_MESSAGE>board nudge #42</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T08:00:04.000Z",
        content: "Showing lines 10-25\n# Hello",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        created_at: "2026-12-06T08:00:05.000Z",
        error: "Command exited with code 1",
        content: "FAIL src/app.test.ts",
      }),
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T08:00:06.000Z",
        content: "Edited /work/a.ts",
      }),
      JSON.stringify({
        step_index: 7,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T08:00:07.000Z",
        content: "Created /work/b.ts",
      }),
      JSON.stringify({
        step_index: 8,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-06T08:00:08.000Z",
        content: "Found 3 results",
      }),
      JSON.stringify({
        step_index: 9,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T08:00:09.000Z",
        model: "gemini-3.1-pro",
        input_tokens: 1500,
        output_tokens: 90,
        cache_read_tokens: 1100,
        content: "All done — one test failed.",
      }),
      // Trailing SYSTEM_MESSAGE must keep turnState idle.
      JSON.stringify({
        step_index: 10,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-06T08:00:10.000Z",
        content: "<SYSTEM_MESSAGE>background notice</SYSTEM_MESSAGE>",
      }),
    ];

    const entries = parseAgyEntries(lines);
    const { items, timestamps } = mapAgyEntriesToProviderItems(entries, "agy:s1");
    const observed = observeAgyEntries(entries);

    // SYSTEM_MESSAGE never leaks.
    expect(JSON.stringify(items)).not.toContain("SYSTEM_MESSAGE");
    expect(JSON.stringify(items)).not.toContain("secret-should-hide");

    expect(items.map((item) => item.type)).toEqual([
      "user_message",
      "reasoning",
      "assistant_message",
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call",
      "assistant_message",
    ]);

    // Exact FIFO tool pairing & typed details.
    expect(items[3]).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/work/README.md", offset: 10, limit: 16, content: "Showing lines 10-25\n# Hello" },
    });
    expect(items[4]).toMatchObject({
      type: "tool_call",
      name: "run_command",
      status: "failed",
      error: "Command exited with code 1",
      detail: { type: "shell", command: "npm test", output: "FAIL src/app.test.ts" },
    });
    expect(items[5]).toMatchObject({
      type: "tool_call",
      name: "edit_file",
      status: "completed",
      detail: { type: "edit", filePath: "/work/a.ts", oldString: "old", newString: "new" },
    });
    expect(items[6]).toMatchObject({
      type: "tool_call",
      name: "write_file",
      status: "completed",
      detail: { type: "write", filePath: "/work/b.ts", content: "export const x = 1;\n" },
    });
    expect(items[7]).toMatchObject({
      type: "tool_call",
      name: "search_web",
      status: "completed",
      detail: { type: "unknown", input: { query: "paseo" }, output: "Found 3 results" },
    });

    expect(items[8]).toMatchObject({ type: "assistant_message", text: "All done — one test failed." });
    expect(timestamps[items[0].id]).toBe("2026-12-06T08:00:01.000Z");

    expect(observed.turnState).toBe("idle");
    expect(observed.lastTurnEnd).toBe("completed");
    expect(observed.lastTurnEndId).toBe("9");
    expect(observed.model).toBe("gemini-3.1-pro");
    expect(observed.usage).toEqual({ input: 2700, output: 270, cacheRead: 2000 });
  });

  it("handles RUNNING GENERIC tool calls in-progress and keeps FIFO order for sibling tools", () => {
    const lines = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Run build" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "npm run build" } },
          { name: "view_file", args: { AbsolutePath: "/work/pkg.json", StartLine: "1", EndLine: "5" } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        content: "Tool is running as a background task",
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        content: '{"name":"demo"}',
      }),
    ];

    const entries = parseAgyEntries(lines);
    const { items } = mapAgyEntriesToProviderItems(entries, "agy:s2");
    const observed = observeAgyEntries(entries);

    expect(items[1]).toMatchObject({
      type: "tool_call",
      name: "run_command",
      status: "running",
      error: null,
      detail: { type: "shell", command: "npm run build", output: "Tool is running as a background task" },
    });
    // Second tool paired cleanly despite first being RUNNING, and parsed stringified StartLine/EndLine from compact fallback.
    expect(items[2]).toMatchObject({
      type: "tool_call",
      name: "view_file",
      status: "completed",
      detail: { type: "read", filePath: "/work/pkg.json", offset: 1, limit: 5, content: '{"name":"demo"}' },
    });
    expect(observed.turnState).toBe("working");
    expect(observed.lastTurnEnd).toBeUndefined();
  });

  it("maps ERROR_MESSAGE and PLANNER_RESPONSE errors to error items and settles turn with error", () => {
    const entries = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "hello" }),
      JSON.stringify({ step_index: 2, type: "ERROR_MESSAGE", source: "SYSTEM", status: "ERROR", error: "Quota exceeded" }),
    ]);
    const { items } = mapAgyEntriesToProviderItems(entries, "agy:err");
    const observed = observeAgyEntries(entries);

    expect(items[1]).toMatchObject({ type: "error", message: "Quota exceeded" });
    expect(observed.turnState).toBe("idle");
    expect(observed.lastTurnEnd).toBe("error");
    expect(observed.lastTurnEndId).toBe("2");
  });

  it("settles to idle/completed when a terminal wait tool (swarm_wait) completes with GENERIC DONE, while keeping normal tools working", () => {
    // 1. Direct PLANNER_RESPONSE [swarm_wait] -> GENERIC (DONE) settles cleanly.
    const singleWait = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "park on board" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-3.1-pro",
        tool_calls: [{ name: "swarm_wait", args: { since: 100 } }],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "Waiting for message" }),
    ]);
    expect(observeAgyEntries(singleWait)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "3",
    });

    // 2. Paired [post_message, swarm_wait]: still working after post_message, idle after swarm_wait completes.
    const pairedWait = parseAgyEntries([
      JSON.stringify({ step_index: 10, type: "USER_INPUT", status: "DONE", content: "report and park" }),
      JSON.stringify({
        step_index: 11,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "post_message", args: { text: "done" } },
          { name: "swarm_wait", args: { since: 101 } },
        ],
      }),
      JSON.stringify({ step_index: 12, type: "GENERIC", status: "DONE", content: '{"status":"posted"}' }),
    ]);
    expect(observeAgyEntries(pairedWait)).toMatchObject({
      turnState: "working",
      lastTurnEnd: undefined,
    });

    const pairedWaitDone = parseAgyEntries([
      JSON.stringify({ step_index: 10, type: "USER_INPUT", status: "DONE", content: "report and park" }),
      JSON.stringify({
        step_index: 11,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "post_message", args: { text: "done" } },
          { name: "swarm_wait", args: { since: 101 } },
        ],
      }),
      JSON.stringify({ step_index: 12, type: "GENERIC", status: "DONE", content: '{"status":"posted"}' }),
      JSON.stringify({ step_index: 13, type: "GENERIC", status: "DONE", content: "Waiting for message" }),
    ]);
    expect(observeAgyEntries(pairedWaitDone)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "13",
    });

    // 3. Normal non-terminal tool (run_command) -> GENERIC (DONE) stays working while awaiting next PLANNER_RESPONSE.
    const normalTool = parseAgyEntries([
      JSON.stringify({ step_index: 20, type: "USER_INPUT", status: "DONE", content: "check status" }),
      JSON.stringify({
        step_index: 21,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }],
      }),
      JSON.stringify({ step_index: 22, type: "GENERIC", status: "DONE", content: "clean" }),
    ]);
    expect(observeAgyEntries(normalTool)).toMatchObject({
      turnState: "working",
      lastTurnEnd: undefined,
    });
  });

  it("matches out-of-order / interleaved tool completions by tool id (start A, start B, finish B, finish A)", () => {
    // 1. Both timeline item pairing and turn observation match completions by tool id when B finishes before A.
    const outOfOrder = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Inspect and test" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "call-a", name: "read_file", args: { Path: "/work/a.ts" } },
          { id: "call-b", name: "run_command", args: { CommandLine: "npm test" } },
        ],
      }),
      // B finishes first with an error.
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        tool_call_id: "call-b",
        status: "ERROR",
        error: "exit 1",
        content: "FAIL tests",
      }),
      // A finishes second cleanly.
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        tool_call_id: "call-a",
        status: "DONE",
        content: "export const a = 1;",
      }),
    ]);

    const { items } = mapAgyEntriesToProviderItems(outOfOrder, "agy:ooo");
    expect(items[1]).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/work/a.ts", content: "export const a = 1;" },
    });
    expect(items[2]).toMatchObject({
      type: "tool_call",
      name: "run_command",
      status: "failed",
      error: "exit 1",
      detail: { type: "shell", command: "npm test", output: "FAIL tests" },
    });
    expect(observeAgyEntries(outOfOrder)).toMatchObject({
      turnState: "working",
      lastTurnEnd: undefined,
    });

    // 2. Out-of-order terminal wait tool: [swarm_wait (A), post_message (B)] finishes B first, then A.
    const waitFirstMid = parseAgyEntries([
      JSON.stringify({ step_index: 10, type: "USER_INPUT", status: "DONE", content: "park" }),
      JSON.stringify({
        step_index: 11,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "call-wait", name: "swarm_wait", args: { since: 10 } },
          { id: "call-post", name: "post_message", args: { text: "hi" } },
        ],
      }),
      JSON.stringify({ step_index: 12, type: "GENERIC", call_id: "call-post", status: "DONE", content: "posted" }),
    ]);
    expect(observeAgyEntries(waitFirstMid)).toMatchObject({
      turnState: "working",
      lastTurnEnd: undefined,
    });

    const waitFirstDone = parseAgyEntries([
      JSON.stringify({ step_index: 10, type: "USER_INPUT", status: "DONE", content: "park" }),
      JSON.stringify({
        step_index: 11,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "call-wait", name: "swarm_wait", args: { since: 10 } },
          { id: "call-post", name: "post_message", args: { text: "hi" } },
        ],
      }),
      JSON.stringify({ step_index: 12, type: "GENERIC", call_id: "call-post", status: "DONE", content: "posted" }),
      JSON.stringify({ step_index: 13, type: "GENERIC", call_id: "call-wait", status: "DONE", content: "waiting" }),
    ]);
    expect(observeAgyEntries(waitFirstDone)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "13",
    });

    // 3. Out-of-order terminal wait tool: [post_message (A), swarm_wait (B)] finishes B first, then A.
    const postFirstMid = parseAgyEntries([
      JSON.stringify({ step_index: 20, type: "USER_INPUT", status: "DONE", content: "park" }),
      JSON.stringify({
        step_index: 21,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { tool_call_id: "call-a", name: "post_message", args: { text: "hi" } },
          { tool_call_id: "call-b", name: "swarm_wait", args: { since: 20 } },
        ],
      }),
      JSON.stringify({ step_index: 22, type: "GENERIC", toolCallId: "call-b", status: "DONE", content: "waiting" }),
    ]);
    expect(observeAgyEntries(postFirstMid)).toMatchObject({
      turnState: "working",
      lastTurnEnd: undefined,
    });

    const postFirstDone = parseAgyEntries([
      JSON.stringify({ step_index: 20, type: "USER_INPUT", status: "DONE", content: "park" }),
      JSON.stringify({
        step_index: 21,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { tool_call_id: "call-a", name: "post_message", args: { text: "hi" } },
          { tool_call_id: "call-b", name: "swarm_wait", args: { since: 20 } },
        ],
      }),
      JSON.stringify({ step_index: 22, type: "GENERIC", toolCallId: "call-b", status: "DONE", content: "waiting" }),
      JSON.stringify({ step_index: 23, type: "GENERIC", toolCallId: "call-a", status: "DONE", content: "posted" }),
    ]);
    expect(observeAgyEntries(postFirstDone)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "23",
    });
  });

  it("falls back to FIFO when tool id is absent and handles duplicate, unmatched, and mixed id cases deterministically", () => {
    // 1. Calls have IDs, results omit IDs (and top-level entry `id` on GENERIC is NOT treated as toolCallId) -> FIFO.
    const missingResultId = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "run" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "c1", name: "read_file", args: { Path: "/one" } },
          { id: "c2", name: "swarm_wait", args: { since: 1 } },
        ],
      }),
      JSON.stringify({ step_index: 3, id: "entry-uuid-3", type: "GENERIC", status: "DONE", content: "content-one" }),
      JSON.stringify({ step_index: 4, id: "entry-uuid-4", type: "GENERIC", status: "DONE", content: "parked" }),
    ]);
    const missingResultMapped = mapAgyEntriesToProviderItems(missingResultId, "agy:no-res-id");
    expect(missingResultMapped.items[1]).toMatchObject({
      name: "read_file",
      status: "completed",
      detail: { type: "read", filePath: "/one", content: "content-one" },
    });
    expect(missingResultMapped.items[2]).toMatchObject({
      name: "swarm_wait",
      status: "completed",
      detail: { type: "unknown", output: "parked" },
    });
    expect(observeAgyEntries(missingResultId)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "4",
    });

    // 2. Calls omit IDs, results carry IDs -> FIFO fallback.
    const missingCallId = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "run" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/one" } },
          { name: "run_command", args: { CommandLine: "echo ok" } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "r1", status: "DONE", content: "file-body" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "r2", status: "DONE", content: "ok" }),
    ]);
    const missingCallMapped = mapAgyEntriesToProviderItems(missingCallId, "agy:no-call-id");
    expect(missingCallMapped.items[1]).toMatchObject({
      name: "read_file",
      detail: { type: "read", filePath: "/one", content: "file-body" },
    });
    expect(missingCallMapped.items[2]).toMatchObject({
      name: "run_command",
      detail: { type: "shell", command: "echo ok", output: "ok" },
    });

    // 3. Unmatched explicit ID does NOT steal pending ID-tagged calls; real completions still match afterward.
    const unmatchedLines = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "run" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "call-a", name: "post_message", args: { text: "hi" } },
          { id: "call-b", name: "swarm_wait", args: { since: 1 } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "unknown-z", status: "DONE", content: "orphan" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "call-b", status: "DONE", content: "waiting" }),
      // Duplicate completion for already-completed call-b must not steal call-a.
      JSON.stringify({ step_index: 5, type: "GENERIC", tool_call_id: "call-b", status: "DONE", content: "dup-b" }),
    ];
    expect(observeAgyEntries(parseAgyEntries(unmatchedLines))).toMatchObject({
      turnState: "working",
      lastTurnEnd: undefined,
    });

    const unmatchedResolved = parseAgyEntries([
      ...unmatchedLines,
      JSON.stringify({ step_index: 6, type: "GENERIC", tool_call_id: "call-a", status: "DONE", content: "posted" }),
    ]);
    expect(observeAgyEntries(unmatchedResolved)).toMatchObject({
      turnState: "idle",
      lastTurnEnd: "completed",
      lastTurnEndId: "6",
    });
    const unmatchedMapped = mapAgyEntriesToProviderItems(unmatchedResolved, "agy:unmatched");
    expect(unmatchedMapped.items[1]).toMatchObject({
      name: "post_message",
      status: "completed",
      detail: { type: "unknown", output: "posted" },
    });
    expect(unmatchedMapped.items[2]).toMatchObject({
      name: "swarm_wait",
      status: "completed",
      detail: { type: "unknown", output: "waiting" },
    });

    // 4. Duplicate tool call IDs resolve in deterministic FIFO order.
    const duplicateIds = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "dup" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "dup", name: "read_file", args: { Path: "/first" } },
          { id: "dup", name: "read_file", args: { Path: "/second" } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", tool_call_id: "dup", status: "DONE", content: "body-1" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_call_id: "dup", status: "DONE", content: "body-2" }),
    ]);
    const dupMapped = mapAgyEntriesToProviderItems(duplicateIds, "agy:dup");
    expect(dupMapped.items[1]).toMatchObject({
      name: "read_file",
      detail: { type: "read", filePath: "/first", content: "body-1" },
    });
    expect(dupMapped.items[2]).toMatchObject({
      name: "read_file",
      detail: { type: "read", filePath: "/second", content: "body-2" },
    });

    // 5. Mixed batch: one ID-tagged call + one untagged call; untagged result matches untagged call first.
    const mixedBatch = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "mixed" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { id: "tagged-1", name: "read_file", args: { Path: "/tagged" } },
          { name: "run_command", args: { CommandLine: "echo untagged" } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "untagged-out" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", tool_use_id: "tagged-1", status: "DONE", content: "tagged-body" }),
    ]);
    const mixedMapped = mapAgyEntriesToProviderItems(mixedBatch, "agy:mixed");
    expect(mixedMapped.items[1]).toMatchObject({
      name: "read_file",
      detail: { type: "read", filePath: "/tagged", content: "tagged-body" },
    });
    expect(mixedMapped.items[2]).toMatchObject({
      name: "run_command",
      detail: { type: "shell", command: "echo untagged", output: "untagged-out" },
    });

    // 6. No IDs anywhere, swarm_wait listed first: the turn settles once the whole batch has finished cleanly
    //    (previously it stayed "working" because swarm_wait was not the last FIFO result).
    const waitFirstNoIds = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "park" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "swarm_wait", args: { since: 1 } },
          { name: "post_message", args: { text: "hi" } },
        ],
      }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "waiting" }),
    ];
    expect(observeAgyEntries(parseAgyEntries(waitFirstNoIds))).toMatchObject({ turnState: "working", lastTurnEnd: undefined });
    expect(
      observeAgyEntries(
        parseAgyEntries([...waitFirstNoIds, JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", content: "posted" })]),
      ),
    ).toMatchObject({ turnState: "idle", lastTurnEnd: "completed", lastTurnEndId: "4" });
    // A failed sibling keeps the turn working until the next PLANNER_RESPONSE.
    expect(
      observeAgyEntries(
        parseAgyEntries([...waitFirstNoIds, JSON.stringify({ step_index: 4, type: "GENERIC", status: "ERROR", error: "boom" })]),
      ),
    ).toMatchObject({ turnState: "working", lastTurnEnd: undefined });
  });

  it("tails lazily created transcript_full.jsonl, tolerates partial trailing lines, and tracks extendsPrevious", async () => {
    const id = "44444444-5555-6666-7777-888888888888";
    const host = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", id, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");

    const reader = openAgyTranscript(
      { path: fullPath, nativeSessionKey: id, agyRef: { kind: "id", value: id }, agyHost: host },
      { pollMs: 50 },
    );

    try {
      // File doesn't exist yet -> idle empty snapshot.
      const s0 = await reader.snapshot();
      expect(s0.items).toEqual([]);
      expect(s0.turnState).toBe("idle");

      // Turn 1 starts: complete USER_INPUT + incomplete trailing PLANNER_RESPONSE line.
      await mkdir(logsDir, { recursive: true });
      const userLine = JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-06T08:10:00.000Z", content: "hi" });
      const replyLine = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-06T08:10:01.000Z", model: "gemini-3.1-pro", content: "hello back" });
      await writeFile(fullPath, `${userLine}\n${replyLine.slice(0, -10)}`);

      const s1 = await reader.snapshot();
      expect(s1.items).toHaveLength(1);
      expect(s1.items[0]).toMatchObject({ type: "user_message", text: "hi" });
      expect(s1.turnState).toBe("working");
      expect(s1.extendsPrevious(s0)).toBe(true);

      // Complete the trailing line.
      await appendFile(fullPath, `${replyLine.slice(-10)}\n`);
      const s2 = await reader.snapshot();
      expect(s2.items).toHaveLength(2);
      expect(s2.items[1]).toMatchObject({ type: "assistant_message", text: "hello back" });
      expect(s2.turnState).toBe("idle");
      expect(s2.lastTurnEnd).toBe("completed");
      expect(s2.model).toBe("gemini-3.1-pro");
      expect(s2.extendsPrevious(s1)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("folds overview activity timestamps, model, and token counts within TranscriptSummaryCache", async () => {
    const id = "55555555-6666-7777-8888-999999999999";
    const host = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", id, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    await mkdir(logsDir, { recursive: true });

    const records = [
      { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-06T08:20:00.000Z", content: "sys" },
      { step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-06T08:20:01.000Z", content: "start" },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T08:20:02.000Z",
        model: "gemini-3.1-pro",
        input_tokens: 500,
        output_tokens: 100,
        cache_read_tokens: 400,
        tool_calls: [{ name: "read_file", args: { Path: "/a" } }],
      },
      { step_index: 3, type: "GENERIC", status: "DONE", created_at: "2026-12-06T08:20:03.000Z", content: "ok" },
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-06T08:20:04.000Z",
        model: "gemini-3.1-pro",
        input_tokens: 700,
        output_tokens: 50,
        cache_read_tokens: 600,
        content: "done",
      },
    ];
    const text = jsonl(records);
    await writeFile(fullPath, text);

    const cache = new TranscriptSummaryCache();
    const read = await cache.read(fullPath, [agyBrainRoot(host)], foldAgyTranscriptLines);
    expect(read?.summary).toEqual({
      sessionStartedAt: "2026-12-06T08:20:00.000Z",
      lastUserAt: "2026-12-06T08:20:03.000Z",
      lastAssistantAt: "2026-12-06T08:20:04.000Z",
      model: "gemini-3.1-pro",
      lastAssistantExcerpt: "done",
      lastAssistantExcerptAt: "2026-12-06T08:20:04.000Z",
    });

    // Direct usage folding verifies token sums.
    const usage = foldAgyUsageLines(undefined, text.split("\n"));
    expect(usage).toEqual({
      model: "gemini-3.1-pro",
      inputTokens: 1200,
      outputTokens: 150,
      cacheReadTokens: 1000,
    });

    // Ignores malformed lines safely.
    expect(foldAgyTranscriptLines(EMPTY_SUMMARY, ["not json", '{"type":"USER_INPUT","created_at":"2026-12-06T08:21:00.000Z"}'])).toEqual({
      sessionStartedAt: "2026-12-06T08:21:00.000Z",
      lastUserAt: "2026-12-06T08:21:00.000Z",
      lastAssistantAt: null,
      model: null,
      lastAssistantExcerpt: null,
      lastAssistantExcerptAt: null,
    });
  });

  it("strips USER_REQUEST, ADDITIONAL_METADATA (including nested SKILL), and USER_SETTINGS_CHANGE wrappers and handles image-only USER_INPUT media", () => {
    const wrapped = [
      "<ADDITIONAL_METADATA>",
      "Current time: 2026-12-06",
      "<SKILL name=\"demo\">skill body</SKILL>",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>effort=medium</USER_SETTINGS_CHANGE>",
      "<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>",
    ].join("\n");
    expect(cleanAgyUserContent(wrapped)).toBe("Fix the login bug");

    // Multiple queued <USER_REQUEST> blocks in one USER_INPUT entry join with blank line.
    const queued = [
      "<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
      "<USER_REQUEST>First prompt</USER_REQUEST>",
      "<USER_REQUEST>\nSecond prompt\n</USER_REQUEST>",
    ].join("\n");
    expect(cleanAgyUserContent(queued)).toBe("First prompt\n\nSecond prompt");

    // Fallback stripping when no <USER_REQUEST> wrapper is present.
    const noRequestTag = "<ADDITIONAL_METADATA><SKILL>abc</SKILL></ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>model=x</USER_SETTINGS_CHANGE>\nPlain text prompt\n";
    expect(cleanAgyUserContent(noRequestTag)).toBe("Plain text prompt");

    // End-to-end USER_INPUT mapping: wrapped text + media, single-image-only, multi-image-only.
    const entries = parseAgyEntries([
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        status: "DONE",
        content: wrapped,
        media: [{ mime_type: "image/png", uri: "/tmp/img1.png" }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        status: "DONE",
        content: "<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA><USER_REQUEST>   </USER_REQUEST>",
        media: [{ mime_type: "image/png", uri: "/tmp/img2.png" }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "USER_INPUT",
        status: "DONE",
        content: "",
        media: [
          { mime_type: "image/png", uri: "/tmp/a.png" },
          { mime_type: "image/jpeg", uri: "/tmp/b.jpg" },
        ],
      }),
    ]);

    const { items } = mapAgyEntriesToProviderItems(entries, "agy:wrap");
    expect(items).toEqual([
      { type: "user_message", id: 'agy:wrap:[1,"user"]', messageId: "1", text: "Fix the login bug" },
      { type: "user_message", id: 'agy:wrap:[2,"user"]', messageId: "2", text: "[Attached image]" },
      { type: "user_message", id: 'agy:wrap:[3,"user"]', messageId: "3", text: "[Attached 2 images]" },
    ]);
  });

  it("extracts thinkingLevel from model suffixes and computes latest context window usage + cumulative totals", async () => {
    expect(extractAgyThinkingLevel("gemini-4-neon-high")).toBe("high");
    expect(extractAgyThinkingLevel("gemini-3.1-pro-medium")).toBe("medium");
    expect(extractAgyThinkingLevel("claude-opus-4-6-low")).toBe("low");
    expect(extractAgyThinkingLevel("gemini-3.1-pro")).toBeUndefined();

    expect(agyContextWindowMaxTokens("gemini-4-neon-high")).toBe(1_000_000);
    expect(agyContextWindowMaxTokens("claude-sonnet-4-6")).toBe(200_000);
    expect(agyContextWindowMaxTokens("claude-opus-4-6[1m]")).toBe(1_000_000);
    expect(agyContextWindowMaxTokens("gpt-5")).toBe(200_000);
    expect(agyContextWindowMaxTokens("o3-mini")).toBe(200_000);
    expect(agyContextWindowMaxTokens("o4-mini")).toBe(200_000);
    expect(agyContextWindowMaxTokens("custom-local-model")).toBeUndefined();

    const entries = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Turn 1" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 200,
        content: "First answer",
      }),
      JSON.stringify({ step_index: 3, type: "USER_INPUT", status: "DONE", content: "Turn 2" }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        input_tokens: 5865,
        cache_read_tokens: 114633,
        output_tokens: 510,
        content: "Second answer",
      }),
    ]);

    const observed = observeAgyEntries(entries);
    expect(observed.model).toBe("gemini-4-neon");
    expect(observed.thinkingLevel).toBe("high");
    expect(observed.transcriptUsage).toEqual({
      inputTokens: 6865,
      cachedInputTokens: 118633,
      outputTokens: 710,
      contextWindowUsedTokens: 120498,
      contextWindowMaxTokens: 1_000_000,
    });

    // Non-effort model IDs and bare effort tokens must stay intact (never stripped to empty).
    expect(splitAgyModelEffort("gemini-4-neon-high")).toEqual({ model: "gemini-4-neon", thinkingLevel: "high" });
    expect(splitAgyModelEffort("gemini-pro-orchestrator-neon")).toEqual({ model: "gemini-pro-orchestrator-neon" });
    expect(splitAgyModelEffort("high")).toEqual({ model: "high" });
    expect(splitAgyModelEffort("provider/high")).toEqual({ model: "provider/high" });
    expect(splitAgyModelEffort("provider/-high")).toEqual({ model: "provider/-high" });
    expect(extractAgyThinkingLevel("high")).toBeUndefined();
    expect(extractAgyThinkingLevel("provider/high")).toBeUndefined();

    // normalizeAgyModelConfig preserves exact catalog matches and lets explicit thinkingOption win.
    expect(normalizeAgyModelConfig({ model: "gemini-4-neon-high" })).toEqual({
      model: "gemini-4-neon",
      thinkingOption: "high",
    });
    expect(normalizeAgyModelConfig({ model: "gemini-4-neon-high", thinkingOption: "low" })).toEqual({
      model: "gemini-4-neon",
      thinkingOption: "low",
    });
    expect(
      normalizeAgyModelConfig(
        { model: "foo-max" },
        [{ id: "foo-max", label: "Foo Max", thinkingLevels: [], allowThinkingOff: false }],
      ),
    ).toEqual({ model: "foo-max" });

    // Verify openAgyTranscript surfaces `usage` and `thinkingLevel` on TranscriptSnapshot.
    const id = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    const host = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", id, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      fullPath,
      jsonl([
        { step_index: 1, type: "USER_INPUT", status: "DONE", content: "Hello" },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "claude-sonnet-4-6-medium",
          input_tokens: 2500,
          cache_read_tokens: 17500,
          output_tokens: 300,
          content: "World",
        },
      ]),
    );

    const reader = openAgyTranscript(
      { path: fullPath, nativeSessionKey: id, agyRef: { kind: "id", value: id }, agyHost: host },
      { pollMs: 50 },
    );
    try {
      const snap = await reader.snapshot();
      expect(snap.model).toBe("claude-sonnet-4-6");
      expect(snap.thinkingLevel).toBe("medium");
      expect(snap.usage).toEqual({
        inputTokens: 2500,
        cachedInputTokens: 17500,
        outputTokens: 300,
        contextWindowUsedTokens: 20000,
        contextWindowMaxTokens: 200_000,
      });
    } finally {
      reader.close();
    }
  });

  it("resolves backgrounded run_command tool calls when SYSTEM_MESSAGE reports completion, failure, or cancellation", async () => {
    const conv = "621d0efa-c5ec-4a84-918a-9435006901a1";
    const entries = parseAgyEntries([
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Install plugin" }),
      // 1. Backgrounded command that succeeds (even though stdout mentions "Command exited with code 1.")
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "paseo plugin install foo" } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        status: "RUNNING",
        content: `Created At: 2026-12-11T13:00:10+08:00\nTool is running as a background task with task id: ${conv}/task-68\nLog output:\nstarting...`,
      }),
      // Agent pauses turn while background task is still running
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Waiting for install.",
      }),
      // Progress notification must NOT complete the running tool
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T05:00:20Z sender=${conv}/task-68 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 10s: paseo plugin install foo\n</SYSTEM_MESSAGE>`,
      }),
      // 2. Backgrounded command that fails with exit code 1
      JSON.stringify({
        step_index: 6,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      JSON.stringify({
        step_index: 7,
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${conv}/task-27\nLog output:\nrunning...`,
      }),
      // 3. Backgrounded command that gets canceled
      JSON.stringify({
        step_index: 8,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 999" } }],
      }),
      JSON.stringify({
        step_index: 9,
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${conv}/task-91`,
      }),
      // Completion of task-68 (code 0; stdout contains misleading "Command exited with code 1.")
      JSON.stringify({
        step_index: 10,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `The following is a <SYSTEM_MESSAGE>.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T05:00:29Z sender=${conv}/task-68 priority=MESSAGE_PRIORITY_HIGH content=Task id "${conv}/task-68" finished with result:\nDuration: 17s\nCommand exited with code 0.\n\nCommand output:\nCommand exited with code 1.\npaseo-mux running\n</SYSTEM_MESSAGE>`,
      }),
      // Completion of task-27 (code 1)
      JSON.stringify({
        step_index: 11,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T05:00:30Z sender=${conv}/task-27 priority=MESSAGE_PRIORITY_HIGH content=Task id "${conv}/task-27" finished with result:\nDuration: 11s\nCommand exited with code 1.\n\nCommand output:\nBuild failed\n</SYSTEM_MESSAGE>`,
      }),
      // Cancellation of task-91
      JSON.stringify({
        step_index: 12,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T05:00:31Z sender=${conv}/task-91 priority=MESSAGE_PRIORITY_LOW content=Task id "${conv}/task-91" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>`,
      }),
      // Orphan completion for an unknown task id must never leak into items
      JSON.stringify({
        step_index: 13,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T05:00:32Z sender=${conv}/task-999 priority=MESSAGE_PRIORITY_HIGH content=Task id "${conv}/task-999" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({
        step_index: 14,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "All done.",
      }),
    ]);

    const { items } = mapAgyEntriesToProviderItems(entries, "agy:bg");
    const observed = observeAgyEntries(entries);
    expect(observed.turnState).toBe("idle");
    expect(observed.lastTurnEnd).toBe("completed");
    expect(JSON.stringify(items)).not.toContain("task-999");

    const tools = items.filter((item) => item.type === "tool_call");
    expect(tools).toHaveLength(3);
    expect(tools[0]).toMatchObject({
      name: "run_command",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "paseo plugin install foo" },
    });
    expect(tools[0]!.detail.type === "shell" ? tools[0]!.detail.output : "").toContain("paseo-mux running");

    expect(tools[1]).toMatchObject({
      name: "run_command",
      status: "failed",
      error: "Command exited with code 1.",
      detail: { type: "shell", command: "npm test" },
    });
    expect(tools[1]!.detail.type === "shell" ? tools[1]!.detail.output : "").toContain("Build failed");

    expect(tools[2]).toMatchObject({
      name: "run_command",
      status: "canceled",
      error: null,
      detail: { type: "shell", command: "sleep 999" },
    });

    // Verify incremental reader transitions the tool from "running" to "completed" when the SYSTEM_MESSAGE appends.
    const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const host = { home: tempDir, env: { AGY_DATA_DIR: tempDir } };
    const logsDir = join(tempDir, "brain", id, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    await mkdir(logsDir, { recursive: true });

    await writeFile(
      fullPath,
      jsonl([
        { step_index: 1, type: "USER_INPUT", status: "DONE", content: "Install" },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "run_command", args: { CommandLine: "paseo plugin install" } }],
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "RUNNING",
          content: `Tool is running as a background task with task id: ${id}/task-1`,
        },
        { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "Waiting." },
      ]),
    );

    const reader = openAgyTranscript(
      { path: fullPath, nativeSessionKey: id, agyRef: { kind: "id", value: id }, agyHost: host },
      { pollMs: 50 },
    );
    try {
      const s1 = await reader.snapshot();
      const tool1 = s1.items.find((item) => item.type === "tool_call");
      expect(tool1).toMatchObject({ status: "running", error: null });
      expect(s1.turnState).toBe("idle");

      await appendFile(
        fullPath,
        jsonl([
          {
            step_index: 5,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T05:00:29Z sender=${id}/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task id "${id}/task-1" finished with result:\nDuration: 5s\nCommand exited with code 0.\n\nCommand output:\nInstalled\n</SYSTEM_MESSAGE>`,
          },
        ]),
      );

      const s2 = await reader.snapshot();
      const tool2 = s2.items.find((item) => item.type === "tool_call");
      expect(tool2).toMatchObject({ status: "completed", error: null });
      expect(tool2?.detail.type === "shell" ? tool2.detail.output : "").toContain("Installed");
      expect(s2.turnState).toBe("idle");
      expect(s2.extendsPrevious(s1)).toBe(true);
    } finally {
      reader.close();
    }
  });
});
