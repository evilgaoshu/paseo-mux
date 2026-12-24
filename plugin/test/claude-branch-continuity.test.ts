import { appendFile, mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import {
  claudeAdapter,
  createClaudeIncrementalParser,
  openClaudeTranscript,
  parseClaudeSnapshot,
} from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import {
  createClaudeTranscriptState,
  foldClaudeTranscriptLinesIncremental,
  parseClaudeTranscript,
} from "../server/harness/claude/transcript.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const UPDATED_AT = "2026-12-24T08:00:00.000Z";

const row = (type: string, uuid: string, parentUuid: string | null, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ sessionId: SESSION_ID, isSidechain: false, type, uuid, parentUuid, ...fields });

const msg = (content: unknown) => ({ message: { content } });

const toolCall = (id: string, parent: string, fields: Record<string, unknown> = {}) =>
  row("assistant", id, parent, { message: { id: "parallel", content: [{ type: "tool_use", id }] }, ...fields });

const toolResult = (id: string, parent: string, fields: Record<string, unknown> = {}) =>
  row("user", id, parent, { ...msg([{ type: "tool_result", tool_use_id: parent }]), ...fields });

function comparableSnapshot(snap: { extendsPrevious?: unknown } & Record<string, unknown>): Record<string, unknown> {
  const { extendsPrevious: _fn, ...rest } = snap;
  return rest;
}

function autoCompactBefore(): string[] {
  return [
    row("user", "root", null, msg("run checks")),
    toolCall("tool1", "root"),
    toolCall("tool2", "tool1"),
    toolResult("answer2", "tool2"),
    toolResult("answer1", "tool1"),
    JSON.stringify({ sessionId: SESSION_ID, isSidechain: false, type: "last-prompt" }),
  ];
}

function autoCompactAfter(boundaryOverrides: Record<string, unknown> = {}): string[] {
  return [
    row("system", "boundary", null, {
      subtype: "compact_boundary",
      logicalParentUuid: "not-on-disk",
      compactMetadata: {
        trigger: "auto",
        precomputed: true,
        preTokens: 390000,
        postTokens: 80000,
        preservedSegment: { headUuid: "tool1", tailUuid: "answer1", anchorUuid: "summary" },
        preservedMessages: { anchorUuid: "summary", uuids: ["tool1", "tool2", "answer2", "answer1"] },
      },
      ...boundaryOverrides,
    }),
    row("attachment", "ref", "boundary"),
    row("user", "summary", "ref", { isCompactSummary: true, ...msg("Summary") }),
    row("assistant", "reply", "summary", {
      message: { id: "msg-reply", role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" },
    }),
  ];
}

function awaySummaryBefore(): string[] {
  return [
    row("user", "start", null, msg("first")),
    row("user", "stop", "start", msg([{ type: "text", text: "[Request interrupted by user for tool use]" }])),
    row("system", "recap", "stop", { subtype: "away_summary", content: "Status" }),
  ];
}

function awaySummaryAfter(resumeOverrides: Record<string, unknown> = {}): string[] {
  return [
    row("assistant", "resume", "stop", {
      message: {
        model: "<synthetic>",
        content: [{ type: "text", text: "No response requested." }],
        stop_reason: "stop_sequence",
      },
      ...resumeOverrides,
    }),
    row("user", "prompt", "resume", msg("continue")),
  ];
}

let dir: string;
const sessions: MuxHarnessSession[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-branch-continuity-test-"));
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await rm(dir, { recursive: true, force: true });
});

async function setupLiveSession(initialLines: readonly string[], sessionId = SESSION_ID) {
  const home = join(dir, `home-${sessionId}`);
  const cwd = join(dir, `cwd-${sessionId}`);
  const projectDir = join(home, ".claude", "projects", encodeClaudeCwd(cwd));
  await mkdir(projectDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const file = join(projectDir, `${sessionId}.jsonl`);
  await writeFile(file, `${initialLines.join("\n")}\n`);

  const agent: AgentInfo = {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: "claude",
    name: "claude-continuity",
    agent_status: "idle",
    agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: sessionId },
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 1,
    cwd,
    revision: 1,
  };

  const adapter: HarnessAdapter = {
    ...claudeAdapter,
    resolveTranscript: () =>
      Promise.resolve({
        path: file,
        nativeSessionKey: sessionId,
        ref: { source: "tmux:claude", agent: "claude", kind: "id", value: sessionId },
        cwd,
        pathContext: { home, env: {} },
        resolved: true,
      }),
    openTranscript: (locator) => openClaudeTranscript(locator, { pollMs: 50 }),
    inspectInput: async () => ({ mode: "backend", pid: 200, instanceId: "200:1" }),
    submitPrompt: async () => ({ type: "accepted" }),
    isOccupant: () => true,
  };

  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession(`s-${sessionId}`, bindingOf(agent, adapter), {
    adapter,
    transcriptIdleSettleMs: 60_000,
    listAgents: async () => [structuredClone(agent)],
    request: mockBackendRequest(async (method) => {
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: agent.pane_id,
            foreground_process_group_id: 200,
            tty: "/dev/ttys001",
            foreground_processes: [{ pid: 200, name: "claude" }],
          },
        };
      }
      return { type: "ok" };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
  });
  sessions.push(session);
  const cfg: ProviderSessionConfig = { cwd, env: {}, mcpServers: {}, settings: {}, persist: true };
  await session.open(cfg, "skip");
  await session.live.reconcile();
  return { session, file, events };
}

describe("Claude auto-compact preserved-segment continuity (#592 item 1)", () => {
  it("preserves earlier parallel-tool prefix in full and incremental parsing when auto compact_boundary has missing logicalParentUuid and consistent preservedSegment/preservedMessages", () => {
    const before = autoCompactBefore();
    const after = autoCompactAfter();
    const expected = ["root", "tool1", "tool2", "answer2", "answer1", "boundary", "ref", "summary", "reply"];

    const state = createClaudeTranscriptState();
    foldClaudeTranscriptLinesIncremental(state, before, 0);
    const delta = foldClaudeTranscriptLinesIncremental(state, after, before.length);
    expect(delta.kind).toBe("rebuild");
    if (delta.kind === "rebuild") {
      expect(delta.branch.map((e) => e.id)).toEqual(expected);
    }
    expect(parseClaudeTranscript([...before, ...after]).branch.map((e) => e.id)).toEqual(expected);
  });

  it("maintains full vs 1-line incremental parity and avoids LiveSession freeze across auto-compaction", async () => {
    const before = autoCompactBefore();
    const after = autoCompactAfter();
    const all = [...before, ...after];

    const parser = createClaudeIncrementalParser("claude:auto-parity");
    const path = "/tmp/auto-parity.jsonl";
    const state = parser.createState({ path });
    let prev: ReturnType<typeof parser.toSnapshot> | null = null;
    for (let i = 0; i < all.length; i++) {
      parser.fold(state, [all[i]!], i, { path, updatedAt: UPDATED_AT });
      const inc = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      const full = parseClaudeSnapshot(all.slice(0, i + 1), "claude:auto-parity", UPDATED_AT);
      expect(comparableSnapshot(inc), `prefix ${i + 1}`).toEqual(comparableSnapshot(full));
      if (prev) {
        expect(inc.extendsPrevious!(prev as never), `extendsPrevious at line ${i + 1}`).toBe(true);
      }
      prev = inc;
    }

    const { session, file, events } = await setupLiveSession(before, "aaaaaaaa-1111-2222-3333-444444444444");
    expect(session.state.outcome).toBe("active");
    await appendFile(file, `${after.join("\n")}\n`);
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native conversation branched")).toBe(
      false,
    );
  });

  it("prefers a real on-disk logicalParentUuid over preservedSegment (both earlier and late-arriving)", () => {
    const before = autoCompactBefore();
    const withReal = [
      ...before,
      ...autoCompactAfter({ logicalParentUuid: "root" }),
    ];
    expect(parseClaudeTranscript(withReal).branch.map((e) => e.id)).toEqual([
      "root",
      "boundary",
      "ref",
      "summary",
      "reply",
    ]);

    const parser = createClaudeIncrementalParser("claude:auto-real-later");
    const path = "/tmp/auto-real-later.jsonl";
    const state = parser.createState({ path });
    const c1 = [...before, ...autoCompactAfter({ logicalParentUuid: "late-parent" })];
    parser.fold(state, c1, 0, { path, updatedAt: UPDATED_AT });
    const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    expect(s1.chainIds).toEqual(["root", "tool1", "tool2", "answer2", "answer1", "boundary", "ref", "summary", "reply"]);

    const c2 = [
      row("system", "late-parent", "root", { subtype: "turn_duration", durationMs: 50 }),
      row("user", "u-after", "reply", msg("after real parent arrived")),
    ];
    parser.fold(state, c2, c1.length, { path, updatedAt: UPDATED_AT });
    const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    const full = parseClaudeSnapshot([...c1, ...c2], "claude:auto-real-later", UPDATED_AT);
    expect(s2.chainIds).toEqual(["root", "boundary", "ref", "summary", "reply", "late-parent", "u-after"]);
    expect(comparableSnapshot(s2)).toEqual(comparableSnapshot(full));
    expect(s2.extendsPrevious!(s1 as never)).toBe(false);
  });

  it("links via tailUuid (ignoring an abandoned pre-boundary branch), supports single-field preserved metadata, and rejects provisional anchor mismatch incrementally", () => {
    // 1. Abandoned branch sitting immediately before `boundary` is NOT pulled in because link targets `tailUuid`.
    const withAbandoned = [
      ...autoCompactBefore(),
      row("user", "abandoned-u", "root", msg("abandoned branch")),
      ...autoCompactAfter(),
    ];
    expect(parseClaudeTranscript(withAbandoned).branch.map((e) => e.id)).toEqual([
      "root",
      "tool1",
      "tool2",
      "answer2",
      "answer1",
      "boundary",
      "ref",
      "summary",
      "reply",
    ]);

    // 2. PreservedSegment-only and preservedMessages-only both work when consistent.
    const segOnly = [
      ...autoCompactBefore(),
      ...autoCompactAfter({
        compactMetadata: {
          trigger: "auto",
          preservedSegment: { headUuid: "tool1", tailUuid: "answer1", anchorUuid: "summary" },
        },
      }),
    ];
    const msgsOnly = [
      ...autoCompactBefore(),
      ...autoCompactAfter({
        compactMetadata: {
          trigger: "auto",
          preservedMessages: { anchorUuid: "summary", uuids: ["tool1", "tool2", "answer2", "answer1"] },
        },
      }),
    ];
    const expected = ["root", "tool1", "tool2", "answer2", "answer1", "boundary", "ref", "summary", "reply"];
    expect(parseClaudeTranscript(segOnly).branch.map((e) => e.id)).toEqual(expected);
    expect(parseClaudeTranscript(msgsOnly).branch.map((e) => e.id)).toEqual(expected);

    // 3. 1-line incremental mismatch: provisional boundary rejects as soon as non-matching summary arrives,
    //    staying 100% identical to full parse at every prefix.
    const badAnchorLines = [
      ...autoCompactBefore(),
      ...autoCompactAfter({
        compactMetadata: {
          trigger: "auto",
          preservedSegment: { headUuid: "tool1", tailUuid: "answer1", anchorUuid: "wrong-anchor" },
          preservedMessages: { anchorUuid: "wrong-anchor", uuids: ["tool1", "tool2", "answer2", "answer1"] },
        },
      }),
    ];
    const parser = createClaudeIncrementalParser("claude:provisional-mismatch");
    const path = "/tmp/provisional-mismatch.jsonl";
    const state = parser.createState({ path });
    for (let i = 0; i < badAnchorLines.length; i++) {
      parser.fold(state, [badAnchorLines[i]!], i, { path, updatedAt: UPDATED_AT });
      const inc = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      const full = parseClaudeSnapshot(badAnchorLines.slice(0, i + 1), "claude:provisional-mismatch", UPDATED_AT);
      expect(comparableSnapshot(inc), `mismatch prefix ${i + 1}`).toEqual(comparableSnapshot(full));
    }
    expect(parser.toSnapshot(state, { path, updatedAt: UPDATED_AT }).chainIds).toEqual([
      "boundary",
      "ref",
      "summary",
      "reply",
    ]);

    // 4. Late-arriving `anchorUuid` after an intervening non-attachment row still triggers rebuild
    //    and maintains 100% incremental vs full parity.
    const lateAnchorLines = [
      ...autoCompactBefore(),
      autoCompactAfter()[0]!,
      row("user", "caveat", "boundary", { isMeta: true, ...msg("<local-command-caveat/>") }),
      row("user", "summary", "caveat", { isCompactSummary: true, ...msg("Summary") }),
    ];
    const lateParser = createClaudeIncrementalParser("claude:late-anchor-after-meta");
    const latePath = "/tmp/late-anchor-after-meta.jsonl";
    const lateState = lateParser.createState({ path: latePath });
    for (let i = 0; i < lateAnchorLines.length; i++) {
      lateParser.fold(lateState, [lateAnchorLines[i]!], i, { path: latePath, updatedAt: UPDATED_AT });
      const inc = lateParser.toSnapshot(lateState, { path: latePath, updatedAt: UPDATED_AT });
      const full = parseClaudeSnapshot(lateAnchorLines.slice(0, i + 1), "claude:late-anchor-after-meta", UPDATED_AT);
      expect(comparableSnapshot(inc), `late-anchor prefix ${i + 1}`).toEqual(comparableSnapshot(full));
    }
    expect(lateParser.toSnapshot(lateState, { path: latePath, updatedAt: UPDATED_AT }).chainIds).toEqual([
      "root",
      "tool1",
      "tool2",
      "answer2",
      "answer1",
      "boundary",
      "caveat",
      "summary",
    ]);
  });

  it("refuses auto-compact fallback on missing/mismatched preserved evidence, mismatched anchor, cross-session, sidechain, and file rewrite", async () => {
    const before = autoCompactBefore();
    const refusedCases: Array<{ name: string; after: string[]; includeSidechain?: boolean }> = [
      {
        name: "bare auto compact without preservedSegment/preservedMessages",
        after: autoCompactAfter({ compactMetadata: { trigger: "auto", preTokens: 390000, postTokens: 80000 } }),
      },
      {
        name: "mismatched anchorUuid between preservedSegment and preservedMessages",
        after: autoCompactAfter({
          compactMetadata: {
            trigger: "auto",
            preservedSegment: { headUuid: "tool1", tailUuid: "answer1", anchorUuid: "summary" },
            preservedMessages: { anchorUuid: "other-summary", uuids: ["tool1", "tool2", "answer2", "answer1"] },
          },
        }),
      },
      {
        name: "anchorUuid not matching post-boundary summary",
        after: autoCompactAfter({
          compactMetadata: {
            trigger: "auto",
            preservedSegment: { headUuid: "tool1", tailUuid: "answer1", anchorUuid: "wrong-anchor" },
            preservedMessages: { anchorUuid: "wrong-anchor", uuids: ["tool1", "tool2", "answer2", "answer1"] },
          },
        }),
      },
      {
        name: "anchorUuid pointing to pre-boundary node",
        after: autoCompactAfter({
          compactMetadata: {
            trigger: "auto",
            preservedSegment: { headUuid: "tool1", tailUuid: "answer1", anchorUuid: "root" },
            preservedMessages: { anchorUuid: "root", uuids: ["tool1", "tool2", "answer2", "answer1"] },
          },
        }),
      },
      {
        name: "preservedMessages contains unknown uuid",
        after: autoCompactAfter({
          compactMetadata: {
            trigger: "auto",
            preservedSegment: { headUuid: "tool1", tailUuid: "answer1", anchorUuid: "summary" },
            preservedMessages: { anchorUuid: "summary", uuids: ["tool1", "missing-uuid", "answer1"] },
          },
        }),
      },
      {
        name: "cross-session boundary",
        after: autoCompactAfter({ sessionId: "other-session" }),
      },
      {
        name: "sidechain transcript",
        includeSidechain: true,
        after: autoCompactAfter({ isSidechain: true }),
      },
    ];

    for (const tc of refusedCases) {
      const opts = tc.includeSidechain ? { includeSidechain: true } : undefined;
      const parser = createClaudeIncrementalParser(`claude:${tc.name}`, opts);
      const path = `/tmp/${tc.name}.jsonl`;
      const state = parser.createState({ path });
      parser.fold(state, before, 0, { path, updatedAt: UPDATED_AT });
      const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });

      parser.fold(state, tc.after, before.length, { path, updatedAt: UPDATED_AT });
      const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(s2.extendsPrevious!(s1 as never), tc.name).toBe(false);
      expect(s2.chainIds, tc.name).toEqual(["boundary", "ref", "summary", "reply"]);
      expect(comparableSnapshot(s2), tc.name).toEqual(
        comparableSnapshot(parseClaudeSnapshot([...before, ...tc.after], `claude:${tc.name}`, UPDATED_AT, opts)),
      );
    }

    // Atomic rewrite introducing a new synthetic auto-compact link must refuse extendsPrevious,
    // while a benign mtime bump after observing the link stays valid.
    const file = join(dir, "rewrite-auto-compact.jsonl");
    await writeFile(file, `${before.join("\n")}\n`);
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: SESSION_ID, resolved: true }, { pollMs: 20 });
    try {
      const s1 = await reader.snapshot();
      const tmp = join(dir, "rewrite-auto-compact.tmp");
      await writeFile(tmp, `${[...before, ...autoCompactAfter()].join("\n")}\n`);
      await rename(tmp, file);
      const sRewritten = await reader.snapshot();
      expect(sRewritten.extendsPrevious(s1)).toBe(false);

      const future = new Date(Date.now() + 5000);
      await utimes(file, future, future);
      const sTouched = await reader.snapshot();
      expect(sTouched.extendsPrevious(sRewritten)).toBe(true);
    } finally {
      reader.close();
    }
  });
});

describe("Claude same-session resume bypassing away_summary recap (#592 item 2)", () => {
  it("retains shown away_summary once in full and incremental parsing when synthetic resume bypasses it", () => {
    const before = awaySummaryBefore();
    const after = awaySummaryAfter();
    const expected = ["start", "stop", "recap", "resume", "prompt"];

    const state = createClaudeTranscriptState();
    foldClaudeTranscriptLinesIncremental(state, before, 0);
    const delta = foldClaudeTranscriptLinesIncremental(state, after, before.length);
    expect(delta.kind).toBe("rebuild");
    if (delta.kind === "rebuild") {
      expect(delta.branch.map((e) => e.id)).toEqual(expected);
    }
    expect(parseClaudeTranscript([...before, ...after]).branch.map((e) => e.id)).toEqual(expected);
  });

  it("maintains full vs 1-line incremental parity and avoids LiveSession freeze while preserving recap notification once", async () => {
    const before = awaySummaryBefore();
    const after = awaySummaryAfter();
    const all = [...before, ...after];

    const parser = createClaudeIncrementalParser("claude:recap-parity");
    const path = "/tmp/recap-parity.jsonl";
    const state = parser.createState({ path });
    let prev: ReturnType<typeof parser.toSnapshot> | null = null;
    for (let i = 0; i < all.length; i++) {
      parser.fold(state, [all[i]!], i, { path, updatedAt: UPDATED_AT });
      const inc = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      const full = parseClaudeSnapshot(all.slice(0, i + 1), "claude:recap-parity", UPDATED_AT);
      expect(comparableSnapshot(inc), `prefix ${i + 1}`).toEqual(comparableSnapshot(full));
      if (prev) {
        expect(inc.extendsPrevious!(prev as never), `extendsPrevious at line ${i + 1}`).toBe(true);
      }
      prev = inc;
    }
    const recapItems = prev!.items.filter((item) => item.type === "notification" && item.message === "Recap: Status");
    expect(recapItems).toHaveLength(1);

    const { session, file, events } = await setupLiveSession(before, "bbbbbbbb-1111-2222-3333-444444444444");
    expect(session.state.outcome).toBe("active");
    await appendFile(file, `${after.join("\n")}\n`);
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native conversation branched")).toBe(
      false,
    );
  });

  it("still detects real forks/rewinds, non-synthetic bypasses, non-leaf recaps, cross-session, sidechain, and file rewrites", async () => {
    const before = awaySummaryBefore();

    // 1. Real user branch directly on `stop` bypassing `recap` (no synthetic resume) -> must detect branch.
    {
      const parser = createClaudeIncrementalParser("claude:real-user-bypass");
      const path = "/tmp/real-user-bypass.jsonl";
      const state = parser.createState({ path });
      parser.fold(state, before, 0, { path, updatedAt: UPDATED_AT });
      const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      const realUser = [row("user", "u-branch", "stop", msg("rewound branch"))];
      parser.fold(state, realUser, before.length, { path, updatedAt: UPDATED_AT });
      const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(s2.chainIds).toEqual(["start", "stop", "u-branch"]);
      expect(s2.extendsPrevious!(s1 as never)).toBe(false);
    }

    // 2. Real rewind to earlier node (`start`) even with synthetic resume -> must drop `stop` & `recap` and freeze.
    {
      const { session, file, events } = await setupLiveSession(before, "cccccccc-1111-2222-3333-444444444444");
      await appendFile(
        file,
        `${[
          row("assistant", "resume-earlier", "start", {
            message: {
              model: "<synthetic>",
              content: [{ type: "text", text: "No response requested." }],
              stop_reason: "stop_sequence",
            },
          }),
          row("user", "prompt-earlier", "resume-earlier", msg("rewound")),
        ].join("\n")}\n`,
      );
      await session.live.reconcile();
      expect(session.state.outcome).toBe("readonly");
      expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native conversation branched")).toBe(
        true,
      );
    }

    // 3. Non-leaf `recap` (had conversational descendant before rewind to `stop`) -> must NOT retain `recap`.
    {
      const nonLeafBefore = [
        ...before,
        row("user", "u-after-recap", "recap", msg("turn after recap")),
      ];
      const full = parseClaudeTranscript([...nonLeafBefore, ...awaySummaryAfter()]);
      expect(full.branch.map((e) => e.id)).toEqual(["start", "stop", "resume", "prompt"]);
    }

    // 4. Cross-session synthetic resume, synthetic API error, and sidechain -> must NOT retain `recap`.
    for (const tc of [
      {
        name: "cross-session resume",
        after: awaySummaryAfter({ sessionId: "other-session" }),
      },
      {
        name: "synthetic api error",
        after: awaySummaryAfter({ isApiErrorMessage: true, error: "api_error" }),
      },
      {
        name: "sidechain transcript",
        includeSidechain: true,
        after: awaySummaryAfter({ isSidechain: true }),
      },
    ]) {
      const opts = tc.includeSidechain ? { includeSidechain: true } : undefined;
      const full = parseClaudeTranscript([...before, ...tc.after], opts);
      expect(full.branch.map((e) => e.id), tc.name).toEqual(["start", "stop", "resume", "prompt"]);
    }

    // 5. Unrelated sibling on `stop`, recap written after `resume`, and chained recaps before `resume`.
    {
      const [resumeRow, promptRow] = awaySummaryAfter();
      const withUnrelatedSibling = [
        row("user", "start", null, msg("first")),
        row("user", "stop", "start", msg([{ type: "text", text: "[Request interrupted by user for tool use]" }])),
        row("system", "err-sibling", "stop", { subtype: "api_error", error: "transient" }),
        row("system", "recap1", "stop", { subtype: "away_summary", content: "Status 1" }),
        row("system", "recap2", "recap1", { subtype: "away_summary", content: "Status 2" }),
        resumeRow!,
        row("system", "recap-after", "stop", { subtype: "away_summary", content: "Late recap" }),
        promptRow!,
      ];
      const full = parseClaudeTranscript(withUnrelatedSibling);
      expect(full.branch.map((e) => e.id)).toEqual(["start", "stop", "recap1", "recap2", "resume", "prompt"]);
      // Verify full vs 1-line incremental parity across every prefix.
      const parser = createClaudeIncrementalParser("claude:chained-recaps");
      const path = "/tmp/chained-recaps.jsonl";
      const state = parser.createState({ path });
      for (let i = 0; i < withUnrelatedSibling.length; i++) {
        parser.fold(state, [withUnrelatedSibling[i]!], i, { path, updatedAt: UPDATED_AT });
        const inc = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
        const expectedSnap = parseClaudeSnapshot(
          withUnrelatedSibling.slice(0, i + 1),
          "claude:chained-recaps",
          UPDATED_AT,
        );
        expect(comparableSnapshot(inc), `chained prefix ${i + 1}`).toEqual(comparableSnapshot(expectedSnap));
      }
      // A later real rewind dropping `resume` must drop `recap1`/`recap2` and fail `extendsPrevious`.
      const beforeRewind = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      parser.fold(state, [row("user", "u-rewind-later", "stop", msg("new branch"))], withUnrelatedSibling.length, {
        path,
        updatedAt: UPDATED_AT,
      });
      const afterRewind = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(afterRewind.chainIds).toEqual(["start", "stop", "u-rewind-later"]);
      expect(afterRewind.extendsPrevious!(beforeRewind as never)).toBe(false);
    }

    // 6. Sibling recaps on `stop`: only the immediately preceding leaf recap (`recap2`) is preserved
    //    (never resurrecting superseded `recap1`), keeping `extendsPrevious === true`.
    {
      const siblingBefore = [
        row("user", "start", null, msg("first")),
        row("user", "stop", "start", msg([{ type: "text", text: "[Request interrupted by user for tool use]" }])),
        row("system", "recap1", "stop", { subtype: "away_summary", content: "Old status" }),
        row("system", "recap2", "stop", { subtype: "away_summary", content: "Latest status" }),
      ];
      const parser = createClaudeIncrementalParser("claude:sibling-recaps");
      const path = "/tmp/sibling-recaps.jsonl";
      const state = parser.createState({ path });
      parser.fold(state, siblingBefore, 0, { path, updatedAt: UPDATED_AT });
      const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(s1.chainIds).toEqual(["start", "stop", "recap2"]);

      const after = awaySummaryAfter();
      parser.fold(state, after, siblingBefore.length, { path, updatedAt: UPDATED_AT });
      const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(s2.chainIds).toEqual(["start", "stop", "recap2", "resume", "prompt"]);
      expect(s2.extendsPrevious!(s1 as never)).toBe(true);
      expect(comparableSnapshot(s2)).toEqual(
        comparableSnapshot(parseClaudeSnapshot([...siblingBefore, ...after], "claude:sibling-recaps", UPDATED_AT)),
      );
    }

    // 7. Abandoned turn between an old recap and a later rewind+resume must NOT resurrect the old recap.
    {
      const abandonedTurnBeforeResume = [
        row("user", "start", null, msg("first")),
        row("user", "stop", "start", msg([{ type: "text", text: "[Request interrupted by user for tool use]" }])),
        row("system", "recap-old", "stop", { subtype: "away_summary", content: "Pre-rewind status" }),
        row("user", "u-old", "stop", msg("abandoned turn")),
        row("assistant", "a-old", "u-old", {
          message: { id: "m-old", role: "assistant", content: [{ type: "text", text: "old reply" }], stop_reason: "end_turn" },
        }),
        ...awaySummaryAfter(),
      ];
      expect(parseClaudeTranscript(abandonedTurnBeforeResume).branch.map((e) => e.id)).toEqual([
        "start",
        "stop",
        "resume",
        "prompt",
      ]);
    }

    // 8. File rewrite introducing bypassed recap + resume must fail extendsPrevious.
    const file = join(dir, "rewrite-recap-resume.jsonl");
    await writeFile(file, `${before.join("\n")}\n`);
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: SESSION_ID, resolved: true }, { pollMs: 20 });
    try {
      const s1 = await reader.snapshot();
      const tmp = join(dir, "rewrite-recap-resume.tmp");
      await writeFile(tmp, `${[...before, ...awaySummaryAfter()].join("\n")}\n`);
      await rename(tmp, file);
      const sRewritten = await reader.snapshot();
      expect(sRewritten.extendsPrevious(s1)).toBe(false);
    } finally {
      reader.close();
    }
  });
});
