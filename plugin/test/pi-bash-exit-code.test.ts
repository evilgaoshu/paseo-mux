import { describe, expect, it } from "vitest";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import { createPiTimelineState, foldPiTimeline, mapPiBranchToProviderItems } from "../server/harness/pi/to-provider-items.js";
import { activePiBranch, parsePiTranscript, type PiEntry } from "../server/harness/pi/transcript.js";

function branchFor(result?: Record<string, unknown>): PiEntry[] {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "pi-exit", timestamp: "2026-12-26T00:00:00.000Z", cwd: "/repo" }),
    JSON.stringify({
      type: "message",
      id: "00000001",
      parentId: null,
      timestamp: "2026-12-26T00:00:01.000Z",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "npm test" } }],
      },
    }),
  ];
  if (result) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: "00000002",
        parentId: "00000001",
        timestamp: "2026-12-26T00:00:02.000Z",
        message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", ...result },
      }),
    );
  }
  const transcript = parsePiTranscript(lines)!;
  return activePiBranch(transcript.entries)!;
}

function bashRow(result?: Record<string, unknown>) {
  const [item] = mapPiBranchToProviderItems(branchFor(result), "pi:exit").items;
  if (item?.type !== "tool_call" || item.detail.type !== "shell") throw new Error("expected a shell row");
  return { ...item, detail: item.detail };
}

describe("pi agent bash toolResult exitCode", () => {
  // Real Pi format (`@earendil-works/pi-coding-agent` `dist/core/tools/bash.js`):
  // `isError: true` with `\n\nCommand exited with code N` appended to result text.
  it("extracts exitCode from failed bash toolResult text, including >8KB output and spoofed earlier lines", () => {
    const failed = bashRow({
      isError: true,
      content: [{ type: "text", text: "Build failed\n\nCommand exited with code 2" }],
    });
    expect(failed).toMatchObject({
      status: "failed",
      error: "Build failed\n\nCommand exited with code 2",
      detail: { command: "npm test", exitCode: 2, output: "Build failed\n\nCommand exited with code 2" },
    });

    expect(
      bashRow({ isError: true, content: [{ type: "text", text: "(no output)\n\nCommand exited with code 1" }] }).detail
        .exitCode,
    ).toBe(1);
    expect(
      bashRow({ isError: true, content: [{ type: "text", text: "Command exited with code 127" }] }).detail.exitCode,
    ).toBe(127);

    // Must parse from untruncated full output (>8KB), not the 8KB-truncated display output.
    const bigText = `${"x".repeat(12_000)}\n\n[Showing lines 101-200 of 200. Full output: /tmp/pi-bash.log]\n\nCommand exited with code 137`;
    expect(bashRow({ isError: true, content: [{ type: "text", text: bigText }] }).detail.exitCode).toBe(137);

    // Stdout containing a fake exit-code paragraph before Pi's real trailing status picks the trailing code.
    expect(
      bashRow({
        isError: true,
        content: [{ type: "text", text: "log\n\nCommand exited with code 7\n\nCommand exited with code 2" }],
      }).detail.exitCode,
    ).toBe(2);
  });

  it("prefers structured exitCode / exit_code fields when present", () => {
    expect(
      bashRow({
        isError: true,
        details: { exitCode: 5 },
        content: [{ type: "text", text: "boom\n\nCommand exited with code 2" }],
      }).detail.exitCode,
    ).toBe(5);
    expect(
      bashRow({
        isError: false,
        details: { exit_code: 0 },
        content: [{ type: "text", text: "ok" }],
      }).detail.exitCode,
    ).toBe(0);
    expect(
      bashRow({
        isError: true,
        exitCode: 9,
        content: [{ type: "text", text: "boom" }],
      }).detail.exitCode,
    ).toBe(9);
  });

  it.each([
    ["a running bash call without toolResult", undefined],
    ["a successful result whose stdout ends with the same sentence", { isError: false, content: [{ type: "text", text: "log\n\nCommand exited with code 7" }] }],
    ["a successful result with standalone exit sentence", { isError: false, content: [{ type: "text", text: "Command exited with code 7" }] }],
    ["an aborted command after fake stdout", { isError: true, content: [{ type: "text", text: "log\n\nCommand exited with code 7\n\nCommand aborted" }] }],
    ["a timed-out command after fake stdout", { isError: true, content: [{ type: "text", text: "log\n\nCommand exited with code 7\n\nCommand timed out after 5 seconds" }] }],
    ["a single-newline line rather than Pi's blank-line status", { isError: true, content: [{ type: "text", text: "log\nCommand exited with code 7" }] }],
    ["trailing text on the same line", { isError: true, content: [{ type: "text", text: "Command exited with code 7 was expected" }] }],
    ["extra lines after the sentence", { isError: true, content: [{ type: "text", text: "Command exited with code 7\nmore" }] }],
    ["exit code 0 in an error text fallback", { isError: true, content: [{ type: "text", text: "Command exited with code 0" }] }],
    ["an unsafe integer", { isError: true, content: [{ type: "text", text: "Command exited with code 99999999999999999999" }] }],
    ["non-integer structured details with no stated code", { isError: true, details: { exitCode: "2" }, content: [{ type: "text", text: "command failed" }] }],
    ["fractional structured details with no stated code", { isError: true, details: { exitCode: 1.5 }, content: [{ type: "text", text: "command failed" }] }],
  ])("leaves exitCode absent for %s", (_name, result) => {
    expect(bashRow(result).detail).not.toHaveProperty("exitCode");
  });

  it("reaches ActivityStep.exitCode identically via incremental folding", () => {
    const branch = branchFor({
      isError: true,
      content: [{ type: "text", text: "FAIL\n\nCommand exited with code 4" }],
    });
    const state = createPiTimelineState("pi:inc");
    for (const entry of branch) foldPiTimeline(state, [entry]);

    const full = mapPiBranchToProviderItems(branch, "pi:inc");
    expect(state.items).toEqual(full.items);

    const [group] = compactTimelineSnapshot({
      items: state.items,
      timestamps: state.timestamps,
      turnState: "idle",
      chainHead: branch.at(-1)?.id ?? null,
      chainIds: branch.map((entry) => entry.id),
      extendsPrevious: () => true,
    }).items;
    expect(group?.type).toBe("plugin");
    if (group?.type === "plugin") {
      expect(group.data).toMatchObject({ steps: [{ kind: "command", status: "failed", exitCode: 4 }] });
    }
  });
});
