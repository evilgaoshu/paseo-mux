// Phone-size panes: Claude Code shortens the footer, wraps the tab list and cuts the top of the dialog off.
import { describe, expect, it } from "vitest";
import { detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { parseClaudeQuestionDialog } from "../server/harness/claude/ask-user-question-parse.js";
import { ANSWERED_DIALOG_SETTLE_MS } from "../server/harness/claude/ask-user-question-support.js";
import {
  bindScreenToTranscriptQuestion, type PendingTranscriptAskUserQuestion, type TranscriptAskQuestion,
} from "../server/harness/claude/ask-user-question-transcript.js";
import { UNRECOGNIZED_BLIND_CARD_POLLS } from "../server/harness/tui-approvals.js";
import type { PendingQuestion } from "../server/harness/types.js";
import { type MockRigOptions, makeRig, withLocalTranscript } from "./support/claude-question-rig.js";
import { loadRecordedTuiSequence, loadStaticTuiFixture } from "./support/tui-replay.js";

const question = (text: string, header: string, labels: [string, string]): TranscriptAskQuestion =>
  ({ question: text, header, multiSelect: false, options: labels.map((label) => ({ label })) });
const QUESTIONS = [
  question("Which database should we use?", "Database", ["SQLite", "PostgreSQL"]),
  question("Which test runner should we configure?", "Test runner", ["Vitest", "Node test"]),
  question("Where should we deploy it?", "Deployment", ["Managed container service", "Own server"]),
];
const CALL: PendingTranscriptAskUserQuestion = { toolUseId: "toolu_narrow", questions: QUESTIONS };
const TRANSCRIPT = [JSON.stringify({
  type: "assistant", uuid: "u-narrow", parentUuid: null,
  message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: CALL.toolUseId, name: "AskUserQuestion", input: { questions: QUESTIONS } }] },
})];
const stepsOf = (size: string): string[] => loadRecordedTuiSequence("claude", `question-multi-question-flow-${size}`).steps.map((s) => s.screen);
const SUBMIT_CUT = loadStaticTuiFixture("claude", "question-submit-short").screen;
const OVERFLOW = loadStaticTuiFixture("claude", "question-overflow-narrow").screen;

type Rig = ReturnType<typeof makeRig>;
const cardsOf = async (rig: Rig) => {
  const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
  return snap === "unsupported" ? [] : snap.pending;
};
const answer = (rig: Rig, card: PendingQuestion, label: string) =>
  rig.support.resolveApproval!(rig.target, card.id, { type: "answer", answers: [{ id: card.questions[0]!.id, selectedOptions: [label] }] }, rig.signal, rig.ctx());
const withRig = (options: MockRigOptions, fn: (rig: Rig) => Promise<void>) =>
  withLocalTranscript(TRANSCRIPT, ({ cwd, host }) => fn(makeRig({ ...options, cwd, host })));

describe("Claude AskUserQuestion in a phone-size pane", () => {
  it.each(["45x24", "30x40"])("answers every step, Submit page included, in a %s pane", async (size) => {
    const screens = stepsOf(size);
    for (const screen of screens.slice(0, 4)) expect(detectScreenBlockedPrompt("claude", screen)).toBe("selection_menu");
    expect(parseClaudeQuestionDialog(screens[4]!)).toBeNull();

    let step = 0;
    await withRig({
      screen: () => screens[step]!,
      onGuardedSend: () => { step++; return { type: "ok", mode: "best-effort" }; },
    }, async (rig) => {
      const seen: string[] = [];
      for (const label of ["SQLite", "Vitest", "Managed container service", "Submit answers"]) {
        const card = (await cardsOf(rig))[0] as PendingQuestion;
        expect(card).toMatchObject({ kind: "question", capabilities: { answerable: true } });
        seen.push(card.questions[0]!.question);
        expect((await answer(rig, card, label)).type).toBe("resolved");
      }
      expect(seen).toEqual([
        "(1/3) Which database should we use?",
        "(2/3) Which test runner should we configure?",
        "(3/3) Where should we deploy it?",
        "Submit these answers?\n\n- Database: SQLite\n- Test runner: Vitest\n- Deployment: Managed container service",
      ]);
      expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"], ["enter"], ["enter"], ["enter"]]);
    });
  });

  it.each([["Submit page", SUBMIT_CUT], ["question", OVERFLOW]])("shows a cut-off %s as a read-only card", async (_name, screen) => {
    expect(detectScreenBlockedPrompt("claude", screen)).toBe("selection_menu");
    expect(parseClaudeQuestionDialog(screen)).toMatchObject({ truncated: true, navigable: false });
    await withRig({ screen: () => screen }, async (rig) => {
      const card = (await cardsOf(rig))[0] as PendingQuestion;
      expect(card).toMatchObject({ kind: "question", truncated: true, capabilities: { answerable: false } });
      expect((await answer(rig, card, card.questions[0]!.options[0]!.label)).type).toBe("rejected");
      expect(rig.sentWrites).toEqual([]);
    });
  });

  it("still reads as waiting when only the option under the cursor fits", () => {
    const oneOption = OVERFLOW.replace(/^ {2}↓ 2\.[\s\S]*?(?=^ ↑)/m, "").replace("+1 more option", "+2 more options");
    expect(oneOption.match(/\d\. /g)).toHaveLength(1);
    expect(detectScreenBlockedPrompt("claude", oneOption)).toBe("selection_menu");
    expect(parseClaudeQuestionDialog(oneOption)).toMatchObject({ truncated: true });
  });

  it("still recognises a cut-off multi-select question after an own answer replaced the free-text row", () => {
    const rows = ["  │ and the end of the question", "  ❯ 1. [ ] Alpha", "    2. [✔] Beta", "    3. [✔] my own words", "       Submit", " ↑ 7 more lines", "  space to toggle · esc to cancel"];
    expect(parseClaudeQuestionDialog(rows.join("\n"))).toMatchObject({ truncated: true, multiSelect: true });
    expect(detectScreenBlockedPrompt("claude", rows.join("\n"))).toBe("selection_menu");
    expect(parseClaudeQuestionDialog(rows.filter((row) => !row.includes("Submit")).join("\n"))).toBeNull();
  });

  it("does not take other panels or a quoted dialog with a short footer for a question", () => {
    const [q1] = stepsOf("45x24") as [string];
    const withoutHead = q1.split("\n").slice(q1.split("\n").findIndex((l) => l.includes("Which database"))).join("\n");
    expect(parseClaudeQuestionDialog(withoutHead)).toBeNull();
    const menu = "  Pick one\n\n  ❯ 1. Alpha\n    2. Beta\n ↑ 3 more lines\n  enter to select · esc to cancel";
    expect(parseClaudeQuestionDialog(menu)).toBeNull();
    const rule = "─".repeat(45);
    expect(parseClaudeQuestionDialog(`${q1.trimEnd()}\n${rule}\n❯ \n${rule}\n`)).toBeNull();
    expect(parseClaudeQuestionDialog(q1.replace(/^ {2}Ask .*$/m, "  Pick  Database   Test runner"))).toBeNull();
  });

  it("reads a wrapped Submit summary only when it has one complete reading", () => {
    const submit = stepsOf("30x40")[3]!;
    const bind = (screen: string, questions = QUESTIONS) => {
      const result = bindScreenToTranscriptQuestion(parseClaudeQuestionDialog(screen)!, { ...CALL, questions });
      return result.matched ? result.questionId : result.reason;
    };
    expect(bind(submit)).toBe("toolu_narrow#submit");
    expect(bind(submit.replace("Managed container service", "Managed container"))).toBe("submit_summary_mismatch");
    expect(bind(submit.replace("Managed container service", "somewhere else entirely"))).toBe("submit_summary_mismatch");
    expect(bind(submit.replace(/^.*Test runner: .*\n/m, ""))).toBe("submit_summary_mismatch");
    expect(bind(submit.replace("Deployment ✔", "Deployment"))).toBe("unanswered_tab");
  });
});

describe("a terminal that still waits after an answer", () => {
  const UNKNOWN = "  Something this version does not know\n\n  ❯ 1. Alpha\n    2. Beta\n\n  enter to select · esc to cancel";

  it("hides an unrecognised screen only while the answered dialog closes, then shows a card for it", async () => {
    const [q1] = stepsOf("45x24") as [string];
    let screen = q1;
    let time = 1_000;
    await withRig({ screen: () => screen, now: () => time, onGuardedSend: () => { screen = UNKNOWN; return { type: "ok", mode: "best-effort" }; } }, async (rig) => {
      const first = (await cardsOf(rig))[0] as PendingQuestion;
      expect((await answer(rig, first, "SQLite")).type).toBe("resolved");
      time += ANSWERED_DIALOG_SETTLE_MS - 1;
      for (let i = 0; i < UNRECOGNIZED_BLIND_CARD_POLLS + 1; i++) expect(await cardsOf(rig)).toEqual([]);

      time += 1;
      let cards = await cardsOf(rig);
      for (let i = 0; i < UNRECOGNIZED_BLIND_CARD_POLLS && cards.length === 0; i++) cards = await cardsOf(rig);
      expect(cards).toHaveLength(1);
      expect(cards[0]!.kind).not.toBe("question");
      expect(cards[0]).toMatchObject({ allowScope: "none" });
      expect(rig.sentWrites).toHaveLength(1);
    });
  });

  it("asks again with a new card when the answered question never closed", async () => {
    const [q1] = stepsOf("45x24") as [string];
    let time = 1_000;
    await withRig({ screen: () => q1, now: () => time }, async (rig) => {
      const first = (await cardsOf(rig))[0] as PendingQuestion;
      expect((await answer(rig, first, "SQLite")).type).toBe("resolved");
      expect(await cardsOf(rig)).toEqual([]);
      time += ANSWERED_DIALOG_SETTLE_MS;
      const again = (await cardsOf(rig))[0] as PendingQuestion;
      expect(again.questions[0]!.id).toBe(first.questions[0]!.id);
      expect(again.id).not.toBe(first.id);
    });
  });
});
