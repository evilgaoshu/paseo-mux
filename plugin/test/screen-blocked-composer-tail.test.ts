import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { classifyTmuxScreenStatus } from "../server/tmux/detect.js";

const RULE_RE = /^[─━═]{8,}$/;

const readFixture = (relPath: string): string =>
  readFileSync(new URL(`./fixtures/tui/${relPath}.screen.txt`, import.meta.url), "utf8");

/** Insert scrollback lines immediately above the last composer box's top horizontal rule. */
function insertAboveComposer(screen: string, extra: readonly string[]): string {
  const rows = screen.split("\n");
  const ruleIndices: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (RULE_RE.test(stripAnsi(rows[i]!).trim())) ruleIndices.push(i);
  }
  const topRule = ruleIndices.at(-2);
  if (topRule === undefined) {
    throw new Error("Expected at least two composer horizontal rules in fixture");
  }
  rows.splice(topRule, 0, ...extra, "");
  return rows.join("\n");
}

describe("detectScreenBlockedPrompt composer-tail guard", () => {
  it("ignores echoed numbered lists above idle composers for claude, codex, and agy", () => {
    const cases = [
      {
        kind: "claude",
        fixture: "claude/idle",
        echo: ["❯ 1. fix the failing tests", "  2. update the docs", "", "● ok"],
      },
      {
        kind: "codex",
        fixture: "codex/idle",
        echo: ["› 1. fix the failing tests", "  2. update the docs", "", "• ok"],
      },
      {
        kind: "agy",
        fixture: "agy/idle-ansi",
        echo: ["> 1. fix the failing tests", "  2. update the docs", "", "● ok"],
      },
    ] as const;

    for (const { kind, fixture, echo } of cases) {
      const screen = insertAboveComposer(readFixture(fixture), echo);
      expect(detectScreenBlockedPrompt(kind, stripAnsi(screen)), `${kind} idle numbered echo`).toBeNull();
      expect(classifyTmuxScreenStatus(kind, screen), `${kind} tmux status`).toEqual({
        status: "idle",
        rule: "idle_prompt",
      });
    }
  });

  it("ignores echoed numbered lists above active working composers (allowing esc to interrupt and tab to queue)", () => {
    const cases = [
      {
        kind: "claude",
        fixture: "claude/working",
        echo: ["❯ 1. fix the failing tests", "  2. update the docs"],
      },
      {
        kind: "claude",
        fixture: "claude/working-draft",
        echo: ["❯ 1. fix the failing tests", "  2. update the docs"],
      },
      {
        kind: "codex",
        fixture: "codex/working",
        echo: ["› 1. fix the failing tests", "  2. update the docs"],
      },
      {
        kind: "codex",
        fixture: "codex/working-draft",
        echo: ["› 1. fix the failing tests", "  2. update the docs"],
      },
    ] as const;

    for (const { kind, fixture, echo } of cases) {
      const screen = insertAboveComposer(readFixture(fixture), echo);
      expect(detectScreenBlockedPrompt(kind, stripAnsi(screen)), `${fixture} numbered echo`).toBeNull();
      expect(classifyTmuxScreenStatus(kind, screen).status, `${fixture} tmux status`).toBe("working");
    }
  });

  it("ignores quoted approval phrases above active composers and shell/paste footers", () => {
    const cases = [
      { kind: "claude", fixture: "claude/idle", extra: ["● I will ask: Do you want to proceed?"] },
      { kind: "claude", fixture: "claude/idle", extra: ["● Options are Allow once and Allow always."] },
      { kind: "claude", fixture: "claude/input-bash-empty", extra: ["❯ 1. first item", "  2. second item"] },
      { kind: "claude", fixture: "claude/input-paste-badge", extra: ["❯ 1. first item", "  2. second item"] },
      { kind: "codex", fixture: "codex/idle", extra: ["• Then it asks: Would you like to run the following command?"] },
      { kind: "agy", fixture: "agy/idle-ansi", extra: ["● The prompt says Requesting permission for: rm"] },
    ] as const;

    for (const { kind, fixture, extra } of cases) {
      const screen = insertAboveComposer(readFixture(fixture), extra);
      expect(detectScreenBlockedPrompt(kind, stripAnsi(screen)), `${fixture}`).toBeNull();
      expect(classifyTmuxScreenStatus(kind, screen).status, `${fixture} tmux status`).toBe("idle");
    }
  });

  it("keeps real approval, question, trust, and login fixtures blocked", () => {
    const blockedFixtures: Array<[string, string]> = [
      ["claude", "claude/approval-bash"],
      ["claude", "claude/approval-write"],
      ["claude", "claude/approval-bash-cutoff"],
      ["claude", "claude/approval-bash-hook-wait"],
      ["claude", "claude/trust-prompt"],
      ["claude", "claude/trust-prompt-v2.1.332"],
      ["claude", "claude/question-single-select"],
      ["claude", "claude/question-overflow"],
      ["claude", "claude/question-multi-question"],
      ["claude", "claude/question-multi-select"],
      ["codex", "codex/approval-command"],
      ["codex", "codex/trust-prompt"],
      ["agy", "agy/approval-command"],
      ["agy", "agy/trust-prompt"],
      ["agy", "agy/login-prompt"],
      ["agy", "agy/question-single-select"],
      ["agy", "agy/question-single-select-yes"],
      ["agy", "agy/question-multi-question"],
      ["agy", "agy/question-multi-select"],
      ["agy", "agy/question-narrow"],
      ["pi", "pi/trust-prompt"],
    ];

    for (const [kind, fixture] of blockedFixtures) {
      const raw = readFixture(fixture);
      expect(detectScreenBlockedPrompt(kind, stripAnsi(raw)), `${fixture} blocked`).not.toBeNull();
      expect(classifyTmuxScreenStatus(kind, raw).status, `${fixture} tmux status`).toBe("blocked");
    }
  });

  it("stays fail-closed on adversarial dialogs below horizontal rules and excluded footers", () => {
    // Adversarial dialog below two rules whose option text quotes `? for shortcuts` and omits `esc to cancel`.
    const quotedShortcutInDialog = [
      "─".repeat(60),
      "❯ echo '? for shortcuts'",
      "─".repeat(60),
      "Do you want to proceed?",
      "❯ 1. Yes, run echo '? for shortcuts'",
      "  2. No",
      "enter to confirm",
    ].join("\n");
    expect(detectScreenBlockedPrompt("claude", quotedShortcutInDialog)).toBe("blocked_prompt");
    expect(classifyTmuxScreenStatus("claude", quotedShortcutInDialog).status).toBe("blocked");

    // `esc to cancel` in footer must never satisfy the composer-tail exemption.
    const escCancelFooter = [
      "❯ 1. Yes",
      "  2. No",
      "─".repeat(60),
      "❯",
      "─".repeat(60),
      "  ⏸ manual mode on · esc to cancel",
    ].join("\n");
    expect(detectScreenBlockedPrompt("claude", escCancelFooter)).toBe("blocked_prompt");

    // Wrong prompt glyph for kind does not satisfy the composer-tail exemption.
    const wrongGlyph = [
      "❯ 1. Yes",
      "  2. No",
      "─".repeat(60),
      "> not a claude prompt",
      "─".repeat(60),
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\n");
    expect(detectScreenBlockedPrompt("claude", wrongGlyph)).toBe("selection_menu");

    // Footers taller than 6 non-empty rows stay outside the exemption.
    const tallFooter = [
      "❯ 1. Yes",
      "  2. No",
      "─".repeat(60),
      "❯",
      "─".repeat(60),
      "  row 1",
      "  row 2",
      "  row 3",
      "  row 4",
      "  row 5",
      "  row 6",
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\n");
    expect(detectScreenBlockedPrompt("claude", tallFooter)).toBe("selection_menu");

    // Pi uses different chrome and is intentionally excluded from the composer-tail guard.
    const piQuoted = [
      "Extensions may ask: do you want to allow this?",
      "─".repeat(60),
      "❯",
      "─".repeat(60),
      "  ? for shortcuts",
    ].join("\n");
    expect(detectScreenBlockedPrompt("pi", piQuoted)).toBe("blocked_prompt");
  });
});
