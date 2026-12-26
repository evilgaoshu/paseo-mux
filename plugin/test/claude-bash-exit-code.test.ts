import { describe, expect, it } from "vitest";
import { createClaudeIncrementalParser, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";

function lines(result: Record<string, unknown>, toolUseResult?: unknown): string[] {
  return [
    JSON.stringify({
      type: "assistant",
      uuid: "a1",
      parentUuid: null,
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "npm test" } }] },
    }),
    JSON.stringify({
      type: "user",
      uuid: "u1",
      parentUuid: "a1",
      ...(toolUseResult === undefined ? {} : { toolUseResult }),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", ...result }] },
    }),
  ];
}

function bashRow(result: Record<string, unknown>, toolUseResult?: unknown) {
  const [item] = parseClaudeSnapshot(lines(result, toolUseResult), "claude:exit").items;
  if (item?.type !== "tool_call" || item.detail.type !== "shell") throw new Error("expected a shell row");
  return { ...item, detail: item.detail };
}

describe("claude shell exitCode", () => {
  // Shape written by Claude Code: the code is the first line of the result, and `toolUseResult` is a string.
  it("reads the code a failed result states, without changing status, error or output", () => {
    const content = "Exit code 2\nBuild failed";
    expect(bashRow({ is_error: true, content }, `Error: ${content}`)).toMatchObject({
      status: "failed",
      error: content,
      detail: { exitCode: 2, output: content },
    });
    // Sub-agent results may carry no `toolUseResult`, the content may be text blocks, and the line may be alone.
    expect(bashRow({ is_error: true, content: [{ type: "text", text: "Exit code 127" }] }).detail.exitCode).toBe(127);
  });

  it("prefers a structured exitCode", () => {
    expect(bashRow({ is_error: true, content: "Exit code 2" }, { exitCode: 5 }).detail.exitCode).toBe(5);
  });

  it.each([
    ["a successful result", { content: "Exit code 1\nfrom the output" }],
    ["an error that states no code", { is_error: true, content: "Command timed out" }],
    ["the words later in the output", { is_error: true, content: "build log\nExit code 1\n" }],
    ["more text on the first line", { is_error: true, content: "Exit code 1 was expected" }],
    ["an unsafe integer", { is_error: true, content: "Exit code 99999999999999999999" }],
  ])("leaves exitCode absent for %s", (_name, result) => {
    expect(bashRow(result).detail).not.toHaveProperty("exitCode");
  });

  it("reads the same code incrementally", () => {
    const parser = createClaudeIncrementalParser("claude:exit");
    const state = parser.createState({ path: "t.jsonl" });
    for (const [index, line] of lines({ is_error: true, content: "Exit code 1\nboom" }).entries()) {
      parser.fold(state, [line], index, { path: "t.jsonl" });
    }
    expect(parser.toSnapshot(state, { path: "t.jsonl" }).items).toMatchObject([{ detail: { exitCode: 1 } }]);
  });
});
