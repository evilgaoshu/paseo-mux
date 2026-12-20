// Follow-up to #503: the history-echo exclusion must not hide a real mid-text slash menu.
// Row shapes below are copied from live Claude Code 2.1.353 captures (`x /keyb` + Down, `please run /co`):
// menu rows are indented, carry a description, and Enter on a highlighted row ACCEPTS it (`x /keybindings`)
// instead of submitting.
import { describe, expect, it } from "vitest";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";
import { verifyPastedInput } from "../server/harness/prompt-guard-verify.js";

const RULE = "─".repeat(72);
function claudeRuled(interior: string[], above: string[]): string {
  return [...above, RULE, ...interior, RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");
}

describe("completion guard: mid-text slash menus stay refused (#503 follow-up)", () => {
  it("refuses a single highlighted row above text that does not start with `/`", () => {
    const screen = claudeRuled(["❯\u00a0x /keyb"], ["  ❯ /keybindings                Open your keyboard shortcuts file"]);
    expect(parseInputBox("claude", screen)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/keybindings"],
      text: "x /keyb",
    });
    expect(verifyPastedInput("claude", screen, "x /keyb")).toEqual({ ok: false, reason: "completion_menu" });
  });

  it("refuses a highlighted multi-row menu and an unhighlighted one above mid-text", () => {
    const rows = [
      "    /copy                       Copy the last response to clipboard",
      "    /color                      Set the prompt bar color for this session",
      "    /config                     Open settings",
    ];
    const unhighlighted = claudeRuled(["❯\u00a0please run /co"], rows);
    expect(verifyPastedInput("claude", unhighlighted, "please run /co")).toEqual({ ok: false, reason: "completion_menu" });
    const highlighted = claudeRuled(["❯\u00a0please run /co"], ["  ❯ /copy                       Copy the last response to clipboard", ...rows.slice(1)]);
    expect(parseInputBox("claude", highlighted)).toMatchObject({ kind: "completion_menu", menuKind: "slash" });
  });

  it("still ignores bare column-0 history echoes above non-slash text", () => {
    const notice = "                  tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf";
    for (const above of [
      ["❯ /model", notice],
      ["❯ /clear", "❯ /model", notice],
      ["❯ /model", "  ⎿  Set model to Opus 5.5", notice],
    ]) {
      expect(verifyPastedInput("claude", claudeRuled(["❯\u00a0hello world"], above), "hello world")).toEqual({ ok: true });
    }
  });

  it("a real highlighted menu row below history is still found", () => {
    const screen = claudeRuled(
      ["❯\u00a0x /clea"],
      ["❯ /model", "  ⎿  Set model to Opus 5.5", "  ❯ /clear                      Clear conversation history"],
    );
    expect(parseInputBox("claude", screen)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/clear"],
      text: "x /clea",
    });
  });
});
