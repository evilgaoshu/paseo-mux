import type { ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { buildDecisionRow, buildPermissionRequest, parsePermissionDecision } from "../server/approvals-cards.js";
import { readOnlyQuestionNotice } from "../server/approvals-questions.js";
import type { PendingQuestion } from "../server/harness/types.js";

/** Faithful mirror of Paseo >=0.21 `buildQuestionFormAnswers` (`question-form-card-core.ts`). */
function buildPaseoV21Answers(
  questions: ReadonlyArray<{ header: string; question: string }>,
  values: ReadonlyArray<string | undefined>,
): Record<string, string> {
  const answers: Record<string, string> = {};
  for (let i = 0; i < questions.length; i++) {
    const val = values[i];
    if (val === undefined) continue;
    const q = questions[i]!;
    answers[q.header] = val;
    answers[q.question] = val;
  }
  return answers;
}

function makeQuestion(overrides: Partial<PendingQuestion> = {}): PendingQuestion {
  return {
    id: "q-1",
    kind: "question",
    toolName: "AskUserQuestion",
    questions: [
      {
        id: "q1",
        header: "Database",
        question: "Which database should we use?",
        options: [
          { label: "SQLite", description: "Embedded file DB" },
          { label: "PostgreSQL", description: "Relational server" },
        ],
        multi: false,
      },
    ],
    capabilities: { allowOther: false, allowEmpty: false, answerable: true, dismissLabel: null, dismissBehavior: "none" },
    createdAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function cardFor(entry: PendingQuestion, canAttachTerminal = true) {
  const built = buildPermissionRequest(entry, { canAttachTerminal });
  return {
    built,
    card: { native: entry, request: built.request, headers: built.headers },
    inputQuestions: (built.request.input as { questions: Array<Record<string, unknown>> }).questions,
  };
}

describe("A1: parseQuestionPermissionDecision (Paseo <0.21 and >=0.21 dual-key answers)", () => {
  it("accepts legacy Paseo <0.21 header-only answers and Paseo >=0.21 dual header+question answers", () => {
    const multiCard = makeQuestion({
      questions: [
        { id: "a", header: "Database", question: "Which database?", options: [{ label: "SQLite" }, { label: "Postgres" }], multi: false },
        { id: "b", header: "Features", question: "Which features?", options: [{ label: "FTS" }, { label: "WAL" }], multi: true },
        { id: "c", header: "Same", question: "Same", options: [{ label: "Yes" }, { label: "No" }], multi: false },
      ],
      capabilities: { allowOther: true, allowEmpty: undefined, answerable: true, dismissLabel: "Chat instead", dismissBehavior: "chat" },
    });
    const { card, inputQuestions } = cardFor(multiCard);

    // Legacy <0.21: header-only keys.
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { Database: "SQLite", Features: "FTS, WAL", Same: "Yes" } },
    })).toEqual({
      type: "answer",
      answers: [
        { id: "a", selectedOptions: ["SQLite"] },
        { id: "b", selectedOptions: ["FTS", "WAL"] },
        { id: "c", selectedOptions: ["Yes"] },
      ],
    });

    // Paseo >=0.21: writes both answers[q.header] and answers[q.question] with identical values.
    const v21Answers = buildPaseoV21Answers(
      inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["Postgres", "WAL", "No"],
    );
    expect(v21Answers).toEqual({
      Database: "Postgres",
      "Which database?": "Postgres",
      Features: "WAL",
      "Which features?": "WAL",
      Same: "No",
    });
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: v21Answers } })).toEqual({
      type: "answer",
      answers: [
        { id: "a", selectedOptions: ["Postgres"] },
        { id: "b", selectedOptions: ["WAL"] },
        { id: "c", selectedOptions: ["No"] },
      ],
    });

    // Paseo >=0.21 with empty multi-select (neither header nor question emitted for q2).
    const v21EmptyMulti = buildPaseoV21Answers(
      inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["SQLite", undefined, "Yes"],
    );
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: v21EmptyMulti } })).toEqual({
      type: "answer",
      answers: [
        { id: "a", selectedOptions: ["SQLite"] },
        { id: "b", selectedOptions: [] },
        { id: "c", selectedOptions: ["Yes"] },
      ],
    });
  });

  it("accepts a unique verbatim question-text alias alone and rejects when header and unique alias disagree", () => {
    const { card } = cardFor(makeQuestion());

    // Unique question text alias alone works when header is absent.
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { "Which database should we use?": "SQLite" } },
    })).toEqual({
      type: "answer",
      answers: [{ id: "q1", selectedOptions: ["SQLite"] }],
    });

    // Header + unique question alias with matching values -> accept.
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { Database: "PostgreSQL", "Which database should we use?": "PostgreSQL" } },
    })).toEqual({
      type: "answer",
      answers: [{ id: "q1", selectedOptions: ["PostgreSQL"] }],
    });

    // Header + unique question alias with conflicting values -> reject.
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { Database: "SQLite", "Which database should we use?": "PostgreSQL" } },
    })).toHaveProperty("invalid");
  });

  it("relies only on canonical header when multiple questions share identical question text", () => {
    const dupQ = makeQuestion({
      questions: [
        { id: "p", header: "Primary", question: "Pick a region", options: [{ label: "us-east" }, { label: "eu-west" }], multi: false },
        { id: "s", header: "Secondary", question: "Pick a region", options: [{ label: "us-east" }, { label: "eu-west" }], multi: false },
      ],
    });
    const { card, inputQuestions } = cardFor(dupQ);

    // Paseo >=0.21 lets the later question overwrite answers["Pick a region"] with "eu-west".
    const v21 = buildPaseoV21Answers(
      inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["us-east", "eu-west"],
    );
    expect(v21).toEqual({ Primary: "us-east", Secondary: "eu-west", "Pick a region": "eu-west" });
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: v21 } })).toEqual({
      type: "answer",
      answers: [
        { id: "p", selectedOptions: ["us-east"] },
        { id: "s", selectedOptions: ["eu-west"] },
      ],
    });

    // Missing one header: never fall back to the duplicated question text alias!
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { Primary: "us-east", "Pick a region": "us-east" } },
    })).toHaveProperty("invalid");

    // Non-string value under duplicated question text still rejects.
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { Primary: "us-east", Secondary: "eu-west", "Pick a region": 42 as unknown as string } },
    })).toHaveProperty("invalid");

    // Even when allowEmpty is true, sending only the duplicated question text with no headers is ambiguous -> reject.
    const dupEmpty = makeQuestion({
      questions: [
        { id: "p", header: "Primary", question: "Pick a region", options: [{ label: "us-east" }], multi: true },
        { id: "s", header: "Secondary", question: "Pick a region", options: [{ label: "eu-west" }], multi: true },
      ],
      capabilities: { allowOther: false, allowEmpty: true, answerable: true, dismissLabel: null, dismissBehavior: "none" },
    });
    const dupEmptyCard = cardFor(dupEmpty).card;
    expect(parsePermissionDecision(dupEmptyCard, {
      behavior: "allow",
      updatedInput: { answers: { "Pick a region": "us-east" } },
    })).toHaveProperty("invalid");
    // But when one sharing header IS present and the other is empty multi-select, accept cleanly.
    expect(parsePermissionDecision(dupEmptyCard, {
      behavior: "allow",
      updatedInput: { answers: { Primary: "us-east", "Pick a region": "us-east" } },
    })).toEqual({
      type: "answer",
      answers: [
        { id: "p", selectedOptions: ["us-east"] },
        { id: "s", selectedOptions: [] },
      ],
    });
  });

  it("never misattributes or accepts ambiguous answers when one question's header collides with another's question text", () => {
    const colliding = makeQuestion({
      questions: [
        { id: "q0", header: "Framework", question: "Which framework?", options: [{ label: "React" }, { label: "Yes" }], multi: false },
        { id: "q1", header: "Confirm", question: "Framework", options: [{ label: "Yes" }, { label: "No" }], multi: false },
      ],
    });
    const { card, inputQuestions } = cardFor(colliding);

    // Paseo >=0.21 where q1 overwrites answers["Framework"] with "Yes" while q0 was "React" -> MUST reject.
    const v21Overwrite = buildPaseoV21Answers(
      inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["React", "Yes"],
    );
    expect(v21Overwrite).toEqual({ Framework: "Yes", "Which framework?": "React", Confirm: "Yes" });
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: v21Overwrite } })).toHaveProperty("invalid");

    // Paseo >=0.21 where both happened to be "Yes" -> unique alias "Which framework?" independently confirms q0.
    const v21Same = buildPaseoV21Answers(
      inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["Yes", "Yes"],
    );
    expect(parsePermissionDecision(card, { behavior: "allow", updatedInput: { answers: v21Same } })).toEqual({
      type: "answer",
      answers: [
        { id: "q0", selectedOptions: ["Yes"] },
        { id: "q1", selectedOptions: ["Yes"] },
      ],
    });

    // Missing Confirm header: NEVER treat q0's header "Framework" as q1's question-text alias!
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { Framework: "Yes" } },
    })).toHaveProperty("invalid");
    expect(parsePermissionDecision(card, {
      behavior: "allow",
      updatedInput: { answers: { "Which framework?": "React", Framework: "Yes" } },
    })).toHaveProperty("invalid");

    // Reversed order with empty multi-select q1: q0's question alias writes "Framework": "Yes" while q1 was empty -> MUST reject as ambiguous.
    const reversed = makeQuestion({
      questions: [
        { id: "q0", header: "Confirm", question: "Framework", options: [{ label: "Yes" }, { label: "No" }], multi: false },
        { id: "q1", header: "Framework", question: "Which framework?", options: [{ label: "React" }, { label: "Yes" }], multi: true },
      ],
      capabilities: { allowOther: false, allowEmpty: undefined, answerable: true, dismissLabel: null, dismissBehavior: "none" },
    });
    const rev = cardFor(reversed);
    const revEmptyQ1 = buildPaseoV21Answers(
      rev.inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["Yes", undefined],
    );
    expect(revEmptyQ1).toEqual({ Confirm: "Yes", Framework: "Yes" });
    expect(parsePermissionDecision(rev.card, { behavior: "allow", updatedInput: { answers: revEmptyQ1 } })).toHaveProperty("invalid");

    // Reversed order where q1 IS answered: q1 overwrites "Framework" with "React" and sets "Which framework?": "React" -> unambiguous.
    const revBoth = buildPaseoV21Answers(
      rev.inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["Yes", "React"],
    );
    expect(parsePermissionDecision(rev.card, { behavior: "allow", updatedInput: { answers: revBoth } })).toEqual({
      type: "answer",
      answers: [
        { id: "q0", selectedOptions: ["Yes"] },
        { id: "q1", selectedOptions: ["React"] },
      ],
    });

    // Headerless duplicate questions (uniqueHeaders makes H[0]="Which size?", H[1]="Which size? (2)", both Q="Which size?"):
    // Paseo >=0.21 overwrites H[0] with q1's answer -> ambiguous, MUST reject!
    const sameQuestionNoHeader = makeQuestion({
      questions: [
        { id: "b", question: "Which size?", options: [{ label: "S" }, { label: "M" }], multi: false },
        { id: "c", question: "Which size?", options: [{ label: "S" }, { label: "M" }], multi: false },
      ],
    });
    const dupNoH = cardFor(sameQuestionNoHeader);
    const v21Overwritten = buildPaseoV21Answers(
      dupNoH.inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["M", "S"],
    );
    expect(v21Overwritten).toEqual({ "Which size?": "S", "Which size? (2)": "S" });
    expect(parsePermissionDecision(dupNoH.card, { behavior: "allow", updatedInput: { answers: v21Overwritten } })).toHaveProperty("invalid");
    // Legacy <0.21 with distinct values stays unambiguous.
    expect(parsePermissionDecision(dupNoH.card, {
      behavior: "allow",
      updatedInput: { answers: { "Which size?": "M", "Which size? (2)": "S" } },
    })).toEqual({
      type: "answer",
      answers: [
        { id: "b", selectedOptions: ["M"] },
        { id: "c", selectedOptions: ["S"] },
      ],
    });

    // Mutual cross-collision (H0=Q1="A", H1=Q0="B"): Paseo >=0.21 overwrites A -> MUST reject!
    const mutual = makeQuestion({
      questions: [
        { id: "q0", header: "A", question: "B", options: [{ label: "x" }, { label: "y" }], multi: false },
        { id: "q1", header: "B", question: "A", options: [{ label: "x" }, { label: "y" }], multi: false },
      ],
    });
    const mut = cardFor(mutual);
    const mutV21 = buildPaseoV21Answers(
      mut.inputQuestions.map((q) => ({ header: String(q.header), question: String(q.question) })),
      ["x", "y"],
    );
    expect(mutV21).toEqual({ A: "y", B: "y" });
    expect(parsePermissionDecision(mut.card, { behavior: "allow", updatedInput: { answers: mutV21 } })).toHaveProperty("invalid");
  });

  it("rejects unknown keys and obeys redactDecisionRow across every validation error message", () => {
    const canaryCard = makeQuestion({
      questions: [
        { id: "q0", header: "CANARY_HDR_0", question: "CANARY_Q_0", options: [{ label: "CANARY_OPT_0" }, { label: "CANARY_OPT_1" }], multi: false },
        { id: "q1", header: "CANARY_HDR_1", question: "CANARY_HDR_0", options: [{ label: "CANARY_OPT_2" }], multi: false },
      ],
      redactDecisionRow: true,
    });
    const { card } = cardFor(canaryCard);

    const invalidResponses: ProviderPermissionResponse[] = [
      // Unknown key
      { behavior: "allow", updatedInput: { answers: { CANARY_HDR_0: "CANARY_OPT_0", CANARY_HDR_1: "CANARY_OPT_2", CANARY_EXTRA_KEY: "CANARY_VAL" } } },
      // Non-string value
      { behavior: "allow", updatedInput: { answers: { CANARY_HDR_0: 123 as unknown as string, CANARY_HDR_1: "CANARY_OPT_2" } } },
      // Conflicting unique alias
      { behavior: "allow", updatedInput: { answers: { CANARY_HDR_0: "CANARY_OPT_0", CANARY_Q_0: "CANARY_OPT_1", CANARY_HDR_1: "CANARY_OPT_2" } } },
      // Ambiguous colliding key
      { behavior: "allow", updatedInput: { answers: { CANARY_HDR_0: "CANARY_OPT_2", CANARY_HDR_1: "CANARY_OPT_2" } } },
      // Missing required answer
      { behavior: "allow", updatedInput: { answers: { CANARY_Q_0: "CANARY_OPT_0" } } },
      // Empty required answer
      { behavior: "allow", updatedInput: { answers: { CANARY_Q_0: "   ", CANARY_HDR_1: "CANARY_OPT_2" } } },
    ];

    for (const resp of invalidResponses) {
      const res = parsePermissionDecision(card, resp);
      expect(res).toHaveProperty("invalid");
      if ("invalid" in res) {
        expect(res.invalid).not.toContain("CANARY_");
      }
    }

    // Duplicated question text with redactDecisionRow=true also leaks nothing when rejected.
    const dupCanary = makeQuestion({
      questions: [
        { id: "q0", header: "CANARY_H_A", question: "CANARY_DUP_Q", options: [{ label: "A" }], multi: true },
        { id: "q1", header: "CANARY_H_B", question: "CANARY_DUP_Q", options: [{ label: "B" }], multi: true },
      ],
      capabilities: { allowOther: false, allowEmpty: true, answerable: true, dismissLabel: null, dismissBehavior: "none" },
      redactDecisionRow: true,
    });
    const dupRes = parsePermissionDecision(cardFor(dupCanary).card, {
      behavior: "allow",
      updatedInput: { answers: { CANARY_DUP_Q: "A" } },
    });
    expect(dupRes).toHaveProperty("invalid");
    if ("invalid" in dupRes) expect(dupRes.invalid).not.toContain("CANARY_");
  });
});

describe("A2: read-only question cards render the notice in Paseo's visible question field", () => {
  it("surfaces the read-only notice inside rendered input.questions[].question while keeping original question and options", () => {
    const readOnly = makeQuestion({
      capabilities: { allowOther: false, allowEmpty: false, answerable: false, dismissLabel: null, dismissBehavior: "none" },
      redactDecisionRow: true,
    });

    const withAttach = cardFor(readOnly, true);
    const qAttach = withAttach.inputQuestions[0]!;
    expect(String(qAttach.question)).toContain("Read-only");
    expect(String(qAttach.question)).toContain(readOnlyQuestionNotice(true));
    expect(String(qAttach.question)).toContain("Which database should we use?");
    expect(qAttach.options).toEqual([
      { label: "SQLite", description: "Embedded file DB" },
      { label: "PostgreSQL", description: "Relational server" },
    ]);
    expect(qAttach.dismissLabel).toBeUndefined();
    expect(withAttach.built.request.title).toBe("Which database should we use?");
    expect(withAttach.built.request.description).toBe(readOnlyQuestionNotice(true));

    // When backend cannot attach terminal, notice omits "(use Terminal from the chat input)".
    const withoutAttach = cardFor(readOnly, false);
    const qNoAttach = withoutAttach.inputQuestions[0]!;
    expect(String(qNoAttach.question)).toContain(readOnlyQuestionNotice(false));
    expect(String(qNoAttach.question)).not.toContain("use Terminal from the chat input");
    expect(String(qNoAttach.question)).toContain("Which database should we use?");

    // Custom entry.description (e.g. cut-off / multi-question / multi-select) is surfaced inside rendered question text.
    const customNotice = "Part of this question is cut off in the terminal. Answer in the terminal (use Terminal from the chat input).";
    const truncatedReadOnly = makeQuestion({
      description: customNotice,
      truncated: true,
      truncationReason: "screen_cutoff",
      capabilities: { allowOther: false, allowEmpty: false, answerable: false, dismissLabel: null, dismissBehavior: "none" },
    });
    const qTrunc = cardFor(truncatedReadOnly, true).inputQuestions[0]!;
    expect(String(qTrunc.question)).toContain(customNotice);
    expect(String(qTrunc.question)).toContain("Which database should we use?");

    // Multi-question read-only card surfaces notice on every question tab.
    const multiReadOnly = makeQuestion({
      questions: [
        { id: "q1", header: "DB", question: "First question?", options: [{ label: "A" }], multi: false },
        { id: "q2", header: "Cache", question: "Second question?", options: [{ label: "B" }], multi: false },
      ],
      capabilities: { allowOther: false, allowEmpty: false, answerable: false, dismissLabel: null, dismissBehavior: "none" },
    });
    const multiQs = cardFor(multiReadOnly, true).inputQuestions;
    expect(String(multiQs[0]!.question)).toContain(readOnlyQuestionNotice(true));
    expect(String(multiQs[0]!.question)).toContain("First question?");
    expect(String(multiQs[1]!.question)).toContain(readOnlyQuestionNotice(true));
    expect(String(multiQs[1]!.question)).toContain("Second question?");

    // Empty-options read-only card sets a non-misleading placeholder for Paseo's fallback text input.
    const emptyOptsReadOnly = makeQuestion({
      questions: [{ id: "q1", header: "Submit", question: "Review answers", options: [], multi: false }],
      capabilities: { allowOther: false, allowEmpty: false, answerable: false, dismissLabel: null, dismissBehavior: "none" },
    });
    expect(cardFor(emptyOptsReadOnly, true).inputQuestions[0]!.placeholder).toBe("Answer in the terminal");

    // Answerable cards keep question text verbatim without any read-only banner.
    const answerable = cardFor(makeQuestion(), true);
    expect(answerable.inputQuestions[0]!.question).toBe("Which database should we use?");
    expect(answerable.inputQuestions[0]!.placeholder).toBeUndefined();

    // Read-only card still refuses both allow and deny and respects redactDecisionRow on decision rows.
    expect(parsePermissionDecision(withAttach.card, { behavior: "allow", updatedInput: { answers: { Database: "SQLite" } } })).toHaveProperty("invalid");
    expect(parsePermissionDecision(withAttach.card, { behavior: "deny" })).toHaveProperty("invalid");
    const row = buildDecisionRow(withAttach.card, "Claude Code", "withdrawn", "system");
    expect(row.title).toBe("Question");
    expect(row.answers).toBeUndefined();
  });
});
