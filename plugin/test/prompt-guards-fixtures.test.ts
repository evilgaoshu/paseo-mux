// Prompt-box parser verdicts on REAL `tmux capture-pane -e` screens (issue #86 "Real ANSI fixtures").
//
// Every `input-*` fixture under `fixtures/tui/<agent>/` was captured by `scripts/capture-tui-fixtures.mjs` from a
// real Claude Code / Codex TUI: text was typed (`send-keys -l`) or pasted (`paste-buffer -p`) but never submitted.
// The tmux split path reads the box twice, and the tests mirror both reads:
//   - pre-check: `parseInputBox` on the ANSI screen (`pane.read` with `strip_ansi: false`);
//   - post-paste check: `verifyPastedInput` on the same screen without escapes (`pane.read` with `strip_ansi: true`),
//     against the text that was typed/pasted.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  IMAGE_FOLLOW_UP_TEXT,
  LONG_PASTE_TEXT,
  LONG_SINGLE_LINE_UTF8_TEXT,
  PROMPT_SETTLE_MS,
  SCROLLED_CODEX_AGY_TEXT,
  SCROLLED_SINGLE_LINE_TEXT,
  SHORT_MULTILINE_TEXT,
  WRAPPED_DRAFT_TEXT,
} from "../../scripts/capture-tui-fixtures.mjs";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";
import { verifyPastedInput } from "../server/harness/prompt-guard-verify.js";
import {
  checkLexicalPromptHazard,
  type GuardedPromptHarnessId,
  type ParsedInputBox,
  type PastedInputCheck,
  type VerifyPastedInputOptions,
} from "../server/harness/prompt-guards.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");

interface AnsiFixture {
  screen: string;
  plain: string;
  meta: { cliVersion: string; geometry: { cols: number; rows: number }; captureArgs: string[]; input?: string };
}

function load(agent: GuardedPromptHarnessId, scenario: string): AnsiFixture {
  const base = path.join(FIXTURES_DIR, agent, scenario);
  const screen = fs.readFileSync(`${base}.screen.txt`, "utf8");
  const meta = JSON.parse(fs.readFileSync(`${base}.meta.json`, "utf8")) as AnsiFixture["meta"];
  return { screen, plain: stripAnsi(screen), meta };
}

interface Case {
  scenario: string;
  /** Pre-check verdict on the ANSI screen. */
  pre: ParsedInputBox;
  /** Text that was typed/pasted, and the post-paste verdict on the stripped screen. */
  post?: { text: string; options?: VerifyPastedInputOptions; result: PastedInputCheck };
}

const CLAUDE_CASES: Case[] = [
  { scenario: "input-placeholder", pre: { kind: "empty" } },
  { scenario: "input-placeholder-narrow60", pre: { kind: "empty" } },
  { scenario: "input-placeholder-narrow80", pre: { kind: "empty" } },
  {
    scenario: "input-draft",
    pre: { kind: "draft", text: "fix the failing parser test" },
    post: { text: "fix the failing parser test", result: { ok: true } },
  },
  {
    scenario: "input-draft-wrapped",
    pre: {
      kind: "draft",
      text: "please read the parser in src/app.ts and the helpers in src/util.ts, then explain how the prompt box is detected and\nwhich screens are treated as an open completion menu",
    },
    post: { text: WRAPPED_DRAFT_TEXT, result: { ok: true } },
  },
  {
    scenario: "input-draft-multiline",
    pre: { kind: "draft", text: SHORT_MULTILINE_TEXT },
    post: { text: SHORT_MULTILINE_TEXT, result: { ok: true } },
  },
  {
    scenario: "input-mention-popup",
    pre: { kind: "completion_menu", text: "look at @src", menuKind: "mention" },
    post: { text: "look at @src", result: { ok: false, reason: "completion_menu" } },
  },
  {
    scenario: "input-slash-popup",
    pre: { kind: "completion_menu", text: "/", menuKind: "slash", highlightedSlashCommands: ["/add-dir"] },
  },
  {
    scenario: "input-slash-popup-narrow",
    pre: { kind: "completion_menu", text: "/", menuKind: "slash", highlightedSlashCommands: ["/add-dir"] },
  },
  {
    scenario: "input-slash-filtered",
    pre: { kind: "completion_menu", text: "/eff", menuKind: "slash", highlightedSlashCommands: ["/effort"] },
    // Enter would run the highlighted `/effort`, not the typed prefix.
    post: { text: "/eff", result: { ok: false, reason: "completion_menu" } },
  },
  {
    scenario: "input-slash-filtered-narrow",
    pre: { kind: "completion_menu", text: "/eff", menuKind: "slash", highlightedSlashCommands: ["/effort"] },
    post: { text: "/eff", result: { ok: false, reason: "completion_menu" } },
  },
  // Issue #503 counterexample: single-row cursor-highlighted slash match must remain a completion menu.
  {
    scenario: "input-slash-single",
    pre: { kind: "completion_menu", text: "/keyb", menuKind: "slash", highlightedSlashCommands: ["/keybindings"] },
    post: { text: "/keyb", result: { ok: false, reason: "completion_menu" } },
  },
  // Issue #503: prior `❯ /model` + `⎿ Set model to …` bridged to the top rule by a status line must NOT
  // trigger `completion_menu` for plain text, image+file attachments, or short panes, while a real `@`
  // popup opened after `/model` history still must.
  {
    scenario: "input-after-slash-history-draft",
    pre: { kind: "draft", text: "fix the failing parser test" },
    post: { text: "fix the failing parser test", result: { ok: true } },
  },
  {
    scenario: "input-after-slash-history-attachment",
    pre: { kind: "draft", text: "[Image #1] [Attached file: /tmp/pmx-workspace/qa-notes.txt]" },
    post: {
      text: "[Attached file: /tmp/pmx-workspace/qa-notes.txt]",
      options: { allowLeadingAttachments: true },
      result: { ok: true },
    },
  },
  {
    scenario: "input-after-slash-history-short",
    pre: { kind: "draft", text: "[Attached file: /tmp/pmx-workspace/qa-notes.txt]" },
    post: { text: "[Attached file: /tmp/pmx-workspace/qa-notes.txt]", result: { ok: true } },
  },
  {
    scenario: "input-after-slash-history-mention",
    pre: { kind: "completion_menu", text: "look at @src", menuKind: "mention" },
    post: { text: "look at @src", result: { ok: false, reason: "completion_menu" } },
  },
  // The dim `Try "…"` placeholder stays visible after `!`; only the non-dim text counts.
  { scenario: "input-bash-empty", pre: { kind: "bash_mode", text: "" } },
  {
    scenario: "input-bash-draft",
    pre: { kind: "bash_mode", text: "ls -la" },
    post: { text: "ls -la", result: { ok: false, reason: "bash_mode" } },
  },
  {
    // `/model ` shows the dim `[model]` argument hint inline plus the model list above the box. The list is not read
    // as a menu, but the box has text, so the pre-check refuses anyway; the stripped hint makes the post-paste text
    // `/model  [model]`, which does not match, so Enter is withheld (fail closed).
    scenario: "input-cmd-hint",
    pre: { kind: "draft", text: "/model" },
    post: { text: "/model", result: { ok: false, reason: "mismatch" } },
  },
  {
    scenario: "input-paste-badge",
    pre: { kind: "draft", text: "[Pasted text #1 +39 lines]" },
    post: { text: LONG_PASTE_TEXT, result: { ok: true } },
  },
  // Issue #86 (a): once the arguments are typed, the hint and the model list are gone, both settled and at the split
  // path's settle delay, so a legitimate `/cmd args` prompt verifies and gets its Enter.
  {
    scenario: "input-cmd-args",
    pre: { kind: "draft", text: "/model sonnet" },
    post: { text: "/model sonnet", result: { ok: true } },
  },
  {
    scenario: "input-cmd-args-settle",
    pre: { kind: "draft", text: "/model sonnet" },
    post: { text: "/model sonnet", result: { ok: true } },
  },
  // Issue #86 (b): a prompt ending in `@src/app` opens the mention popup (`+ src/app.ts` above the box), and the
  // post-paste check catches it.
  {
    scenario: "input-mention-trailing",
    pre: { kind: "completion_menu", text: "please review @src/app", menuKind: "mention" },
    post: { text: "please review @src/app", result: { ok: false, reason: "completion_menu" } },
  },
  {
    scenario: "input-mention-trailing-settle",
    pre: { kind: "completion_menu", text: "please review @src/app", menuKind: "mention" },
    post: { text: "please review @src/app", result: { ok: false, reason: "completion_menu" } },
  },
];

const CODEX_CASES: Case[] = [
  { scenario: "input-placeholder", pre: { kind: "empty" } },
  {
    scenario: "input-draft",
    pre: { kind: "draft", text: "fix the failing parser test" },
    post: { text: "fix the failing parser test", result: { ok: true } },
  },
  {
    scenario: "input-draft-wrapped",
    pre: {
      kind: "draft",
      text: "please read the parser in src/app.ts and the helpers in src/util.ts, then explain how the prompt box is detected and\nwhich screens are treated as an open completion menu",
    },
    post: { text: WRAPPED_DRAFT_TEXT, result: { ok: true } },
  },
  {
    scenario: "input-draft-multiline",
    pre: { kind: "draft", text: SHORT_MULTILINE_TEXT },
    post: { text: SHORT_MULTILINE_TEXT, result: { ok: true } },
  },
  {
    // The popup sits above the unframed composer, one blank line away, with its own `›` cursor row and hint row.
    scenario: "input-mention-popup",
    pre: { kind: "completion_menu", text: "look at @src", menuKind: "mention" },
    post: { text: "look at @src", result: { ok: false, reason: "completion_menu" } },
  },
  {
    scenario: "input-slash-popup",
    pre: { kind: "completion_menu", text: "/", menuKind: "slash", highlightedSlashCommands: ["/model"] },
  },
  {
    scenario: "input-slash-popup-narrow",
    pre: { kind: "completion_menu", text: "/", menuKind: "slash", highlightedSlashCommands: ["/model"] },
  },
  {
    // Enter would run the highlighted `/model`, not the typed `/mo`.
    scenario: "input-slash-filtered",
    pre: { kind: "completion_menu", text: "/mo", menuKind: "slash", highlightedSlashCommands: ["/model"] },
    post: { text: "/mo", result: { ok: false, reason: "completion_menu" } },
  },
  {
    scenario: "input-slash-filtered-narrow",
    pre: { kind: "completion_menu", text: "/mo", menuKind: "slash", highlightedSlashCommands: ["/model"] },
    post: { text: "/mo", result: { ok: false, reason: "completion_menu" } },
  },
  // Shell mode: `!` prompt glyph, footer `Shell mode · ⚠ 2 warnings · f2 to view`.
  { scenario: "input-bash-empty", pre: { kind: "bash_mode", text: "" } },
  {
    scenario: "input-bash-draft",
    pre: { kind: "bash_mode", text: "ls -la" },
    post: { text: "ls -la", result: { ok: false, reason: "bash_mode" } },
  },
  {
    // Codex shows no argument hint and no popup for `/model `: the box is just the command.
    scenario: "input-cmd-hint",
    pre: { kind: "draft", text: "/model" },
    post: { text: "/model", result: { ok: true } },
  },
  {
    scenario: "input-paste-badge",
    pre: { kind: "draft", text: "[Pasted Content 3310 chars]" },
    post: { text: LONG_PASTE_TEXT, result: { ok: true } },
  },
  {
    // Issue #603: Codex turns the quoted path into a chip, and only the chip may precede our text.
    scenario: "input-image-path-spaces",
    pre: { kind: "draft", text: `[Image #1] ${IMAGE_FOLLOW_UP_TEXT}` },
    post: { text: IMAGE_FOLLOW_UP_TEXT, options: { allowLeadingAttachments: true }, result: { ok: true } },
  },
];

describe.each([
  ["claude", CLAUDE_CASES],
  ["codex", CODEX_CASES],
] as const)("prompt guards on real %s ANSI screens", (agent, cases) => {
  it.each(cases.map((c) => [c.scenario, c] as const))("%s", (_scenario, c) => {
    const fixture = load(agent, c.scenario);
    expect(fixture.meta.captureArgs).toEqual(["capture-pane", "-e", "-p"]);
    expect(fixture.screen).toMatch(/\x1b\[[0-9;]*m/);

    expect(parseInputBox(agent, fixture.screen)).toEqual(c.pre);
    if (c.post) {
      expect(verifyPastedInput(agent, fixture.plain, c.post.text, c.post.options)).toEqual(c.post.result);
    }
  });
});

describe("issue #86 questions on real Claude Code screens", () => {
  it("(a) `/cmd args`: no lingering argument hint, settled or at the split path's settle delay", () => {
    expect(PROMPT_SETTLE_MS).toBe(120);
    for (const scenario of ["input-cmd-args", "input-cmd-args-settle"]) {
      const { plain } = load("claude", scenario);
      expect(plain, scenario).not.toContain("[model]");
      expect(plain, scenario).not.toMatch(/^\s+sonnet\s+Sonnet/m);
      expect(verifyPastedInput("claude", plain, "/model sonnet"), scenario).toEqual({ ok: true });
    }
    // While no argument is typed yet, the hint is there and Enter is withheld.
    const hint = load("claude", "input-cmd-hint");
    expect(hint.plain).toMatch(/^❯\s\/model\s+\[model\]$/m);
    expect(verifyPastedInput("claude", hint.plain, "/model")).toEqual({ ok: false, reason: "mismatch" });
  });

  it("(b) trailing `@word`: the mention popup is already open at the settle delay, so the post-paste check catches it", () => {
    const { plain } = load("claude", "input-mention-trailing-settle");
    expect(plain).toMatch(/^\s+\+ src\/app\.ts$/m);
    expect(verifyPastedInput("claude", plain, "please review @src/app")).toEqual({ ok: false, reason: "completion_menu" });
    // The lexical pre-check still refuses such prompts before anything is written (rule unchanged).
    expect(checkLexicalPromptHazard("claude", "please review @src/app")).toEqual({
      kind: "trailing_mention",
      token: "@src/app",
    });
  });
});

describe("issue #583 real captured scrolled composer & Agy paste-badge fixtures", () => {
  it("verifies real Claude scrolled inline (~700 chars) and 24 KiB UTF-8 fixtures strictly", () => {
    const inlineFixture = load("claude", "input-scrolled-inline");
    expect(parseInputBox("claude", inlineFixture.screen)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, topHiddenLines: 7, bottomScrolled: false, ruleWidth: 80 },
    });
    expect(verifyPastedInput("claude", inlineFixture.plain, SCROLLED_SINGLE_LINE_TEXT)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(
      verifyPastedInput("claude", inlineFixture.plain, SCROLLED_SINGLE_LINE_TEXT, { preBoxText: "" }),
    ).toEqual({ ok: true });

    const utf8Fixture = load("claude", "input-scrolled-24k");
    expect(parseInputBox("claude", utf8Fixture.screen)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, topHiddenLines: 207, bottomScrolled: false, ruleWidth: 80 },
    });
    expect(verifyPastedInput("claude", utf8Fixture.plain, LONG_SINGLE_LINE_UTF8_TEXT)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(
      verifyPastedInput("claude", utf8Fixture.plain, LONG_SINGLE_LINE_UTF8_TEXT, { preBoxText: "" }),
    ).toEqual({ ok: true });
    // Even in 24 KiB, one hidden row more or less than the text needs means the box holds something else.
    for (const hidden of ["206", "208"]) {
      const screen = utf8Fixture.plain.replace("↑ 207 more", `↑ ${hidden} more`);
      expect(screen).not.toBe(utf8Fixture.plain);
      expect(verifyPastedInput("claude", screen, LONG_SINGLE_LINE_UTF8_TEXT, { preBoxText: "" }).ok).toBe(false);
    }
  });

  it("recognises the real Codex scrolled inline fixture (~843 chars, right-edge ↑) but never confirms it", () => {
    const fixture = load("codex", "input-scrolled-inline");
    const parsed = parseInputBox("codex", fixture.screen);
    expect(parsed).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, bottomScrolled: false, ruleWidth: 80 },
    });
    if (parsed.kind === "draft") {
      expect(parsed.text).not.toContain("↑");
    }
    expect(verifyPastedInput("codex", fixture.plain, SCROLLED_CODEX_AGY_TEXT)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    // Codex does not say how many rows are hidden above, so text typed before ours would go unnoticed.
    expect(verifyPastedInput("codex", fixture.plain, SCROLLED_CODEX_AGY_TEXT, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  it("verifies real Antigravity scrolled inline (`> ↑ N more lines`) and collapsed paste-badge (`[Pasted text #1 N chars]`) fixtures", () => {
    const scrolled = load("agy", "scrolled-inline-ansi");
    expect(parseInputBox("agy", scrolled.screen)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, topHiddenLines: 5, bottomScrolled: false, ruleWidth: 80 },
    });
    expect(verifyPastedInput("agy", scrolled.plain, SCROLLED_CODEX_AGY_TEXT)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(
      verifyPastedInput("agy", scrolled.plain, SCROLLED_CODEX_AGY_TEXT, { preBoxText: "" }),
    ).toEqual({ ok: true });

    const badge = load("agy", "paste-badge-ansi");
    expect(parseInputBox("agy", badge.screen)).toEqual({
      kind: "draft",
      text: "[Pasted text #1 8111 chars]",
    });
    expect(verifyPastedInput("agy", badge.plain, LONG_SINGLE_LINE_UTF8_TEXT)).toEqual({ ok: true });
    expect(verifyPastedInput("agy", badge.plain, LONG_SINGLE_LINE_UTF8_TEXT.slice(1))).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });
});
