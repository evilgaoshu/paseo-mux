import { describe, expect, it } from "vitest";
import {
  addsToAffirmative,
  grantsBeyondOnce,
  isModeChangingOptionLabel,
  normalizeOptionWording,
  parseAgyApprovalOptions,
  parseClaudeApprovalOptions,
  parseCodexApprovalOptions,
  parsePiApprovalOptions,
} from "../server/harness/approval-options.js";
import { isOneTimeAllowOption } from "../server/harness/tui-approval-dialog.js";

// #531: Claude Code 2.1.35x prints "Yes, and don’t ask again for: <command>" with U+2019. The grant wording was
// matched against ASCII `'` only, so the persistent option was classified as a one-time "Allow once".
const APOSTROPHES = ["\u2019", "\u2018", "\u02BC", "\uFF07"];

describe("typographic apostrophes in approval options (#531)", () => {
  it("classifies Claude Code's curly-apostrophe 'don’t ask again for:' option as persistent, keeping the label verbatim", () => {
    const label = "Yes, and don\u2019t ask again for: sh -c 'echo OK > /tmp/qa/allow.txt'";
    const parsed = parseClaudeApprovalOptions([
      "❯ 1. Yes",
      `  2. ${label}`,
      "  3. Yes, and switch to auto mode · auto mode handles these prompts for you",
      "  4. No",
    ]);
    expect(parsed.options.map((o) => [o.index, o.scope])).toEqual([
      [1, "once"],
      [2, "persistent"],
      [3, "persistent"],
      [4, "deny"],
    ]);
    expect(parsed.options[1]!.label).toBe(label);
    expect(parsed.options[2]!.modeChange).toBe(true);
  });

  it.each(APOSTROPHES)("never classifies a 'don%st ask again' option as once, in any harness", (apostrophe) => {
    const option = `Yes, and don${apostrophe}t ask again for \`npm test\``;
    for (const parse of [parseClaudeApprovalOptions, parseCodexApprovalOptions, parseAgyApprovalOptions, parsePiApprovalOptions]) {
      const parsed = parse(["› 1. Yes", `  2. ${option}`, "  3. No"]);
      expect(parsed.options.find((o) => o.index === 2)?.scope, parse.name).toBe("persistent");
    }
    expect(grantsBeyondOnce(option)).toBe(true);
    expect(isOneTimeAllowOption(option)).toBe(false);
  });

  it("folds non-breaking spaces so multi-word grant wording still matches", () => {
    const option = "Yes, and do\u00A0not ask again for `npm test`";
    expect(parseClaudeApprovalOptions(["❯ 1. Yes", `  2. ${option}`, "  3. No"]).options[1]!.scope).toBe("persistent");
    expect(isOneTimeAllowOption(option)).toBe(false);
  });

  it("treats a curly-apostrophe Pi refusal as deny", () => {
    expect(parsePiApprovalOptions(["› 1. Trust", "  2. Don\u2019t trust"]).options[1]!.scope).toBe("deny");
  });

  it("keeps mode-change detection the same for curly and ASCII apostrophes", () => {
    for (const apostrophe of ["'", ...APOSTROPHES]) {
      expect(isModeChangingOptionLabel(`Yes, and don${apostrophe}t ask again for any command`)).toBe(true);
      expect(isModeChangingOptionLabel(`Yes, and don${apostrophe}t ask again for \`npm test\``)).toBe(false);
    }
  });

  it("only folds characters for matching", () => {
    expect(normalizeOptionWording("don\u2019t\u00A0ask")).toBe("don't ask");
    expect(normalizeOptionWording("Yes, proceed (y)")).toBe("Yes, proceed (y)");
  });
});

describe("an affirmative that adds a clause is never one-time (#531)", () => {
  it("leaves an unrecognised 'Yes, and …' option read-only instead of once", () => {
    const parsed = parseClaudeApprovalOptions(["  1. Yes", "❯ 2. Yes, and tell me what changed", "  3. No"]);
    expect(parsed.options[1]).toMatchObject({ index: 2, scope: null, readOnly: true });
    expect(isOneTimeAllowOption("Yes, and tell me what changed")).toBe(false);
    expect(addsToAffirmative("Yes, and tell me what changed")).toBe(true);
  });

  it("still treats the real one-time answers of every harness as once", () => {
    for (const label of ["Yes", "Yes, proceed (y)", "Yes, run command", "Yes, just this once (y)", "Yes, and manually approve edits", "Allow once", "Proceed"]) {
      expect(isOneTimeAllowOption(label), label).toBe(true);
      expect(addsToAffirmative(label), label).toBe(false);
    }
    expect(parseCodexApprovalOptions(["› 1. Yes, proceed (y)", "  2. No (esc)"]).options[0]!.scope).toBe("once");
  });
});
