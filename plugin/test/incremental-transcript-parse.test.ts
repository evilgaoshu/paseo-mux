import { appendFile, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileTail } from "../server/file-tail.js";
import {
  createAgyIncrementalParser,
  openAgyTranscript,
  parseAgySnapshot,
} from "../server/harness/agy/adapter.js";
import { agyBrainRoot } from "../server/harness/agy/paths.js";
import {
  createClaudeIncrementalParser,
  openClaudeTranscript,
  parseClaudeSnapshot,
} from "../server/harness/claude/adapter.js";
import { openCodexTranscript } from "../server/harness/codex/adapter.js";
import { createCodexIncrementalParser, parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import {
  openJsonlTranscript,
  type IncrementalJsonlParser,
  type ParsedJsonlSnapshot,
} from "../server/harness/jsonl-tail.js";
import type { TranscriptSnapshot } from "../server/harness/types.js";

let tempDir: string;
const openCleanups: Array<() => void> = [];

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "incremental-parse-test-"));
});

afterEach(async () => {
  for (const fn of openCleanups.splice(0)) fn();
  await rm(tempDir, { recursive: true, force: true });
});

/** Deterministic seeded PRNG (Mulberry32) so property-based split trials are reproducible in CI. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Generate arbitrary chunk partitions (including empty chunks, 1-line chunks, and random cuts). */
function randomPartition(lines: readonly string[], rand: () => number): string[][] {
  const chunks: string[][] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    if (rand() < 0.15) {
      chunks.push([]);
    }
    const remaining = lines.length - cursor;
    const maxStep = Math.max(1, Math.ceil(remaining * 0.45));
    const step = rand() < 0.35 ? 1 : 1 + Math.floor(rand() * maxStep);
    chunks.push(lines.slice(cursor, cursor + step));
    cursor += step;
  }
  if (rand() < 0.2) chunks.push([]);
  return chunks;
}

/** Strip non-serializable `extendsPrevious` function for deep structural comparison. */
function comparableSnapshot(snap: ParsedJsonlSnapshot | TranscriptSnapshot): Record<string, unknown> {
  const { extendsPrevious: _fn, ...rest } = snap as TranscriptSnapshot;
  return rest;
}

function buildRichClaudeLines(): string[] {
  const j = (v: unknown) => JSON.stringify(v);
  return [
    "",
    "not valid json {",
    "[1, 2, 3]",
    j({ type: "permission-mode", permissionMode: "default", timestamp: "2026-10-01T10:00:00.000Z" }),
    j({ type: "api-request", params: { model: "claude-sonnet-4-6" }, timestamp: "2026-10-01T10:00:00.100Z" }),
    j({ type: "summary", summary: "Initial title" }),
    j({
      type: "user",
      uuid: "u-meta",
      parentUuid: null,
      isMeta: true,
      timestamp: "2026-10-01T10:00:00.500Z",
      message: { role: "user", content: "<local-command-caveat>skip</local-command-caveat>" },
    }),
    j({
      type: "user",
      uuid: "u1",
      parentUuid: "u-meta",
      timestamp: "2026-10-01T10:00:01.000Z",
      message: { role: "user", content: "Inspect auth.ts and fix tests" },
    }),
    // Sidechain noise
    j({
      type: "assistant",
      uuid: "sub-1",
      parentUuid: "u1",
      isSidechain: true,
      timestamp: "2026-10-01T10:00:01.200Z",
      message: { id: "msg-sub", model: "claude-haiku-4-5", role: "assistant", content: [{ type: "text", text: "sidechain" }], stop_reason: "end_turn" },
    }),
    // Multi-line assistant message sharing message.id = "msg-1" with parallel tool_use fork/join DAG
    j({
      type: "assistant",
      uuid: "a1-think",
      parentUuid: "u1",
      effort: "high",
      timestamp: "2026-10-01T10:00:02.000Z",
      message: {
        id: "msg-1",
        model: "claude-opus-4-6",
        role: "assistant",
        content: [{ type: "thinking", thinking: "Check files in parallel." }],
        stop_reason: null,
        usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 },
      },
    }),
    j({
      type: "assistant",
      uuid: "a1-tool-a",
      parentUuid: "a1-think",
      timestamp: "2026-10-01T10:00:02.100Z",
      message: {
        id: "msg-1",
        model: "claude-opus-4-6",
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-read", name: "Read", input: { file_path: "/repo/auth.ts", offset: 1, limit: 20 } }],
        stop_reason: null,
        usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 },
      },
    }),
    j({
      type: "assistant",
      uuid: "a1-tool-b",
      parentUuid: "a1-tool-a",
      timestamp: "2026-10-01T10:00:02.200Z",
      message: {
        id: "msg-1",
        model: "claude-opus-4-6",
        role: "assistant",
        content: [{ type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "npm test", cwd: "/repo" } }],
        stop_reason: "tool_use",
        usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 },
      },
    }),
    // Parallel tool_result user lines pointing directly to their respective tool_use parent
    j({
      type: "user",
      uuid: "tr-read",
      parentUuid: "a1-tool-a",
      timestamp: "2026-10-01T10:00:02.500Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-read", content: "export const ok = 1;" }] },
    }),
    j({
      type: "user",
      uuid: "tr-bash",
      parentUuid: "a1-tool-b",
      timestamp: "2026-10-01T10:00:02.600Z",
      toolUseResult: { stdout: "FAIL", stderr: "err", exitCode: 1 },
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-bash", content: "exit 1", is_error: true }] },
    }),
    j({
      type: "assistant",
      uuid: "a2",
      parentUuid: "tr-bash",
      timestamp: "2026-10-01T10:00:03.000Z",
      message: {
        id: "msg-2",
        model: "claude-opus-4-6",
        role: "assistant",
        content: [{ type: "text", text: "First reply." }],
        stop_reason: "end_turn",
        usage: { input_tokens: 60, output_tokens: 20, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 },
      },
    }),
    // Abandoned branch after /rewind
    j({
      type: "user",
      uuid: "u-abandoned",
      parentUuid: "a2",
      timestamp: "2026-10-01T10:00:04.000Z",
      message: { role: "user", content: "Wrong direction" },
    }),
    j({
      type: "assistant",
      uuid: "a-abandoned",
      parentUuid: "u-abandoned",
      timestamp: "2026-10-01T10:00:04.500Z",
      message: {
        id: "msg-abandoned",
        model: "claude-opus-4-6",
        role: "assistant",
        content: [{ type: "text", text: "Abandoned reply" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 999, output_tokens: 999, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }),
    // Rewind + compaction boundary continuing from a2 via logicalParentUuid
    j({
      type: "system",
      subtype: "compact_boundary",
      uuid: "cmp-1",
      parentUuid: null,
      logicalParentUuid: "a2",
      timestamp: "2026-10-01T10:00:05.000Z",
      compactMetadata: { trigger: "auto", preTokens: 32000 },
    }),
    j({
      type: "attachment",
      uuid: "att-1",
      parentUuid: "cmp-1",
      timestamp: "2026-10-01T10:00:05.500Z",
      attachment: { type: "queued_command", commandMode: "prompt", prompt: "Steered follow-up", source_uuid: "src-9" },
    }),
    j({
      type: "system",
      subtype: "api_error",
      uuid: "err-retry",
      parentUuid: "att-1",
      timestamp: "2026-10-01T10:00:06.000Z",
      isRetry: true,
      retryAttempt: 1,
      maxRetries: 3,
      error: { message: "transient 529 (request id: req-a)" },
    }),
    j({
      type: "system",
      subtype: "api_error",
      uuid: "err-retry-2",
      parentUuid: "err-retry",
      timestamp: "2026-10-01T10:00:06.500Z",
      isRetry: true,
      retryAttempt: 2,
      maxRetries: 3,
      error: { message: "transient 529 (request id: req-b)" },
    }),
    j({
      type: "assistant",
      uuid: "a3",
      parentUuid: "err-retry-2",
      effort: "off",
      timestamp: "2026-10-01T10:00:07.000Z",
      message: {
        id: "msg-3",
        model: "claude-opus-4-6[1m]",
        role: "assistant",
        content: [{ type: "text", text: "Fixed cleanly." }],
        stop_reason: "end_turn",
        usage: { input_tokens: 80, output_tokens: 25, cache_read_input_tokens: 120, cache_creation_input_tokens: 10 },
      },
    }),
    j({
      type: "system",
      subtype: "turn_duration",
      uuid: "sys-dur",
      parentUuid: "a3",
      timestamp: "2026-10-01T10:00:07.100Z",
    }),
    j({ type: "custom-title", customTitle: "Auth bug fixed" }),
    j({ type: "cost-state", totalCostUSD: 0.123 }),
    '{"truncated":',
  ];
}

function buildRichCodexLines(): string[] {
  const j = (v: unknown) => JSON.stringify(v);
  return [
    "",
    "malformed{",
    j({
      timestamp: "2026-12-06T08:00:00.000Z",
      ordinal: 0,
      type: "session_meta",
      payload: { id: "codex-sess-1", cwd: "/repo" },
    }),
    j({
      timestamp: "2026-12-06T08:00:00.100Z",
      ordinal: 1,
      type: "turn_context",
      payload: { model: "gpt-5.3-codex", collaboration_mode: { settings: { reasoning_effort: "high" } } },
    }),
    j({
      timestamp: "2026-12-06T08:00:01.000Z",
      ordinal: 2,
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1", model_context_window: 272000 },
    }),
    // event_msg BEFORE response_item in the same turn -> tests retroactive mirror suppression across chunk splits!
    j({
      timestamp: "2026-12-06T08:00:01.050Z",
      ordinal: 3,
      type: "event_msg",
      payload: { type: "user_message", message: "Run tests and patch bug" },
    }),
    j({
      timestamp: "2026-12-06T08:00:01.100Z",
      ordinal: 4,
      type: "response_item",
      payload: { type: "message", id: "usr-1", role: "user", content: [{ type: "input_text", text: "Run tests and patch bug" }] },
    }),
    // event_msg BEFORE response_item across a turn_context boundary (turnIdx + 1 retroactive suppression!)
    j({
      timestamp: "2026-12-06T08:00:01.200Z",
      ordinal: 5,
      type: "event_msg",
      payload: { type: "agent_reasoning", text: "Inspecting failure" },
    }),
    j({
      timestamp: "2026-12-06T08:00:01.300Z",
      ordinal: 6,
      type: "turn_context",
      payload: { model: "gpt-5.3-codex", reasoning_effort: "medium" },
    }),
    j({
      timestamp: "2026-12-06T08:00:01.400Z",
      ordinal: 7,
      type: "response_item",
      payload: { type: "reasoning", id: "rsn-1", summary: [{ type: "summary_text", text: "Inspecting failure" }] },
    }),
    j({
      timestamp: "2026-12-06T08:00:02.000Z",
      ordinal: 8,
      type: "response_item",
      payload: { type: "function_call", call_id: "call-1", name: "shell_command", arguments: JSON.stringify({ command: "npm test" }) },
    }),
    j({
      timestamp: "2026-12-06T08:00:03.000Z",
      ordinal: 9,
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call-1", output: JSON.stringify({ output: "1 failed", metadata: { exit_code: 1 } }) },
    }),
    j({
      timestamp: "2026-12-06T08:00:04.000Z",
      ordinal: 10,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "call-2",
        name: "apply_patch",
        input: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
      },
    }),
    j({
      timestamp: "2026-12-06T08:00:04.500Z",
      ordinal: 11,
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "call-2", output: "Updated src/app.ts" },
    }),
    j({
      timestamp: "2026-12-06T08:00:05.000Z",
      ordinal: 12,
      type: "response_item",
      payload: { type: "local_shell_call", id: "ls-1", status: "in_progress", action: { command: ["sleep", "5"] } },
    }),
    j({
      timestamp: "2026-12-06T08:00:05.500Z",
      ordinal: 13,
      type: "event_msg",
      payload: { type: "turn_aborted", turn_id: "turn-1" },
    }),
    j({
      timestamp: "2026-12-06T08:00:06.000Z",
      ordinal: 14,
      type: "compacted",
      payload: { message: "compacted" },
    }),
    j({
      timestamp: "2026-12-06T08:00:07.000Z",
      ordinal: 15,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 272000,
          last_token_usage: { input_tokens: 1500, cached_input_tokens: 500, total_tokens: 2000 },
          total_token_usage: { input_tokens: 4000, cached_input_tokens: 1200, output_tokens: 350 },
        },
        rate_limits: {
          primary: { used_percent: 25, window_minutes: 300, resets_at: 1765018800 },
          secondary: { used_percent: 12, window_minutes: 10080, resets_at: 1765500000 },
        },
      },
    }),
    j({
      timestamp: "2026-12-06T08:00:08.000Z",
      ordinal: 16,
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-2" },
    }),
    // Legacy-only event_msg with no matching response_item must survive
    j({
      timestamp: "2026-12-06T08:00:08.100Z",
      ordinal: 17,
      type: "event_msg",
      payload: { type: "user_message", message: "Summarize changes" },
    }),
    j({
      timestamp: "2026-12-06T08:00:08.500Z",
      ordinal: 18,
      type: "response_item",
      payload: { type: "web_search_call", id: "ws-1", status: "in_progress", action: { type: "other" } },
    }),
    j({
      timestamp: "2026-12-06T08:00:08.600Z",
      ordinal: 181,
      type: "response_item",
      payload: { type: "web_search_call", id: "ws-1", status: "searching", action: { type: "search", query: "vitest" } },
    }),
    j({
      timestamp: "2026-12-06T08:00:08.700Z",
      ordinal: 182,
      type: "response_item",
      payload: { type: "web_search_call", id: "ws-1", status: "completed", action: { type: "search", query: "vitest" } },
    }),
    j({
      timestamp: "2026-12-06T08:00:08.750Z",
      ordinal: 183,
      type: "response_item",
      payload: { type: "web_search_call", id: "ws-2", status: "completed", action: { type: "open_page", url: "https://vitest.dev" } },
    }),
    j({
      timestamp: "2026-12-06T08:00:08.800Z",
      ordinal: 184,
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-2",
        item: {
          type: "Extension",
          kind: "web.search",
          id: "exec-ws-1",
          query: "RFC 2606",
          action: { type: "search", query: "RFC 2606", queries: null },
          results: [{ type: "text_result", title: "RFC 2606", url: "https://www.rfc-editor.org/info/rfc2606/" }],
        },
        started_at_ms: 1797664089907,
        completed_at_ms: 1797664092194,
      },
    }),
    j({
      timestamp: "2026-12-06T08:00:09.000Z",
      ordinal: 19,
      type: "response_item",
      payload: { type: "message", id: "asst-2", role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: "Patched and verified." }] },
    }),
    // Mirror AFTER response_item -> suppressed immediately
    j({
      timestamp: "2026-12-06T08:00:09.050Z",
      ordinal: 20,
      type: "event_msg",
      payload: { type: "agent_message", message: "Patched and verified." },
    }),
    j({
      timestamp: "2026-12-06T08:00:09.100Z",
      ordinal: 21,
      type: "event_msg",
      payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-5.4", reasoning_effort: "off" } },
    }),
    j({
      timestamp: "2026-12-06T08:00:09.200Z",
      ordinal: 22,
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "turn-2" },
    }),
    // Turn 3: event_msg:error followed by identical task_complete error -> deduped across chunk boundaries
    j({
      timestamp: "2026-12-06T08:00:10.000Z",
      ordinal: 23,
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-3" },
    }),
    j({
      timestamp: "2026-12-06T08:00:10.100Z",
      ordinal: 24,
      type: "event_msg",
      payload: { type: "error", message: "The 'gpt-6.2-sol' model is not supported." },
    }),
    j({
      timestamp: "2026-12-06T08:00:10.200Z",
      ordinal: 25,
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-3",
        last_agent_message: null,
        error: { message: "The 'gpt-6.2-sol' model is not supported.", codex_error_info: "model_not_found" },
      },
    }),
    // Turn 4: standalone task_complete error with the same message -> must emit in the new turn
    j({
      timestamp: "2026-12-06T08:00:11.000Z",
      ordinal: 26,
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-4" },
    }),
    j({
      timestamp: "2026-12-06T08:00:11.100Z",
      ordinal: 27,
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-4",
        last_agent_message: null,
        error: { message: "The 'gpt-6.2-sol' model is not supported.", codex_error_info: "model_not_found" },
      },
    }),
    '{"partial": true',
  ];
}

function buildRichAgyLines(): string[] {
  const j = (v: unknown) => JSON.stringify(v);
  return [
    "",
    "invalid-json",
    j({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-06T08:00:00.000Z",
      content: "<SYSTEM_MESSAGE>startup</SYSTEM_MESSAGE>",
    }),
    j({
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-06T08:00:01.000Z",
      content: "<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA><USER_REQUEST>Inspect README and run build</USER_REQUEST>",
    }),
    j({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-06T08:00:02.000Z",
      model: "gemini-3.1-pro-high",
      input_tokens: 1200,
      output_tokens: 180,
      cache_read_tokens: 900,
      thinking: "Inspecting files first.",
      content: "Reading README and running build.",
      tool_calls: [
        { name: "read_file", args: { Path: "/work/README.md", StartLine: 1, EndLine: 20 } },
        { name: "run_command", args: { CommandLine: "npm run build", Cwd: "/work" } },
        { name: "edit_file", args: { Path: "/work/a.ts", Target: "old", Replacement: "new" } },
      ],
    }),
    j({
      step_index: 3,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-06T08:00:03.000Z",
      content: "<SYSTEM_MESSAGE>nudge</SYSTEM_MESSAGE>",
    }),
    j({
      step_index: 4,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-06T08:00:04.000Z",
      content: "# README",
    }),
    j({
      step_index: 5,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      created_at: "2026-12-06T08:00:05.000Z",
      error: "Exit code 1",
      content: "build failed",
    }),
    j({
      step_index: 6,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-06T08:00:06.000Z",
      content: "edited",
    }),
    // Orphan GENERIC result
    j({
      step_index: 7,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-06T08:00:07.000Z",
      content: "orphan output",
    }),
    j({
      step_index: 8,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-06T08:00:08.000Z",
      model: "claude-opus-4-6-medium",
      input_tokens: 1500,
      output_tokens: 90,
      cache_read_tokens: 1100,
      content: "Waiting for swarm message.",
      tool_calls: [{ name: "swarm_wait", args: { since: 10 } }],
    }),
    j({
      step_index: 9,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-06T08:00:09.000Z",
      content: "parked",
    }),
    j({
      step_index: 10,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-06T08:00:10.000Z",
      content: "",
      media: [{ mime_type: "image/png", uri: "file:///tmp/a.png" }],
    }),
    j({
      step_index: 11,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      created_at: "2026-12-06T08:00:11.000Z",
      error: "API error (attempt 1): Upstream timeout",
    }),
    j({
      step_index: 12,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      status: "DONE",
      created_at: "2026-12-06T08:00:12.000Z",
      error: "API error (attempt 2): Upstream timeout",
    }),
    // Id-tagged batch completing out of order, with an unmatched id that must not steal a pending call,
    // so the tool queue state has to survive arbitrary fold boundaries.
    j({ step_index: 20, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-06T08:00:20.000Z", content: "Park after checks" }),
    j({
      step_index: 21,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-06T08:00:21.000Z",
      tool_calls: [
        { id: "call-wait", name: "swarm_wait", args: { since: 20 } },
        { id: "call-read", name: "read_file", args: { Path: "/work/b.ts" } },
        { id: "call-cmd", name: "run_command", args: { CommandLine: "npm test" } },
      ],
    }),
    j({ step_index: 22, source: "MODEL", type: "GENERIC", tool_call_id: "call-cmd", status: "DONE", created_at: "2026-12-06T08:00:22.000Z", content: "tests ok" }),
    j({ step_index: 23, source: "MODEL", type: "GENERIC", tool_call_id: "ghost", status: "DONE", created_at: "2026-12-06T08:00:23.000Z", content: "stray" }),
    j({ step_index: 24, source: "MODEL", type: "GENERIC", call_id: "call-wait", status: "DONE", created_at: "2026-12-06T08:00:24.000Z", content: "parked" }),
    j({ step_index: 25, source: "MODEL", type: "GENERIC", toolCallId: "call-read", status: "DONE", created_at: "2026-12-06T08:00:25.000Z", content: "export const b = 2;" }),
    // Mixed batch: an untagged result goes to the untagged call, the tagged one is matched by id.
    j({
      step_index: 26,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-06T08:00:26.000Z",
      tool_calls: [
        { id: "call-post", name: "post_message", args: { text: "hi" } },
        { name: "view_file", args: { AbsolutePath: "/work/c.ts" } },
      ],
    }),
    j({ step_index: 27, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: "2026-12-06T08:00:27.000Z", content: "viewing" }),
    j({ step_index: 28, source: "MODEL", type: "GENERIC", tool_use_id: "call-post", status: "ERROR", created_at: "2026-12-06T08:00:28.000Z", error: "denied" }),
    '{"step_index":12,"type":',
  ];
}

describe("FileTail generation metadata (#18-4)", () => {
  it("keeps generation constant across pure appends, delivers only new lines, and increments on every reset condition", async () => {
    const file = join(tempDir, "gen.jsonl");
    const tail = new FileTail(file, { pollMs: 50 });
    openCleanups.push(() => tail.close());

    // Missing file
    const sMissing1 = await tail.readDelta();
    const sMissing2 = await tail.readDelta();
    expect(sMissing1.exists).toBe(false);
    expect(sMissing1.generation).toBeGreaterThan(0);
    expect(sMissing2.generation).toBe(sMissing1.generation);
    expect(sMissing2.unchanged).toBe(true);

    // Initial creation -> increments generation
    await writeFile(file, "header-1\nline-1\n");
    const s1 = await tail.readDelta();
    expect(s1.reset).toBe(true);
    expect(s1.generation).toBeGreaterThan(sMissing1.generation);
    expect(s1.lines).toEqual(["header-1", "line-1"]);

    // Pure appends (including partial line) -> generation stays constant and only new lines are delivered
    await appendFile(file, "line-2\npart");
    const s2 = await tail.readDelta();
    expect(s2.reset).toBe(false);
    expect(s2.generation).toBe(s1.generation);
    expect(s2.startLineIndex).toBe(2);
    expect(s2.lineCount).toBe(3);
    expect(s2.lines).toEqual(["line-2"]);

    await appendFile(file, "-complete\n");
    const s3 = await tail.readDelta();
    expect(s3.reset).toBe(false);
    expect(s3.generation).toBe(s1.generation);
    expect(s3.startLineIndex).toBe(3);
    expect(s3.lineCount).toBe(4);
    expect(s3.lines).toEqual(["part-complete"]);

    // Truncation -> increments generation
    await writeFile(file, "header-1\n");
    const sTrunc = await tail.readDelta();
    expect(sTrunc.reset).toBe(true);
    expect(sTrunc.generation).toBeGreaterThan(s3.generation);
    expect(sTrunc.lines).toEqual(["header-1"]);

    // Header mismatch with append -> increments generation
    const fh = await open(file, "r+");
    try {
      await fh.write("header-2\n", 0, "utf8");
    } finally {
      await fh.close();
    }
    await appendFile(file, "after-hdr\n");
    const sHdr = await tail.readDelta();
    expect(sHdr.reset).toBe(true);
    expect(sHdr.generation).toBeGreaterThan(sTrunc.generation);
    expect(sHdr.lines).toEqual(["header-2", "after-hdr"]);

    // Rotation / inode replacement -> increments generation
    const replacement = join(tempDir, "rotated.jsonl");
    await writeFile(replacement, "header-2\nafter-hdr\nrotated\n");
    await rename(replacement, file);
    const sRot = await tail.readDelta();
    expect(sRot.reset).toBe(true);
    expect(sRot.generation).toBeGreaterThan(sHdr.generation);
    expect(sRot.lines).toEqual(["header-2", "after-hdr", "rotated"]);

    // Deletion -> increments generation
    await rm(file);
    const sDel = await tail.readDelta();
    expect(sDel.exists).toBe(false);
    expect(sDel.reset).toBe(true);
    expect(sDel.generation).toBeGreaterThan(sRot.generation);
  });
});

describe("Property-based incremental vs full parse equivalence (#18-4)", { timeout: 30_000 }, () => {
  function runPropertyEquivalence<S>(
    name: string,
    lines: readonly string[],
    parser: IncrementalJsonlParser<S>,
    fullParse: (allLines: readonly string[], updatedAt?: string) => ParsedJsonlSnapshot,
    seed: number,
  ) {
    const updatedAt = "2026-12-06T12:00:00.000Z";
    const expectedFinal = comparableSnapshot(fullParse(lines, updatedAt));
    const rand = mulberry32(seed);

    // 1. 1-line-at-a-time chunks (with empty chunks mixed in) checking EVERY intermediate prefix!
    {
      const state = parser.createState({ path: `/tmp/${name}.jsonl` });
      let consumed = 0;
      parser.fold(state, [], 0, { updatedAt, path: `/tmp/${name}.jsonl` });
      expect(comparableSnapshot(parser.toSnapshot(state, { updatedAt, path: `/tmp/${name}.jsonl` }))).toEqual(
        comparableSnapshot(fullParse([], updatedAt)),
      );
      for (let i = 0; i < lines.length; i++) {
        parser.fold(state, [lines[i]!], consumed, { updatedAt, path: `/tmp/${name}.jsonl` });
        consumed += 1;
        const incSnap = comparableSnapshot(parser.toSnapshot(state, { updatedAt, path: `/tmp/${name}.jsonl` }));
        const fullSnap = comparableSnapshot(fullParse(lines.slice(0, consumed), updatedAt));
        expect(incSnap, `${name} 1-line prefix ${consumed}`).toEqual(fullSnap);
      }
      // Trailing empty chunk must be a no-op
      parser.fold(state, [], consumed, { updatedAt, path: `/tmp/${name}.jsonl` });
      expect(comparableSnapshot(parser.toSnapshot(state, { updatedAt, path: `/tmp/${name}.jsonl` }))).toEqual(
        expectedFinal,
      );
    }

    // 2. 30 seeded random chunk partitions checking intermediate and final snapshots!
    for (let trial = 0; trial < 30; trial++) {
      const chunks = randomPartition(lines, rand);
      const state = parser.createState({ path: `/tmp/${name}-${trial}.jsonl` });
      let consumed = 0;
      for (const chunk of chunks) {
        parser.fold(state, chunk, consumed, { updatedAt, path: `/tmp/${name}-${trial}.jsonl` });
        consumed += chunk.length;
        const incSnap = comparableSnapshot(
          parser.toSnapshot(state, { updatedAt, path: `/tmp/${name}-${trial}.jsonl` }),
        );
        const fullSnap = comparableSnapshot(fullParse(lines.slice(0, consumed), updatedAt));
        expect(incSnap, `${name} trial ${trial} at line ${consumed}`).toEqual(fullSnap);
      }
      expect(consumed).toBe(lines.length);
    }
  }

  it("Claude incremental fold matches full parseClaudeSnapshot across 1-line and 30 random chunk partitions", () => {
    const ns = "claude:prop-test";
    runPropertyEquivalence(
      "claude-tree-dag-rewind",
      buildRichClaudeLines(),
      createClaudeIncrementalParser(ns),
      (lines, updatedAt) => parseClaudeSnapshot(lines, ns, updatedAt),
      0xc1a0de01,
    );

    // Also test a linear Claude transcript without parentUuid links.
    const linearLines = [
      JSON.stringify({ type: "user", timestamp: "2026-10-01T10:00:00.000Z", message: { role: "user", content: "Hi" } }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-10-01T10:00:01.000Z",
        message: { id: "m1", model: "claude-sonnet-4-6", role: "assistant", content: [{ type: "text", text: "Hello" }], stop_reason: "end_turn" },
      }),
      JSON.stringify({ type: "user", timestamp: "2026-10-01T10:00:02.000Z", message: { role: "user", content: "Next" } }),
    ];
    runPropertyEquivalence(
      "claude-linear",
      linearLines,
      createClaudeIncrementalParser(ns),
      (lines, updatedAt) => parseClaudeSnapshot(lines, ns, updatedAt),
      0xc1a0de02,
    );
  });

  it("Codex incremental fold matches full parseCodexSnapshot across 1-line and 30 random chunk partitions", () => {
    const ns = "codex:prop-test";
    runPropertyEquivalence(
      "codex-rich",
      buildRichCodexLines(),
      createCodexIncrementalParser({ namespace: ns, expectedSessionId: "codex-sess-1" }),
      (lines, updatedAt) => parseCodexSnapshot(lines, { namespace: ns, updatedAt, expectedSessionId: "codex-sess-1" }),
      0xc0de0001,
    );

    // Also test mismatched expectedSessionId discovered mid-stream!
    const mismatchLines = [
      JSON.stringify({ ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      JSON.stringify({ ordinal: 1, type: "session_meta", payload: { id: "wrong-session" } }),
      JSON.stringify({ ordinal: 2, type: "event_msg", payload: { type: "user_message", message: "hello" } }),
    ];
    runPropertyEquivalence(
      "codex-mismatch",
      mismatchLines,
      createCodexIncrementalParser({ namespace: ns, expectedSessionId: "expected-session" }),
      (lines, updatedAt) =>
        parseCodexSnapshot(lines, { namespace: ns, updatedAt, expectedSessionId: "expected-session" }),
      0xc0de0002,
    );
  });

  it("Agy incremental fold matches full parseAgySnapshot across 1-line and 30 random chunk partitions", () => {
    const ns = "agy:prop-test";
    runPropertyEquivalence(
      "agy-rich",
      buildRichAgyLines(),
      createAgyIncrementalParser(ns),
      (lines, updatedAt) => parseAgySnapshot(lines, ns, updatedAt),
      0xa9700001,
    );

    // Sanity: the rich transcript really exercises id matching and the mixed-batch fallback.
    const full = parseAgySnapshot(buildRichAgyLines(), ns);
    const batchTools = full.items.filter((item) => item.type === "tool_call" && /\[(21|26),"tool",/.test(item.id));
    expect(batchTools).toHaveLength(5);
    const tool = (name: string) => batchTools.find((item) => item.type === "tool_call" && item.name === name);
    expect(tool("read_file")).toMatchObject({ status: "completed", detail: { type: "read", content: "export const b = 2;" } });
    expect(tool("run_command")).toMatchObject({ status: "completed", detail: { type: "shell", output: "tests ok" } });
    expect(tool("swarm_wait")).toMatchObject({ status: "completed" });
    expect(tool("post_message")).toMatchObject({ status: "failed", error: "denied" });
    expect(tool("view_file")).toMatchObject({ status: "running" });
    expect(full.turnState).toBe("working");
  });

  it("handles disk-level incremental appends, truncation, rotation, and inode replacement cleanly for all 3 adapters", async () => {
    const claudeFile = join(tempDir, "claude.jsonl");
    const claudeLines = buildRichClaudeLines().filter((l) => l !== '{"truncated":');
    await writeFile(claudeFile, `${claudeLines.slice(0, 8).join("\n")}\n`);
    const claudeReader = openClaudeTranscript({ path: claudeFile, nativeSessionKey: "disk-claude", resolved: true }, { pollMs: 50 });
    openCleanups.push(() => claudeReader.close());

    const c1 = await claudeReader.snapshot();
    expect(comparableSnapshot(c1)).toEqual(
      comparableSnapshot(parseClaudeSnapshot(claudeLines.slice(0, 8), "claude:disk-claude", c1.updatedAt)),
    );

    // Append rest incrementally
    await appendFile(claudeFile, `${claudeLines.slice(8).join("\n")}\n`);
    const c2 = await claudeReader.snapshot();
    expect(comparableSnapshot(c2)).toEqual(
      comparableSnapshot(parseClaudeSnapshot(claudeLines, "claude:disk-claude", c2.updatedAt)),
    );

    // Truncate to just the first 8 lines (includes conversational entries u-meta + u1) -> clean full re-parse
    await writeFile(claudeFile, `${claudeLines.slice(0, 8).join("\n")}\n`);
    const c3 = await claudeReader.snapshot();
    expect(c3.chainIds.length).toBeGreaterThan(0);
    expect(comparableSnapshot(c3)).toEqual(
      comparableSnapshot(parseClaudeSnapshot(claudeLines.slice(0, 8), "claude:disk-claude", c3.updatedAt)),
    );
    expect(c3.extendsPrevious(c2)).toBe(false);

    // Inode replacement via rename -> must trigger clean full re-parse
    const claudeReplaced = join(tempDir, "claude-replaced.jsonl");
    const altClaude = [
      JSON.stringify({ type: "user", uuid: "rx-1", parentUuid: null, timestamp: "2026-10-02T00:00:00.000Z", message: { role: "user", content: "Fresh session" } }),
      JSON.stringify({ type: "assistant", uuid: "rx-2", parentUuid: "rx-1", timestamp: "2026-10-02T00:00:01.000Z", message: { id: "m-rx", role: "assistant", content: [{ type: "text", text: "Fresh reply" }], stop_reason: "end_turn" } }),
    ];
    await writeFile(claudeReplaced, `${altClaude.join("\n")}\n`);
    await rename(claudeReplaced, claudeFile);
    const c4 = await claudeReader.snapshot();
    expect(comparableSnapshot(c4)).toEqual(
      comparableSnapshot(parseClaudeSnapshot(altClaude, "claude:disk-claude", c4.updatedAt)),
    );
    expect(c4.extendsPrevious(c3)).toBe(false);

    // Codex disk lifecycle (append, truncate, rotate)
    const codexFile = join(tempDir, "codex.jsonl");
    const codexLines = buildRichCodexLines().filter((l) => l !== '{"partial": true');
    await writeFile(codexFile, `${codexLines.slice(0, 6).join("\n")}\n`);
    const codexReader = openCodexTranscript({ path: codexFile, nativeSessionKey: "disk-codex", sessionId: "codex-sess-1" }, { pollMs: 50 });
    openCleanups.push(() => codexReader.close());
    const x1 = await codexReader.snapshot();
    await appendFile(codexFile, `${codexLines.slice(6).join("\n")}\n`);
    const x2 = await codexReader.snapshot();
    expect(x2.extendsPrevious(x1)).toBe(true);
    expect(comparableSnapshot(x2)).toEqual(
      comparableSnapshot(parseCodexSnapshot(codexLines, { namespace: "codex:disk-codex", updatedAt: x2.updatedAt, expectedSessionId: "codex-sess-1" })),
    );
    const codexRotated = join(tempDir, "codex-rot.jsonl");
    const altCodex = [
      JSON.stringify({ ordinal: 0, type: "session_meta", payload: { id: "codex-sess-1" } }),
      JSON.stringify({ ordinal: 1, type: "event_msg", payload: { type: "user_message", message: "Rotated prompt" } }),
    ];
    await writeFile(codexRotated, `${altCodex.join("\n")}\n`);
    await rename(codexRotated, codexFile);
    const x3 = await codexReader.snapshot();
    expect(x3.extendsPrevious(x2)).toBe(false);
    expect(comparableSnapshot(x3)).toEqual(
      comparableSnapshot(parseCodexSnapshot(altCodex, { namespace: "codex:disk-codex", updatedAt: x3.updatedAt, expectedSessionId: "codex-sess-1" })),
    );

    // Agy disk lifecycle (append, truncate, rotate) under confined agyBrainRoot
    const agyLogDir = join(agyBrainRoot({ home: tempDir }), "disk-agy", ".system_generated", "logs");
    await mkdir(agyLogDir, { recursive: true });
    const agyFile = join(agyLogDir, "transcript_full.jsonl");
    const agyLines = buildRichAgyLines().filter((l) => l !== '{"step_index":12,"type":');
    await writeFile(agyFile, `${agyLines.slice(0, 5).join("\n")}\n`);
    const agyReader = openAgyTranscript(
      {
        path: agyFile,
        nativeSessionKey: "disk-agy",
        agyRef: { kind: "path", value: agyFile },
        agyHost: { home: tempDir },
      },
      { pollMs: 50 },
    );
    openCleanups.push(() => agyReader.close());
    const a1 = await agyReader.snapshot();
    expect(a1.chainIds.length).toBeGreaterThan(0);
    await appendFile(agyFile, `${agyLines.slice(5).join("\n")}\n`);
    const a2 = await agyReader.snapshot();
    expect(a2.extendsPrevious(a1)).toBe(true);
    expect(comparableSnapshot(a2)).toEqual(
      comparableSnapshot(parseAgySnapshot(agyLines, "agy:disk-agy", a2.updatedAt)),
    );
    await writeFile(agyFile, `${agyLines.slice(0, 4).join("\n")}\n`);
    const a3 = await agyReader.snapshot();
    expect(a3.extendsPrevious(a2)).toBe(false);
    expect(comparableSnapshot(a3)).toEqual(
      comparableSnapshot(parseAgySnapshot(agyLines.slice(0, 4), "agy:disk-agy", a3.updatedAt)),
    );
  });
});

describe("Byte-level random appends through FileTail (#18-4)", { timeout: 30_000 }, () => {
  /**
   * Writes CRLF-terminated transcripts to disk in random byte-sized pieces (cutting mid-line and between `\r` and
   * `\n`) and checks every reader snapshot against a full parse of the complete lines written so far.
   */
  async function runByteLevelEquivalence(
    file: string,
    lines: readonly string[],
    reader: { snapshot(): Promise<TranscriptSnapshot> },
    fullParse: (allLines: readonly string[], updatedAt?: string) => ParsedJsonlSnapshot,
    seed: number,
  ) {
    const rand = mulberry32(seed);
    const bytes = Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8");
    await writeFile(file, "");
    let written = 0;
    let previous: TranscriptSnapshot | undefined;
    while (written < bytes.length) {
      const step = 1 + Math.floor(rand() * Math.min(400, bytes.length - written));
      await appendFile(file, bytes.subarray(written, written + step));
      written += step;
      const text = bytes.subarray(0, written).toString("utf8");
      const complete = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").slice(0, -1).map((l) => l.replace(/\r$/, ""));
      const snap = await reader.snapshot();
      expect(comparableSnapshot(snap), `${file} at byte ${written}`).toEqual(
        comparableSnapshot(fullParse(complete, snap.updatedAt)),
      );
      if (previous) expect(snap.extendsPrevious(previous), `${file} extends at byte ${written}`).toBe(true);
      previous = snap;
    }
  }

  it("matches full parse after every random byte-level CRLF append for Claude, Codex, and Agy", async () => {
    const claudeFile = join(tempDir, "bytes-claude.jsonl");
    const claudeReader = openClaudeTranscript({ path: claudeFile, nativeSessionKey: "bytes-claude", resolved: true }, { pollMs: 50 });
    openCleanups.push(() => claudeReader.close());
    // Linear (parentUuid-free) transcript: a tree transcript may legitimately rewind and stop extending.
    const linearClaude = buildRichClaudeLines().map((line) => {
      try {
        const value: unknown = JSON.parse(line);
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const { parentUuid: _parent, logicalParentUuid: _logical, ...rest } = value as Record<string, unknown>;
          return JSON.stringify(rest);
        }
      } catch {
        // Keep malformed lines as-is.
      }
      return line;
    });
    await runByteLevelEquivalence(
      claudeFile,
      linearClaude,
      claudeReader,
      (lines, updatedAt) => parseClaudeSnapshot(lines, "claude:bytes-claude", updatedAt),
      0xb17e0001,
    );

    const codexFile = join(tempDir, "bytes-codex.jsonl");
    const codexReader = openCodexTranscript({ path: codexFile, nativeSessionKey: "bytes-codex", sessionId: "codex-sess-1" }, { pollMs: 50 });
    openCleanups.push(() => codexReader.close());
    await runByteLevelEquivalence(
      codexFile,
      buildRichCodexLines(),
      codexReader,
      (lines, updatedAt) => parseCodexSnapshot(lines, { namespace: "codex:bytes-codex", updatedAt, expectedSessionId: "codex-sess-1" }),
      0xb17e0002,
    );

    const agyLogDir = join(agyBrainRoot({ home: tempDir }), "bytes-agy", ".system_generated", "logs");
    await mkdir(agyLogDir, { recursive: true });
    const agyFile = join(agyLogDir, "transcript_full.jsonl");
    const agyReader = openAgyTranscript(
      { path: agyFile, nativeSessionKey: "bytes-agy", agyRef: { kind: "path", value: agyFile }, agyHost: { home: tempDir } },
      { pollMs: 50 },
    );
    openCleanups.push(() => agyReader.close());
    await runByteLevelEquivalence(
      agyFile,
      buildRichAgyLines(),
      agyReader,
      (lines, updatedAt) => parseAgySnapshot(lines, "agy:bytes-agy", updatedAt),
      0xb17e0003,
    );
  });
});

describe("Linear-complexity O(N) incremental parsing benchmark (10,000 lines + 100 appends)", { timeout: 30_000 }, () => {
  function instrumentParser<S>(inner: IncrementalJsonlParser<S>) {
    let foldedLines = 0;
    let foldCalls = 0;
    let createCalls = 0;
    const parser: IncrementalJsonlParser<S> = {
      createState(ctx) {
        createCalls++;
        return inner.createState(ctx);
      },
      fold(state, newLines, startLineIndex, ctx) {
        foldCalls++;
        foldedLines += newLines.length;
        return inner.fold(state, newLines, startLineIndex, ctx);
      },
      toSnapshot(state, ctx) {
        return inner.toSnapshot(state, ctx);
      },
      ...(inner.chainGeneration ? { chainGeneration: (s) => inner.chainGeneration!(s) } : {}),
    };
    return {
      parser,
      stats: () => ({ foldedLines, foldCalls, createCalls }),
    };
  }

  it("Claude: 10,000 initial lines + 100 appends folds strictly O(N) lines (~10,100) instead of O(N^2) (~1,000,000)", async () => {
    const file = join(tempDir, "bench-claude.jsonl");
    const ns = "claude:bench";
    const initialCount = 10_000;
    const appendCount = 100;

    const allLines: string[] = [];
    for (let i = 0; i < initialCount; i++) {
      const parentUuid = i === 0 ? null : `u-${i - 1}`;
      if (i % 2 === 0) {
        allLines.push(
          JSON.stringify({
            type: "user",
            uuid: `u-${i}`,
            parentUuid,
            timestamp: "2026-10-01T10:00:00.000Z",
            message: { role: "user", content: `Prompt ${i}` },
          }),
        );
      } else {
        allLines.push(
          JSON.stringify({
            type: "assistant",
            uuid: `u-${i}`,
            parentUuid,
            timestamp: "2026-10-01T10:00:01.000Z",
            message: {
              id: `m-${i}`,
              model: "claude-opus-4-6",
              role: "assistant",
              content: [{ type: "text", text: `Reply ${i}` }],
              stop_reason: "end_turn",
              usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            },
          }),
        );
      }
    }

    await writeFile(file, `${allLines.join("\n")}\n`);
    const instrumented = instrumentParser(createClaudeIncrementalParser(ns));
    const reader = openJsonlTranscript({ path: file, incremental: instrumented.parser, pollMs: 5000 });
    openCleanups.push(() => reader.close());

    const t0 = performance.now();
    let prev = await reader.snapshot();
    for (let k = 0; k < appendCount; k++) {
      const idx = initialCount + k;
      const nextLine =
        idx % 2 === 0
          ? JSON.stringify({
              type: "user",
              uuid: `u-${idx}`,
              parentUuid: `u-${idx - 1}`,
              timestamp: "2026-10-01T10:05:00.000Z",
              message: { role: "user", content: `Prompt ${idx}` },
            })
          : JSON.stringify({
              type: "assistant",
              uuid: `u-${idx}`,
              parentUuid: `u-${idx - 1}`,
              timestamp: "2026-10-01T10:05:01.000Z",
              message: {
                id: `m-${idx}`,
                model: "claude-opus-4-6",
                role: "assistant",
                content: [{ type: "text", text: `Reply ${idx}` }],
                stop_reason: "end_turn",
                usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              },
            });
      allLines.push(nextLine);
      await appendFile(file, `${nextLine}\n`);
      const next = await reader.snapshot();
      expect(next.extendsPrevious(prev)).toBe(true);
      prev = next;
    }
    const elapsedMs = performance.now() - t0;

    const { foldedLines, createCalls } = instrumented.stats();
    expect(createCalls).toBe(1);
    expect(foldedLines).toBe(initialCount + appendCount);
    expect(prev.chainIds).toHaveLength(initialCount + appendCount);
    expect(comparableSnapshot(prev)).toEqual(comparableSnapshot(parseClaudeSnapshot(allLines, ns, prev.updatedAt)));
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it("Codex: 10,000 initial lines + 100 appends folds strictly O(N) lines (~10,100)", async () => {
    const file = join(tempDir, "bench-codex.jsonl");
    const ns = "codex:bench";
    const initialCount = 10_000;
    const appendCount = 100;

    const allLines: string[] = [];
    for (let i = 0; i < initialCount; i++) {
      if (i % 2 === 0) {
        allLines.push(
          JSON.stringify({
            timestamp: "2026-12-06T08:00:00.000Z",
            ordinal: i,
            type: "response_item",
            payload: { type: "message", id: `u-${i}`, role: "user", content: [{ type: "input_text", text: `Msg ${i}` }] },
          }),
        );
      } else {
        allLines.push(
          JSON.stringify({
            timestamp: "2026-12-06T08:00:01.000Z",
            ordinal: i,
            type: "response_item",
            payload: { type: "message", id: `a-${i}`, role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: `Ans ${i}` }] },
          }),
        );
      }
    }

    await writeFile(file, `${allLines.join("\n")}\n`);
    const instrumented = instrumentParser(createCodexIncrementalParser({ namespace: ns }));
    const reader = openJsonlTranscript({ path: file, incremental: instrumented.parser, pollMs: 5000 });
    openCleanups.push(() => reader.close());

    const t0 = performance.now();
    let prev = await reader.snapshot();
    for (let k = 0; k < appendCount; k++) {
      const idx = initialCount + k;
      const nextLine =
        idx % 2 === 0
          ? JSON.stringify({
              timestamp: "2026-12-06T08:05:00.000Z",
              ordinal: idx,
              type: "response_item",
              payload: { type: "message", id: `u-${idx}`, role: "user", content: [{ type: "input_text", text: `Msg ${idx}` }] },
            })
          : JSON.stringify({
              timestamp: "2026-12-06T08:05:01.000Z",
              ordinal: idx,
              type: "response_item",
              payload: { type: "message", id: `a-${idx}`, role: "assistant", phase: "final_answer", status: "completed", content: [{ type: "output_text", text: `Ans ${idx}` }] },
            });
      allLines.push(nextLine);
      await appendFile(file, `${nextLine}\n`);
      const next = await reader.snapshot();
      expect(next.extendsPrevious(prev)).toBe(true);
      prev = next;
    }
    const elapsedMs = performance.now() - t0;

    const { foldedLines, createCalls } = instrumented.stats();
    expect(createCalls).toBe(1);
    expect(foldedLines).toBe(initialCount + appendCount);
    expect(prev.chainIds).toHaveLength(initialCount + appendCount);
    expect(comparableSnapshot(prev)).toEqual(
      comparableSnapshot(parseCodexSnapshot(allLines, { namespace: ns, updatedAt: prev.updatedAt })),
    );
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it("Agy: 10,000 initial lines + 100 appends folds strictly O(N) lines (~10,100)", async () => {
    const file = join(tempDir, "bench-agy.jsonl");
    const ns = "agy:bench";
    const initialCount = 10_000;
    const appendCount = 100;

    const allLines: string[] = [];
    for (let i = 0; i < initialCount; i++) {
      if (i % 2 === 0) {
        allLines.push(
          JSON.stringify({
            step_index: i,
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-06T08:00:00.000Z",
            content: `Ask ${i}`,
          }),
        );
      } else {
        allLines.push(
          JSON.stringify({
            step_index: i,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-06T08:00:01.000Z",
            model: "gemini-3.1-pro",
            input_tokens: 10,
            output_tokens: 5,
            content: `Done ${i}`,
          }),
        );
      }
    }

    await writeFile(file, `${allLines.join("\n")}\n`);
    const instrumented = instrumentParser(createAgyIncrementalParser(ns));
    const reader = openJsonlTranscript({ path: file, incremental: instrumented.parser, pollMs: 5000 });
    openCleanups.push(() => reader.close());

    const t0 = performance.now();
    let prev = await reader.snapshot();
    for (let k = 0; k < appendCount; k++) {
      const idx = initialCount + k;
      const nextLine =
        idx % 2 === 0
          ? JSON.stringify({
              step_index: idx,
              type: "USER_INPUT",
              status: "DONE",
              created_at: "2026-12-06T08:05:00.000Z",
              content: `Ask ${idx}`,
            })
          : JSON.stringify({
              step_index: idx,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-06T08:05:01.000Z",
              model: "gemini-3.1-pro",
              input_tokens: 10,
              output_tokens: 5,
              content: `Done ${idx}`,
            });
      allLines.push(nextLine);
      await appendFile(file, `${nextLine}\n`);
      const next = await reader.snapshot();
      expect(next.extendsPrevious(prev)).toBe(true);
      prev = next;
    }
    const elapsedMs = performance.now() - t0;

    const { foldedLines, createCalls } = instrumented.stats();
    expect(createCalls).toBe(1);
    expect(foldedLines).toBe(initialCount + appendCount);
    expect(prev.chainIds).toHaveLength(initialCount + appendCount);
    expect(comparableSnapshot(prev)).toEqual(comparableSnapshot(parseAgySnapshot(allLines, ns, prev.updatedAt)));
    expect(elapsedMs).toBeLessThan(10_000);
  });
});
