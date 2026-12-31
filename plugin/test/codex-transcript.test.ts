import { describe, expect, it } from "vitest";
import { EMPTY_SUMMARY } from "../server/activity.js";
import { foldCodexTranscriptLines } from "../server/harness/codex/activity.js";
import {
  extractCodexUserMessageText,
  stripCodexInjectedContext,
} from "../server/harness/codex/message-text.js";
import {
  codexContextWindowForModel,
  createCodexIncrementalParser,
  parseCodexSnapshot,
} from "../server/harness/codex/transcript.js";
import { mapCodexToolDetail } from "../server/harness/codex/tool-detail.js";
import { codexUserMessage, GOAL_ROLLOUT } from "./support/codex-goal-rollout.js";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

describe("codex transcript parsing", () => {
  it("maps response_item messages, reasoning, tool calls/outputs, and skips developer/mirrored event_msg duplicates", () => {
    const lines = [
      line({
        timestamp: "2026-12-06T08:00:00.000Z",
        ordinal: 0,
        type: "session_meta",
        payload: { id: "sess-1", cwd: "/repo", timestamp: "2026-12-06T08:00:00.000Z" },
      }),
      line({
        timestamp: "2026-12-06T08:00:00.100Z",
        ordinal: 1,
        type: "turn_context",
        payload: { model: "gpt-5.3-codex", collaboration_mode: { settings: { reasoning_effort: "high" } } },
      }),
      line({
        timestamp: "2026-12-06T08:00:00.200Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "message", id: "dev-1", role: "developer", content: [{ type: "input_text", text: "System rules" }] },
      }),
      line({
        timestamp: "2026-12-06T08:00:01.000Z",
        ordinal: 3,
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-1" },
      }),
      // Both event_msg and response_item mirror the same user prompt: must emit only once.
      line({
        timestamp: "2026-12-06T08:00:01.050Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "user_message", message: "Run tests and fix bug" },
      }),
      line({
        timestamp: "2026-12-06T08:00:01.100Z",
        ordinal: 5,
        type: "response_item",
        payload: { type: "message", id: "usr-1", role: "user", content: [{ type: "input_text", text: "Run tests and fix bug" }] },
      }),
      line({
        timestamp: "2026-12-06T08:00:01.200Z",
        ordinal: 6,
        type: "event_msg",
        payload: { type: "item_completed", turn_id: "turn-1", item: { id: "usr-1", type: "userMessage", content: [{ type: "text", text: "Run tests and fix bug" }] } },
      }),
      line({
        timestamp: "2026-12-06T08:00:02.000Z",
        ordinal: 7,
        type: "response_item",
        payload: { type: "reasoning", id: "rsn-1", summary: [{ type: "summary_text", text: "Checking failing suite" }] },
      }),
      line({
        timestamp: "2026-12-06T08:00:02.050Z",
        ordinal: 8,
        type: "event_msg",
        payload: { type: "agent_reasoning", text: "Checking failing suite" },
      }),
      // function_call -> shell_command + function_call_output
      line({
        timestamp: "2026-12-06T08:00:03.000Z",
        ordinal: 9,
        type: "response_item",
        payload: { type: "function_call", call_id: "call-1", name: "shell_command", arguments: JSON.stringify({ command: "npm test" }) },
      }),
      line({
        timestamp: "2026-12-06T08:00:04.000Z",
        ordinal: 10,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call-1", output: JSON.stringify({ output: "1 failed", metadata: { exit_code: 1 } }) },
      }),
      // custom_tool_call -> apply_patch + custom_tool_call_output
      line({
        timestamp: "2026-12-06T08:00:05.000Z",
        ordinal: 11,
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call-2",
          name: "apply_patch",
          input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch",
        },
      }),
      line({
        timestamp: "2026-12-06T08:00:05.500Z",
        ordinal: 12,
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "call-2", output: "Success. Updated the following files:\nM src/app.ts" },
      }),
      // read_file & write_file & web_search_call
      line({
        timestamp: "2026-12-06T08:00:06.000Z",
        ordinal: 13,
        type: "response_item",
        payload: { type: "function_call", call_id: "call-3", name: "read_file", arguments: JSON.stringify({ path: "src/app.ts", offset: 1, limit: 20 }) },
      }),
      line({
        timestamp: "2026-12-06T08:00:06.100Z",
        ordinal: 14,
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call-3", output: "export const ok = true;" },
      }),
      line({
        timestamp: "2026-12-06T08:00:06.200Z",
        ordinal: 15,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-1", status: "completed", action: { query: "codex rollout" } },
      }),
      line({
        timestamp: "2026-12-06T08:00:07.000Z",
        ordinal: 16,
        type: "response_item",
        payload: { type: "message", id: "asst-1", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "Fixed the bug." }] },
      }),
      line({
        timestamp: "2026-12-06T08:00:07.050Z",
        ordinal: 17,
        type: "event_msg",
        payload: { type: "agent_message", message: "Fixed the bug." },
      }),
      line({
        timestamp: "2026-12-06T08:00:07.100Z",
        ordinal: 18,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-1", last_agent_message: "Fixed the bug." },
      }),
      // Trailing partial line must be ignored cleanly
      '{"timestamp":"2026-12-06T08:00:08.000Z","type":"event_msg","payload":',
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:sess-1", expectedSessionId: "sess-1" });
    expect(snap.turnState).toBe("idle");
    expect(snap.lastTurnEnd).toBe("completed");
    expect(snap.lastTurnEndId).toBe("turn-1");
    expect(snap.model).toBe("gpt-5.3-codex");
    expect(snap.thinkingLevel).toBe("high");

    expect(snap.items.map((item) => item.type)).toEqual([
      "user_message",
      "reasoning",
      "tool_call",
      "tool_call",
      "tool_call",
      "tool_call",
      "assistant_message",
    ]);

    const [user, reasoning, shellCall, patchCall, readCall, webCall, assistant] = snap.items;
    expect(user).toMatchObject({ type: "user_message", text: "Run tests and fix bug" });
    expect(reasoning).toMatchObject({ type: "reasoning", text: "Checking failing suite" });
    expect(shellCall).toMatchObject({
      type: "tool_call",
      name: "shell_command",
      status: "failed",
      detail: { type: "shell", command: "npm test", output: "1 failed", exitCode: 1 },
    });
    expect(patchCall).toMatchObject({
      type: "tool_call",
      name: "apply_patch",
      status: "completed",
      detail: { type: "edit", filePath: "src/app.ts" },
    });
    expect(readCall).toMatchObject({
      type: "tool_call",
      name: "read_file",
      status: "completed",
      detail: { type: "read", filePath: "src/app.ts", content: "export const ok = true;", offset: 1, limit: 20 },
    });
    expect(webCall).toMatchObject({
      type: "tool_call",
      id: 'codex:sess-1:[15,"web_search","ws-1"]',
      name: "web_search",
      status: "completed",
      detail: { type: "search", query: "codex rollout", toolName: "web_search" },
    });
    expect(assistant).toMatchObject({ type: "assistant_message", text: "Fixed the bug." });
  });

  it("emits legacy event_msg turns when no response_item messages exist, and handles turn_aborted/compacted/error", () => {
    const lines = [
      line({ timestamp: "2026-12-06T08:10:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({ timestamp: "2026-12-06T08:10:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Start long build" } }),
      line({ timestamp: "2026-12-06T08:10:02.000Z", type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: '{"cmd":"sleep 60"}' } }),
      line({ timestamp: "2026-12-06T08:10:03.000Z", type: "event_msg", payload: { type: "turn_aborted", turn_id: "t1", reason: "interrupted" } }),
      line({ timestamp: "2026-12-06T08:10:04.000Z", type: "compacted", payload: { message: "compacted" } }),
      line({ timestamp: "2026-12-06T08:10:05.000Z", type: "event_msg", payload: { type: "error", message: "Rate limited" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:t1" });
    expect(snap.turnState).toBe("idle");
    expect(snap.lastTurnEnd).toBe("error");
    expect(snap.items.map((item) => item.type)).toEqual(["user_message", "tool_call", "compaction", "error"]);
    expect(snap.items[1]).toMatchObject({ type: "tool_call", status: "canceled" });
    expect(snap.items[3]).toMatchObject({ type: "error", message: "Rate limited" });
  });

  it("reports working state while a turn or tool call is in progress", () => {
    const lines = [
      line({ timestamp: "2026-12-06T08:20:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
      line({ timestamp: "2026-12-06T08:20:01.000Z", type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "Working?" }] } }),
      line({ timestamp: "2026-12-06T08:20:02.000Z", type: "response_item", payload: { type: "function_call", call_id: "c2", name: "shell", arguments: '{"command":["ls","-la"]}' } }),
    ];
    const snap = parseCodexSnapshot(lines, { namespace: "codex:t2" });
    expect(snap.turnState).toBe("working");
    expect(snap.items[1]).toMatchObject({ type: "tool_call", status: "running", detail: { type: "shell", command: "ls -la" } });
  });

  it("returns unknown snapshot when session_meta id mismatches expectedSessionId", () => {
    const lines = [
      line({ timestamp: "2026-12-06T08:00:00.000Z", type: "session_meta", payload: { id: "other-session" } }),
    ];
    const snap = parseCodexSnapshot(lines, { namespace: "codex:expected", expectedSessionId: "expected-session" });
    expect(snap.turnState).toBe("unknown");
    expect(snap.items).toEqual([]);
  });

  it("handles write_file, edit_file, local_shell_call, context_compacted, and back-to-back identical prompts across turns", () => {
    const lines = [
      line({ timestamp: "2026-12-06T08:30:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-multi" } }),
      line({ timestamp: "2026-12-06T08:30:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({ timestamp: "2026-12-06T08:30:01.100Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "continue" }] } }),
      line({ timestamp: "2026-12-06T08:30:01.200Z", ordinal: 3, type: "event_msg", payload: { type: "user_message", message: "continue" } }),
      line({ timestamp: "2026-12-06T08:30:02.000Z", ordinal: 4, type: "response_item", payload: { type: "function_call", call_id: "w1", name: "write_file", arguments: JSON.stringify({ file_path: "a.ts", content: "export const a = 1;" }) } }),
      line({ timestamp: "2026-12-06T08:30:02.100Z", ordinal: 5, type: "response_item", payload: { type: "function_call_output", call_id: "w1", output: "ok" } }),
      line({ timestamp: "2026-12-06T08:30:02.200Z", ordinal: 6, type: "response_item", payload: { type: "function_call", call_id: "e1", name: "edit_file", arguments: JSON.stringify({ path: "a.ts", old_string: "1", new_string: "2" }) } }),
      line({ timestamp: "2026-12-06T08:30:02.300Z", ordinal: 7, type: "response_item", payload: { type: "function_call_output", call_id: "e1", output: "edited" } }),
      line({ timestamp: "2026-12-06T08:30:02.400Z", ordinal: 8, type: "response_item", payload: { type: "local_shell_call", id: "ls1", status: "completed", action: { command: ["echo", "ok"] } } }),
      line({ timestamp: "2026-12-06T08:30:02.500Z", ordinal: 9, type: "event_msg", payload: { type: "context_compacted" } }),
      line({ timestamp: "2026-12-06T08:30:03.000Z", ordinal: 10, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
      // Turn 2 with identical prompt "continue"
      line({ timestamp: "2026-12-06T08:31:00.000Z", ordinal: 11, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
      line({ timestamp: "2026-12-06T08:31:00.100Z", ordinal: 12, type: "response_item", payload: { type: "message", id: "u2", role: "user", content: [{ type: "input_text", text: "continue" }] } }),
      line({ timestamp: "2026-12-06T08:31:00.200Z", ordinal: 13, type: "event_msg", payload: { type: "user_message", message: "continue" } }),
      line({ timestamp: "2026-12-06T08:31:01.000Z", ordinal: 14, type: "response_item", payload: { type: "message", id: "a2", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "All done." }] } }),
      line({ timestamp: "2026-12-06T08:31:01.100Z", ordinal: 15, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } } }),
      line({ timestamp: "2026-12-06T08:31:01.200Z", ordinal: 16, type: "event_msg", payload: { type: "task_complete", turn_id: "t2" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:s-multi" });
    expect(snap.turnState).toBe("idle");
    expect(snap.lastTurnEndId).toBe("t2");
    const users = snap.items.filter((i) => i.type === "user_message");
    expect(users).toHaveLength(2);
    expect(snap.items.find((i) => i.type === "tool_call" && i.name === "write_file")).toMatchObject({
      status: "completed",
      detail: { type: "write", filePath: "a.ts", content: "export const a = 1;" },
    });
    expect(snap.items.find((i) => i.type === "tool_call" && i.name === "edit_file")).toMatchObject({
      status: "completed",
      detail: { type: "edit", filePath: "a.ts", oldString: "1", newString: "2" },
    });
    expect(snap.items.find((i) => i.type === "tool_call" && i.name === "shell")).toMatchObject({
      status: "completed",
      detail: { type: "shell", command: "echo ok" },
    });
    expect(snap.items.some((i) => i.type === "compaction")).toBe(true);
  });

  it("folds Codex activity summary lines accurately", () => {
    const summary = foldCodexTranscriptLines(EMPTY_SUMMARY, [
      line({ timestamp: "2026-12-06T08:00:00.000Z", type: "session_meta", payload: { id: "s1", timestamp: "2026-12-06T08:00:00.000Z" } }),
      line({ timestamp: "2026-12-06T08:00:01.000Z", type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-5.3-codex" } } }),
      line({ timestamp: "2026-12-06T08:00:02.000Z", type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "ignore" }] } }),
      line({ timestamp: "2026-12-06T08:00:03.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }),
      line({ timestamp: "2026-12-06T08:00:04.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } }),
      line({ timestamp: "2026-12-06T08:00:05.000Z", type: "turn_context", payload: { model: "o3" } }),
      "not-valid-json",
    ]);
    expect(summary).toEqual({
      sessionStartedAt: "2026-12-06T08:00:00.000Z",
      lastUserAt: "2026-12-06T08:00:03.000Z",
      lastAssistantAt: "2026-12-06T08:00:04.000Z",
      model: "o3",
      lastAssistantExcerpt: "hello",
      lastAssistantExcerptAt: "2026-12-06T08:00:04.000Z",
    });
  });

  it("extracts context window usage from event_msg:token_count and token_usage_record", () => {
    const lines = [
      line({ timestamp: "2026-12-06T09:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "u-1" } }),
      line({ timestamp: "2026-12-06T09:00:00.100Z", ordinal: 1, type: "turn_context", payload: { model: "gpt-5.3-codex", reasoning_effort: "medium" } }),
      line({ timestamp: "2026-12-06T09:00:01.000Z", ordinal: 2, type: "event_msg", payload: { type: "task_started", turn_id: "t1", model_context_window: 272_000 } }),
      line({
        timestamp: "2026-12-06T09:00:02.000Z",
        ordinal: 3,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 272_000,
            last_token_usage: { input_tokens: 18_000, cached_input_tokens: 12_000, output_tokens: 800, total_tokens: 30_800 },
            total_token_usage: { input_tokens: 45_000, cached_input_tokens: 30_000, output_tokens: 2_100, total_tokens: 77_100 },
          },
        },
      }),
      line({ timestamp: "2026-12-06T09:00:02.100Z", ordinal: 4, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:u-1" });
    expect(snap.model).toBe("gpt-5.3-codex");
    expect(snap.thinkingLevel).toBe("medium");
    expect(snap.usage).toEqual({
      inputTokens: 45_000,
      cachedInputTokens: 30_000,
      outputTokens: 2_100,
      contextWindowUsedTokens: 30_800,
      contextWindowMaxTokens: 272_000,
    });
  });

  it("falls back to input+cached tokens, token_usage_record, and model context window table", () => {
    const tokenRecordLines = [
      line({ timestamp: "2026-12-06T09:10:00.000Z", ordinal: 0, type: "turn_context", payload: { model: "o3" } }),
      line({
        timestamp: "2026-12-06T09:10:01.000Z",
        ordinal: 1,
        type: "token_usage_record",
        payload: {
          thread_token_usage: { input_tokens: 12_000, cached_input_tokens: 4_000, output_tokens: 900 },
          turn_token_usage: { input_tokens: 5_000, cached_input_tokens: 3_000 },
        },
      }),
    ];
    const snap = parseCodexSnapshot(tokenRecordLines, { namespace: "codex:u-2" });
    expect(snap.usage).toEqual({
      inputTokens: 12_000,
      cachedInputTokens: 4_000,
      outputTokens: 900,
      contextWindowUsedTokens: 8_000,
      contextWindowMaxTokens: 200_000,
    });

    expect(codexContextWindowForModel("gpt-5.3-codex")).toBe(272_000);
    expect(codexContextWindowForModel("openai/gpt-5")).toBe(400_000);
    expect(codexContextWindowForModel("o4-mini")).toBe(200_000);
    expect(codexContextWindowForModel("gpt-4.1")).toBe(1_000_000);
  });

  it("extracts passive 5-hour and weekly quota windows from event_msg:token_count rate_limits", () => {
    const lines = [
      line({ timestamp: "2026-12-06T10:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "q-1" } }),
      // Initial token_count often has info: null alongside live rate_limits — must still be extracted.
      line({
        timestamp: "2026-12-06T10:00:01.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: null,
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 12, window_minutes: 300, resets_at: 1796560000 },
            secondary: { used_percent: 34, window_minutes: 10080, resets_at: 1797100000 },
          },
        },
      }),
      // Later token_count updates values and handles epoch-ms resets_at + swapped primary/secondary order.
      line({
        timestamp: "2026-12-06T10:05:00.000Z",
        ordinal: 2,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 272_000,
            last_token_usage: { input_tokens: 5_000, output_tokens: 500, total_tokens: 5_500 },
            total_token_usage: { input_tokens: 5_000, output_tokens: 500, total_tokens: 5_500 },
          },
          rate_limits: {
            primary: { used_percent: 41.5, window_minutes: 10080, resets_at: 1797100000000 },
            secondary: { used_percent: 28, window_minutes: 300, resets_at: 1796560000 },
          },
        },
      }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:q-1" });
    expect(snap.quota).toEqual({
      fiveHour: { usedPercent: 28, resetsAt: 1796560000 * 1000 },
      weekly: { usedPercent: 41.5, resetsAt: 1797100000000 },
      updatedAt: "2026-12-06T10:05:00.000Z",
    });
  });

  it("omits quota when rate_limits is absent or has invalid buckets, and clamps out-of-range percentages", () => {
    const emptySnap = parseCodexSnapshot(
      [line({ timestamp: "2026-12-06T10:00:00.000Z", type: "event_msg", payload: { type: "token_count", info: null } })],
      { namespace: "codex:q-empty" },
    );
    expect(emptySnap.quota).toBeUndefined();

    const clampedSnap = parseCodexSnapshot(
      [
        line({
          timestamp: "2026-12-06T10:10:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              primary: { used_percent: 120, window_minutes: 300 },
              secondary: { used_percent: -5, window_minutes: 720 }, // neither <=360 nor >=1440 -> ignored
            },
          },
        }),
      ],
      { namespace: "codex:q-clamp" },
    );
    expect(clampedSnap.quota).toEqual({
      fiveHour: { usedPercent: 100 },
      updatedAt: "2026-12-06T10:10:00.000Z",
    });
  });

  it("maps event_msg:task_complete payload.error (object and string forms) to error items and error turn-end, bounded to 2000 chars", () => {
    const unsupportedMsg = "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.";
    const longMsg = "x".repeat(2500);
    const lines = [
      line({ timestamp: "2026-12-11T06:12:21.000Z", ordinal: 0, type: "session_meta", payload: { id: "err-sess" } }),
      // Turn 1: real Codex v0.173+ object error payload
      line({ timestamp: "2026-12-11T06:12:21.100Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "turn-obj" } }),
      line({ timestamp: "2026-12-11T06:12:21.200Z", ordinal: 2, type: "response_item", payload: { type: "message", id: "u1", role: "user", content: [{ type: "input_text", text: "Hello" }] } }),
      line({
        timestamp: "2026-12-11T06:12:29.619Z",
        ordinal: 3,
        type: "event_msg",
        payload: {
          type: "task_complete",
          root_turn_id: "turn-obj",
          turn_id: "turn-obj",
          last_agent_message: null,
          error: { message: unsupportedMsg, codex_error_info: "model_not_found" },
          started_at: 1796969541,
          completed_at: 1796969549,
          duration_ms: 7896,
        },
      }),
      // Turn 2: string error payload (> 2000 chars)
      line({ timestamp: "2026-12-11T06:13:00.000Z", ordinal: 4, type: "event_msg", payload: { type: "task_started", turn_id: "turn-str" } }),
      line({
        timestamp: "2026-12-11T06:13:01.000Z",
        ordinal: 5,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-str", error: longMsg },
      }),
    ];

    const snapAfterTurn1 = parseCodexSnapshot(lines.slice(0, 4), { namespace: "codex:err-sess" });
    expect(snapAfterTurn1.turnState).toBe("idle");
    expect(snapAfterTurn1.lastTurnEnd).toBe("error");
    expect(snapAfterTurn1.lastTurnEndId).toBe("turn-obj");
    expect(snapAfterTurn1.items.map((item) => item.type)).toEqual(["user_message", "error"]);
    expect(snapAfterTurn1.items[1]).toMatchObject({ type: "error", message: unsupportedMsg });
    expect(snapAfterTurn1.timestamps[snapAfterTurn1.items[1]!.id]).toBe("2026-12-11T06:12:29.619Z");

    const fullSnap = parseCodexSnapshot(lines, { namespace: "codex:err-sess" });
    expect(fullSnap.turnState).toBe("idle");
    expect(fullSnap.lastTurnEnd).toBe("error");
    expect(fullSnap.lastTurnEndId).toBe("turn-str");
    const errors = fullSnap.items.filter((item) => item.type === "error");
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatchObject({ type: "error", message: unsupportedMsg });
    expect(errors[1]?.type === "error" ? errors[1].message.length : 0).toBe(2000);
    expect(errors[1]?.type === "error" ? errors[1].message.endsWith("…") : false).toBe(true);

    // Incremental fold must match batch parse at every single line boundary.
    const parser = createCodexIncrementalParser({ namespace: "codex:err-sess" });
    const state = parser.createState({ path: "/tmp/err-sess.jsonl" });
    for (let i = 0; i < lines.length; i++) {
      parser.fold(state, [lines[i]!], i, { path: "/tmp/err-sess.jsonl" });
      expect(parser.toSnapshot(state, { path: "/tmp/err-sess.jsonl" })).toEqual(
        parseCodexSnapshot(lines.slice(0, i + 1), { namespace: "codex:err-sess" }),
      );
    }
  });

  it("deduplicates task_complete error against preceding same-turn event_msg:error without suppressing distinct or next-turn errors", () => {
    const lines = [
      // Turn 1: identical event_msg:error + task_complete error -> emit once, lastTurnEnd still "error"
      line({ timestamp: "2026-12-11T06:20:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({ timestamp: "2026-12-11T06:20:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "error", message: "Model unsupported" } }),
      line({
        timestamp: "2026-12-11T06:20:02.000Z",
        ordinal: 2,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t1", error: { message: "Model unsupported" } },
      }),
      // Turn 2: same error message in task_complete with no preceding event_msg:error -> must emit!
      line({ timestamp: "2026-12-11T06:21:00.000Z", ordinal: 3, type: "event_msg", payload: { type: "task_started", turn_id: "t2" } }),
      line({
        timestamp: "2026-12-11T06:21:01.000Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t2", error: { message: "Model unsupported" } },
      }),
      // Turn 3: event_msg:error followed by task_complete with a different error -> emit both
      line({ timestamp: "2026-12-11T06:22:00.000Z", ordinal: 5, type: "event_msg", payload: { type: "task_started", turn_id: "t3" } }),
      line({ timestamp: "2026-12-11T06:22:01.000Z", ordinal: 6, type: "event_msg", payload: { type: "error", message: "Stream interrupted" } }),
      line({
        timestamp: "2026-12-11T06:22:02.000Z",
        ordinal: 7,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t3", error: "Max retries exceeded" },
      }),
      // Turn 4: normal task_complete with null / empty error -> no error item, lastTurnEnd "completed"
      line({ timestamp: "2026-12-11T06:23:00.000Z", ordinal: 8, type: "event_msg", payload: { type: "task_started", turn_id: "t4" } }),
      line({
        timestamp: "2026-12-11T06:23:01.000Z",
        ordinal: 9,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t4", error: null },
      }),
    ];

    const afterTurn1 = parseCodexSnapshot(lines.slice(0, 3), { namespace: "codex:dedup" });
    expect(afterTurn1.lastTurnEnd).toBe("error");
    expect(afterTurn1.lastTurnEndId).toBe("t1");
    expect(afterTurn1.items).toHaveLength(1);
    expect(afterTurn1.items[0]).toMatchObject({ type: "error", message: "Model unsupported" });

    const fullSnap = parseCodexSnapshot(lines, { namespace: "codex:dedup" });
    expect(fullSnap.turnState).toBe("idle");
    expect(fullSnap.lastTurnEnd).toBe("completed");
    expect(fullSnap.lastTurnEndId).toBe("t4");
    expect(
      fullSnap.items.filter((item) => item.type === "error").map((item) => item.message),
    ).toEqual(["Model unsupported", "Model unsupported", "Stream interrupted", "Max retries exceeded"]);

    // Verify incremental line-by-line parity across all turns.
    const parser = createCodexIncrementalParser({ namespace: "codex:dedup" });
    const state = parser.createState({ path: "/tmp/dedup.jsonl" });
    for (let i = 0; i < lines.length; i++) {
      parser.fold(state, [lines[i]!], i, { path: "/tmp/dedup.jsonl" });
      expect(parser.toSnapshot(state, { path: "/tmp/dedup.jsonl" })).toEqual(
        parseCodexSnapshot(lines.slice(0, i + 1), { namespace: "codex:dedup" }),
      );
    }
  });

  it("filters Codex-injected user context blocks without hiding user text or mentions (#246)", () => {
    const envBlock = [
      "<environment_context>",
      "  <cwd>/tmp/repo</cwd>",
      "  <shell>zsh</shell>",
      "  <current_date>2026-12-12</current_date>",
      "</environment_context>",
    ].join("\n");
    const agentsBlock = [
      "# AGENTS.md instructions for /tmp/repo",
      "",
      "<INSTRUCTIONS>",
      "# Repo Rules",
      "```xml",
      "</INSTRUCTIONS>",
      "```",
      "Follow strict checks.",
      "</INSTRUCTIONS>",
    ].join("\n");
    const abortedBlock = [
      "<turn_aborted>",
      "The user interrupted the previous turn on purpose.",
      "</turn_aborted>",
    ].join("\n");

    // 1. Unit tests on shared stripCodexInjectedContext / extractCodexUserMessageText helpers
    expect(stripCodexInjectedContext(envBlock)).toBe("");
    expect(stripCodexInjectedContext(`${agentsBlock}\n\n${envBlock}\n   `)).toBe("");
    expect(stripCodexInjectedContext(abortedBlock)).toBe("");

    // Mixed injected block + user text -> strip ONLY injected block(s)
    expect(stripCodexInjectedContext(`${envBlock}\n\nFix the login bug`)).toBe("Fix the login bug");
    expect(stripCodexInjectedContext(`Fix the login bug\n\n${envBlock}`)).toBe("Fix the login bug");
    expect(stripCodexInjectedContext(`First paragraph\n\n${envBlock}\n\nSecond paragraph`)).toBe(
      "First paragraph\n\nSecond paragraph",
    );

    // User text quoting/mentioning tags or writing unrelated XML MUST remain intact
    expect(stripCodexInjectedContext("Why does <environment_context> leak into chat?")).toBe(
      "Why does <environment_context> leak into chat?",
    );
    expect(stripCodexInjectedContext("Fix `<environment_context>...</environment_context>` leaking")).toBe(
      "Fix `<environment_context>...</environment_context>` leaking",
    );
    expect(stripCodexInjectedContext("> <environment_context>\n>   <cwd>/tmp</cwd>\n> </environment_context>")).toBe(
      "> <environment_context>\n>   <cwd>/tmp</cwd>\n> </environment_context>",
    );
    const fencedQuote = [
      "Please strip this block:",
      "```xml",
      "<environment_context>",
      "  <cwd>/tmp/repo</cwd>",
      "</environment_context>",
      "```",
    ].join("\n");
    expect(stripCodexInjectedContext(fencedQuote)).toBe(fencedQuote);
    expect(stripCodexInjectedContext("<environment_context>\nunclosed user note")).toBe(
      "<environment_context>\nunclosed user note",
    );
    expect(stripCodexInjectedContext("<custom_tag>\n  keep me\n</custom_tag>")).toBe(
      "<custom_tag>\n  keep me\n</custom_tag>",
    );

    // Large >32KB AGENTS.md block paired with real user text must not truncate user text
    const hugeAgentsBlock = `# AGENTS.md instructions for /tmp/repo\n\n<INSTRUCTIONS>\n${"a".repeat(40_000)}\n</INSTRUCTIONS>`;
    expect(
      extractCodexUserMessageText([
        { type: "input_text", text: hugeAgentsBlock },
        { type: "input_text", text: envBlock },
        { type: "input_text", text: "Run the unit tests" },
      ]),
    ).toBe("Run the unit tests");

    // Injected context + image-only user message preserves "[Image attached]"
    expect(
      extractCodexUserMessageText([
        { type: "input_text", text: envBlock },
        { type: "input_image", image_url: "data:image/png;base64,abc" },
      ]),
    ).toBe("[Image attached]");
  });

  it("hides Codex-injected user context blocks in timeline, turn state, incremental fold, and activity summary (#246)", () => {
    const envBlock = [
      "<environment_context>",
      "  <cwd>/tmp/repo</cwd>",
      "  <shell>zsh</shell>",
      "  <current_date>2026-12-12</current_date>",
      "</environment_context>",
    ].join("\n");
    const agentsBlock = [
      "# AGENTS.md instructions for /tmp/repo",
      "",
      "<INSTRUCTIONS>",
      "# Repo Rules",
      "Follow strict checks.",
      "</INSTRUCTIONS>",
    ].join("\n");
    const abortedBlock = [
      "<turn_aborted>",
      "The user interrupted the previous turn on purpose.",
      "</turn_aborted>",
    ].join("\n");

    // End-to-end timeline, turn-state, incremental parity, and activity checks
    const lines = [
      line({
        timestamp: "2026-12-12T08:00:00.000Z",
        ordinal: 0,
        type: "session_meta",
        payload: { id: "sess-ctx", cwd: "/tmp/repo", timestamp: "2026-12-12T08:00:00.000Z" },
      }),
      // Pure injected AGENTS.md + environment_context before any user prompt -> hidden, stays idle, no lastUserAt
      line({
        timestamp: "2026-12-12T08:00:00.100Z",
        ordinal: 1,
        type: "response_item",
        payload: {
          type: "message",
          id: "ctx-1",
          role: "user",
          content: [
            { type: "input_text", text: agentsBlock },
            { type: "input_text", text: envBlock },
          ],
        },
      }),
      // Pure standalone environment_context -> hidden, stays idle
      line({
        timestamp: "2026-12-12T08:00:00.200Z",
        ordinal: 2,
        type: "response_item",
        payload: {
          type: "message",
          id: "ctx-2",
          role: "user",
          content: [{ type: "input_text", text: envBlock }],
        },
      }),
      // Turn 1: mixed environment_context + real user text, plus mirrored event_msg:user_message (must dedup!)
      line({
        timestamp: "2026-12-12T08:00:01.000Z",
        ordinal: 3,
        type: "turn_context",
        payload: { model: "gpt-5.4" },
      }),
      line({
        timestamp: "2026-12-12T08:00:01.100Z",
        ordinal: 4,
        type: "event_msg",
        payload: { type: "user_message", message: "Why does <environment_context> show up?" },
      }),
      line({
        timestamp: "2026-12-12T08:00:01.200Z",
        ordinal: 5,
        type: "response_item",
        payload: {
          type: "message",
          id: "usr-1",
          role: "user",
          content: [
            { type: "input_text", text: envBlock },
            { type: "input_text", text: "Why does <environment_context> show up?" },
          ],
        },
      }),
      // Assistant quoting <environment_context> must NOT be stripped
      line({
        timestamp: "2026-12-12T08:00:02.000Z",
        ordinal: 6,
        type: "response_item",
        payload: {
          type: "message",
          id: "asst-1",
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [{ type: "output_text", text: `Codex injects:\n${envBlock}` }],
        },
      }),
      line({
        timestamp: "2026-12-12T08:00:02.100Z",
        ordinal: 7,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t1" },
      }),
      // Aborted turn: <turn_aborted> user response_item must be hidden and must not flip turnState to working
      line({
        timestamp: "2026-12-12T08:00:03.000Z",
        ordinal: 8,
        type: "event_msg",
        payload: { type: "turn_aborted", turn_id: "t2" },
      }),
      line({
        timestamp: "2026-12-12T08:00:03.100Z",
        ordinal: 9,
        type: "response_item",
        payload: {
          type: "message",
          id: "abort-1",
          role: "user",
          content: [{ type: "input_text", text: abortedBlock }],
        },
      }),
    ];

    // Before turn 1 (only session_meta + injected context blocks): idle, zero items, no lastUserAt!
    const prePromptSnap = parseCodexSnapshot(lines.slice(0, 3), { namespace: "codex:sess-ctx" });
    expect(prePromptSnap.turnState).toBe("idle");
    expect(prePromptSnap.items).toEqual([]);
    expect(foldCodexTranscriptLines(EMPTY_SUMMARY, lines.slice(0, 3))).toEqual({
      sessionStartedAt: "2026-12-12T08:00:00.000Z",
      lastUserAt: null,
      lastAssistantAt: null,
      model: null,
      lastAssistantExcerpt: null,
      lastAssistantExcerptAt: null,
    });

    // Full rollout: only the single real user prompt and assistant message appear; <turn_aborted> does not mark working or lastUserAt.
    const fullSnap = parseCodexSnapshot(lines, { namespace: "codex:sess-ctx" });
    expect(fullSnap.turnState).toBe("idle");
    expect(fullSnap.lastTurnEnd).toBe("aborted");
    expect(fullSnap.items).toEqual([
      {
        type: "user_message",
        id: 'codex:sess-ctx:[5,"user","usr-1"]',
        messageId: "usr-1",
        text: "Why does <environment_context> show up?",
      },
      {
        type: "assistant_message",
        id: 'codex:sess-ctx:[6,"assistant","asst-1"]',
        text: `Codex injects:\n${envBlock}`,
      },
    ]);
    expect(foldCodexTranscriptLines(EMPTY_SUMMARY, lines)).toEqual({
      sessionStartedAt: "2026-12-12T08:00:00.000Z",
      lastUserAt: "2026-12-12T08:00:01.200Z",
      lastAssistantAt: "2026-12-12T08:00:02.100Z",
      model: "gpt-5.4",
      lastAssistantExcerpt: `Codex injects: ${envBlock.replace(/\s+/g, " ").trim()}`,
      lastAssistantExcerptAt: "2026-12-12T08:00:02.000Z",
    });

    // Verify incremental line-by-line parity (both foldCodexTimeline and mapCodexRecordsToProviderItems paths).
    const parser = createCodexIncrementalParser({ namespace: "codex:sess-ctx" });
    const state = parser.createState({ path: "/tmp/ctx.jsonl" });
    for (let i = 0; i < lines.length; i++) {
      parser.fold(state, [lines[i]!], i, { path: "/tmp/ctx.jsonl" });
      expect(parser.toSnapshot(state, { path: "/tmp/ctx.jsonl" })).toEqual(
        parseCodexSnapshot(lines.slice(0, i + 1), { namespace: "codex:sess-ctx" }),
      );
    }
  });

  it("formats failed shell tool errorText without interpolating null or zero exit codes (#325)", () => {
    // Primary repro: JSON output with success: false and no exit_code must not say "Command exited with code null."
    const noExitCode = mapCodexToolDetail(
      "shell",
      { command: "ls" },
      JSON.stringify({ output: "err", success: false }),
    );
    expect(noExitCode).toEqual({
      detail: { type: "shell", command: "ls", output: "err", exitCode: null },
      failed: true,
      errorText: "Command failed.",
    });

    // Bare { success: false } without output/metadata/exit_code must still be detected as failed without "code null".
    const bareSuccessFalse = mapCodexToolDetail(
      "shell",
      { command: "ls" },
      JSON.stringify({ success: false }),
    );
    expect(bareSuccessFalse).toEqual({
      detail: { type: "shell", command: "ls", output: '{"success":false}', exitCode: null },
      failed: true,
      errorText: "Command failed.",
    });

    // JSON output with success: false and exit_code: 0 must not say "Command exited with code 0."
    const zeroExitFailed = mapCodexToolDetail(
      "shell_command",
      { command: "ls" },
      JSON.stringify({ output: "err", exit_code: 0, success: false }),
    );
    expect(zeroExitFailed).toEqual({
      detail: { type: "shell", command: "ls", output: "err", exitCode: 0 },
      failed: true,
      errorText: "Command failed.",
    });

    // JSON output with non-zero metadata.exit_code and success: false preserves the numeric exit code message.
    const metaExitFailed = mapCodexToolDetail(
      "shell",
      { command: "ls" },
      JSON.stringify({ output: "err", metadata: { exit_code: 2 }, success: false }),
    );
    expect(metaExitFailed).toEqual({
      detail: { type: "shell", command: "ls", output: "err", exitCode: 2 },
      failed: true,
      errorText: "Command exited with code 2.",
    });

    // Non-string object outputs handle success: false and metadata.exit_code consistently.
    expect(
      mapCodexToolDetail("shell", { command: "ls" }, { output: "err", success: false }),
    ).toEqual({
      detail: { type: "shell", command: "ls", output: "err", exitCode: null },
      failed: true,
      errorText: "Command failed.",
    });
    expect(
      mapCodexToolDetail("shell", { command: "ls" }, { output: "err", metadata: { exit_code: 2 }, success: false }),
    ).toEqual({
      detail: { type: "shell", command: "ls", output: "err", exitCode: 2 },
      failed: true,
      errorText: "Command exited with code 2.",
    });

    // Non-shell tools never interpolate null on failed outputs.
    const failedJson = JSON.stringify({ output: "err", success: false });
    const emptyFailedJson = JSON.stringify({ output: "", success: false });
    expect(
      mapCodexToolDetail("apply_patch", "*** Update File: a.ts\n@@\n-1\n+2", failedJson),
    ).toMatchObject({ failed: true, errorText: "err" });
    expect(
      mapCodexToolDetail("apply_patch", "*** Update File: a.ts\n@@\n-1\n+2", emptyFailedJson),
    ).toMatchObject({ failed: true, errorText: "Patch failed." });
    expect(
      mapCodexToolDetail("read_file", { path: "a.ts" }, emptyFailedJson),
    ).toMatchObject({ failed: true, errorText: "Read failed." });
    expect(
      mapCodexToolDetail("write_file", { path: "a.ts", content: "x" }, emptyFailedJson),
    ).toMatchObject({ failed: true, errorText: "Write failed." });
    expect(
      mapCodexToolDetail("edit_file", { path: "a.ts", old_string: "a", new_string: "b" }, emptyFailedJson),
    ).toMatchObject({ failed: true, errorText: "Edit failed." });
    expect(
      mapCodexToolDetail("custom_tool", { k: "v" }, emptyFailedJson),
    ).toMatchObject({ failed: true, errorText: "Tool failed." });
  });

  it("emits 'Command failed.' in batch and incremental Codex timelines for failed shell output without exit_code (#325)", () => {
    const lines = [
      line({ timestamp: "2026-12-13T08:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-325" } }),
      line({ timestamp: "2026-12-13T08:00:01.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({ timestamp: "2026-12-13T08:00:02.000Z", ordinal: 2, type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell", arguments: JSON.stringify({ command: "ls" }) } }),
      line({ timestamp: "2026-12-13T08:00:03.000Z", ordinal: 3, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: "err", success: false }) } }),
      line({ timestamp: "2026-12-13T08:00:04.000Z", ordinal: 4, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const snap = parseCodexSnapshot(lines, { namespace: "codex:s-325" });
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0]).toMatchObject({
      type: "tool_call",
      name: "shell",
      status: "failed",
      error: "Command failed.",
      detail: { type: "shell", command: "ls", output: "err", exitCode: null },
    });

    const parser = createCodexIncrementalParser({ namespace: "codex:s-325" });
    const state = parser.createState({ path: "/tmp/s-325.jsonl" });
    for (let i = 0; i < lines.length; i++) {
      parser.fold(state, [lines[i]!], i, { path: "/tmp/s-325.jsonl" });
    }
    expect(parser.toSnapshot(state, { path: "/tmp/s-325.jsonl" })).toEqual(snap);
  });

  it("shows a goal's rows as notes only; only task_started makes one a working turn", () => {
    const { set, updated, started, objective, next, reply, complete, cleared, steered } = GOAL_ROLLOUT;
    const lines = [set, updated, started, objective, next, reply, complete, cleared].map(line);
    const parse = (rows: readonly string[]) => parseCodexSnapshot(rows, { namespace: "codex:goal" });
    const goalSet = { type: "notification", message: "Goal set: PROBE-ONE make the fake widget" };
    expect(parse(lines.slice(0, 1))).toMatchObject({ items: [goalSet], turnState: "idle" });
    expect(parse(lines.slice(0, 5))).toMatchObject({ items: [goalSet], turnState: "working" });
    // A goal cleared or paused between turns writes a message and no turn.
    const done = parse(lines);
    expect(done).toMatchObject({ turnState: "idle", lastTurnEnd: "completed" });
    expect(done.items).toMatchObject([
      goalSet, { type: "assistant_message", text: "fake reply 3" }, { type: "notification", message: "Goal cleared" },
    ]);
    const parser = createCodexIncrementalParser({ namespace: "codex:goal" });
    const state = parser.createState({ path: "/tmp/goal.jsonl" });
    for (const [i, row] of lines.entries()) parser.fold(state, [row], i, { path: "/tmp/goal.jsonl" });
    expect(parser.toSnapshot(state, { path: "/tmp/goal.jsonl" })).toEqual(done);
    expect(foldCodexTranscriptLines(EMPTY_SUMMARY, [set, objective, next, cleared].map(line)).lastUserAt).toBeNull();

    // Codex says who wrote a message. Without that (an older rollout), only the whole-text wrapper counts.
    expect(parse([line(steered)]).items).toMatchObject([{ type: "user_message", text: "STEERED message during goal turn" }]);
    const wrapper = cleared.payload.content[0]!.text;
    const read = (text: string, kind?: string) =>
      extractCodexUserMessageText([{ type: "input_text", text }], kind ? { content_item_kinds: [kind] } : undefined);
    expect(read(wrapper)).toBeUndefined();
    expect(read("User cleared the goal.", "user.goal")).toBeUndefined();
    expect(read(wrapper, "user.text")).toBe(wrapper);
    for (const quoted of [`why is this shown?\n${wrapper}`, `${wrapper}\nwhy is this shown?`]) expect(read(quoted)).toBe(quoted);
    // The wrapper of older Codex releases.
    const legacy = "<goal_context>\nContinue working toward the active thread goal.\n</goal_context>";
    expect(read(legacy)).toBeUndefined();
    expect(read(`why is this shown?\n${legacy}`)).toBe(`why is this shown?\n${legacy}`);
  });

  const parseBothWays = (lines: readonly string[]) => {
    const parser = createCodexIncrementalParser({ namespace: "codex:goal" });
    const state = parser.createState({ path: "/tmp/goal.jsonl" });
    for (const [i, row] of lines.entries()) parser.fold(state, [row], i, { path: "/tmp/goal.jsonl" });
    return [parseCodexSnapshot(lines, { namespace: "codex:goal" }), parser.toSnapshot(state, { path: "/tmp/goal.jsonl" })];
  };

  it("does not let the objective Codex hands the model start a turn", () => {
    const { started, complete, objective } = GOAL_ROLLOUT;
    for (const snapshot of parseBothWays([started, complete, objective].map(line))) expect(snapshot.turnState).toBe("idle");
  });

  it("reads who wrote a message wherever it reads one", () => {
    const wrapper = GOAL_ROLLOUT.cleared.payload.content[0]!.text;
    // Each text alone would be read the other way.
    const cases = [["user.text", wrapper, true], ["user.goal", "User cleared the goal.", false]] as const;
    for (const [kind, text, typed] of cases) {
      const rows = [line(codexUserMessage("2026-12-31T15:00:00.000Z", 1, "msg_1", kind, text))];
      // Older rollouts repeat a typed message as an event, which is not a second row.
      const mirrored = typed ? [...rows, line({ ordinal: 2, type: "event_msg", payload: { type: "user_message", message: text } })] : rows;
      const shown = typed ? [text] : [];
      for (const snapshot of parseBothWays(rows)) {
        expect(snapshot.turnState).toBe(typed ? "working" : "idle");
      }
      for (const snapshot of parseBothWays(mirrored)) {
        expect(snapshot.items.flatMap((item) => (item.type === "user_message" ? [item.text] : []))).toEqual(shown);
      }
      expect(foldCodexTranscriptLines(EMPTY_SUMMARY, rows).lastUserAt !== null).toBe(typed);
    }
  });
});
