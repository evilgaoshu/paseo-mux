import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_SUMMARY } from "../server/activity.js";
import { compactTimelineSnapshot } from "../server/compact-timeline.js";
import { foldClaudeTranscriptLines } from "../server/harness/claude/activity.js";
import {
  createClaudeIncrementalParser,
  openClaudeTranscript,
  parseClaudeSnapshot,
} from "../server/harness/claude/adapter.js";
import { claudePlansDir } from "../server/harness/claude/paths.js";
import {
  CLAUDE_PLAN_TEXT_LIMIT,
  CLAUDE_PLAN_TOOL_NAME,
  CLAUDE_PLAN_TRUNCATION_MARKER,
  MAX_CLAUDE_PLAN_FILE_BYTES,
  boundClaudePlanText,
  readConfinedClaudePlanFile,
} from "../server/harness/claude/plan-tools.js";
import { diffTimeline, emptyTimelineState } from "../server/timeline.js";

let tempDir: string;
beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "claude-plan-timeline-test-"));
});
afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

const line = (value: unknown) => JSON.stringify(value);

function assertValidTimelineEvents(items: ReturnType<typeof parseClaudeSnapshot>["items"]): void {
  for (const item of items) {
    expect(() =>
      ProviderEventSchema.parse({
        type: "timeline.item",
        sessionId: "sess-plan-1",
        item,
      }),
    ).not.toThrow();
  }
}

function assertIncrementalParity(lines: readonly string[], namespace: string): void {
  const parser = createClaudeIncrementalParser(namespace);
  const state = parser.createState({ path: "/tmp/claude-plan.jsonl" });
  for (let i = 0; i < lines.length; i++) {
    parser.fold(state, [lines[i]!], i, { path: "/tmp/claude-plan.jsonl" });
    const inc = parser.toSnapshot(state, { path: "/tmp/claude-plan.jsonl" });
    const batch = parseClaudeSnapshot(lines.slice(0, i + 1), namespace);
    expect(inc.items).toEqual(batch.items);
    expect(inc.timestamps).toEqual(batch.timestamps);
    expect(inc.turnState).toBe(batch.turnState);
  }
}

describe("Claude Code plan timeline mapping", () => {
  it("maps ExitPlanMode with input.plan to tool_call name='plan' across running and approved states", () => {
    const planText = "# Implementation Plan\n\n1. Inspect parser\n2. Add tests";
    const lines = [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-12-19T10:00:00.000Z",
        message: { role: "user", content: "Make a plan" },
      }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-plan-1",
              name: "ExitPlanMode",
              input: { plan: planText, planFilePath: "/home/u/.claude/plans/demo.md" },
            },
          ],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T10:00:05.000Z",
        toolUseResult: { plan: planText, isAgent: false, filePath: "/home/u/.claude/plans/demo.md" },
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-plan-1",
              content: "User has approved your plan.",
            },
          ],
        },
      }),
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "r1",
        timestamp: "2026-12-19T10:00:06.000Z",
        message: {
          id: "m2",
          role: "assistant",
          content: [{ type: "text", text: "Starting implementation." }],
          stop_reason: "end_turn",
        },
      }),
    ];

    // Running state before tool_result: no metadata.approved yet
    const runningSnap = parseClaudeSnapshot(lines.slice(0, 2), "claude:sess-1");
    assertValidTimelineEvents(runningSnap.items);
    const runningPlan = runningSnap.items.find((i) => i.type === "tool_call");
    expect(runningPlan).toEqual({
      type: "tool_call",
      id: 'claude:sess-1:["a1","tool",0]',
      callId: "tu-plan-1",
      name: CLAUDE_PLAN_TOOL_NAME,
      detail: { type: "plan", text: planText },
      status: "running",
      error: null,
    });

    // Approved state after non-error tool_result
    const fullSnap = parseClaudeSnapshot(lines, "claude:sess-1");
    assertValidTimelineEvents(fullSnap.items);
    const completedPlan = fullSnap.items.find((i) => i.type === "tool_call");
    expect(completedPlan).toEqual({
      type: "tool_call",
      id: 'claude:sess-1:["a1","tool",0]',
      callId: "tu-plan-1",
      name: CLAUDE_PLAN_TOOL_NAME,
      detail: { type: "plan", text: planText },
      metadata: { approved: true },
      status: "completed",
      error: null,
    });

    assertIncrementalParity(lines, "claude:sess-1");
  });

  it("upgrades ExitPlanMode from toolUseResult.plan when tool_use.input omits plan", () => {
    const planText = "# Plan from toolUseResult\n\n- Step 1";
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-p1", name: "ExitPlanMode", input: {} }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T10:00:02.000Z",
        toolUseResult: { plan: planText, isAgent: false },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-p1", content: "Approved" }] },
      }),
    ];

    const midSnap = parseClaudeSnapshot(lines.slice(0, 2), "claude:sess-res");
    expect(midSnap.items.some((i) => i.type === "tool_call" && i.detail.type === "plan")).toBe(false);

    const finalSnap = parseClaudeSnapshot(lines, "claude:sess-res");
    assertValidTimelineEvents(finalSnap.items);
    expect(finalSnap.items.find((i) => i.type === "tool_call")).toEqual({
      type: "tool_call",
      id: 'claude:sess-res:["a1","tool",0]',
      callId: "tu-p1",
      name: "plan",
      detail: { type: "plan", text: planText },
      metadata: { approved: true },
      status: "completed",
      error: null,
    });

    assertIncrementalParity(lines, "claude:sess-res");
  });

  it("handles repeated plan revisions (rejected v1 then approved v2) and diffTimeline updates cleanly", () => {
    const v1 = "# Plan v1\n\n- Draft step";
    const v2 = "# Plan v2\n\n- Refined step\n- Added verification";
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan it" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-p1", name: "ExitPlanMode", input: { plan: v1 } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T10:00:02.000Z",
        toolDenialKind: "user-rejected",
        userFeedback: "add verification",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-p1", is_error: true, content: "User rejected plan: add verification." }] },
      }),
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "r1",
        timestamp: "2026-12-19T10:00:03.000Z",
        message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tu-p2", name: "ExitPlanMode", input: { plan: v2 } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r2",
        parentUuid: "a2",
        timestamp: "2026-12-19T10:00:04.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-p2", content: "Approved" }] },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:sess-rev");
    assertValidTimelineEvents(snap.items);
    const planItems = snap.items.filter((i) => i.type === "tool_call" && i.detail.type === "plan");
    expect(planItems).toEqual([
      {
        type: "tool_call",
        id: 'claude:sess-rev:["a1","tool",0]',
        callId: "tu-p1",
        name: "plan",
        detail: { type: "plan", text: v1 },
        metadata: { approved: false },
        status: "completed",
        error: null,
      },
      {
        type: "tool_call",
        id: 'claude:sess-rev:["a2","tool",0]',
        callId: "tu-p2",
        name: "plan",
        detail: { type: "plan", text: v2 },
        metadata: { approved: true },
        status: "completed",
        error: null,
      },
    ]);

    // Verify diffTimeline emits running -> rejected update on same stable id
    const state = emptyTimelineState();
    const s1 = { ...parseClaudeSnapshot(lines.slice(0, 2), "claude:sess-rev"), extendsPrevious: () => true };
    const rows1 = diffTimeline(s1, state, {}, { onEntry: (k, v) => state.set(k, v) });
    expect(rows1.some((r) => r.item.type === "tool_call" && r.item.status === "running")).toBe(true);
    const s2 = { ...parseClaudeSnapshot(lines.slice(0, 3), "claude:sess-rev"), extendsPrevious: () => true };
    const rows2 = diffTimeline(s2, state, {}, { onEntry: (k, v) => state.set(k, v) });
    expect(rows2).toHaveLength(1);
    expect(rows2[0]?.item).toMatchObject({
      id: 'claude:sess-rev:["a1","tool",0]',
      name: "plan",
      status: "completed",
      metadata: { approved: false },
    });

    assertIncrementalParity(lines, "claude:sess-rev");
  });

  it("preserves rejected metadata on Claude Esc sequence (rejected tool_result followed by interrupt marker)", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan it" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-p1", name: "ExitPlanMode", input: { plan: "1. Step one" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T10:00:02.000Z",
        toolUseResult: "User rejected tool use",
        toolDenialKind: "user-rejected",
        toolDenialBeforeRun: true,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-p1", is_error: true, content: "The user doesn't want to proceed with this tool use." }] },
      }),
      line({
        type: "user",
        uuid: "r2",
        parentUuid: "r1",
        timestamp: "2026-12-19T10:00:02.050Z",
        rowSource: "harness",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:sess-esc");
    assertValidTimelineEvents(snap.items);
    const planItem = snap.items.find((i) => i.type === "tool_call");
    expect(planItem).toEqual({
      type: "tool_call",
      id: 'claude:sess-esc:["a1","tool",0]',
      callId: "tu-p1",
      name: "plan",
      detail: { type: "plan", text: "1. Step one" },
      metadata: { approved: false },
      status: "completed",
      error: null,
    });
    assertIncrementalParity(lines, "claude:sess-esc");
  });

  it("marks running plan as canceled on interrupt entry without tool_result", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan it" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-p1", name: "ExitPlanMode", input: { plan: "1. Step one" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T10:00:02.000Z",
        rowSource: "harness",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:sess-cancel");
    assertValidTimelineEvents(snap.items);
    const planItem = snap.items.find((i) => i.type === "tool_call");
    expect(planItem).toEqual({
      type: "tool_call",
      id: 'claude:sess-cancel:["a1","tool",0]',
      callId: "tu-p1",
      name: "plan",
      detail: { type: "plan", text: "1. Step one" },
      status: "canceled",
      error: null,
    });
  });

  it("does not emit an empty plan card when ExitPlanMode has missing or blank plan text", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-empty", name: "ExitPlanMode", input: { plan: "   \n  " } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T10:00:02.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-empty", content: "OK" }] },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:sess-empty");
    assertValidTimelineEvents(snap.items);
    expect(snap.items.some((i) => i.type === "tool_call" && i.detail.type === "plan")).toBe(false);
  });

  it("bounds oversized plan text with an explicit truncation marker without splitting surrogate pairs", () => {
    const oversized = "A".repeat(CLAUDE_PLAN_TEXT_LIMIT + 5_000);
    const bounded = boundClaudePlanText(oversized);
    expect(bounded).toBeDefined();
    expect(bounded!.length).toBeLessThanOrEqual(CLAUDE_PLAN_TEXT_LIMIT);
    expect(bounded!.endsWith(CLAUDE_PLAN_TRUNCATION_MARKER)).toBe(true);

    // Surrogate pair boundary check: emoji occupies 2 UTF-16 code units right across the cut boundary
    const emojiPlan = `${"x".repeat(CLAUDE_PLAN_TEXT_LIMIT - CLAUDE_PLAN_TRUNCATION_MARKER.length - 1)}😀${"z".repeat(100)}`;
    const boundedEmoji = boundClaudePlanText(emojiPlan);
    expect(boundedEmoji).toBeDefined();
    expect(boundedEmoji!.length).toBeLessThanOrEqual(CLAUDE_PLAN_TEXT_LIMIT);
    expect(boundedEmoji!.endsWith(CLAUDE_PLAN_TRUNCATION_MARKER)).toBe(true);
    const prefix = boundedEmoji!.slice(0, boundedEmoji!.length - CLAUDE_PLAN_TRUNCATION_MARKER.length);
    const lastCode = prefix.charCodeAt(prefix.length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
  });

  it("leaves plan items unfolded in compactTimelineSnapshot and does not false-positive on Write/Edit to plans/", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Work" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "echo plan" } },
            { type: "tool_use", id: "tu-write-plan", name: "Write", input: { file_path: "/home/u/.claude/plans/slug.md", content: "# Draft" } },
            { type: "tool_use", id: "tu-edit-plan", name: "Edit", input: { file_path: "/home/u/.claude/plans/slug.md", old_string: "Draft", new_string: "Final" } },
            { type: "tool_use", id: "tu-plan", name: "ExitPlanMode", input: { plan: "# Real Plan\n1. Do it" } },
            { type: "tool_use", id: "tu-read", name: "Read", input: { file_path: "/work/a.ts" } },
          ],
          stop_reason: "tool_use",
        },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:sess-compact");
    const planItems = snap.items.filter((i) => i.type === "tool_call" && i.detail.type === "plan");
    expect(planItems).toHaveLength(1);
    expect(snap.items.some((i) => i.type === "tool_call" && i.detail.type === "write")).toBe(true);
    expect(snap.items.some((i) => i.type === "tool_call" && i.detail.type === "edit")).toBe(true);

    const compacted = compactTimelineSnapshot({ ...snap, extendsPrevious: () => true });
    expect(compacted.items.some((i) => i.type === "tool_call" && i.detail.type === "plan")).toBe(true);
  });

  it("keeps plan content completely isolated from Claude overview summaries", () => {
    const secretPlanMarker = "TOP_SECRET_PLAN_CONTENT_DO_NOT_LEAK_98765";
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T10:00:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-p1", name: "ExitPlanMode", input: { plan: secretPlanMarker } }],
          stop_reason: "tool_use",
        },
      }),
    ];

    const summary = foldClaudeTranscriptLines(EMPTY_SUMMARY, lines);
    expect(JSON.stringify(summary)).not.toContain(secretPlanMarker);
  });
});

describe("Claude local fallback plan-file confinement", () => {
  it("reads a confined local fallback plan file when input.plan is absent and refuses remote panes", async () => {
    const configDir = join(tempDir, "claude-cfg");
    const plansDir = join(configDir, "plans");
    await mkdir(plansDir, { recursive: true });
    const planFile = join(plansDir, "my-plan.md");
    await writeFile(planFile, "# Fallback Plan\n\n- Step A\n", "utf8");

    const transcriptPath = join(tempDir, "sess-1.jsonl");
    await writeFile(
      transcriptPath,
      `${[
        line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan" } }),
        line({
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          timestamp: "2026-12-19T10:00:01.000Z",
          message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-fb", name: "ExitPlanMode", input: { planFilePath: planFile } }], stop_reason: "tool_use" },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const localReader = openClaudeTranscript({
      path: transcriptPath,
      nativeSessionKey: "sess-1",
      pathContext: { env: { CLAUDE_CONFIG_DIR: configDir } },
      resolved: true,
    });
    try {
      const snap = await localReader.snapshot();
      assertValidTimelineEvents(snap.items);
      expect(snap.items.find((i) => i.type === "tool_call")).toEqual({
        type: "tool_call",
        id: 'claude:sess-1:["a1","tool",0]',
        callId: "tu-fb",
        name: "plan",
        detail: { type: "plan", text: "# Fallback Plan\n\n- Step A" },
        status: "running",
        error: null,
      });
      // Repeated snapshot on unchanged transcript preserves object identity (no redundant disk I/O / diffs)
      const snap2 = await localReader.snapshot();
      expect(snap2).toBe(snap);
    } finally {
      localReader.close();
    }

    // Delayed plan file creation while ExitPlanMode is still running resolves on a subsequent poll and caches once resolved
    const delayedFile = join(plansDir, "delayed-plan.md");
    const delayedTranscript = join(tempDir, "sess-delayed.jsonl");
    await writeFile(
      delayedTranscript,
      `${[
        line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T10:00:00.000Z", message: { role: "user", content: "Plan" } }),
        line({
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          timestamp: "2026-12-19T10:00:01.000Z",
          message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-delay", name: "ExitPlanMode", input: { planFilePath: delayedFile } }], stop_reason: "tool_use" },
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const delayedReader = openClaudeTranscript({
      path: delayedTranscript,
      nativeSessionKey: "sess-delayed",
      pathContext: { env: { CLAUDE_CONFIG_DIR: configDir } },
      resolved: true,
    });
    try {
      const before = await delayedReader.snapshot();
      expect(before.items.some((i) => i.type === "tool_call" && i.detail.type === "plan")).toBe(false);
      await writeFile(delayedFile, "# Delayed Plan\n\n- Ready now\n", "utf8");
      const after = await delayedReader.snapshot();
      expect(after.items.find((i) => i.type === "tool_call")).toMatchObject({
        name: "plan",
        detail: { type: "plan", text: "# Delayed Plan\n\n- Ready now" },
        status: "running",
      });
      expect(await delayedReader.snapshot()).toBe(after);
    } finally {
      delayedReader.close();
    }

    // Remote pane MUST NEVER read local fallback files
    const remoteReader = openClaudeTranscript({
      path: transcriptPath,
      nativeSessionKey: "sess-1",
      pathContext: { env: { CLAUDE_CONFIG_DIR: configDir } },
      remote: true,
      resolved: true,
    });
    try {
      const remoteSnap = await remoteReader.snapshot();
      expect(remoteSnap.items.some((i) => i.type === "tool_call" && i.detail.type === "plan")).toBe(false);
    } finally {
      remoteReader.close();
    }
  });

  it("refuses symlinks, symlinked parent dirs, hardlinks, traversal, non-md, directories, and oversized files", async () => {
    const configDir = join(tempDir, "claude-cfg");
    const plansDir = join(configDir, "plans");
    const outsideDir = join(tempDir, "outside");
    await mkdir(plansDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const roots = [claudePlansDir({ env: { CLAUDE_CONFIG_DIR: configDir } })];
    const secretFile = join(outsideDir, "secret.md");
    await writeFile(secretFile, "# Secret outside plans\n", "utf8");

    // 1. Direct symlink escaping root
    const symlinkEscape = join(plansDir, "link-escape.md");
    await symlink(secretFile, symlinkEscape);
    expect(await readConfinedClaudePlanFile(symlinkEscape, roots)).toBeNull();

    // 2. Symlinked parent directory escaping root
    const linkedDir = join(plansDir, "linked-dir");
    await symlink(outsideDir, linkedDir);
    expect(await readConfinedClaudePlanFile(join(linkedDir, "secret.md"), roots)).toBeNull();

    // 3. Hardlink to outside file (nlink > 1)
    const hardlinkPath = join(plansDir, "hardlink.md");
    await link(secretFile, hardlinkPath);
    expect(await readConfinedClaudePlanFile(hardlinkPath, roots)).toBeNull();

    // 4. Outside root / path traversal / relative / NUL / non-.md / directory
    expect(await readConfinedClaudePlanFile(secretFile, roots)).toBeNull();
    expect(await readConfinedClaudePlanFile(join(plansDir, "..", "outside", "secret.md"), roots)).toBeNull();
    expect(await readConfinedClaudePlanFile("relative.md", roots)).toBeNull();
    expect(await readConfinedClaudePlanFile(`${join(plansDir, "a.md")}\0`, roots)).toBeNull();

    const nonMd = join(plansDir, "notes.txt");
    await writeFile(nonMd, "not markdown", "utf8");
    expect(await readConfinedClaudePlanFile(nonMd, roots)).toBeNull();

    const dirAsMd = join(plansDir, "dir.md");
    await mkdir(dirAsMd);
    expect(await readConfinedClaudePlanFile(dirAsMd, roots)).toBeNull();

    // 5. Missing file
    expect(await readConfinedClaudePlanFile(join(plansDir, "does-not-exist.md"), roots)).toBeNull();

    // 6. Oversized file (> MAX_CLAUDE_PLAN_FILE_BYTES) refused fail-closed
    const hugeFile = join(plansDir, "huge.md");
    await writeFile(hugeFile, "X".repeat(MAX_CLAUDE_PLAN_FILE_BYTES + 16), "utf8");
    expect(await readConfinedClaudePlanFile(hugeFile, roots)).toBeNull();

    // 7. File larger than display limit (32 KiB) but under file cap (256 KiB) is truncated with marker
    const longFile = join(plansDir, "long.md");
    await writeFile(longFile, "B".repeat(CLAUDE_PLAN_TEXT_LIMIT + 1024), "utf8");
    const longRead = await readConfinedClaudePlanFile(longFile, roots);
    expect(longRead).not.toBeNull();
    expect(longRead!.length).toBeLessThanOrEqual(CLAUDE_PLAN_TEXT_LIMIT);
    expect(longRead!.endsWith(CLAUDE_PLAN_TRUNCATION_MARKER)).toBe(true);
  });
});
