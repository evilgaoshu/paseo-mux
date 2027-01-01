import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";
import { submit } from "./codex-submit.js";

/** The captured screen with its styling. */
const screen = (scenario: string) => readFile(new URL(`./fixtures/tui/codex/${scenario}.screen.txt`, import.meta.url), "utf8");

/** Each of these has a footer that no single-line pattern knows, under a composer without rules. */
const EMPTY = [
  // A paused goal, under a status line that wraps inside the thread's name.
  "footer-goal-paused-bg-60x24",
  // A running goal and its elapsed time.
  "footer-goal-active-bg-120x40",
  // A model whose name says nothing about Codex.
  "footer-custom-model-bg-80x24",
  // No status line at all, only the row of hints with the goal on it.
  "footer-no-status-goal-bg-44x24",
];

/** `capture` with `from`, which it must hold, replaced. */
const edited = (capture: string, from: string | RegExp, to: string): string => {
  const result = capture.replace(from, to);
  expect(result, String(from)).not.toBe(capture);
  return result;
};

describe("Codex footer under a shaded composer (real captures)", () => {
  it.each(EMPTY)("reads an empty input box above the footer of %s, styled or plain", async (scenario) => {
    const styled = await screen(scenario);
    expect(parseInputBox("codex", styled)).toEqual({ kind: "empty" });
    expect(parseInputBox("codex", stripAnsi(styled))).toEqual({ kind: "empty" });
  });

  it("reads a draft that quotes footer rows as the draft, all of it, and nothing of the footer", async () => {
    const styled = await screen("footer-quoted-draft-bg-80x24");
    const draft = { kind: "draft", text: "the footer said\ngpt-fixture default · /tmp\nGoal paused (/goal resume)" };
    expect(parseInputBox("codex", styled)).toEqual(draft);
    expect(parseInputBox("codex", stripAnsi(styled))).toEqual(draft);
  });

  it("keeps a wrapped thread name that holds a cursor glyph out of the draft", async () => {
    const parsed = parseInputBox("codex", await screen("dialog-quoted-bg-80x24"));
    expect(parsed).toMatchObject({ kind: "draft", text: "Resume goal\nLeave paused" });
  });

  it.each([
    "Pursuing goal",
    "Pursuing goal (1h 5m)",
    "Pursuing goal (12.5K / 50K)",
    "Goal stalled (/goal resume)",
    "Goal hit usage limits (/goal resume)",
    "Goal unmet (63.9K / 50K tokens)",
    "Goal abandoned",
    "Goal achieved",
    "Goal achieved (2d 3h 4m)",
    "Goal achieved (40K tokens)",
  ])("knows the indicator `%s`", async (indicator) => {
    const paused = stripAnsi(await screen("footer-goal-paused-bg-60x24"));
    expect(parseInputBox("codex", edited(paused, "Goal paused (/goal resume)", indicator))).toEqual({ kind: "empty" });
  });

  it("looks for the composer above the footer, whatever a wrapped thread name starts with", async () => {
    const paused = stripAnsi(await screen("footer-goal-paused-bg-60x24"));
    expect(parseInputBox("codex", edited(paused, "  session", "  › session"))).toEqual({ kind: "empty" });
  });

  it("takes a new item on a wrapped row after a separator, but not in the grey of the hints", async () => {
    const paused = edited(await screen("footer-goal-paused-bg-60x24"), /\n {2}[^\n]*for agents[^\n]*/, "");
    const wrapped = (colour: string) =>
      edited(paused, /\x1b\[38;2;245;194;231mfirst saved.*\n.*/, `\x1b[39m\n  \x1b[38;2;${colour}mfirst saved session\x1b[39m`);
    expect(parseInputBox("codex", wrapped("245;194;231"))).toEqual({ kind: "empty" });
    expect(parseInputBox("codex", wrapped("132;132;132"))).toEqual({ kind: "unknown" });
  });

  it("takes a wrapped status line with no hint row under it only by its colours", async () => {
    const styled = await screen("footer-wrapped-draft-bg-60x24");
    expect(parseInputBox("codex", styled)).toEqual({ kind: "draft", text: "a draft above the status line" });
    expect(parseInputBox("codex", stripAnsi(styled))).toEqual({ kind: "unknown" });
    // A row in the grey of the key hints is no part of the status line, such as a history search under it.
    const search = `${styled.trimEnd()}\n  \x1b[38;2;132;132;132mreverse-i-search: \x1b[39m\n`;
    expect(parseInputBox("codex", search)).toEqual({ kind: "unknown" });
  });

  it("presses Enter under such a status line after looking at it in colour, and only at the same text", async () => {
    const typed = await screen("footer-wrapped-draft-bg-60x24");
    const empty = edited(typed, "a draft above the status line", "\x1b[2mAsk Codex to do anything\x1b[22m");
    const other = edited(typed, "my-own-model", "another-model");
    const send = (colour: string) =>
      submit("a draft above the status line", (pasted, styled, entered) => (!pasted || entered ? empty : styled ? colour : typed), "ansi");
    expect((await send(typed)).result).toMatchObject({ type: "accepted" });
    const changed = await send(other);
    expect(changed.result).toMatchObject({ type: "written_not_submitted" });
    expect(changed.writes).toEqual(["pane.send_text"]);
  }, 30_000);

  it("proves nothing by a row it does not know, or in the wrong place", async () => {
    const paused = await screen("footer-goal-paused-bg-60x24");
    const unknown = { kind: "unknown" };
    for (const broken of [
      edited(paused, "for agents", "for sharks"),
      // An indicator counts only as a whole.
      edited(paused, "Goal paused (/goal resume)", "maybe Goal paused (/goal resume)"),
      edited(paused, "Goal paused (/goal resume)", "Goal paused (/goal resume) maybe"),
      edited(paused, "Goal paused (/goal resume)", "Goal pondering (/goal resume)"),
      edited(paused, "/tmp/pmx-workspace", "workspace"),
      // Without the blank row that closes the composer, the footer could be its text.
      edited(paused, /\x1b\[48;2;30;30;30m\n\n(?=\x1b\[49m)/, "\x1b[48;2;30;30;30m\n"),
    ]) {
      expect(parseInputBox("codex", broken)).toEqual(unknown);
      expect(parseInputBox("codex", stripAnsi(broken))).toEqual(unknown);
    }
    // Only a styled read shows these: the blank row is not the composer's, or the "footer" is still inside it.
    expect(parseInputBox("codex", edited(paused, /\x1b\[48;2;30;30;30m(?=\n\n\x1b\[49m)/, "\x1b[49m"))).toEqual(unknown);
    expect(parseInputBox("codex", edited(paused, "\x1b[49m  ", "  "))).toEqual(unknown);
  });

  it.each([
    "tab to queue message",
    "esc to interrupt",
    "esc twice to interrupt",
    "esc again to edit previous message",
    "Plan mode (shift+tab to cycle)",
    "Shell mode",
    "NORMAL",
    "IDE context",
    "100% context left",
    "12.3K used",
    "⚠ 2 warnings · /warnings to view",
  ])("knows the hint `%s`", async (hint) => {
    const paused = stripAnsi(await screen("footer-goal-paused-bg-60x24"));
    expect(parseInputBox("codex", edited(paused, "← for agents", hint))).toEqual({ kind: "empty" });
  });

  it("keeps to the indent and the three rows a footer is drawn in", async () => {
    const paused = stripAnsi(await screen("footer-goal-paused-bg-60x24"));
    for (const broken of [
      edited(paused, "  session", "    session"),
      edited(paused, "  ← for agents", "← for agents"),
      edited(paused, "  session", "  session\n  and\n  more"),
    ]) {
      expect(parseInputBox("codex", broken)).toEqual({ kind: "unknown" });
    }
  });

  // A pane of 5 rows draws no footer, and herdr-core's plain read has no paint to show that these rows are a draft.
  it.each(["footer-none-draft-bg-80x5", "footer-none-typed-draft-bg-80x5"])(
    "writes nothing over the draft of %s, whose last paragraph reads like a footer",
    async (scenario) => {
      const draft = await screen(scenario);
      expect(parseInputBox("codex", stripAnsi(draft)).kind).not.toBe("empty");
      const { result, writes } = await submit("hello from paseo", () => draft, "observed");
      expect(result).toMatchObject({ type: "rejected" });
      expect(writes).toEqual([]);
    },
  );

  it("reads one typed line above a goal footer as a draft on a plain read", async () => {
    const paused = stripAnsi(await screen("footer-goal-paused-bg-60x24"));
    const typed = edited(paused, "Ask Codex to do anything", "half a sentence");
    expect(parseInputBox("codex", typed)).toEqual({ kind: "draft", text: "half a sentence" });
    // A footer the older patterns know too: still the one line that may be a suggestion (#587).
    const running = stripAnsi(await screen("footer-goal-active-bg-120x40"));
    const known = edited(
      edited(running, "Ask Codex to do anything", "half a sentence"),
      /\n {2}[^\n]*Pursuing goal[^\n]*/,
      "\n  ? for shortcuts",
    );
    expect(parseInputBox("codex", known)).toEqual({ kind: "unknown", boxRecognised: true });
  });

  it("delivers a message over a goal footer and a custom model, with either kind of styled read", async () => {
    for (const scenario of EMPTY) {
      const idle = await screen(scenario);
      const typed = edited(idle, "\x1b[2mAsk Codex to do anything", "\x1b[0mhello from paseo");
      for (const reads of ["ansi", "observed"] as const) {
        const { result, writes } = await submit("hello from paseo", (pasted, _styled, entered) => (pasted && !entered ? typed : idle), reads);
        expect(result, `${scenario} ${reads}`).toMatchObject({ type: "accepted" });
        expect(writes.length, `${scenario} ${reads}`).toBeGreaterThan(0);
      }
    }
  }, 30_000);

  it("finds no panel left open above such a footer", async () => {
    for (const scenario of EMPTY) {
      const styled = await screen(scenario);
      for (const text of [styled, stripAnsi(styled)]) {
        const state = await codexAdapter.inspectTerminalOverlay!(
          { paneId: "p", terminalId: "t", instanceId: "1", ref: null, pid: 1 } as never,
          {
            request: (async (method: string) =>
              method === "pane.observe_styled"
                ? { type: "pane_styled_screen", screen: styled }
                : { type: "pane_read", read: { pane_id: "p", text } }) as never,
            signal: new AbortController().signal,
            capabilities: () => ({ ansiScreenRead: false, styledObservation: true }) as never,
          },
        );
        expect(state, scenario).toBe("closed");
      }
    }
  });
});
