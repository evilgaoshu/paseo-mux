import { chmod, link, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_SUMMARY,
  OVERVIEW_SUMMARY_MAX_CHARS,
  TranscriptSummaryCache,
  cleanSummaryText,
  firstMeaningfulLine,
  foldTranscriptLines,
} from "../server/activity.js";
import { summarizePendingDecision } from "../server/approvals-summary.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { foldAgyTranscriptLines } from "../server/harness/agy/activity.js";
import { foldClaudeTranscriptLines } from "../server/harness/claude/activity.js";
import { foldCodexTranscriptLines } from "../server/harness/codex/activity.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import type {
  ApprovalSnapshot,
  Decision,
  HarnessAdapter,
  PendingApproval,
  PendingQuestion,
  ResolveResult,
} from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import {
  muxOverviewOutputSchema,
  muxOverviewRpc,
  overviewAgentSchema,
  overviewLastReplySchema,
  overviewPendingDecisionSchema,
} from "../shared/rpc.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { registerSocketRpcs } from "./support/socket-backend.js";

const line = (value: object) => JSON.stringify(value);

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "chat-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    name: "agent-1",
    agent: "pi",
    title: "Demo",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "pi",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "w1",
    tab_id: "tab1",
    pane_id: "hc:p1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

function makeChatEntry(agentId: string, adapter: HarnessAdapter, agent: AgentInfo) {
  const binding = bindingOf(agent, adapter);
  return {
    agent: {
      id: agentId,
      provider: `mux-${adapter.id}`,
      cwd: agent.cwd ?? "/work",
      title: agent.title ?? "Chat",
      createdAt: "2026-12-12T10:00:00.000Z",
      updatedAt: "2026-12-12T10:05:00.000Z",
      lastActivityAt: "2026-12-12T10:05:00.000Z",
      archivedAt: null,
      persistence: {
        sessionId: `sess-${agentId}`,
        metadata: { pluginProviderPersistence: persistenceOf(binding) },
      },
    },
  };
}

describe("overview summary text sanitisation", () => {
  it("strips CSI, C1 CSI, OSC (BEL & ST), DCS/APC, 2-byte ESC, and C0/C1 controls, collapses whitespace, and caps at 160 chars", () => {
    const raw =
      "\x1b]0;Window Title\x07" +
      "\x1b]52;c;abc\x1b\\" +
      "\x1b]0;c1-st-osc\x9c" +
      "\x1bP1$r0\x1b\\" +
      "\x1bP1$r1\x9c" +
      "\x1b_app-cmd\x1b\\" +
      "\x1b[31;1mHello\x1b[0m\t\r\n" +
      "\x9b32mworld\x9b0m\x1bM" +
      "\x00\x07\x08\x7f\x80\x9f  from   tests  ";
    expect(cleanSummaryText(raw)).toBe("Hello world from tests");

    expect(cleanSummaryText(null)).toBeNull();
    expect(cleanSummaryText(42)).toBeNull();
    expect(cleanSummaryText("")).toBeNull();
    expect(cleanSummaryText("   \t\r\n  ")).toBeNull();
    expect(cleanSummaryText("\x1b[31m\x1b[0m\x00\x07")).toBeNull();

    const long = "word ".repeat(60);
    const capped = cleanSummaryText(long);
    expect(capped).not.toBeNull();
    expect(capped!.length).toBeLessThanOrEqual(OVERVIEW_SUMMARY_MAX_CHARS);
    expect(capped!.endsWith("…")).toBe(true);
    expect(overviewLastReplySchema.parse({ text: capped!, at: null }).text).toBe(capped);
    expect(overviewPendingDecisionSchema.parse({ kind: "approval", summary: capped!, observedAt: "2026-12-12T10:00:00.000Z" }).summary).toBe(capped);
  });

  it("extracts the first meaningful line skipping blanks, ANSI-only lines, and pure box borders (including >160-char dividers)", () => {
    const text = [
      "",
      "   \x1b[2m   \x1b[0m",
      "┌──────────────────────────────┐",
      "─".repeat(220),
      "=== +++ --- |||",
      "  \x1b[33mnpm run test:unit\x1b[0m  ",
      "second line should be ignored",
    ].join("\n");
    expect(firstMeaningfulLine(text)).toBe("npm run test:unit");
    expect(firstMeaningfulLine("┌───┐\n│ │\n└───┘")).toBeNull();
    expect(firstMeaningfulLine(undefined)).toBeNull();
  });

  it("truncates UTF-16 surrogate pairs cleanly without lone surrogates and stays within Zod schema limits for 160 emojis", () => {
    const boundary = `${"a".repeat(158)}🚀z`;
    const cut = cleanSummaryText(boundary);
    expect(cut).toBe(`${"a".repeat(158)}…`);
    expect(cut!.length).toBeLessThanOrEqual(OVERVIEW_SUMMARY_MAX_CHARS);
    expect(cut!.isWellFormed()).toBe(true);

    const emojis = "🚀".repeat(160);
    const cappedEmojis = cleanSummaryText(emojis);
    expect(cappedEmojis).not.toBeNull();
    expect(cappedEmojis!.length).toBeLessThanOrEqual(OVERVIEW_SUMMARY_MAX_CHARS);
    expect(cappedEmojis!.endsWith("…")).toBe(true);
    expect(cappedEmojis!.isWellFormed()).toBe(true);
    expect(overviewLastReplySchema.parse({ text: cappedEmojis!, at: null }).text).toBe(cappedEmojis);
    expect(
      overviewPendingDecisionSchema.parse({
        kind: "approval",
        summary: cappedEmojis!,
        observedAt: "2026-12-12T10:00:00.000Z",
      }).summary,
    ).toBe(cappedEmojis);

    // maxChars <= 1 never emits a lone high surrogate.
    expect(cleanSummaryText("🚀abc", 1)).toBeNull();
  });
});

describe("adapter lastAssistantExcerpt folding", () => {
  it("Pi (core neutral folder): extracts text blocks, skips thinking/toolCall/error-only without clearing prior reply", () => {
    const summary = foldTranscriptLines(EMPTY_SUMMARY, [
      line({ type: "session", timestamp: "2026-12-12T10:00:00.000Z" }),
      line({
        type: "message",
        timestamp: "2026-12-12T10:01:00.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "model-1",
          content: [
            { type: "thinking", thinking: "secret chain of thought" },
            { type: "text", text: "First\npart" },
            { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
            { type: "text", text: "\x1b[32msecond part\x1b[0m" },
          ],
        },
      }),
      // Follow-up assistant messages with only thinking, toolCall, or error must not clear the prior excerpt.
      line({
        type: "message",
        timestamp: "2026-12-12T10:02:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "pondering" }, { type: "toolCall", id: "t2", name: "read" }],
        },
      }),
      line({
        type: "message",
        timestamp: "2026-12-12T10:03:00.000Z",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "429 rate limited",
          content: [{ type: "text", text: "Error payload text should be ignored" }],
        },
      }),
    ]);

    expect(summary.lastAssistantAt).toBe("2026-12-12T10:03:00.000Z");
    expect(summary.lastAssistantExcerpt).toBe("First part second part");
    expect(summary.lastAssistantExcerptAt).toBe("2026-12-12T10:01:00.000Z");

    // String content updates the excerpt and its timestamp.
    const next = foldTranscriptLines(summary, [
      line({
        type: "message",
        timestamp: "2026-12-12T10:04:00.000Z",
        message: { role: "assistant", content: "All tests pass now." },
      }),
    ]);
    expect(next.lastAssistantExcerpt).toBe("All tests pass now.");
    expect(next.lastAssistantExcerptAt).toBe("2026-12-12T10:04:00.000Z");

    // Newer assistant entry without a valid timestamp updates excerpt and resets lastAssistantExcerptAt to null.
    const withoutTs = foldTranscriptLines(next, [
      line({
        type: "message",
        message: { role: "assistant", content: "Follow-up without timestamp" },
      }),
    ]);
    expect(withoutTs.lastAssistantExcerpt).toBe("Follow-up without timestamp");
    expect(withoutTs.lastAssistantExcerptAt).toBeNull();
  });

  it("Claude: extracts text blocks, skips sidechains, API errors, and tool_use/thinking-only rows without clearing prior reply", () => {
    const summary = foldClaudeTranscriptLines(EMPTY_SUMMARY, [
      line({
        type: "assistant",
        timestamp: "2026-12-12T10:01:00.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            { type: "thinking", thinking: "internal" },
            { type: "text", text: "Updated the parser" },
            { type: "tool_use", id: "u1", name: "Bash", input: { command: "npm test" } },
            { type: "text", text: "and verified." },
          ],
        },
      }),
      // Sidechain assistant reply must be ignored.
      line({
        type: "assistant",
        isSidechain: true,
        timestamp: "2026-12-12T10:02:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Subagent message" }] },
      }),
      // API error rows must be ignored.
      line({
        type: "assistant",
        isApiErrorMessage: true,
        timestamp: "2026-12-12T10:03:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Overloaded API error" }] },
      }),
      line({
        type: "assistant",
        error: "rate_limit",
        timestamp: "2026-12-12T10:04:00.000Z",
        message: { role: "assistant", content: "Rate limited" },
      }),
      // Thinking/tool_use-only row must not clear prior excerpt.
      line({
        type: "assistant",
        timestamp: "2026-12-12T10:05:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "next step" }, { type: "tool_use", id: "u2", name: "Read", input: {} }],
        },
      }),
    ]);

    expect(summary.lastAssistantExcerpt).toBe("Updated the parser and verified.");
    expect(summary.lastAssistantExcerptAt).toBe("2026-12-12T10:01:00.000Z");
    expect(summary.lastAssistantAt).toBe("2026-12-12T10:05:00.000Z");
  });

  it("Codex: extracts response_item assistant messages and event_msg agent_message while ignoring reasoning/tools/task_complete", () => {
    const fromResponseItem = foldCodexTranscriptLines(EMPTY_SUMMARY, [
      line({
        timestamp: "2026-12-12T10:01:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "Patched bug" },
            { type: "refusal", text: "ignore unsupported block type" },
            { text: "in server/rpc-overview.ts" },
          ],
        },
      }),
      line({ timestamp: "2026-12-12T10:02:00.000Z", type: "response_item", payload: { type: "reasoning", summary: ["thinking"] } }),
      line({ timestamp: "2026-12-12T10:03:00.000Z", type: "response_item", payload: { type: "function_call", name: "shell" } }),
      line({ timestamp: "2026-12-12T10:04:00.000Z", type: "response_item", payload: { type: "custom_tool_call", name: "edit" } }),
      line({ timestamp: "2026-12-12T10:05:00.000Z", type: "response_item", payload: { type: "local_shell_call", command: ["ls"] } }),
      line({ timestamp: "2026-12-12T10:06:00.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ]);

    expect(fromResponseItem.lastAssistantExcerpt).toBe("Patched bug in server/rpc-overview.ts");
    expect(fromResponseItem.lastAssistantExcerptAt).toBe("2026-12-12T10:01:00.000Z");
    expect(fromResponseItem.lastAssistantAt).toBe("2026-12-12T10:06:00.000Z");

    const fromAgentMessage = foldCodexTranscriptLines(fromResponseItem, [
      line({
        timestamp: "2026-12-12T10:07:00.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "Ready for review." },
      }),
    ]);
    expect(fromAgentMessage.lastAssistantExcerpt).toBe("Ready for review.");
    expect(fromAgentMessage.lastAssistantExcerptAt).toBe("2026-12-12T10:07:00.000Z");

    // Empty/whitespace agent_message preserves prior excerpt when text is also empty/absent,
    // and falls back to payload.text when payload.message is empty/whitespace.
    const emptyAgentMessage = foldCodexTranscriptLines(fromAgentMessage, [
      line({
        timestamp: "2026-12-12T10:08:00.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "   ", text: "" },
      }),
    ]);
    expect(emptyAgentMessage.lastAssistantExcerpt).toBe("Ready for review.");
    expect(emptyAgentMessage.lastAssistantExcerptAt).toBe("2026-12-12T10:07:00.000Z");

    const fallbackToText = foldCodexTranscriptLines(emptyAgentMessage, [
      line({
        timestamp: "2026-12-12T10:09:00.000Z",
        type: "event_msg",
        payload: { type: "agent_message", message: "  ", text: "Fallback text reply" },
      }),
    ]);
    expect(fallbackToText.lastAssistantExcerpt).toBe("Fallback text reply");
    expect(fallbackToText.lastAssistantExcerptAt).toBe("2026-12-12T10:09:00.000Z");
  });

  it("Agy: extracts PLANNER_RESPONSE content and ignores thinking, tool_calls, and error-only rows", () => {
    const summary = foldAgyTranscriptLines(EMPTY_SUMMARY, [
      line({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T10:01:00.000Z",
        model: "gemini-3.1-pro",
        thinking: "internal thoughts",
        content: "Refactored\n\tthe adapter.",
        tool_calls: [{ name: "read_file", args: { Path: "/work/a.ts" } }],
      }),
      // Later PLANNER_RESPONSE with only thinking/tool_calls/error must not clear the prior excerpt.
      line({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-12T10:02:00.000Z",
        thinking: "running tool",
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
        error: "tool warning",
      }),
    ]);

    expect(summary.lastAssistantExcerpt).toBe("Refactored the adapter.");
    expect(summary.lastAssistantExcerptAt).toBe("2026-12-12T10:01:00.000Z");
    expect(summary.lastAssistantAt).toBe("2026-12-12T10:02:00.000Z");
  });
});

describe("summarizePendingDecision", () => {
  it("summarises shell approvals, plain_text labels, structured detail, and targeted args without leaking full args", () => {
    const shellApproval: PendingApproval = {
      id: "a1",
      kind: "tool",
      toolName: "Bash",
      title: "Allow tool: Bash",
      detail: {
        type: "shell",
        command: "┌──────────┐\n\x1b[32mnpm run test -- --run\x1b[0m\necho second line",
      },
      createdAt: "2026-12-12T10:00:00Z",
    };
    expect(summarizePendingDecision(shellApproval)).toEqual({
      kind: "approval",
      summary: "Bash: npm run test -- --run",
      observedAt: "2026-12-12T10:00:00.000Z",
    });

    // Specific plain_text label wins over generic toolName.
    const workspaceTrust: PendingApproval = {
      id: "a2",
      kind: "tool",
      toolName: "Approval",
      title: "Approval needed",
      detail: {
        type: "plain_text",
        label: "Trust this workspace",
        text: "Do you trust the files in /Users/dev/project?",
      },
      createdAt: "2026-12-12T10:01:00.000Z",
    };
    expect(summarizePendingDecision(workspaceTrust)).toEqual({
      kind: "approval",
      summary: "Trust this workspace: Do you trust the files in /Users/dev/project?",
      observedAt: "2026-12-12T10:01:00.000Z",
    });

    // Generic "Approval details" plain_text label falls back to toolName.
    const genericLabel: PendingApproval = {
      id: "a3",
      kind: "tool",
      toolName: "Edit",
      title: "Allow Edit",
      detail: {
        type: "plain_text",
        label: "Approval details",
        text: "Edit: server/rpc-overview.ts",
      },
      createdAt: "2026-12-12T10:01:30.000Z",
    };
    // Also avoids double prefix ("Edit: Edit: ...").
    expect(summarizePendingDecision(genericLabel)).toEqual({
      kind: "approval",
      summary: "Edit: server/rpc-overview.ts",
      observedAt: "2026-12-12T10:01:30.000Z",
    });

    // Huge structured args: extracts only the targeted key and NEVER serialises unrelated/secret args.
    const hugeArgsApproval: PendingApproval = {
      id: "a4",
      kind: "tool",
      toolName: "Write",
      title: "Allow tool: Write",
      args: {
        file_path: "/work/src/index.ts",
        content: "TOP_SECRET_FILE_BODY ".repeat(500),
        apiKey: "sk-live-secret-token",
      },
      createdAt: "2026-12-12T10:02:00.000Z",
    };
    const hugeResult = summarizePendingDecision(hugeArgsApproval);
    expect(hugeResult).toEqual({
      kind: "approval",
      summary: "Write: /work/src/index.ts",
      observedAt: "2026-12-12T10:02:00.000Z",
    });
    expect(hugeResult?.summary).not.toContain("TOP_SECRET");
    expect(hugeResult?.summary).not.toContain("sk-live");

    // Structured args without any targeted key must NEVER JSON.stringify(args); falls back to reason/title.
    const untargetedArgs: PendingApproval = {
      id: "a5",
      kind: "tool",
      toolName: "CustomTool",
      title: "Run CustomTool",
      args: { secretBlob: "DO_NOT_LEAK_ME", nested: { token: "xyz" } },
      createdAt: "2026-12-12T10:02:30.000Z",
    };
    const untargetedResult = summarizePendingDecision(untargetedArgs);
    expect(untargetedResult).toEqual({
      kind: "approval",
      summary: "CustomTool: Run CustomTool",
      observedAt: "2026-12-12T10:02:30.000Z",
    });
    expect(untargetedResult?.summary).not.toContain("DO_NOT_LEAK_ME");
  });

  it("summarises PendingQuestion, strips ANSI, caps to 160 chars, and returns null when empty", () => {
    const question: PendingQuestion = {
      id: "q1",
      kind: "question",
      toolName: "AskUserQuestion",
      questions: [
        {
          id: "item-1",
          header: "Deploy",
          question: "\x1b[36mWhich environment should we deploy to?\x1b[0m\nMore details below",
          options: [{ label: "Staging" }, { label: "Prod" }],
          multi: false,
        },
      ],
      createdAt: "2026-12-12T10:03:00.000Z",
    };
    expect(summarizePendingDecision(question)).toEqual({
      kind: "question",
      summary: "Which environment should we deploy to?",
      observedAt: "2026-12-12T10:03:00.000Z",
    });

    const longQuestion: PendingQuestion = {
      id: "q2",
      kind: "question",
      toolName: "AskUserQuestion",
      questions: [{ id: "item-1", question: "a".repeat(250), options: [], multi: false }],
      createdAt: "2026-12-12T10:04:00.000Z",
    };
    const capped = summarizePendingDecision(longQuestion);
    expect(capped?.summary.length).toBeLessThanOrEqual(OVERVIEW_SUMMARY_MAX_CHARS);
    expect(capped?.summary.endsWith("…")).toBe(true);

    expect(
      summarizePendingDecision({
        id: "empty",
        kind: "question",
        toolName: "   ",
        questions: [],
        createdAt: "2026-12-12T10:04:00.000Z",
      }),
    ).toBeNull();

    expect(
      summarizePendingDecision({
        id: "no-ts",
        kind: "tool",
        toolName: "Bash",
        title: "Run command",
        createdAt: "   ",
      }),
    ).toBeNull();

    expect(
      summarizePendingDecision({
        id: "bad-ts",
        kind: "tool",
        toolName: "Bash",
        title: "Run command",
        createdAt: "not-a-timestamp",
      }),
    ).toBeNull();

    const hugeDetail = summarizePendingDecision({
      id: "huge-detail",
      kind: "tool",
      toolName: "Bash",
      title: "Run",
      detail: { type: "shell", command: "echo ".repeat(2000) },
      createdAt: "2026-12-12T10:05:00.000Z",
    });
    expect(hugeDetail).not.toBeNull();
    expect(hugeDetail!.summary.length).toBeLessThanOrEqual(OVERVIEW_SUMMARY_MAX_CHARS);

    const hugeArgsCmd = summarizePendingDecision({
      id: "huge-args-cmd",
      kind: "tool",
      toolName: "Bash",
      title: "Run",
      args: { command: "x".repeat(10_000) },
      createdAt: "2026-12-12T10:05:00.000Z",
    });
    expect(hugeArgsCmd).not.toBeNull();
    expect(hugeArgsCmd!.summary.length).toBeLessThanOrEqual(OVERVIEW_SUMMARY_MAX_CHARS);
  });
});

describe("TranscriptSummaryCache safety & staleness for lastAssistantExcerpt", () => {
  let dir: string;
  let outsideDir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "overview-summaries-"));
    outsideDir = await mkdtemp(join(tmpdir(), "overview-summaries-outside-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("evicts cached summary when a file becomes hardlinked, symlinked outside roots, unreadable, or deleted", async () => {
    const cache = new TranscriptSummaryCache();
    const roots = [dir];
    const file = join(dir, "s1.jsonl");
    const content = [
      line({ type: "session", timestamp: "2026-12-12T10:00:00.000Z" }),
      line({ type: "message", timestamp: "2026-12-12T10:01:00.000Z", message: { role: "assistant", content: "Initial reply" } }),
    ].join("\n") + "\n";
    await writeFile(file, content);

    const initial = await cache.readWithin(file, roots, 1000);
    expect(initial?.summary.lastAssistantExcerpt).toBe("Initial reply");

    // Hardlink (nlink !== 1) triggers post-open rejection in readOnce and must drop stale cached summary.
    const hardlink = join(dir, "hardlink.jsonl");
    await link(file, hardlink);
    expect(await cache.readWithin(file, roots, 1000)).toBeNull();
    await unlink(hardlink);

    // Re-read succeeds cleanly once back to nlink === 1.
    expect((await cache.readWithin(file, roots, 1000))?.summary.lastAssistantExcerpt).toBe("Initial reply");

    // Unreadable file returns null (never stale).
    if (process.getuid?.() !== 0) {
      await chmod(file, 0o000);
      try {
        expect(await cache.readWithin(file, roots, 1000)).toBeNull();
      } finally {
        await chmod(file, 0o600);
      }
    }

    // Replaced by symlink pointing outside roots returns null (never stale).
    const secret = join(outsideDir, "secret.jsonl");
    await writeFile(secret, content);
    await unlink(file);
    await symlink(secret, file);
    expect(await cache.readWithin(file, roots, 1000)).toBeNull();

    // Missing file returns null.
    await unlink(file);
    expect(await cache.readWithin(file, roots, 1000)).toBeNull();
  });

  it("does not inherit previous session excerpt when sessionRef changes to a new session", async () => {
    const cache = new TranscriptSummaryCache();
    const roots = [dir];
    const s1 = join(dir, "s1.jsonl");
    const s2 = join(dir, "s2.jsonl");
    await writeFile(
      s1,
      line({ type: "message", timestamp: "2026-12-12T10:01:00.000Z", message: { role: "assistant", content: "Old session reply" } }) + "\n",
    );
    await writeFile(
      s2,
      line({ type: "session", timestamp: "2026-12-12T10:05:00.000Z" }) + "\n",
    );

    expect((await cache.readWithin(s1, roots, 1000))?.summary.lastAssistantExcerpt).toBe("Old session reply");
    const second = await cache.readWithin(s2, roots, 1000);
    expect(second?.summary.lastAssistantExcerpt).toBeNull();
    expect(second?.summary.lastAssistantExcerptAt).toBeNull();
  });

  it("never returns the old inode's excerpt when a replaced file fails to read", async () => {
    const cache = new TranscriptSummaryCache();
    const roots = [dir];
    const file = join(dir, "swap.jsonl");
    await writeFile(
      file,
      line({ type: "message", timestamp: "2026-12-12T10:01:00.000Z", message: { role: "assistant", content: "Old inode reply" } }) + "\n",
    );
    expect((await cache.read(file, roots))?.summary.lastAssistantExcerpt).toBe("Old inode reply");

    // Replace with a brand-new inode and simulate a read error on the new inode.
    const replacement = join(dir, "swap-new.tmp");
    await writeFile(
      replacement,
      line({ type: "message", timestamp: "2026-12-12T10:02:00.000Z", message: { role: "assistant", content: "New inode reply" } }) + "\n",
    );
    await rename(replacement, file);

    const windowSpy = vi
      .spyOn(cache as unknown as { window: () => Promise<Buffer> }, "window")
      .mockRejectedValueOnce(new Error("EIO"));
    try {
      expect(await cache.read(file, roots)).toBeNull();
      // Even during failure backoff, the evicted old inode's excerpt must never be returned.
      expect(await cache.read(file, roots)).toBeNull();
    } finally {
      windowSpy.mockRestore();
    }
  });
});

describe("buildOverviewSnapshot integration: pendingDecision, lastReply, remote/unbound isolation, and backward compatibility", () => {
  let dir: string;
  const stops: Array<() => void> = [];
  const sessionsToClose: MuxHarnessSession[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "overview-rpc-summaries-"));
  });

  afterEach(async () => {
    for (const session of sessionsToClose.splice(0)) session.close();
    for (const stop of stops.splice(0)) stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("surfaces pendingDecision for active blocked bound sessions, clears on resolve/withdraw/supersede/status-leave, never reads screen for unbound panes, and suppresses remote/generic/plain rows", async () => {
    const sessionFile = join(dir, "bound-session.jsonl");
    await writeFile(
      sessionFile,
      [
        line({ type: "session", timestamp: "2026-12-12T10:00:00.000Z" }),
        line({
          type: "message",
          timestamp: "2026-12-12T10:01:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Finished editing server/approvals.ts." }] },
        }),
      ].join("\n") + "\n",
    );

    let approvalSnap: ApprovalSnapshot = {
      pending: [
        {
          id: "perm-1",
          kind: "tool",
          toolName: "Bash",
          title: "Allow tool: Bash",
          detail: { type: "shell", command: "npm test" },
          createdAt: "2026-12-12T10:02:00.000Z",
        },
      ],
      outcomes: [],
      cursor: 1,
      lost: false,
    };
    let resolveResult: ResolveResult = {
      type: "resolved",
      outcome: {
        seq: 2,
        id: "perm-1",
        kind: "tool",
        outcome: "approved",
        source: "paseo",
        at: "2026-12-12T10:02:05.000Z",
      },
    };

    const transcriptStore = new FakeTranscript();
    transcriptStore.set([{ id: "u1", kind: "user", text: "Run tests" }]);
    const approvalAdapter: HarnessAdapter = {
      ...makeFakeAdapter(transcriptStore),
      id: "pi",
      label: "Pi",
      nativeKinds: ["pi"],
      sessionRoots: () => [dir],
      resolveSessionFile: (ref) => (ref.kind === "path" ? ref.value : null),
      resolveTranscript: async (ref) =>
        ref ? { path: ref.value, nativeSessionKey: `pi:${ref.value}` } : null,
      foldTranscriptLines,
      snapshotApprovals: vi.fn(async () => approvalSnap),
      resolveApproval: vi.fn(async (_target, _id, _decision: Decision) => resolveResult),
    };

    let boundStatus: AgentInfo["agent_status"] = "blocked";
    const boundAgent = (): AgentInfo =>
      makeAgent({
        terminal_id: "hc:bound",
        pane_id: "hc:p-bound",
        agent: "pi",
        agent_status: boundStatus,
        agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: sessionFile },
      });
    const unboundBlockedAgent = makeAgent({
      terminal_id: "hc:unbound",
      pane_id: "hc:p-unbound",
      agent: "pi",
      agent_status: "blocked",
      agent_session: null,
    });
    const remoteBlockedAgent = makeAgent({
      terminal_id: "hc:remote-box/t-rem",
      pane_id: "hc:remote-box/p-rem",
      agent: "pi",
      agent_status: "blocked",
      // Even with a local-looking path, remote panes MUST never read local transcripts or surface summaries.
      agent_session: { source: "herdr:pi", agent: "pi", kind: "path", value: sessionFile },
    });
    const genericBlockedAgent = makeAgent({
      terminal_id: "hc:generic",
      pane_id: "hc:p-generic",
      agent: "custom-cli",
      agent_status: "idle",
      agent_session: null,
    });

    const onApprovalChange = vi.fn();
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-1", bindingOf(boundAgent(), approvalAdapter), {
      adapter: approvalAdapter,
      listAgents: async () => [boundAgent()],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "hc:p-bound",
          foreground_process_group_id: 4242,
          tty: "/dev/pts/1",
          foreground_processes: [{ pid: 4242, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
      approvalSleep: async (_ms, signal) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
      onApprovalChange,
    });
    sessionsToClose.push(session);
    await session.open(sessionConfig, "replay");
    expect(onApprovalChange).toHaveBeenCalledTimes(1);
    expect(session.approvals.currentPendingDecision()?.id).toBe("perm-1");

    const openSessions = new OpenSessions();
    openSessions.add(session);

    const calledMethods: string[] = [];
    const backendRequest = mockBackendRequest(async (method) => {
      calledMethods.push(method);
      if (method === "workspace.list") {
        return { type: "workspace_list", workspaces: [{ workspace_id: "w1", number: 1, label: "proj", focused: true, agent_status: "blocked" }] };
      }
      if (method === "tab.list") {
        return { type: "tab_list", tabs: [{ tab_id: "tab1", workspace_id: "w1", number: 1, label: "one", focused: true, agent_status: "blocked" }] };
      }
      const allAgents = [boundAgent(), unboundBlockedAgent, remoteBlockedAgent, genericBlockedAgent];
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [
            ...allAgents.map((a) => ({
              pane_id: a.pane_id,
              terminal_id: a.terminal_id,
              workspace_id: "w1",
              tab_id: "tab1",
              focused: false,
              cwd: "/work",
              agent_status: a.agent_status,
              revision: 1,
            })),
            {
              pane_id: "hc:p-plain",
              terminal_id: "hc:plain",
              workspace_id: "w1",
              tab_id: "tab1",
              focused: false,
              cwd: "/work",
              agent_status: "unknown",
              revision: 1,
            },
          ],
        };
      }
      if (method === "agent.list") {
        return { type: "agent_list", agents: allAgents };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:p-plain",
            shell_pid: 100,
            foreground_process_group_id: 100,
            tty: "ttys1",
            foreground_processes: [{ pid: 100, name: "-zsh" }],
          },
        };
      }
      throw new Error(`Unexpected backend method: ${method}`);
    });

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerSocketRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        socketPath: "/tmp/unused.sock",
        readSettings: async () => ({ piEnabled: true }),
        connect: async () => ({ version: "1.0.0" }),
        request: backendRequest,
        harnesses: [approvalAdapter, genericAdapter],
        openSessions,
        sessionRoots: () => [dir],
        companionStatus: async () => ({ state: "current" }),
        paseoUsageGuard: async () => ({ configPath: join(dir, "config.json"), usageEnabled: false, safe: true, warning: null }),
      },
    );
    stops.push(stop);

    const paseo = {
      agents: {
        list: async () => ({
          entries: [makeChatEntry("chat-1", approvalAdapter, boundAgent())],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        }),
      },
    };
    const fetchOverview = async () =>
      muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({ noAutoStart: true }, { paseo }));

    // 1. Active blocked bound session exposes pendingDecision and lastReply; unbound/remote/generic/plain stay null with zero screen reads.
    const first = await fetchOverview();
    const rows1 = first.workspaces[0]!.tabs[0]!.agents;
    const byTerminal = (id: string) => rows1.find((row) => row.terminalId === id)!;

    expect(byTerminal("hc:bound").pendingDecision).toEqual({
      kind: "approval",
      summary: "Bash: npm test",
      observedAt: "2026-12-12T10:02:00.000Z",
    });
    expect(byTerminal("hc:bound").lastReply).toEqual({
      text: "Finished editing server/approvals.ts.",
      at: "2026-12-12T10:01:00.000Z",
    });
    expect(byTerminal("hc:unbound").pendingDecision).toBeNull();
    expect(byTerminal("hc:unbound").lastReply).toBeNull();
    expect(byTerminal("hc:remote-box/t-rem").pendingDecision).toBeNull();
    expect(byTerminal("hc:remote-box/t-rem").lastReply).toBeNull();
    expect(byTerminal("hc:generic").pendingDecision).toBeNull();
    expect(byTerminal("hc:generic").lastReply).toBeNull();
    expect(byTerminal("hc:plain").pendingDecision).toBeNull();
    expect(byTerminal("hc:plain").lastReply).toBeNull();
    expect(calledMethods.some((m) => m.includes("screen") || m.includes("text") || m.includes("capture"))).toBe(false);

    // 2. When status leaves `blocked`, pendingDecision becomes null even before card clears.
    boundStatus = "working";
    const whileWorking = await fetchOverview();
    expect(whileWorking.workspaces[0]!.tabs[0]!.agents.find((r) => r.terminalId === "hc:bound")?.pendingDecision).toBeNull();

    // 3. Back to blocked, then superseded by a fuller card -> only the superseding card is returned.
    boundStatus = "blocked";
    approvalSnap = {
      pending: [
        approvalSnap.pending[0]!,
        {
          id: "perm-2",
          kind: "tool",
          toolName: "Bash",
          title: "Allow tool: Bash",
          detail: { type: "shell", command: "npm run lint" },
          supersedes: "perm-1",
          createdAt: "2026-12-12T10:02:02.000Z",
        },
      ],
      outcomes: [],
      cursor: 2,
      lost: false,
    };
    await session.approvals.initialPoll();
    expect(session.approvals.currentPendingDecision()?.id).toBe("perm-2");
    const supersededOverview = await fetchOverview();
    expect(supersededOverview.workspaces[0]!.tabs[0]!.agents.find((r) => r.terminalId === "hc:bound")?.pendingDecision).toEqual({
      kind: "approval",
      summary: "Bash: npm run lint",
      observedAt: "2026-12-12T10:02:02.000Z",
    });

    // 4. Resolving the card removes it from currentPendingDecision() and overview, and fires onApprovalChange.
    const callsBeforeResolve = onApprovalChange.mock.calls.length;
    resolveResult = {
      type: "resolved",
      outcome: {
        seq: 3,
        id: "perm-2",
        kind: "tool",
        outcome: "approved",
        source: "paseo",
        at: "2026-12-12T10:02:10.000Z",
      },
    };
    await session.approvals.respond("perm-2", { behavior: "allow", selectedActionId: "allow" });
    expect(session.approvals.currentPendingDecision()).toBeNull();
    expect(onApprovalChange.mock.calls.length).toBeGreaterThan(callsBeforeResolve);
    const afterResolve = await fetchOverview();
    expect(afterResolve.workspaces[0]!.tabs[0]!.agents.find((r) => r.terminalId === "hc:bound")?.pendingDecision).toBeNull();

    // 5. Question card shown -> surfaced as kind: "question"; withdrawn -> null; close() fires onApprovalChange.
    approvalSnap = {
      pending: [
        {
          id: "q-1",
          kind: "question",
          toolName: "AskUserQuestion",
          questions: [{ id: "q1", question: "Proceed with migration?", options: [{ label: "Yes" }], multi: false }],
          createdAt: "2026-12-12T10:03:00.000Z",
        },
      ],
      outcomes: [],
      cursor: 3,
      lost: false,
    };
    await session.approvals.initialPoll();
    const withQuestion = await fetchOverview();
    expect(withQuestion.workspaces[0]!.tabs[0]!.agents.find((r) => r.terminalId === "hc:bound")?.pendingDecision).toEqual({
      kind: "question",
      summary: "Proceed with migration?",
      observedAt: "2026-12-12T10:03:00.000Z",
    });

    session.approvals.withdrawAll("test");
    expect(session.approvals.currentPendingDecision()).toBeNull();
    const afterWithdraw = await fetchOverview();
    expect(afterWithdraw.workspaces[0]!.tabs[0]!.agents.find((r) => r.terminalId === "hc:bound")?.pendingDecision).toBeNull();

    const callsBeforeClose = onApprovalChange.mock.calls.length;
    session.approvals.close();
    expect(onApprovalChange.mock.calls.length).toBe(callsBeforeClose + 1);
    // Repeated close is idempotent.
    session.approvals.close();
    expect(onApprovalChange.mock.calls.length).toBe(callsBeforeClose + 1);
  });

  it("parses older daemon payloads omitting pendingDecision and lastReply as null (backward compatibility)", () => {
    const legacyAgent = {
      terminalId: "hc:t1",
      paneId: "hc:p1",
      name: null,
      title: "Old daemon",
      kind: "pi",
      harness: "Pi",
      provider: "mux-pi",
      status: "idle" as const,
      cwd: "/work",
      paseoAgentId: null,
      attachCommand: "",
      attach: null,
      inputReady: null,
      canRestart: false,
    };
    const parsedAgent = overviewAgentSchema.parse(legacyAgent);
    expect(parsedAgent.pendingDecision).toBeNull();
    expect(parsedAgent.lastReply).toBeNull();

    const parsedOverview = muxOverviewOutputSchema.parse({
      piEnabled: true,
      connection: { status: "connected", version: "0.9.0" },
      workspaces: [
        {
          workspaceId: "w1",
          number: 1,
          label: "ws",
          focused: true,
          cwd: "/work",
          status: "idle",
          tabs: [
            {
              tabId: "t1",
              number: 1,
              label: "tab",
              focused: true,
              status: "idle",
              agents: [legacyAgent],
            },
          ],
        },
      ],
      chatError: null,
    });
    expect(parsedOverview.workspaces[0]!.tabs[0]!.agents[0]!.pendingDecision).toBeNull();
    expect(parsedOverview.workspaces[0]!.tabs[0]!.agents[0]!.lastReply).toBeNull();

    // Schema enforces max length bounds.
    expect(() =>
      overviewPendingDecisionSchema.parse({
        kind: "approval",
        summary: "x".repeat(201),
        observedAt: "2026-12-12T10:00:00.000Z",
      }),
    ).toThrow();
    expect(() =>
      overviewLastReplySchema.parse({
        text: "x".repeat(201),
        at: null,
      }),
    ).toThrow();
  });

  it("does not return a card while it is in the resolving state", async () => {
    let releaseResolve!: (value: ResolveResult) => void;
    const resolvePromise = new Promise<ResolveResult>((resolve) => {
      releaseResolve = resolve;
    });
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(new FakeTranscript()),
      snapshotApprovals: vi.fn(async (): Promise<ApprovalSnapshot> => ({
        pending: [
          {
            id: "perm-resolving",
            kind: "tool",
            toolName: "Bash",
            title: "Run",
            detail: { type: "shell", command: "echo hi" },
            createdAt: "2026-12-12T10:00:00.000Z",
          },
        ],
        outcomes: [],
        cursor: 1,
        lost: false,
      })),
      resolveApproval: vi.fn(async () => resolvePromise),
    };
    const agent = makeAgent({
      terminal_id: "hc:r1",
      pane_id: "hc:pr1",
      agent: adapter.id,
      agent_status: "blocked",
      agent_session: { source: "herdr:fake", agent: adapter.id, kind: "id", value: "fake-session-r1" },
    });
    const onApprovalChange = vi.fn();
    const session = new MuxHarnessSession("sess-resolving", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "hc:pr1",
          foreground_process_group_id: 500,
          tty: "/dev/pts/2",
          foreground_processes: [{ pid: 500, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => undefined,
      approvalSleep: async (_ms, signal) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
      onApprovalChange,
    });
    sessionsToClose.push(session);
    await session.open(sessionConfig, "replay");
    expect(session.approvals.currentPendingDecision()?.id).toBe("perm-resolving");

    const respondPromise = session.approvals.respond("perm-resolving", { behavior: "allow", selectedActionId: "allow" });
    // While resolveApproval is in flight, card state is "resolving" and must NOT be surfaced.
    expect(session.approvals.currentPendingDecision()).toBeNull();

    // If refused before write, card reemits and reappears.
    releaseResolve({ type: "rejected", code: "unavailable", message: "try again" });
    await respondPromise;
    expect(session.approvals.currentPendingDecision()?.id).toBe("perm-resolving");
  });

  it("hides uncertain/held approval cards from currentPendingDecision() until reemit after confirmation polls", async () => {
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(new FakeTranscript()),
      snapshotApprovals: vi.fn(async (): Promise<ApprovalSnapshot> => ({
        pending: [
          {
            id: "perm-uncertain",
            kind: "tool",
            toolName: "Bash",
            title: "Run",
            detail: { type: "shell", command: "rm -rf tmp" },
            createdAt: "2026-12-12T10:00:00.000Z",
          },
        ],
        outcomes: [],
        cursor: 1,
        lost: false,
      })),
      resolveApproval: vi.fn(async (): Promise<ResolveResult> => ({
        type: "uncertain",
        message: "delivery uncertain",
      })),
    };
    const agent = makeAgent({
      terminal_id: "hc:u1",
      pane_id: "hc:pu1",
      agent: adapter.id,
      agent_status: "blocked",
      agent_session: { source: "herdr:fake", agent: adapter.id, kind: "id", value: "fake-session-u1" },
    });
    const session = new MuxHarnessSession("sess-uncertain", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: {
          pane_id: "hc:pu1",
          foreground_process_group_id: 501,
          tty: "/dev/pts/3",
          foreground_processes: [{ pid: 501, name: "fake" }],
        },
      })),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => undefined,
      approvalSleep: async (_ms, signal) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    });
    sessionsToClose.push(session);
    await session.open(sessionConfig, "replay");
    expect(session.approvals.currentPendingDecision()?.id).toBe("perm-uncertain");

    // Uncertain response puts the card into held/invisible state -> MUST NOT leak into overview summary.
    await session.approvals.respond("perm-uncertain", { behavior: "allow", selectedActionId: "allow" });
    expect(session.approvals.currentPendingDecision()).toBeNull();

    // First confirmation poll decrements hold (2 -> 1); still hidden.
    await session.approvals.initialPoll();
    expect(session.approvals.currentPendingDecision()).toBeNull();

    // Second confirmation poll decrements hold (1 -> 0) and reemits the card -> visible again.
    await session.approvals.initialPoll();
    expect(session.approvals.currentPendingDecision()?.id).toBe("perm-uncertain");
  });
});
