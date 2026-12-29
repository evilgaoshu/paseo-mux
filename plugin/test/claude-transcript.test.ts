import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_SUMMARY } from "../server/activity.js";
import { foldClaudeTranscriptLines } from "../server/harness/claude/activity.js";
import { openClaudeTranscript, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { diffTimeline, emptyTimelineState } from "../server/timeline.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-transcript-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const line = (value: unknown) => JSON.stringify(value);

describe("Claude Code JSONL transcript parsing & mapping", () => {
  it("parses multi-line assistant blocks, pairs all tool types, skips noise/sidechains, and tracks usage once per message", () => {
    const lines = [
      // Noise records (must be skipped for timeline)
      line({ type: "permission-mode", permissionMode: "default", timestamp: "2026-10-01T10:00:00.000Z" }),
      line({ type: "api-request", params: { model: "claude-sonnet-4-6" }, timestamp: "2026-10-01T10:00:00.500Z" }),
      line({ type: "file-history-snapshot", snapshot: {}, timestamp: "2026-10-01T10:00:00.600Z" }),
      line({ type: "summary", summary: "Fix login redirect bug" }),
      // Synthetic user wrapper (must be skipped)
      line({
        type: "user",
        uuid: "u-meta",
        parentUuid: null,
        isMeta: true,
        timestamp: "2026-10-01T10:00:00.700Z",
        message: { role: "user", content: "<local-command-caveat>ignore me</local-command-caveat>" },
      }),
      // Real user prompt
      line({
        type: "user",
        uuid: "u1",
        parentUuid: "u-meta",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: { role: "user", content: "Inspect and fix auth.ts" },
      }),
      // Sidechain subagent message (must be ignored completely)
      line({
        type: "assistant",
        uuid: "sub-1",
        parentUuid: "u1",
        isSidechain: true,
        timestamp: "2026-10-01T10:00:01.500Z",
        message: { id: "msg-sub", model: "claude-haiku-4-5", role: "assistant", content: [{ type: "text", text: "subagent noise" }], stop_reason: "end_turn" },
      }),
      // Claude 2.1.x multi-line assistant turn sharing message.id = "msg-1"
      line({
        type: "assistant",
        uuid: "a1-think",
        parentUuid: "u1",
        effort: "high",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          id: "msg-1",
          model: "claude-opus-4-6",
          role: "assistant",
          content: [{ type: "thinking", thinking: "Let me read auth.ts first." }],
          stop_reason: null,
          usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 20 },
        },
      }),
      line({
        type: "assistant",
        uuid: "a1-tools",
        parentUuid: "a1-think",
        timestamp: "2026-10-01T10:00:02.500Z",
        message: {
          id: "msg-1",
          model: "claude-opus-4-6",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "npm test", cwd: "/repo" } },
            { type: "tool_use", id: "tu-read", name: "Read", input: { file_path: "/repo/auth.ts", offset: 1, limit: 50 } },
            { type: "tool_use", id: "tu-edit", name: "Edit", input: { file_path: "/repo/auth.ts", old_string: "a", new_string: "b" } },
            { type: "tool_use", id: "tu-medit", name: "MultiEdit", input: { file_path: "/repo/auth.ts", edits: [{ old_string: "c", new_string: "d" }] } },
            { type: "tool_use", id: "tu-write", name: "Write", input: { file_path: "/repo/new.ts", content: "export {};" } },
            { type: "tool_use", id: "tu-grep", name: "Grep", input: { pattern: "login", path: "/repo" } },
            { type: "tool_use", id: "tu-custom", name: "CustomInspect", input: { target: "auth.ts", base64Secret: "skip-me" } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 20 },
        },
      }),
      // Tool results
      line({
        type: "user",
        uuid: "tr-1",
        parentUuid: "a1-tools",
        timestamp: "2026-10-01T10:00:03.000Z",
        toolUseResult: { stdout: "all green", stderr: "", exitCode: 0 },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-bash", content: "ok" }] },
      }),
      line({
        type: "user",
        uuid: "tr-2",
        parentUuid: "tr-1",
        timestamp: "2026-10-01T10:00:03.200Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-read", content: [{ type: "text", text: "line 1" }] },
            { type: "tool_result", tool_use_id: "tu-edit", content: "edited" },
            { type: "tool_result", tool_use_id: "tu-medit", content: "multi-edited" },
            { type: "tool_result", tool_use_id: "tu-write", content: "disk full", is_error: true },
            { type: "tool_result", tool_use_id: "tu-grep", content: "auth.ts:10" },
            { type: "tool_result", tool_use_id: "tu-custom", content: "inspected ok" },
          ],
        },
      }),
      // Final assistant text
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "tr-2",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: {
          id: "msg-2",
          model: "claude-opus-4-6",
          role: "assistant",
          content: [{ type: "text", text: "Fixed auth.ts." }],
          stop_reason: "end_turn",
          usage: { input_tokens: 50, output_tokens: 15, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 },
        },
      }),
      line({
        type: "system",
        subtype: "turn_duration",
        uuid: "sys-dur",
        parentUuid: "a2",
        durationMs: 3000,
        timestamp: "2026-10-01T10:00:04.100Z",
      }),
      line({ type: "cost-state", totalCostUSD: 0.042, modelUsage: { "claude-opus-4-6": {} } }),
    ];

    const snapshot = parseClaudeSnapshot(lines, "claude:s1", "2026-10-01T10:00:04.100Z");
    expect(snapshot.title).toBe("Fix login redirect bug");
    expect(snapshot.model).toBe("claude-opus-4-6");
    expect(snapshot.thinkingLevel).toBe("high");
    expect(snapshot.turnState).toBe("idle");
    expect(snapshot.lastTurnEnd).toBe("completed");
    expect(snapshot.lastTurnEndId).toBe("sys-dur");
    // Usage must NOT double-count msg-1 across its 2 sibling lines, and contextWindowUsedTokens reflects latest turn (msg-2: 50+100+0)!
    expect(snapshot.usage).toEqual({
      inputTokens: 150,
      cachedInputTokens: 600,
      outputTokens: 55,
      totalCostUsd: 0.042,
      contextWindowUsedTokens: 150,
      contextWindowMaxTokens: 200_000,
    });

    expect(snapshot.items.map((i) => i.type)).toEqual([
      "user_message",
      "reasoning",
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call",
      "assistant_message",
    ]);

    const tools = snapshot.items.filter((i) => i.type === "tool_call");
    expect(tools[0]).toMatchObject({
      name: "Bash",
      callId: "tu-bash",
      status: "completed",
      detail: { type: "shell", command: "npm test", cwd: "/repo", output: "all green", exitCode: 0 },
    });
    expect(tools[1]).toMatchObject({
      name: "Read",
      status: "completed",
      detail: { type: "read", filePath: "/repo/auth.ts", offset: 1, limit: 50, content: "line 1" },
    });
    expect(tools[2]).toMatchObject({
      name: "Edit",
      status: "completed",
      detail: { type: "edit", filePath: "/repo/auth.ts", oldString: "a", newString: "b" },
    });
    expect(tools[3]).toMatchObject({
      name: "MultiEdit",
      status: "completed",
      detail: { type: "edit", filePath: "/repo/auth.ts", oldString: "c", newString: "d" },
    });
    expect(tools[4]).toMatchObject({
      name: "Write",
      status: "failed",
      error: "disk full",
      detail: { type: "write", filePath: "/repo/new.ts", content: "export {};" },
    });
    expect(tools[5]).toMatchObject({
      name: "Grep",
      status: "completed",
      detail: { type: "search", query: "login", toolName: "grep", content: "auth.ts:10" },
    });
    expect(tools[6]).toMatchObject({
      name: "CustomInspect",
      status: "completed",
      detail: { type: "unknown", input: { target: "auth.ts" }, output: "inspected ok" },
    });
    if (tools[6]?.type === "tool_call" && tools[6].detail.type === "unknown") {
      expect(tools[6].detail.input).not.toHaveProperty("base64Secret");
    }
  });

  it("shows a recap written while the user is away as a notice, without touching the finished turn", () => {
    const recap = (content: unknown, uuid = "r1", parentUuid = "d1") =>
      line({ type: "system", subtype: "away_summary", uuid, parentUuid, content, timestamp: "2026-10-01T10:05:00.000Z" });
    const turn = [
      line({ type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "Fix it" } }),
      line({
        type: "assistant", uuid: "a1", parentUuid: "u1",
        message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Fixed." }], stop_reason: "end_turn" },
      }),
      line({ type: "system", subtype: "turn_duration", uuid: "d1", parentUuid: "a1", durationMs: 10 }),
    ];
    const before = parseClaudeSnapshot(turn, "claude:s");
    const after = parseClaudeSnapshot([...turn, recap("PR #1 已合并，下一步是发布。 (turn off recaps in /config)")], "claude:s");

    expect(after.items.slice(0, -1)).toEqual(before.items);
    expect(after.items.at(-1)).toMatchObject({ type: "notification", level: "info", message: "Recap: PR #1 已合并，下一步是发布。" });
    expect(after.timestamps[after.items.at(-1)!.id]).toBe("2026-10-01T10:05:00.000Z");
    expect(after).toMatchObject({ turnState: "idle", lastTurnEnd: before.lastTurnEnd, lastTurnEndId: before.lastTurnEndId });

    expect(parseClaudeSnapshot([...turn, recap("Plain recap.")], "claude:s").items.at(-1)).toMatchObject({ message: "Recap: Plain recap." });
    for (const empty of [undefined, "", " (turn off recaps in /config)"]) {
      expect(parseClaudeSnapshot([...turn, recap(empty)], "claude:s").items).toEqual(before.items);
    }
  });

  it("reconstructs active branch via parentUuid and preserves history across compact_boundary logicalParentUuid", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "First" } }),
      line({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-10-01T10:00:01.000Z", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Reply 1" }], stop_reason: "end_turn" } }),
      // Abandoned branch after /rewind
      line({ type: "user", uuid: "u2-old", parentUuid: "a1", timestamp: "2026-10-01T10:00:02.000Z", message: { role: "user", content: "Abandoned prompt" } }),
      line({ type: "assistant", uuid: "a2-old", parentUuid: "u2-old", timestamp: "2026-10-01T10:00:03.000Z", message: { id: "m2-old", role: "assistant", content: [{ type: "text", text: "Abandoned reply" }], stop_reason: "end_turn" } }),
      // Active branch continuing from a1 via compact_boundary
      line({
        type: "system",
        subtype: "compact_boundary",
        uuid: "cmp-1",
        parentUuid: null,
        logicalParentUuid: "a1",
        timestamp: "2026-10-01T10:00:04.000Z",
        compactMetadata: { trigger: "auto", preTokens: 42000 },
      }),
      line({ type: "user", uuid: "u2-new", parentUuid: "cmp-1", timestamp: "2026-10-01T10:00:05.000Z", message: { role: "user", content: "New prompt" } }),
      line({ type: "assistant", uuid: "a2-new", parentUuid: "u2-new", timestamp: "2026-10-01T10:00:06.000Z", message: { id: "m2-new", role: "assistant", content: [{ type: "text", text: "New reply" }], stop_reason: "end_turn" } }),
    ];

    const snapshot = parseClaudeSnapshot(lines, "claude:s2");
    expect(snapshot.chainIds).toEqual(["u1", "a1", "cmp-1", "u2-new", "a2-new"]);
    expect(snapshot.items.map((item) => item.type)).toEqual([
      "user_message",
      "assistant_message",
      "compaction",
      "user_message",
      "assistant_message",
    ]);
    expect(snapshot.items[2]).toMatchObject({ type: "compaction", status: "completed", trigger: "auto", preTokens: 42000 });
    expect(snapshot.items.some((item) => "text" in item && item.text.includes("Abandoned"))).toBe(false);
  });

  it.each([
    ["text and an image", [{ type: "text", text: "[Image #1] look at this" }, { type: "image" }], "[Image #1] look at this"],
    ["several text parts", [{ type: "text", text: "one" }, { type: "image" }, { type: "text", text: "two" }], "one\ntwo"],
    ["an image only", [{ type: "image" }], "[Image attached]"],
  ])("shows a queued prompt recorded as content blocks: %s", (_name, prompt, text) => {
    const snapshot = parseClaudeSnapshot(
      [line({ type: "attachment", uuid: "att-1", parentUuid: null, attachment: { type: "queued_command", commandMode: "prompt", prompt, source_uuid: "src-1" } })],
      "claude:queued-blocks",
    );
    expect(snapshot.items).toMatchObject([{ type: "user_message", messageId: "src-1", text }]);
    expect(snapshot.turnState).toBe("working");
  });

  it("handles steered queued_command attachments, api_error retries vs fatal errors, and working turn states", () => {
    const workingLines = [
      line({
        type: "attachment",
        uuid: "att-1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:00.000Z",
        attachment: { type: "queued_command", commandMode: "prompt", prompt: "Steered prompt", source_uuid: "src-1" },
      }),
      line({
        type: "attachment",
        uuid: "att-ignore",
        parentUuid: "att-1",
        timestamp: "2026-10-01T10:00:00.500Z",
        attachment: { type: "file_context", path: "/repo/a.ts" },
      }),
      line({
        type: "system",
        subtype: "api_error",
        uuid: "retry-1",
        parentUuid: "att-ignore",
        retryAttempt: 1,
        maxRetries: 3,
        error: { message: "Rate limited, retrying..." },
        timestamp: "2026-10-01T10:00:01.000Z",
      }),
      line({
        type: "assistant",
        uuid: "a-open",
        parentUuid: "retry-1",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: { id: "m-open", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 1" } }], stop_reason: "tool_use" },
      }),
    ];

    const working = parseClaudeSnapshot(workingLines, "claude:s3");
    expect(working.turnState).toBe("working");
    expect(working.lastTurnEnd).toBeUndefined();
    expect(working.items[0]).toMatchObject({ type: "user_message", messageId: "src-1", text: "Steered prompt" });
    expect(working.items[1]).toMatchObject({ type: "notification", level: "warning", message: "Rate limited, retrying..." });
    expect(working.items[2]).toMatchObject({ type: "tool_call", status: "running" });

    // Fatal API error ends the turn with lastTurnEnd: "error".
    const fatalLines = [
      ...workingLines,
      line({
        type: "user",
        uuid: "tr-cancel",
        parentUuid: "a-open",
        toolUseResult: { interrupted: true },
        timestamp: "2026-10-01T10:00:03.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "interrupted" }] },
      }),
      line({
        type: "assistant",
        uuid: "a-err",
        parentUuid: "tr-cancel",
        isApiErrorMessage: true,
        error: "authentication_failed",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: { id: "m-err", role: "assistant", content: [{ type: "text", text: "Auth failed" }], stop_reason: "end_turn" },
      }),
    ];
    const failed = parseClaudeSnapshot(fatalLines, "claude:s3");
    expect(failed.turnState).toBe("idle");
    expect(failed.lastTurnEnd).toBe("error");
    expect(failed.items.find((i) => i.type === "tool_call")).toMatchObject({ status: "canceled" });
    expect(failed.items.at(-1)).toMatchObject({ type: "error", message: "authentication_failed" });
  });

  it("tails lazily created files, tolerates partial trailing lines, and detects branch divergence", async () => {
    const home = join(dir, "home");
    const cwd = join(dir, "repo");
    const sessionId = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    const projectDir = join(home, ".claude", "projects", encodeClaudeCwd(cwd));
    const file = join(projectDir, `${sessionId}.jsonl`);

    const reader = openClaudeTranscript(
      {
        path: file,
        nativeSessionKey: sessionId,
        ref: { kind: "id", value: sessionId },
        cwd,
        pathContext: { home, env: {} },
        resolved: false,
      },
      { pollMs: 50 },
    );

    try {
      // Before turn 1: file does not exist yet -> empty idle snapshot.
      const s0 = await reader.snapshot();
      expect(s0.items).toEqual([]);
      expect(s0.turnState).toBe("idle");

      // Create file with one complete line + truncated second line.
      await mkdir(projectDir, { recursive: true });
      await writeFile(
        file,
        `${line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Hi" } })}\n{"type":"assistant","uuid":"a1"`,
      );
      const s1 = await reader.snapshot();
      expect(s1.items).toHaveLength(1);
      expect(s1.turnState).toBe("working");
      expect(s1.extendsPrevious(s0)).toBe(true);

      // Complete the trailing line.
      await appendFile(
        file,
        `,"parentUuid":"u1","timestamp":"2026-10-01T10:00:01.000Z","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"Hello!"}],"stop_reason":"end_turn"}}\n`,
      );
      const s2 = await reader.snapshot();
      expect(s2.items).toHaveLength(2);
      expect(s2.turnState).toBe("idle");
      expect(s2.lastTurnEnd).toBe("completed");
      expect(s2.extendsPrevious(s1)).toBe(true);

      // Rewind file atomically -> extendsPrevious returns false.
      const replaced = join(projectDir, `${sessionId}.tmp`);
      await writeFile(
        replaced,
        `${line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Hi" } })}\n${line({ type: "assistant", uuid: "a-alt", parentUuid: "u1", timestamp: "2026-10-01T10:00:02.000Z", message: { id: "m-alt", role: "assistant", content: [{ type: "text", text: "Alternate" }], stop_reason: "end_turn" } })}\n`,
      );
      await rename(replaced, file);
      const s3 = await reader.snapshot();
      expect(s3.extendsPrevious(s2)).toBe(false);
    } finally {
      reader.close();
    }
  });

  it("folds overview activity/model facts cleanly via foldClaudeTranscriptLines", () => {
    const summary = foldClaudeTranscriptLines(EMPTY_SUMMARY, [
      "not-json",
      line({ type: "user", isSidechain: true, timestamp: "2026-10-01T09:00:00.000Z", message: { role: "user", content: "subagent" } }),
      line({ type: "user", isMeta: true, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "<local-command-caveat/>" } }),
      line({ type: "user", timestamp: "2026-10-01T10:00:01.000Z", message: { role: "user", content: "Hello" } }),
      line({ type: "assistant", timestamp: "2026-10-01T10:00:05.000Z", message: { model: "claude-opus-4-6", role: "assistant", content: [] } }),
      line({ type: "attachment", timestamp: "2026-10-01T10:00:10.000Z", attachment: { type: "queued_command", commandMode: "prompt", prompt: "Follow-up" } }),
    ]);

    expect(summary).toEqual({
      sessionStartedAt: "2026-10-01T10:00:00.000Z",
      lastUserAt: "2026-10-01T10:00:10.000Z",
      lastAssistantAt: "2026-10-01T10:00:05.000Z",
      model: "claude-opus-4-6",
      lastAssistantExcerpt: null,
      lastAssistantExcerptAt: null,
    });
  });

  it("computes 1M context window for [1m]/1m models and tracks latest-turn cache creation + read tokens", () => {
    const lines = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "Analyze huge repo" },
      }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        effort: "max",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "msg-1m",
          model: "claude-opus-4-6[1m]",
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 12_000,
            output_tokens: 800,
            cache_read_input_tokens: 250_000,
            cache_creation_input_tokens: 38_000,
          },
        },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:s-1m");
    expect(snap.model).toBe("claude-opus-4-6[1m]");
    expect(snap.thinkingLevel).toBe("max");
    expect(snap.usage).toEqual({
      inputTokens: 12_000,
      cachedInputTokens: 250_000,
      outputTokens: 800,
      contextWindowUsedTokens: 300_000,
      contextWindowMaxTokens: 1_000_000,
    });
  });

  it("preserves parallel tool_use and sibling tool_result DAG entries across incremental snapshots without false branching, while still detecting /rewind", async () => {
    const projectDir = join(dir, "projects", encodeClaudeCwd("/repo"));
    const sessionId = "parallel-tool-dag-session";
    const file = join(projectDir, `${sessionId}.jsonl`);
    await mkdir(projectDir, { recursive: true });

    const u1 = line({
      type: "user",
      uuid: "27185896",
      parentUuid: null,
      timestamp: "2026-10-01T10:00:00.000Z",
      message: { role: "user", content: "Run two shell checks" },
    });
    const aThink = line({
      type: "assistant",
      uuid: "a468107b",
      parentUuid: "27185896",
      timestamp: "2026-10-01T10:00:01.000Z",
      message: { id: "msg_61dd7f01", role: "assistant", content: [{ type: "thinking", thinking: "Check both." }], stop_reason: "tool_use" },
    });
    const aTool1 = line({
      type: "assistant",
      uuid: "c7462348",
      parentUuid: "a468107b",
      timestamp: "2026-10-01T10:00:01.100Z",
      message: {
        id: "msg_61dd7f01",
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "echo one" } }],
        stop_reason: "tool_use",
      },
    });
    const aTool2 = line({
      type: "assistant",
      uuid: "88e8d68e",
      parentUuid: "c7462348",
      timestamp: "2026-10-01T10:00:01.200Z",
      message: {
        id: "msg_61dd7f01",
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-2", name: "Bash", input: { command: "echo two" } }],
        stop_reason: "tool_use",
      },
    });
    // Parallel tool_result #1 points to tool_use #1 (NOT tool_use #2)!
    const tr1 = line({
      type: "user",
      uuid: "56577f95",
      parentUuid: "c7462348",
      timestamp: "2026-10-01T10:00:02.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: "one" }] },
    });
    // Parallel tool_result #2 points to tool_use #2 (NOT tool_result #1)!
    const tr2 = line({
      type: "user",
      uuid: "f10322af",
      parentUuid: "88e8d68e",
      timestamp: "2026-10-01T10:00:02.500Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-2", content: "two" }] },
    });
    const aFinal = line({
      type: "assistant",
      uuid: "6b8b3c82",
      parentUuid: "f10322af",
      timestamp: "2026-10-01T10:00:03.000Z",
      message: { id: "msg_d759cf19", role: "assistant", content: [{ type: "text", text: "Both finished." }], stop_reason: "end_turn" },
    });

    await writeFile(file, [u1, aThink, aTool1, aTool2].join("\n") + "\n");
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: sessionId }, { pollMs: 20 });
    try {
      const s70 = await reader.snapshot();
      expect(s70.chainIds).toEqual(["27185896", "a468107b", "c7462348", "88e8d68e"]);

      await appendFile(file, tr1 + "\n");
      const s72 = await reader.snapshot();
      expect(s72.chainIds).toEqual(["27185896", "a468107b", "c7462348", "88e8d68e", "56577f95"]);
      expect(s72.extendsPrevious(s70)).toBe(true);

      await appendFile(file, tr2 + "\n");
      const s73 = await reader.snapshot();
      expect(s73.chainIds).toEqual(["27185896", "a468107b", "c7462348", "88e8d68e", "56577f95", "f10322af"]);
      expect(s73.extendsPrevious(s72)).toBe(true);

      await appendFile(file, aFinal + "\n");
      const s75 = await reader.snapshot();
      expect(s75.chainIds).toEqual(["27185896", "a468107b", "c7462348", "88e8d68e", "56577f95", "f10322af", "6b8b3c82"]);
      expect(s75.extendsPrevious(s73)).toBe(true);
      expect(s75.turnState).toBe("idle");
      const toolCalls = s75.items.filter((i) => i.type === "tool_call");
      expect(toolCalls).toHaveLength(2);
      expect(toolCalls.every((t) => t.status === "completed")).toBe(true);

      // An actual /rewind branch from u1 still breaks extendsPrevious cleanly
      const rewindUser = line({
        type: "user",
        uuid: "rewind-u2",
        parentUuid: "27185896",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: { role: "user", content: "Actually do something else" },
      });
      await appendFile(file, rewindUser + "\n");
      const sRewind = await reader.snapshot();
      expect(sRewind.chainIds).toEqual(["27185896", "rewind-u2"]);
      expect(sRewind.extendsPrevious(s75)).toBe(false);
    } finally {
      reader.close();
    }
  });

  it("does not open a turn on local commands (/cost, /context) or ! bash mode, while keeping custom slash commands/skills active (#247)", () => {
    const baseTurn = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "Initial question" },
      }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [{ type: "text", text: "Initial answer" }],
          stop_reason: "end_turn",
        },
      }),
    ];

    // 1. Legacy Claude local command (/cost) + stderr + Claude 2.1.332 system/local_command (/context) + ! bash mode
    const afterLocalAndBash = [
      ...baseTurn,
      line({
        type: "user",
        uuid: "loc-caveat",
        parentUuid: "a1",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: { role: "user", content: "<local-command-caveat>Caveat: local commands</local-command-caveat>" },
      }),
      line({
        type: "user",
        uuid: "loc-cost-cmd",
        parentUuid: "loc-caveat",
        timestamp: "2026-10-01T10:00:02.100Z",
        message: {
          role: "user",
          content: "<command-name>/cost</command-name>\n            <command-message>cost</command-message>\n            <command-args></command-args>",
        },
      }),
      line({
        type: "user",
        uuid: "loc-cost-out",
        parentUuid: "loc-cost-cmd",
        timestamp: "2026-10-01T10:00:02.200Z",
        message: { role: "user", content: "<local-command-stdout>Total cost: $0.01</local-command-stdout>" },
      }),
      line({
        type: "user",
        uuid: "loc-err",
        parentUuid: "loc-cost-out",
        timestamp: "2026-10-01T10:00:02.300Z",
        message: { role: "user", content: "<local-command-stderr>minor warning</local-command-stderr>" },
      }),
      // Claude 2.1.332 system/local_command + isMeta output
      line({
        type: "system",
        subtype: "local_command",
        uuid: "sys-loc-1",
        parentUuid: "loc-err",
        isMeta: false,
        timestamp: "2026-10-01T10:00:02.400Z",
        content: "<command-name>/context</command-name>\n            <command-message>context</command-message>\n            <command-args></command-args>",
      }),
      line({
        type: "system",
        subtype: "local_command",
        uuid: "sys-loc-2",
        parentUuid: "sys-loc-1",
        isMeta: false,
        isDisplayOnly: true,
        timestamp: "2026-10-01T10:00:02.500Z",
        content: "<local-command-stdout>Context usage...</local-command-stdout>",
      }),
      line({
        type: "user",
        uuid: "sys-loc-meta",
        parentUuid: "sys-loc-2",
        isMeta: true,
        rowSource: "local",
        timestamp: "2026-10-01T10:00:02.600Z",
        message: { role: "user", content: "## Context Usage\n..." },
      }),
      // ! bash mode records (real Claude 2.1.332 shape)
      line({
        type: "user",
        uuid: "bash-in",
        parentUuid: "sys-loc-meta",
        rowSource: "local",
        timestamp: "2026-10-01T10:00:03.000Z",
        message: { role: "user", content: "<bash-input>echo hi-from-bash</bash-input>" },
      }),
      line({
        type: "user",
        uuid: "bash-out",
        parentUuid: "bash-in",
        rowSource: "local",
        timestamp: "2026-10-01T10:00:03.100Z",
        message: { role: "user", content: "<bash-stdout>hi-from-bash</bash-stdout><bash-stderr></bash-stderr>" },
      }),
      line({
        type: "user",
        uuid: "bash-err",
        parentUuid: "bash-out",
        rowSource: "local",
        timestamp: "2026-10-01T10:00:03.200Z",
        message: { role: "user", content: "<bash-stderr>command not found</bash-stderr>" },
      }),
    ];

    const idleSnap = parseClaudeSnapshot(afterLocalAndBash, "claude:local-bash");
    expect(idleSnap.turnState).toBe("idle");
    expect(idleSnap.lastTurnEnd).toBe("completed");
    expect(idleSnap.lastTurnEndId).toBe("a1");
    expect(idleSnap.items.filter((i) => i.type === "user_message")).toHaveLength(1);

    // Overview activity folder also ignores synthetic local/bash wrappers.
    const activity = foldClaudeTranscriptLines(EMPTY_SUMMARY, afterLocalAndBash);
    expect(activity.lastUserAt).toBe("2026-10-01T10:00:00.000Z");

    // 2. Custom slash command / skill (<command-message> first, real Claude 2.1.332 shape) MUST open a real turn!
    const customCmdLines = [
      ...afterLocalAndBash,
      line({
        type: "user",
        uuid: "cmd-skill-1",
        parentUuid: "bash-err",
        origin: { kind: "human" },
        turnOrigin: "human",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: {
          role: "user",
          content: "<command-message>hello</command-message>\n<command-name>/hello</command-name>\n<command-args>world</command-args>",
        },
      }),
      line({
        type: "user",
        uuid: "cmd-skill-meta",
        parentUuid: "cmd-skill-1",
        isMeta: true,
        turnCompanion: true,
        rowSource: "local",
        timestamp: "2026-10-01T10:00:04.010Z",
        message: { role: "user", content: [{ type: "text", text: "Say hello to world.\n" }] },
      }),
    ];
    const workingSkill = parseClaudeSnapshot(customCmdLines, "claude:local-bash");
    expect(workingSkill.turnState).toBe("working");
    expect(workingSkill.lastTurnEnd).toBeUndefined();
    expect(workingSkill.items.filter((i) => i.type === "user_message")).toHaveLength(2);
  });

  it("ends active turns and clears dangling pending tools on Esc and Deny interrupts without misclassifying real user prompts (#247)", () => {
    // 1. Esc interrupt mid-streaming (Claude 2.1.332 shape with rowSource: "harness" + interruptedMessageId)
    const escLines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Write a long essay" } }),
      line({
        type: "assistant",
        uuid: "a1-partial",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Once upon" }], stop_reason: null },
      }),
      line({
        type: "user",
        uuid: "int-esc",
        parentUuid: "a1-partial",
        rowSource: "harness",
        interruptedMessageId: "m1",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
    ];
    const escSnap = parseClaudeSnapshot(escLines, "claude:esc");
    expect(escSnap.turnState).toBe("idle");
    expect(escSnap.lastTurnEnd).toBe("aborted");
    expect(escSnap.lastTurnEndId).toBe("int-esc");
    expect(escSnap.items.filter((i) => i.type === "user_message")).toHaveLength(1);

    // 2. Deny on parallel tool calls where only one has a tool_result and the second is left dangling
    const denyParallelLines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Run two commands" } }),
      line({
        type: "assistant",
        uuid: "a-tools",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: {
          id: "m-tools",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "rm -rf /tmp/a" } },
            { type: "tool_use", id: "tu-2", name: "Bash", input: { command: "echo two" } },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "tr-deny-1",
        parentUuid: "a-tools",
        toolUseResult: "User rejected tool use",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-1",
              is_error: true,
              content: "The user doesn't want to proceed with this tool use.",
            },
          ],
        },
      }),
      line({
        type: "user",
        uuid: "int-tool",
        parentUuid: "tr-deny-1",
        rowSource: "harness",
        timestamp: "2026-10-01T10:00:02.100Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] },
      }),
    ];
    const denySnap = parseClaudeSnapshot(denyParallelLines, "claude:deny");
    expect(denySnap.turnState).toBe("idle");
    expect(denySnap.lastTurnEnd).toBe("aborted");
    expect(denySnap.lastTurnEndId).toBe("int-tool");
    expect(denySnap.items.filter((i) => i.type === "user_message")).toHaveLength(1);
    const toolItems = denySnap.items.filter((i) => i.type === "tool_call");
    expect(toolItems).toHaveLength(2);
    expect(toolItems[0]).toMatchObject({ callId: "tu-1", status: "failed" });
    expect(toolItems[1]).toMatchObject({ callId: "tu-2", status: "canceled" });

    // A subsequent turn after Deny completes cleanly (no poisoned pendingToolIds!)
    const afterDenyTurn = [
      ...denyParallelLines,
      line({ type: "user", uuid: "u2", parentUuid: "int-tool", timestamp: "2026-10-01T10:00:03.000Z", message: { role: "user", content: "Just say ok" } }),
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "u2",
        timestamp: "2026-10-01T10:00:04.000Z",
        message: { id: "m2", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" },
      }),
    ];
    const recovered = parseClaudeSnapshot(afterDenyTurn, "claude:deny");
    expect(recovered.turnState).toBe("idle");
    expect(recovered.lastTurnEnd).toBe("completed");
    expect(recovered.lastTurnEndId).toBe("a2");

    // 3. Deny with feedback where model continues outputting (NO interrupt marker): stays working on rejected tool_result, completes on assistant end_turn
    const denyWithFeedback = [
      denyParallelLines[0]!,
      line({
        type: "assistant",
        uuid: "a-one",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: { id: "m-one", role: "assistant", content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: "rm -rf /tmp/a" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "tr-feedback",
        parentUuid: "a-one",
        toolUseResult: "User rejected tool use",
        timestamp: "2026-10-01T10:00:02.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: true, content: "The user doesn't want to proceed. Use ls instead." }],
        },
      }),
    ];
    expect(parseClaudeSnapshot(denyWithFeedback, "claude:fb").turnState).toBe("working");
    const afterFeedbackReply = [
      ...denyWithFeedback,
      line({
        type: "assistant",
        uuid: "a-fb",
        parentUuid: "tr-feedback",
        timestamp: "2026-10-01T10:00:03.000Z",
        message: { id: "m-fb", role: "assistant", content: [{ type: "text", text: "Understood, skipping deletion." }], stop_reason: "end_turn" },
      }),
    ];
    const fbDone = parseClaudeSnapshot(afterFeedbackReply, "claude:fb");
    expect(fbDone.turnState).toBe("idle");
    expect(fbDone.lastTurnEnd).toBe("completed");
    expect(fbDone.lastTurnEndId).toBe("a-fb");

    // 4. Older Claude Code format (no rowSource / interruptedMessageId, single text block array during active turn)
    const legacyEscLines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Do work" } }),
      line({
        type: "user",
        uuid: "legacy-int",
        parentUuid: "u1",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
    ];
    const legacyEsc = parseClaudeSnapshot(legacyEscLines, "claude:legacy-esc");
    expect(legacyEsc.turnState).toBe("idle");
    expect(legacyEsc.lastTurnEnd).toBe("aborted");
    expect(legacyEsc.lastTurnEndId).toBe("legacy-int");
    expect(legacyEsc.items.filter((i) => i.type === "user_message")).toHaveLength(1);

    // 5. Real user typing "[Request interrupted by user]" or "[Request interrupted by user for tool use]" MUST NOT be misclassified!
    const literalTypedEsc = [
      line({
        type: "user",
        uuid: "u-lit-1",
        parentUuid: null,
        promptSource: "typed",
        origin: { kind: "human" },
        turnOrigin: "human",
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "[Request interrupted by user]" },
      }),
    ];
    const litSnap1 = parseClaudeSnapshot(literalTypedEsc, "claude:lit");
    expect(litSnap1.turnState).toBe("working");
    expect(litSnap1.lastTurnEnd).toBeUndefined();
    expect(litSnap1.items).toMatchObject([{ type: "user_message", text: "[Request interrupted by user]" }]);

    // Even a minimal string-content prompt without extra metadata (or an array prompt with human markers) MUST open a turn.
    const minimalTypedDuringActive = [
      line({ type: "user", uuid: "u0", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Start" } }),
      line({ type: "user", uuid: "u-lit-str", parentUuid: "u0", timestamp: "2026-10-01T10:00:01.000Z", message: { role: "user", content: "[Request interrupted by user for tool use]" } }),
    ];
    const litSnap2 = parseClaudeSnapshot(minimalTypedDuringActive, "claude:lit2");
    expect(litSnap2.turnState).toBe("working");
    expect(litSnap2.lastTurnEnd).toBeUndefined();
    expect(litSnap2.items.filter((i) => i.type === "user_message")).toHaveLength(2);

    const arrayPromptWithHumanOrigin = [
      line({ type: "user", uuid: "u0", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Start" } }),
      line({
        type: "user",
        uuid: "u-lit-arr",
        parentUuid: "u0",
        origin: { kind: "human" },
        timestamp: "2026-10-01T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
    ];
    const litSnap3 = parseClaudeSnapshot(arrayPromptWithHumanOrigin, "claude:lit3");
    expect(litSnap3.turnState).toBe("working");
    expect(litSnap3.items.filter((i) => i.type === "user_message")).toHaveLength(2);
  });

  it("produces identical snapshots between incremental tail folding and full-file parsing across local commands, bash mode, interrupts, and recovery (#247)", async () => {
    const projectDir = join(dir, "projects", encodeClaudeCwd("/repo"));
    const sessionId = "incremental-equivalence-session";
    const file = join(projectDir, `${sessionId}.jsonl`);
    await mkdir(projectDir, { recursive: true });

    const sequence = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "First" } }),
      line({ type: "assistant", uuid: "a1", parentUuid: "u1", timestamp: "2026-10-01T10:00:01.000Z", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Done" }], stop_reason: "end_turn" } }),
      // Local command + bash mode while idle
      line({ type: "user", uuid: "loc1", parentUuid: "a1", timestamp: "2026-10-01T10:00:02.000Z", message: { role: "user", content: "<command-name>/cost</command-name>\n            <command-message>cost</command-message>\n            <command-args></command-args>" } }),
      line({ type: "user", uuid: "loc2", parentUuid: "loc1", timestamp: "2026-10-01T10:00:02.100Z", message: { role: "user", content: "<local-command-stdout>$0.00</local-command-stdout>" } }),
      line({ type: "user", uuid: "b1", parentUuid: "loc2", rowSource: "local", timestamp: "2026-10-01T10:00:02.200Z", message: { role: "user", content: "<bash-input>pwd</bash-input>" } }),
      line({ type: "user", uuid: "b2", parentUuid: "b1", rowSource: "local", timestamp: "2026-10-01T10:00:02.300Z", message: { role: "user", content: "<bash-stdout>/repo</bash-stdout><bash-stderr></bash-stderr>" } }),
      // Custom slash command that starts a turn, then tool call + Deny
      line({ type: "user", uuid: "u2", parentUuid: "b2", origin: { kind: "human" }, timestamp: "2026-10-01T10:00:03.000Z", message: { role: "user", content: "<command-message>hello</command-message>\n<command-name>/hello</command-name>\n<command-args>world</command-args>" } }),
      line({ type: "assistant", uuid: "a2-tool", parentUuid: "u2", timestamp: "2026-10-01T10:00:03.500Z", message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tu-9", name: "Bash", input: { command: "echo hi" } }], stop_reason: "tool_use" } }),
      line({ type: "user", uuid: "tr-deny", parentUuid: "a2-tool", toolUseResult: "User rejected tool use", timestamp: "2026-10-01T10:00:04.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-9", is_error: true, content: "The user doesn't want to proceed." }] } }),
      line({ type: "user", uuid: "int-deny", parentUuid: "tr-deny", rowSource: "harness", timestamp: "2026-10-01T10:00:04.100Z", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }),
      // Literal typed interrupt string -> assistant streams -> Esc interrupt -> final normal turn
      line({ type: "user", uuid: "u3-lit", parentUuid: "int-deny", promptSource: "typed", origin: { kind: "human" }, timestamp: "2026-10-01T10:00:05.000Z", message: { role: "user", content: "[Request interrupted by user]" } }),
      line({ type: "assistant", uuid: "a3-part", parentUuid: "u3-lit", timestamp: "2026-10-01T10:00:05.500Z", message: { id: "m3", role: "assistant", content: [{ type: "text", text: "Sure..." }], stop_reason: null } }),
      line({ type: "user", uuid: "int-esc", parentUuid: "a3-part", rowSource: "harness", interruptedMessageId: "m3", timestamp: "2026-10-01T10:00:06.000Z", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
      line({ type: "user", uuid: "u4", parentUuid: "int-esc", timestamp: "2026-10-01T10:00:07.000Z", message: { role: "user", content: "All good now" } }),
      line({ type: "assistant", uuid: "a4", parentUuid: "u4", timestamp: "2026-10-01T10:00:08.000Z", message: { id: "m4", role: "assistant", content: [{ type: "text", text: "Great!" }], stop_reason: "end_turn" } }),
    ];

    await writeFile(file, "");
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: sessionId }, { pollMs: 20 });
    const namespace = `claude:${sessionId}`;
    try {
      const prefix: string[] = [];
      for (const entryLine of sequence) {
        prefix.push(entryLine);
        await appendFile(file, `${entryLine}\n`);
        const inc = await reader.snapshot();
        const full = parseClaudeSnapshot(prefix, namespace, inc.updatedAt);
        expect(inc.turnState).toBe(full.turnState);
        expect(inc.lastTurnEnd).toBe(full.lastTurnEnd);
        expect(inc.lastTurnEndId).toBe(full.lastTurnEndId);
        expect(inc.chainIds).toEqual(full.chainIds);
        expect(inc.items).toEqual(full.items);
      }
    } finally {
      reader.close();
    }
  });

  it("collapses consecutive transient api_error retry notifications in place across changing request IDs", async () => {
    const projectDir = join(dir, "projects", encodeClaudeCwd("/repo"));
    const sessionId = "retry-collapse-session";
    const file = join(projectDir, `${sessionId}.jsonl`);
    await mkdir(projectDir, { recursive: true });

    const rateLimit = (reqId: string) =>
      `429 {"error":{"type":"429","message":"Temporarily rate-limited (request id: ${reqId})"},"type":"error"}`;
    const overloaded = '529 {"error":{"type":"overloaded_error","message":"Overloaded"},"type":"error"}';

    const sequence = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Ship it" } }),
      line({
        type: "system",
        subtype: "api_error",
        uuid: "r1",
        parentUuid: "u1",
        retryAttempt: 1,
        maxRetries: 10,
        error: { message: rateLimit("req-111") },
        timestamp: "2026-10-01T10:00:01.000Z",
      }),
      line({
        type: "system",
        subtype: "api_error",
        uuid: "r2",
        parentUuid: "r1",
        retryAttempt: 2,
        maxRetries: 10,
        error: { message: rateLimit("req-222") },
        timestamp: "2026-10-01T10:00:02.000Z",
      }),
      line({
        type: "system",
        subtype: "api_error",
        uuid: "r3",
        parentUuid: "r2",
        retryAttempt: 3,
        maxRetries: 10,
        error: { message: rateLimit("req-333") },
        timestamp: "2026-10-01T10:00:04.000Z",
      }),
      // Different error detail starts a new notification instead of hiding the change.
      line({
        type: "system",
        subtype: "api_error",
        uuid: "r4",
        parentUuid: "r3",
        retryAttempt: 4,
        maxRetries: 10,
        error: { message: overloaded },
        timestamp: "2026-10-01T10:00:08.000Z",
      }),
      // Exhausted retries emit a separate error item.
      line({
        type: "system",
        subtype: "api_error",
        uuid: "r-final",
        parentUuid: "r4",
        retryAttempt: 10,
        maxRetries: 10,
        error: { message: overloaded },
        timestamp: "2026-10-01T10:01:00.000Z",
      }),
    ];

    const namespace = `claude:${sessionId}`;
    const full = parseClaudeSnapshot(sequence, namespace);
    expect(full.items).toEqual([
      { type: "user_message", id: `${namespace}:["u1","user",0]`, messageId: "u1", text: "Ship it" },
      {
        type: "notification",
        id: `${namespace}:["r1","api-retry",0]`,
        level: "warning",
        message: `API retry (attempts 1–3/10): ${rateLimit("req-333")}`,
      },
      {
        type: "notification",
        id: `${namespace}:["r4","api-retry",0]`,
        level: "warning",
        message: overloaded,
      },
      {
        type: "error",
        id: `${namespace}:["r-final","api-error",0]`,
        message: overloaded,
      },
    ]);
    expect(full.timestamps[`${namespace}:["r1","api-retry",0]`]).toBe("2026-10-01T10:00:01.000Z");

    // Incremental tail folding + diffTimeline upserts r1 in place with the same id and stays parity-identical.
    await writeFile(file, "");
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: sessionId }, { pollMs: 20 });
    const diffState = emptyTimelineState();
    const r1Updates: string[] = [];
    try {
      const prefix: string[] = [];
      for (const entryLine of sequence) {
        prefix.push(entryLine);
        await appendFile(file, `${entryLine}\n`);
        const inc = await reader.snapshot();
        expect(inc.items).toEqual(parseClaudeSnapshot(prefix, namespace, inc.updatedAt).items);
        const rows = diffTimeline(inc, diffState, {}, {
          onEntry: (entryId, entry) => { diffState.set(entryId, entry); },
        });
        for (const row of rows) {
          if (row.item.type === "notification" && row.item.id === `${namespace}:["r1","api-retry",0]`) {
            r1Updates.push(row.item.message);
          }
        }
      }
    } finally {
      reader.close();
    }
    expect(r1Updates).toEqual([
      rateLimit("req-111"),
      `API retry (attempts 1–2/10): ${rateLimit("req-222")}`,
      `API retry (attempts 1–3/10): ${rateLimit("req-333")}`,
    ]);
  });
});
