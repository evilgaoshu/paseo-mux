import { describe, expect, it } from "vitest";
import { parseClaudeQuestionDialog } from "../server/harness/claude/ask-user-question-parse.js";
import {
  bindScreenToTranscriptQuestion, type PendingTranscriptAskUserQuestion, type TranscriptAskQuestion,
} from "../server/harness/claude/ask-user-question-transcript.js";
import type { PendingQuestion } from "../server/harness/types.js";
import { type MockRigOptions, makeRig, withLocalTranscript } from "./support/claude-question-rig.js";
import { loadRecordedTuiSequence } from "./support/tui-replay.js";

const [Q1, Q2, SUBMIT, CLOSED] = loadRecordedTuiSequence("claude", "question-multi-question-flow").steps.map((s) => s.screen) as [string, string, string, string];
const DATABASE: TranscriptAskQuestion = {
  question: "Which database should we use?", header: "Database", multiSelect: false,
  options: [{ label: "SQLite", description: "Embedded single-file DB" }, { label: "PostgreSQL", description: "Client-server relational DB" }],
};
const TESTING: TranscriptAskQuestion = {
  question: "Which test runner should we configure?", header: "Testing", multiSelect: false,
  options: [{ label: "Vitest", description: "Fast Vite-native test runner" }, { label: "Node test", description: "Built-in node:test runner" }],
};
const pendingCall = (questions: TranscriptAskQuestion[] = [DATABASE, TESTING]): PendingTranscriptAskUserQuestion => ({ toolUseId: "toolu_multi", questions });
const transcript = (questions?: TranscriptAskQuestion[]): string[] => [JSON.stringify({
  type: "assistant", uuid: "u-multi", parentUuid: null,
  message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_multi", name: "AskUserQuestion", input: { questions: pendingCall(questions).questions } }] },
})];
const bind = (screen: string, questions?: TranscriptAskQuestion[]) =>
  bindScreenToTranscriptQuestion(parseClaudeQuestionDialog(screen)!, pendingCall(questions));

type Rig = ReturnType<typeof makeRig>;
const cardOf = async (rig: Rig): Promise<PendingQuestion | null> => {
  const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
  const card = snap === "unsupported" ? undefined : snap.pending[0];
  return card?.kind === "question" ? card : null;
};
const answer = (rig: Rig, card: PendingQuestion, label: string) =>
  rig.support.resolveApproval!(rig.target, card.id, { type: "answer", answers: [{ id: card.questions[0]!.id, selectedOptions: [label] }] }, rig.signal, rig.ctx());
const withRig = (options: MockRigOptions, fn: (rig: Rig) => Promise<void>, questions?: TranscriptAskQuestion[]) =>
  withLocalTranscript(transcript(questions), ({ cwd, host }) => fn(makeRig({ ...options, cwd, host })));

describe("Claude multi-question AskUserQuestion (#566)", () => {
  it("answers one tab per card and sends the final Enter only from the separate Submit card", async () => {
    const screens = [Q1, Q2, SUBMIT, CLOSED];
    let step = 0;
    await withRig({
      screen: () => screens[step]!,
      onGuardedSend: () => { step++; return { type: "ok", mode: "best-effort" }; },
    }, async (rig) => {
      const first = (await cardOf(rig))!;
      expect(first.capabilities?.answerable).toBe(true);
      expect(first.questions[0]).toMatchObject({ id: "toolu_multi#1", question: "(1/2) Which database should we use?", header: "Database", multi: false });
      expect((await answer(rig, first, "SQLite")).type).toBe("resolved");
      expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"]]);

      const second = (await cardOf(rig))!;
      expect(second.questions[0]).toMatchObject({ id: "toolu_multi#2", question: "(2/2) Which test runner should we configure?" });
      // A second click on the first card must not answer the second question.
      expect((await answer(rig, first, "SQLite")).type).toBe("rejected");
      expect((await answer(rig, second, "Vitest")).type).toBe("resolved");
      expect(rig.sentWrites).toHaveLength(2);

      const submit = (await cardOf(rig))!;
      expect(submit.questions[0]).toMatchObject({
        id: "toolu_multi#submit",
        question: "Submit these answers?\n\n- Database: SQLite\n- Testing: Vitest",
        options: [{ label: "Submit answers" }, { label: "Cancel" }],
      });
      // Showing the Submit card sends nothing, and an answer without a choice is refused.
      const empty = await rig.support.resolveApproval!(rig.target, submit.id, { type: "answer", answers: [{ id: "toolu_multi#submit", selectedOptions: [] }] }, rig.signal, rig.ctx());
      expect(empty.type).toBe("rejected");
      expect(rig.sentWrites).toHaveLength(2);

      expect((await answer(rig, submit, "Submit answers")).type).toBe("resolved");
      expect(rig.sentWrites.map((w) => w.keys)).toEqual([["enter"], ["enter"], ["enter"]]);
      expect(await cardOf(rig)).toBeNull();
    });
  });

  it("sends zero keys when the terminal moved on to another tab before the click", async () => {
    let screen = Q1;
    await withRig({ screen: () => screen }, async (rig) => {
      const card = (await cardOf(rig))!;
      for (const next of [Q2, SUBMIT]) {
        screen = next;
        expect((await answer(rig, card, "SQLite")).type).toBe("rejected");
      }
      expect(rig.sentWrites).toEqual([]);
    });
  });

  it("sends zero keys when the summary changed after the Submit card was shown", async () => {
    let screen = SUBMIT;
    await withRig({ screen: () => screen }, async (rig) => {
      const card = (await cardOf(rig))!;
      screen = SUBMIT.replace("SQLite", "PostgreSQL");
      expect((await answer(rig, card, "Submit answers")).type).toBe("rejected");
      expect(rig.sentWrites).toEqual([]);
    });
  });

  it("stays read-only when any question is multi-select, and on remote panes", async () => {
    const readOnly = async (rig: Rig) => {
      const card = (await cardOf(rig))!;
      expect(card.capabilities?.answerable).toBe(false);
      expect((await answer(rig, card, "SQLite")).type).toBe("rejected");
      expect(rig.sentWrites).toEqual([]);
    };
    await withRig({ screen: () => Q1 }, readOnly, [DATABASE, { ...TESTING, multiSelect: true }]);
    await readOnly(makeRig({ screen: () => Q1, terminalId: "hc:box/t2" }));
  });

  it("binds a tab or the Submit page only on an exact, complete match", () => {
    expect(bind(Q1)).toMatchObject({ matched: true, questionId: "toolu_multi#1" });
    expect(bind(Q2)).toMatchObject({ matched: true, questionId: "toolu_multi#2" });
    expect(bind(SUBMIT)).toMatchObject({ matched: true, questionId: "toolu_multi#submit" });

    const reason = (screen: string, questions?: TranscriptAskQuestion[]) => {
      const result = bind(screen, questions);
      return result.matched ? "matched" : result.reason;
    };
    expect(reason(Q1, [TESTING, DATABASE])).toBe("header_mismatch");
    expect(reason(Q1, [DATABASE, TESTING, { ...TESTING, header: "Lint" }])).toBe("tab_count_mismatch");
    expect(reason(Q1, [DATABASE, { ...TESTING, header: undefined }])).toBe("header_mismatch");
    expect(reason(Q1, [{ ...DATABASE, options: [{ label: "SQLite" }, { label: "MySQL" }] }, TESTING])).toBe("question_mismatch");
    // Going back to a tab that already has an answer.
    expect(reason(Q1.replace("Database   Testing", "Database ✔   Testing"))).toBe("already_answered");
    // Submit page: an unanswered tab, an answer that is not a listed option (typed in the terminal), a missing row.
    expect(reason(SUBMIT.replace("Testing ✔", "Testing"))).toBe("unanswered_tab");
    expect(reason(SUBMIT.replace("SQLite", "my own answer"))).toBe("submit_summary_mismatch");
    expect(reason(SUBMIT.replace(/^.*Testing: .*\n/m, ""))).toBe("submit_summary_mismatch");
  });
});
