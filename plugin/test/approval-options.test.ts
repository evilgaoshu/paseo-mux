import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as approvalAnchor from "../server/backend/approval-anchor.js";
import * as approvalOptions from "../server/harness/approval-options.js";
import {
  grantsBeyondOnce,
  hasContiguousIndices,
  inferApprovalHarness,
  isDialogBoundary,
  isDialogOptionsNavigable,
  isFooterOrStatusLine,
  isModeChangingOptionLabel,
  isOptionLabelTruncated,
  parseAgyApprovalOptions,
  parseClaudeApprovalOptions,
  parseCodexApprovalOptions,
  parseHarnessApprovalOptions,
  parsePiApprovalOptions,
} from "../server/harness/approval-options.js";
import { isOneTimeAllowOption, parseDialog } from "../server/harness/tui-approval-dialog.js";
import { HARNESS_LABELS, loadStaticTuiFixture } from "./support/tui-replay.js";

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
        modeChange: true,
      },
      {
        index: 3,
        scope: "persistent",
        label: "Yes, and don't ask again for git commands",
        keySequence: ["3"],
        highlighted: false,
        readOnly: true,
        modeChange: true,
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
      ["Yes, allow all edits", "persistent", true],
      ["Yes, remember my choice", "persistent", true],
      ["Yes, auto-approve commands", "persistent", true],
      ["Yes, from now on", "persistent", true],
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
        modeChange: true,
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
        // Trusting a folder is saved for good; outside a workspace-trust dialog it is never actionable.
        scope: "persistent",
        label: "Yes, I trust this folder",
        keySequence: ["up", "enter"],
        highlighted: false,
        readOnly: true,
        modeChange: true,
      },
      {
        index: 2,
        scope: "session",
        label: "Allow for this conversation",
        keySequence: ["enter"],
        highlighted: true,
        readOnly: true,
        modeChange: true,
      },
      {
        index: 3,
        scope: "persistent",
        label: "Always allow",
        keySequence: ["down", "enter"],
        highlighted: false,
        readOnly: true,
        modeChange: true,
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
      { index: 1, scope: "persistent", label: "Yes, I trust this folder", keySequence: null, highlighted: false, readOnly: true, modeChange: true },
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
      { index: 2, scope: "session", label: "Allow for session", keySequence: ["2"], highlighted: false, readOnly: true, modeChange: true },
      { index: 3, scope: "persistent", label: "Always allow", keySequence: ["3"], highlighted: false, readOnly: true, modeChange: true },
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

describe("scope classification against real harness labels", () => {
  it("never classifies trust grants as once; only the workspace-trust answer on a trust dialog is actionable", () => {
    const trustQuestion = "Do you trust the files in this folder?";
    const onDialog = parseClaudeApprovalOptions(["❯ 1. Yes, I trust this folder", "  2. No, exit"], { questionLine: trustQuestion });
    expect(onDialog.options[0]).toMatchObject({ scope: "persistent", workspaceTrust: true, readOnly: false, highlighted: true });
    expect(onDialog.options[1]).toMatchObject({ scope: "deny", readOnly: false });

    const agyDialog = parseAgyApprovalOptions(["> Yes, I trust this folder", "  No, exit"], {
      questionLine: "Do you trust the contents of this project?",
    });
    expect(agyDialog.highlightedOption).toMatchObject({ scope: "persistent", workspaceTrust: true, readOnly: false });

    const codexDialog = parseCodexApprovalOptions(["› 1. Yes, continue", "  2. No, quit"], {
      questionLine: "Do you trust the contents of this directory?",
    });
    expect(codexDialog.highlightedOption).toMatchObject({ scope: "persistent", workspaceTrust: true, readOnly: false });

    // On a trust dialog, an affirmative that is not the plain trust answer is still persistent but read-only.
    const widened = parseClaudeApprovalOptions(["❯ 1. Yes, trust this folder and all its MCP servers"], { questionLine: trustQuestion });
    expect(widened.highlightedOption).toMatchObject({ scope: "persistent", readOnly: true });
    expect(widened.highlightedOption?.workspaceTrust).toBeUndefined();

    // A startup prompt phrased as a bare question is still a workspace-trust dialog.
    const bare = parseAgyApprovalOptions(["> 1. Yes, trust this folder", "  2. No, exit"], { questionLine: "Trust this folder?" });
    expect(bare.highlightedOption).toMatchObject({ scope: "persistent", workspaceTrust: true, readOnly: false });

    // A question that bundles more than workspace trust, or trusts something else: a plain "Yes" is read-only.
    for (const questionLine of ["Do you trust this folder and enable its MCP servers?", "Do you trust this MCP server?"]) {
      const bundled = parseClaudeApprovalOptions(["❯ 1. Yes", "  2. No"], { questionLine });
      expect(bundled.highlightedOption, questionLine).toMatchObject({ scope: "persistent", readOnly: true });
      expect(bundled.highlightedOption?.workspaceTrust, questionLine).toBeUndefined();
    }

    for (const label of ["Yes, I trust this folder", "Yes, trust this MCP server and its tools", "Trust this workspace"]) {
      for (const parse of [parseClaudeApprovalOptions, parseCodexApprovalOptions, parseAgyApprovalOptions, parsePiApprovalOptions]) {
        const cursor = parse === parseCodexApprovalOptions ? "›" : "❯";
        const parsed = parse([`${cursor} 1. ${label}`, "  2. No"], { questionLine: "Do you want to proceed?" });
        expect(parsed.options[0]?.scope, label).not.toBe("once");
        expect(parsed.options[0]?.readOnly, label).toBe(true);
        expect(parsed.options[0]?.workspaceTrust, label).toBeUndefined();
      }
    }
  });

  it("accepts one-time labels with extra words and rejects mode-changing or session grants", () => {
    const claude = parseClaudeApprovalOptions([
      "  1. Yes, clear context and auto-accept edits (shift+tab)",
      "  2. Yes, and auto-accept edits",
      "❯ 3. Yes, and manually approve edits",
      "  4. Yes, and bypass permissions",
      "  5. Yes, and switch to auto mode · auto mode handles these prompts for you",
      "  6. No, keep planning",
    ]);
    expect(claude.options.map((o) => [o.label, o.scope])).toEqual([
      ["Yes, clear context and auto-accept edits (shift+tab)", "persistent"],
      ["Yes, and auto-accept edits", "persistent"],
      ["Yes, and manually approve edits", "once"],
      ["Yes, and bypass permissions", "persistent"],
      ["Yes, and switch to auto mode · auto mode handles these prompts for you", "persistent"],
      ["No, keep planning", "deny"],
    ]);

    const codex = parseCodexApprovalOptions([
      "› 1. Yes, just this once (y)",
      "  2. Yes, and allow this host for this conversation (a)",
      "  3. Yes, allow Codex to work in this folder without asking for approval",
      "  4. Yes, and don't ask again for this command (a)",
      "  5. No, and tell Codex what to do differently (esc)",
    ]);
    expect(codex.options.map((o) => [o.label, o.scope])).toEqual([
      ["Yes, just this once (y)", "once"],
      ["Yes, and allow this host for this conversation (a)", "session"],
      ["Yes, allow Codex to work in this folder without asking for approval", "persistent"],
      ["Yes, and don't ask again for this command (a)", "persistent"],
      ["No, and tell Codex what to do differently (esc)", "deny"],
    ]);
  });

  it("joins a wrapped numbered label's continuation lines before classifying it", () => {
    const claude = parseClaudeApprovalOptions([
      "  1. Yes",
      "❯ 2. Yes, allow this command",
      "     for the rest of this session",
      "  3. No",
      "Esc to cancel",
    ]);
    expect(claude.highlightedOption).toMatchObject({
      index: 2,
      label: "Yes, allow this command for the rest of this session",
      scope: "session",
      readOnly: true,
    });
    expect(claude.options.map((o) => o.label)).toEqual(["Yes", "Yes, allow this command for the rest of this session", "No"]);

    const codex = parseCodexApprovalOptions(["› 1. Yes, proceed and", "     don't ask again for `cargo test`", "  2. No (esc)"]);
    expect(codex.highlightedOption).toMatchObject({ scope: "persistent", readOnly: true });

    // A blank line or a footer ends the label.
    const separated = parseClaudeApprovalOptions(["❯ 1. Yes", "  2. No", "", "  for the rest of this session"]);
    expect(separated.highlightedOption).toMatchObject({ label: "Yes", scope: "once" });
  });

  it("fails closed on an unnumbered highlighted option followed by an unrecognised line (possible wrap)", () => {
    const parsed = parseAgyApprovalOptions(["> Yes, allow this command", "  for the rest of this session", "  No, exit"]);
    expect(parsed.highlightedOption).toMatchObject({ label: "Yes, allow this command", scope: null, readOnly: true, keySequence: null });
  });
});

describe("dialog border discrimination and content separators (issue #154)", () => {
  it("matches real Unicode box borders and rejects ASCII separators, diff lines, and dashed dividers", () => {
    for (const border of [
      "────────────────",
      "━━━━━━━━━━━━━━━━",
      "════════════════",
      "  ────────────────────  ",
      "╭──────────────────────╮",
      "┌──────────────────────┐",
      "╔══════════════════════╗",
      "╰──────────────────────╯",
      "└──────────────────────┘",
      "╚══════════════════════╝",
      "├──────────────────────┤",
      "╠══════════════════════╣",
      "│ ──────────────────── │",
      "│ ────────────────────",
    ]) {
      expect(isDialogBoundary(border), `expected border: ${border}`).toBe(true);
    }

    for (const content of [
      "",
      "   ",
      "-",
      "--",
      "---",
      "-----",
      "----------------------------------------",
      "  ---  ",
      "=",
      "==",
      "===",
      "=======",
      "========================================",
      "_",
      "___",
      "________",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -10,5 +10,7 @@",
      "│ ---                              │",
      "│ ===                              │",
      "+----+----+",
      "|---|---|",
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      "·",
      "•",
      "│",
      "───",
    ]) {
      expect(isDialogBoundary(content), `expected content: ${JSON.stringify(content)}`).toBe(false);
    }
  });

  it("parses options past ---, ===, ___ rules and YAML frontmatter across Codex, Claude, Antigravity, and Pi", () => {
    const codex = parseCodexApprovalOptions([
      "  $ cat <<'EOF' > docs/guide.md",
      "  ---",
      "  title: Deployment Guide",
      "  ---",
      "  ===",
      "  Section 1",
      "  ___",
      "  EOF",
      "",
      "› 1. Yes, proceed (y)",
      "  2. Yes, and don't ask again for `cat`",
      "  3. No, and tell Codex what to do differently (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ]);
    expect(codex.ambiguousCursor).toBe(false);
    expect(codex.options.map((o) => [o.index, o.scope, o.highlighted])).toEqual([
      [1, "once", true],
      [2, "persistent", false],
      [3, "deny", false],
    ]);
    expect(codex.highlightedOption?.label).toBe("Yes, proceed (y)");

    const claude = parseClaudeApprovalOptions([
      "  ---",
      "  =======",
      "  ___",
      "❯ 1. Yes",
      "  2. Yes, allow for this session",
      "  3. No",
      "Esc to cancel",
    ]);
    expect(claude.highlightedOption).toMatchObject({ index: 1, scope: "once", label: "Yes", highlighted: true });
    expect(claude.options).toHaveLength(3);

    const agyNumbered = parseAgyApprovalOptions([
      "  cat <<'EOF'",
      "  ---",
      "  ===",
      "  ___",
      "  EOF",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. No, cancel",
    ]);
    expect(agyNumbered.highlightedOption).toMatchObject({ index: 1, scope: "once", label: "Yes, run command", highlighted: true });
    expect(agyNumbered.options).toHaveLength(2);

    const piYn = parsePiApprovalOptions(["  ---", "  ===", "  ___", "Apply patch? [y/n]"]);
    expect(piYn.options.map((o) => [o.label, o.scope, o.keySequence])).toEqual([
      ["Yes", "once", ["y", "enter"]],
      ["No", "deny", ["n", "enter"]],
    ]);
  });

  it("parses options past unified diffs (--- a/foo, +++ b/foo, @@ ... @@, deleted blank '-', pure '---') without absorbing diff lines", () => {
    const codexDiff = parseCodexApprovalOptions([
      "  $ git apply <<'PATCH'",
      "  --- a/README.md",
      "  +++ b/README.md",
      "  @@ -1,5 +1,6 @@",
      "  ---",
      "  -old line",
      "  -",
      "  +new line",
      "  ===",
      "  ___",
      "  PATCH",
      "",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
    ]);
    expect(codexDiff.ambiguousCursor).toBe(false);
    expect(codexDiff.highlightedOption).toMatchObject({ index: 1, scope: "once", label: "Yes, proceed (y)", highlighted: true });
    expect(codexDiff.options).toHaveLength(2);

    // Unnumbered Antigravity menu directly after diff/separator lines (even with no blank line)
    // must NOT pull diff headers or ASCII separators into the option list.
    const agyUnnumbered = parseAgyApprovalOptions([
      "  --- a/src/auth.ts",
      "  +++ b/src/auth.ts",
      "  @@ -10,3 +10,4 @@",
      "  -const allow = false;",
      "  +const allow = true;",
      "  ---",
      "  ===",
      "  ___",
      "> Yes, allow once",
      "  No, exit",
    ]);
    expect(agyUnnumbered.ambiguousCursor).toBe(false);
    expect(agyUnnumbered.options.map((o) => [o.label, o.scope, o.highlighted])).toEqual([
      ["Yes, allow once", "once", true],
      ["No, exit", "deny", false],
    ]);
    expect(agyUnnumbered.highlightedOption?.label).toBe("Yes, allow once");

    // Unnumbered menu below a command body containing a markdown ordered list + `---` still parses cleanly.
    const agyUnnumberedAfterList = parseAgyApprovalOptions([
      "  $ cat <<'EOF'",
      "  1. Build project",
      "  2. Run tests",
      "  ---",
      "  EOF",
      "",
      "> Yes, allow once",
      "  No, exit",
    ]);
    expect(agyUnnumberedAfterList.ambiguousCursor).toBe(false);
    expect(agyUnnumberedAfterList.options.map((o) => [o.label, o.scope, o.highlighted])).toEqual([
      ["Yes, allow once", "once", true],
      ["No, exit", "deny", false],
    ]);
    expect(agyUnnumberedAfterList.highlightedOption?.label).toBe("Yes, allow once");
  });

  it("keeps only the bottom option block when command body contains a numbered list before ---, while staying fail-closed on cursor spoofing", () => {
    const withOrderedList = parseCodexApprovalOptions([
      "  $ cat <<'EOF' > PLAN.md",
      "  1. Run migrations",
      "  2. Restart workers",
      "  ---",
      "  EOF",
      "",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
    ]);
    expect(withOrderedList.ambiguousCursor).toBe(false);
    expect(withOrderedList.options.map((o) => [o.index, o.label, o.scope])).toEqual([
      [1, "Yes, proceed (y)", "once"],
      [2, "No, and tell Codex what to do differently (esc)", "deny"],
    ]);
    expect(withOrderedList.highlightedOption?.label).toBe("Yes, proceed (y)");

    // Spoofed cursor inside command body before `---` alongside a real cursor below MUST still fail closed.
    const spoofed = parseCodexApprovalOptions([
      "  $ cat <<'EOF'",
      "  > 1. Yes",
      "  ---",
      "  EOF",
      "  1. Yes, proceed (y)",
      "› 2. Yes, and don't ask again",
      "  3. No",
    ]);
    expect(spoofed.ambiguousCursor).toBe(true);
    expect(spoofed.highlightedOption).toBeNull();
    expect(spoofed.options.every((o) => !o.highlighted)).toBe(true);

    // Spoofed `> Yes` ABOVE cursorless numbered options MUST NOT fall back to highlighting `> Yes`.
    const spoofedAboveCursorlessNumbered = parseAgyApprovalOptions([
      "  $ cat <<'EOF'",
      "  > Yes",
      "  ---",
      "  EOF",
      "  1. Yes, allow once",
      "  2. No, cancel",
    ]);
    expect(spoofedAboveCursorlessNumbered.highlightedOption).toBeNull();
    expect(spoofedAboveCursorlessNumbered.options.every((o) => !o.highlighted)).toBe(true);
  });

  it("traverses matched nested Unicode boxes before options while still stopping at real outer dialog borders", () => {
    const nestedDiffBox = parseCodexApprovalOptions([
      "╭────────────────────────╮",
      "│ src/auth.ts            │",
      "│ ---                    │",
      "│  10 - allow = false;   │",
      "│  11 + allow = true;    │",
      "╰────────────────────────╯",
      "› 1. Yes, proceed (y)",
      "  2. No (esc)",
      "────────────────────────",
      "  status footer should not append",
    ]);
    expect(nestedDiffBox.ambiguousCursor).toBe(false);
    expect(nestedDiffBox.options.map((o) => [o.index, o.label, o.scope])).toEqual([
      [1, "Yes, proceed (y)", "once"],
      [2, "No (esc)", "deny"],
    ]);
    expect(nestedDiffBox.highlightedOption?.label).toBe("Yes, proceed (y)");

    // A real outer Unicode border before options separates a stale region from another widget below -> refuse to jump across.
    const behindOuterBorder = parseClaudeApprovalOptions([
      "  $ echo done",
      "────────────────────────",
      "❯ 1. Yes",
      "  2. No",
    ]);
    expect(behindOuterBorder.options).toEqual([]);
    expect(behindOuterBorder.highlightedOption).toBeNull();

    // A spoofed cursor above a real Unicode border + real cursor past it still marks ambiguousCursor.
    const postUnicodeBorderCursor = parseCodexApprovalOptions([
      "  > Yes",
      "────────────────────────",
      "› 1. Yes, and don't ask again",
      "  2. No",
    ]);
    expect(postUnicodeBorderCursor.ambiguousCursor).toBe(true);
    expect(postUnicodeBorderCursor.highlightedOption).toBeNull();
  });

  it("refuses to guess when options are genuinely cut off or scrolled off below a command/diff preview", () => {
    const cutOffDiff = [
      "  $ git apply <<'PATCH'",
      "  --- a/src/app.ts",
      "  +++ b/src/app.ts",
      "  @@ -1,4 +1,5 @@",
      "  ---",
      "  ===",
      "  ___",
      "  -old",
      "  +new",
    ];
    for (const parse of [parseClaudeApprovalOptions, parseCodexApprovalOptions, parseAgyApprovalOptions, parsePiApprovalOptions]) {
      const parsed = parse(cutOffDiff);
      expect(parsed.options).toEqual([]);
      expect(parsed.highlightedOption).toBeNull();
    }

    // Command body with an ordered list and `---` when real options scrolled off must never produce a highlighted option.
    const cutOffWithList = parseCodexApprovalOptions([
      "  $ cat <<'EOF'",
      "  1. Build project",
      "  2. Run tests",
      "  ---",
      "  EOF",
    ]);
    expect(cutOffWithList.highlightedOption).toBeNull();
    expect(cutOffWithList.options.every((o) => o.scope === null && o.readOnly && o.keySequence === null)).toBe(true);

    // Options visible past `---` but without any cursor glyph -> highlightedOption must stay null.
    const noCursor = parseCodexApprovalOptions([
      "  $ echo hi",
      "  ---",
      "  1. Yes, proceed (y)",
      "  2. No (esc)",
    ]);
    expect(noCursor.options).toHaveLength(2);
    expect(noCursor.highlightedOption).toBeNull();
  });

  it("treats non-Braille spinner status rows (◐, ✳, etc.) as footers without appending them to options", () => {
    for (const statusRow of ["◐ 1 background task", "◓ working", "✳ Thinking...", "✽ Running"]) {
      expect(isFooterOrStatusLine(statusRow), statusRow).toBe(true);
    }

    const claude = parseClaudeApprovalOptions([
      "❯ 1. Yes",
      "  2. No",
      "◐ 1 background task",
      "✳ Thinking...",
    ]);
    expect(claude.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    expect(claude.highlightedOption?.label).toBe("Yes");

    const agy = parseAgyApprovalOptions([
      "> Yes, allow once",
      "  No, exit",
      "◐ 1 background task",
    ]);
    expect(agy.options.map((o) => o.label)).toEqual(["Yes, allow once", "No, exit"]);
  });
});

describe("single-source dialog box-border contract (#271)", () => {
  it("re-exports the exact box-border regexes and predicates from server/backend/approval-anchor.ts", () => {
    expect(approvalOptions.BOX_TOP_BORDER_RE).toBe(approvalAnchor.BOX_TOP_BORDER_RE);
    expect(approvalOptions.BOX_BOTTOM_BORDER_RE).toBe(approvalAnchor.BOX_BOTTOM_BORDER_RE);
    expect(approvalOptions.BOX_INNER_SEPARATOR_RE).toBe(approvalAnchor.BOX_INNER_SEPARATOR_RE);
    expect(approvalOptions.HORIZONTAL_RULE_RE).toBe(approvalAnchor.HORIZONTAL_RULE_RE);
    expect(approvalOptions.isDialogBoundary).toBe(approvalAnchor.isDialogFrameBoundary);
    expect(approvalOptions.hasMatchingBoxBottom).toBe(approvalAnchor.hasMatchingBoxBottom);
  });

  it("does not re-declare box-border regexes or helpers inside server/harness/approval-options.ts", async () => {
    const source = await readFile(
      fileURLToPath(new URL("../server/harness/approval-options.ts", import.meta.url)),
      "utf8",
    );
    const localDeclPatterns = [
      /\b(?:const|let|var)\s+BOX_TOP_BORDER_RE\b/,
      /\b(?:const|let|var)\s+BOX_BOTTOM_BORDER_RE\b/,
      /\b(?:const|let|var)\s+BOX_INNER_SEPARATOR_RE\b/,
      /\b(?:const|let|var)\s+HORIZONTAL_RULE_RE\b/,
      /\bfunction\s+isDialog(?:Frame)?Boundary\b/,
      /\bfunction\s+hasMatchingBoxBottom\b/,
    ];
    for (const pattern of localDeclPatterns) {
      expect(
        source.match(pattern),
        `approval-options.ts must import from approval-anchor.ts instead of matching ${pattern}`,
      ).toBeNull();
    }
  });
});

describe("option integrity, truncation, and navigability guards (#440)", () => {
  it("validates ALL real captured approval and trust fixtures without false truncation flags", () => {
    const cleanFixtures = [
      ["claude", "approval-bash"],
      ["claude", "approval-bash-hook-wait"],
      ["claude", "approval-write"],
      ["claude", "trust-prompt"],
      ["codex", "approval-command"],
      ["codex", "trust-prompt"],
      ["agy", "approval-command"],
      ["agy", "trust-prompt"],
      ["pi", "trust-prompt"],
    ] as const;

    for (const [agent, scenario] of cleanFixtures) {
      const { screen } = loadStaticTuiFixture(agent, scenario);
      const dialog = parseDialog(screen, HARNESS_LABELS[agent], agent);
      expect(dialog.key, `${agent}/${scenario}`).not.toBeNull();
      expect(dialog.truncated, `${agent}/${scenario}`).toBe(false);
      expect(dialog.options.length, `${agent}/${scenario}`).toBeGreaterThanOrEqual(2);
      expect(hasContiguousIndices(dialog.options), `${agent}/${scenario}`).toBe(true);
      expect(dialog.optionsBottomCutOff, `${agent}/${scenario}`).toBe(false);
      expect(dialog.optionsNavigable, `${agent}/${scenario}`).toBe(true);
      for (const opt of dialog.options) {
        expect(isOptionLabelTruncated(opt.label), `${agent}/${scenario}: ${opt.label}`).toBe(false);
        expect(opt.truncated, `${agent}/${scenario}: ${opt.label}`).toBeUndefined();
      }
    }

    // Real cut-off fixture IS caught as truncated (`screen_cutoff`).
    const cutoff = loadStaticTuiFixture("claude", "approval-bash-cutoff");
    const parsedCutoff = parseDialog(cutoff.screen, "Claude Code", "claude");
    expect(parsedCutoff.truncated).toBe(true);
    expect(parsedCutoff.truncationReason).toBe("screen_cutoff");
  });

  it("detects truncated option labels (trailing ellipsis, unclosed backtick/quote/paren/bracket) without flagging contractions or valid ranges", () => {
    for (const bad of [
      "",
      "   ",
      "Yes, always allow for /very/long/path…",
      "Yes, always allow for /very/long/path...",
      "Yes, and don't ask again for `touch foo…` (p)",
      "Yes, and don't ask again for `touch foo...` (p)",
      "Yes, and don't ask again for `touch PASEO_TUI_FIXTURE.txt",
      'Yes, allow "git commit -m foo',
      "Yes, allow 'git commit -m foo",
      "Yes, allow for this session (shift+t",
      "Yes, allow [y/n",
    ]) {
      expect(isOptionLabelTruncated(bad), bad).toBe(true);
    }

    for (const ok of [
      "Yes",
      "Yes, and don't ask again for `git diff main...HEAD` (p)",
      "Yes, and always allow in this conversation for commands that start with 'gh'",
      "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
      "Trust parent folder (/tmp)",
    ]) {
      expect(isOptionLabelTruncated(ok), ok).toBe(false);
    }
  });

  it("rejects non-contiguous numbered indices in hasContiguousIndices and isDialogOptionsNavigable", () => {
    const gap = parseClaudeApprovalOptions([
      "❯ 1. Yes",
      "  3. Yes, always allow this command",
      "  4. No",
      "Esc to cancel",
    ]);
    expect(hasContiguousIndices(gap.options)).toBe(false);
    expect(isDialogOptionsNavigable(gap)).toEqual({ navigable: false, reason: "non_contiguous_indices" });

    const missingFirst = parseCodexApprovalOptions([
      "› 2. Yes, and don't ask again for `cargo test`",
      "  3. No (esc)",
      "Press enter to confirm or esc to cancel",
    ]);
    expect(hasContiguousIndices(missingFirst.options)).toBe(false);
    expect(isDialogOptionsNavigable(missingFirst)).toEqual({ navigable: false, reason: "non_contiguous_indices" });
  });

  it("hardens unnumbered menus when ANY sibling option has scope: null (wrapped non-highlighted continuation line)", () => {
    // Non-highlighted once option followed by wrapped continuation line "for the rest of this session":
    const wrappedNonHighlighted = parseAgyApprovalOptions([
      "> Yes, allow once",
      "  Yes, allow this command",
      "  for the rest of this session",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ]);
    // Option #2 must be downgraded to scope: null (never misclassified as "once") AND menu must be non-navigable.
    expect(wrappedNonHighlighted.options[1]).toMatchObject({ label: "Yes, allow this command", scope: null, readOnly: true });
    expect(isDialogOptionsNavigable(wrappedNonHighlighted)).toEqual({
      navigable: false,
      reason: "unnumbered_unrecognized_option",
    });

    // Even when a persistent option is followed by a scope: null sibling, unnumbered menu stays non-navigable.
    const withUnrecognizedSibling = parseAgyApprovalOptions([
      "> Yes, allow once",
      "  Always allow",
      "  Custom review step",
      "  No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ]);
    expect(isDialogOptionsNavigable(withUnrecognizedSibling)).toEqual({
      navigable: false,
      reason: "unnumbered_unrecognized_option",
    });
  });

  it("flags bottom-edge viewport cut-off when last option sits on final visible row with no footer/border and no trailing deny", () => {
    const cutOff = parseClaudeApprovalOptions([
      "❯ 1. Yes",
      "  2. Yes, and always allow access to /tmp/pmx-workspace",
    ]);
    expect(cutOff.bottomCutOff).toBe(true);
    expect(isDialogOptionsNavigable(cutOff)).toEqual({ navigable: false, reason: "bottom_cutoff" });

    // With a trailing deny option, bottomCutOff is false.
    const withDeny = parseClaudeApprovalOptions([
      "❯ 1. Yes",
      "  2. Yes, and always allow access to /tmp/pmx-workspace",
      "  3. No",
    ]);
    expect(withDeny.bottomCutOff).toBeUndefined();
    expect(isDialogOptionsNavigable(withDeny)).toEqual({ navigable: true });

    // With a footer below a non-deny last option (e.g. Claude trust prompt), bottomCutOff is false.
    const withFooter = parseClaudeApprovalOptions(
      ["❯ No, exit", "  Yes, I trust this folder", "Enter to confirm · Esc to cancel"],
      { questionLine: "Is this a project you created or one you trust?" },
    );
    expect(withFooter.bottomCutOff).toBeUndefined();
    expect(isDialogOptionsNavigable(withFooter)).toEqual({ navigable: true });
  });
});

describe("mode-changing options (agent-neutral, fail closed)", () => {
  it("keeps narrow remember-this-command/path rules actionable and flags everything else as a mode change", () => {
    const narrow = [
      "Yes, and always allow access to /tmp/pmx-workspace from this project",
      "Yes, and don't ask again for commands that start with `touch PASEO_TUI_FIXTURE.txt` (p)",
      "Yes, and always allow in this conversation for commands that start with 'gh'",
      "Yes, and always allow similar commands in this project",
      "Yes, allow this command for this session",
      "Yes, and don't ask again for `cargo test`",
      "Yes, and always allow editing files in ~/work",
    ];
    for (const label of narrow) expect(isModeChangingOptionLabel(label), label).toBe(false);

    const modeChanging = [
      // Mode switches.
      "Yes, and switch to auto mode · auto mode handles these prompts for you",
      "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
      "Yes, switch into plan mode",
      "Yes, auto-accept edits",
      "Yes, automatically approve tool calls",
      "Yes, bypass permissions for /tmp/pmx-workspace",
      "Yes, and don't ask again for `ls` without asking",
      // Untargeted "all" / "every" / "any" grants, even when a path is named.
      "Yes, allow all edits during this session",
      "Yes, allow every command in /tmp/pmx-workspace",
      "Yes, allow any tool for this session",
      // Wildcards are not a specific command or path, even inside backticks or after "commands that start with".
      "Yes, and always allow `*`",
      "Yes, and always allow `Bash(*)`",
      "Yes, and don't ask again for commands matching `.*`",
      "Yes, and don't ask again for commands that start with `*`",
      "Yes, and always allow access to /tmp/*",
      // A backtick literal with no word character names nothing.
      "Yes, and always allow `--`",
      // Trust grants other than the plain workspace-trust answer.
      "Trust parent folder (/tmp)",
      "Trust (this session only)",
      // Fail closed: nothing names a specific command or path.
      "Always allow",
      "Yes, allow for this session",
      "Yes, and don't ask again for this project",
      "Yes, and don't ask again for git commands",
    ];
    for (const label of modeChanging) expect(isModeChangingOptionLabel(label), label).toBe(true);
  });

  it("flags parsed session/persistent mode changes as read-only and never treats mode wording as a one-time yes", () => {
    const parsed = parseClaudeApprovalOptions([
      "❯ 1. Yes",
      "  2. Yes, enter plan mode",
      "  3. Yes, and always allow access to /tmp/pmx-workspace from this project",
      "  4. Yes, allow all edits during this session",
      "  5. No",
    ]);
    expect(parsed.options.map((o) => [o.index, o.scope, o.readOnly, o.modeChange === true])).toEqual([
      [1, "once", false, false],
      // "mode" wording widens a yes beyond once, so mobile Allow never confirms it.
      [2, "persistent", true, true],
      [3, "persistent", true, false],
      [4, "session", true, true],
      [5, "deny", false, false],
    ]);
  });
});

describe("session qualifier scope matching", () => {
  it("keeps persistent rules persistent when paths or commands contain 'session' or 'conversation'", () => {
    const persistentLabels = [
      "Yes, and always allow access to /home/u/session-service from this project",
      "Yes, and always allow access to /home/u/session from this project",
      "Yes, and don\u2019t ask again for npm test commands in /home/u/conversation-api",
      "Yes, and don't ask again for commands that start with `session-ctl` (p)",
      "Yes, and don't ask again for `npm test` in session/worker",
      "Yes, and don't ask again for `cat` in session.json",
      "Yes, and don't ask again for `npm test` in session-service",
      "Yes, and don't ask again for `npm test` in session_dir",
      "Yes, and always allow for commands that start with 'conversation'",
      "Yes, and always allow editing files in /work/session_store",
    ];
    for (const label of persistentLabels) {
      expect(grantsBeyondOnce(label), label).toBe(true);
      expect(isOneTimeAllowOption(label), label).toBe(false);
      for (const parse of [parseClaudeApprovalOptions, parseCodexApprovalOptions, parseAgyApprovalOptions, parsePiApprovalOptions]) {
        const cursor = parse === parseCodexApprovalOptions ? "›" : "❯";
        const parsed = parse([`${cursor} 1. Yes`, `  2. ${label}`, "  3. No"]);
        expect(parsed.options[1], `${parse.name}: ${label}`).toMatchObject({
          index: 2,
          scope: "persistent",
          label,
        });
        expect(parsed.options[1]?.modeChange, `${parse.name}: ${label}`).toBeUndefined();
      }
    }
  });

  it("still classifies genuine session-scoped wording as session and never once", () => {
    const sessionLabels = [
      "Yes, allow this command for this session",
      "Yes, allow for session",
      "Yes, allow for the session",
      "Yes, allow this command for the rest of this session",
      "Yes, allow this command for the rest of the session",
      "Yes, allow all edits during this session (shift+tab)",
      "Yes, and always allow in this conversation for commands that start with 'gh'",
      "Yes, and allow this host for this conversation (a)",
      "Yes, allow this command (this session only)",
      "Yes, allow this command (this conversation only)",
    ];
    for (const label of sessionLabels) {
      expect(grantsBeyondOnce(label), label).toBe(true);
      expect(isOneTimeAllowOption(label), label).toBe(false);
      for (const parse of [parseClaudeApprovalOptions, parseCodexApprovalOptions, parseAgyApprovalOptions, parsePiApprovalOptions]) {
        const cursor = parse === parseCodexApprovalOptions ? "›" : "❯";
        const parsed = parse([`${cursor} 1. Yes`, `  2. ${label}`, "  3. No"]);
        expect(parsed.options[1], `${parse.name}: ${label}`).toMatchObject({
          index: 2,
          scope: "session",
          label,
        });
      }
    }
  });

  it("keeps session-only workspace-trust options read-only rather than workspaceTrust", () => {
    const trustQuestion = "Do you trust the files in this folder?";
    const piTrust = parsePiApprovalOptions(
      ["→ Trust", "  Trust (this session only)", "  Do not trust"],
      { questionLine: trustQuestion },
    );
    expect(piTrust.options[0]).toMatchObject({ scope: "persistent", workspaceTrust: true, readOnly: false });
    expect(piTrust.options[1]).toMatchObject({ scope: "session", readOnly: true, modeChange: true });
    expect(piTrust.options[1]?.workspaceTrust).toBeUndefined();
  });
});
