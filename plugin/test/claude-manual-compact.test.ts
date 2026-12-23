import { appendFile, mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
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
import type { HarnessAdapter } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const line = (value: unknown) => JSON.stringify(value);
const SESSION_ID = "25039246-51cc-4e73-acf7-6936b6141b78";
const UPDATED_AT = "2026-12-22T13:39:10.000Z";

let dir: string;
const sessions: MuxHarnessSession[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-manual-compact-test-"));
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await rm(dir, { recursive: true, force: true });
});

function preCompactTurn(sessionId = SESSION_ID): string[] {
  return [
    line({
      type: "user",
      uuid: "root",
      parentUuid: null,
      sessionId,
      isSidechain: false,
      timestamp: "2026-12-22T13:39:00.000Z",
      message: { role: "user", content: "First prompt" },
    }),
    line({
      type: "assistant",
      uuid: "tail",
      parentUuid: "root",
      sessionId,
      isSidechain: false,
      timestamp: "2026-12-22T13:39:02.000Z",
      message: {
        id: "msg-1",
        model: "claude-sonnet-4-6",
        role: "assistant",
        content: [{ type: "text", text: "First reply" }],
        stop_reason: "end_turn",
      },
    }),
  ];
}

function manualCompactBoundary(overrides: Record<string, unknown> = {}): string {
  return line({
    type: "system",
    subtype: "compact_boundary",
    uuid: "b",
    parentUuid: null,
    logicalParentUuid: "missing",
    sessionId: SESSION_ID,
    isSidechain: false,
    content: "Conversation compacted",
    compactMetadata: { trigger: "manual", preTokens: 20000, postTokens: 2000 },
    timestamp: "2026-12-22T13:39:09.829Z",
    ...overrides,
  });
}

function compactSummaryRow(parentUuid = "b", overrides: Record<string, unknown> = {}): string {
  return line({
    type: "user",
    uuid: "summary",
    parentUuid,
    sessionId: SESSION_ID,
    isSidechain: false,
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
    timestamp: "2026-12-22T13:39:09.823Z",
    message: { role: "user", content: "This session is being continued from a previous conversation." },
    ...overrides,
  });
}

function compactCaveatRow(parentUuid = "summary"): string {
  return line({
    type: "user",
    uuid: "caveat",
    parentUuid,
    sessionId: SESSION_ID,
    isSidechain: false,
    isMeta: true,
    rowSource: "harness",
    timestamp: "2026-12-22T13:39:09.510Z",
    message: { role: "user", content: "<local-command-caveat>The command below was run directly.</local-command-caveat>" },
  });
}

function compactCommandRow(parentUuid = "caveat", args = "", uuid = "cmd-compact"): string {
  return line({
    type: "user",
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    isSidechain: false,
    rowSource: "local",
    timestamp: "2026-12-22T13:39:09.510Z",
    message: {
      role: "user",
      content: `<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args>${args}</command-args>`,
    },
  });
}

function compactStdoutRow(
  parentUuid = "cmd-compact",
  content = "<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m</local-command-stdout>",
  uuid = "out-compact",
  overrides: Record<string, unknown> = {},
): string {
  return line({
    type: "user",
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    isSidechain: false,
    rowSource: "local",
    timestamp: "2026-12-22T13:39:09.929Z",
    message: { role: "user", content },
    ...overrides,
  });
}

function comparableSnapshot(snap: { extendsPrevious?: unknown } & Record<string, unknown>): Record<string, unknown> {
  const { extendsPrevious: _fn, ...rest } = snap;
  return rest;
}

describe("Claude manual /compact missing logicalParentUuid fallback (#546 item 1)", () => {
  it("links across an unpersisted or absent logicalParentUuid on an append-only manual compact boundary with positive evidence", () => {
    const parser = createClaudeIncrementalParser("claude:s1");
    const path = "/tmp/manual-compact-1.jsonl";
    const state = parser.createState({ path });

    const chunk1 = preCompactTurn();
    parser.fold(state, chunk1, 0, { path, updatedAt: UPDATED_AT });
    const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    expect(s1.chainIds).toEqual(["root", "tail"]);

    const chunk2 = [manualCompactBoundary()];
    parser.fold(state, chunk2, chunk1.length, { path, updatedAt: UPDATED_AT });
    const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    expect(s2.chainIds).toEqual(["root", "tail", "b"]);
    expect(s2.extendsPrevious!(s1 as never)).toBe(true);

    const chunk3 = [compactSummaryRow("b")];
    parser.fold(state, chunk3, chunk1.length + chunk2.length, { path, updatedAt: UPDATED_AT });
    const s3 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    expect(s3.chainIds).toEqual(["root", "tail", "b", "summary"]);
    expect(s3.extendsPrevious!(s1 as never)).toBe(true);
    expect(s3.extendsPrevious!(s2 as never)).toBe(true);

    const full = parseClaudeSnapshot([...chunk1, ...chunk2, ...chunk3], "claude:s1", UPDATED_AT);
    expect(comparableSnapshot(s3)).toEqual(comparableSnapshot(full));

    // Also accepts omitted/null logicalParentUuid when all positive evidence holds.
    const omittedLines = [...preCompactTurn(), manualCompactBoundary({ logicalParentUuid: null }), compactSummaryRow("b")];
    expect(parseClaudeSnapshot(omittedLines, "claude:s1").chainIds).toEqual(["root", "tail", "b", "summary"]);
  });

  it("always prefers the real logicalParentUuid when present earlier or when it arrives in a later incremental poll", () => {
    // 1. Real logicalParentUuid already exists earlier (even when another node sits directly before `b`).
    const withEarlierReal = [
      ...preCompactTurn(),
      line({
        type: "user",
        uuid: "u-abandoned",
        parentUuid: "tail",
        sessionId: SESSION_ID,
        isSidechain: false,
        timestamp: "2026-12-22T13:39:05.000Z",
        message: { role: "user", content: "Abandoned" },
      }),
      manualCompactBoundary({ logicalParentUuid: "tail" }),
      compactSummaryRow("b"),
    ];
    expect(parseClaudeSnapshot(withEarlierReal, "claude:real-earlier").chainIds).toEqual([
      "root",
      "tail",
      "b",
      "summary",
    ]);

    // 2. Real logicalParentUuid arrives in a later incremental poll -> rebuilds and replaces fallback.
    const parser = createClaudeIncrementalParser("claude:real-later");
    const path = "/tmp/manual-compact-real-later.jsonl";
    const state = parser.createState({ path });

    const c1 = [
      ...preCompactTurn(),
      manualCompactBoundary({ logicalParentUuid: "real-parent" }),
      compactSummaryRow("b"),
    ];
    parser.fold(state, c1, 0, { path, updatedAt: UPDATED_AT });
    const beforeReal = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    expect(beforeReal.chainIds).toEqual(["root", "tail", "b", "summary"]);

    const c2 = [
      line({
        type: "system",
        subtype: "turn_duration",
        uuid: "real-parent",
        parentUuid: "root",
        sessionId: SESSION_ID,
        isSidechain: false,
        durationMs: 100,
        timestamp: "2026-12-22T13:39:01.000Z",
      }),
      line({
        type: "user",
        uuid: "u-after",
        parentUuid: "summary",
        sessionId: SESSION_ID,
        isSidechain: false,
        timestamp: "2026-12-22T13:39:11.000Z",
        message: { role: "user", content: "After real parent arrived" },
      }),
    ];
    parser.fold(state, c2, c1.length, { path, updatedAt: UPDATED_AT });
    const afterReal = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    const fullAfterReal = parseClaudeSnapshot([...c1, ...c2], "claude:real-later", UPDATED_AT);
    expect(afterReal.chainIds).toEqual(["root", "b", "summary", "real-parent", "u-after"]);
    expect(comparableSnapshot(afterReal)).toEqual(comparableSnapshot(fullAfterReal));
    // Dropping `tail` (which was already included via fallback in `beforeReal`) breaks prefix
    // continuity, so `extendsPrevious` is `false` and a live chat freezes (`conversation_branched`).
    expect(afterReal.extendsPrevious!(beforeReal as never)).toBe(false);

    // 3. When the late-arriving `real-parent` still descends from `tail` (e.g. a delayed `turn_duration`
    //    child of `tail`), `beforeReal.chainIds` stays an exact prefix and live chat does NOT freeze.
    const sameBranchParser = createClaudeIncrementalParser("claude:real-later-same-branch");
    const sameBranchPath = "/tmp/manual-compact-real-later-same-branch.jsonl";
    const sameBranchState = sameBranchParser.createState({ path: sameBranchPath });
    sameBranchParser.fold(sameBranchState, c1, 0, { path: sameBranchPath, updatedAt: UPDATED_AT });
    const beforeSameBranch = sameBranchParser.toSnapshot(sameBranchState, {
      path: sameBranchPath,
      updatedAt: UPDATED_AT,
    });
    const c2SameBranch = [
      line({
        type: "system",
        subtype: "turn_duration",
        uuid: "real-parent",
        parentUuid: "tail",
        sessionId: SESSION_ID,
        isSidechain: false,
        durationMs: 100,
        timestamp: "2026-12-22T13:39:03.000Z",
      }),
      line({
        type: "user",
        uuid: "u-after",
        parentUuid: "summary",
        sessionId: SESSION_ID,
        isSidechain: false,
        timestamp: "2026-12-22T13:39:11.000Z",
        message: { role: "user", content: "After same-branch real parent arrived" },
      }),
    ];
    sameBranchParser.fold(sameBranchState, c2SameBranch, c1.length, {
      path: sameBranchPath,
      updatedAt: UPDATED_AT,
    });
    const afterSameBranch = sameBranchParser.toSnapshot(sameBranchState, {
      path: sameBranchPath,
      updatedAt: UPDATED_AT,
    });
    const fullAfterSameBranch = parseClaudeSnapshot(
      [...c1, ...c2SameBranch],
      "claude:real-later-same-branch",
      UPDATED_AT,
    );
    expect(afterSameBranch.chainIds).toEqual(["root", "tail", "b", "summary", "real-parent", "u-after"]);
    expect(comparableSnapshot(afterSameBranch)).toEqual(comparableSnapshot(fullAfterSameBranch));
    expect(afterSameBranch.extendsPrevious!(beforeSameBranch as never)).toBe(true);
  });

  it("refuses fallback on cross-session, missing sessionId, auto compact, missing metadata, sidechain, and real branches", () => {
    const cases: Array<{ name: string; extra: string[]; includeSidechain?: boolean }> = [
      {
        name: "cross-session boundary",
        extra: [manualCompactBoundary({ sessionId: "other-session" }), compactSummaryRow("b", { sessionId: "other-session" })],
      },
      {
        name: "missing sessionId on boundary",
        extra: [manualCompactBoundary({ sessionId: undefined }), compactSummaryRow("b", { sessionId: undefined })],
      },
      {
        name: "auto compaction",
        extra: [manualCompactBoundary({ compactMetadata: { trigger: "auto", preTokens: 20000 } }), compactSummaryRow("b")],
      },
      {
        name: "missing compactMetadata",
        extra: [manualCompactBoundary({ compactMetadata: undefined }), compactSummaryRow("b")],
      },
      {
        name: "sidechain transcript",
        includeSidechain: true,
        extra: [manualCompactBoundary({ isSidechain: true }), compactSummaryRow("b", { isSidechain: true })],
      },
      {
        name: "real /rewind branch",
        extra: [
          line({
            type: "user",
            uuid: "u-rewind",
            parentUuid: "root",
            sessionId: SESSION_ID,
            isSidechain: false,
            timestamp: "2026-12-22T13:39:05.000Z",
            message: { role: "user", content: "Rewound branch" },
          }),
        ],
      },
      {
        name: "new explicit root user entry",
        extra: [
          line({
            type: "user",
            uuid: "u-new-root",
            parentUuid: null,
            sessionId: SESSION_ID,
            isSidechain: false,
            timestamp: "2026-12-22T13:39:05.000Z",
            message: { role: "user", content: "Unrelated root" },
          }),
        ],
      },
    ];

    for (const tc of cases) {
      const opts = tc.includeSidechain ? { includeSidechain: true } : undefined;
      const parser = createClaudeIncrementalParser(`claude:${tc.name}`, opts);
      const path = `/tmp/${tc.name}.jsonl`;
      const state = parser.createState({ path });
      const base = preCompactTurn();
      parser.fold(state, base, 0, { path, updatedAt: UPDATED_AT });
      const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });

      parser.fold(state, tc.extra, base.length, { path, updatedAt: UPDATED_AT });
      const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(s2.extendsPrevious!(s1 as never), tc.name).toBe(false);
    }

    // Missing sessionId on preceding node also refuses fallback.
    const noPriorSession = [
      line({
        type: "user",
        uuid: "root",
        parentUuid: null,
        isSidechain: false,
        message: { role: "user", content: "No sessionId" },
      }),
      line({
        type: "assistant",
        uuid: "tail",
        parentUuid: "root",
        isSidechain: false,
        message: { id: "m1", role: "assistant", content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn" },
      }),
      manualCompactBoundary(),
      compactSummaryRow("b"),
    ];
    expect(parseClaudeSnapshot(noPriorSession, "claude:no-prior-sid").chainIds).toEqual(["b", "summary"]);
  });

  it("refuses synthetic manual-compact linking after file truncation/rewrite while allowing benign mtime bumps", async () => {
    const file = join(dir, "rewrite-compact.jsonl");
    const base = preCompactTurn();
    await writeFile(file, `${base.join("\n")}\n`);

    const reader = openClaudeTranscript({ path: file, nativeSessionKey: SESSION_ID, resolved: true }, { pollMs: 20 });
    try {
      const s1 = await reader.snapshot();
      expect(s1.chainIds).toEqual(["root", "tail"]);

      // Atomic file replacement introducing a synthetic manual-compact link MUST NOT extend s1.
      const tmp = join(dir, "rewrite-compact.tmp");
      await writeFile(tmp, `${[...base, manualCompactBoundary(), compactSummaryRow("b")].join("\n")}\n`);
      await rename(tmp, file);
      const sRewritten = await reader.snapshot();
      expect(sRewritten.extendsPrevious(s1)).toBe(false);

      // Benign mtime bump on the already-observed file without adding a new synthetic link stays valid.
      const future = new Date(Date.now() + 5000);
      await utimes(file, future, future);
      const sTouched = await reader.snapshot();
      expect(sTouched.extendsPrevious(sRewritten)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("treats compact_boundary with parentUuid: null as an explicit root on a 1-entry transcript (#565)", async () => {
    const singleRoot = [preCompactTurn()[0]!];

    // 1. Disconnected auto-compact / cross-session boundary directly after a single explicit root
    //    must enter tree mode (`explicitRootCount >= 2`) and refuse to extend `root`.
    for (const tc of [
      {
        name: "1-entry auto compact",
        boundary: manualCompactBoundary({ compactMetadata: { trigger: "auto", preTokens: 20000 } }),
      },
      {
        name: "1-entry cross-session compact",
        boundary: manualCompactBoundary({ sessionId: "other-session" }),
      },
    ]) {
      const parser = createClaudeIncrementalParser(`claude:${tc.name}`);
      const path = `/tmp/${tc.name}.jsonl`;
      const state = parser.createState({ path });
      parser.fold(state, singleRoot, 0, { path, updatedAt: UPDATED_AT });
      const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(s1.chainIds, tc.name).toEqual(["root"]);

      parser.fold(state, [tc.boundary], singleRoot.length, { path, updatedAt: UPDATED_AT });
      const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      expect(s2.chainIds, tc.name).toEqual(["b"]);
      expect(s2.extendsPrevious!(s1 as never), tc.name).toBe(false);
      expect(comparableSnapshot(s2), tc.name).toEqual(
        comparableSnapshot(parseClaudeSnapshot([...singleRoot, tc.boundary], `claude:${tc.name}`, UPDATED_AT)),
      );
    }

    // 2. File rewrite introducing a manual compact boundary right after a single explicit root
    //    must record `syntheticCompactUuids` and refuse to extend across the rewrite.
    const file = join(dir, "rewrite-1-entry.jsonl");
    await writeFile(file, `${singleRoot.join("\n")}\n`);
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: SESSION_ID, resolved: true }, { pollMs: 20 });
    try {
      const s1 = await reader.snapshot();
      expect(s1.chainIds).toEqual(["root"]);

      const tmp = join(dir, "rewrite-1-entry.tmp");
      await writeFile(tmp, `${[...singleRoot, manualCompactBoundary()].join("\n")}\n`);
      await rename(tmp, file);
      const sRewritten = await reader.snapshot();
      expect(sRewritten.chainIds).toEqual(["root", "b"]);
      expect(sRewritten.extendsPrevious(s1)).toBe(false);
    } finally {
      reader.close();
    }
  });
});

describe("Claude manual /compact success stdout turn completion (#546 item 2)", () => {
  it("ends the turn on ANSI-wrapped <local-command-stdout> linked by parentUuid to /compact across incremental polls", () => {
    const parser = createClaudeIncrementalParser("claude:compact-end");
    const path = "/tmp/compact-end.jsonl";
    const state = parser.createState({ path });

    const poll1 = [
      manualCompactBoundary({ logicalParentUuid: null }),
      compactSummaryRow("b"),
      compactCaveatRow("summary"),
      compactCommandRow("caveat", "focus on tests", "cmd-compact"),
    ];
    parser.fold(state, poll1, 0, { path, updatedAt: UPDATED_AT });
    const s1 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    expect(s1.turnState).toBe("idle");
    expect(s1.lastTurnEnd).toBeUndefined();
    expect(s1.lastTurnEndId).toBeUndefined();

    const poll2 = [
      compactStdoutRow("cmd-compact"),
      // Real Claude Code 2.1.352 post-compact attachment rows must preserve the recorded turn end.
      line({
        type: "attachment",
        uuid: "att-post-1",
        parentUuid: "out-compact",
        sessionId: SESSION_ID,
        isSidechain: false,
        timestamp: "2026-12-22T13:39:09.950Z",
        attachment: { type: "environment" },
      }),
    ];
    parser.fold(state, poll2, poll1.length, { path, updatedAt: UPDATED_AT });
    const s2 = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
    expect(s2.turnState).toBe("idle");
    expect(s2.lastTurnEnd).toBe("completed");
    expect(s2.lastTurnEndId).toBe("out-compact");

    // Full vs incremental exact parity.
    const full = parseClaudeSnapshot([...poll1, ...poll2], "claude:compact-end", UPDATED_AT);
    expect(comparableSnapshot(s2)).toEqual(comparableSnapshot(full));
  });

  it("ends the turn when PreCompact hook output after the first line contains 'failed' or 'error' (#565)", () => {
    const hookSuccessCases: Array<{ name: string; outRow: string; expectedId: string }> = [
      {
        name: "real CLI 2.1.353 PreCompact hook stdout containing 'failed'",
        outRow: compactStdoutRow(
          "cmd-compact",
          "<local-command-stdout>\u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m\nPreCompact [echo lint: 0 failed] completed successfully: lint: 0 failed</local-command-stdout>",
          "out-hook-failed",
        ),
        expectedId: "out-hook-failed",
      },
      {
        name: "CRLF and leading whitespace with 'error' on later line",
        outRow: compactStdoutRow(
          "cmd-compact",
          "<local-command-stdout>\r\n  \u001b[2mCompacted (ctrl+o to see full summary)\u001b[22m  \r\nPreCompact [check] completed successfully: 0 error(s)\r\n</local-command-stdout>",
          "out-hook-crlf-error",
        ),
        expectedId: "out-hook-crlf-error",
      },
      {
        name: "system local_command variant with PreCompact hook 'failed' on line 2",
        outRow: line({
          type: "system",
          subtype: "local_command",
          uuid: "out-sys-hook",
          parentUuid: "cmd-compact",
          sessionId: SESSION_ID,
          isSidechain: false,
          commandRun: { command: "compact", args: "" },
          content:
            "<local-command-stdout>Conversation compacted\nPreCompact [lint] completed successfully: 0 failed, 0 error</local-command-stdout>",
        }),
        expectedId: "out-sys-hook",
      },
    ];

    for (const tc of hookSuccessCases) {
      const parser = createClaudeIncrementalParser(`claude:${tc.name}`);
      const path = `/tmp/${tc.name}.jsonl`;
      const state = parser.createState({ path });
      const base = [
        manualCompactBoundary({ logicalParentUuid: null }),
        compactSummaryRow("b"),
        compactCaveatRow("summary"),
        compactCommandRow("caveat", "", "cmd-compact"),
      ];
      parser.fold(state, base, 0, { path, updatedAt: UPDATED_AT });
      parser.fold(state, [tc.outRow], base.length, { path, updatedAt: UPDATED_AT });
      const inc = parser.toSnapshot(state, { path, updatedAt: UPDATED_AT });
      const full = parseClaudeSnapshot([...base, tc.outRow], `claude:${tc.name}`, UPDATED_AT);
      expect(inc.lastTurnEnd, tc.name).toBe("completed");
      expect(inc.lastTurnEndId, tc.name).toBe(tc.expectedId);
      expect(comparableSnapshot(inc), tc.name).toEqual(comparableSnapshot(full));
    }

    // Failure words on the FIRST line must still be rejected even when starting with "Compacted".
    const firstLineFailures = [
      compactStdoutRow("cmd-compact", "<local-command-stdout>Compacted failed: timeout</local-command-stdout>", "fail-l1-a"),
      compactStdoutRow(
        "cmd-compact",
        "<local-command-stdout>Compacted with error: incomplete summary</local-command-stdout>",
        "fail-l1-b",
      ),
      line({
        type: "system",
        subtype: "local_command",
        uuid: "fail-outcome",
        parentUuid: "cmd-compact",
        sessionId: SESSION_ID,
        isSidechain: false,
        commandRun: { command: "compact", args: "" },
        commandOutcome: { kind: "failed" },
        content: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>",
      }),
    ];
    for (const badRow of firstLineFailures) {
      const snap = parseClaudeSnapshot(
        [compactCaveatRow(null as never), compactCommandRow("caveat"), badRow],
        "claude:first-line-fail",
      );
      expect(snap.lastTurnEnd).toBeUndefined();
      expect(snap.lastTurnEndId).toBeUndefined();
    }
  });

  it("does not end a turn on auto compaction, failed stderr, back-to-back no-op stdout, or mismatched parentUuid", () => {
    // 1. Auto compaction only
    const autoSnap = parseClaudeSnapshot(
      [
        manualCompactBoundary({ logicalParentUuid: null, compactMetadata: { trigger: "auto", preTokens: 30000 } }),
        compactSummaryRow("b"),
      ],
      "claude:auto-only",
    );
    expect(autoSnap.lastTurnEnd).toBeUndefined();
    expect(autoSnap.lastTurnEndId).toBeUndefined();

    // 2. Real 2.1.352 failed empty-session / API-400 stderr outputs
    const failedCases = [
      line({
        type: "system",
        subtype: "local_command",
        uuid: "fail-empty",
        parentUuid: "cmd-compact",
        sessionId: SESSION_ID,
        isSidechain: false,
        commandRun: { command: "compact", args: "" },
        commandOutcome: { kind: "failed" },
        content: "<local-command-stderr>Error: No messages to compact</local-command-stderr>",
      }),
      line({
        type: "system",
        subtype: "local_command",
        uuid: "fail-400",
        parentUuid: "cmd-compact",
        sessionId: SESSION_ID,
        isSidechain: false,
        commandRun: { command: "compact", args: "" },
        commandOutcome: { kind: "failed" },
        content: "<local-command-stderr>Error during compaction: API Error: 400 Simulated failure</local-command-stderr>",
      }),
      // 3. Real 2.1.352 back-to-back /compact no-op stdout (uses <local-command-stdout> without "Compacted")
      line({
        type: "system",
        subtype: "local_command",
        uuid: "noop-b2b",
        parentUuid: "cmd-compact",
        sessionId: SESSION_ID,
        isSidechain: false,
        commandRun: { command: "compact", args: "" },
        content: "<local-command-stdout>Not enough messages to compact.</local-command-stdout>",
      }),
      // 4. Failed text inside user <local-command-stdout>
      compactStdoutRow("cmd-compact", "<local-command-stdout>Error: failed to compact</local-command-stdout>", "fail-user-out"),
    ];
    for (const badOut of failedCases) {
      const snap = parseClaudeSnapshot([compactCaveatRow(null as never), compactCommandRow("caveat"), badOut], "claude:bad");
      expect(snap.lastTurnEnd).toBeUndefined();
      expect(snap.lastTurnEndId).toBeUndefined();
    }

    // 5. Mismatched parentUuid (pointing to caveat or /cost instead of /compact)
    const wrongParentToCaveat = parseClaudeSnapshot(
      [compactCaveatRow(null as never), compactCommandRow("caveat"), compactStdoutRow("caveat")],
      "claude:wrong-parent",
    );
    expect(wrongParentToCaveat.lastTurnEnd).toBeUndefined();
    expect(wrongParentToCaveat.lastTurnEndId).toBeUndefined();

    const otherCmd = line({
      type: "user",
      uuid: "cmd-cost",
      parentUuid: "caveat",
      sessionId: SESSION_ID,
      isSidechain: false,
      message: { role: "user", content: "<command-name>/cost</command-name>\n<command-message>cost</command-message>" },
    });
    const wrongCmdSnap = parseClaudeSnapshot(
      [compactCaveatRow(null as never), otherCmd, compactStdoutRow("cmd-cost")],
      "claude:wrong-cmd",
    );
    expect(wrongCmdSnap.lastTurnEnd).toBeUndefined();
    expect(wrongCmdSnap.lastTurnEndId).toBeUndefined();

    // 6. Human-origin prompt quoting literal <local-command-stdout> must not end a turn
    const humanQuotedOut = compactStdoutRow("cmd-compact", undefined, "human-out", {
      origin: { kind: "human" },
      turnOrigin: "human",
    });
    const humanSnap = parseClaudeSnapshot(
      [compactCaveatRow(null as never), compactCommandRow("caveat"), humanQuotedOut],
      "claude:human-quote",
    );
    expect(humanSnap.lastTurnEnd).toBeUndefined();
    expect(humanSnap.lastTurnEndId).toBeUndefined();
  });

  it("maintains full vs incremental parity across 1-line increments for full manual /compact lifecycle", () => {
    const lines = [
      ...preCompactTurn(),
      manualCompactBoundary({ logicalParentUuid: "missing" }),
      compactSummaryRow("b"),
      compactCaveatRow("summary"),
      compactCommandRow("caveat", "", "cmd-compact"),
      compactStdoutRow("cmd-compact"),
      line({
        type: "attachment",
        uuid: "att-1",
        parentUuid: "out-compact",
        sessionId: SESSION_ID,
        isSidechain: false,
        attachment: { type: "model" },
      }),
      line({
        type: "user",
        uuid: "u-post",
        parentUuid: "att-1",
        sessionId: SESSION_ID,
        isSidechain: false,
        message: { role: "user", content: "Continue after compact" },
      }),
      line({
        type: "assistant",
        uuid: "a-post",
        parentUuid: "u-post",
        sessionId: SESSION_ID,
        isSidechain: false,
        message: { id: "msg-2", role: "assistant", content: [{ type: "text", text: "Ready." }], stop_reason: "end_turn" },
      }),
    ];

    const parser = createClaudeIncrementalParser("claude:parity");
    const path = "/tmp/compact-parity.jsonl";
    const state = parser.createState({ path });
    for (let i = 0; i < lines.length; i++) {
      parser.fold(state, [lines[i]!], i, { path, updatedAt: UPDATED_AT });
      const inc = comparableSnapshot(parser.toSnapshot(state, { path, updatedAt: UPDATED_AT }));
      const full = comparableSnapshot(parseClaudeSnapshot(lines.slice(0, i + 1), "claude:parity", UPDATED_AT));
      expect(inc, `prefix ${i + 1}`).toEqual(full);
    }
  });

  it("completes a live MuxHarnessSession /compact turn cleanly without freezing or editing live-session.ts", async () => {
    const home = join(dir, "home");
    const cwd = join(dir, "cwd");
    const projectDir = join(home, ".claude", "projects", encodeClaudeCwd(cwd));
    await mkdir(projectDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    const file = join(projectDir, `${SESSION_ID}.jsonl`);
    await writeFile(file, `${preCompactTurn().join("\n")}\n`);

    const agent: AgentInfo = {
      terminal_id: "tmux:%1",
      pane_id: "tmux:%1",
      agent: "claude",
      name: "claude-compact",
      agent_status: "idle",
      agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: SESSION_ID },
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
          nativeSessionKey: SESSION_ID,
          ref: { source: "tmux:claude", agent: "claude", kind: "id", value: SESSION_ID },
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
    const session = new MuxHarnessSession("s-compact", bindingOf(agent, adapter), {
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
    expect(session.state.outcome).toBe("active");

    // User sends /compact from Paseo.
    const compactPrompt: ProviderPrompt = {
      clientMessageId: "m-compact",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "/compact" }] },
    };
    await session.prompt(compactPrompt);
    expect(session.state.tracker.activeTurn).not.toBeNull();

    // Poll 1: manual compact boundary with missing logicalParentUuid + summary + caveat + /compact command.
    await appendFile(
      file,
      `${[manualCompactBoundary(), compactSummaryRow("b"), compactCaveatRow("summary"), compactCommandRow("caveat")].join("\n")}\n`,
    );
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).not.toBeNull();

    // Poll 2: ANSI-wrapped success stdout arrives -> observeNativeTurnEnd completes the turn immediately
    // (long before the 60s transcriptIdleSettleMs safety valve!).
    await appendFile(file, `${compactStdoutRow("cmd-compact")}\n`);
    await session.live.reconcile();
    expect(session.state.outcome).toBe("active");
    expect(session.state.tracker.activeTurn).toBeNull();
    const completed = events.filter((e) => e.type === "session.turn" && e.state === "completed");
    expect(completed).toHaveLength(1);
    expect(events.some((e) => e.type === "session.notice" && e.notice.title === "The native conversation branched")).toBe(
      false,
    );
  });
});
