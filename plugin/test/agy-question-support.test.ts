import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { ApprovalController } from "../server/approvals.js";
import { buildDecisionRow, buildPermissionRequest } from "../server/approvals-cards.js";
import { summarizePendingDecision } from "../server/approvals-summary.js";
import { detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { buildDiagnostics } from "../server/diagnostics.js";
import { observability } from "../server/observability.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { hasAgyPanelMarker } from "../server/harness/agy/panel-markers.js";
import { hasAgyQuestionDialogOnScreen, parseAgyQuestionDialog } from "../server/harness/agy/question-parse.js";
import { createAgyTuiDecisionSupport } from "../server/harness/agy/question-support.js";
import type { ApprovalContext, ConfigTarget } from "../server/harness/types.js";
import { classifyTmuxScreenStatus, detectTmuxScreenStatus } from "../server/tmux/detect.js";
import { mockBackendRequest } from "./fake-backend.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");

function readAgyFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, "agy", `${name}.screen.txt`), "utf8");
}

function makeSupportContext(opts: {
  screen: () => string;
  status?: () => "blocked" | "idle" | "working";
  terminalId?: string;
  terminalAttach?: boolean;
}) {
  const sentKeys: unknown[] = [];
  const ac = new AbortController();
  const terminalId = opts.terminalId ?? "tmux:%1";
  const request = mockBackendRequest(async (method, params) => {
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: terminalId, text: opts.screen() } };
    if (method === "agent.get") {
      return {
        type: "agent_info",
        agent: {
          terminal_id: terminalId,
          pane_id: terminalId,
          agent: "agy",
          name: "agy-fixture",
          cwd: "/tmp/pmx-workspace",
          foreground_cwd: "/tmp/pmx-workspace",
          title: null,
          terminal_title: null,
          terminal_title_stripped: null,
          display_agent: "agy",
          agent_status: opts.status ? opts.status() : "blocked",
          screen_detection_skipped: false,
          state_labels: {},
          tokens: {},
          agent_session: null,
          workspace_id: "tmux:ws:$0",
          tab_id: "tmux:tab:@0",
          focused: true,
          launch_pending: false,
          interactive_ready: false,
          state_change_seq: 1,
          completion_seq: null,
          revision: 1,
        },
      };
    }
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: terminalId,
          foreground_process_group_id: 4242,
          tty: "/dev/ttys001",
          foreground_processes: [{ pid: 4242, name: "agy" }],
        },
      };
    }
    if (method === "pane.guarded_send_keys" || method === "pane.send_keys") {
      sentKeys.push({ method, params });
      return { type: "ok", mode: "best-effort" };
    }
    return {};
  });
  const ctx = (): ApprovalContext => ({
    pane: { terminalId, paneId: () => terminalId, request, signal: ac.signal },
    status: opts.status ? opts.status() : "blocked",
    capabilities: {
      terminalAttach: opts.terminalAttach ?? true,
      ansiScreenRead: false,
      guardedWrite: "best-effort",
      closePane: true,
      processIdentity: { local: true, remote: false },
    },
    readProcessInstanceId: async (pid) => `${pid}@1`,
  });
  const target: ConfigTarget = { pid: 4242, ref: { kind: "id", value: "agy-sess-1" }, instanceId: "4242@1" };
  return { ctx, target, signal: ac.signal, sentKeys, request };
}

function makeApprovalControllerRig(opts: {
  screen: () => string;
  status: () => "blocked" | "idle" | "working";
  terminalAttach?: boolean;
}) {
  const support = createAgyTuiDecisionSupport({ sleep: async () => {}, readProcessInstanceId: async (pid) => `${pid}@1` });
  const { request, sentKeys } = makeSupportContext({
    screen: opts.screen,
    status: opts.status,
    terminalAttach: opts.terminalAttach,
  });
  const events: ProviderEvent[] = [];
  const answered: Array<{ id: string; response: unknown }> = [];
  const ac = new AbortController();
  const binding = {
    harness: "agy",
    terminalId: "tmux:%1",
    cwd: "/tmp/pmx-workspace",
    occupant: { pid: 4242, instanceId: "4242@1" },
    sessionRef: { kind: "id" as const, value: "agy-sess-1" },
    decisions: [] as Array<{ id: string; data: unknown }>,
  };
  const session = {
    sessionId: "paseo-agy-sess-1",
    signal: ac.signal,
    lazySessionRef: false,
    adapter: { id: "agy", label: "Antigravity", ...support },
    state: { binding, get status() { return opts.status(); }, connected: true, outcome: "active" },
    observation: { terminalId: "tmux:%1", paneId: () => "tmux:%1", request, signal: ac.signal },
    deps: {
      capabilities: () => ({
        terminalAttach: opts.terminalAttach ?? true,
        ansiScreenRead: false,
        guardedWrite: "best-effort" as const,
        closePane: true,
        processIdentity: { local: true, remote: false },
      }),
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

describe("Antigravity (agy) question screen parser (all 7 real captured fixtures)", () => {
  const ALL_7_SCENARIOS = [
    "question-single-select",
    "question-single-select-yes",
    "question-multi-select",
    "question-multi-select-ticked",
    "question-multi-question",
    "question-write-in-cursor",
    "question-narrow",
  ] as const;

  it("parses all 7 real captured agy/question-* fixtures accurately and excludes them from hasAgyPanelMarker", () => {
    const single = parseAgyQuestionDialog(readAgyFixture("question-single-select"));
    expect(single).toMatchObject({
      header: "Question",
      question: "Which database should we use for local storage?",
      questionIndex: 1,
      questionTotal: 1,
      multiQuestion: false,
      multiSelect: false,
      highlightedIndex: 1,
      ambiguousCursor: false,
      cursorOnSynthetic: false,
      truncated: false,
    });
    expect(single!.options.map((o) => [o.index, o.label, o.highlighted, o.synthetic])).toEqual([
      [1, "SQLite (Lightweight embedded single-file database)", true, false],
      [2, "PostgreSQL (Full-featured relational database server)", false, false],
      [3, "DuckDB (In-process analytical SQL database)", false, false],
      [4, "Write-in...", false, true],
    ]);

    const singleYes = parseAgyQuestionDialog(readAgyFixture("question-single-select-yes"));
    expect(singleYes).toMatchObject({
      header: "Question",
      question: "Do you want to enable verbose logging?",
      multiQuestion: false,
      multiSelect: false,
      highlightedIndex: 1,
      cursorOnSynthetic: false,
      truncated: false,
    });
    expect(singleYes!.options.map((o) => [o.index, o.label, o.description ?? null, o.synthetic])).toEqual([
      [1, "Yes, enable verbose logging", "Print detailed diagnostic events", false],
      [2, "No, keep default logging", "Only print standard messages", false],
      [3, "Only for errors", "Log extra context on failures", false],
      [4, "Write-in...", null, true],
    ]);

    const multiSel = parseAgyQuestionDialog(readAgyFixture("question-multi-select"));
    expect(multiSel).toMatchObject({
      question: "Which features should we enable?",
      multiQuestion: false,
      multiSelect: true,
      highlightedIndex: 1,
      truncated: false,
    });
    expect(multiSel!.options.map((o) => [o.label, o.checked, o.synthetic])).toEqual([
      ["Logging", false, false],
      ["Metrics", false, false],
      ["Tracing", false, false],
      ["Write-in...", undefined, true],
    ]);

    const multiTicked = parseAgyQuestionDialog(readAgyFixture("question-multi-select-ticked"));
    expect(multiTicked).toMatchObject({ multiSelect: true, truncated: false });
    expect(multiTicked!.options[0]).toMatchObject({ label: "Logging", checked: true });
    expect(multiTicked!.key).toBe(multiSel!.key);
    expect(multiTicked!.optionsKey).toBe(multiSel!.optionsKey);

    const multiQ = parseAgyQuestionDialog(readAgyFixture("question-multi-question"));
    expect(multiQ).toMatchObject({
      header: "Question 1/2",
      question: "Which database should we use?",
      questionIndex: 1,
      questionTotal: 2,
      multiQuestion: true,
      multiSelect: false,
      truncated: false,
    });
    expect(multiQ!.options).toHaveLength(3);

    const writeIn = parseAgyQuestionDialog(readAgyFixture("question-write-in-cursor"));
    expect(writeIn).toMatchObject({
      question: "Which database should we use for local storage?",
      highlightedIndex: 4,
      cursorOnSynthetic: true,
      truncated: false,
    });
    expect(writeIn!.key).toBe(single!.key);
    expect(writeIn!.optionsKey).toBe(single!.optionsKey);

    const narrow = parseAgyQuestionDialog(readAgyFixture("question-narrow"));
    expect(narrow).toMatchObject({
      question: "Which database should we use for local storage?",
      highlightedIndex: 1,
      truncated: false,
    });
    expect(narrow!.key).toBe(single!.key);
    expect(narrow!.optionsKey).toBe(single!.optionsKey);

    for (const scenario of ALL_7_SCENARIOS) {
      const screen = readAgyFixture(scenario);
      expect(hasAgyQuestionDialogOnScreen(screen), `${scenario} detected`).toBe(true);
      expect(hasAgyPanelMarker(screen), `${scenario} panel marker`).toBe(false);
    }
  });

  it("emits a strictly read-only kind:'question' card with ZERO actions on question-single-select-yes (never Allow once / Deny)", async () => {
    const screen = readAgyFixture("question-single-select-yes");
    const support = createAgyTuiDecisionSupport({ sleep: async () => {} });
    const { ctx, target, signal } = makeSupportContext({ screen: () => screen });

    const snap = await support.snapshotApprovals!(target, null, signal, ctx());
    expect(snap).not.toBe("unsupported");
    if (snap === "unsupported") return;
    expect(snap.pending).toHaveLength(1);
    const pending = snap.pending[0]!;
    expect(pending.kind).toBe("question");
    expect("allowScope" in pending).toBe(false);
    if (pending.kind === "question") {
      expect(pending.capabilities).toEqual({
        answerable: false,
        allowOther: false,
        allowEmpty: false,
        dismissLabel: null,
        dismissBehavior: "none",
      });
      expect(pending.overviewSummary).toBe("Question awaiting answer");
      expect(pending.redactDecisionRow).toBe(true);
      expect(pending.questions[0]?.question).toBe("Do you want to enable verbose logging?");
      expect(pending.questions[0]?.options.map((o) => o.label)).toEqual([
        "Yes, enable verbose logging",
        "No, keep default logging",
        "Only for errors",
      ]);
    }

    const built = buildPermissionRequest(pending, { canAttachTerminal: true });
    expect(built.request.kind).toBe("question");
    expect(built.request.actions).toBeUndefined();
    expect(built.actionMap.size).toBe(0);
    expect((built.request.metadata as { mux: Record<string, unknown> }).mux.answerable).toBe(false);
    const qInput = (built.request.input as { questions: Array<Record<string, unknown>> }).questions[0]!;
    expect(qInput.allowOther).toBe(false);
    expect(qInput.dismissLabel).toBeUndefined();
    expect(String(qInput.question)).toContain("Read-only:");

    // Also verify wired `agyAdapter` directly produces the read-only question card and refuses allow/deny with zero keys.
    const adapterCtx = makeSupportContext({ screen: () => screen, terminalId: "tmux:%99" });
    const adapterSnap = await agyAdapter.snapshotApprovals!(adapterCtx.target, null, adapterCtx.signal, adapterCtx.ctx());
    expect(adapterSnap !== "unsupported" && adapterSnap.pending).toHaveLength(1);
    const adapterPending = adapterSnap !== "unsupported" ? adapterSnap.pending[0]! : null;
    expect(adapterPending?.kind).toBe("question");
    expect(await agyAdapter.resolveApproval!(adapterCtx.target, adapterPending!.id, { type: "allow" }, adapterCtx.signal, adapterCtx.ctx())).toMatchObject({
      type: "rejected",
      code: "question_read_only",
      stillPending: true,
    });
    expect(await agyAdapter.resolveApproval!(adapterCtx.target, adapterPending!.id, { type: "deny" }, adapterCtx.signal, adapterCtx.ctx())).toMatchObject({
      type: "rejected",
      code: "question_read_only",
      stillPending: true,
    });
    expect(adapterCtx.sentKeys).toEqual([]);
  });

  it("supports ctrl+r Review footer variant (including narrow-wrapped) in both parser and screen-blocked detection", async () => {
    const reviewFooterScreen = readAgyFixture("question-multi-question").replace(
      "  ↑/↓ Navigate · → Next · enter Select · esc Skip",
      "  ↑/↓ Navigate · ← Back · ctrl+r Review · esc Skip",
    );
    expect(detectScreenBlockedPrompt("agy", reviewFooterScreen)).toBe("blocked_prompt");
    expect(detectTmuxScreenStatus("agy", reviewFooterScreen)).toBe("blocked");
    const parsed = parseAgyQuestionDialog(reviewFooterScreen);
    expect(parsed).toMatchObject({
      header: "Question 1/2",
      question: "Which database should we use?",
      multiQuestion: true,
      truncated: false,
    });
    expect(hasAgyPanelMarker(reviewFooterScreen)).toBe(false);

    const wrappedReviewFooter = [
      "Question",
      "────────────────────────────────────────────────",
      "",
      "Question 2/2: Which test runner?",
      "",
      "> 1. Vitest",
      "  2. Node test",
      "  3. Write-in...",
      "",
      "  ↑/↓ Navigate · ← Back · enter Submit All",
      "  · ctrl+r Review · esc Skip",
      "esc to cancel\t\t⚑ 1 needs you",
    ].join("\n");
    expect(classifyTmuxScreenStatus("agy", wrappedReviewFooter)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });
    const parsedWrapped = parseAgyQuestionDialog(wrappedReviewFooter);
    expect(parsedWrapped).toMatchObject({
      header: "Question 2/2",
      question: "Which test runner?",
      multiQuestion: true,
      truncated: false,
    });
    expect(parsedWrapped!.options.map((o) => o.label)).toEqual(["Vitest", "Node test", "Write-in..."]);
  });

  it("fails closed on cut-off / partial question screens to truncated read-only question cards (never blind tool card)", async () => {
    const base = readAgyFixture("question-single-select-yes");
    const baseLines = base.split("\n");
    const headerIdx = baseLines.findIndex((l) => l.trim() === "Question");
    const titleIdx = baseLines.findIndex((l) => l.startsWith("Question 1/1:"));
    const opt1Idx = baseLines.findIndex((l) => l.includes("1. Yes, enable verbose logging"));
    const footerIdx = baseLines.findIndex((l) => l.includes("↑/↓ Navigate"));

    const cutOffCases: Array<{ name: string; screen: string }> = [
      { name: "header cut off leaving rule + title + options + footer", screen: baseLines.slice(headerIdx + 1).join("\n") },
      { name: "header & rule cut off leaving title + options + footer", screen: baseLines.slice(titleIdx).join("\n") },
      { name: "header & title cut off leaving options + footer", screen: baseLines.slice(opt1Idx).join("\n") },
      { name: "footer & options cut off leaving Question header + title", screen: baseLines.slice(headerIdx, opt1Idx).join("\n") },
      { name: "header & footer cut off leaving Question 1/1 + partial options", screen: baseLines.slice(titleIdx, footerIdx - 1).join("\n") },
    ];

    for (const { name, screen } of cutOffCases) {
      const parsed = parseAgyQuestionDialog(screen);
      expect(parsed, name).not.toBeNull();
      expect(parsed, name).toMatchObject({ truncated: true, truncationReason: "screen_cutoff" });
      expect(hasAgyPanelMarker(screen), `${name} panel marker`).toBe(false);

      // Even across 4 polls (past UNRECOGNIZED_BLIND_CARD_POLLS=3), MUST stay a read-only truncated question card.
      const support = createAgyTuiDecisionSupport({ sleep: async () => {} });
      const { ctx, target, signal } = makeSupportContext({ screen: () => screen });
      for (let poll = 0; poll < 4; poll++) {
        const snap = await support.snapshotApprovals!(target, null, signal, ctx());
        expect(snap !== "unsupported" && snap.pending, `${name} poll ${poll}`).toHaveLength(1);
        const card = snap !== "unsupported" ? snap.pending[0]! : null;
        expect(card?.kind, `${name} poll ${poll} kind`).toBe("question");
        if (card?.kind === "question") {
          expect(card.truncated, `${name} poll ${poll} truncated`).toBe(true);
          expect(card.truncationReason, `${name} poll ${poll} reason`).toBe("screen_cutoff");
          expect(card.capabilities?.answerable, `${name} poll ${poll} answerable`).toBe(false);
          expect(card.description, `${name} poll ${poll} copy`).toContain("cut off in the terminal");
        }
      }
    }
  });

  it("preserves active question card on transient pane.read failure while blocked", async () => {
    const support = createAgyTuiDecisionSupport({ sleep: async () => {} });
    let failRead = false;
    const screen = readAgyFixture("question-single-select");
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
    const target: ConfigTarget = { pid: 4242, ref: { kind: "id", value: "agy-sess-1" }, instanceId: "4242@1" };
    const first = await support.snapshotApprovals!(target, null, ac.signal, ctx);
    expect(first !== "unsupported" && first.pending).toHaveLength(1);
    const firstId = first !== "unsupported" ? first.pending[0]!.id : "";

    failRead = true;
    const duringFailure = await support.snapshotApprovals!(target, null, ac.signal, ctx);
    expect(duringFailure !== "unsupported" && duringFailure.pending).toHaveLength(1);
    expect(duringFailure !== "unsupported" ? duringFailure.pending[0]!.id : "").toBe(firstId);
    expect(duringFailure !== "unsupported" ? duringFailure.pending[0]!.kind : "").toBe("question");
  });
});

describe("Zero-key refusal, privacy isolation, and mutual exclusion", () => {
  it("refuses allow, deny, answer, and chat with ZERO keys via adapter resolveApproval and ApprovalController", async () => {
    const screen = readAgyFixture("question-single-select-yes");
    const support = createAgyTuiDecisionSupport({ sleep: async () => {} });
    const { ctx, target, signal, sentKeys } = makeSupportContext({ screen: () => screen });

    const snap = await support.snapshotApprovals!(target, null, signal, ctx());
    expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
    const id = snap !== "unsupported" ? snap.pending[0]!.id : "";
    expect(id).toMatch(/^tui-question:/);

    for (const decision of [
      { type: "allow" as const },
      { type: "deny" as const },
      { type: "answer" as const, answers: [{ id: "q1", selectedOptions: ["Yes, enable verbose logging"] }] },
      { type: "chat" as const },
    ]) {
      const res = await support.resolveApproval!(target, id, decision, signal, ctx());
      expect(res, decision.type).toMatchObject({
        type: "rejected",
        code: "question_read_only",
        stillPending: true,
      });
    }
    expect(sentKeys).toEqual([]);

    // Unknown / stale question id refuses with `not_pending` and ZERO keys (never delegates to approvalSupport).
    const staleRes = await support.resolveApproval!(target, "tui-question:999:deadbeef", { type: "deny" }, signal, ctx());
    expect(staleRes).toMatchObject({ type: "rejected", code: "not_pending" });
    expect(sentKeys).toEqual([]);

    // Full ApprovalController integration: click allow & deny -> zero keys sent, card re-emitted, then withdraws cleanly on terminal answer.
    let liveScreen = screen;
    let status: "blocked" | "idle" | "working" = "blocked";
    const rig = makeApprovalControllerRig({ screen: () => liveScreen, status: () => status, terminalAttach: false });
    try {
      await rig.controller.initialPoll();
      const perm = rig.events.find((e) => e.type === "session.permission");
      expect(perm?.type).toBe("session.permission");
      if (perm?.type === "session.permission") {
        expect(perm.request.kind).toBe("question");
        expect(perm.request.actions).toBeUndefined();
        const before = rig.events.length;
        await rig.controller.respond(perm.request.id, {
          behavior: "allow",
          updatedInput: { answers: { Question: "Yes, enable verbose logging" } },
        });
        await rig.controller.respond(perm.request.id, { behavior: "deny" });
        expect(rig.sentKeys).toEqual([]);
        expect(rig.events.slice(before).filter((e) => e.type === "session.notice").length).toBeGreaterThanOrEqual(2);
      }

      liveScreen = readAgyFixture("idle-ansi");
      status = "idle";
      await rig.controller.initialPoll();
      expect(rig.binding.decisions).toHaveLength(1);
      expect(rig.binding.decisions[0]!.data).toMatchObject({
        kind: "question",
        outcome: "withdrawn",
        source: "system",
        title: "Question",
      });
    } finally {
      rig.controller.close();
    }
  });

  it("isolates canary question/option text from overview summaries, DecisionRowData, diagnostics, and logs", async () => {
    const canaryQ = "CANARY_AGY_SECRET_QUESTION_987?";
    const canaryOpt = "CANARY_AGY_OPT_ALPHA_456";
    const canaryDesc = "CANARY_AGY_DESC_OMEGA_321";
    const canaryScreen = [
      `? ${canaryQ}`,
      "",
      "Question",
      "────────────────────────────────────────────────────────────────────────────────",
      "",
      `Question 1/1: ${canaryQ}`,
      "",
      `> 1. ${canaryOpt} — ${canaryDesc}`,
      "  2. Safe fallback",
      "  3. Write-in...",
      "",
      "  ↑/↓ Navigate · enter Select · esc Skip",
      "esc to cancel                                          auto · Gemini Carbon · low",
    ].join("\n");

    const capturedLogs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => { capturedLogs.push(args.join(" ")); });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => { capturedLogs.push(args.join(" ")); });
    try {
      let screen = canaryScreen;
      let status: "blocked" | "idle" = "blocked";
      const rig = makeApprovalControllerRig({ screen: () => screen, status: () => status, terminalAttach: true });
      try {
        await rig.controller.initialPoll();
        const pending = rig.controller.currentPendingDecision();
        expect(pending?.kind).toBe("question");

        const summary = summarizePendingDecision(pending!);
        expect(summary).toMatchObject({ kind: "question", summary: "Question awaiting answer" });
        expect(JSON.stringify(summary)).not.toContain("CANARY_AGY_");

        await rig.controller.respond(pending!.id, { behavior: "allow", updatedInput: { answers: { Question: canaryOpt } } });
        await rig.controller.respond(pending!.id, { behavior: "deny" });
        expect(capturedLogs.join("\n")).not.toContain("CANARY_AGY_");

        const built = buildPermissionRequest(pending!, { canAttachTerminal: true });
        const row = buildDecisionRow(
          { native: pending!, request: built.request, headers: built.headers },
          "Antigravity",
          "answered",
          "paseo",
          { answer: [{ id: "q1", selectedOptions: [canaryOpt] }] },
        );
        expect(row.title).toBe("Question");
        expect(row.answers).toBeUndefined();
        expect(JSON.stringify(row)).not.toContain("CANARY_AGY_");

        const diag = buildDiagnostics({
          pluginVersion: "0.0.0-test",
          piEnabled: true,
          backend: { connected: true, version: "tmux 3.4", error: null },
          companion: { state: "missing" },
          observability: observability.snapshot(),
          agents: [{ paneId: "tmux:%1", inputReady: true, agent: "agy", status: "blocked" }],
        });
        expect(JSON.stringify(diag)).not.toContain("CANARY_AGY_");

        screen = readAgyFixture("idle-ansi");
        status = "idle";
        await rig.controller.initialPoll();
        expect(JSON.stringify(rig.binding.decisions)).not.toContain("CANARY_AGY_");
        expect(JSON.stringify(rig.events.filter((e) => e.type === "timeline.item"))).not.toContain("CANARY_AGY_");
      } finally {
        rig.controller.close();
      }
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("keeps existing agy command approvals and trust prompts unchanged, including a command containing `Question 1/1:`", async () => {
    // 1. Existing real agy/approval-command and agy/trust-prompt fixtures resolve identically through createAgyTuiDecisionSupport.
    for (const [fixtureName, expectedTitle, expectedKeys] of [
      ["approval-command", "Antigravity: Requesting permission for: touch PASEO_TUI_FIXTURE.txt", ["enter"]],
      ["trust-prompt", "Antigravity: Do you trust the contents of this project?", ["enter"]],
    ] as const) {
      const screen = readAgyFixture(fixtureName);
      expect(parseAgyQuestionDialog(screen), fixtureName).toBeNull();
      const support = createAgyTuiDecisionSupport({ sleep: async () => {}, readProcessInstanceId: async (pid) => `${pid}@1` });
      const { ctx, target, signal, sentKeys } = makeSupportContext({ screen: () => screen });
      const snap = await support.snapshotApprovals!(target, null, signal, ctx());
      expect(snap !== "unsupported" && snap.pending, fixtureName).toHaveLength(1);
      const pending = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(pending?.kind, fixtureName).toBe("tool");
      if (pending?.kind === "tool") expect(pending.title, fixtureName).toBe(expectedTitle);
      const res = await support.resolveApproval!(target, pending!.id, { type: "allow" }, signal, ctx());
      expect(res, fixtureName).toMatchObject({ type: "resolved", outcome: { outcome: "approved" } });
      expect(sentKeys).toHaveLength(1);
      expect((sentKeys[0] as { params: { keys: string[] } }).params.keys).toEqual(expectedKeys);
    }

    // 2. Real agy command approval whose command text contains `Question 1/1:` (inline AND standalone line in heredoc) MUST stay an approval!
    const baseApproval = readAgyFixture("approval-command");
    const inlineCmd = baseApproval.replace(
      "   touch PASEO_TUI_FIXTURE.txt",
      '   echo "Question 1/1: Which database?"',
    );
    const heredocCmd = baseApproval.replace(
      "   touch PASEO_TUI_FIXTURE.txt",
      ["   cat <<'EOF'", "Question 1/1: Which database?", "EOF"].join("\n"),
    );
    const heredocWithRule = baseApproval.replace(
      "   touch PASEO_TUI_FIXTURE.txt",
      ["   cat <<'EOF'", "Question", "────────────────────────────────────────", "Question 1/1: Do you want to continue?", "EOF"].join("\n"),
    );
    expect(parseAgyQuestionDialog(heredocWithRule), "heredocWithRule").toBeNull();
    for (const [label, screen] of [["inline", inlineCmd], ["heredoc", heredocCmd]] as const) {
      expect(parseAgyQuestionDialog(screen), label).toBeNull();
      const support = createAgyTuiDecisionSupport({ sleep: async () => {} });
      const { ctx, target, signal } = makeSupportContext({ screen: () => screen });
      const snap = await support.snapshotApprovals!(target, null, signal, ctx());
      expect(snap !== "unsupported" && snap.pending, label).toHaveLength(1);
      const pending = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(pending?.kind, label).toBe("tool");
      if (pending?.kind === "tool") expect(pending.allowScope, label).toBe("once");
    }

    // 3. Stale question above a live composer or real /model panel returns null and preserves hasAgyPanelMarker.
    const staleAboveIdle = `${readAgyFixture("question-single-select")}\n${stripAnsi(readAgyFixture("idle-ansi"))}`;
    expect(parseAgyQuestionDialog(staleAboveIdle)).toBeNull();

    const staleAboveModelPanel = `${readAgyFixture("question-single-select")}\n${stripAnsi(readAgyFixture("slash-model-1.5s"))}`;
    expect(parseAgyQuestionDialog(staleAboveModelPanel)).toBeNull();
    expect(hasAgyPanelMarker(staleAboveModelPanel)).toBe(true);

    // Question whose text quotes panel shortcut chrome still parses as a question and excludes hasAgyPanelMarker.
    const questionQuotingPanelChrome = readAgyFixture("question-single-select").replace(
      "SQLite (Lightweight embedded single-file database)",
      "Keep · esc Close footer",
    );
    expect(hasAgyQuestionDialogOnScreen(questionQuotingPanelChrome)).toBe(true);
    expect(hasAgyPanelMarker(questionQuotingPanelChrome)).toBe(false);
  });

  it("never classifies any non-agy-question checked-in TUI fixture (claude, codex, agy, pi) as an agy question", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "manifest.json"), "utf8")) as {
      fixtures: Array<{ agent: string; scenario: string; screenFile: string }>;
      sequences?: Array<{ agent: string; scenario: string; metaFile: string }>;
    };
    for (const entry of manifest.fixtures) {
      if (entry.agent === "agy" && entry.scenario.startsWith("question-")) continue;
      const screen = fs.readFileSync(path.join(FIXTURES_DIR, entry.screenFile), "utf8");
      expect(parseAgyQuestionDialog(screen), `${entry.screenFile} raw`).toBeNull();
      expect(parseAgyQuestionDialog(stripAnsi(screen)), `${entry.screenFile} plain`).toBeNull();
    }
    for (const seq of manifest.sequences ?? []) {
      const meta = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, seq.metaFile), "utf8")) as {
        steps: Array<{ screenFile: string }>;
      };
      for (const step of meta.steps) {
        const screen = fs.readFileSync(path.join(FIXTURES_DIR, step.screenFile), "utf8");
        expect(parseAgyQuestionDialog(screen), step.screenFile).toBeNull();
      }
    }
  });
});
