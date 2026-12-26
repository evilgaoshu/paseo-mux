import { describe, expect, it } from "vitest";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import { mapCodexToolDetail } from "../server/harness/codex/tool-detail.js";
import { createCodexIncrementalParser, parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import type { ActivityGroupData } from "../shared/activity-group.js";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

function runTimeline(
  callRecord: Record<string, unknown>,
  outputRecord: Record<string, unknown>,
  namespace = "codex:exit",
) {
  const lines = [
    line({ timestamp: "2026-12-26T08:00:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
    line({ timestamp: "2026-12-26T08:00:01.000Z", ordinal: 1, type: "response_item", payload: callRecord }),
    line({ timestamp: "2026-12-26T08:00:02.000Z", ordinal: 2, type: "response_item", payload: outputRecord }),
    line({ timestamp: "2026-12-26T08:00:03.000Z", ordinal: 3, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
  ];
  const batch = parseCodexSnapshot(lines, { namespace });
  const parser = createCodexIncrementalParser({ namespace });
  const state = parser.createState({ path: "/tmp/codex-exit.jsonl" });
  for (let i = 0; i < lines.length; i++) {
    parser.fold(state, [lines[i]!], i, { path: "/tmp/codex-exit.jsonl" });
  }
  expect(parser.toSnapshot(state, { path: "/tmp/codex-exit.jsonl" })).toEqual(batch);
  return batch.items[0];
}

describe("codex shell exitCode and non-shell failure isolation", () => {
  it.each([
    [
      "read_file with Exit code / Process exited lines",
      "read_file",
      { path: "ci.log" },
      "Step 1 ok\nExit code 1\nExit code: 2\nProcess exited with code 1",
    ],
    [
      "read_file containing a full Codex shell header",
      "read_file",
      { path: "fixture.txt" },
      "Chunk ID: 1a2b3c\nWall time: 0.05 seconds\nProcess exited with code 1\nOutput:\nboom",
    ],
    [
      "apply_patch whose output mentions Exit code",
      "apply_patch",
      "*** Update File: a.ts\n@@\n-1\n+2",
      "Success. Updated files:\nExit code: 1\nProcess exited with code 2",
    ],
    [
      "unknown/MCP tool whose plain-text output mentions Exit code",
      "mcp_search",
      { query: "exit code" },
      "Found 2 matches:\nExit code 1\nProcess exited with code 127",
    ],
  ])("does not mark non-shell %s as failed", (_label, name, input, rawOutput) => {
    const mapped = mapCodexToolDetail(name, input, rawOutput);
    expect(mapped.failed).toBe(false);
    expect(mapped.errorText).toBeUndefined();
  });

  it("keeps non-shell timeline items completed when plain-text output contains exit-code phrases", () => {
    const readItem = runTimeline(
      { type: "function_call", call_id: "c-read", name: "read_file", arguments: JSON.stringify({ path: "ci.log" }) },
      { type: "function_call_output", call_id: "c-read", output: "Exit code: 1\nProcess exited with code 1" },
    );
    expect(readItem).toMatchObject({ type: "tool_call", name: "read_file", status: "completed", error: null });

    const patchItem = runTimeline(
      { type: "custom_tool_call", call_id: "c-patch", name: "apply_patch", input: "*** Update File: a.ts\n@@\n-1\n+2" },
      { type: "custom_tool_call_output", call_id: "c-patch", output: "Success.\nExit code 1" },
    );
    expect(patchItem).toMatchObject({ type: "tool_call", name: "apply_patch", status: "completed", error: null });

    // Orphan function_call_output (no paired call) also does not run plain-text exit-code regex.
    const orphanLines = [
      line({
        timestamp: "2026-12-26T08:00:01.000Z",
        ordinal: 0,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "orphan-1", output: "Process exited with code 1" },
      }),
    ];
    const orphanSnap = parseCodexSnapshot(orphanLines, { namespace: "codex:orphan" });
    expect(orphanSnap.items[0]).toMatchObject({ type: "tool_call", name: "tool", status: "completed", error: null });
  });

  it.each([
    [
      "unified exec_command non-zero header with Original token count",
      "exec_command",
      { cmd: "npm test" },
      "Chunk ID: 1a2b3c\nWall time: 0.1234 seconds\nProcess exited with code 2\nOriginal token count: 512\nOutput:\n1 test failed",
      2,
      true,
      "Command exited with code 2.",
    ],
    [
      "unified exec_command zero header with fake non-zero lines in Output body",
      "exec_command",
      { cmd: "cat ci.log" },
      "Chunk ID: 1a2b3c\nWall time: 0.0500 seconds\nProcess exited with code 0\nOutput:\nProcess exited with code 1\nExit code: 2",
      0,
      false,
      undefined,
    ],
    [
      "unified exec_command running session (no exit code in header) with fake body",
      "exec_command",
      { cmd: "tail -f app.log" },
      "Chunk ID: 1a2b3c\nWall time: 5.0000 seconds\nProcess running with session ID 42\nOutput:\nProcess exited with code 1\nExit code: 1",
      null,
      false,
      undefined,
    ],
    [
      "shell_command Exit code non-zero header with Total output lines",
      "shell_command",
      { command: "false" },
      "Exit code: 127\nWall time: 0.0 seconds\nTotal output lines: 1\nOutput:\nzsh: command not found",
      127,
      true,
      "Command exited with code 127.",
    ],
    [
      "shell_command Exit code 0 header with fake non-zero body and CRLF endings",
      "shell_command",
      { command: "echo test" },
      "Exit code: 0\r\nWall time: 0.0 seconds\r\nOutput:\r\nExit code: 1\r\nProcess exited with code 9",
      0,
      false,
      undefined,
    ],
    [
      "negative/signal exit code in anchored header",
      "exec_command",
      { cmd: "sleep 10" },
      "Chunk ID: dead01\nWall time: 1.0000 seconds\nProcess exited with code -9\nOutput:\nKilled",
      -9,
      true,
      "Command exited with code -9.",
    ],
    [
      "unheadered shell stdout containing Exit code / Process exited",
      "shell",
      { command: "cat log.txt" },
      "Starting build\nExit code: 1\nProcess exited with code 2",
      null,
      false,
      undefined,
    ],
    [
      "unheadered shell stdout starting with Exit code without Output delimiter",
      "shell",
      { command: "echo 'Exit code: 1'" },
      "Exit code: 1\nsome next line",
      null,
      false,
      undefined,
    ],
    [
      "unsafe integer exit code in header",
      "exec_command",
      { cmd: "test" },
      "Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 99999999999999999999\nOutput:\nok",
      null,
      false,
      undefined,
    ],
  ])("parses shell output: %s", (_label, name, input, rawOutput, exitCode, failed, errorText) => {
    const mapped = mapCodexToolDetail(name, input, rawOutput);
    expect(mapped.failed).toBe(failed);
    expect(mapped.errorText).toBe(errorText);
    expect(mapped.detail).toMatchObject({ type: "shell", exitCode });
  });

  it("preserves structured JSON { output, metadata: { exit_code } } and honors explicit payload error flags in batch and incremental timelines", () => {
    const jsonShellFail = runTimeline(
      { type: "function_call", call_id: "c-json", name: "shell", arguments: JSON.stringify({ command: "npm test" }) },
      { type: "function_call_output", call_id: "c-json", output: JSON.stringify({ output: "1 failed", metadata: { exit_code: 1 } }) },
    );
    expect(jsonShellFail).toMatchObject({
      type: "tool_call",
      name: "shell",
      status: "failed",
      error: "Command exited with code 1.",
      detail: { type: "shell", command: "npm test", output: "1 failed", exitCode: 1 },
    });

    const headerShellFail = runTimeline(
      { type: "function_call", call_id: "c-hdr", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test" }) },
      {
        type: "function_call_output",
        call_id: "c-hdr",
        output: "Chunk ID: abcd\nWall time: 0.2 seconds\nProcess exited with code 3\nOutput:\nfailed",
      },
    );
    expect(headerShellFail).toMatchObject({
      type: "tool_call",
      name: "exec_command",
      status: "failed",
      error: "Command exited with code 3.",
      detail: { type: "shell", command: "npm test", exitCode: 3 },
    });

    const explicitIsError = runTimeline(
      { type: "function_call", call_id: "c-err", name: "read_file", arguments: JSON.stringify({ path: "missing.ts" }) },
      { type: "function_call_output", call_id: "c-err", is_error: true, output: "ENOENT: no such file" },
    );
    expect(explicitIsError).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "failed",
      error: "ENOENT: no such file",
    });

    const explicitStatusFailed = runTimeline(
      { type: "function_call", call_id: "c-st", name: "shell", arguments: JSON.stringify({ command: "rm -rf /" }) },
      { type: "function_call_output", call_id: "c-st", status: "failed", output: "Sandbox blocked" },
    );
    expect(explicitStatusFailed).toMatchObject({
      type: "tool_call",
      name: "shell",
      status: "failed",
      error: "Sandbox blocked",
      detail: { type: "shell", command: "rm -rf /", exitCode: null },
    });
  });

  it("keeps compactTimelineSnapshot counts.failed clean for non-shell and stdout exit-code text, while counting real failed headers", () => {
    const lines = [
      line({ timestamp: "2026-12-26T08:10:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({ timestamp: "2026-12-26T08:10:01.000Z", ordinal: 1, type: "response_item", payload: { type: "function_call", call_id: "c1", name: "read_file", arguments: JSON.stringify({ path: "ci.log" }) } }),
      line({ timestamp: "2026-12-26T08:10:01.100Z", ordinal: 2, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Exit code: 1\nProcess exited with code 2" } }),
      line({ timestamp: "2026-12-26T08:10:02.000Z", ordinal: 3, type: "response_item", payload: { type: "function_call", call_id: "c2", name: "exec_command", arguments: JSON.stringify({ cmd: "cat ci.log" }) } }),
      line({ timestamp: "2026-12-26T08:10:02.100Z", ordinal: 4, type: "response_item", payload: { type: "function_call_output", call_id: "c2", output: "Chunk ID: 1a\nWall time: 0.01 seconds\nProcess exited with code 0\nOutput:\nProcess exited with code 1" } }),
      line({ timestamp: "2026-12-26T08:10:03.000Z", ordinal: 5, type: "response_item", payload: { type: "function_call", call_id: "c3", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test" }) } }),
      line({ timestamp: "2026-12-26T08:10:03.100Z", ordinal: 6, type: "response_item", payload: { type: "function_call_output", call_id: "c3", output: "Chunk ID: 1b\nWall time: 0.50 seconds\nProcess exited with code 1\nOutput:\n1 failed" } }),
      line({ timestamp: "2026-12-26T08:10:04.000Z", ordinal: 7, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:compact" });
    const compacted = compactTimelineSnapshot({ ...snap, extendsPrevious: () => false });
    const group = compacted.items.find((item) => item.type === "plugin");
    if (group?.type !== "plugin") throw new Error("expected activity group");
    const data = group.data as unknown as ActivityGroupData;
    expect(data.counts.failed).toBe(1);
    expect(data.steps.map((s) => ({ status: s.status, exitCode: s.exitCode }))).toEqual([
      { status: "completed", exitCode: undefined },
      { status: "completed", exitCode: 0 },
      { status: "failed", exitCode: 1 },
    ]);
  });
});
