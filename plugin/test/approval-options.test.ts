import { describe, expect, it } from "vitest";
import {
  inferApprovalHarness,
  parseAgyApprovalOptions,
  parseClaudeApprovalOptions,
  parseCodexApprovalOptions,
  parseHarnessApprovalOptions,
  parsePiApprovalOptions,
} from "../server/harness/approval-options.js";

describe("inferApprovalHarness", () => {
  it("maps known harness labels and ids case-insensitively", () => {
    expect(inferApprovalHarness("claude")).toBe("claude");
    expect(inferApprovalHarness("Claude Code")).toBe("claude");
    expect(inferApprovalHarness("  CLAUDE CODE  ")).toBe("claude");
    expect(inferApprovalHarness("codex")).toBe("codex");
    expect(inferApprovalHarness("Codex")).toBe("codex");
    expect(inferApprovalHarness("agy")).toBe("agy");
    expect(inferApprovalHarness("Antigravity")).toBe("agy");
    expect(inferApprovalHarness("pi")).toBe("pi");
    expect(inferApprovalHarness("Pi")).toBe("pi");
  });

  it("returns null for unknown or empty labels (fail-closed)", () => {
    for (const label of ["", "   ", "Fake", "Gemini", "shell", "claude-code", "codex cli", "antigravity-cli"]) {
      expect(inferApprovalHarness(label)).toBeNull();
    }
  });
});

describe("parseHarnessApprovalOptions dispatcher", () => {
  it("fails closed with empty options and null highlight when harness is null", () => {
    const res = parseHarnessApprovalOptions(null, ["❯ 1. Yes", "  2. No"]);
    expect(res).toEqual({
      harness: null,
      options: [],
      highlightedOption: null,
      ambiguousCursor: false,
    });
  });

  it("reports ambiguousCursor even when harness is null", () => {
    const res = parseHarnessApprovalOptions(null, ["❯ 1. Yes", "› 2. No"]);
    expect(res).toEqual({
      harness: null,
      options: [],
      highlightedOption: null,
      ambiguousCursor: true,
    });
  });
});

describe("parseClaudeApprovalOptions", () => {
  it("parses all scopes (once, session, persistent, deny, unrecognized) and models keySequence", () => {
    const lines = [
      "❯ 1. Yes",
      "  2. Yes, allow all edits during this session (shift+tab)",
      "  3. Yes, and don't ask again for git commands",
      "  4. Delegate to workspace hook",
      "  5. No",
      "Esc to cancel · Tab to amend",
    ];
    const parsed = parseClaudeApprovalOptions(lines);
    expect(parsed.harness).toBe("claude");
    expect(parsed.ambiguousCursor).toBe(false);
    expect(parsed.options).toEqual([
      { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
      {
        index: 2,
        scope: "session",
        label: "Yes, allow all edits during this session (shift+tab)",
        keySequence: ["2"],
        highlighted: false,
        readOnly: true,
      },
      {
        index: 3,
        scope: "persistent",
        label: "Yes, and don't ask again for git commands",
        keySequence: ["3"],
        highlighted: false,
        readOnly: true,
      },
      {
        index: 4,
        scope: null,
        label: "Delegate to workspace hook",
        keySequence: null,
        highlighted: false,
        readOnly: true,
      },
      { index: 5, scope: "deny", label: "No", keySequence: ["5"], highlighted: false, readOnly: false },
    ]);
    expect(parsed.highlightedOption).toEqual(parsed.options[0]);
  });

  it("strictly requires ❯ cursor and ignores bare > and Codex › cursors", () => {
    const bareGt = parseClaudeApprovalOptions(["> 1. Yes", "  2. No"]);
    expect(bareGt.highlightedOption).toBeNull();
    expect(bareGt.options.every((o) => !o.highlighted)).toBe(true);

    const unnumberedBareGt = parseClaudeApprovalOptions(["> Yes, I trust this folder", "  No, exit"]);
    expect(unnumberedBareGt.options).toEqual([]);
    expect(unnumberedBareGt.highlightedOption).toBeNull();

    const codexCursor = parseClaudeApprovalOptions(["› 1. Yes", "  2. No"]);
    expect(codexCursor.highlightedOption).toBeNull();
  });

  it("supports unnumbered Claude menus when ❯ is explicitly present and models unnumbered deny as ['esc']", () => {
    const parsed = parseClaudeApprovalOptions(["❯ Yes", "  No, cancel"]);
    expect(parsed.options).toEqual([
      { index: 1, scope: "once", label: "Yes", keySequence: ["enter"], highlighted: true, readOnly: false },
      { index: 2, scope: "deny", label: "No, cancel", keySequence: ["esc"], highlighted: false, readOnly: false },
    ]);
    expect(parsed.highlightedOption?.label).toBe("Yes");
  });

  it("classifies persistent/session qualifiers strictly and never as once", () => {
    const lines = [
      "  1. Always allow this tool",
      "  2. Yes, allow for this session",
      "  3. Yes, allow all edits",
      "  4. Yes, remember my choice",
      "  5. Yes, auto-approve commands",
      "  6. Yes, from now on",
    ];
    const parsed = parseClaudeApprovalOptions(lines);
    expect(parsed.options.map((o) => [o.label, o.scope, o.readOnly])).toEqual([
      ["Always allow this tool", "persistent", true],
      ["Yes, allow for this session", "session", true],
      ["Yes, allow all edits", null, true],
      ["Yes, remember my choice", null, true],
      ["Yes, auto-approve commands", null, true],
      ["Yes, from now on", null, true],
    ]);
    expect(parsed.options.every((o) => o.scope !== "once" && o.readOnly)).toBe(true);
  });

  it("rejects filename false positives and unrecognized labels (scope: null, readOnly: true, keySequence: null)", () => {
    const lines = ["❯ 1. run.log", "  2. ok.txt", "  3. yes-man", "  4. run.sh"];
    const parsed = parseClaudeApprovalOptions(lines);
    for (const opt of parsed.options) {
      expect(opt.scope).toBeNull();
      expect(opt.readOnly).toBe(true);
      expect(opt.keySequence).toBeNull();
    }
    expect(parsed.highlightedOption?.scope).toBeNull();
  });
});

describe("parseCodexApprovalOptions", () => {
  it("parses all scopes with strict › cursor and both `1.` and `1)` numbering", () => {
    const lines = [
      "  $ cargo test",
      "› 1. Yes, proceed (y)",
      "  2) Yes, allow for this session",
      "  3. Yes, and don't ask again for `cargo test`",
      "  4. Inspect sandbox policy",
      "  5. No, and tell Codex what to do differently (esc)",
    ];
    const parsed = parseCodexApprovalOptions(lines);
    expect(parsed.harness).toBe("codex");
    expect(parsed.ambiguousCursor).toBe(false);
    expect(parsed.options).toEqual([
      { index: 1, scope: "once", label: "Yes, proceed (y)", keySequence: ["enter"], highlighted: true, readOnly: false },
      {
        index: 2,
        scope: "session",
        label: "Yes, allow for this session",
        keySequence: ["2"],
        highlighted: false,
        readOnly: true,
      },
      {
        index: 3,
        scope: "persistent",
        label: "Yes, and don't ask again for `cargo test`",
        keySequence: ["3"],
        highlighted: false,
        readOnly: true,
      },
      {
        index: 4,
        scope: null,
        label: "Inspect sandbox policy",
        keySequence: null,
        highlighted: false,
        readOnly: true,
      },
      {
        index: 5,
        scope: "deny",
        label: "No, and tell Codex what to do differently (esc)",
        keySequence: ["esc"],
        highlighted: false,
        readOnly: false,
      },
    ]);
    expect(parsed.highlightedOption).toEqual(parsed.options[0]);
  });

  it("ignores Claude ❯ and bare > cursors on Codex", () => {
    const claudeCursor = parseCodexApprovalOptions(["❯ 1. Yes, proceed (y)", "  2. No"]);
    expect(claudeCursor.highlightedOption).toBeNull();
    expect(claudeCursor.options.every((o) => !o.highlighted)).toBe(true);

    const bareGt = parseCodexApprovalOptions(["> 1. Yes, proceed (y)", "  2. No"]);
    expect(bareGt.highlightedOption).toBeNull();
  });

  it("fails closed on multi-cursor and post-boundary cursor injection", () => {
    const withRedirect = parseCodexApprovalOptions([
      "  $ ./build.sh \\",
      "  > run.log",
      "  1. Yes, proceed (y)",
      "› 2. Yes, and don't ask again for `./build.sh`",
      "  3. No",
    ]);
    expect(withRedirect.ambiguousCursor).toBe(true);
    expect(withRedirect.highlightedOption).toBeNull();
    expect(withRedirect.options.every((o) => !o.highlighted)).toBe(true);

    const withPostBoundaryCursor = parseCodexApprovalOptions([
      "  $ cat <<EOF",
      "  > Yes",
      "  -----",
      "  EOF",
      "  1. Yes, proceed (y)",
      "› 2. Yes, and don't ask again",
      "  3. No",
    ]);
    expect(withPostBoundaryCursor.ambiguousCursor).toBe(true);
    expect(withPostBoundaryCursor.highlightedOption).toBeNull();
  });
});

describe("parseAgyApprovalOptions", () => {
  it("parses unnumbered sibling lists with >, ❯, or › cursors, filters footer/status noise, and computes arrow key sequences", () => {
    const lines = [
      "  Yes, I trust this folder",
      "> Allow for this conversation",
      "  Always allow",
      "  Custom review step",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
      "  ⠋ auto · Gemini 4 Neon · high",
    ];
    const parsed = parseAgyApprovalOptions(lines);
    expect(parsed.harness).toBe("agy");
    expect(parsed.ambiguousCursor).toBe(false);
    expect(parsed.options).toEqual([
      {
        index: 1,
        scope: "once",
        label: "Yes, I trust this folder",
        keySequence: ["up", "enter"],
        highlighted: false,
        readOnly: false,
      },
      {
        index: 2,
        scope: "session",
        label: "Allow for this conversation",
        keySequence: ["enter"],
        highlighted: true,
        readOnly: true,
      },
      {
        index: 3,
        scope: "persistent",
        label: "Always allow",
        keySequence: ["down", "enter"],
        highlighted: false,
        readOnly: true,
      },
      {
        index: 4,
        scope: null,
        label: "Custom review step",
        keySequence: null,
        highlighted: false,
        readOnly: true,
      },
      {
        index: 5,
        scope: "deny",
        label: "No, exit",
        keySequence: ["esc"],
        highlighted: false,
        readOnly: false,
      },
    ]);
    expect(parsed.highlightedOption).toEqual(parsed.options[1]);

    for (const cursor of ["❯", "›"] as const) {
      const alt = parseAgyApprovalOptions([`${cursor} Yes, allow once`, "  No, exit"]);
      expect(alt.highlightedOption).toMatchObject({ scope: "once", label: "Yes, allow once", keySequence: ["enter"] });
    }
  });

  it("parses numbered Antigravity options with numeric key sequences", () => {
    const parsed = parseAgyApprovalOptions([
      "❯ 1. Run once",
      "  2. Allow for this session",
      "  3. Always allow",
      "  4. Decline",
    ]);
    expect(parsed.options.map((o) => [o.index, o.scope, o.keySequence, o.readOnly])).toEqual([
      [1, "once", ["enter"], false],
      [2, "session", ["2"], true],
      [3, "persistent", ["3"], true],
      [4, "deny", ["esc"], false],
    ]);
  });

  it("returns null keySequence for non-deny unnumbered options when cursor is absent or ambiguous", () => {
    const noCursor = parseAgyApprovalOptions(["  Yes, I trust this folder", "  No, exit"]);
    expect(noCursor.highlightedOption).toBeNull();
    expect(noCursor.options).toEqual([
      { index: 1, scope: "once", label: "Yes, I trust this folder", keySequence: null, highlighted: false, readOnly: false },
      { index: 2, scope: "deny", label: "No, exit", keySequence: ["esc"], highlighted: false, readOnly: false },
    ]);

    const twoCursors = parseAgyApprovalOptions(["> Yes, I trust this folder", "> No, exit"]);
    expect(twoCursors.ambiguousCursor).toBe(true);
    expect(twoCursors.highlightedOption).toBeNull();
    expect(twoCursors.options[0]?.keySequence).toBeNull();
    expect(twoCursors.options[0]?.highlighted).toBe(false);
  });

  it("never classifies filename redirects like '> run.log' or '> ok.txt' as once", () => {
    for (const fake of ["  > run.log", "  > ok.txt", "  > yes-man"]) {
      const parsed = parseAgyApprovalOptions(["  $ ./script.sh \\", fake, "  No, exit"]);
      expect(parsed.highlightedOption?.scope).toBeNull();
      expect(parsed.highlightedOption?.readOnly).toBe(true);
      expect(parsed.highlightedOption?.keySequence).toBeNull();
    }
  });
});

describe("parsePiApprovalOptions", () => {
  it("parses cursor-driven numbered and unnumbered menus across all cursor glyphs and scopes", () => {
    const numbered = parsePiApprovalOptions([
      "▶ 1. Allow once",
      "  2. Allow for session",
      "  3. Always allow",
      "  4. Open custom prompt",
      "  5. Abort",
    ]);
    expect(numbered.harness).toBe("pi");
    expect(numbered.options).toEqual([
      { index: 1, scope: "once", label: "Allow once", keySequence: ["enter"], highlighted: true, readOnly: false },
      { index: 2, scope: "session", label: "Allow for session", keySequence: ["2"], highlighted: false, readOnly: true },
      { index: 3, scope: "persistent", label: "Always allow", keySequence: ["3"], highlighted: false, readOnly: true },
      { index: 4, scope: null, label: "Open custom prompt", keySequence: null, highlighted: false, readOnly: true },
      { index: 5, scope: "deny", label: "Abort", keySequence: ["esc"], highlighted: false, readOnly: false },
    ]);

    const unnumbered = parsePiApprovalOptions(["  Confirm", "❯ Always allow", "  Cancel"]);
    expect(unnumbered.options.map((o) => [o.label, o.scope, o.keySequence, o.highlighted, o.readOnly])).toEqual([
      ["Confirm", "once", ["up", "enter"], false, false],
      ["Always allow", "persistent", ["enter"], true, true],
      ["Cancel", "deny", ["esc"], false, false],
    ]);
  });

  it("parses inline [y/n] and (y/n) confirmation prompts from questionLine or body with highlighted: false", () => {
    const fromQuestion = parsePiApprovalOptions([], { questionLine: "Run bash command? [y/n]" });
    expect(fromQuestion.highlightedOption).toBeNull();
    expect(fromQuestion.options).toEqual([
      { index: 1, scope: "once", label: "Yes", keySequence: ["y", "enter"], highlighted: false, readOnly: false },
      { index: 2, scope: "deny", label: "No", keySequence: ["n", "enter"], highlighted: false, readOnly: false },
    ]);

    const fromBody = parsePiApprovalOptions(["Proceed with edit (Y/N)"]);
    expect(fromBody.options).toHaveLength(2);
    expect(fromBody.options[0]).toMatchObject({ scope: "once", keySequence: ["y", "enter"], highlighted: false });
    expect(fromBody.options[1]).toMatchObject({ scope: "deny", keySequence: ["n", "enter"], highlighted: false });
  });

  it("respects extraCursorCount for ambiguity fail-closed and rejects filename false positives", () => {
    const ambig = parsePiApprovalOptions(["▶ 1. Yes", "  2. No"], { extraCursorCount: 1 });
    expect(ambig.ambiguousCursor).toBe(true);
    expect(ambig.highlightedOption).toBeNull();
    expect(ambig.options.every((o) => !o.highlighted)).toBe(true);

    const filenames = parsePiApprovalOptions(["❯ 1. ok.txt", "  2. run.log"]);
    expect(filenames.options.every((o) => o.scope === null && o.readOnly && o.keySequence === null)).toBe(true);
  });
});
