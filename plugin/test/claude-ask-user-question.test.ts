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

  it("detects AskUserQuestion with non-Vim EDITORs (real nano & VS Code fixtures) without panel or approval misclassification (A3)", async () => {
    for (const scenario of ["question-other-cursor-nano", "question-other-cursor-vscode"] as const) {
      const screen = readClaudeFixture(scenario);
      const parsed = parseClaudeQuestionDialog(screen);
      expect(parsed, scenario).not.toBeNull();
      expect(parsed, scenario).toMatchObject({
        header: "Database",
        question: "Which database should we use for local storage?",
        highlightedIndex: 4,
        cursorOnSynthetic: true,
        navigable: false,
      });
      // (1) Detected as AskUserQuestion
      expect(hasClaudeQuestionDialogOnScreen(screen), `${scenario} question`).toBe(true);
      // (2) NOT detected as a closable panel (Close panel would send Esc and cancel the turn)
      expect(hasClaudePanelMarker(screen), `${scenario} panel`).toBe(false);
      // (3) Does NOT produce a tool-approval card
      const support = createClaudeTuiDecisionSupport({});
      const { ctx, target, signal } = makeSupportContext({ screen: () => screen });
      const snap = await support.snapshotApprovals!(target, null, signal, ctx());
      expect(snap !== "unsupported" && snap.pending, `${scenario} pending`).toHaveLength(1);
      const pending = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(pending?.kind, `${scenario} kind`).toBe("question");
      if (pending?.kind === "question") {
        expect(pending.toolName, `${scenario} toolName`).toBe("AskUserQuestion");
      }
    }

    // Also accept multi-word editor names when user already typed custom text on the free-text row,
    // while keeping non-question panels/approvals and malformed empty editor names rejected.
    const typedSublime = readClaudeFixture("question-other-cursor-vscode")
      .replace("❯ 4. Type something else", "❯ 4. Custom free-text draft")
      .replace("ctrl+g to edit in VS Code", "ctrl+g to edit in Sublime Text");
    expect(parseClaudeQuestionDialog(typedSublime)).toMatchObject({
      highlightedIndex: 4,
      cursorOnSynthetic: true,
      navigable: false,
    });
    expect(hasClaudePanelMarker(typedSublime)).toBe(false);

    const emptyEditor = readClaudeFixture("question-other-cursor-nano").replace("edit in nano", "edit in   ");
    expect(parseClaudeQuestionDialog(emptyEditor)).toBeNull();

    const fakePanelWithEditorHint = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Export conversation",
      "  ❯ 1. Copy to clipboard",
      "    2. Save to file",
      "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in VS Code · esc to cancel",
    ].join("\n");
    expect(parseClaudeQuestionDialog(fakePanelWithEditorHint)).toBeNull();
    expect(hasClaudePanelMarker(fakePanelWithEditorHint)).toBe(true);

    const fakeApprovalWithEditorHint = [
      "  Bash command",
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Fake",
      "  ❯ 1. Yes",
      "    2. No",
      "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in nano · esc to cancel",
    ].join("\n");
    expect(parseClaudeQuestionDialog(fakeApprovalWithEditorHint)).toBeNull();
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

    const withNewTrustDialogCopy = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Workspace",
      "  Trust this folder?",
      "  ❯ 1. No, exit",
      "    2. Yes, I trust this folder",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    expect(parseClaudeQuestionDialog(withNewTrustDialogCopy)).toBeNull();
    expect(parseClaudeQuestionDialog(readClaudeFixture("trust-prompt"))).toBeNull();

    const staleAboveComposer = [
      readClaudeFixture("question-single-select"),
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\n");
    expect(parseClaudeQuestionDialog(staleAboveComposer)).toBeNull();

    // Finding #1 & #2: Scrollback AskUserQuestion or `❯ 1. ...` above real `/export` panel MUST NOT match
    // `parseClaudeQuestionDialog`, break `hasClaudePanelMarker`, or trigger `screen-blocked`.
    const slashExport = readClaudeFixture("slash-export-5.0s");
    const askAboveExport = `${readClaudeFixture("question-single-select")}\n${slashExport}`;
    expect(parseClaudeQuestionDialog(askAboveExport)).toBeNull();
    expect(hasClaudePanelMarker(askAboveExport)).toBe(true);

    const numberedPromptAboveExport = `❯ 1. First item\n  2. Second item\n${slashExport}`;
    expect(detectTmuxScreenStatus("claude", stripAnsi(numberedPromptAboveExport))).not.toBe("blocked");

    // Trailing blank lines in taller panes must not break footer anchoring; missing footer must reject.
    expect(parseClaudeQuestionDialog(`${readClaudeFixture("question-single-select")}\n\n\n\n\n\n\n\n`)).not.toBeNull();
    const withoutFooter = readClaudeFixture("question-single-select").replace(/↑\/↓ to navigate.*$/m, "");
    expect(parseClaudeQuestionDialog(withoutFooter)).toBeNull();

    // Visible top rule + downward `↓ 3 more` on a non-Ask dialog must never trigger `topCutOff`.
    const nonAskWithRuleAndDown = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Select model",
      "  ❯ 1. Opus",
      "    2. Sonnet",
      "    ↓ 3 more",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    expect(parseClaudeQuestionDialog(nonAskWithRuleAndDown)).toBeNull();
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

    // Plain-string user message clears stale pending; malformed AskUserQuestion fails closed.
    const plainStringUserJsonl = [
      JSON.stringify(sampleToolUse),
      JSON.stringify({ type: "user", uuid: "u-str-1", parentUuid: "u-ask-1", message: { role: "user", content: "next prompt" } }),
    ].join("\n");
    expect(extractPendingAskUserQuestion(plainStringUserJsonl)).toEqual({ status: "none" });

    const malformedJsonl = JSON.stringify({
      type: "assistant", uuid: "u-bad-1", parentUuid: null,
      message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_bad", name: "AskUserQuestion", input: { questions: [] } }] },
    });
    expect(extractPendingAskUserQuestion(malformedJsonl)).toEqual({ status: "unavailable" });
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

    // Reject duplicate option labels, truncated screen, and header mismatch.
    const singleParsed = parseClaudeQuestionDialog(readClaudeFixture("question-single-select"))!;
    expect(matchScreenWithTranscriptQuestion(singleParsed, {
      toolUseId: "toolu_dup",
      questions: [{ question: singleParsed.question, header: "Database", options: [{ label: "SQLite" }, { label: "sqlite" }, { label: "DuckDB" }], multiSelect: false }],
    })).toEqual({ matched: false, reason: "duplicate_option_labels" });
    expect(matchScreenWithTranscriptQuestion(singleParsed, {
      toolUseId: "toolu_hdr",
      questions: [{ question: singleParsed.question, header: "WrongHeader", options: [{ label: "SQLite" }, { label: "PostgreSQL" }, { label: "DuckDB" }], multiSelect: false }],
    })).toEqual({ matched: false, reason: "header_mismatch" });
    const overflowParsed = parseClaudeQuestionDialog(readClaudeFixture("question-overflow"))!;
    expect(matchScreenWithTranscriptQuestion(overflowParsed, {
      toolUseId: "toolu_ovf",
      questions: [{ question: overflowParsed.question, header: "Database", options: [{ label: "SQLite" }, { label: "PostgreSQL" }, { label: "DuckDB" }], multiSelect: false }],
    })).toEqual({ matched: false, reason: "screen_truncated" });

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

  it("matches real wrapped Chinese question & options against transcript without altering displayed text, handles Japanese & spaceless English wraps, and rejects whitespace-colliding options (A4)", async () => {
    const cjkQuestion =
      "我们应该在主数据库和所有只读副本之间采用哪种模式迁移策略，以在保持正在运行的工作进程向后兼容的同时实现零停机发布并保证全量数据一致性？";
    const cjkOpt1 =
      "采用双写扩展与收缩分阶段滚动发布方案并在两次协同发布窗口之间持续执行自动化行级历史数据回填校验与全量摘要校验和验证机制";
    const cjkOpt1Desc = "先添加可空列并分批回填历史数据，再部署双读消费者，确认零错误后再清理旧列。";
    const cjkOpt2 =
      "通过在线触发器增量同步构建独立影子目标表并在业务低峰期执行原子元数据重命名切换同时保留快速回滚通道与实时延迟监控告警";
    const cjkOpt2Desc = "创建全新目标表并通过触发器镜像写入，增量复制历史行后在极短锁窗口内交换表名。";

    const cjkScreen = readClaudeFixture("question-wrapped-cjk");
    const cjkParsed = parseClaudeQuestionDialog(cjkScreen)!;
    expect(cjkParsed).not.toBeNull();
    expect(cjkParsed).toMatchObject({ header: "迁移策略", truncated: false, navigable: true });
    // Confirm the real capture actually wrapped mid-word (inserting a space when joining lines).
    expect(cjkParsed.question).toContain(" ");
    expect(cjkParsed.options[0]!.continuationLines.length).toBeGreaterThanOrEqual(2);
    expect(cjkParsed.options[1]!.continuationLines.length).toBeGreaterThanOrEqual(2);

    const cjkPending = {
      toolUseId: "toolu_cjk_1",
      questions: [
        {
          question: cjkQuestion,
          header: "迁移策略",
          options: [
            { label: cjkOpt1, description: cjkOpt1Desc },
            { label: cjkOpt2, description: cjkOpt2Desc },
          ],
          multiSelect: false,
        },
      ],
    };
    const cjkMatch = matchScreenWithTranscriptQuestion(cjkParsed, cjkPending);
    expect(cjkMatch.matched).toBe(true);
    if (cjkMatch.matched) {
      // Displayed transcript text MUST remain unaltered.
      expect(cjkMatch.question.question).toBe(cjkQuestion);
      expect(cjkMatch.question.options[0]!.label).toBe(cjkOpt1);
      expect(cjkMatch.question.options[1]!.label).toBe(cjkOpt2);
    }

    // End-to-end snapshotApprovals with local transcript JSONL binds the transcript item cleanly.
    clearClaudeQuestionTranscriptCache();
    const tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "pmx-qtx-cjk-")));
    try {
      const cwd = path.join(tmp, "repo");
      const claudeDir = path.join(tmp, ".claude");
      const projDir = path.join(claudeDir, "projects", encodeClaudeCwd(cwd));
      await fsp.mkdir(projDir, { recursive: true });
      const toolUseEntry = {
        type: "assistant",
        uuid: "u-cjk-1",
        parentUuid: null,
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "toolu_cjk_1", name: "AskUserQuestion", input: { questions: cjkPending.questions } }],
        },
      };
      await fsp.writeFile(path.join(projDir, "sess-12345.jsonl"), `${JSON.stringify(toolUseEntry)}\n`);
      const support = createClaudeTuiDecisionSupport({});
      const { ctx, target, signal } = makeSupportContext({
        screen: () => cjkScreen,
        cwd,
        host: { home: tmp, env: { CLAUDE_CONFIG_DIR: claudeDir } },
      });
      const snap = await support.snapshotApprovals!(target, null, signal, ctx());
      expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(card?.kind).toBe("question");
      if (card?.kind === "question") {
        expect(card.questions[0]!.id).toBe("toolu_cjk_1");
        expect(card.questions[0]!.question).toBe(cjkQuestion);
        expect(card.questions[0]!.options.map((o) => o.label)).toEqual([cjkOpt1, cjkOpt2]);
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }

    // Wrapped Japanese question & wrapped Japanese option labels.
    const jpQuestion =
      "プライマリデータベースと読み取りレプリカ間でゼロダウンタイム後方互換性を維持しながらどのスキーマ移行戦略を適用すべきですか？";
    const jpOpt1 = "段階的な二重書き込み展開とバックフィル検証チェックサム確認を二回のリリースに分けて実行する戦略";
    const jpOpt2 = "低トラフィック時間帯にシャドウテーブルを再構築してアトミックにメタデータを切り替える戦略";
    const jpScreen = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · 移行戦略",
      "",
      "  │ プライマリデータベースと読み取りレプリカ間でゼロダウンタイム後方互換性を維持しながらどのスキーマ",
      "  │ 移行戦略を適用すべきですか？",
      "  ❯ 1. 段階的な二重書き込み展開とバックフィル検証チェックサム確認を二回の",
      "       リリースに分けて実行する戦略",
      "       まずNULL許容列を追加して履歴データを段階的に補完します。",
      "    2. 低トラフィック時間帯にシャドウテーブルを再構築してアトミックにメタ",
      "       データを切り替える戦略",
      "       新しいテーブルを作成してトリガーで差分を同期します。",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    const jpMatch = matchScreenWithTranscriptQuestion(parseClaudeQuestionDialog(jpScreen)!, {
      toolUseId: "toolu_jp_1",
      questions: [{ question: jpQuestion, header: "移行戦略", options: [{ label: jpOpt1 }, { label: jpOpt2 }], multiSelect: false }],
    });
    expect(jpMatch.matched).toBe(true);
    if (jpMatch.matched) expect(jpMatch.question.options.map((o) => o.label)).toEqual([jpOpt1, jpOpt2]);

    // Wrapped long spaceless English identifier/URL in question & option.
    const longTokenQ = "Which endpoint should handle supercalifragilisticexpialidocious_distributed_schema_migration_coordinator_v2_endpoint?";
    const longTokenOpt1 = "https://migration.example.test/api/v2/zero_downtime_dual_write_expand_contract_rollout_pipeline_endpoint";
    const longTokenOpt2 = "https://migration.example.test/api/v2/online_shadow_table_atomic_metadata_swap_pipeline_endpoint";
    const longEnScreen = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Endpoint",
      "",
      "  │ Which endpoint should handle supercalifragilisticexpialidocious_distributed_schema_migra",
      "  │ tion_coordinator_v2_endpoint?",
      "  ❯ 1. https://migration.example.test/api/v2/zero_downtime_dual_write_expand_contract_ro",
      "       llout_pipeline_endpoint",
      "    2. https://migration.example.test/api/v2/online_shadow_table_atomic_metadata_swap_",
      "       pipeline_endpoint",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    const longEnMatch = matchScreenWithTranscriptQuestion(parseClaudeQuestionDialog(longEnScreen)!, {
      toolUseId: "toolu_long_en_1",
      questions: [{ question: longTokenQ, header: "Endpoint", options: [{ label: longTokenOpt1 }, { label: longTokenOpt2 }], multiSelect: false }],
    });
    expect(longEnMatch.matched).toBe(true);
    if (longEnMatch.matched) {
      expect(longEnMatch.question.question).toBe(longTokenQ);
      expect(longEnMatch.question.options[0]!.label).toBe(longTokenOpt1);
    }

    // CRITICAL edge case: distinct options that collide once whitespace is stripped MUST be treated as duplicates (read-only).
    const collideScreen = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · Choice",
      "",
      "  Pick one option?",
      "  ❯ 1. foo bar",
      "    2. foobar",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    expect(
      matchScreenWithTranscriptQuestion(parseClaudeQuestionDialog(collideScreen)!, {
        toolUseId: "toolu_collide_en",
        questions: [{ question: "Pick one option?", header: "Choice", options: [{ label: "foo bar" }, { label: "foobar" }], multiSelect: false }],
      }),
    ).toEqual({ matched: false, reason: "duplicate_option_labels" });

    const collideCjkScreen = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      "  Ask · 选择",
      "",
      "  请选择？",
      "  ❯ 1. 数据 库",
      "    2. 数据库",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    expect(
      matchScreenWithTranscriptQuestion(parseClaudeQuestionDialog(collideCjkScreen)!, {
        toolUseId: "toolu_collide_cjk",
        questions: [{ question: "请选择？", header: "选择", options: [{ label: "数据 库" }, { label: "数据库" }], multiSelect: false }],
      }),
    ).toEqual({ matched: false, reason: "duplicate_option_labels" });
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

    // Fail-closed payload validation: extra keys, wrong key under allowEmpty, non-string values, non-object answers, empty questions.
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: { Choice: "A", Extra: "x" } } })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: { Choice: 123 as unknown as string } } })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: ["A"] as unknown as Record<string, string> } })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, { behavior: "other" as "allow", updatedInput: { answers: { Choice: "A" } } })).toHaveProperty("invalid");

    const multiEmpty: PendingQuestion = {
      ...legacy, id: "q-multi",
      questions: [{ id: "1", question: "Pick", header: "Choice", options: [{ label: "A" }, { label: "B" }], multi: true }],
      capabilities: { allowOther: false, allowEmpty: true, answerable: true, dismissLabel: null, dismissBehavior: "none" },
    };
    const builtMulti = buildPermissionRequest(multiEmpty, { canAttachTerminal: true });
    const multiCard = { native: multiEmpty, request: builtMulti.request, headers: builtMulti.headers };
    expect(parsePermissionDecision(multiCard, { behavior: "allow", updatedInput: { answers: { WrongHeader: "A" } } })).toHaveProperty("invalid");
    expect(parsePermissionDecision(multiCard, { behavior: "allow", updatedInput: { answers: { Choice: null as unknown as string } } })).toHaveProperty("invalid");
    expect(parsePermissionDecision(multiCard, { behavior: "allow", updatedInput: { answers: {} } })).toEqual({
      type: "answer",
      answers: [{ id: "1", selectedOptions: [] }],
    });

    const noQs: PendingQuestion = { ...strictSingle, id: "q-empty", questions: [] };
    const builtNoQs = buildPermissionRequest(noQs, { canAttachTerminal: true });
    expect(parsePermissionDecision({ native: noQs, request: builtNoQs.request, headers: builtNoQs.headers }, { behavior: "allow", updatedInput: { answers: {} } })).toHaveProperty("invalid");
  });

  it("preserves active question card on transient pane.read failure while blocked (never clears or emits blind approval)", async () => {
    const support = createClaudeTuiDecisionSupport({});
    let failRead = false;
    const screen = readClaudeFixture("question-single-select");
    const ac = new AbortController();
    const request = mockBackendRequest(async (method) => {
      if (method === "pane.read") {
        if (failRead) throw new Error("transient read failure");
        return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
      }
      return {};
    });
    const ctx: ApprovalContext = {
      pane: { terminalId: "tmux:%1", paneId: () => "tmux:%1", request, signal: ac.signal },
      status: "blocked",
      capabilities: { terminalAttach: true, ansiScreenRead: false, guardedWrite: "best-effort", closePane: true, processIdentity: { local: true, remote: false } },
    };
    const target: ConfigTarget = { pid: 4242, ref: { kind: "id", value: "sess-12345" }, instanceId: "4242@1" };
    const first = await support.snapshotApprovals!(target, null, ac.signal, ctx);
    expect(first !== "unsupported" && first.pending).toHaveLength(1);
    const firstId = first !== "unsupported" ? first.pending[0]!.id : "";
    expect(firstId).toMatch(/^tui-question:/);

    failRead = true;
    const duringFailure = await support.snapshotApprovals!(target, null, ac.signal, ctx);
    expect(duringFailure !== "unsupported" && duringFailure.pending).toHaveLength(1);
    expect(duringFailure !== "unsupported" ? duringFailure.pending[0]!.id : "").toBe(firstId);
    expect(duringFailure !== "unsupported" ? duringFailure.pending[0]!.kind : "").toBe("question");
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
