import { describe, expect, it } from "vitest";
import { normalizeDrawnCursor } from "../server/harness/prompt-guard-observe.js";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";

const RULE = "─".repeat(60);
const box = (row: string) => normalizeDrawnCursor(`${RULE}\n${row}\n${RULE}\n  ⏵⏵ auto mode on · esc to interrupt`);
// `tmux capture-pane -e`, Claude Code 2.1.353 with messages queued: a greyed `❯`, then `ESC[39m` under the drawn cursor.
const GREYED = "\x1b[38;5;248m❯ \x1b[7m\x1b[39mP\x1b[0;2mress up to edit queued messages\x1b[0m";

describe("drawn cursor on a greyed prompt", () => {
  it("reads the queued placeholder as an empty box, so a second message is not refused", () => {
    expect(parseInputBox("claude", box(GREYED))).toMatchObject({ kind: "empty" });
  });

  it("still reads typed text with the cursor on its first letter as a draft", () => {
    expect(parseInputBox("claude", box(GREYED.replace("\x1b[0;2m", "\x1b[0m")))).toMatchObject({ kind: "draft" });
  });
});
