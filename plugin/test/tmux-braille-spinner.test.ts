import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyTmuxScreenStatus, stripAnsi, TmuxStateTracker } from "../server/tmux/detect.js";

const WORKING = { status: "working", rule: "braille_spinner" };

/** The frame reported on #546: an idle Claude Code, with one row of the welcome page or of a spinner above the box. */
const claudeFrame = (row: string): string =>
  [
    "Claude Code v2.1.358",
    row,
    "─".repeat(80),
    '❯ Try "how do I log an error?"',
    "─".repeat(80),
    "  ⏵⏵ auto mode on (shift+tab to cycle)",
  ].join("\n");

const classifyBoth = (kind: string, screen: string) =>
  [false, true].map((changedSinceLastSample) => classifyTmuxScreenStatus(kind, screen, { changedSinceLastSample }));

describe("tmux braille spinner rows", () => {
  it("reads Claude's welcome-page decoration as idle, also with welcome text further along the row (#546)", () => {
    const idle = { status: "idle", rule: "idle_prompt" };
    for (const row of [
      "   ⡀                                   ✻",
      "   ⡀            ✻                      Welcome back!",
      "   ⠂                                   Tips for getting started",
      "   ⠄ *                                 /help for help",
    ]) {
      expect(classifyBoth("claude", claudeFrame(row)), row).toEqual([idle, idle]);
    }

    // The same pane as `+ New` sees it: a redraw of the decoration is not a turn.
    const tracker = new TmuxStateTracker();
    tracker.observe("%1", "claude", claudeFrame("   ⡀                                   ✻"));
    expect(tracker.observe("%1", "claude", claudeFrame("   ⠂                                 ✻")).state.status).toBe("idle");
  });

  it("keeps a Claude braille spinner working", () => {
    for (const row of ["   ⠋ Thinking…", "⠹ Loading dialog…", "⣽  Running command...", "⠼ 3 agents running"]) {
      expect(classifyBoth("claude", claudeFrame(row)), row).toEqual([WORKING, WORKING]);
    }
  });

  it("keeps the real agy and Pi spinner captures working by their spinner", () => {
    for (const [agent, scenario] of [
      ["agy", "working"],
      ["agy", "working-draft"],
      ["agy", "working-hc"],
      ["agy", "working-draft-hc"],
      ["pi", "working"],
      ["pi", "working-draft"],
      ["pi", "working-hc"],
      ["pi", "working-draft-hc"],
    ] as const) {
      const screen = readFileSync(new URL(`./fixtures/tui/${agent}/${scenario}.screen.txt`, import.meta.url), "utf8");
      // agy also prints `esc to cancel`, which would answer first; drop it so the spinner row is what decides.
      const noHint = stripAnsi(screen).replace(/^.*esc to cancel.*$/gm, "");
      expect(classifyBoth(agent, noHint), `${agent}/${scenario}`).toEqual([WORKING, WORKING]);
    }
  });

  it("narrows the spinner form for Claude only", () => {
    for (const kind of ["codex", "agy", "pi"]) {
      for (const row of ["⠋ 🔍 Searching", "⣾  [1/3] Running tests", "⠋      Working"]) {
        expect(classifyBoth(kind, `${row}\n> `), `${kind}: ${row}`).toEqual([WORKING, WORKING]);
      }
    }
  });
});
