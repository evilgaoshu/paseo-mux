import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectBlockedPromptBeforeEnter, detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { stripAnsi } from "../server/backend/shell-quote.js";

const FIXTURES = new URL("./fixtures/tui/", import.meta.url);
const KINDS = ["agy", "claude", "codex", "pi"] as const;

/** Every captured screen that reads as a dialog or menu, as plain rows. */
const blockedFixtures = KINDS.flatMap((kind) =>
  readdirSync(new URL(`${kind}/`, FIXTURES))
    .filter((file) => file.endsWith(".screen.txt"))
    .map((file) => ({ kind, file, screen: stripAnsi(readFileSync(new URL(`${kind}/${file}`, FIXTURES), "utf8")) }))
    .filter(({ screen }) => detectScreenBlockedPrompt(kind, screen) !== null),
);

const RULE = "─".repeat(40);
const framed = (above: readonly string[], box: readonly string[], below: readonly string[]): string =>
  [...above, RULE, ...box, RULE, ...below].join("\n");

describe("pre-Enter detection with the typed text set aside", () => {
  it("has captured dialogs for every agent to check against", () => {
    for (const kind of KINDS) expect(blockedFixtures.some((f) => f.kind === kind), kind).toBe(true);
  });

  it.each(blockedFixtures)("keeps $kind/$file blocked whichever of its rows were typed", ({ kind, screen }) => {
    const rows = screen.split("\n").map((row) => row.trim()).filter((row) => row !== "");
    const missed: string[] = [];
    for (let start = 0; start < rows.length; start++) {
      for (let end = start + 1; end <= rows.length; end++) {
        const quoted = rows.slice(start, end).join("\n");
        for (const typed of [quoted, quoted.replace(/^[❯›>→]\s*/, "")]) {
          if (detectBlockedPromptBeforeEnter(kind, screen, typed) === null) missed.push(typed);
        }
      }
    }
    expect(missed).toEqual([]);
  });

  const draft = "1. check logs\n2. run tests";
  const box = ["> 1. check logs", "  2. run tests"];
  const footer = ["esc to cancel    auto"];

  it("sets the draft aside only when the box holds exactly the typed text", () => {
    const screen = framed(["● Running (ls)"], box, footer);
    expect(detectBlockedPromptBeforeEnter("agy", screen, draft)).toBeNull();
    expect(detectBlockedPromptBeforeEnter("agy", screen, "something else")).not.toBeNull();
    expect(detectBlockedPromptBeforeEnter("agy", screen, "1. check logs")).not.toBeNull();
    expect(detectBlockedPromptBeforeEnter("agy", framed(["● Running (ls)"], [...box, "  3. ship"], footer), draft)).not.toBeNull();
  });

  it("never sets aside text outside the box", () => {
    const screen = framed(["Requesting permission for:", "   rm -r build"], box, footer);
    expect(detectBlockedPromptBeforeEnter("agy", screen, draft)).not.toBeNull();
  });

  it.each([
    "  ↑/↓ Navigate · tab Amend",
    "  enter to confirm · esc to cancel",
    "  press enter to submit",
  ])("treats a box over the dialog hint %j as part of a dialog", (hint) => {
    expect(detectBlockedPromptBeforeEnter("agy", framed([], box, [hint]), draft)).not.toBeNull();
  });

  it("reads a list or a key hint in a box without a prompt glyph as a dialog", () => {
    const status = ["/repo (main)"];
    for (const rows of [
      ["Trust project folder?", "→ Trust", "  Do not trust"],
      ["Trust project folder?", "↑↓ navigate  enter select"],
    ]) {
      const typed = rows.join("\n");
      expect(detectBlockedPromptBeforeEnter("pi", framed([], rows, status), typed)).not.toBeNull();
    }
    const question = "Do you want to allow this?";
    expect(detectBlockedPromptBeforeEnter("pi", framed([], [question], status), question)).toBeNull();
  });

  it("needs status lines under the box", () => {
    expect(detectBlockedPromptBeforeEnter("agy", framed([], box, []), draft)).not.toBeNull();
  });
});
