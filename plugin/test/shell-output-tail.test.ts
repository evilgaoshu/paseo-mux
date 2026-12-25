import { describe, expect, it } from "vitest";
import { compactTimelineSnapshot, MAX_STEP_DETAIL_CHARS } from "../server/compact-timeline.js";
import { createAgyIncrementalParser, parseAgySnapshot } from "../server/harness/agy/adapter.js";
import { mapAgyToolDetail } from "../server/harness/agy/to-provider-items.js";
import { extractToolDetail } from "../server/harness/claude/tool-detail.js";
import { mapCodexToolDetail } from "../server/harness/codex/tool-detail.js";
import type { ParsedJsonlSnapshot } from "../server/harness/jsonl-tail.js";
import { mapPiBranchToProviderItems } from "../server/harness/pi/to-provider-items.js";
import type { PiEntry } from "../server/harness/pi/transcript.js";
import type { ActivityGroupData } from "../shared/activity-group.js";

const MARKER = "\n… [output omitted] …\n";
const HEAD = "RUN v4 starting";
const SUMMARY = "Tests 75 passed (75)";
const progress = (lines: number) => Array.from({ length: lines }, (_, i) => `progress line ${i}`).join("\n");
/** Longer than every adapter's 8192-character limit. */
const LONG = `${HEAD}\n${progress(1000)}\n${SUMMARY}`;

type Snapshot = Pick<ParsedJsonlSnapshot, "items" | "timestamps">;

function steps(snapshot: Snapshot) {
  const [group] = compactTimelineSnapshot({
    turnState: "idle",
    chainHead: null,
    chainIds: [],
    ...snapshot,
    extendsPrevious: () => true,
  }).items;
  if (group?.type !== "plugin") throw new Error("expected an activity group");
  return (group.data as unknown as ActivityGroupData).steps;
}

function compacted(detail: unknown): string {
  const item = { type: "tool_call", id: "t", callId: "t", name: "bash", status: "completed", error: null, detail };
  return steps({ items: [item] as Snapshot["items"], timestamps: {} })[0]!.detail!;
}

const shell = (output: string) => ({ type: "shell", command: "npm test", output });

function expectBothEnds(output: string | undefined, limit: number) {
  expect(output!.length).toBeLessThanOrEqual(limit);
  expect(output!.startsWith(`${HEAD}\n`)).toBe(true);
  expect(output!.endsWith(`\n${SUMMARY}`)).toBe(true);
  expect(output!.split(MARKER)).toHaveLength(2);
}

describe("compact timeline shell output", () => {
  it("keeps the head and a larger tail on line boundaries, within the budget", () => {
    const detail = compacted(shell(LONG));
    expectBothEnds(detail, MAX_STEP_DETAIL_CHARS);
    const [head, tail] = detail.split(MARKER) as [string, string];
    expect(tail.length).toBeGreaterThan(head.length * 1.5);
    expect(head).toMatch(/\nprogress line \d+$/);
    expect(tail).toMatch(/^progress line \d+\n/);
  });

  it("leaves output within the limit unchanged", () => {
    const exact = "x".repeat(MAX_STEP_DETAIL_CHARS);
    expect(compacted(shell(exact))).toBe(exact);
    expect(compacted(shell("ok\ndone"))).toBe("ok\ndone");
  });

  it("does not split surrogate pairs", () => {
    for (const pad of ["", "a", "ab", "abc"]) {
      const detail = compacted(shell(`${pad}${"😀".repeat(2000)}${pad}`));
      expect(detail.length).toBeLessThanOrEqual(MAX_STEP_DETAIL_CHARS);
      expect(detail).toContain(MARKER);
      expect(detail.isWellFormed()).toBe(true);
    }
  });

  it("still cuts other step details at the end only", () => {
    const item = { type: "tool_call", id: "r", callId: "r", name: "read", status: "completed", error: null };
    const [step] = steps({
      items: [{ ...item, detail: { type: "read", filePath: "a.txt", content: LONG } }] as Snapshot["items"],
      timestamps: {},
    });
    expect(step!.detail).toBe(`${LONG.slice(0, MAX_STEP_DETAIL_CHARS - 1)}…`);
  });

  const piTool: PiEntry[] = [
    { type: "message", id: "1", parentId: null, message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command: "npm test" } }] } },
    { type: "message", id: "2", parentId: "1", message: { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: LONG }] } },
  ] as unknown as PiEntry[];
  const piUser: PiEntry[] = [
    { type: "message", id: "1", parentId: null, message: { role: "bashExecution", command: "npm test", output: LONG, exitCode: 0 } },
  ] as unknown as PiEntry[];
  const piDetail = (branch: PiEntry[]) => {
    const item = mapPiBranchToProviderItems(branch, "pi:t").items.find((row) => row.type === "tool_call");
    return item?.type === "tool_call" ? item.detail : undefined;
  };
  const bash = { command: "npm test" };

  it.each([
    ["claude stdout", () => extractToolDetail("Bash", bash, { content: "ignored" }, { stdout: LONG, stderr: "" })],
    ["claude failed command text", () => extractToolDetail("Bash", bash, { is_error: true, content: LONG })],
    ["claude failed command blocks", () => extractToolDetail("Bash", bash, { is_error: true, content: [{ type: "text", text: LONG }] })],
    ["codex text", () => mapCodexToolDetail("exec_command", { cmd: "npm test" }, LONG).detail],
    ["codex JSON", () => mapCodexToolDetail("shell", bash, JSON.stringify({ output: LONG, metadata: { exit_code: 1 } })).detail],
    ["agy", () => mapAgyToolDetail("run_command", { CommandLine: "npm test" }, LONG, "completed")],
    ["pi bash tool", () => piDetail(piTool)],
    ["pi user command", () => piDetail(piUser)],
  ])("keeps the tail of %s through the adapter and compaction", (_name, build) => {
    const detail = build();
    if (detail?.type !== "shell") throw new Error("expected a shell detail");
    expectBothEnds(detail.output, 8192);
    expectBothEnds(compacted(detail), MAX_STEP_DETAIL_CHARS);
  });

  it.each([
    ["an empty stdout with stderr", { stdout: "", stderr: "boom" }, "boom"],
    ["both streams", { stdout: "out", stderr: "boom" }, "out\nboom"],
    ["stdout with an empty stderr", { stdout: "out", stderr: "" }, "out"],
    ["two empty streams, not the result text", { stdout: "", stderr: "" }, ""],
  ])("shows %s for claude", (_name, streams, expected) => {
    const detail = extractToolDetail("Bash", bash, { content: "(Bash completed with no output)" }, streams);
    expect(detail).toMatchObject({ type: "shell", output: expected });
  });

  it("renders the same incrementally as from the full history", () => {
    const lines = [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: LONG },
    ].map((record) => JSON.stringify(record));
    const full = steps(parseAgySnapshot(lines, "agy:tail"));
    const parser = createAgyIncrementalParser("agy:tail");
    const state = parser.createState({ path: "t.jsonl" });
    for (const [index, line] of lines.entries()) parser.fold(state, [line], index, { path: "t.jsonl" });
    expect(steps(parser.toSnapshot(state, { path: "t.jsonl" }))).toEqual(full);
    expectBothEnds(full[0]!.detail, MAX_STEP_DETAIL_CHARS);
  });
});
