// Single-question multi-select AskUserQuestion (#566): tick exactly the chosen options, then Submit.
import { describe, expect, it } from "vitest";
import { detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { parseAnswer } from "../server/approvals-cards.js";
import { parseClaudeQuestionDialog } from "../server/harness/claude/ask-user-question-parse.js";
import { labelsJoinUnambiguously } from "../server/harness/claude/ask-user-question-ticks.js";
import type { TranscriptAskQuestion } from "../server/harness/claude/ask-user-question-transcript.js";
import type { PendingQuestion } from "../server/harness/types.js";
import { type MockRigOptions, makeRig, withLocalTranscript } from "./support/claude-question-rig.js";
import { loadRecordedTuiSequence, loadStaticTuiFixture } from "./support/tui-replay.js";

const LABELS = ["Logging", "Metrics", "Tracing"];
const FEATURES: TranscriptAskQuestion = {
  question: "Which features should we enable?", header: "Features", multiSelect: true,
  options: LABELS.map((label) => ({ label })),
};
const transcript = (questions: TranscriptAskQuestion[] = [FEATURES]): string[] => [JSON.stringify({
  type: "assistant", uuid: "u-ticks", parentUuid: null,
  message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_ticks", name: "AskUserQuestion", input: { questions } }] },
})];
const flow = (suffix: string) => loadRecordedTuiSequence("claude", `question-multi-select-flow${suffix}`).steps;
const WIDE = flow("");
const [OPEN, , , , , ON_OTHER, ON_SUBMIT, CLOSED] = WIDE.map((s) => s.screen) as [string, string, string, string, string, string, string, string];

const OTHER_ROW = 3;
const SUBMIT_ROW = 4;
/** The dialog as Claude Code draws it, from its own recorded frames; the first test holds it against all of them. */
function draw(cursor: number, ticks: readonly boolean[]): string {
  let row = -1;
  const body = (cursor === OTHER_ROW ? ON_OTHER : cursor === SUBMIT_ROW ? ON_SUBMIT : OPEN).split("\n");
  return body.map((line) => {
    const option = /^ {2}[❯ ] (\d)\. \[.\] (.*)$/.exec(line);
    if (!option && !/^ {2}[❯ ] {4}Submit$/.test(line)) return line;
    row++;
    const marker = `  ${row === cursor ? "❯" : " "}`;
    return option ? `${marker} ${option[1]}. [${ticks[row] ? "✔" : " "}] ${option[2]}` : `${marker}    Submit`;
  }).join("\n");
}

class Terminal {
  cursor = 0;
  ticks = [false, false, false];
  closed = false;
  keys: string[] = [];
  /** Runs after each key, to interfere as a person at the terminal would. */
  after: (key: string) => void = () => {};
  screen = (): string => (this.closed ? CLOSED : draw(this.cursor, this.ticks));
  press = (keys: readonly string[]): unknown => {
    expect(keys).toHaveLength(1);
    const key = keys[0]!;
    this.keys.push(key);
    if (key === "down") this.cursor = Math.min(this.cursor + 1, SUBMIT_ROW);
    else if (key === "up") this.cursor = Math.max(this.cursor - 1, 0);
    else if (key === "space" && this.cursor < OTHER_ROW) this.ticks[this.cursor] = !this.ticks[this.cursor];
    else if (key === "enter" && this.cursor === SUBMIT_ROW) this.closed = true;
    else throw new Error(`unexpected ${key} on row ${this.cursor}`);
    this.after(key);
    return { type: "ok", mode: "best-effort" };
  };
  get submitted(): string[] | null { return this.closed ? LABELS.filter((_, i) => this.ticks[i]) : null; }
}

type Rig = ReturnType<typeof makeRig>;
const cardOf = async (rig: Rig): Promise<PendingQuestion> => {
  const snap = await rig.support.snapshotApprovals!(rig.target, null, rig.signal, rig.ctx());
  return (snap === "unsupported" ? undefined : snap.pending[0]) as PendingQuestion;
};
const answer = (rig: Rig, card: PendingQuestion, selectedOptions: string[], customInput?: string) =>
  rig.support.resolveApproval!(rig.target, card.id, { type: "answer", answers: [{ id: card.questions[0]!.id, selectedOptions, ...(customInput ? { customInput } : {}) }] }, rig.signal, rig.ctx());
const withTerminal = (fn: (rig: Rig, term: Terminal) => Promise<void>, options: Partial<MockRigOptions> = {}, questions?: TranscriptAskQuestion[]) =>
  withLocalTranscript(transcript(questions), ({ cwd, host }) => {
    const term = new Terminal();
    return fn(makeRig({ screen: term.screen, onGuardedSend: term.press, cwd, host, ...options }), term);
  });
const SUBSETS = Array.from({ length: 7 }, (_, i) => LABELS.filter((_label, bit) => ((i + 1) >> bit) & 1));

describe("Claude multi-select AskUserQuestion (#566)", () => {
  it("draws every recorded frame exactly as Claude Code does", () => {
    const states: Array<[number, number[]]> = [[0, []], [0, [0]], [1, [0]], [2, [0]], [2, [0, 2]], [3, [0, 2]], [4, [0, 2]]];
    for (const [i, [cursor, ticked]] of states.entries()) {
      expect(draw(cursor, LABELS.map((_, row) => ticked.includes(row)))).toBe(WIDE[i]!.screen);
    }
  });

  it.each(["", "-45x20"])("presses the recorded keys one by one (question-multi-select-flow%s)", async (suffix) => {
    const steps = flow(suffix);
    let step = 0;
    await withTerminal(async (rig) => {
      const card = await cardOf(rig);
      expect(card).toMatchObject({ capabilities: { answerable: true, allowOther: false, allowEmpty: false }, questions: [{ id: "toolu_ticks", question: FEATURES.question, multi: true }] });
      expect((await answer(rig, card, ["Logging", "Tracing"])).type).toBe("resolved");
      expect(rig.sentWrites.map((w) => w.keys)).toEqual(steps.slice(1).map((s) => s.keys));
      expect(await cardOf(rig)).toBeUndefined();
    }, { screen: () => steps[step]!.screen, onGuardedSend: () => { step++; return { type: "ok", mode: "best-effort" }; } });
  });

  it("submits exactly the chosen options, whatever was ticked and wherever the cursor was", async () => {
    for (const chosen of SUBSETS) {
      for (const before of [[], ...SUBSETS]) {
        for (const cursor of [0, 2, OTHER_ROW, SUBMIT_ROW]) {
          await withTerminal(async (rig, term) => {
            term.ticks = LABELS.map((label) => before.includes(label));
            term.cursor = cursor;
            expect((await answer(rig, await cardOf(rig), chosen)).type).toBe("resolved");
            expect(term.submitted).toEqual(chosen);
          });
        }
      }
    }
  });

  it("reads as waiting, and keeps its card, on every row", async () => {
    await withTerminal(async (rig, term) => {
      const { id } = await cardOf(rig);
      for (term.cursor = 0; term.cursor <= SUBMIT_ROW; term.cursor++) {
        expect(detectScreenBlockedPrompt("claude", term.screen())).toBe("selection_menu");
        expect((await cardOf(rig)).id).toBe(id);
      }
    });
    expect(detectScreenBlockedPrompt("claude", "1. [ ] todo\n2. [x] done\n❯ Submit\n")).toBeNull();
  });

  it("refuses an empty, unknown, repeated or typed answer with zero keys", async () => {
    await withTerminal(async (rig, term) => {
      const card = await cardOf(rig);
      for (const [labels, custom] of [[[]], [["Logging", "Alerts"]], [["Logging", "Logging"]], [["Type something else"]], [["Logging"], "and more"]] as Array<[string[], string?]>) {
        expect(await answer(rig, card, labels, custom)).toMatchObject({ type: "rejected" });
      }
      expect(term.keys).toEqual([]);
    });
  });

  it.each<[string, (term: Terminal, key: string) => void, string[]]>([
    ["another option gets ticked", (term, key) => { if (key === "space") term.ticks[1] = true; }, ["space"]],
    ["the tick does not show", (term, key) => { if (key === "space") term.ticks[0] = false; }, ["space"]],
    ["the cursor jumps", (term, key) => { if (key === "down") term.cursor = SUBMIT_ROW; }, ["space", "down"]],
    ["a tick changes while the cursor moves", (term, key) => { if (key === "down") term.ticks[0] = false; }, ["space", "down"]],
    ["the dialog closes", (term, key) => { if (key === "space") term.closed = true; }, ["space"]],
  ])("sends no further key and never submits when %s", async (_name, interfere, keys) => {
    await withTerminal(async (rig, term) => {
      term.after = (key) => interfere(term, key);
      expect((await answer(rig, await cardOf(rig), ["Logging", "Tracing"])).type).toBe("uncertain");
      expect(term.keys).toEqual(keys);
    });
  });

  it("waits for a tick that the terminal draws late", async () => {
    await withLocalTranscript(transcript(), async ({ cwd, host }) => {
      const term = new Terminal();
      const late: string[] = [];
      const rig = makeRig({
        screen: () => late.pop() ?? term.screen(), cwd, host,
        onGuardedSend: (keys) => {
          if (keys[0] === "space") late.push(term.screen());
          return term.press(keys);
        },
      });
      expect((await answer(rig, await cardOf(rig), ["Logging", "Metrics"])).type).toBe("resolved");
      expect(term.submitted).toEqual(["Logging", "Metrics"]);
    });
  });

  it("stops when the agent stops waiting or another process takes the pane between two keys", async () => {
    for (const change of ["status", "pid"] as const) {
      let sent = 0;
      const keySent = () => sent > 0;
      await withTerminal(async (rig, term) => {
        term.after = () => { sent++; };
        expect((await answer(rig, await cardOf(rig), ["Logging"])).type).toBe("uncertain");
        expect(term.keys).toEqual(["space"]);
      }, change === "status" ? { status: () => (keySent() ? "working" : "blocked") } : { pid: () => (keySent() ? 999 : 4242) });
    }
  });

  it("stays read-only when cut off, typed into, on a remote pane, beside other questions, or not matching the transcript", async () => {
    const readOnly = async (rig: Rig) => {
      const card = await cardOf(rig);
      expect(card.capabilities?.answerable).toBe(false);
      expect((await answer(rig, card, ["Logging"])).type).toBe("rejected");
      expect(rig.sentWrites).toEqual([]);
    };
    const typed = ON_OTHER.replace("4. [ ] Type something else", "4. [✔] my own answer");
    expect(parseClaudeQuestionDialog(typed)).toMatchObject({ multiSelect: true, tickable: false });
    await withTerminal(readOnly, { screen: () => typed });
    await withTerminal(readOnly, { screen: () => OPEN.replace("  ❯ 1.", "  ↑ 1.") });
    await withTerminal(readOnly, { screen: () => OPEN.replace(/^ +Submit\n/m, "") });
    await withTerminal(readOnly, {}, [{ ...FEATURES, multiSelect: false }]);
    await withTerminal(readOnly, {}, [FEATURES, { ...FEATURES, header: "More" }]);
    await withTerminal(readOnly, {}, [{ ...FEATURES, options: [...FEATURES.options, { label: "Alerts" }] }]);
    await readOnly(makeRig({ screen: () => OPEN, terminalId: "hc:box/t2" }));
    expect(parseClaudeQuestionDialog(loadStaticTuiFixture("claude", "question-single-select").screen)).toMatchObject({ navigable: true, tickable: false });
  });

  it("offers no answer when the labels Paseo joins with a comma could be read two ways", () => {
    expect(labelsJoinUnambiguously(["Logging", "Yes, all of it", "No, thanks"])).toBe(true);
    expect(labelsJoinUnambiguously(["A", "B", "A, B"])).toBe(false);
    for (const labels of [LABELS, ["Logging", "Yes, all of it", "No, thanks"]]) {
      expect(parseAnswer(labels.join(", "), labels, true)).toEqual({ selected: labels, custom: undefined });
    }
  });
});
