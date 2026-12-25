import { describe, expect, it } from "vitest";
import { TmuxStateTracker } from "../server/tmux/detect.js";
import { hasCodexImageOnlyComposer } from "../server/tmux/panel-popup.js";
import { loadRecordedTuiSequence } from "./support/tui-replay.js";

const idle = loadRecordedTuiSequence("codex", "image-chips-idle-80x24").steps.map((step) => step.screen);
const running = loadRecordedTuiSequence("codex", "image-chip-working-30x20").steps.map((step) => step.screen);
const [empty, oneImage, twoImages] = idle as [string, string, string];
const [queuedUnderSpinner, queuedWhileStreaming, turnDone] = running as [string, string, string];

/** The status of each screen as the pane shows them in turn. */
function replay(...screens: string[]) {
  const tracker = new TmuxStateTracker();
  return screens.map((screen) => tracker.observe("%0", "codex", screen).state.status);
}

describe("Codex composer holding pasted images on tmux (#603)", () => {
  it("stays idle as images are pasted into an idle composer", () => {
    // The idle footer (`? for shortcuts`) is gone with the first chip.
    expect(oneImage).not.toContain("? for shortcuts");
    expect(replay(empty, oneImage, twoImages)).toEqual(["idle", "idle", "idle"]);
    expect(replay(empty, twoImages)).toEqual(["idle", "idle"]);
  });

  it("stays idle when pasting removes the tip above the composer and reveals an older row", () => {
    expect(empty).toContain("└ Tip: ");
    expect(oneImage).not.toContain("└ Tip: ");
    // The first row of the newer screen was scrolled off before the paste.
    expect(empty.split("\n")).not.toEqual(expect.arrayContaining(oneImage.split("\n").slice(0, 2)));
    expect(replay(empty, oneImage)).toEqual(["idle", "idle"]);
  });

  it("reads a running turn with queued images as working, with or without a spinner", () => {
    expect(replay(queuedUnderSpinner, queuedWhileStreaming)).toEqual(["working", "working"]);
    // A narrow pane shows neither a spinner nor `esc to interrupt` while the reply streams, only the queue hint,
    // so an unchanged screen must not settle to idle either.
    expect(queuedWhileStreaming).not.toMatch(/Working|interrupt/);
    expect(replay(queuedWhileStreaming, queuedWhileStreaming)).toEqual(["working", "working"]);
  });

  it("settles to idle once the turn ends", () => {
    expect(replay(queuedWhileStreaming, turnDone, turnDone)).toEqual(["working", "working", "idle"]);
    // The status line wraps and the warning count is short on a narrow pane; it is still the idle composer.
    expect(hasCodexImageOnlyComposer(turnDone)).toBe(true);
    expect(hasCodexImageOnlyComposer(queuedWhileStreaming)).toBe(false);
  });

  it("stays working when something above the composer changed too", () => {
    const moreOutput = oneImage.replace("  streamed line 2 of the answer", "  streamed line 2 of the answer\n  and more");
    expect(moreOutput).not.toBe(oneImage);
    expect(replay(empty, moreOutput)).toEqual(["idle", "working"]);
  });

  it("stays working when the composer holds more than image chips", () => {
    const withText = oneImage.replace("› [Image #1]", "› [Image #1] and a draft");
    expect(withText).not.toBe(oneImage);
    expect(replay(empty, withText)).toEqual(["idle", "working"]);
  });
});
