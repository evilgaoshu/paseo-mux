import { describe, expect, it } from "vitest";
import { EMPTY_SUMMARY } from "../server/activity.js";
import { foldClaudeTranscriptLines } from "../server/harness/claude/activity.js";
import { parseClaudeSnapshot } from "../server/harness/claude/adapter.js";

const j = (obj: Record<string, unknown>) => JSON.stringify(obj);

const REPORT = '<agent-message from="ac4e">\n[Subagent hand-back] The report follows:\n  Done.\n</agent-message>';

/** Same shape as Claude Code 2.1.332-2.1.358 writes when a message is delivered during a turn. */
function queued(prompt: unknown, extra: Record<string, unknown>) {
  return j({
    type: "attachment",
    uuid: "q1",
    parentUuid: "r1",
    isSidechain: false,
    timestamp: "2026-12-27T10:05:00.000Z",
    attachment: { type: "queued_command", commandMode: "prompt", prompt, source_uuid: "src-1", ...extra },
  });
}

const turn = [
  j({ type: "user", uuid: "u1", parentUuid: null, isSidechain: false, timestamp: "2026-12-27T10:00:00.000Z", message: { role: "user", content: "Start" } }),
  j({ type: "assistant", uuid: "a1", parentUuid: "u1", isSidechain: false, message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], stop_reason: "tool_use" } }),
  j({ type: "user", uuid: "r1", parentUuid: "a1", isSidechain: false, timestamp: "2026-12-27T10:01:00.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
];

const userTexts = (lines: string[]) =>
  parseClaudeSnapshot(lines, "claude:agent-message").items.flatMap((item) => (item.type === "user_message" ? [item.text] : []));
const lastUserAt = (lines: string[]) => foldClaudeTranscriptLines(EMPTY_SUMMARY, lines).lastUserAt;

describe("Claude messages from other agents delivered during a turn", () => {
  it.each([
    ["marked isMeta with a peer origin", { isMeta: true, origin: { kind: "peer", from: "ac4e", handback: true } }],
    ["with a peer origin only", { origin: { kind: "peer", from: "ac4e" } }],
    ["marked isMeta only", { isMeta: true }],
  ])("does not show a report %s as a user message and keeps the turn working", (_name, extra) => {
    const lines = [...turn, queued(REPORT, extra)];
    expect(userTexts(lines)).toEqual(["Start"]);
    const snapshot = parseClaudeSnapshot(lines, "claude:agent-message");
    expect(snapshot.turnState).toBe("working");
    expect(snapshot.lastSystemTurnStartId).toBe("q1");
    expect(lastUserAt(lines)).toBe("2026-12-27T10:01:00.000Z");
  });

  /** With an image, Claude Code writes `prompt` as content blocks instead of a string. */
  const blocks = (text: string) => [
    { type: "text", text },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
  ];

  it.each([
    ["a peer's report", blocks(REPORT), { isMeta: true, origin: { kind: "peer", from: "ac4e" } }],
    ["a peer's image without text", blocks("").slice(1), { origin: { kind: "peer", from: "ac4e" } }],
    ["a task notification", blocks("<task-notification><status>completed</status></task-notification>"), {}],
  ])("does not show %s recorded as content blocks as a user message and keeps the turn working", (_name, prompt, extra) => {
    const lines = [...turn, queued(prompt, extra)];
    expect(userTexts(lines)).toEqual(["Start"]);
    const snapshot = parseClaudeSnapshot(lines, "claude:agent-message");
    expect(snapshot.turnState).toBe("working");
    expect(snapshot.lastSystemTurnStartId).toBe("q1");
  });

  it.each([
    ["recorded as human", REPORT, { origin: { kind: "human" }, humanTurn: true }],
    ["without an origin (older Claude Code)", "Also check the docs", {}],
  ])("still shows a prompt the user queued, %s", (_name, prompt, extra) => {
    const lines = [...turn, queued(prompt, extra)];
    expect(userTexts(lines)).toEqual(["Start", prompt]);
    expect(lastUserAt(lines)).toBe("2026-12-27T10:05:00.000Z");
  });
});
