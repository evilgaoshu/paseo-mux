import { describe, expect, it } from "vitest";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import { createAgyIncrementalParser, parseAgySnapshot } from "../server/harness/agy/adapter.js";
import type { ParsedJsonlSnapshot } from "../server/harness/jsonl-tail.js";
import type { ActivityGroupData } from "../shared/activity-group.js";

// Header shape as written by agy 1.6.4: "Created At / Completed At / Command exited with code N. / Command output:".
function result(code: number, output = ""): string {
  return `Created At: 2026-12-25T10:00:00+08:00\nCompleted At: 2026-12-25T10:00:01+08:00\nCommand exited with code ${code}.\n\nCommand output:\n${output}`;
}

function call(step: number, command: string): string {
  return JSON.stringify({
    step_index: step,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
  });
}

function generic(step: number, fields: Record<string, unknown>): string {
  return JSON.stringify({ step_index: step, type: "GENERIC", status: "DONE", ...fields });
}

function shellDetails(lines: readonly string[]) {
  return parseAgySnapshot(lines, "agy:exit").items.flatMap((item) =>
    item.type === "tool_call" && item.detail.type === "shell" ? [{ status: item.status, detail: item.detail }] : [],
  );
}

function shellDetail(fields: Record<string, unknown>) {
  return shellDetails([call(1, "npm test"), generic(2, fields)])[0]!;
}

const background = (step: number, task: string) =>
  generic(step, {
    status: "RUNNING",
    content: `Created At: 2026-12-25T10:00:00+08:00\nTool is running as a background task with task id: ${task}\nLog output:\n...`,
  });

const finished = (step: number, task: string, body: string, verb = "finished") =>
  JSON.stringify({
    step_index: step,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T02:00:29Z sender=${task} priority=MESSAGE_PRIORITY_HIGH content=Task id "${task}" ${verb} with result:\n${body}\n</SYSTEM_MESSAGE>`,
  });

describe("agy shell exitCode", () => {
  it("passes a stated foreground exit code through", () => {
    expect(shellDetail({ exit_code: 0, content: result(0, "ok") }).detail.exitCode).toBe(0);
    expect(shellDetail({ content: result(3, "boom") }).detail.exitCode).toBe(3);
    expect(shellDetail({ exit_code: 2 }).detail.exitCode).toBe(2);
    const failed = shellDetail({ status: "ERROR", error: "Command exited with code 1", content: "FAIL src/app.test.ts" });
    expect(failed).toMatchObject({ status: "failed", detail: { exitCode: 1 } });
  });

  it.each([
    ["old entry with output only", { content: "FAIL src/app.test.ts" }],
    ["the sentence inside command output", { content: "build log\nCommand exited with code 1.\n" }],
    [
      "the sentence after Command output:",
      { content: "Created At: x\nCompleted At: y\nDone.\n\nCommand output:\nCommand exited with code 1." },
    ],
    ["a string exit_code", { exit_code: "1", content: "ok" }],
    ["a fractional exit_code", { exit_code: 1.5, content: "ok" }],
    ["a null exit_code", { exit_code: null, content: "ok" }],
    ["a non-exit error", { status: "ERROR", error: "permission denied", content: "denied" }],
    ["a canceled command", { status: "CANCELED", content: "Created At: x\nCompleted At: y\nStep was canceled" }],
  ])("leaves exitCode absent for %s", (_name, fields) => {
    expect(shellDetail(fields).detail).not.toHaveProperty("exitCode");
  });

  it("marks a foreground command that states a non-zero code as failed and keeps its output", () => {
    const content = result(3, "boom");
    const items = parseAgySnapshot([call(1, "npm test"), generic(2, { content })], "agy:exit").items;
    expect(items).toMatchObject([
      { status: "failed", error: "Command exited with code 3.", detail: { output: content, exitCode: 3 } },
    ]);
    const own = parseAgySnapshot([call(1, "x"), generic(2, { exit_code: 2, error: "boom" })], "agy:exit").items;
    expect(own).toMatchObject([{ status: "failed", error: "boom" }]);
  });

  it.each([
    ["exit code 0", { exit_code: 0 }, "completed"],
    ["no stated code", { content: "FAIL" }, "completed"],
    ["a canceled command", { status: "CANCELED", exit_code: 1 }, "canceled"],
    ["a running command", { status: "RUNNING", exit_code: 1 }, "running"],
  ])("does not fail %s", (_name, fields, status) => {
    expect(shellDetail(fields).status).toBe(status);
  });

  it("does not fail a tool that is not a shell command on the same sentence", () => {
    const read = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "view_file", args: { AbsolutePath: "/tmp/ci.log" } }],
    });
    const items = parseAgySnapshot([read, generic(2, { content: result(1) })], "agy:exit").items;
    expect(items).toMatchObject([{ status: "completed", error: null }]);
  });

  it("carries the code of a background command only once it has finished and states one", () => {
    const tasks = ["c/task-1", "c/task-2", "c/task-3", "c/task-4"];
    const started = tasks.flatMap((task, i) => [call(i * 2 + 1, task), background(i * 2 + 2, task)]);
    for (const { detail } of shellDetails(started)) expect(detail).not.toHaveProperty("exitCode");

    const done = shellDetails([
      ...started,
      finished(20, "c/task-1", "Duration: 17s\nCommand exited with code 0.\n\nCommand output:\nok"),
      finished(21, "c/task-2", "Duration: 11s\nCommand exited with code 2.\n\nCommand output:\nBuild failed"),
      finished(22, "c/task-3", "Duration: 1s\n\nCommand output:\nCommand exited with code 7."),
      finished(23, "c/task-4", "Tool execution was canceled", "was canceled"),
    ]);
    expect(done.map((d) => [d.status, d.detail.exitCode])).toEqual([
      ["completed", 0],
      ["failed", 2],
      ["completed", undefined],
      ["canceled", undefined],
    ]);
    expect(done[2]!.detail).not.toHaveProperty("exitCode");
  });

  it("reaches ActivityStep.exitCode, the same incrementally as from the full history", () => {
    const lines = [
      call(1, "npm test"),
      generic(2, { exit_code: 1, content: result(1, "boom") }),
      call(3, "echo old"),
      generic(4, { content: "old" }),
      call(5, "npm run build"),
      background(6, "c/task-9"),
      finished(7, "c/task-9", "Duration: 2s\nCommand exited with code 0.\n\nCommand output:\nbuilt"),
    ];
    const steps = (snapshot: ParsedJsonlSnapshot) => {
      const [group] = compactTimelineSnapshot({ ...snapshot, extendsPrevious: () => true }).items;
      if (group?.type !== "plugin") throw new Error("expected an activity group");
      return (group.data as unknown as ActivityGroupData).steps;
    };
    const full = steps(parseAgySnapshot(lines, "agy:exit"));
    expect(full.map((step) => step.exitCode)).toEqual([1, undefined, 0]);
    expect(full[1]).not.toHaveProperty("exitCode");

    const parser = createAgyIncrementalParser("agy:exit");
    const state = parser.createState({ path: "t.jsonl" });
    for (const [index, line] of lines.entries()) parser.fold(state, [line], index, { path: "t.jsonl" });
    expect(steps(parser.toSnapshot(state, { path: "t.jsonl" }))).toEqual(full);
  });
});
