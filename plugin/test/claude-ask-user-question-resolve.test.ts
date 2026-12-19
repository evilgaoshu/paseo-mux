import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { ApprovalController } from "../server/approvals.js";
import { summarizePendingDecision } from "../server/approvals-summary.js";
import { parseClaudeQuestionDialog } from "../server/harness/claude/ask-user-question-parse.js";
import { resolveClaudeQuestion, type SessionQuestionState } from "../server/harness/claude/ask-user-question-resolve.js";
import { createClaudeTuiDecisionSupport } from "../server/harness/claude/ask-user-question-support.js";
import { clearClaudeQuestionTranscriptCache } from "../server/harness/claude/ask-user-question-transcript.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import type { ApprovalContext, ConfigTarget } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";
import { loadRecordedTuiSequence } from "./support/tui-replay.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
const readClaudeFixture = (name: string): string => fs.readFileSync(path.join(FIXTURES_DIR, "claude", `${name}.screen.txt`), "utf8");

function makeTranscriptEntry(opts: {
  id?: string;
  parentUuid?: string | null;
  question?: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}) {
  return {
    type: "assistant",
    uuid: `u-${opts.id ?? "ask-1"}`,
    parentUuid: opts.parentUuid ?? null,
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [
        {
          type: "tool_use",
          id: opts.id ?? "toolu_ask_1",
          name: "AskUserQuestion",
          input: {
            questions: [
              {
                question: opts.question ?? "Which database should we use for local storage?",
                header: opts.header ?? "Database",
                options: opts.options ?? [
                  { label: "SQLite", description: "Lightweight embedded database stored in a single file" },
                  { label: "PostgreSQL", description: "Full-featured relational database server" },
                  { label: "DuckDB", description: "In-process analytical SQL database" },
                ],
                multiSelect: opts.multiSelect ?? false,
              },
            ],
          },
        },
      ],
    },
  };
}

async function withLocalTranscript(lines: string[], fn: (env: { cwd: string; host: { home: string; env: Record<string, string> }; file: string }) => Promise<void>) {
  clearClaudeQuestionTranscriptCache();
  const tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "pmx-qres-")));
  try {
    const cwd = path.join(tmp, "repo");
    const claudeDir = path.join(tmp, ".claude");
    const projDir = path.join(claudeDir, "projects", encodeClaudeCwd(cwd));
    await fsp.mkdir(projDir, { recursive: true });
    const file = path.join(projDir, "sess-12345.jsonl");
    await fsp.writeFile(file, `${lines.join("\n")}\n`);
    await fn({ cwd, host: { home: tmp, env: { CLAUDE_CONFIG_DIR: claudeDir } }, file });
  } finally {
    clearClaudeQuestionTranscriptCache();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

interface MockRigOptions {
  screen: () => string;
  status?: () => "blocked" | "idle" | "working";
  pid?: () => number;
  instanceId?: () => string;
  terminalId?: string;
  cwd?: string;
  host?: { home: string; env: Record<string, string | undefined> };
  onReadScreen?: () => string;
  onGuardedSend?: (keys: readonly string[], params: Record<string, unknown>) => unknown;
}

function makeRig(opts: MockRigOptions) {
  const sentWrites: Array<{ keys: readonly string[]; params: Record<string, unknown> }> = [];
  const readInstanceCalls: number[] = [];
  const terminalId = opts.terminalId ?? "tmux:%1";
  const ac = new AbortController();
  const status = () => (opts.status ? opts.status() : "blocked");
  const pid = () => (opts.pid ? opts.pid() : 4242);
  const readProcessInstanceId = async (p: number) => {
    readInstanceCalls.push(p);
    return opts.instanceId ? opts.instanceId() : `${p}@1`;
  };
  const support = createClaudeTuiDecisionSupport({
    sleep: async () => {},
    navSettleDelaysMs: [1, 1],
    readProcessInstanceId,
  });
  const request = mockBackendRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    if (method === "pane.read") {
      const text = opts.onReadScreen ? opts.onReadScreen() : opts.screen();
      return { type: "pane_read", read: { pane_id: terminalId, text } };
    }
    if (method === "agent.get") {
      return {
        agent: {
          terminal_id: terminalId, name: "claude", agent: "claude", title: "Claude",
          terminal_title: null, terminal_title_stripped: null, display_agent: "claude",
          agent_status: status(), screen_detection_skipped: false, state_labels: {}, tokens: {},
          agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: "sess-12345" },
          workspace_id: "w1", tab_id: "t1", pane_id: terminalId, focused: true, launch_pending: false,
          interactive_ready: true, state_change_seq: 1, completion_seq: 0, cwd: opts.cwd ?? "/work",
          foreground_cwd: opts.cwd ?? "/work", revision: 1,
        },
      };
    }
    if (method === "pane.process_info") {
      const livePid = pid();
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: terminalId, foreground_process_group_id: livePid, tty: "/dev/pts/1",
          foreground_processes: [{ pid: livePid, name: "claude" }],
        },
      };
    }
    if (method === "pane.process_identity") {
      return {
        type: "pane_process_identity",
        supported: true,
        remote: true,
        host: "box",
        pid: pid(),
        instanceId: opts.instanceId ? opts.instanceId() : `remote:box:${pid()}@1`,
        tty: null,
      };
    }
    if (method === "pane.guarded_send_keys") {
      const keys = params.keys as string[];
      sentWrites.push({ keys, params });
      if (opts.onGuardedSend) return opts.onGuardedSend(keys, params);
      return { type: "ok", mode: "best-effort" };
    }
    return {};
  });
  const isRemote = terminalId.startsWith("hc:box/");
  const target: ConfigTarget = {
    pid: 4242,
    ref: { kind: "id", value: "sess-12345" },
    instanceId: isRemote ? "remote:box:4242@1" : "4242@1",
  };
  const ctx = (): ApprovalContext => ({
    pane: { terminalId, paneId: () => terminalId, request, signal: ac.signal },
    status: status(),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.host ? { host: opts.host } : {}),
    readProcessInstanceId,
    capabilities: {
      terminalAttach: true, ansiScreenRead: false, guardedWrite: "best-effort", closePane: true,
      processIdentity: { local: true, remote: isRemote },
    },
  });
  return { support, target, ctx, signal: ac.signal, sentWrites, readInstanceCalls, request, readProcessInstanceId };
}

describe("Claude AskUserQuestion single-choice answering & safety invariants (PR 2)", () => {
  it("answers option 2 via single-step guarded Down + verify + Enter (never digit/combined keys) and suppresses ghost re-emission", async () => {
    const seq = loadRecordedTuiSequence("claude", "question-single-nav-answer");
    let frameIdx = 0;
    const status: "blocked" | "idle" | "working" = "blocked";

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({}))], async ({ cwd, host }) => {
      const rig = makeRig({
        screen: () => seq.steps[frameIdx]!.screen,
        status: () => status,
        cwd,
        host,
        onGuardedSend: (keys) => {
          if (keys.length === 1 && keys[0] === "down") frameIdx = 1; // cursor moves to 2. PostgreSQL
          return { type: "ok", mode: "best-effort" };
        },
      });

      const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
      const pending = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(pending?.kind).toBe("question");
      if (pending?.kind === "question") {
        expect(pending.capabilities).toEqual({
          answerable: true, allowOther: false, allowEmpty: false, dismissLabel: null, dismissBehavior: "none",
        });
        expect(pending.questions[0]!.options.map((o) => o.label)).toEqual(["SQLite", "PostgreSQL", "DuckDB"]);

        const res = await rig.support.resolveApproval!(
          rig.target, pending.id, { type: "answer", answers: [{ id: pending.questions[0]!.id, selectedOptions: ["PostgreSQL"] }] }, rig.signal, rig.ctx(),
        );
        expect(res.type).toBe("resolved");
        if (res.type === "resolved") {
          expect(res.outcome).toMatchObject({ kind: "question", outcome: "answered", source: "paseo", transport: "screen" });
          expect(res.outcome.answer).toBeUndefined(); // Privacy: no option label stored on DecisionRecord.
        }
        // Single-step arrow then separate Enter — NEVER digit shortcut or combined keys!
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["down"], ["enter"]]);
        for (const w of rig.sentWrites) {
          expect(w.params.screen_hash_mode).toBe("approval_dialog");
          expect(w.params.expected_pid).toBe(4242);
        }

        // Anti-ghost: same screen still visible while blocked must NOT re-emit a ghost card.
        const ghostSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
        expect(ghostSnap !== "unsupported" && ghostSnap.pending).toEqual([]);

        // Dialog closes while status is still settling from blocked -> must NOT emit a blind approval card.
        frameIdx = 4; // idle screen after Enter
        for (let i = 0; i < 4; i++) {
          const settling = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
          expect(settling !== "unsupported" && settling.pending).toEqual([]);
        }

        // Real tool approval arriving immediately after question DOES surface cleanly.
        const bashApproval = readClaudeFixture("approval-bash");
        const rigApproval = makeRig({ screen: () => bashApproval, status: () => "blocked", cwd, host });
        const realApproval = await rigApproval.support.snapshotApprovals!(rigApproval.target, null, rigApproval.signal, rigApproval.ctx());
        expect(realApproval !== "unsupported" && realApproval.pending[0]?.kind).toBe("tool");
      }
    });
  });

  it("answers wrapped option labels using full untruncated transcript binding and handles remote panes without local process lookup", async () => {
    const wrappedScreen = readClaudeFixture("question-wrapped");
    const fullOpt1 = "Expand-and-contract dual-write rollout across two coordinated releases with automated row-level backfill verification and checksum validation";
    const fullOpt2 = "Shadow table rebuild with online trigger replication and atomic metadata rename during low traffic";

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({
      id: "toolu_wrap_1",
      header: "Migration",
      question: "Which schema migration strategy should we apply across the primary database and read replicas while keeping zero-downtime backwards compatibility with running workers?",
      options: [{ label: fullOpt1, description: "Add nullable columns" }, { label: fullOpt2, description: "Create destination table" }],
    }))], async ({ cwd, host }) => {
      const rig = makeRig({ screen: () => wrappedScreen, cwd, host });
      const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(card?.kind === "question" && card.capabilities?.answerable).toBe(true);
      if (card?.kind === "question") {
        // Cursor is already on option 1 -> sends only ["enter"] (0 arrow keys).
        const res = await rig.support.resolveApproval!(
          rig.target, card.id, { type: "answer", answers: [{ id: card.questions[0]!.id, selectedOptions: [fullOpt1] }] }, rig.signal, rig.ctx(),
        );
        expect(res.type).toBe("resolved");
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"]]);
      }
    });

    // Remote pane: skips local transcript read and NEVER invokes local processInstanceId.
    const singleScreen = readClaudeFixture("question-single-select");
    const remoteRig = makeRig({ screen: () => singleScreen, terminalId: "hc:box/t1" });
    const remoteSnap = await remoteRig.support.snapshotApprovals!(remoteRig.target, null, remoteRig.signal, remoteRig.ctx());
    const remoteCard = remoteSnap !== "unsupported" ? remoteSnap.pending[0]! : null;
    expect(remoteCard?.kind === "question" && remoteCard.capabilities?.answerable).toBe(true);
    if (remoteCard?.kind === "question") {
      const res = await remoteRig.support.resolveApproval!(
        remoteRig.target, remoteCard.id, { type: "answer", answers: [{ id: remoteCard.questions[0]!.id, selectedOptions: ["SQLite"] }] }, remoteRig.signal, remoteRig.ctx(),
      );
      expect(res.type).toBe("resolved");
      expect(remoteRig.readInstanceCalls).toEqual([]);
      expect(remoteRig.sentWrites.map((w) => w.keys)).toEqual([["enter"]]);
    }
  });

  it("fails closed (answerable: false, 0 keys) for multi-question, multi-select, overflow, cursor-on-synthetic, 0/>1/mismatched transcript, duplicate or truncated labels", async () => {
    const singleScreen = readClaudeFixture("question-single-select");

    // 1. Multi-question, multi-select, overflow, cursor-on-synthetic -> read-only even with transcript present.
    for (const fixture of ["question-multi-question", "question-multi-select", "question-overflow", "question-other-cursor"]) {
      const rig = makeRig({ screen: () => readClaudeFixture(fixture) });
      const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(card?.kind === "question" && card.capabilities?.answerable, fixture).toBe(false);
      const res = await rig.support.resolveApproval!(
        rig.target, card!.id, { type: "answer", answers: [{ id: "q1", selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx(),
      );
      expect(res.type).toBe("rejected");
      expect(rig.sentWrites).toEqual([]);
    }

    // 2. Local pane with 0 unanswered, >1 unanswered (ambiguous), or mismatched transcript -> answerable: false.
    await withLocalTranscript([], async ({ cwd, host }) => {
      const rig = makeRig({ screen: () => singleScreen, cwd, host });
      const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(card?.kind === "question" && card.capabilities?.answerable).toBe(false);
    });

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({ id: "t1" })), JSON.stringify(makeTranscriptEntry({ id: "t2", parentUuid: "u-t1" }))], async ({ cwd, host }) => {
      const rig = makeRig({ screen: () => singleScreen, cwd, host });
      const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(card?.kind === "question" && card.capabilities?.answerable).toBe(false);
    });

    // 3. Duplicate normalized labels or truncated option label or synthetic before real -> navigable: false / answerable: false.
    const dupScreen = singleScreen.replace("PostgreSQL", "sqlite");
    expect(parseClaudeQuestionDialog(dupScreen)?.navigable).toBe(false);

    const syntheticMiddleScreen = singleScreen.replace("2. PostgreSQL", "2. Other");
    expect(parseClaudeQuestionDialog(syntheticMiddleScreen)?.navigable).toBe(false);

    const truncatedOptScreen = singleScreen.replace("PostgreSQL", "PostgreSQL...");
    const remoteTruncRig = makeRig({ screen: () => truncatedOptScreen, terminalId: "hc:box/t2" });
    const truncSnap = await remoteTruncRig.support.snapshotApprovals!(remoteTruncRig.target, null, remoteTruncRig.signal, remoteTruncRig.ctx());
    const truncCard = truncSnap !== "unsupported" ? truncSnap.pending[0]! : null;
    expect(truncCard?.kind === "question" && truncCard.capabilities?.answerable).toBe(false);

    // 4. Synthetic option with collapsed internal spaces ("Type  something else") must be classified consistently without throwing.
    const spacedSyntheticScreen = singleScreen.replace("Type something else", "Type  something else");
    const parsedSpaced = parseClaudeQuestionDialog(spacedSyntheticScreen);
    expect(parsedSpaced?.options[3]?.synthetic).toBe(true);
    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({
      options: [
        { label: "SQLite", description: "Lightweight embedded database stored in a single file" },
        { label: "PostgreSQL", description: "Full-featured relational database server" },
        { label: "DuckDB", description: "In-process analytical SQL database" },
        { label: "Type  something else", description: "Synthetic" },
      ],
    }))], async ({ cwd, host }) => {
      const rig = makeRig({ screen: () => spacedSyntheticScreen, cwd, host });
      const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(snap !== "unsupported" && snap.pending).toHaveLength(1);
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(card?.kind === "question" && card.capabilities?.answerable).toBe(false);
    });
  });

  it("refuses with ZERO keys on every pre-write validation failure (missing/multi/synthetic/unknown option, non-blocked, PID/instance mismatch, screen/transcript drift)", async () => {
    const seq = loadRecordedTuiSequence("claude", "question-single-nav-answer");

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({}))], async ({ cwd, host, file }) => {
      let screen = seq.steps[0]!.screen;
      let status: "blocked" | "idle" = "blocked";
      let livePid = 4242;
      let liveInstance = "4242@1";
      const rig = makeRig({ screen: () => screen, status: () => status, pid: () => livePid, instanceId: () => liveInstance, cwd, host });

      const openCard = async () => {
        screen = seq.steps[0]!.screen;
        status = "blocked";
        livePid = 4242;
        liveInstance = "4242@1";
        await fsp.writeFile(file, `${JSON.stringify(makeTranscriptEntry({}))}\n`);
        clearClaudeQuestionTranscriptCache();
        const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
        return (snap !== "unsupported" ? snap.pending[0]! : null)!;
      };

      // Invalid/synthetic/missing/multiple/custom answers -> 0 keys, NEVER falls back to option 1.
      const card1 = await openCard();
      const qid = card1.kind === "question" ? card1.questions[0]!.id : "";
      for (const badDecision of [
        { type: "deny" as const },
        { type: "chat" as const },
        { type: "answer" as const, answers: [] },
        { type: "answer" as const, answers: [{ id: "wrong-id", selectedOptions: ["SQLite"] }] },
        { type: "answer" as const, answers: [{ id: qid, selectedOptions: [] }] },
        { type: "answer" as const, answers: [{ id: qid, selectedOptions: ["SQLite", "PostgreSQL"] }] },
        { type: "answer" as const, answers: [{ id: qid, selectedOptions: ["SQLite"], customInput: "custom" }] },
        { type: "answer" as const, answers: [{ id: qid, selectedOptions: ["NonExistent"] }] },
        { type: "answer" as const, answers: [{ id: qid, selectedOptions: ["Type something else"] }] },
        { type: "answer" as const, answers: [{ id: qid, selectedOptions: ["Other"] }] },
        { type: "answer" as const, answers: [{ id: qid, selectedOptions: ["Chat about this"] }] },
      ]) {
        const res = await rig.support.resolveApproval!(rig.target, card1.id, badDecision, rig.signal, rig.ctx());
        expect(res.type).toBe("rejected");
        expect(rig.sentWrites).toEqual([]);
      }

      // Live status left blocked -> already_resolved, 0 keys.
      const card2 = await openCard();
      status = "idle";
      expect(await rig.support.resolveApproval!(rig.target, card2.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "rejected", code: "already_resolved" });
      expect(rig.sentWrites).toEqual([]);

      // Live PID changed -> identity_mismatch, 0 keys.
      const card3 = await openCard();
      livePid = 9999;
      expect(await rig.support.resolveApproval!(rig.target, card3.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "rejected", code: "identity_mismatch" });
      expect(rig.sentWrites).toEqual([]);

      // Live processInstanceId changed (PID reused) -> identity_mismatch, 0 keys.
      const card4 = await openCard();
      liveInstance = "4242@9999";
      expect(await rig.support.resolveApproval!(rig.target, card4.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "rejected", code: "identity_mismatch" });
      expect(rig.sentWrites).toEqual([]);

      // Screen changed to cursor on synthetic before write -> unsafe_selection, 0 keys.
      const card5 = await openCard();
      screen = readClaudeFixture("question-other-cursor");
      expect(await rig.support.resolveApproval!(rig.target, card5.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "rejected", code: "unsafe_selection" });
      expect(rig.sentWrites).toEqual([]);

      // Screen became truncated before write (same key + options, overflow marker appeared) -> truncated_dialog, 0 keys.
      const card6 = await openCard();
      screen = seq.steps[0]!.screen.replace("  ↑/↓ to navigate", "    ↓ 2 more\n  ↑/↓ to navigate");
      expect(await rig.support.resolveApproval!(rig.target, card6.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "rejected", code: "truncated_dialog" });
      expect(rig.sentWrites).toEqual([]);

      // Transcript already answered in terminal before screen redrew -> already_resolved, 0 keys.
      const card7 = await openCard();
      await fsp.writeFile(file, [
        JSON.stringify(makeTranscriptEntry({})),
        JSON.stringify({ type: "user", uuid: "u-res", parentUuid: "u-ask-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_ask_1", content: "ok" }] } }),
      ].join("\n") + "\n");
      clearClaudeQuestionTranscriptCache();
      expect(await rig.support.resolveApproval!(rig.target, card7.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "rejected", code: "already_resolved" });
      expect(rig.sentWrites).toEqual([]);

      // Transient transcript read failure (`unavailable`) -> code "unavailable", 0 keys, and MUST NOT clear the active card ("a failed read is unknown").
      const card8 = await openCard();
      await fsp.rm(file, { force: true });
      clearClaudeQuestionTranscriptCache();
      expect(await rig.support.resolveApproval!(rig.target, card8.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "rejected", code: "unavailable" });
      expect(rig.sentWrites).toEqual([]);
      // Once the transcript file is readable again, the SAME card8 is still active and resolves cleanly!
      await fsp.writeFile(file, `${JSON.stringify(makeTranscriptEntry({}))}\n`);
      clearClaudeQuestionTranscriptCache();
      expect(await rig.support.resolveApproval!(rig.target, card8.id, { type: "answer", answers: [{ id: qid, selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx())).toMatchObject({ type: "resolved" });
      expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"]]);
    });
  });

  it("latches uncertain with ZERO further keys and NO retry on any failure after the first arrow key", async () => {
    const seq = loadRecordedTuiSequence("claude", "question-single-nav-answer");

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({}))], async ({ cwd, host }) => {
      // Scenario A: cursor moves to wrong option (jumps to 3 instead of 2) after Down -> uncertain, 0 further keys.
      {
        let screen = seq.steps[0]!.screen;
        const rig = makeRig({
          screen: () => screen,
          cwd,
          host,
          onGuardedSend: (keys) => {
            if (keys[0] === "down") screen = loadRecordedTuiSequence("claude", "question-single-other-esc").steps[2]!.screen; // jumped to option 3!
            return { type: "ok", mode: "best-effort" };
          },
        });
        const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
        const card = (snap !== "unsupported" ? snap.pending[0]! : null)!;
        const res = await rig.support.resolveApproval!(rig.target, card.id, { type: "answer", answers: [{ id: "toolu_ask_1", selectedOptions: ["PostgreSQL"] }] }, rig.signal, rig.ctx());
        expect(res.type).toBe("uncertain");
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["down"]]); // ZERO Enter, ZERO retry!
      }

      // Scenario B: readScreen throws after first arrow key -> uncertain, 0 further keys.
      {
        let reads = 0;
        const rig = makeRig({
          screen: () => seq.steps[0]!.screen,
          cwd,
          host,
          onReadScreen: () => {
            reads++;
            if (reads >= 3) throw new Error("pane read timeout");
            return seq.steps[0]!.screen;
          },
        });
        const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
        const card = (snap !== "unsupported" ? snap.pending[0]! : null)!;
        const res = await rig.support.resolveApproval!(rig.target, card.id, { type: "answer", answers: [{ id: "toolu_ask_1", selectedOptions: ["PostgreSQL"] }] }, rig.signal, rig.ctx());
        expect(res.type).toBe("uncertain");
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["down"]]);
      }

      // Scenario C: Enter write rejected by guarded_send_keys (screen_changed) after arrow -> uncertain (NEVER rejected!), 0 further keys.
      {
        let screen = seq.steps[0]!.screen;
        const rig = makeRig({
          screen: () => screen,
          cwd,
          host,
          onGuardedSend: (keys) => {
            if (keys[0] === "down") { screen = seq.steps[1]!.screen; return { type: "ok", mode: "best-effort" }; }
            return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "changed" };
          },
        });
        const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
        const card = (snap !== "unsupported" ? snap.pending[0]! : null)!;
        const res = await rig.support.resolveApproval!(rig.target, card.id, { type: "answer", answers: [{ id: "toolu_ask_1", selectedOptions: ["PostgreSQL"] }] }, rig.signal, rig.ctx());
        expect(res.type).toBe("uncertain");
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["down"], ["enter"]]);
      }

      // Scenario D: PID changes after Down before Enter -> uncertain, 0 further keys (Enter NEVER sent!).
      {
        let screen = seq.steps[0]!.screen;
        let livePid = 4242;
        const rig = makeRig({
          screen: () => screen,
          pid: () => livePid,
          cwd,
          host,
          onGuardedSend: (keys) => {
            if (keys[0] === "down") { screen = seq.steps[1]!.screen; livePid = 7777; }
            return { type: "ok", mode: "best-effort" };
          },
        });
        const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
        const card = (snap !== "unsupported" ? snap.pending[0]! : null)!;
        const res = await rig.support.resolveApproval!(rig.target, card.id, { type: "answer", answers: [{ id: "toolu_ask_1", selectedOptions: ["PostgreSQL"] }] }, rig.signal, rig.ctx());
        expect(res.type).toBe("uncertain");
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["down"]]);
      }
    });
  });

  it("isolates canary question/header/option text from error messages, logs, overview, and DecisionRowData across full ApprovalController flow", async () => {
    const canaryQ = "CANARY_SECRET_QUESTION_999?";
    const canaryHeader = "CANARY_HDR_888";
    const canaryOpt1 = "CANARY_ALPHA_111";
    const canaryOpt2 = "CANARY_BETA_222";
    const screen1 = [
      "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
      `  Ask · ${canaryHeader}`,
      "",
      `  ${canaryQ}`,
      `  ❯ 1. ${canaryOpt1}`,
      "       First choice",
      `    2. ${canaryOpt2}`,
      "       Second choice",
      "    3. Type something else",
      "",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n");
    const screen2 = screen1.replace(`  ❯ 1. ${canaryOpt1}`, `    1. ${canaryOpt1}`).replace(`    2. ${canaryOpt2}`, `  ❯ 2. ${canaryOpt2}`);

    const capturedLogs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...a) => { capturedLogs.push(a.join(" ")); });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...a) => { capturedLogs.push(a.join(" ")); });
    try {
      await withLocalTranscript([JSON.stringify(makeTranscriptEntry({
        id: "toolu_canary", header: canaryHeader, question: canaryQ,
        options: [{ label: canaryOpt1, description: "First choice" }, { label: canaryOpt2, description: "Second choice" }],
      }))], async ({ cwd, host }) => {
        let curScreen = screen1;
        const rig = makeRig({
          screen: () => curScreen,
          cwd,
          host,
          onGuardedSend: (keys) => {
            if (keys[0] === "down") curScreen = screen2;
            return { type: "ok", mode: "best-effort" };
          },
        });
        const events: ProviderEvent[] = [];
        const ac = new AbortController();
        const binding = {
          harness: "claude", terminalId: "tmux:%1", cwd,
          occupant: { pid: 4242, instanceId: "4242@1" },
          sessionRef: { kind: "id" as const, value: "sess-12345" },
          decisions: [] as Array<{ id: string; data: unknown }>,
        };
        const session = {
          sessionId: "paseo-sess-canary", signal: ac.signal, lazySessionRef: false,
          adapter: { id: "claude", label: "Claude Code", ...rig.support },
          state: { binding, status: "blocked", connected: true, outcome: "active" },
          observation: { terminalId: "tmux:%1", paneId: () => "tmux:%1", request: rig.request, signal: ac.signal },
          deps: {
            host, readProcessInstanceId: rig.readProcessInstanceId,
            capabilities: () => ({ terminalAttach: true, ansiScreenRead: false, guardedWrite: "best-effort" as const, closePane: true, processIdentity: { local: true, remote: false } }),
            approvalSleep: async () => {},
          },
          emit: (ev: ProviderEvent) => { events.push(ev); },
          persist: () => {}, generation: 1, current: () => true, isAborted: false, live: { reconcile: async () => {} },
        };
        const controller = new ApprovalController(session as never);
        await controller.initialPoll();
        const pending = controller.currentPendingDecision()!;
        expect(pending.kind).toBe("question");
        expect(JSON.stringify(summarizePendingDecision(pending))).not.toContain("CANARY_");

        // Invalid click (wrong key) error notice MUST NOT echo canary header!
        await controller.respond(pending.id, { behavior: "allow", updatedInput: { answers: { WRONG: canaryOpt1 } } });
        const notices = events.filter((e) => e.type === "session.notice");
        expect(JSON.stringify(notices)).not.toContain("CANARY_");

        // Valid answer option 2 -> succeeds, navigates Down + Enter, persists redacted DecisionRowData!
        await controller.respond(pending.id, { behavior: "allow", updatedInput: { answers: { [canaryHeader]: canaryOpt2 } } });
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["down"], ["enter"]]);
        expect(binding.decisions).toHaveLength(1);
        expect(binding.decisions[0]!.data).toMatchObject({ kind: "question", outcome: "answered", source: "paseo", transport: "screen", title: "Question" });
        expect(JSON.stringify(binding.decisions)).not.toContain("CANARY_");
        expect(JSON.stringify(events.filter((e) => e.type === "timeline.item"))).not.toContain("CANARY_");
        expect(capturedLogs.join("\n")).not.toContain("CANARY_");
        controller.close();
      });
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("shows a repeated identical local question when a new unanswered toolUseId appears while blocked, and keeps hiding on same/unreadable/remote", async () => {
    const singleScreen = readClaudeFixture("question-single-select");
    const toolResultFor = (id: string, parentUuid: string) =>
      JSON.stringify({
        type: "user",
        uuid: `u-res-${id}`,
        parentUuid,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
      });

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({ id: "toolu_ask_1" }))], async ({ cwd, host, file }) => {
      const rig = makeRig({ screen: () => singleScreen, status: () => "blocked", cwd, host });

      const snap1 = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const card1 = snap1 !== "unsupported" ? snap1.pending[0]! : null;
      expect(card1?.kind === "question" && card1.capabilities?.answerable).toBe(true);
      expect(card1?.kind === "question" && card1.questions[0]!.id).toBe("toolu_ask_1");

      const res1 = await rig.support.resolveApproval!(
        rig.target, card1!.id, { type: "answer", answers: [{ id: "toolu_ask_1", selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx(),
      );
      expect(res1.type).toBe("resolved");
      expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"]]);

      // 1. Same toolUseId still in transcript -> keep hiding, 0 extra keys.
      const sameIdSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(sameIdSnap !== "unsupported" && sameIdSnap.pending).toEqual([]);

      // 2. Transcript unavailable -> keep hiding, 0 extra keys.
      await fsp.rm(file, { force: true });
      clearClaudeQuestionTranscriptCache();
      const unavailSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(unavailSnap !== "unsupported" && unavailSnap.pending).toEqual([]);

      // 3. Transcript has no unanswered question (`none`) -> keep hiding.
      await fsp.writeFile(file, `${[JSON.stringify(makeTranscriptEntry({ id: "toolu_ask_1" })), toolResultFor("toolu_ask_1", "u-toolu_ask_1")].join("\n")}\n`);
      clearClaudeQuestionTranscriptCache();
      const noneSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(noneSnap !== "unsupported" && noneSnap.pending).toEqual([]);

      // 4. Transcript is `ambiguous` (two unanswered entries) -> keep hiding.
      await fsp.writeFile(
        file,
        `${[
          JSON.stringify(makeTranscriptEntry({ id: "toolu_ask_1" })),
          toolResultFor("toolu_ask_1", "u-toolu_ask_1"),
          JSON.stringify(makeTranscriptEntry({ id: "toolu_ask_2", parentUuid: "u-res-toolu_ask_1" })),
          JSON.stringify(makeTranscriptEntry({ id: "toolu_ask_3", parentUuid: "u-toolu_ask_2" })),
        ].join("\n")}\n`,
      );
      clearClaudeQuestionTranscriptCache();
      const ambigSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(ambigSnap !== "unsupported" && ambigSnap.pending).toEqual([]);

      // 5. New unanswered toolUseId (`toolu_ask_2`) with identical content while still `blocked` -> MUST surface new card, 0 auto-sent keys.
      await fsp.writeFile(
        file,
        `${[
          JSON.stringify(makeTranscriptEntry({ id: "toolu_ask_1" })),
          toolResultFor("toolu_ask_1", "u-toolu_ask_1"),
          JSON.stringify(makeTranscriptEntry({ id: "toolu_ask_2", parentUuid: "u-res-toolu_ask_1" })),
        ].join("\n")}\n`,
      );
      clearClaudeQuestionTranscriptCache();
      const repeatSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(repeatSnap !== "unsupported" && repeatSnap.pending).toHaveLength(1);
      const card2 = repeatSnap !== "unsupported" ? repeatSnap.pending[0]! : null;
      expect(card2?.id).not.toBe(card1!.id);
      expect(card2?.kind === "question" && card2.capabilities?.answerable).toBe(true);
      expect(card2?.kind === "question" && card2.questions[0]!.id).toBe("toolu_ask_2");
      expect(rig.sentWrites).toHaveLength(1); // Never auto-resends keys!

      // Answering card2 resolves cleanly and suppresses `toolu_ask_2` until a newer toolUseId or non-blocked status.
      const res2 = await rig.support.resolveApproval!(
        rig.target, card2!.id, { type: "answer", answers: [{ id: "toolu_ask_2", selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx(),
      );
      expect(res2.type).toBe("resolved");
      expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"], ["enter"]]);
      const sameId2Snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(sameId2Snap !== "unsupported" && sameId2Snap.pending).toEqual([]);
    });

    // Remote pane (no toolUseId): unchanged suppression while blocked; resurfaces only after status leaves blocked.
    let remoteStatus: "blocked" | "working" = "blocked";
    const remoteRig = makeRig({ screen: () => singleScreen, status: () => remoteStatus, terminalId: "hc:box/t1" });
    const rSnap1 = await remoteRig.support.snapshotApprovals!(remoteRig.target, null, remoteRig.signal, remoteRig.ctx());
    const rCard1 = rSnap1 !== "unsupported" ? rSnap1.pending[0]! : null;
    expect(rCard1?.kind === "question" && rCard1.capabilities?.answerable).toBe(true);
    expect(
      (await remoteRig.support.resolveApproval!(
        remoteRig.target, rCard1!.id, { type: "answer", answers: [{ id: "q1", selectedOptions: ["SQLite"] }] }, remoteRig.signal, remoteRig.ctx(),
      )).type,
    ).toBe("resolved");
    const rStillHidden = await remoteRig.support.snapshotApprovals!(remoteRig.target, null, remoteRig.signal, remoteRig.ctx());
    expect(rStillHidden !== "unsupported" && rStillHidden.pending).toEqual([]);
    remoteStatus = "working";
    await remoteRig.support.snapshotApprovals!(remoteRig.target, null, remoteRig.signal, remoteRig.ctx());
    remoteStatus = "blocked";
    const rAfterReset = await remoteRig.support.snapshotApprovals!(remoteRig.target, null, remoteRig.signal, remoteRig.ctx());
    expect(rAfterReset !== "unsupported" && rAfterReset.pending).toHaveLength(1);
    expect(remoteRig.readInstanceCalls).toEqual([]);
  });

  it("preserves an answerable card on transient transcript unavailable read when screen is unchanged, but degrades on genuine transcript/screen changes", async () => {
    const singleScreen = readClaudeFixture("question-single-select");
    const otherCursorScreen = readClaudeFixture("question-other-cursor");

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({ id: "toolu_a6" }))], async ({ cwd, host, file }) => {
      let screen = singleScreen;
      const rig = makeRig({ screen: () => screen, status: () => "blocked", cwd, host });

      const openFreshCard = async () => {
        screen = singleScreen;
        await fsp.writeFile(file, `${JSON.stringify(makeTranscriptEntry({ id: "toolu_a6" }))}\n`);
        clearClaudeQuestionTranscriptCache();
        const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
        const card = snap !== "unsupported" ? snap.pending[0]! : null;
        expect(card?.kind === "question" && card.capabilities?.answerable).toBe(true);
        return card!;
      };

      // 1. Transient `unavailable` with identical screen -> preserves the exact same answerable card!
      const card1 = await openFreshCard();
      await fsp.rm(file, { force: true });
      clearClaudeQuestionTranscriptCache();
      const unavailSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(unavailSnap !== "unsupported" && unavailSnap.pending).toHaveLength(1);
      const preserved = unavailSnap !== "unsupported" ? unavailSnap.pending[0]! : null;
      expect(preserved?.id).toBe(card1.id);
      expect(preserved?.kind === "question" && preserved.capabilities?.answerable).toBe(true);
      expect(preserved?.supersedes).toBeUndefined();

      // Pre-submission live transcript re-verification still refuses with 0 keys while unavailable, and succeeds once readable again.
      const refused = await rig.support.resolveApproval!(
        rig.target, card1.id, { type: "answer", answers: [{ id: "toolu_a6", selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx(),
      );
      expect(refused).toMatchObject({ type: "rejected", code: "unavailable" });
      expect(rig.sentWrites).toEqual([]);

      // 2. Genuine `none` (answered in terminal) -> MUST NOT preserve answerable card.
      await fsp.writeFile(
        file,
        `${[
          JSON.stringify(makeTranscriptEntry({ id: "toolu_a6" })),
          JSON.stringify({ type: "user", uuid: "u-res", parentUuid: "u-toolu_a6", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a6", content: "ok" }] } }),
        ].join("\n")}\n`,
      );
      clearClaudeQuestionTranscriptCache();
      const noneSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const noneCard = noneSnap !== "unsupported" ? noneSnap.pending[0]! : null;
      expect(noneCard?.id).not.toBe(card1.id);
      expect(noneCard?.kind === "question" && noneCard.capabilities?.answerable).toBe(false);

      // 3. Genuine `ambiguous` -> MUST NOT preserve answerable card.
      const card2 = await openFreshCard();
      await fsp.writeFile(
        file,
        `${[
          JSON.stringify(makeTranscriptEntry({ id: "toolu_a6" })),
          JSON.stringify(makeTranscriptEntry({ id: "toolu_a6_dup", parentUuid: "u-toolu_a6" })),
        ].join("\n")}\n`,
      );
      clearClaudeQuestionTranscriptCache();
      const ambigSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const ambigCard = ambigSnap !== "unsupported" ? ambigSnap.pending[0]! : null;
      expect(ambigCard?.id).not.toBe(card2.id);
      expect(ambigCard?.kind === "question" && ambigCard.capabilities?.answerable).toBe(false);

      // 4. Successful read whose content mismatches screen -> MUST NOT preserve answerable card.
      const card3 = await openFreshCard();
      await fsp.writeFile(file, `${JSON.stringify(makeTranscriptEntry({ id: "toolu_a6", question: "Completely different question?" }))}\n`);
      clearClaudeQuestionTranscriptCache();
      const mismatchSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const mismatchCard = mismatchSnap !== "unsupported" ? mismatchSnap.pending[0]! : null;
      expect(mismatchCard?.id).not.toBe(card3.id);
      expect(mismatchCard?.kind === "question" && mismatchCard.capabilities?.answerable).toBe(false);

      // 5. Screen became truncated while transcript is `unavailable` -> MUST NOT preserve answerable card.
      const card4 = await openFreshCard();
      screen = singleScreen.replace("  ↑/↓ to navigate", "    ↓ 2 more\n  ↑/↓ to navigate");
      await fsp.rm(file, { force: true });
      clearClaudeQuestionTranscriptCache();
      const truncSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const truncCard = truncSnap !== "unsupported" ? truncSnap.pending[0]! : null;
      expect(truncCard?.id).not.toBe(card4.id);
      expect(truncCard?.kind === "question" && truncCard.capabilities?.answerable).toBe(false);

      // 6. Screen cursor moved onto synthetic option (navigable -> false) while transcript is `unavailable` -> MUST NOT preserve answerable card.
      const card5 = await openFreshCard();
      screen = otherCursorScreen;
      await fsp.rm(file, { force: true });
      clearClaudeQuestionTranscriptCache();
      const synthSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const synthCard = synthSnap !== "unsupported" ? synthSnap.pending[0]! : null;
      expect(synthCard?.id).not.toBe(card5.id);
      expect(synthCard?.kind === "question" && synthCard.capabilities?.answerable).toBe(false);

      // 7. After transient unavailable recovers, answering the preserved card still works end-to-end.
      const card6 = await openFreshCard();
      await fsp.rm(file, { force: true });
      clearClaudeQuestionTranscriptCache();
      const transientSnap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      expect(transientSnap !== "unsupported" && transientSnap.pending[0]?.id).toBe(card6.id);
      await fsp.writeFile(file, `${JSON.stringify(makeTranscriptEntry({ id: "toolu_a6" }))}\n`);
      clearClaudeQuestionTranscriptCache();
      const okRes = await rig.support.resolveApproval!(
        rig.target, card6.id, { type: "answer", answers: [{ id: "toolu_a6", selectedOptions: ["SQLite"] }] }, rig.signal, rig.ctx(),
      );
      expect(okRes.type).toBe("resolved");
      expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"]]);
    });
  });

  it("matches and selects wrapped CJK, Japanese, and spaceless-English options end-to-end in resolveClaudeQuestion (A4 parity)", async () => {
    const cases = [
      {
        name: "wrapped Chinese",
        header: "数据库",
        question: "请选择本地存储使用的数据库方案",
        opt1Line1: "使用轻量嵌入式单文件存储",
        opt1Line2: "并且默认启用WAL日志模式",
        opt2Line1: "使用持久化本地数据库方案",
        opt2Line2: "并自动开启定期快照备份",
      },
      {
        name: "wrapped Japanese",
        header: "データベース",
        question: "ローカル保存に使うデータベースを選んでください",
        opt1Line1: "単一ファイル型の軽量データベースを",
        opt1Line2: "そのままローカル環境に配置する",
        opt2Line1: "ローカルストレージ用の",
        opt2Line2: "組み込みデータベースを使う",
      },
      {
        name: "wrapped spaceless English",
        header: "Strategy",
        question: "Choose a migration strategy",
        opt1Line1: "shadowtablerebuildwithonline",
        opt1Line2: "triggerreplicationandrename",
        opt2Line1: "expandandcontractdualwrite",
        opt2Line2: "migrationwithchecksumverify",
      },
    ];

    for (const c of cases) {
      const fullOpt1 = `${c.opt1Line1}${c.opt1Line2}`;
      const fullOpt2 = `${c.opt2Line1}${c.opt2Line2}`;
      const makeScreen = (cursor: 1 | 2) =>
        [
          "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
          `  Ask · ${c.header}`,
          "",
          `  ${c.question}`,
          `  ${cursor === 1 ? "❯" : " "} 1. ${c.opt1Line1}`,
          `       ${c.opt1Line2}`,
          `  ${cursor === 2 ? "❯" : " "} 2. ${c.opt2Line1}`,
          `       ${c.opt2Line2}`,
          "    3. Type something else",
          "",
          "  ↑/↓ to navigate · enter to select · esc to cancel",
        ].join("\n");

      let curScreen = makeScreen(1);
      const parsed = parseClaudeQuestionDialog(curScreen)!;
      expect(parsed, c.name).not.toBeNull();
      const rig = makeRig({
        screen: () => curScreen,
        terminalId: "hc:box/t-cjk",
        onGuardedSend: (keys) => {
          if (keys.length === 1 && keys[0] === "down") curScreen = makeScreen(2);
          return { type: "ok", mode: "best-effort" };
        },
      });
      const state: SessionQuestionState = {
        nextId: 1,
        seq: 0,
        lastResolvedKey: null,
        hadApprovalActive: false,
        approvalCursor: null,
        outcomes: [],
        active: {
          id: "tui-question:1:wrapcjk",
          key: parsed.key,
          optionsKey: parsed.optionsKey,
          questionId: "toolu_wrap_cjk",
          truncated: false,
          answerable: true,
          transcriptToolUseId: null,
          boundOptions: [
            { index: 1, fullLabel: fullOpt1, screenLabel: c.opt1Line1 },
            { index: 2, fullLabel: fullOpt2, screenLabel: c.opt2Line1 },
          ],
          card: {
            id: "tui-question:1:wrapcjk",
            kind: "question",
            toolName: "AskUserQuestion",
            questions: [{ id: "toolu_wrap_cjk", question: c.question, header: c.header, options: [{ label: fullOpt1 }, { label: fullOpt2 }], multi: false }],
            capabilities: { answerable: true, allowOther: false, allowEmpty: false, dismissLabel: null, dismissBehavior: "none" },
            transport: "screen",
            overviewSummary: "Question awaiting answer",
            redactDecisionRow: true,
            createdAt: new Date().toISOString(),
          },
        },
      };

      const res = await resolveClaudeQuestion(
        { sleep: async () => {}, readProcessInstanceId: rig.readProcessInstanceId, navSettleDelaysMs: [1, 1] },
        state,
        rig.target,
        "tui-question:1:wrapcjk",
        { type: "answer", answers: [{ id: "toolu_wrap_cjk", selectedOptions: [fullOpt2] }] },
        rig.ctx(),
        rig.signal,
      );
      expect(res.type, c.name).toBe("resolved");
      expect(rig.sentWrites.map((w) => w.keys), c.name).toEqual([["down"], ["enter"]]);
    }
  });

  it("degrades whitespace-colliding options to read-only on both local and remote panes without altering displayed labels (A4 parity)", async () => {
    const collidingPairs: Array<{ header: string; question: string; a: string; b: string }> = [
      { header: "Storage", question: "Pick a storage option", a: "foo bar", b: "foobar" },
      { header: "数据库", question: "请选择数据库选项", a: "数据 库", b: "数据库" },
    ];

    for (const pair of collidingPairs) {
      const screen = [
        "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
        `  Ask · ${pair.header}`,
        "",
        `  ${pair.question}`,
        `  ❯ 1. ${pair.a}`,
        `    2. ${pair.b}`,
        "    3. Type something else",
        "",
        "  ↑/↓ to navigate · enter to select · esc to cancel",
      ].join("\n");

      // Remote pane: must degrade to read-only and preserve verbatim option labels.
      const remoteRig = makeRig({ screen: () => screen, terminalId: "hc:box/t-dup" });
      const rSnap = await remoteRig.support.snapshotApprovals!(remoteRig.target, null, remoteRig.signal, remoteRig.ctx());
      const rCard = rSnap !== "unsupported" ? rSnap.pending[0]! : null;
      expect(rCard?.kind).toBe("question");
      if (rCard?.kind === "question") {
        expect(rCard.capabilities?.answerable).toBe(false);
        expect(rCard.questions[0]!.options.map((o) => o.label)).toEqual([pair.a, pair.b]);
        const rRes = await remoteRig.support.resolveApproval!(
          remoteRig.target, rCard.id, { type: "answer", answers: [{ id: rCard.questions[0]!.id, selectedOptions: [pair.a] }] }, remoteRig.signal, remoteRig.ctx(),
        );
        expect(rRes.type).toBe("rejected");
        expect(remoteRig.sentWrites).toEqual([]);
      }

      // Local pane: must also degrade to read-only and preserve verbatim option labels.
      await withLocalTranscript([JSON.stringify(makeTranscriptEntry({
        id: "toolu_dup_ws",
        header: pair.header,
        question: pair.question,
        options: [{ label: pair.a }, { label: pair.b }],
      }))], async ({ cwd, host }) => {
        const localRig = makeRig({ screen: () => screen, cwd, host });
        const lSnap = await localRig.support.snapshotApprovals!(localRig.target, null, localRig.signal, localRig.ctx());
        const lCard = lSnap !== "unsupported" ? lSnap.pending[0]! : null;
        expect(lCard?.kind).toBe("question");
        if (lCard?.kind === "question") {
          expect(lCard.capabilities?.answerable).toBe(false);
          expect(lCard.questions[0]!.options.map((o) => o.label)).toEqual([pair.a, pair.b]);
          const lRes = await localRig.support.resolveApproval!(
            localRig.target, lCard.id, { type: "answer", answers: [{ id: lCard.questions[0]!.id, selectedOptions: [pair.a] }] }, localRig.signal, localRig.ctx(),
          );
          expect(lRes.type).toBe("rejected");
          expect(localRig.sentWrites).toEqual([]);
        }
      });
    }
  });

  it("answers option 2 end-to-end on the real wrapped CJK fixture via snapshotApprovals + resolveApproval on a local pane", async () => {
    const cjkQuestion =
      "我们应该在主数据库和所有只读副本之间采用哪种模式迁移策略，以在保持正在运行的工作进程向后兼容的同时实现零停机发布并保证全量数据一致性？";
    const cjkOpt1 =
      "采用双写扩展与收缩分阶段滚动发布方案并在两次协同发布窗口之间持续执行自动化行级历史数据回填校验与全量摘要校验和验证机制";
    const cjkOpt1Desc = "先添加可空列并分批回填历史数据，再部署双读消费者，确认零错误后再清理旧列。";
    const cjkOpt2 =
      "通过在线触发器增量同步构建独立影子目标表并在业务低峰期执行原子元数据重命名切换同时保留快速回滚通道与实时延迟监控告警";
    const cjkOpt2Desc = "创建全新目标表并通过触发器镜像写入，增量复制历史行后在极短锁窗口内交换表名。";

    const screen1 = readClaudeFixture("question-wrapped-cjk");
    const screen2 = screen1
      .replace("  ❯ 1. ", "    1. ")
      .replace("    2. ", "  ❯ 2. ");

    await withLocalTranscript([JSON.stringify(makeTranscriptEntry({
      id: "toolu_cjk_e2e",
      header: "迁移策略",
      question: cjkQuestion,
      options: [
        { label: cjkOpt1, description: cjkOpt1Desc },
        { label: cjkOpt2, description: cjkOpt2Desc },
      ],
    }))], async ({ cwd, host }) => {
      let curScreen = screen1;
      const rig = makeRig({
        screen: () => curScreen,
        cwd,
        host,
        onGuardedSend: (keys) => {
          if (keys.length === 1 && keys[0] === "down") curScreen = screen2;
          return { type: "ok", mode: "best-effort" };
        },
      });
      const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
      const card = snap !== "unsupported" ? snap.pending[0]! : null;
      expect(card?.kind).toBe("question");
      if (card?.kind === "question") {
        expect(card.capabilities?.answerable).toBe(true);
        expect(card.questions[0]!.question).toBe(cjkQuestion);
        expect(card.questions[0]!.options.map((o) => o.label)).toEqual([cjkOpt1, cjkOpt2]);
        const res = await rig.support.resolveApproval!(
          rig.target,
          card.id,
          { type: "answer", answers: [{ id: "toolu_cjk_e2e", selectedOptions: [cjkOpt2] }] },
          rig.signal,
          rig.ctx(),
        );
        expect(res.type).toBe("resolved");
        expect(rig.sentWrites.map((w) => w.keys)).toEqual([["down"], ["enter"]]);
      }
    });
  });
});
