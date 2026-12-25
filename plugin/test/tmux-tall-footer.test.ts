import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyTmuxScreenStatus, TmuxStateTracker } from "../server/tmux/detect.js";

/** Real captured screens (`fixtures/tui/claude`); the variants below only remove or repeat rows of them. */
const screenOf = (scenario: string): string =>
  readFileSync(new URL(`./fixtures/tui/claude/${scenario}.screen.txt`, import.meta.url), "utf8");

describe("Claude footer under a tall statusLine", () => {
  // #546: a startup redraw under a tall `statusLine` read as `working`, and the first message was refused.
  it("knows an idle Claude composer under a tall statusLine or the don't-ask mode line, and keeps a running turn working", () => {
    const changed = (screen: string) => classifyTmuxScreenStatus("claude", screen, { changedSinceLastSample: true });
    const idle = { status: "idle", rule: "idle_prompt" };
    for (const scenario of ["statusline-tall", "mode-dont-ask"]) {
      expect(changed(screenOf(scenario)), scenario).toEqual(idle);
    }

    // The same pane as `+ New` sees it: ready before the status line has drawn, then redrawn.
    const tracker = new TmuxStateTracker();
    tracker.observe("%1", "claude", screenOf("idle"));
    expect(tracker.observe("%1", "claude", screenOf("statusline-tall")).state.status).toBe("idle");

    const running = screenOf("statusline-tall-working");
    expect(changed(running)).toEqual({ status: "working", rule: "esc_cancel_footer" });
    // Without `esc to interrupt`, the spinner still keeps a tall footer from counting as idle, whatever its verb.
    const noHint = running.replace(" · esc to interrupt", "");
    for (const screen of [noHint, noHint.replace(/· Symbioting…/, "* Flambéing…")]) {
      expect(changed(screen).status).toBe("working");
    }

    // Past six rows every part is required: the mode line last and uncut, the input box, and a bounded height.
    const tall = screenOf("statusline-tall");
    const modeLine = "⏸ manual mode on · ← for agents";
    for (const [what, screen] of [
      ["no mode line", tall.replace(modeLine, "row 7")],
      ["mode line cut", tall.replace(modeLine, "⏸ manual mode on · ← for…")],
      ["rows below the mode line", tall.replace(modeLine, `${modeLine}\n  more output`)],
      ["mode line only quoted", tall.replace(modeLine, `the footer says ${modeLine}`)],
      ["no input box", tall.replace(/^❯.*$/m, "  plain text")],
      ["footer too tall", tall.replace("  row 2", Array.from({ length: 12 }, (_, i) => `  extra ${i}`).join("\n"))],
    ] as const) {
      expect(changed(screen), what).toEqual({ status: "working", rule: "screen_changed" });
    }
  });
});
