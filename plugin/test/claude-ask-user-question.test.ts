import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { ApprovalController } from "../server/approvals.js";
import { buildDecisionRow, buildPermissionRequest, parsePermissionDecision } from "../server/approvals-cards.js";
import { summarizePendingDecision } from "../server/approvals-summary.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { hasClaudeQuestionDialogOnScreen, parseClaudeQuestionDialog } from "../server/harness/claude/ask-user-question-parse.js";
import { createClaudeTuiDecisionSupport } from "../server/harness/claude/ask-user-question-support.js";
import {
  clearClaudeQuestionTranscriptCache,
  extractPendingAskUserQuestion,
  matchScreenWithTranscriptQuestion,
  readPendingClaudeTranscriptQuestion,
} from "../server/harness/claude/ask-user-question-transcript.js";
import { hasClaudePanelMarker } from "../server/harness/claude/panel-markers.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import type { ApprovalContext, ConfigTarget, PendingQuestion } from "../server/harness/types.js";
import { classifyTmuxScreenStatus, detectTmuxScreenStatus } from "../server/tmux/detect.js";
import { mockBackendRequest } from "./fake-backend.js";
import { loadRecordedTuiSequence } from "./support/tui-replay.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");

function readClaudeFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, "claude", `${name}.screen.txt`), "utf8");
}

function makeSupportContext(opts: {
  screen: () => string;
  status?: () => "blocked" | "idle" | "working";
  terminalId?: string;
  cwd?: string;
  host?: { home: string; env: Record<string, string | undefined> };
  terminalAttach?: boolean;
}) {
  const sentKeys: unknown[] = [];
  const ac = new AbortController();
  const terminalId = opts.terminalId ?? "tmux:%1";
  const request = mockBackendRequest(async (method, params) => {
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: terminalId, text: opts.screen() } };
    if (method === "pane.guarded_send_keys" || method === "pane.send_keys") {
      sentKeys.push({ method, params });
      return { type: "ok", mode: "best-effort" };
    }
    return {};
  });
  const ctx = (): ApprovalContext => ({
    pane: { terminalId, paneId: () => terminalId, request, signal: ac.signal },
    status: opts.status ? opts.status() : "blocked",
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.host ? { host: opts.host } : {}),
    capabilities: { terminalAttach: opts.terminalAttach ?? true, ansiScreenRead: false, guardedWrite: "best-effort", closePane: true, processIdentity: { local: true, remote: false } },
  });
  const target: ConfigTarget = { pid: 4242, ref: { kind: "id", value: "sess-12345" }, instanceId: "4242@1" };
  return { ctx, target, signal: ac.signal, sentKeys, request };
}

function makeApprovalControllerRig(opts: {
  screen: () => string;
  status: () => "blocked" | "idle" | "working";
  terminalAttach?: boolean;
  cwd?: string;
  host?: { home: string; env: Record<string, string | undefined> };
}) {
  const support = createClaudeTuiDecisionSupport({});
  const { request, sentKeys } = makeSupportContext({
    screen: opts.screen,
    status: opts.status,
    terminalAttach: opts.terminalAttach,
    cwd: opts.cwd,
    host: opts.host,
  });
  const events: ProviderEvent[] = [];
  const answered: Array<{ id: string; response: unknown }> = [];
  const ac = new AbortController();
  const binding = {
    harness: "claude",
    terminalId: "tmux:%1",
    cwd: opts.cwd ?? "/tmp/pmx-workspace",
    occupant: { pid: 4242, instanceId: "4242@1" },
    sessionRef: { kind: "id" as const, value: "sess-12345" },
    decisions: [] as Array<{ id: string; data: unknown }>,
  };
  const session = {
    sessionId: "paseo-sess-1",
    signal: ac.signal,
    lazySessionRef: false,
    adapter: { id: "claude", label: "Claude Code", ...support },
    state: { binding, get status() { return opts.status(); }, connected: true, outcome: "active" },
    observation: { terminalId: "tmux:%1", paneId: () => "tmux:%1", request, signal: ac.signal },
    deps: {
      host: opts.host,
      capabilities: () => ({ terminalAttach: opts.terminalAttach ?? true, ansiScreenRead: false, guardedWrite: "best-effort" as const, closePane: true, processIdentity: { local: true, remote: false } }),
      answerPermission: async (id: string, response: unknown) => { answered.push({ id, response }); },
      sleep: async () => {},
    },
    emit: (ev: ProviderEvent) => { events.push(ev); },
    persist: () => {},
    generation: 1,
    current: () => true,
    isAborted: false,
    live: { reconcile: async () => {} },
  };
  const controller = new ApprovalController(session as never);
  return { controller, events, answered, binding, sentKeys };
}

describe("Claude AskUserQuestion screen parser (real captured fixtures)", () => {
  it("parses all 6 real captured static question-* fixtures accurately", () => {
    const single = parseClaudeQuestionDialog(readClaudeFixture("question-single-select"));
    expect(single).not.toBeNull();
    expect(single).toMatchObject({
      header: "Database",
      question: "Which database should we use for local storage?",
      multiQuestion: false,
      multiSelect: false,
      isSubmitTab: false,
      highlightedIndex: 1,
      ambiguousCursor: false,
      cursorOnSynthetic: false,
      truncated: false,
      navigable: true,
    });
    expect(single!.options.map((o) => [o.index, o.label, o.highlighted, o.synthetic])).toEqual([
      [1, "SQLite", true, false],
      [2, "PostgreSQL", false, false],
      [3, "DuckDB", false, false],
      [4, "Type something else", false, true],
    ]);
    expect(single!.options[0]!.continuationLines).toEqual(["Lightweight embedded database stored in a single file"]);

    const wrapped = parseClaudeQuestionDialog(readClaudeFixture("question-wrapped"));
    expect(wrapped).not.toBeNull();
    expect(wrapped!.header).toBe("Migration");
    expect(wrapped!.question).toBe(
      "Which schema migration strategy should we apply across the primary database and read replicas while keeping zero-downtime backwards compatibility with running workers?",
    );
    expect(wrapped!.truncated).toBe(false);
    expect(wrapped!.navigable).toBe(true);
    expect(wrapped!.options).toHaveLength(3);
    expect(wrapped!.options[0]!.continuationLines[0]).toBe("verification and checksum validation");

    const overflow = parseClaudeQuestionDialog(readClaudeFixture("question-overflow"));
    expect(overflow).not.toBeNull();
    expect(overflow).toMatchObject({
      header: "Database",
      truncated: true,
      truncationReason: "screen_cutoff",
      navigable: false,
    });

    const multiQ = parseClaudeQuestionDialog(readClaudeFixture("question-multi-question"));
    expect(multiQ).not.toBeNull();
    expect(multiQ).toMatchObject({ multiQuestion: true, isSubmitTab: false, navigable: false });

    const multiSel = parseClaudeQuestionDialog(readClaudeFixture("question-multi-select"));
    expect(multiSel).not.toBeNull();
    expect(multiSel).toMatchObject({ multiSelect: true, navigable: false });
    expect(multiSel!.options.map((o) => [o.label, o.checked, o.synthetic])).toEqual([
      ["Logging", false, false],
      ["Metrics", false, false],
      ["Tracing", false, false],
      ["Type something else", false, true],
    ]);

    const other = parseClaudeQuestionDialog(readClaudeFixture("question-other-cursor"));
    expect(other).not.toBeNull();
    expect(other).toMatchObject({ highlightedIndex: 4, cursorOnSynthetic: true, navigable: false });
  });

  it("keeps key and optionsKey invariant across cursor moves in all 4 real interactive sequences and returns null after Enter/Esc", () => {
    const navAnswer = loadRecordedTuiSequence("claude", "question-single-nav-answer");
    const openNav = navAnswer.steps.slice(0, 4).map((s) => parseClaudeQuestionDialog(s.screen));
    expect(openNav.every((p) => p !== null)).toBe(true);
    expect(openNav.map((p) => p!.highlightedIndex)).toEqual([1, 2, 1, 2]);
    for (const p of openNav.slice(1)) {
      expect(p!.key).toBe(openNav[0]!.key);
      expect(p!.optionsKey).toBe(openNav[0]!.optionsKey);
    }
    expect(parseClaudeQuestionDialog(navAnswer.steps[4]!.screen)).toBeNull();

    const escSeq = loadRecordedTuiSequence("claude", "question-single-esc");
    expect(parseClaudeQuestionDialog(escSeq.steps[0]!.screen)?.highlightedIndex).toBe(1);
    expect(parseClaudeQuestionDialog(escSeq.steps[1]!.screen)).toBeNull();

    const otherEsc = loadRecordedTuiSequence("claude", "question-single-other-esc");
    const openOther = otherEsc.steps.slice(0, 4).map((s) => parseClaudeQuestionDialog(s.screen));
    expect(openOther.map((p) => [p!.highlightedIndex, p!.cursorOnSynthetic])).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, true],
    ]);
    for (const p of openOther.slice(1)) {
      expect(p!.key).toBe(openOther[0]!.key);
      expect(p!.optionsKey).toBe(openOther[0]!.optionsKey);
    }
    expect(parseClaudeQuestionDialog(otherEsc.steps[4]!.screen)).toBeNull();

    const multiFlow = loadRecordedTuiSequence("claude", "question-multi-question-flow");
    expect(parseClaudeQuestionDialog(multiFlow.steps[0]!.screen)).toMatchObject({ multiQuestion: true, isSubmitTab: false, navigable: false });
    expect(parseClaudeQuestionDialog(multiFlow.steps[1]!.screen)).toMatchObject({ multiQuestion: true, isSubmitTab: false, navigable: false });
    expect(parseClaudeQuestionDialog(multiFlow.steps[2]!.screen)).toMatchObject({ multiQuestion: true, isSubmitTab: true, navigable: false });
    expect(parseClaudeQuestionDialog(multiFlow.steps[3]!.screen)).toBeNull();
  });

  it("handles whole-dialog top scroll-off (`↑ N more lines`) and classifies tall AskUserQuestion as blocked (not working)", () => {
    const tallOverflow = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Architecture",
      "",
      "  │ Which deployment architecture should we adopt?",
      "  ❯ 1. Active-active multi-region",
      ...Array.from({ length: 10 }, (_, i) => `       Description line ${i + 1} explaining active-active consensus details`),
      "    2. Primary-replica with caches",
      ...Array.from({ length: 10 }, (_, i) => `       Replica description line ${i + 1} explaining read cache behavior`),
      "    ↓ 3 more",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", tallOverflow)).toBe("blocked");
    expect(classifyTmuxScreenStatus("claude", tallOverflow)).toEqual({ status: "blocked", rule: "selection_menu" });
    expect(parseClaudeQuestionDialog(tallOverflow)).toMatchObject({ truncated: true, truncationReason: "screen_cutoff", navigable: false });

    const topCutOff = [
      "  │ Which deployment architecture should we adopt?",
      "  ❯ 1. Active-active multi-region",
      ...Array.from({ length: 10 }, (_, i) => `       Description line ${i + 1}`),
      "    2. Primary-replica with caches",
      "    3. Type something else",
      " ↑ 2 more lines",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", topCutOff)).toBe("blocked");
    expect(parseClaudeQuestionDialog(topCutOff)).toMatchObject({ truncated: true, truncationReason: "screen_cutoff", navigable: false });
  });
});

describe("Strict mutual exclusion (approvals vs AskUserQuestion vs panels)", () => {
  it("never classifies any non-question checked-in TUI fixture (claude, codex, agy, pi) as an AskUserQuestion", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "manifest.json"), "utf8")) as {
      fixtures: Array<{ agent: string; scenario: string; screenFile: string }>;
      sequences?: Array<{ agent: string; scenario: string; metaFile: string }>;
    };
    for (const entry of manifest.fixtures) {
      if (entry.agent === "claude" && entry.scenario.startsWith("question-")) continue;
      const screen = fs.readFileSync(path.join(FIXTURES_DIR, entry.screenFile), "utf8");
      expect(parseClaudeQuestionDialog(screen), `${entry.screenFile} raw`).toBeNull();
      expect(parseClaudeQuestionDialog(stripAnsi(screen)), `${entry.screenFile} plain`).toBeNull();
    }
    for (const seq of manifest.sequences ?? []) {
      if (seq.agent === "claude" && seq.scenario.startsWith("question-")) continue;
      const meta = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, seq.metaFile), "utf8")) as {
        steps: Array<{ screenFile: string }>;
      };
      for (const step of meta.steps) {
        const screen = fs.readFileSync(path.join(FIXTURES_DIR, step.screenFile), "utf8");
        expect(parseClaudeQuestionDialog(screen), step.screenFile).toBeNull();
      }
    }
  });

  it("classifies a `Do you want to ...?` AskUserQuestion as a question (never an approval or closable panel)", async () => {
    const doYouWantQuestion = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Database",
      "",
      "  Do you want to use Postgres?",
      "  ❯ 1. Yes, use Postgres",
      "       Configure PostgreSQL connection pool",
      "    2. No, keep SQLite",
      "       Keep the embedded SQLite database",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");

    expect(hasClaudeQuestionDialogOnScreen(doYouWantQuestion)).toBe(true);
    expect(hasClaudePanelMarker(doYouWantQuestion)).toBe(false);

    const support = createClaudeTuiDecisionSupport({});
    const { ctx, target, signal } = makeSupportContext({ screen: () => doYouWantQuestion });
    const snap = await support.snapshotApprovals!(target, null, signal, ctx());
    expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
    const pending = snap !== "unsupported" ? snap.pending[0]! : null;
    expect(pending?.kind).toBe("question");
    if (pending?.kind === "question") {
      expect(pending.toolName).toBe("AskUserQuestion");
      expect(pending.questions[0]?.question).toBe("Do you want to use Postgres?");
    }
  });

  it("rejects approval chrome (`tab to amend`, `Bash command` header, trust dialog) and stale Ask above a live composer", () => {
    const withAmend = `${readClaudeFixture("question-single-select")}\n  tab to amend`;
    expect(parseClaudeQuestionDialog(withAmend)).toBeNull();

    const withApprovalHeader = [
      "  Bash command",
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Fake",
      "  ❯ 1. Yes",
      "    2. No",
    ].join("\n");
    expect(parseClaudeQuestionDialog(withApprovalHeader)).toBeNull();

    const staleAboveComposer = [
      readClaudeFixture("question-single-select"),
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\n");
    expect(parseClaudeQuestionDialog(staleAboveComposer)).toBeNull();
  });
});

describe("Claude AskUserQuestion transcript extraction & matching", () => {
  const sampleToolUse = {
    type: "assistant",
    uuid: "u-ask-1",
    parentUuid: null,
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [
        {
          type: "tool_use",
          id: "toolu_ask_1",
          name: "AskUserQuestion",
          input: {
            questions: [
              {
                question: "Which database should we use for local storage?",
                header: "Database",
                options: [
                  { label: "SQLite", description: "Lightweight embedded database stored in a single file" },
                  { label: "PostgreSQL", description: "Full-featured relational database server" },
                  { label: "DuckDB", description: "In-process analytical SQL database" },
                ],
                multiSelect: false,
              },
            ],
          },
        },
      ],
    },
  };

  it("extracts unique pending AskUserQuestion and clears on tool_result, Esc interrupt, or ambiguity (>1 pending)", () => {
    const open = extractPendingAskUserQuestion(JSON.stringify(sampleToolUse));
    expect(open.status).toBe("found");
    if (open.status === "found") {
      expect(open.pending.toolUseId).toBe("toolu_ask_1");
      const matched = matchScreenWithTranscriptQuestion(
        parseClaudeQuestionDialog(readClaudeFixture("question-single-select"))!,
        open.pending,
      );
      expect(matched.matched).toBe(true);
    }

    const answeredJsonl = [
      JSON.stringify(sampleToolUse),
      JSON.stringify({
        type: "user", uuid: "u-ans-1", parentUuid: "u-ask-1",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_ask_1", content: "answered" }] },
      }),
    ].join("\n");
    expect(extractPendingAskUserQuestion(answeredJsonl)).toEqual({ status: "none" });

    const escJsonl = [
      JSON.stringify(sampleToolUse),
      JSON.stringify({
        type: "user", uuid: "u-int-1", parentUuid: "u-ask-1",
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] },
      }),
    ].join("\n");
    expect(extractPendingAskUserQuestion(escJsonl)).toEqual({ status: "none" });

    const twoPendingJsonl = [
      JSON.stringify(sampleToolUse),
      JSON.stringify({
        ...sampleToolUse, uuid: "u-ask-2", parentUuid: "u-ask-1",
        message: { ...sampleToolUse.message, content: [{ ...sampleToolUse.message.content[0], id: "toolu_ask_2" }] },
      }),
    ].join("\n");
    expect(extractPendingAskUserQuestion(twoPendingJsonl)).toEqual({ status: "ambiguous" });
  });

  it("matches wrapped option labels from question-wrapped fixture against transcript and skips remote panes", async () => {
    const wrappedParsed = parseClaudeQuestionDialog(readClaudeFixture("question-wrapped"))!;
    const match = matchScreenWithTranscriptQuestion(wrappedParsed, {
      toolUseId: "toolu_wrap",
      questions: [
        {
          question:
            "Which schema migration strategy should we apply across the primary database and read replicas while keeping zero-downtime backwards compatibility with running workers?",
          header: "Migration",
          options: [
            {
              label:
                "Expand-and-contract dual-write rollout across two coordinated releases with automated row-level backfill verification and checksum validation",
              description: "Add nullable columns first...",
            },
            {
              label: "Shadow table rebuild with online trigger replication and atomic metadata rename during low traffic",
              description: "Create a clean destination table...",
            },
          ],
          multiSelect: false,
        },
      ],
    });
    expect(match.matched).toBe(true);

    // Remote pane MUST fail closed with status "remote" without reading local disk.
    const remoteRes = await readPendingClaudeTranscriptQuestion({
      paneId: "hc:box/t1",
      ref: { kind: "id", value: "sess-remote" },
      cwd: "/tmp/pmx-workspace",
    });
    expect(remoteRes).toEqual({ status: "remote" });

    // Local confined JSONL read + cache hit.
    clearClaudeQuestionTranscriptCache();
    const tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "pmx-qtx-")));
    try {
      const cwd = path.join(tmp, "repo");
      const claudeDir = path.join(tmp, ".claude");
      const projDir = path.join(claudeDir, "projects", encodeClaudeCwd(cwd));
      await fsp.mkdir(projDir, { recursive: true });
      await fsp.writeFile(path.join(projDir, "sess-local-1.jsonl"), `${JSON.stringify(sampleToolUse)}\n`);
      const localRes = await readPendingClaudeTranscriptQuestion({
        paneId: "tmux:%1",
        ref: { kind: "id", value: "sess-local-1" },
        cwd,
        host: { home: tmp, env: { CLAUDE_CONFIG_DIR: claudeDir } },
      });
      expect(localRes.status).toBe("found");
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Question capabilities, read-only refusal, terminal dismissal, and privacy isolation", () => {
  it("enforces adapter-declared capabilities while preserving legacy defaults", () => {
    const legacy: PendingQuestion = {
      id: "q-legacy", kind: "question", toolName: "ask",
      questions: [{ id: "1", question: "Pick one", header: "Choice", options: [{ label: "A" }, { label: "B" }], multi: false }],
      createdAt: "2026-12-19T00:00:00.000Z",
    };
    const builtLegacy = buildPermissionRequest(legacy, { canAttachTerminal: true });
    const legacyQ = (builtLegacy.request.input as { questions: Array<Record<string, unknown>> }).questions[0]!;
    expect(legacyQ).toMatchObject({ allowOther: true, allowEmpty: false, dismissLabel: "Chat instead" });
    expect(parsePermissionDecision({ native: legacy, request: builtLegacy.request, headers: builtLegacy.headers }, { behavior: "deny" })).toEqual({ type: "chat" });

    const strictSingle: PendingQuestion = {
      ...legacy,
      id: "q-strict",
      capabilities: { allowOther: false, allowEmpty: false, answerable: true, dismissLabel: null, dismissBehavior: "none" },
    };
    const builtStrict = buildPermissionRequest(strictSingle, { canAttachTerminal: true });
    const strictQ = (builtStrict.request.input as { questions: Array<Record<string, unknown>> }).questions[0]!;
    expect(strictQ.allowOther).toBe(false);
    expect(strictQ.dismissLabel).toBeUndefined();
    const card = { native: strictSingle, request: builtStrict.request, headers: builtStrict.headers };
    expect(parsePermissionDecision(card, { behavior: "deny" })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: { Choice: "Custom text" } } })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: { Choice: "A" } } })).toEqual({
      type: "answer",
      answers: [{ id: "1", selectedOptions: ["A"] }],
    });
  });

  it("refuses clicks on PR 1 read-only Claude question cards with zero keys sent and withdraws cleanly on terminal answer", async () => {
    const navAnswer = loadRecordedTuiSequence("claude", "question-single-nav-answer");
    let screen = navAnswer.steps[0]!.screen;
    let status: "blocked" | "idle" | "working" = "blocked";

    const rig = makeApprovalControllerRig({ screen: () => screen, status: () => status, terminalAttach: false });
    await rig.controller.initialPoll();

    const permEvent = rig.events.find((e) => e.type === "session.permission");
    expect(permEvent).toBeDefined();
    if (permEvent?.type === "session.permission") {
      expect(permEvent.request.kind).toBe("question");
      expect(permEvent.request.description).not.toContain("use Terminal from the chat input");
      const q = (permEvent.request.input as { questions: Array<Record<string, unknown>> }).questions[0]!;
      expect(q.allowOther).toBe(false);
      expect(q.dismissLabel).toBeUndefined();
      expect((permEvent.request.metadata as { mux: Record<string, unknown> }).mux.answerable).toBe(false);

      // Clicking Allow or Deny MUST refuse pre-write, send ZERO keys, re-emit card, and show warning notice.
      const beforeEvents = rig.events.length;
      await rig.controller.respond(permEvent.request.id, { behavior: "allow", updatedInput: { answers: { Database: "SQLite" } } });
      await rig.controller.respond(permEvent.request.id, { behavior: "deny" });
      expect(rig.sentKeys).toEqual([]);
      const notices = rig.events.slice(beforeEvents).filter((e) => e.type === "session.notice");
      expect(notices.length).toBeGreaterThanOrEqual(2);
    }

    // Terminal answers the question -> card withdraws as outcome: "withdrawn", source: "system" (never "paseo").
    screen = navAnswer.steps[4]!.screen;
    status = "idle";
    await rig.controller.initialPoll();
    expect(rig.binding.decisions).toHaveLength(1);
    expect(rig.binding.decisions[0]!.data).toMatchObject({
      kind: "question",
      outcome: "withdrawn",
      source: "system",
      title: "Question",
    });
    expect((rig.binding.decisions[0]!.data as Record<string, unknown>).answers).toBeUndefined();
    rig.controller.close();
  });

  it("isolates canary question/option text from overview summaries, DecisionRowData, and logs", async () => {
    const canaryQ = "CANARY_SECRET_QUESTION_XYZ987?";
    const canaryOpt = "CANARY_OPT_ALPHA_456";
    const canaryDesc = "CANARY_DESC_OMEGA_321";
    const canaryScreen = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Secret",
      "",
      `  ${canaryQ}`,
      `  ❯ 1. ${canaryOpt}`,
      `       ${canaryDesc}`,
      "    2. Safe fallback",
      "       No secret here",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");

    const capturedLogs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => { capturedLogs.push(args.join(" ")); });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => { capturedLogs.push(args.join(" ")); });
    try {
      let screen = canaryScreen;
      let status: "blocked" | "idle" = "blocked";
      const rig = makeApprovalControllerRig({ screen: () => screen, status: () => status, terminalAttach: true });
      await rig.controller.initialPoll();

      const pending = rig.controller.currentPendingDecision();
      expect(pending?.kind).toBe("question");

      // 1. Overview summary MUST use static string — zero canary text!
      const summary = summarizePendingDecision(pending!);
      expect(summary).toMatchObject({ kind: "question", summary: "Question awaiting answer" });
      expect(JSON.stringify(summary)).not.toContain("CANARY_");

      // 2. Refusing a click logs IDs/codes only — zero canary text!
      await rig.controller.respond(pending!.id, { behavior: "allow", updatedInput: { answers: { Secret: canaryOpt } } });
      expect(capturedLogs.join("\n")).not.toContain("CANARY_");

      // 3. DecisionRowData (even if answers were passed) MUST redact title and omit answers!
      const built = buildPermissionRequest(pending!, { canAttachTerminal: true });
      const row = buildDecisionRow(
        { native: pending!, request: built.request, headers: built.headers },
        "Claude Code",
        "answered",
        "paseo",
        { answer: [{ id: "q1", selectedOptions: [canaryOpt] }] },
      );
      expect(row.title).toBe("Question");
      expect(row.answers).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain("CANARY_");

      // 4. Withdrawn persisted row & timeline.item contain zero canary text!
      screen = "❯ ";
      status = "idle";
      await rig.controller.initialPoll();
      expect(JSON.stringify(rig.binding.decisions)).not.toContain("CANARY_");
      const timelineItems = rig.events.filter((e) => e.type === "timeline.item");
      expect(JSON.stringify(timelineItems)).not.toContain("CANARY_");
      rig.controller.close();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
