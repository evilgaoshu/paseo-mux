import type { ProviderEvent, ProviderSessionConfig, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVITY_GROUP_KIND,
  ACTIVITY_GROUP_PLUGIN_ID,
  ACTIVITY_GROUP_VERSION,
  ActivityGroupDataSchema,
  summarizeActivityGroup,
} from "../shared/activity-group.js";
import {
  ACTIVITY_HEAD_STEPS,
  ACTIVITY_TAIL_STEPS,
  MAX_ACTIVITY_STEPS,
  MAX_GROUP_DETAIL_CHARS,
  MAX_STEP_DETAIL_CHARS,
  MAX_STEP_ERROR_CHARS,
  MAX_STEP_LABEL_CHARS,
  MAX_STEP_SUBTITLE_CHARS,
  compactTimelineSnapshot,
} from "../server/compact-timeline.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { PaneBackendClient } from "../server/backend/composite.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { parseAgyEntries } from "../server/harness/agy/transcript.js";
import { mapAgyEntriesToProviderItems } from "../server/harness/agy/to-provider-items.js";
import { mapPiBranchToProviderItems } from "../server/harness/pi/to-provider-items.js";
import { activePiBranch, parsePiTranscript } from "../server/harness/pi/transcript.js";
import type { HarnessAdapter, TranscriptSnapshot } from "../server/harness/types.js";
import { createMuxProvider } from "../server/provider.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { diffTimeline, seedTimeline } from "../server/timeline.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

function makeSnapshot(
  items: ProviderTimelineItem[],
  timestamps: Record<string, string> = {},
  overrides: Partial<TranscriptSnapshot> = {},
): TranscriptSnapshot {
  const chainIds = items.map((item) => item.id);
  return {
    items,
    timestamps,
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: "idle",
    lastTurnEnd: "completed",
    lastTurnEndId: chainIds.at(-1),
    extendsPrevious: (previous) => previous.chainIds.every((id, i) => chainIds[i] === id),
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t-compact",
    pane_id: "hc:p-compact",
    name: "compact-agent",
    agent: "fake",
    agent_status: "idle",
    agent_session: { kind: "id", value: "compact-session-1", source: "hc:test", agent: "fake" },
    workspace_id: "hc:w1",
    tab_id: "hc:tab1",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work/repo",
    revision: 0,
    ...overrides,
  };
}

const sessionConfig: ProviderSessionConfig = {
  cwd: "/work/repo",
  env: { PASEO_AGENT_ID: "agent-compact" },
  mcpServers: {},
  settings: {},
  persist: true,
};

describe("compactTimelineSnapshot", () => {
  it("returns the exact same snapshot reference when there are no foldable items", () => {
    const raw = makeSnapshot([
      { type: "user_message", id: "u1", text: "Hello" },
      { type: "assistant_message", id: "a1", text: "Hi there" },
      {
        type: "tool_call",
        id: "e1",
        callId: "e1",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/work/repo/src/a.ts", oldString: "a", newString: "b" },
      },
    ]);

    const compacted = compactTimelineSnapshot(raw, { cwd: "/work/repo" });
    expect(compacted).toBe(raw);
  });

  it("collapses mixed reasoning, shell, read, search, fetch, plain_text, and unknown items into one valid mux-activity-group", () => {
    const items: ProviderTimelineItem[] = [
      { type: "user_message", id: "u1", text: "Investigate test failure" },
      { type: "reasoning", id: "r1", text: "Let me check the repo status\nand inspect failing tests." },
      {
        type: "tool_call",
        id: "t-shell",
        callId: "t-shell",
        name: "run_command",
        status: "completed",
        error: null,
        metadata: { toolSummary: "Unit test execution" },
        detail: { type: "shell", command: "npm test", output: "2 failed", exitCode: 0 },
      },
      {
        type: "tool_call",
        id: "t-read",
        callId: "t-read",
        name: "read_file",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "/work/repo/src/app.ts", offset: 10, limit: 16, content: "export const x = 1;" },
      },
      {
        type: "tool_call",
        id: "t-search",
        callId: "t-search",
        name: "grep",
        status: "completed",
        error: null,
        detail: { type: "search", query: "compactTimeline", filePaths: ["/work/repo/src/a.ts", "/work/repo/src/b.ts"] },
      },
      {
        type: "tool_call",
        id: "t-fetch",
        callId: "t-fetch",
        name: "web_fetch",
        status: "failed",
        error: "HTTP 502 Bad Gateway",
        detail: { type: "fetch", url: "https://example.com/docs", result: "Upstream error", code: 502 },
      },
      {
        type: "tool_call",
        id: "t-plain",
        callId: "t-plain",
        name: "status_tool",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "Check status", text: "Ready" },
      },
      {
        type: "tool_call",
        id: "t-unknown",
        callId: "t-unknown",
        name: "search_web",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { query: "paseo" }, output: { hits: 3 } },
      },
      { type: "assistant_message", id: "a1", text: "Found the issue." },
    ];

    const timestamps: Record<string, string> = {
      u1: "2026-12-11T10:00:00.000Z",
      r1: "2026-12-11T10:00:01.000Z",
      "t-shell": "2026-12-11T10:00:04.000Z",
      "t-read": "2026-12-11T10:00:07.000Z",
      "t-search": "2026-12-11T10:00:10.000Z",
      "t-fetch": "2026-12-11T10:00:12.000Z",
      "t-plain": "2026-12-11T10:00:14.000Z",
      "t-unknown": "2026-12-11T10:00:16.000Z",
      a1: "2026-12-11T10:00:18.000Z",
    };

    const raw = makeSnapshot(items, timestamps, { model: "claude-opus-4-6", thinkingLevel: "high" });
    const compacted = compactTimelineSnapshot(raw, { cwd: "/work/repo" });

    expect(compacted.items).toHaveLength(3);
    expect(compacted.items[0]).toBe(items[0]);
    expect(compacted.items[2]).toBe(items[8]);
    expect(compacted.model).toBe("claude-opus-4-6");
    expect(compacted.thinkingLevel).toBe("high");
    expect(compacted.extendsPrevious(raw)).toBe(true);

    const groupItem = compacted.items[1];
    expect(groupItem).toMatchObject({
      type: "plugin",
      id: "r1:mux-activity",
      pluginId: ACTIVITY_GROUP_PLUGIN_ID,
      kind: ACTIVITY_GROUP_KIND,
      version: ACTIVITY_GROUP_VERSION,
    });
    expect(compacted.timestamps["r1:mux-activity"]).toBe("2026-12-11T10:00:01.000Z");

    if (groupItem.type !== "plugin") throw new Error("expected plugin item");
    const parsed = ActivityGroupDataSchema.parse(groupItem.data);
    expect(parsed.status).toBe("failed");
    expect(parsed.counts).toEqual({
      thinking: 1,
      command: 1,
      read: 1,
      search: 1,
      fetch: 1,
      tool: 2,
      failed: 1,
    });
    expect(parsed.durationMs).toBe(15_000);
    expect(parsed.latestLabel).toBe("search_web");
    expect(parsed.omittedSteps).toBeUndefined();
    expect(parsed.steps).toHaveLength(7);

    expect(parsed.steps[0]).toMatchObject({
      id: "r1",
      kind: "thinking",
      status: "completed",
      label: "Let me check the repo status",
      detail: "Let me check the repo status\nand inspect failing tests.",
    });
    expect(parsed.steps[1]).toMatchObject({
      id: "t-shell",
      kind: "command",
      status: "completed",
      label: "Unit test execution",
      subtitle: "npm test",
      detail: "2 failed",
      exitCode: 0,
    });
    expect(parsed.steps[2]).toMatchObject({
      id: "t-read",
      kind: "read",
      status: "completed",
      label: "src/app.ts",
      subtitle: "L10-L25",
      detail: "export const x = 1;",
    });
    expect(parsed.steps[3]).toMatchObject({
      id: "t-search",
      kind: "search",
      label: "compactTimeline",
      detail: "src/a.ts\nsrc/b.ts",
    });
    expect(parsed.steps[4]).toMatchObject({
      id: "t-fetch",
      kind: "fetch",
      status: "failed",
      label: "https://example.com/docs",
      error: "HTTP 502 Bad Gateway",
      detail: "Upstream error",
    });
    expect(parsed.steps[5]).toMatchObject({
      id: "t-plain",
      kind: "tool",
      label: "Check status",
      detail: "Ready",
    });
    expect(parsed.steps[6]).toMatchObject({
      id: "t-unknown",
      kind: "tool",
      label: "search_web",
      subtitle: "query: paseo",
      detail: '{"hits":3}',
    });
  });

  it("preserves native items and splits activity groups around every group-breaking item type", () => {
    const shell = (id: string): ProviderTimelineItem => ({
      type: "tool_call",
      id,
      callId: id,
      name: "bash",
      status: "completed",
      error: null,
      detail: { type: "shell", command: `echo ${id}` },
    });

    const nativeItems: ProviderTimelineItem[] = [
      { type: "user_message", id: "n-user", text: "prompt" },
      { type: "assistant_message", id: "n-assistant", text: "reply" },
      { type: "todo", id: "n-todo", items: [{ text: "step", completed: false }] },
      { type: "error", id: "n-error", message: "boom" },
      { type: "notification", id: "n-notif", level: "info", message: "note" },
      { type: "compaction", id: "n-compact", status: "completed" },
      { type: "plugin", id: "n-plugin", pluginId: "other", kind: "card", version: 1, data: { ok: true } },
      {
        type: "tool_call",
        id: "n-edit",
        callId: "n-edit",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/work/repo/a.ts", oldString: "1", newString: "2" },
      },
      {
        type: "tool_call",
        id: "n-write",
        callId: "n-write",
        name: "write_file",
        status: "completed",
        error: null,
        detail: { type: "write", filePath: "/work/repo/b.ts", content: "hello" },
      },
      {
        type: "tool_call",
        id: "n-plan",
        callId: "n-plan",
        name: "plan",
        status: "completed",
        error: null,
        detail: { type: "plan", text: "1. Do X" },
      },
      {
        type: "tool_call",
        id: "n-sub",
        callId: "n-sub",
        name: "sub_agent",
        status: "completed",
        error: null,
        detail: { type: "sub_agent", description: "worker", log: "ok" },
      },
      {
        type: "tool_call",
        id: "n-wt",
        callId: "n-wt",
        name: "worktree",
        status: "completed",
        error: null,
        detail: { type: "worktree_setup", worktreePath: "/tmp/wt", branchName: "feat", log: "ok", commands: [] },
      },
    ];

    const interleaved: ProviderTimelineItem[] = [];
    for (let i = 0; i < nativeItems.length; i++) {
      interleaved.push(shell(`s-${i}`), nativeItems[i]);
    }
    interleaved.push(shell("s-end"));

    const compacted = compactTimelineSnapshot(makeSnapshot(interleaved));
    expect(compacted.items).toHaveLength(nativeItems.length * 2 + 1);

    for (let i = 0; i < nativeItems.length; i++) {
      expect(compacted.items[i * 2]).toMatchObject({
        type: "plugin",
        id: `s-${i}:mux-activity`,
        kind: ACTIVITY_GROUP_KIND,
      });
      // Exact object reference preserved for native items.
      expect(compacted.items[i * 2 + 1]).toBe(nativeItems[i]);
    }
    expect(compacted.items.at(-1)).toMatchObject({
      type: "plugin",
      id: "s-end:mux-activity",
      kind: ACTIVITY_GROUP_KIND,
    });
  });

  it("handles cwd stripping edge cases, shell truncation/multiline subtitles, and thinking-only running state", () => {
    const longCommand = `npm run build -- --flag=${"x".repeat(200)}`;
    const snap = makeSnapshot(
      [
        {
          type: "tool_call",
          id: "r-inside",
          callId: "r-inside",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/work/repo/plugin/server/a.ts", offset: 5 },
        },
        {
          type: "tool_call",
          id: "r-sibling",
          callId: "r-sibling",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/work/repo-other/a.ts", limit: 20 },
        },
        {
          type: "tool_call",
          id: "sh-long",
          callId: "sh-long",
          name: "bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: longCommand },
        },
      ],
      {},
    );

    const compacted = compactTimelineSnapshot(snap, { cwd: "/work/repo/" });
    const group = compacted.items[0];
    if (group.type !== "plugin") throw new Error("expected plugin");
    const data = ActivityGroupDataSchema.parse(group.data);
    expect(data.steps[0]).toMatchObject({ label: "plugin/server/a.ts", subtitle: "L5+" });
    expect(data.steps[1]).toMatchObject({ label: "/work/repo-other/a.ts", subtitle: "L1-L20" });
    expect(data.steps[2].label.length).toBeLessThanOrEqual(MAX_STEP_LABEL_CHARS);
    expect(data.steps[2].subtitle).toBe(longCommand);

    // Thinking-only snapshot while turnState === "working" produces a running "Thinking" group.
    const workingThinking = compactTimelineSnapshot(
      makeSnapshot([{ type: "reasoning", id: "r-live", text: "Planning edits..." }], {}, { turnState: "working" }),
    );
    const liveGroup = workingThinking.items[0];
    if (liveGroup.type !== "plugin") throw new Error("expected plugin");
    const liveData = ActivityGroupDataSchema.parse(liveGroup.data);
    expect(liveData.status).toBe("running");
    expect(liveData.latestLabel).toBe("Planning edits...");
    expect(summarizeActivityGroup(liveData)).toEqual({ primary: "Thinking", secondary: "Planning edits..." });
  });

  it("attaches agy run_command toolSummary metadata across PLANNER_RESPONSE, GENERIC, and BACKGROUND_TASK_RESULT", () => {
    const lines = [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-11T10:00:00.000Z", content: "Run tests" }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-11T10:00:01.000Z",
        tool_calls: [
          { tool_call_id: "c1", name: "run_command", args: { CommandLine: "npm test", toolSummary: "Unit test execution" } },
          { tool_call_id: "c2", name: "run_command", args: { CommandLine: "npm run build", toolSummary: "Background package build" } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        tool_call_id: "c1",
        status: "DONE",
        created_at: "2026-12-11T10:00:05.000Z",
        content: "all tests passed",
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        tool_call_id: "c2",
        status: "RUNNING",
        created_at: "2026-12-11T10:00:06.000Z",
        content: "Tool is running as a background task with task id: bg-42",
      }),
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-11T10:00:12.000Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T10:00:12Z sender=bg-42 priority=MESSAGE_PRIORITY_HIGH content=Task id "bg-42" finished with result:\nDuration: 6s\nCommand exited with code 0.\n\nCommand output:\nbuild complete\n</SYSTEM_MESSAGE>`,
      }),
    ];

    // Check PLANNER_RESPONSE running state first.
    const initialEntries = parseAgyEntries(lines.slice(0, 2));
    const initialMapped = mapAgyEntriesToProviderItems(initialEntries, "agy:s1");
    expect(initialMapped.items[1]).toMatchObject({
      type: "tool_call",
      status: "running",
      metadata: { toolSummary: "Unit test execution" },
    });

    // Check GENERIC completed + BACKGROUND_TASK_RESULT completed.
    const fullEntries = parseAgyEntries(lines);
    const fullMapped = mapAgyEntriesToProviderItems(fullEntries, "agy:s1");
    expect(fullMapped.items[1]).toMatchObject({
      type: "tool_call",
      status: "completed",
      metadata: { toolSummary: "Unit test execution" },
    });
    expect(fullMapped.items[2]).toMatchObject({
      type: "tool_call",
      status: "completed",
      metadata: { toolSummary: "Background package build" },
    });

    const compacted = compactTimelineSnapshot(makeSnapshot(fullMapped.items, fullMapped.timestamps));
    expect(compacted.items).toHaveLength(2);
    const group = compacted.items[1];
    if (group.type !== "plugin") throw new Error("expected plugin");
    const parsed = ActivityGroupDataSchema.parse(group.data);
    expect(parsed.steps[0]).toMatchObject({ kind: "command", label: "Unit test execution", subtitle: "npm test" });
    expect(parsed.steps[1]).toMatchObject({ kind: "command", label: "Background package build", subtitle: "npm run build" });
  });

  it("updates the active group in-place via seedTimeline + diffTimeline without orphans or re-emitting finished groups", () => {
    const u1: ProviderTimelineItem = { type: "user_message", id: "u1", text: "Fix bug" };
    const r1: ProviderTimelineItem = { type: "reasoning", id: "r1", text: "Checking logs" };
    const s1Running: ProviderTimelineItem = {
      type: "tool_call",
      id: "c1",
      callId: "c1",
      name: "bash",
      status: "running",
      error: null,
      detail: { type: "shell", command: "npm test" },
    };
    const s1Done: ProviderTimelineItem = {
      type: "tool_call",
      id: "c1",
      callId: "c1",
      name: "bash",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "npm test", output: "ok", exitCode: 0 },
    };
    const rd1: ProviderTimelineItem = {
      type: "tool_call",
      id: "rd1",
      callId: "rd1",
      name: "read_file",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/work/repo/a.ts" },
    };
    const a1: ProviderTimelineItem = { type: "assistant_message", id: "a1", text: "Fixed" };
    const u2: ProviderTimelineItem = { type: "user_message", id: "u2", text: "Next task" };
    const s2Running: ProviderTimelineItem = {
      type: "tool_call",
      id: "c2",
      callId: "c2",
      name: "bash",
      status: "running",
      error: null,
      detail: { type: "shell", command: "npm run lint" },
    };

    const snap1 = compactTimelineSnapshot(
      makeSnapshot([u1, r1], { u1: "2026-12-11T10:00:00.000Z", r1: "2026-12-11T10:00:01.000Z" }, { turnState: "working" }),
      { cwd: "/work/repo" },
    );
    const seeded = seedTimeline(snap1);
    const state = seeded.state;
    expect(seeded.rows.map((r) => r.item.id)).toEqual(["u1", "r1:mux-activity"]);

    // Step 2: append running shell command -> updates r1:mux-activity in place (1 row emitted).
    const snap2 = compactTimelineSnapshot(
      makeSnapshot(
        [u1, r1, s1Running],
        { u1: "2026-12-11T10:00:00.000Z", r1: "2026-12-11T10:00:01.000Z", c1: "2026-12-11T10:00:03.000Z" },
        { turnState: "working" },
      ),
      { cwd: "/work/repo" },
    );
    const rows2 = diffTimeline(snap2, state, {}, { onEntry: (id, entry) => state.set(id, entry) });
    expect(rows2.map((r) => r.item.id)).toEqual(["r1:mux-activity"]);
    expect(ActivityGroupDataSchema.parse((rows2[0].item as Extract<ProviderTimelineItem, { type: "plugin" }>).data).counts)
      .toMatchObject({ thinking: 1, command: 1 });

    // Step 3: shell completes + read arrives -> still updates r1:mux-activity in place.
    const snap3 = compactTimelineSnapshot(
      makeSnapshot(
        [u1, r1, s1Done, rd1],
        {
          u1: "2026-12-11T10:00:00.000Z",
          r1: "2026-12-11T10:00:01.000Z",
          c1: "2026-12-11T10:00:03.000Z",
          rd1: "2026-12-11T10:00:05.000Z",
        },
        { turnState: "idle" },
      ),
      { cwd: "/work/repo" },
    );
    const rows3 = diffTimeline(snap3, state, {}, { onEntry: (id, entry) => state.set(id, entry) });
    expect(rows3.map((r) => r.item.id)).toEqual(["r1:mux-activity"]);

    // Step 4: assistant reply + turn 2 activity -> completed r1:mux-activity is NOT re-emitted!
    const snap4 = compactTimelineSnapshot(
      makeSnapshot(
        [u1, r1, s1Done, rd1, a1, u2, s2Running],
        {
          u1: "2026-12-11T10:00:00.000Z",
          r1: "2026-12-11T10:00:01.000Z",
          c1: "2026-12-11T10:00:03.000Z",
          rd1: "2026-12-11T10:00:05.000Z",
          a1: "2026-12-11T10:00:06.000Z",
          u2: "2026-12-11T10:00:10.000Z",
          c2: "2026-12-11T10:00:11.000Z",
        },
        { turnState: "working" },
      ),
      { cwd: "/work/repo" },
    );
    const rows4 = diffTimeline(snap4, state, {}, { onEntry: (id, entry) => state.set(id, entry) });
    expect(rows4.map((r) => r.item.id)).toEqual(["a1", "u2", "c2:mux-activity"]);
  });

  it("enforces MAX_ACTIVITY_STEPS while keeping exact counts, and applies total detail budget prioritizing failed and recent steps", () => {
    // 1) Step cap (100 steps -> first 5 + latest 75, omittedSteps = 20, counts reflect all 100 including omitted failure).
    const hundredItems: ProviderTimelineItem[] = [];
    for (let i = 0; i < 100; i++) {
      const failedInOmittedMiddle = i === 10;
      const base = {
        type: "tool_call" as const,
        id: `cmd-${i}`,
        callId: `cmd-${i}`,
        name: "bash",
        detail: {
          type: "shell" as const,
          command: `cmd-${i} ${"a".repeat(350)}`,
          output: `out-${i} ${"b".repeat(2_000)}`,
        },
      };
      hundredItems.push(
        failedInOmittedMiddle
          ? { ...base, status: "failed", error: "E".repeat(MAX_STEP_ERROR_CHARS + 100) }
          : { ...base, status: "completed", error: null },
      );
    }

    const capped = compactTimelineSnapshot(makeSnapshot(hundredItems));
    const cappedItem = capped.items[0];
    if (cappedItem.type !== "plugin") throw new Error("expected plugin");
    const cappedData = ActivityGroupDataSchema.parse(cappedItem.data);

    expect(cappedData.steps).toHaveLength(MAX_ACTIVITY_STEPS);
    expect(cappedData.omittedSteps).toBe(20);
    expect(cappedData.counts.command).toBe(100);
    expect(cappedData.counts.failed).toBe(1);
    expect(cappedData.status).toBe("failed");
    expect(cappedData.steps.slice(0, ACTIVITY_HEAD_STEPS).map((s) => s.id)).toEqual([
      "cmd-0", "cmd-1", "cmd-2", "cmd-3", "cmd-4",
    ]);
    expect(cappedData.steps.slice(ACTIVITY_HEAD_STEPS).map((s) => s.id)).toEqual(
      Array.from({ length: ACTIVITY_TAIL_STEPS }, (_, idx) => `cmd-${100 - ACTIVITY_TAIL_STEPS + idx}`),
    );
    for (const step of cappedData.steps) {
      expect(step.label.length).toBeLessThanOrEqual(MAX_STEP_LABEL_CHARS);
      if (step.subtitle) expect(step.subtitle.length).toBeLessThanOrEqual(MAX_STEP_SUBTITLE_CHARS);
      if (step.detail) expect(step.detail.length).toBeLessThanOrEqual(MAX_STEP_DETAIL_CHARS);
      if (step.error) expect(step.error.length).toBeLessThanOrEqual(MAX_STEP_ERROR_CHARS);
    }

    // 2) Detail budget: 25 steps * 1500 chars = 37,500 > 24,000, with step 1 failed.
    const detailItems: ProviderTimelineItem[] = [];
    for (let i = 0; i < 25; i++) {
      const isFailed = i === 1;
      const base = {
        type: "tool_call" as const,
        id: `d-${i}`,
        callId: `d-${i}`,
        name: "bash",
        detail: {
          type: "shell" as const,
          command: `step-${i}`,
          output: `D${i}:` + "z".repeat(2_000),
        },
      };
      detailItems.push(
        isFailed
          ? { ...base, status: "failed", error: "X".repeat(700) }
          : { ...base, status: "completed", error: null },
      );
    }

    const budgeted = compactTimelineSnapshot(makeSnapshot(detailItems));
    const budgetItem = budgeted.items[0];
    if (budgetItem.type !== "plugin") throw new Error("expected plugin");
    const budgetData = ActivityGroupDataSchema.parse(budgetItem.data);

    const totalDetailChars = budgetData.steps.reduce((sum, step) => sum + (step.detail?.length ?? 0), 0);
    expect(totalDetailChars).toBeLessThanOrEqual(MAX_GROUP_DETAIL_CHARS);
    // Early failed step keeps its detail and bounded error.
    expect(budgetData.steps[1].detail).toBeDefined();
    expect(budgetData.steps[1].error?.length).toBe(MAX_STEP_ERROR_CHARS);
    // Most recent steps keep their details; oldest non-failed step drops detail first.
    expect(budgetData.steps[24].detail).toBeDefined();
    expect(budgetData.steps[0].detail).toBeUndefined();
  });
});

describe("MuxHarnessSession and provider compact timeline gating", () => {
  const openSessions: MuxHarnessSession[] = [];

  afterEach(() => {
    for (const session of openSessions.splice(0)) session.close();
  });

  function makeLiveRig(options: {
    negotiatedCapabilities?: readonly string[];
    compactTimeline?: boolean;
  }) {
    const agent = makeAgent();
    let currentSnapshot = makeSnapshot(
      [
        { type: "user_message", id: "u1", text: "Check repo" },
        { type: "reasoning", id: "r1", text: "Looking around" },
        {
          type: "tool_call",
          id: "c1",
          callId: "c1",
          name: "bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "git status", output: "clean", exitCode: 0 },
        },
      ],
      { u1: "2026-12-11T10:00:00.000Z", r1: "2026-12-11T10:00:01.000Z", c1: "2026-12-11T10:00:03.000Z" },
    );

    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      resolveTranscript: async () => ({ path: "/tmp/fake-compact.jsonl", nativeSessionKey: "compact-session-1" }),
      openTranscript: () => ({
        snapshot: async () => currentSnapshot,
        subscribe: () => () => {},
        close: () => {},
      }),
    };

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("sess-compact", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return { type: "agent_prompted", agent };
      }),
      subscribe: async () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      emit: (event) => events.push(event),
      ...(options.negotiatedCapabilities !== undefined ? { negotiatedCapabilities: options.negotiatedCapabilities } : {}),
      ...(options.compactTimeline !== undefined ? { compactTimeline: options.compactTimeline } : {}),
    });
    openSessions.push(session);

    return {
      session,
      events,
      setSnapshot(next: TranscriptSnapshot) {
        currentSnapshot = next;
      },
    };
  }

  it("emits compacted activity groups on open and live reconcile while keeping session.state.snapshot raw", async () => {
    const rig = makeLiveRig({ negotiatedCapabilities: capabilitiesFor(makeFakeAdapter()) });
    await rig.session.open(sessionConfig, "replay");

    const initialTimeline = rig.events
      .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
      .map((e) => e.item);
    expect(initialTimeline.map((item) => item.type)).toEqual(["user_message", "plugin"]);
    expect(initialTimeline[1]).toMatchObject({ id: "r1:mux-activity", kind: ACTIVITY_GROUP_KIND });
    // Raw snapshot is preserved untouched on session.state.snapshot.
    expect(rig.session.state.snapshot?.items.map((item) => item.type)).toEqual(["user_message", "reasoning", "tool_call"]);

    // Append another read tool call live -> updates r1:mux-activity in-place.
    rig.events.length = 0;
    rig.setSnapshot(
      makeSnapshot(
        [
          ...rig.session.state.snapshot!.items,
          {
            type: "tool_call",
            id: "rd1",
            callId: "rd1",
            name: "read_file",
            status: "completed",
            error: null,
            detail: { type: "read", filePath: "/work/repo/README.md" },
          },
        ],
        {
          ...rig.session.state.snapshot!.timestamps,
          rd1: "2026-12-11T10:00:05.000Z",
        },
      ),
    );
    await rig.session.live.reconcile();

    const liveItems = rig.events
      .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
      .map((e) => e.item);
    expect(liveItems).toHaveLength(1);
    expect(liveItems[0]).toMatchObject({ type: "plugin", id: "r1:mux-activity" });
    const parsed = ActivityGroupDataSchema.parse((liveItems[0] as Extract<ProviderTimelineItem, { type: "plugin" }>).data);
    expect(parsed.counts).toMatchObject({ thinking: 1, command: 1, read: 1 });
    expect(parsed.steps[2].label).toBe("README.md");
  });

  it("emits raw items unchanged when timeline.plugin is NOT negotiated", async () => {
    const rig = makeLiveRig({
      negotiatedCapabilities: ["prompt.message", "session.persistence"],
      compactTimeline: true,
    });
    await rig.session.open(sessionConfig, "replay");

    const timeline = rig.events
      .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
      .map((e) => e.item);
    expect(timeline.map((item) => item.type)).toEqual(["user_message", "reasoning", "tool_call"]);
  });

  it("emits raw items unchanged when compactTimeline is false even with timeline.plugin negotiated", async () => {
    const rig = makeLiveRig({
      negotiatedCapabilities: capabilitiesFor(makeFakeAdapter()),
      compactTimeline: false,
    });
    await rig.session.open(sessionConfig, "replay");

    const timeline = rig.events
      .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
      .map((e) => e.item);
    expect(timeline.map((item) => item.type)).toEqual(["user_message", "reasoning", "tool_call"]);
  });

  it("wires isCompactTimelineEnabled and capability negotiation through createMuxProvider", async () => {
    const agent = makeAgent();
    const snapshot = makeSnapshot([
      { type: "user_message", id: "u1", text: "Hi" },
      { type: "reasoning", id: "r1", text: "Thinking" },
    ]);
    const base = makeFakeAdapter();
    const adapter: HarnessAdapter = {
      ...base,
      resolveTranscript: async () => ({ path: "/tmp/provider-compact.jsonl", nativeSessionKey: "compact-session-1" }),
      openTranscript: () => ({
        snapshot: async () => snapshot,
        subscribe: () => () => {},
        close: () => {},
      }),
    };

    const mockClient: PaneBackendClient = {
      ping: async () => ({ type: "pong", version: "0.1.0", protocol: 1 }),
      integrationList: async () => ({ type: "integration_list", integrations: [] }),
      request: mockBackendRequest(async (method) => {
        if (method === "agent.list") return { type: "agents", agents: [agent] };
        if (method === "pane.list") return { type: "panes", panes: [] };
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: () => ({ async *[Symbol.asyncIterator]() {}, close() {} }),
      dispose: () => {},
    };

    const runOpen = async (opts: { compact: boolean; hostCapabilities: string[] }) => {
      const provider = createMuxProvider(adapter, async () => "test-compact-scope", {
        createClient: async () => mockClient,
        isCompactTimelineEnabled: async () => opts.compact,
      });
      const connection = await provider.connect({ versions: [1], capabilities: opts.hostCapabilities });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send({
          type: "session.open",
          requestId: "req-1",
          sessionId: "s-provider",
          config: sessionConfig,
          persistence: persistenceOf(bindingOf(agent, adapter)),
          history: "replay",
        });
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("timed out waiting for session.ready")), 2000);
          const check = () => {
            if (events.some((e) => e.type === "session.ready")) {
              clearTimeout(timeout);
              resolve();
            } else {
              setTimeout(check, 5);
            }
          };
          check();
        });
        return {
          negotiated: connection.capabilities,
          items: events
            .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
            .map((e) => e.item),
        };
      } finally {
        await connection.close();
      }
    };

    const compactedRun = await runOpen({
      compact: true,
      hostCapabilities: ["prompt.message", "session.persistence", "timeline.plugin"],
    });
    expect(compactedRun.negotiated).toContain("timeline.plugin");
    expect(compactedRun.items.map((item) => item.type)).toEqual(["user_message", "plugin"]);

    const disabledSettingRun = await runOpen({
      compact: false,
      hostCapabilities: ["prompt.message", "session.persistence", "timeline.plugin"],
    });
    expect(disabledSettingRun.items.map((item) => item.type)).toEqual(["user_message", "reasoning"]);

    const noCapRun = await runOpen({
      compact: true,
      hostCapabilities: ["prompt.message", "session.persistence"],
    });
    expect(noCapRun.negotiated).not.toContain("timeline.plugin");
    expect(noCapRun.items.map((item) => item.type)).toEqual(["user_message", "reasoning"]);
  });

  it("handles cwd edge cases, non-integer/NaN numbers, whitespace/circular errors, and live reasoning -> edit -> shell splitting", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const snapshot = makeSnapshot(
      [
        {
          type: "tool_call",
          id: "read-root",
          callId: "read-root",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/work/app/" },
        },
        {
          type: "tool_call",
          id: "read-double",
          callId: "read-double",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/work/app//src/a.ts" },
        },
        {
          type: "tool_call",
          id: "read-sibling",
          callId: "read-sibling",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/work/app2/src/b.ts" },
        },
        {
          type: "tool_call",
          id: "read-win",
          callId: "read-win",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "C:\\repo\\src\\win.ts" },
        },
        {
          type: "tool_call",
          id: "shell-bad-exit",
          callId: "shell-bad-exit",
          name: "run_command",
          status: "failed",
          error: { message: "   ", code: 500 },
          detail: { type: "shell", command: "false", exitCode: Number.NaN },
        },
        {
          type: "tool_call",
          id: "fetch-nan",
          callId: "fetch-nan",
          name: "fetch",
          status: "failed",
          error: circular as unknown as ProviderTimelineItem extends never ? never : never,
          detail: { type: "fetch", url: "https://example.com", code: Number.NaN },
        },
      ],
      {
        "read-root": "not-a-date",
        "read-double": "2026-12-11T10:00:10.000Z",
        "fetch-nan": "2026-12-11T10:00:05.000Z",
      },
    );

    const compacted = compactTimelineSnapshot(snapshot, { cwd: "/work/app" });
    expect(compacted.items).toHaveLength(1);
    const group = compacted.items[0];
    if (group.type !== "plugin") throw new Error("expected plugin");
    const data = ActivityGroupDataSchema.parse(group.data);
    expect(data.steps[0].label).toBe(".");
    expect(data.steps[1].label).toBe("src/a.ts");
    expect(data.steps[2].label).toBe("/work/app2/src/b.ts");
    expect(data.steps[4].exitCode).toBeUndefined();
    expect(data.steps[4].error).toBe('{"message":"   ","code":500}');
    expect(data.steps[5].subtitle).toBeUndefined();
    expect(data.steps[5].error).toBeUndefined();
    expect(data.durationMs).toBe(5_000);

    // Windows cwd stripping
    const winCompacted = compactTimelineSnapshot(
      makeSnapshot([snapshot.items[3]]),
      { cwd: "C:\\repo\\" },
    );
    const winGroup = winCompacted.items[0];
    if (winGroup.type !== "plugin") throw new Error("expected plugin");
    expect(ActivityGroupDataSchema.parse(winGroup.data).steps[0].label).toBe("src\\win.ts");

    // Live reasoning -> edit -> shell splitting keeps distinct stable group ids
    const r1: ProviderTimelineItem = { type: "reasoning", id: "r1", text: "Plan change" };
    const e1: ProviderTimelineItem = {
      type: "tool_call",
      id: "e1",
      callId: "e1",
      name: "edit_file",
      status: "completed",
      error: null,
      detail: { type: "edit", filePath: "/work/app/a.ts", oldString: "a", newString: "b" },
    };
    const s1: ProviderTimelineItem = {
      type: "tool_call",
      id: "s1",
      callId: "s1",
      name: "run_command",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "npm test" },
    };

    const seeded = seedTimeline(compactTimelineSnapshot(makeSnapshot([r1])));
    expect(seeded.rows.map((r) => r.item.id)).toEqual(["r1:mux-activity"]);
    const nextRows = diffTimeline(compactTimelineSnapshot(makeSnapshot([r1, e1, s1])), seeded.state);
    expect(nextRows.map((r) => ({ id: r.item.id, type: r.item.type }))).toEqual([
      { id: "e1", type: "tool_call" },
      { id: "s1:mux-activity", type: "plugin" },
    ]);
  });

  it("folds agy/Pi search and fetch tool calls cleanly in compact-on mode and preserves raw details in compact-off mode", async () => {
    // 1. Real agy search_web + Pi grep/find mapped items fold cleanly into search steps.
    const agyEntries = parseAgyEntries([
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-19T07:09:32Z",
        tool_calls: [{ name: "search_web", args: { query: "RFC 2606", domain: "ietf.org" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-19T07:09:35Z",
        content: [
          "Created At: 2026-12-19T15:09:32+08:00",
          "Completed At: 2026-12-19T15:09:35+08:00",
          'The search for "RFC 2606" returned the following summary:',
          "Reserved example domains.",
          "",
          "Sources:",
          "[1] [ietf.org](https://ietf.org/rfc/rfc2606.txt)",
        ].join("\n"),
      }),
    ]);
    const agyMapped = mapAgyEntriesToProviderItems(agyEntries, "agy:compact");

    const piTranscript = parsePiTranscript([
      JSON.stringify({ type: "session", version: 3, id: "pi-c", timestamp: "2026-12-19T07:09:30.000Z", cwd: "/work/repo" }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-12-19T07:09:36.000Z",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "p-grep", name: "grep", arguments: { pattern: "needle" } },
            { type: "toolCall", id: "p-find", name: "find", arguments: { pattern: "*.ts" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "2026-12-19T07:09:37.000Z",
        message: {
          role: "toolResult",
          toolCallId: "p-grep",
          toolName: "grep",
          content: [{ type: "text", text: "src/a.ts:1: needle" }],
          isError: false,
          durationMs: 25,
        },
      }),
      JSON.stringify({
        type: "message",
        id: "r2",
        parentId: "r1",
        timestamp: "2026-12-19T07:09:38.000Z",
        message: {
          role: "toolResult",
          toolCallId: "p-find",
          toolName: "find",
          content: [{ type: "text", text: "/work/repo/src/a.ts\n/work/repo/src/b.ts" }],
          isError: false,
          durationMs: 12,
        },
      }),
    ])!;
    const piMapped = mapPiBranchToProviderItems(activePiBranch(piTranscript.entries)!, "pi:compact");

    const searchAndFetchItems: ProviderTimelineItem[] = [
      ...agyMapped.items,
      ...piMapped.items,
      // webResults-only search (no content) + numMatches/numFiles subtitle formatting
      {
        type: "tool_call",
        id: "s-web-only",
        callId: "s-web-only",
        name: "web_search",
        status: "completed",
        error: null,
        detail: {
          type: "search",
          toolName: "web_search",
          query: "paseo docs",
          webResults: [{ title: "Paseo", url: "https://paseo.example/docs" }],
          numMatches: 1,
          numFiles: 1,
        },
      },
      // fetch with prompt + result
      {
        type: "tool_call",
        id: "f-prompt",
        callId: "f-prompt",
        name: "WebFetch",
        status: "completed",
        error: null,
        detail: {
          type: "fetch",
          url: "https://example.com",
          prompt: "Summarize page",
          result: "Example Domain summary.",
          code: 200,
          codeText: "OK",
        },
      },
      // fetch with code + codeText (no prompt)
      {
        type: "tool_call",
        id: "f-code-text",
        callId: "f-code-text",
        name: "WebFetch",
        status: "completed",
        error: null,
        detail: {
          type: "fetch",
          url: "https://example.com/ok",
          code: 200,
          codeText: "OK",
          result: "Body text",
        },
      },
      // fetch with code only
      {
        type: "tool_call",
        id: "f-code-only",
        callId: "f-code-only",
        name: "WebFetch",
        status: "failed",
        error: "Not Found",
        detail: {
          type: "fetch",
          url: "https://example.com/missing",
          code: 404,
        },
      },
    ];

    const rawSnap = makeSnapshot(searchAndFetchItems, {
      ...agyMapped.timestamps,
      ...piMapped.timestamps,
    });
    const compacted = compactTimelineSnapshot(rawSnap, { cwd: "/work/repo" });
    expect(compacted.items).toHaveLength(1);
    const group = compacted.items[0];
    if (group.type !== "plugin") throw new Error("expected plugin");
    const parsed = ActivityGroupDataSchema.parse(group.data);

    expect(parsed.counts).toEqual({
      thinking: 0,
      command: 0,
      read: 0,
      search: 4,
      fetch: 3,
      tool: 0,
      failed: 1,
    });
    expect(parsed.status).toBe("failed");
    expect(summarizeActivityGroup(parsed)).toMatchObject({
      primary: "4 searches, 3 fetches · 4s",
      failedText: "1 failed",
    });

    expect(parsed.steps[0]).toMatchObject({
      kind: "search",
      label: "RFC 2606",
      detail: "Reserved example domains.",
    });
    expect(parsed.steps[1]).toMatchObject({
      kind: "search",
      label: "needle",
      detail: "src/a.ts:1: needle",
    });
    expect(parsed.steps[2]).toMatchObject({
      kind: "search",
      label: "*.ts",
      detail: "src/a.ts\nsrc/b.ts",
    });
    expect(parsed.steps[3]).toMatchObject({
      kind: "search",
      label: "paseo docs",
      subtitle: "1 match · 1 file",
      detail: "Paseo (https://paseo.example/docs)",
    });
    expect(parsed.steps[4]).toMatchObject({
      kind: "fetch",
      label: "https://example.com",
      subtitle: "Summarize page",
      detail: "Example Domain summary.",
    });
    expect(parsed.steps[5]).toMatchObject({
      kind: "fetch",
      label: "https://example.com/ok",
      subtitle: "200 OK",
      detail: "Body text",
    });
    expect(parsed.steps[6]).toMatchObject({
      kind: "fetch",
      status: "failed",
      label: "https://example.com/missing",
      subtitle: "404",
      error: "Not Found",
    });

    // 2. Compact-off mode via MuxHarnessSession preserves raw search & fetch detail cards untouched.
    const rig = makeLiveRig({
      negotiatedCapabilities: capabilitiesFor(makeFakeAdapter()),
      compactTimeline: false,
    });
    const rawWithUser: ProviderTimelineItem[] = [
      { type: "user_message", id: "u-raw", text: "Search and fetch" },
      ...searchAndFetchItems,
    ];
    rig.setSnapshot(makeSnapshot(rawWithUser, rawSnap.timestamps));
    await rig.session.open(sessionConfig, "replay");
    const rawTimeline = rig.events
      .filter((e): e is Extract<ProviderEvent, { type: "timeline.item" }> => e.type === "timeline.item")
      .map((e) => e.item);
    expect(rawTimeline).toEqual(rawWithUser);
  });
});
