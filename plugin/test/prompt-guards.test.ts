import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { parseInputBox } from "../server/harness/prompt-guard-parsers.js";
import { stringDisplayWidth } from "../server/harness/prompt-guard-scrolled.js";
import { verifyPastedInput } from "../server/harness/prompt-guard-verify.js";
import {
  checkLexicalPromptHazard,
  formatDraftQuote,
  formatLexicalRejection,
  formatPreSendRejection,
  formatWrittenNotSubmitted,
} from "../server/harness/prompt-guards.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "tui");
const RULE = "─".repeat(72);
const ANSI_RULE = `\x1b[38;5;244m${RULE}\x1b[39m`;

function claudeRuled(interior: string[], below: string[] = ["  ? for shortcuts"], above: string[] = []): string {
  return [...above, RULE, ...interior, RULE, ...below].join("\n");
}

function claudeAnsiRuled(interior: string[], below: string[] = ["  ? for shortcuts"], above: string[] = []): string {
  return [...above, ANSI_RULE, ...interior, ANSI_RULE, ...below].join("\n");
}

function boxed(interior: string[], below: string[] = [], above: string[] = []): string {
  const width = 72;
  const top = `╭${"─".repeat(width)}╮`;
  const bottom = `╰${"─".repeat(width)}╯`;
  const body = interior.map((line) => `│ ${line.padEnd(width - 2)} │`);
  return [...above, top, ...body, bottom, ...below].join("\n");
}

function ansiBoxed(interior: string[], below: string[] = [], above: string[] = []): string {
  const width = 72;
  const top = `\x1b[38;5;244m╭${"─".repeat(width)}╮\x1b[39m`;
  const bottom = `\x1b[38;5;244m╰${"─".repeat(width)}╯\x1b[39m`;
  const body = interior.map((line) => `\x1b[38;5;244m│\x1b[39m ${line} \x1b[38;5;244m│\x1b[39m`);
  return [...above, top, ...body, bottom, ...below].join("\n");
}

// ---------------------------------------------------------------------------
// Claude Code screen parser
// ---------------------------------------------------------------------------

describe("parseInputBox (claude)", () => {
  it("recognizes empty ruled and boxed Claude Code input boxes", () => {
    expect(parseInputBox("claude", claudeRuled(["❯ "]))).toEqual({ kind: "empty" });
    expect(parseInputBox("claude", claudeRuled(["❯█"]))).toEqual({ kind: "empty" });
    expect(parseInputBox("claude", claudeRuled(["> "]))).toEqual({ kind: "empty" });
    expect(
      parseInputBox("claude", boxed(["❯ "], ["  ? for shortcuts"]),),
    ).toEqual({ kind: "empty" });
  });

  it("treats single-line quoted Try placeholder ghost text (with ANSI & cursor) as empty", () => {
    const screen = [
      "  ● Done! Updated the auth middleware.",
      "",
      `\x1b[38;5;240m${RULE}\x1b[0m`,
      `\x1b[1m❯\x1b[0m \x1b[2mTry "fix typecheck errors"\x1b[0m`,
      `\x1b[38;5;240m${RULE}\x1b[0m`,
      "  ? for shortcuts                                    Opus 4.6 · 12% context",
    ].join("\r\n");
    expect(parseInputBox("claude", screen)).toEqual({ kind: "empty" });

    expect(parseInputBox("claude", claudeRuled([`❯ █Try “refactor auth”`]))).toEqual({ kind: "empty" });
    expect(parseInputBox("claude", claudeRuled([`❯ Try "fix lint"█`]))).toEqual({ kind: "empty" });
  });

  it("does not misclassify normal Claude Code status/mode footers as completion menus", () => {
    const footers = [
      ["  ? for shortcuts"],
      ["  ⏵⏵ accept edits on (shift+tab to cycle)"],
      ["  ⏸ plan mode on (shift+tab to cycle)"],
      ["  >> bypass permissions on (shift+tab to cycle)"],
      ["  Opus 4.6 · 18% context · $0.14"],
      ["  ~/Repo/paseo-mux (main)  Opus 4 · 15%"],
      ["  /Users/yue/Repo/paseo-mux (feat/issue-78)"],
      ["  ctrl+g to edit in Vim"],
      ["  Context left until auto-compact: 18%"],
      ["  1 background task · ↓ to view"],
      ["  / for commands · @ for files"],
      ["  /work   Opus 4.6 · 12%"],
    ];
    for (const below of footers) {
      expect(parseInputBox("claude", claudeRuled(["❯ "], below)), below.join(" | ")).toEqual({ kind: "empty" });
      expect(parseInputBox("claude", claudeAnsiRuled(["\x1b[39m❯ hello world"], below)), below.join(" | ")).toEqual({
        kind: "draft",
        text: "hello world",
      });
    }
  });

  it("distinguishes ANSI dim/gray placeholders & post-reply suggestions from real drafts, and returns unknown when unstyled", () => {
    // Arbitrary Claude post-reply gray suggestion (not matching `Try "..."`) rendered with SGR 2 dim -> empty.
    const postReplySuggestion = claudeAnsiRuled(
      ["\x1b[39m❯\u00a0\x1b[2mrun the unit tests and fix any failures\x1b[0m"],
      ["  \x1b[38;5;246m⏸ manual mode on · ? for shortcuts · ← for agents\x1b[39m"],
    );
    expect(parseInputBox("claude", postReplySuggestion)).toEqual({ kind: "empty" });

    // Muted 256-color gray placeholder -> empty.
    const gray256Placeholder = claudeAnsiRuled(["\x1b[39m❯ \x1b[38;5;244mWrite a migration plan\x1b[39m"]);
    expect(parseInputBox("claude", gray256Placeholder)).toEqual({ kind: "empty" });

    // Real user draft with inline dim autocomplete suffix -> draft containing only the typed prefix.
    const draftWithInlineGhost = claudeAnsiRuled(["\x1b[39m❯\u00a0refactor\x1b[2m the auth middleware\x1b[0m"]);
    expect(parseInputBox("claude", draftWithInlineGhost)).toEqual({ kind: "draft", text: "refactor" });

    // Unrecognised single-line text with NO ANSI color attributes -> unknown with boxRecognised: true (never false-blocks).
    expect(parseInputBox("claude", claudeRuled(["❯ run the unit tests"]))).toEqual({
      kind: "unknown",
      boxRecognised: true,
    });

    // Inherited SGR color from preceding top horizontal rule (`tmux capture-pane -e` emits deltas without EOL reset):
    // top border sets gray `38;5;244` with NO reset -> prompt line inherits muted gray -> empty!
    const inheritedGrayPlaceholder = [
      `\x1b[38;5;244m${RULE}`,
      "❯\u00a0Run tests and check coverage",
      RULE,
      "\x1b[39m  ? for shortcuts",
    ].join("\n");
    expect(parseInputBox("claude", inheritedGrayPlaceholder)).toEqual({ kind: "empty" });

    // Same unreset top border, but prompt line explicitly resets to default fg `\x1b[39m` -> real draft!
    const resetAfterGrayBorder = [
      `\x1b[38;5;244m${RULE}`,
      "\x1b[39m❯\u00a0Run tests and check coverage",
      `\x1b[38;5;244m${RULE}\x1b[39m`,
      "  ? for shortcuts",
    ].join("\n");
    expect(parseInputBox("claude", resetAfterGrayBorder)).toEqual({
      kind: "draft",
      text: "Run tests and check coverage",
    });

    // Inherited SGR dim from a line above a boxed input frame -> empty!
    const inheritedDimBoxed = [
      "\x1b[2m╭" + "─".repeat(72) + "╮",
      "│ ❯ Ask anything about this repository" + " ".repeat(35) + "│",
      "╰" + "─".repeat(72) + "╯\x1b[0m",
      "  ? for shortcuts",
    ].join("\n");
    expect(parseInputBox("claude", inheritedDimBoxed)).toEqual({ kind: "empty" });
  });

  it("extracts single-line (ANSI-styled) and multi-line/wrapped drafts cleanly", () => {
    expect(parseInputBox("claude", claudeAnsiRuled(["\x1b[39m❯ refactor auth middleware█"]))).toEqual({
      kind: "draft",
      text: "refactor auth middleware",
    });

    const multiline = claudeRuled([
      "❯ Please inspect the login handler and make sure expired tokens return 401",
      "  instead of 500, and add a regression test for clock skew.█",
    ]);
    expect(parseInputBox("claude", multiline)).toEqual({
      kind: "draft",
      text: "Please inspect the login handler and make sure expired tokens return 401\ninstead of 500, and add a regression test for clock skew.",
    });

    // A user drafting a numbered list inside an input box with normal footer stays a draft.
    const numberedDraft = claudeRuled([
      "❯ 1. Check token expiry",
      "  2. Add unit test",
    ]);
    expect(parseInputBox("claude", numberedDraft)).toEqual({
      kind: "draft",
      text: "1. Check token expiry\n2. Add unit test",
    });

    // Normal user prompt containing approval-like wording must NOT be misclassified as an approval dialog.
    const questionDraft = claudeAnsiRuled([
      "\x1b[39m❯ Should we allow empty strings in parseConfig?",
    ]);
    expect(parseInputBox("claude", questionDraft)).toEqual({
      kind: "draft",
      text: "Should we allow empty strings in parseConfig?",
    });

    const trustQuestionDraft = claudeAnsiRuled([
      "\x1b[39m❯ Do you want to trust the proxy header in middleware?",
    ]);
    expect(parseInputBox("claude", trustQuestionDraft)).toEqual({
      kind: "draft",
      text: "Do you want to trust the proxy header in middleware?",
    });
  });

  it("detects Claude Code bash mode with or without command text", () => {
    expect(
      parseInputBox("claude", claudeRuled(["! git status"], ["  ! for bash mode · esc to exit"])),
    ).toEqual({ kind: "bash_mode", text: "git status" });

    expect(
      parseInputBox("claude", claudeRuled(["! █"], ["  ! for bash mode"])),
    ).toEqual({ kind: "bash_mode", text: "" });

    expect(parseInputBox("claude", claudeRuled(["!ls -la"]))).toEqual({
      kind: "bash_mode",
      text: "ls -la",
    });
  });

  it("detects @ file and / slash command completion overlays above and below the input box", () => {
    const atWithCursor = claudeRuled(
      ["❯ inspect @server/har"],
      [
        "❯ server/harness/prompt-guards.ts",
        "  server/harness/approval-options.ts",
        "  server/harness/tui-approvals.ts",
      ],
    );
    expect(parseInputBox("claude", atWithCursor)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "inspect @server/har",
    });

    // ANSI inverse-video highlight stripped -> no cursor glyph, only indented path rows.
    const atNoCursor = claudeRuled(
      ["❯ check @package"],
      [
        "  package.json",
        "  plugin/package.json",
      ],
    );
    expect(parseInputBox("claude", atNoCursor)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "check @package",
    });

    // Single matching file candidate below box when `@` is in the input box.
    const atSingle = claudeRuled(
      ["❯ check @package.json"],
      ["  package.json", "  ? for shortcuts"],
    );
    expect(parseInputBox("claude", atSingle)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "check @package.json",
    });

    // Completion row with middle dot in metadata must not be skipped as a status bar.
    const atWithDot = claudeRuled(
      ["❯ inspect @src/pr"],
      ["❯ src/pricing.ts · 12KB"],
    );
    expect(parseInputBox("claude", atWithDot)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "inspect @src/pr",
    });

    // Explicit completion hint line.
    const hintPopup = claudeRuled(
      ["❯ @README"],
      ["  README.md   (tab to autocomplete)", "  ↑/↓ to select"],
    );
    expect(parseInputBox("claude", hintPopup)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "@README",
    });

    // Slash command completion rows below box.
    const slashPopup = claudeRuled(
      ["❯ /comp"],
      [
        "  /compact            Compact conversation with optional focus instructions",
        "  /config             Open config panel",
      ],
    );
    expect(parseInputBox("claude", slashPopup)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      text: "/comp",
    });

    // Real Claude Code 2.1.332 `@foo` popup rendered ABOVE the top rule (`+ path` rows).
    const realClaudeAtAbove = claudeRuled(
      ["❯\u00a0check @foo"],
      ["  ⏸ manual mode on"],
      [
        "▎ https://code.claude.com/docs/en/permission-modes",
        "    + foo.txt",
        "    + .codex-home/skills/.system/openai-docs/references/official-docs.md",
      ],
    );
    expect(parseInputBox("claude", realClaudeAtAbove)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "check @foo",
    });

    // Real Claude Code 2.1.332 `/cost` popup rendered ABOVE the top rule (`❯ /usage (cost)`).
    const realClaudeCostAbove = claudeRuled(
      ["❯\u00a0/cost"],
      ["  ⏸ manual mode on"],
      [
        "▎ https://code.claude.com/docs/en/permission-modes",
        "  ❯ /usage (cost)               Show session cost, plan usage, and activity stats",
        "    /context                    Show what fills the context",
        "    /resume                     Resume a previous session",
      ],
    );
    expect(parseInputBox("claude", realClaudeCostAbove)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/usage", "/cost"],
      text: "/cost",
    });
  });

  it("does not treat a lone /word, cursor, or hint row next to an EMPTY box as an open menu (#86)", () => {
    // Wrapped Claude footer leaves a lone `/effort` on its own row below an empty box.
    const wrappedEffortFooter = ["  ? for shortcuts                                   ◐ medium ·", "  /effort"];
    expect(parseInputBox("claude", claudeRuled(["❯ "], wrappedEffortFooter))).toEqual({ kind: "empty" });
    expect(parseInputBox("claude", claudeRuled(["❯█"], wrappedEffortFooter))).toEqual({ kind: "empty" });
    expect(
      parseInputBox("claude", claudeAnsiRuled(['\x1b[39m❯ \x1b[2mTry "fix lint"\x1b[0m'], wrappedEffortFooter)),
    ).toEqual({ kind: "empty" });
    expect(parseInputBox("claude", boxed(["❯ "], wrappedEffortFooter))).toEqual({ kind: "empty" });

    // Lone cursor row / lone hint row below an empty box.
    expect(parseInputBox("claude", claudeRuled(["❯ "], ["  ? for shortcuts", "  › /effort"]))).toEqual({ kind: "empty" });
    expect(parseInputBox("claude", claudeRuled(["❯ "], ["  ↑/↓ to select"]))).toEqual({ kind: "empty" });
    expect(parseInputBox("codex", boxed(["› "], ["  ? for shortcuts   90% context left", "  /model"]))).toEqual({
      kind: "empty",
    });

    // Above an empty box: an unhighlighted list of commands or a lone hint in the transcript is not a popup.
    expect(
      parseInputBox(
        "claude",
        claudeRuled(["❯ "], ["  ? for shortcuts"], [
          "  /compact            Compact conversation",
          "  /clear              Clear conversation history",
        ]),
      ),
    ).toEqual({ kind: "empty" });
    expect(
      parseInputBox("claude", claudeRuled(["❯ "], ["  ? for shortcuts"], ["  Use ↑/↓ to select a model"])),
    ).toEqual({ kind: "empty" });

    // The same footer still counts once the user has typed a `/` trigger (fail-closed for real drafts).
    expect(parseInputBox("claude", claudeRuled(["❯ /eff"], wrappedEffortFooter))).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      text: "/eff",
    });
  });

  it("still catches genuine menus: typed-trigger single-row menus and multi-row menus over an empty box", () => {
    // Empty box first (wrapped footer only) -> empty; then the user types `/eff` and the real menu opens.
    expect(parseInputBox("claude", claudeRuled(["❯ "], ["  ? for shortcuts", "  /effort"]))).toEqual({ kind: "empty" });
    const typedSlashMenu = claudeRuled(["❯ /eff"], ["  ❯ /effort            Set reasoning effort"]);
    expect(parseInputBox("claude", typedSlashMenu)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/effort"],
      text: "/eff",
    });
    expect(verifyPastedInput("claude", typedSlashMenu, "/eff")).toEqual({ ok: false, reason: "completion_menu" });

    // Multi-row highlighted slash menu below an empty box.
    expect(
      parseInputBox(
        "claude",
        claudeRuled(["❯ "], ["  ❯ /compact          Compact conversation", "    /clear            Clear conversation"]),
      ),
    ).toEqual({ kind: "completion_menu", menuKind: "slash", highlightedSlashCommands: ["/compact"], text: "" });
    // Multi-row unhighlighted slash list below an empty box.
    expect(
      parseInputBox("claude", claudeRuled(["❯ "], ["  /compact          Compact conversation", "  /clear            Clear"])),
    ).toEqual({ kind: "completion_menu", menuKind: "slash", text: "" });
    // Hint plus candidate rows below an empty box.
    expect(
      parseInputBox("claude", claudeRuled(["❯ "], ["  README.md", "  package.json", "  ↑/↓ to select"])),
    ).toEqual({ kind: "completion_menu", menuKind: "mention", text: "" });

    // Highlighted multi-row popup above an empty box.
    expect(
      parseInputBox(
        "claude",
        claudeRuled(["❯ "], ["  ⏸ manual mode on"], [
          "  ❯ /usage (cost)               Show session cost, plan usage, and activity stats",
          "    /context                    Show what fills the context",
        ]),
      ),
    ).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/usage", "/cost"],
      text: "",
    });
  });

  it("does not misclassify prior slash-command history above the box as completion_menu across commands and sibling CLIs (#503)", () => {
    const focusNotice =
      "                  tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking";

    // General Claude slash commands in history WITH `⎿` output + bridging status line:
    // plain text, image+file attachments, pure file attachment, and subsequent `/cmd args` or leading paths all pass.
    for (const cmd of ["/model", "/clear", "/compact", "/status", "/plan", "/ns:my-cmd"]) {
      const aboveWithOutput = [`❯ ${cmd}`, "  ⎿ \u00a0Completed command", focusNotice];

      const plainScreen = claudeRuled(["❯\u00a0fix the failing parser test"], ["  ⏵⏵ auto mode on"], aboveWithOutput);
      expect(verifyPastedInput("claude", plainScreen, "fix the failing parser test"), `${cmd} plain`).toEqual({ ok: true });

      const attachScreen = claudeRuled(
        ["❯\u00a0[Image #1] [Attached file: /tmp/pmx-workspace/qa-notes.txt]"],
        ["  ⏵⏵ auto mode on"],
        aboveWithOutput,
      );
      expect(
        verifyPastedInput("claude", attachScreen, "[Attached file: /tmp/pmx-workspace/qa-notes.txt]", {
          allowLeadingAttachments: true,
        }),
        `${cmd} image+file`,
      ).toEqual({ ok: true });

      const slashArgsScreen = claudeRuled(["❯\u00a0/model sonnet"], ["  ⏵⏵ auto mode on"], aboveWithOutput);
      expect(verifyPastedInput("claude", slashArgsScreen, "/model sonnet"), `${cmd} then /model sonnet`).toEqual({
        ok: true,
      });

      const leadingPathScreen = claudeRuled(
        ["❯\u00a0/tmp/paseo-img-1.png summarize this"],
        ["  ⏵⏵ auto mode on"],
        aboveWithOutput,
      );
      expect(
        verifyPastedInput("claude", leadingPathScreen, "summarize this", {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: ["/tmp/paseo-img-1.png"],
        }),
        `${cmd} then leading path`,
      ).toEqual({ ok: true });

      // Non-ANSI dynamic placeholder (`herdr-core` pre-send): must stay `unknown` (`boxRecognised: true`), never `completion_menu`.
      const nonAnsiPlaceholder = claudeRuled(["❯\u00a0run the unit tests"], ["  ⏵⏵ auto mode on"], aboveWithOutput);
      expect(parseInputBox("claude", nonAnsiPlaceholder), `${cmd} non-ANSI placeholder`).toEqual({
        kind: "unknown",
        boxRecognised: true,
      });
    }

    // History slash commands WITHOUT `⎿` output (either bridged by status notice or touching top rule directly):
    // plain text and attachments (`!hasSlashTrigger`) must still submit cleanly.
    for (const cmd of ["/model", "/clear", "/compact", "/status", "/custom-cmd"]) {
      const bridgedBare = claudeRuled(["❯\u00a0hello world"], ["  ⏸ manual mode on"], [`❯ ${cmd}`, focusNotice]);
      expect(verifyPastedInput("claude", bridgedBare, "hello world"), `${cmd} bare bridged`).toEqual({ ok: true });

      const directBare = claudeRuled(
        ["❯\u00a0[Image #1] [Attached file: /tmp/pmx-workspace/qa-notes.txt]"],
        ["  ⏸ manual mode on"],
        [`❯ ${cmd}`],
      );
      expect(
        verifyPastedInput("claude", directBare, "[Attached file: /tmp/pmx-workspace/qa-notes.txt]", {
          allowLeadingAttachments: true,
        }),
        `${cmd} bare direct`,
      ).toEqual({ ok: true });
    }

    // Sibling Codex: `› /status` one blank line above an unbordered composer (which skips 1 blank line)
    // and `› /model` followed by `•` output above a ruled composer.
    const codexFooter = ["", "  GPT-6.2-Sol default · /tmp/pmx-workspace"];
    const codexUnborderedHistory = ["› /status", "", "› fix the failing parser test", ...codexFooter].join("\n");
    expect(verifyPastedInput("codex", codexUnborderedHistory, "fix the failing parser test")).toEqual({ ok: true });

    const codexWithBulletOutput = [
      "› /model",
      "• Model changed to gpt-6-luna medium for this session only",
      RULE,
      "› /model gpt-6",
      RULE,
      "  GPT-6-Luna medium · /tmp/pmx-workspace",
    ].join("\n");
    expect(verifyPastedInput("codex", codexWithBulletOutput, "/model gpt-6")).toEqual({ ok: true });

    // Sibling Antigravity (`agy`): `> /model` + `⎿` output bridged by a status line, and bare `> /clear`.
    const agyBridged = claudeRuled(
      ["> /model gemini-4-neon-high"],
      ["  auto · Gemini 4 Neon · high"],
      ["> /model", "  ⎿  Model set to Gemini 4 Neon (High)", "  auto · Gemini 4 Neon · high"],
    );
    expect(verifyPastedInput("agy", agyBridged, "/model gemini-4-neon-high")).toEqual({ ok: true });

    const agyBare = claudeRuled(["> fix the bug"], ["  auto · Gemini 4 Neon · high"], ["> /clear"]);
    expect(verifyPastedInput("agy", agyBare, "fix the bug")).toEqual({ ok: true });

    // FAIL-CLOSED COUNTEREXAMPLES: real completion menus MUST stay `completion_menu`!
    // 1. Real single-row cursor-highlighted slash menu above `/keyb` and `/mo`.
    const singleRowClaude = claudeRuled(
      ["❯\u00a0/keyb"],
      ["  ⏸ manual mode on"],
      ["  ❯ /keybindings                Open your keyboard shortcuts file"],
    );
    expect(parseInputBox("claude", singleRowClaude)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/keybindings"],
      text: "/keyb",
    });
    expect(verifyPastedInput("claude", singleRowClaude, "/keyb")).toEqual({ ok: false, reason: "completion_menu" });

    // 2. Bare column-0 custom slash candidate (no `⎿`/`•` output) when box starts with `/`: fail closed!
    const bareCodexCustomMenu = ["› /my-custom-cmd", "", "› /my-c", ...codexFooter].join("\n");
    expect(verifyPastedInput("codex", bareCodexCustomMenu, "/my-c")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // 3. Real single-row slash menu stacked directly below `❯ /model` + `⎿` history:
    //    history row must not suppress detection OR pollute `highlightedSlashCommands`.
    const historyPlusRealMenu = claudeRuled(
      ["❯\u00a0/clea"],
      ["  ⏸ manual mode on"],
      ["❯ /model", "  ⎿  Set model to Opus 5.5", "  ❯ /clear                      Clear conversation history"],
    );
    expect(parseInputBox("claude", historyPlusRealMenu)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/clear"],
      text: "/clea",
    });
    expect(verifyPastedInput("claude", historyPlusRealMenu, "/clea")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // 4. Boxed single-row popup and hinted single-row popup above non-slash text stay `completion_menu`.
    const boxedSingleSlash = [boxed(["> /compact    Compact conversation"]), boxed(["> hello"], ["  auto · Gemini"])].join(
      "\n",
    );
    expect(parseInputBox("agy", boxedSingleSlash)).toMatchObject({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/compact"],
    });

    const hintedSingleSlash = claudeRuled(
      ["❯\u00a0hello"],
      ["  ⏸ manual mode on"],
      ["  ❯ /compact   Compact conversation", "  ↑/↓ to select"],
    );
    expect(parseInputBox("claude", hintedSingleSlash)).toMatchObject({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/compact"],
    });
  });

  it("treats black / near-black truecolor text as a real draft, not a muted placeholder", () => {
    expect(parseInputBox("claude", claudeAnsiRuled(["\x1b[39m❯ \x1b[38;2;0;0;0mfix the login bug\x1b[39m"]))).toEqual({
      kind: "draft",
      text: "fix the login bug",
    });
    expect(parseInputBox("claude", claudeAnsiRuled(["\x1b[39m❯ \x1b[38;2;51;51;51mfix the login bug\x1b[39m"]))).toEqual({
      kind: "draft",
      text: "fix the login bug",
    });
    // Mid-grey placeholder colours are still muted.
    expect(
      parseInputBox("claude", claudeAnsiRuled(["\x1b[39m❯ \x1b[38;2;102;102;102mWrite a migration plan\x1b[39m"])),
    ).toEqual({ kind: "empty" });
    expect(
      parseInputBox("claude", claudeAnsiRuled(["\x1b[39m❯ \x1b[38;2;153;153;153mWrite a migration plan\x1b[39m"])),
    ).toEqual({ kind: "empty" });
  });

  it("strips at most one block-cursor glyph so real █▌ text survives", () => {
    // Pre-send: a draft made of block characters is a draft, not a cursor.
    expect(parseInputBox("claude", claudeAnsiRuled(["\x1b[39m❯ ███"]))).toEqual({ kind: "draft", text: "██" });
    // Post-paste: trailing block characters plus the cursor glyph.
    expect(verifyPastedInput("claude", claudeRuled(["❯ progress ███▌"]), "progress ███")).toEqual({ ok: true });
    expect(verifyPastedInput("claude", claudeRuled(["❯ █progress ███"]), "progress ███")).toEqual({ ok: true });
  });

  it("returns unknown for approval dialogs, trust dialogs, spinners, raw shells, and blank screens", () => {
    const bashApproval = [
      RULE,
      "Bash command",
      "  git status",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. Yes, and don't ask again for git commands",
      "  3. No",
      "Esc to cancel · Tab to amend",
    ].join("\n");
    expect(parseInputBox("claude", bashApproval)).toEqual({ kind: "unknown" });

    const trustDialog = boxed(
      [
        "Do you trust the files in this folder?",
        "",
        "/Users/yue/Repo/paseo-mux",
        "",
        "❯ 1. Yes, proceed",
        "  2. No, exit",
      ],
      ["Enter to confirm · Esc to cancel"],
    );
    expect(parseInputBox("claude", trustDialog)).toEqual({ kind: "unknown" });

    const spinnerOnly = ["⠋ Germinating…", "esc to interrupt"].join("\n");
    expect(parseInputBox("claude", spinnerOnly)).toEqual({ kind: "unknown" });

    const rawShell = ["~/Repo/paseo-mux main", "❯ "].join("\n");
    expect(parseInputBox("claude", rawShell)).toEqual({ kind: "unknown" });

    expect(parseInputBox("claude", "")).toEqual({ kind: "unknown" });
    expect(parseInputBox("claude", "   \n\n  ")).toEqual({ kind: "unknown" });
  });

  it("does not let an old approval dialog in scrollback poison a live empty input box", () => {
    const screen = claudeRuled(
      ["❯ "],
      ["  ? for shortcuts"],
      [
        "Do you want to proceed?",
        "❯ 1. Yes",
        "  2. No",
        "",
        "✓ Allowed",
        "",
      ],
    );
    expect(parseInputBox("claude", screen)).toEqual({ kind: "empty" });
  });
});

// ---------------------------------------------------------------------------
// Codex screen parser
// ---------------------------------------------------------------------------

describe("parseInputBox (codex)", () => {
  it("recognizes empty unbordered, bordered, and ruled Codex composers and all placeholders", () => {
    const placeholders = [
      "",
      "█",
      "Improve documentation in @filename",
      "Explain this codebase",
      "Find and fix a bug in @filename",
      "Write tests for @filename",
      "Summarize recent commits",
      "Ask Codex to do anything",
      "Implement {feature}",
    ];
    for (const placeholder of placeholders) {
      const screen = [
        "• Finished updating tests.",
        "",
        `› ${placeholder}`,
        "",
        "  ? for shortcuts                                         87% context left",
      ].join("\n");
      expect(parseInputBox("codex", screen), `placeholder="${placeholder}"`).toEqual({ kind: "empty" });
    }

    const withModelFooter = ["› ", "  gpt-5.4 · main · 92% left"].join("\n");
    expect(parseInputBox("codex", withModelFooter)).toEqual({ kind: "empty" });

    const borderedEmpty = boxed(["› Improve documentation in @filename"], ["  ? for shortcuts   90% context left"]);
    expect(parseInputBox("codex", borderedEmpty)).toEqual({ kind: "empty" });

    const ruledEmpty = [RULE, "› ", RULE, "  ? for shortcuts   90% context left"].join("\n");
    expect(parseInputBox("codex", ruledEmpty)).toEqual({ kind: "empty" });

    // Codex assistant reply ending with "Would you like to ...?" above an empty composer must stay empty.
    const replyWithQuestion = [
      "• I found 2 failing tests in server/prompt.test.ts.",
      "  Would you like to update the snapshots and re-run?",
      "",
      "› ",
      "",
      "  ? for shortcuts                                         87% context left",
    ].join("\n");
    expect(parseInputBox("codex", replyWithQuestion)).toEqual({ kind: "empty" });

    // Codex placeholder containing `@filename` must NOT trigger `hasAtTrigger` on path/version-like footer lines.
    const placeholderWithVersionFooter = [
      "› Improve documentation in @filename",
      "",
      "  v0.42.0",
      "  ? for shortcuts                                         87% context left",
    ].join("\n");
    expect(parseInputBox("codex", placeholderWithVersionFooter)).toEqual({ kind: "empty" });

    const framedPlaceholderWithVersionFooter = boxed(
      ["› Write tests for @filename"],
      ["  v0.42.0", "  ? for shortcuts   87% context left"],
    );
    expect(parseInputBox("codex", framedPlaceholderWithVersionFooter)).toEqual({ kind: "empty" });

    // Real Codex 0.174.0 ANSI `-e` screen with an arbitrary per-session random placeholder in SGR 2 dim -> empty.
    const codexRandomDimPlaceholder = [
      `\x1b[38;2;128;128;128m${RULE}`,
      `\x1b[1m\x1b[39m›\x1b[0m \x1b[2mReview my uncommitted git diff for race conditions\x1b[0m`,
      `\x1b[38;2;128;128;128m${RULE}`,
      `\x1b[39m  \x1b[38;2;246;226;183mGPT-6.2-Sol default\x1b[39m · /tmp/pmx-workspace`,
    ].join("\n");
    expect(parseInputBox("codex", codexRandomDimPlaceholder)).toEqual({ kind: "empty" });

    // Same arbitrary random placeholder WITHOUT ANSI -> returns `unknown` (never locks user out as a false draft).
    const codexRandomUnstyled = [
      RULE,
      "› Review my uncommitted git diff for race conditions",
      RULE,
      "  GPT-6.2-Sol default · /tmp/pmx-workspace",
    ].join("\n");
    expect(parseInputBox("codex", codexRandomUnstyled)).toEqual({
      kind: "unknown",
      boxRecognised: true,
    });

    // Unbordered Codex composer inheriting dim/gray from the preceding line without reset.
    const codexInheritedDim = [
      "\x1b[2m• Waiting for your next prompt",
      "› Ask Codex anything you want",
      "\x1b[0m  ? for shortcuts · 90% context left",
    ].join("\n");
    expect(parseInputBox("codex", codexInheritedDim)).toEqual({ kind: "empty" });
  });

  it("extracts drafts (including drafts mentioning codex/gpt/o3 and wrapped multi-line drafts)", () => {
    const draftMentioningModel = [
      "\x1b[1m\x1b[39m›\x1b[0m Ask codex to compare gpt-5.4 and o3 on this benchmark",
      "",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", draftMentioningModel)).toEqual({
      kind: "draft",
      text: "Ask codex to compare gpt-5.4 and o3 on this benchmark",
    });

    const multilineUnbordered = [
      "› Please refactor the websocket reconnect backoff",
      "  so it resets cleanly after a healthy heartbeat.",
      "",
      "  gpt-5.4 · high · 82% left",
    ].join("\n");
    expect(parseInputBox("codex", multilineUnbordered)).toEqual({
      kind: "draft",
      text: "Please refactor the websocket reconnect backoff\nso it resets cleanly after a healthy heartbeat.",
    });

    // Multi-paragraph Codex draft preserves paragraphs across blank lines.
    const multiParagraph = [
      "› Para 1 introduces the change.",
      "",
      "  Para 2 explains the rollout plan.",
      "",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", multiParagraph)).toEqual({
      kind: "draft",
      text: "Para 1 introduces the change.\nPara 2 explains the rollout plan.",
    });

    // Indented or wrapped continuation line starting with `!` must NOT trigger bash_mode.
    const continuationBangIndented = [
      "› Check why this guard fails:",
      "  !isValid(x)",
      "",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", continuationBangIndented)).toEqual({
      kind: "draft",
      text: "Check why this guard fails:\n!isValid(x)",
    });

    const continuationBangFlush = [
      "› Check why this guard fails:",
      "!isValid(x)",
      "",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", continuationBangFlush)).toEqual({
      kind: "draft",
      text: "Check why this guard fails:\n!isValid(x)",
    });

    // Plain multi-line pasted filenames without `@`/`/` trigger, cursor, or popup hint stay a draft.
    const plainFilenamesDraft = [
      "› Compare:",
      "  src/foo.ts",
      "  src/bar.ts",
      "",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", plainFilenamesDraft)).toEqual({
      kind: "draft",
      text: "Compare:\nsrc/foo.ts\nsrc/bar.ts",
    });

    // Earlier user prompt in scrollback must not be confused with the empty live composer.
    const withScrollbackPrompt = [
      "› what does main.ts do?",
      "",
      "• main.ts starts the server on port 3000.",
      "",
      "› ",
      "",
      "  ? for shortcuts                                         95% context left",
    ].join("\n");
    expect(parseInputBox("codex", withScrollbackPrompt)).toEqual({ kind: "empty" });
  });

  it("detects Codex shell/bash mode in unbordered and bordered composers", () => {
    expect(
      parseInputBox(
        "codex",
        ["! git status", "  Run a local shell command · ? for shortcuts"].join("\n"),
      ),
    ).toEqual({ kind: "bash_mode", text: "git status" });

    expect(
      parseInputBox(
        "codex",
        ["! Run a local shell command", "  ? for shortcuts   90% context left"].join("\n"),
      ),
    ).toEqual({ kind: "bash_mode", text: "" });

    expect(
      parseInputBox(
        "codex",
        ["› ! ls -la", "  ? for shortcuts   90% context left"].join("\n"),
      ),
    ).toEqual({ kind: "bash_mode", text: "ls -la" });

    expect(
      parseInputBox("codex", boxed(["! npm test"], ["  ? for shortcuts"])),
    ).toEqual({ kind: "bash_mode", text: "npm test" });
  });

  it("reads the Codex 0.172 status line (`⚠ N warnings · f2 to view`, `Shell mode · …`) as a footer", () => {
    // Once text is typed, this line replaces `? for shortcuts`; before, the composer above it parsed as `unknown`
    // and the prompt fell back to the unverified `agent.prompt` path.
    const footer = (status: string) => ["", "  GPT-6.2-Sol default · /tmp/pmx-workspace", `${" ".repeat(60)}${status}`];
    expect(parseInputBox("codex", ["› fix the failing parser test", ...footer("⚠ 2 warnings · f2 to view")].join("\n"), { allowUnstyledSingleLineDraft: true })).toEqual({
      kind: "draft",
      text: "fix the failing parser test",
    });
    expect(parseInputBox("codex", ["! ls -la", ...footer("Shell mode · ⚠ 1 warning · f2 to view")].join("\n"))).toEqual({
      kind: "bash_mode",
      text: "ls -la",
    });
    expect(parseInputBox("codex", ["!", ...footer("Shell mode")].join("\n"))).toEqual({ kind: "bash_mode", text: "" });
    // Only the whole line counts: draft text that merely mentions warnings is not a footer.
    expect(
      parseInputBox("codex", ["› explain", "  why we see ⚠ 2 warnings · f2 to view here"].join("\n")),
    ).toEqual({ kind: "unknown" });
  });

  it("finds a Codex 0.172 popup one blank line above the unframed composer", () => {
    const footer = ["", "  GPT-6.2-Sol default · /tmp/pmx-workspace"];
    const popup = ["› /model  choose what model and reasoning effort to use", ""];
    const slash = [...popup, "› /mo", ...footer].join("\n");
    expect(parseInputBox("codex", slash)).toEqual({
      kind: "completion_menu",
      text: "/mo",
      menuKind: "slash",
      highlightedSlashCommands: ["/model"],
    });
    expect(verifyPastedInput("codex", slash, "/mo")).toEqual({ ok: false, reason: "completion_menu" });
    expect(verifyPastedInput("codex", [...popup, "› /model", ...footer].join("\n"), "/model")).toEqual({ ok: true });

    const mention = [
      "› src                        ./        Dir",
      "  app.ts                     src/      File",
      "",
      "  enter/tab insert · esc close · ↑/↓ select · ←/→ filter",
      "",
      "› look at @src",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", mention)).toEqual({ kind: "completion_menu", text: "look at @src", menuKind: "mention" });

    // An empty composer still needs a real multi-row popup: the previous user message above the gap is not one.
    const transcript = ["› /status", "", "• Here is the status.", "", "› Ask Codex to do anything", ...footer].join("\n");
    expect(parseInputBox("codex", transcript)).toEqual({ kind: "empty" });
    // Only ONE blank line is skipped.
    const twoBlank = ["› /model  choose what model", "", "", "› /model", ...footer].join("\n");
    expect(verifyPastedInput("codex", twoBlank, "/model")).toEqual({ ok: true });
  });

  it("ignores Codex startup Braille animation overlapping a known placeholder on non-ANSI screens while still rejecting real drafts (synthetic inline screens, not real captures, #246)", () => {
    const footer = [
      "  GPT-6.2-Sol default · /tmp/pmx-workspace",
      "  ← for agents · ? for shortcuts",
    ];

    // 1. Unbordered non-ANSI screen: Braille particles (U+2800-U+28FF) on placeholder line + lines beneath -> empty.
    const unborderedBrailleOverlay = [
      "› Ask Codex to do anything        ⢀⣤⣶⣿",
      "                                  ⠈⠙⠛⠿",
      "                                   ⠁⠂⠄",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", unborderedBrailleOverlay)).toEqual({ kind: "empty" });

    // 2. Unbordered non-ANSI screen: Braille particles only on the placeholder line -> empty.
    const unborderedSingleLineBraille = [
      "› Explain this codebase     ⣀⣤⣤⣤⣀⣀",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", unborderedSingleLineBraille)).toEqual({ kind: "empty" });

    // 3. Unbordered non-ANSI screen: plain placeholder line + Braille-only lines beneath -> empty.
    const unborderedBelowOnlyBraille = [
      "› Ask Codex to do anything",
      "                              ⠈⠙⠛⠿⠿⠿⠿⠛⠉",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", unborderedBelowOnlyBraille)).toEqual({ kind: "empty" });

    // 4. Ruled/framed non-ANSI screen (`───`): Braille on placeholder line + Braille-only line inside rules -> empty.
    const ruledBrailleOverlay = [
      RULE,
      "› Ask Codex to do anything        ⢀⣤⣶⣿",
      "                                  ⠈⠙⠛⠿",
      RULE,
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", ruledBrailleOverlay)).toEqual({ kind: "empty" });

    // 5. FAIL-CLOSED: Real multi-line user draft consisting of Braille characters -> MUST reject as draft.
    const pureBrailleUserDraft = [
      "› ⠁⠂⠄",
      "  ⠈⠐⠠",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", pureBrailleUserDraft)).toEqual({
      kind: "draft",
      text: "⠁⠂⠄\n⠈⠐⠠",
    });

    // 6. FAIL-CLOSED: Real user draft mixed with Braille animation characters -> MUST reject as draft.
    const realDraftMixedWithBraille = [
      "› fix the parser bug        ⢀⣤⣶⣿",
      "                            ⠈⠙⠛⠿",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", realDraftMixedWithBraille)).toEqual({
      kind: "draft",
      text: "fix the parser bug        ⢀⣤⣶⣿\n⠈⠙⠛⠿",
    });

    // 7. FAIL-CLOSED: Known placeholder + Braille on line 1, BUT real draft text on line 2 -> MUST reject as draft.
    const placeholderWithRealSecondLine = [
      "› Ask Codex to do anything        ⢀⣤⣶⣿",
      "  actually do this task",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", placeholderWithRealSecondLine)).toEqual({
      kind: "draft",
      text: "Ask Codex to do anything        ⢀⣤⣶⣿\nactually do this task",
    });

    // 8. FAIL-CLOSED: Ruled box with placeholder + Braille on line 1, real text mixed with Braille on line 2 -> draft.
    const ruledPlaceholderWithMixedSecondLine = [
      RULE,
      "› Ask Codex to do anything        ⢀⣤⣶⣿",
      "  ⢀⣤ real draft line ⠿",
      RULE,
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", ruledPlaceholderWithMixedSecondLine)).toEqual({
      kind: "draft",
      text: "Ask Codex to do anything        ⢀⣤⣶⣿\n⢀⣤ real draft line ⠿",
    });

    // 9. FAIL-CLOSED: Placeholder prefix + extra real text + Braille -> MUST NOT match placeholder -> draft.
    const extendedPlaceholderWithBraille = [
      "› Ask Codex to do anything now    ⢀⣤⣶⣿",
      "                                  ⠈⠙⠛⠿",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", extendedPlaceholderWithBraille)).toEqual({
      kind: "draft",
      text: "Ask Codex to do anything now    ⢀⣤⣶⣿\n⠈⠙⠛⠿",
    });

    // 10. FAIL-CLOSED: ANSI-styled real single-line Braille draft -> MUST reject as draft.
    const ansiBrailleDraft = [
      "\x1b[1m›\x1b[0m ⠁⠂⠄",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", ansiBrailleDraft)).toEqual({
      kind: "draft",
      text: "⠁⠂⠄",
    });

    // 11. Open completion menu above a Braille-overlaid placeholder is STILL caught as completion_menu.
    const popupAboveBraille = [
      "› /model          choose what model",
      "  /status         show current session configuration",
      "",
      "› Ask Codex to do anything        ⢀⣤⣶⣿",
      "                                  ⠈⠙⠛⠿",
      ...footer,
    ].join("\n");
    expect(parseInputBox("codex", popupAboveBraille)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/model"],
      text: "",
    });
  });

  it("detects Codex completion popups (above and below: slash commands, @ files, second › cursor, bordered)", () => {
    const slashIndented = [
      "› /mo",
      "  /model          choose what model and reasoning effort to use",
      "  /mention        attach a file to your prompt",
      "  /mcp            list configured MCP tools",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", slashIndented)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      text: "/mo",
    });

    // Second `›` cursor on first candidate row.
    const slashSecondCursorFirst = [
      "› /mo",
      "› /model          choose what model and reasoning effort to use",
      "  /mention        attach a file to your prompt",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", slashSecondCursorFirst)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/model"],
      text: "/mo",
    });

    // Second `›` cursor on second candidate row.
    const slashSecondCursorMiddle = [
      "› /m",
      "  /mcp            list configured MCP tools",
      "› /model          choose what model and reasoning effort to use",
      "  /mention        attach a file to your prompt",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", slashSecondCursorMiddle)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/model"],
      text: "/m",
    });

    // `@` file completion with second `›` cursor.
    const atFilePopup = [
      "› inspect @src/ser",
      "› src/server/index.ts",
      "  src/server/session.ts",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", atFilePopup)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "inspect @src/ser",
    });

    // Multi-line draft with `@` on line 2 followed by single matching file row.
    const multilineAtPopup = [
      "› Please check the auth flow",
      "  and inspect @package.json",
      "  package.json",
      "  ? for shortcuts                                         85% context left",
    ].join("\n");
    expect(parseInputBox("codex", multilineAtPopup)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "Please check the auth flow\nand inspect @package.json",
    });

    // Bordered Codex box with completion popup below.
    const borderedPopup = boxed(
      ["› check @src/"],
      ["  src/index.ts", "  src/app.ts", "  ? for shortcuts   90% context left"],
    );
    expect(parseInputBox("codex", borderedPopup)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "check @src/",
    });

    // Real Codex 0.174.0 `@foo` popup rendered ABOVE the top horizontal rule.
    const realCodexAtAbove = [
      "  official-docs.md           .codex-home/skills/.system/openai-docs/references/     File",
      "  model-selection.md         .codex-home/skills/.system/openai-docs/references/     File",
      "  enter/tab insert · esc close · ↑/↓ select · ←/→ filter",
      RULE,
      "› check @foo",
      RULE,
      "  GPT-6.2-Sol default · /tmp/pmx-workspace",
    ].join("\n");
    expect(parseInputBox("codex", realCodexAtAbove)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "check @foo",
    });

    // Real Codex 0.174.0 `/status` popup rendered ABOVE the top horizontal rule.
    const realCodexStatusAbove = [
      "› /status      show current session configuration and token usage",
      "  /statusline  configure which items appear in the status line",
      RULE,
      "› /status",
      RULE,
      "  GPT-6.2-Sol default · /tmp/pmx-workspace",
    ].join("\n");
    expect(parseInputBox("codex", realCodexStatusAbove)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/status"],
      text: "/status",
    });
  });

  it("returns unknown for Codex approval dialogs, spinners, and unanchored screens", () => {
    const approval = [
      "Would you like to run the following command?",
      "  rm -rf dist",
      "› 1. Yes, proceed (y)",
      "  2. Yes, and don't ask again for commands that start with `rm` (p)",
      "  3. No, and tell Codex what to do differently (esc)",
      "Press enter to confirm or esc to cancel",
    ].join("\n");
    expect(parseInputBox("codex", approval)).toEqual({ kind: "unknown" });

    expect(parseInputBox("codex", "⠋ Working…\nesc to interrupt")).toEqual({ kind: "unknown" });
    expect(parseInputBox("codex", "yue@host:~/repo$ ls\nREADME.md\nyue@host:~/repo$ ")).toEqual({ kind: "unknown" });
    expect(parseInputBox("codex", "› isolated quote without footer")).toEqual({ kind: "unknown" });
  });
});

// ---------------------------------------------------------------------------
// Antigravity (agy) screen parser
// ---------------------------------------------------------------------------

describe("parseInputBox (agy)", () => {
  it("recognizes empty boxed/ruled Antigravity input boxes, ANSI dim placeholders, and returns unknown for unstyled guesses", () => {
    expect(parseInputBox("agy", boxed(["> "], ["  ? for shortcuts · Gemini 2.5 Pro · Auto"]))).toEqual({
      kind: "empty",
    });
    expect(parseInputBox("agy", boxed(["> █"], ["  ? for shortcuts · Gemini 2.5 Pro · Auto"]))).toEqual({
      kind: "empty",
    });
    expect(parseInputBox("agy", boxed(["› "]))).toEqual({ kind: "empty" });

    // Any ANSI dim/gray placeholder -> empty without needing a hardcoded phrase list.
    expect(
      parseInputBox("agy", ansiBoxed(["> \x1b[2mAsk anything or type / for commands\x1b[0m"], ["  Auto · Gemini 2.5 Pro"])),
    ).toEqual({ kind: "empty" });

    // Without ANSI attributes, exact real observed agy 1.5.28 placeholders parse as empty.
    const observedAgyPlaceholders = [
      "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      "Plan mode: research & plan only (shift+tab to cycle)",
      "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
    ];
    for (const placeholder of observedAgyPlaceholders) {
      expect(
        parseInputBox("agy", claudeRuled([`> ${placeholder}`], ["? for shortcuts   auto · Gemini 4 Neon · high"])),
        placeholder,
      ).toEqual({ kind: "empty" });
      expect(
        parseInputBox("agy", boxed([`> ${placeholder}`], ["  ? for shortcuts · Gemini 4 Neon"])),
        placeholder,
      ).toEqual({ kind: "empty" });
    }

    // Without ANSI attributes, unrecognised single-line text (including partial/guessed strings) still fails closed as `unknown`.
    expect(parseInputBox("agy", boxed(["> Ask anything..."], ["  ? for shortcuts · Gemini 2.5 Pro · Auto"]))).toEqual({
      kind: "unknown",
      boxRecognised: true,
    });
    expect(
      parseInputBox("agy", boxed(["> Auto mode: edits & safe commands auto-approved"], ["  ? for shortcuts"])),
    ).toEqual({
      kind: "unknown",
      boxRecognised: true,
    });
  });

  it("extracts ANSI-styled single-line drafts, multi-line drafts, and shell mode inside Antigravity input box", () => {
    expect(
      parseInputBox("agy", ansiBoxed(["> explain reconnect backoff"], ["  Gemini 2.5 Pro · Auto"])),
    ).toEqual({ kind: "draft", text: "explain reconnect backoff" });

    expect(
      parseInputBox(
        "agy",
        boxed([
          "> explain how reconnect backoff works",
          "  and whether it resets after a healthy ping",
        ], ["  Gemini 2.5 Pro · Auto"]),
      ),
    ).toEqual({
      kind: "draft",
      text: "explain how reconnect backoff works\nand whether it resets after a healthy ping",
    });

    expect(parseInputBox("agy", boxed(["! git diff --stat"]))).toEqual({
      kind: "bash_mode",
      text: "git diff --stat",
    });
    expect(parseInputBox("agy", boxed(["! "]))).toEqual({
      kind: "bash_mode",
      text: "",
    });
  });

  it("detects completion popups both below and directly above the Antigravity input box", () => {
    const belowPopup = boxed(
      ["> inspect @plugin/server/"],
      [
        "> plugin/server/session.ts",
        "  plugin/server/binding.ts",
      ],
    );
    expect(parseInputBox("agy", belowPopup)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "inspect @plugin/server/",
    });

    const abovePlainPopup = boxed(
      ["> inspect @src/ser"],
      ["  Gemini 2.5 Pro · Auto"],
      [
        "  ❯ src/server/session.ts",
        "    src/server/binding.ts",
        "    src/server/discovery.ts",
      ],
    );
    expect(parseInputBox("agy", abovePlainPopup)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "inspect @src/ser",
    });

    const aboveBoxedSlashPopup = [
      boxed([
        "> /compact    Compact conversation history",
        "  /clear      Clear conversation",
      ]),
      boxed(["> /co"], ["  Gemini 2.5 Pro · Auto"]),
    ].join("\n");
    expect(parseInputBox("agy", aboveBoxedSlashPopup)).toEqual({
      kind: "completion_menu",
      menuKind: "slash",
      highlightedSlashCommands: ["/compact"],
      text: "/co",
    });

    // ANSI dim placeholder text must never leak into completion_menu.text when a popup is open over an empty box.
    const popupOverPlaceholder = ansiBoxed(
      ["> \x1b[2mAsk anything...\x1b[0m"],
      ["> README.md", "  package.json", "  ↑/↓ to select · tab to autocomplete"],
    );
    expect(parseInputBox("agy", popupOverPlaceholder)).toEqual({
      kind: "completion_menu",
      menuKind: "mention",
      text: "",
    });

    // A hint row alone under an empty box (no candidate rows, no trigger) is not an open menu.
    const hintOnlyOverPlaceholder = ansiBoxed(
      ["> \x1b[2mAsk anything...\x1b[0m"],
      ["  ↑/↓ to select · tab to autocomplete"],
    );
    expect(parseInputBox("agy", hintOnlyOverPlaceholder)).toEqual({ kind: "empty" });
  });

  it("does not misclassify normal assistant output or markdown blockquotes above an idle box", () => {
    const screen = ansiBoxed(
      ["> \x1b[2mAsk anything...\x1b[0m"],
      ["  Gemini 2.5 Pro · Auto"],
      [
        "  Here is the note from ARCHITECTURE.md:",
        "  > Always verify before sending Enter.",
      ],
    );
    expect(parseInputBox("agy", screen)).toEqual({ kind: "empty" });
  });

  it("returns unknown for Antigravity approval dialogs, spinners, and raw shells", () => {
    const approval = boxed(
      [
        "Requesting permission for: run_command",
        "> 1. Allow once",
        "  2. Always allow",
        "  3. Deny",
      ],
      ["  ↑/↓ navigate · Enter confirm · Esc skip"],
    );
    expect(parseInputBox("agy", approval)).toEqual({ kind: "unknown" });

    // Approval dialog where question sits above the boxed options.
    const splitApproval = boxed(
      [
        "> 1. Allow once",
        "  2. Always allow",
        "  3. Deny",
      ],
      ["  ↑/↓ navigate · Enter confirm · Esc skip"],
      ["Requesting permission for: run_command"],
    );
    expect(parseInputBox("agy", splitApproval)).toEqual({ kind: "unknown" });

    expect(parseInputBox("agy", "⠋ Thinking…")).toEqual({ kind: "unknown" });
    expect(parseInputBox("agy", "$ echo hello\nhello\n$ ")).toEqual({ kind: "unknown" });
  });
  it("runs parseInputBox against all checked-in real TUI fixtures in test/fixtures/tui", () => {
    const readFixture = (rel: string) => fs.readFileSync(path.join(FIXTURES_DIR, rel), "utf8");

    expect(parseInputBox("claude", readFixture("claude/idle.screen.txt"))).toEqual({ kind: "empty" });
    expect(parseInputBox("claude", readFixture("claude/trust-prompt.screen.txt"))).toEqual({ kind: "unknown" });

    expect(parseInputBox("codex", readFixture("codex/idle.screen.txt"))).toEqual({ kind: "empty" });
    expect(parseInputBox("codex", readFixture("codex/trust-prompt.screen.txt"))).toEqual({ kind: "unknown" });

    expect(parseInputBox("agy", readFixture("agy/trust-prompt.screen.txt"))).toEqual({ kind: "unknown" });
    expect(parseInputBox("agy", readFixture("agy/login-prompt.screen.txt"))).toEqual({ kind: "unknown" });
    expect(parseInputBox("agy", readFixture("agy/approval-command.screen.txt"))).toEqual({ kind: "unknown" });
  });

  it("returns unknown when an approval dialog sits below a prior ruled prompt across agy, claude, and codex without breaking agy completion popups", () => {
    const readFixture = (rel: string) => fs.readFileSync(path.join(FIXTURES_DIR, rel), "utf8");

    // Multi-turn Claude Code: a prior horizontal rule above `❯ <prompt>` creates a false ruled box
    // above the live Bash/Write approval dialog (including nav steps where `tab to amend` disappears).
    const claudeBash = readFixture("claude/approval-bash.screen.txt");
    const claudeBashMultiTurn = claudeBash.replace(
      "❯ Use the Bash tool",
      "────────────────────────────────────────────────────────────\n❯ Use the Bash tool",
    );
    expect(parseInputBox("claude", claudeBashMultiTurn)).toEqual({ kind: "unknown" });

    const claudeNavStep = readFixture("claude/approval-bash-nav-deny.01-after-down-1.screen.txt");
    const claudeNavMultiTurn = claudeNavStep.replace(
      "❯ bash",
      "────────────────────────────────────────────────────────────\n❯ bash",
    );
    expect(parseInputBox("claude", claudeNavMultiTurn)).toEqual({ kind: "unknown" });

    const claudeWrite = readFixture("claude/approval-write.screen.txt");
    const claudeWriteMultiTurn = claudeWrite.replace(
      "❯ ",
      "────────────────────────────────────────────────────────────\n❯ ",
    );
    expect(parseInputBox("claude", claudeWriteMultiTurn)).toEqual({ kind: "unknown" });

    // Codex: approval dialog below a prior ruled box, even if footer shares a line with normal footer tokens or is omitted.
    const codexBelowRuled = [
      "────────────────────────────────────────────────────────────",
      "› Run touch PASEO_TUI_FIXTURE.txt",
      "────────────────────────────────────────────────────────────",
      "Would you like to run the following command?",
      "  $ touch PASEO_TUI_FIXTURE.txt",
      "› 1. Yes, proceed (y)",
      "  2. Yes, and don't ask again for commands that start with `touch` (p)",
      "  3. No, and tell Codex what to do differently (esc)",
      "esc to cancel · read-only · ctrl+g to edit",
    ].join("\n");
    expect(parseInputBox("codex", codexBelowRuled)).toEqual({ kind: "unknown" });

    // Safety guard: real Antigravity completion popups that show `esc to cancel   auto · Gemini ...`
    // on the bottom status bar MUST still classify as `completion_menu`, never `unknown`.
    const agyCompletion = readFixture("agy/slash-cmd-args-ambiguous-ansi.screen.txt");
    expect(parseInputBox("agy", agyCompletion)).toMatchObject({
      kind: "completion_menu",
      menuKind: "slash",
      text: "/model gemini-4-carbon",
    });
  });
});

// ---------------------------------------------------------------------------
// Post-paste verification
// ---------------------------------------------------------------------------

describe("verifyPastedInput", () => {
  it("accepts exact and line-wrapped matches across harnesses", () => {
    const claudeWrapped = claudeRuled([
      "❯ Please review the auth middleware",
      "  and add tests for expired tokens",
    ]);
    expect(
      verifyPastedInput("claude", claudeWrapped, "Please review the auth middleware and add tests for expired tokens"),
    ).toEqual({ ok: true });

    const codexWrapped = [
      "› Fix the reconnect loop",
      "  in server/client.ts",
      "",
      "  ? for shortcuts   90% context left",
    ].join("\n");
    expect(
      verifyPastedInput("codex", codexWrapped, "Fix the reconnect loop\nin server/client.ts"),
    ).toEqual({ ok: true });

    const agyExact = boxed(["> /plan fix login bug"], ["  Gemini 2.5 Pro · Auto"]);
    expect(verifyPastedInput("agy", agyExact, "/plan fix login bug")).toEqual({ ok: true });

    // Soft-wrapped CJK sentences and long URLs (zero-width wrap at terminal column boundary).
    const cjkWrapped = claudeRuled([
      "❯ 请帮我检查一下身份验证中间件的",
      "  过期时间处理逻辑并补充回归测试",
    ]);
    expect(
      verifyPastedInput("claude", cjkWrapped, "请帮我检查一下身份验证中间件的过期时间处理逻辑并补充回归测试"),
    ).toEqual({ ok: true });

    const urlWrapped = claudeRuled([
      "❯ Check https://example.com/very/long/",
      "  path/to/resource/index.html please",
    ]);
    expect(
      verifyPastedInput("claude", urlWrapped, "Check https://example.com/very/long/path/to/resource/index.html please"),
    ).toEqual({ ok: true });

    // Must still reject missing/inserted intra-line spaces (only `\n` line breaks are flexible).
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ helloworld"]), "hello world"),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ hello world"]), "helloworld"),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Multi-paragraph Codex prompt matches original multi-paragraph text.
    const codexMultiPara = [
      "› Para 1",
      "",
      "  Para 2",
      "",
      "  ? for shortcuts   90% context left",
    ].join("\n");
    expect(verifyPastedInput("codex", codexMultiPara, "Para 1\n\nPara 2")).toEqual({ ok: true });

    // Bracketed-pasted tabs expand to spaces in the TUI input box and verify cleanly.
    expect(verifyPastedInput("claude", claudeRuled(["❯ col1    col2"]), "col1\tcol2")).toEqual({ ok: true });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ if (ok) {", "      return 1;", "  }"]),
        "if (ok) {\n\treturn 1;\n}",
      ),
    ).toEqual({ ok: true });
  });

  it("verifies Claude Code & Codex collapsed paste badge counts (matching & mismatching) and long (>20-line) prompts", () => {
    // Claude `+M lines` equals the number of additional lines beyond the first (`lineCount - 1`).
    const badgeTwoExtraLines = claudeRuled(["❯ [Pasted text #1 +2 lines]"]);
    expect(verifyPastedInput("claude", badgeTwoExtraLines, "line 1\nline 2\nline 3")).toEqual({ ok: true });
    expect(verifyPastedInput("claude", badgeTwoExtraLines, "line 1\r\nline 2\r\nline 3")).toEqual({ ok: true });
    expect(verifyPastedInput("claude", badgeTwoExtraLines, "line 1\rline 2\rline 3")).toEqual({ ok: true });
    expect(verifyPastedInput("claude", badgeTwoExtraLines, "single line text")).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // Mismatched Claude `+M lines` count must fail verification so Enter is withheld.
    const badgeTwelveExtraLines = claudeRuled(["❯ [Pasted text #1 +12 lines]"]);
    expect(verifyPastedInput("claude", badgeTwelveExtraLines, "line 1\nline 2\nline 3")).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(
      verifyPastedInput(
        "claude",
        badgeTwelveExtraLines,
        Array.from({ length: 13 }, (_, i) => `line ${i + 1}`).join("\n"),
      ),
    ).toEqual({ ok: true });

    const singleExtraLineBadge = claudeRuled(["❯ [Pasted text #2 +1 line]"]);
    expect(verifyPastedInput("claude", singleExtraLineBadge, "a\nb")).toEqual({ ok: true });
    expect(verifyPastedInput("claude", singleExtraLineBadge, "a\nb\nc")).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // Claude single-line long paste (>=200 chars, 0 newlines) emits `[Pasted text #1]` with no `+M lines`.
    const longSingleLineClaude = "a".repeat(250);
    const noExtraLinesBadge = claudeRuled(["❯ [Pasted text #1]"]);
    expect(verifyPastedInput("claude", noExtraLinesBadge, longSingleLineClaude)).toEqual({ ok: true });
    expect(verifyPastedInput("claude", noExtraLinesBadge, "a\nb")).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyPastedInput("claude", singleExtraLineBadge, longSingleLineClaude)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyPastedInput("claude", claudeRuled(["❯ [Pasted text #1 +0 lines]"]), longSingleLineClaude)).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // Codex collapses pastes into `[Pasted Content N chars]` using normalized LF Unicode char count.
    const longSingleLine = "x".repeat(1234);
    const codexCollapsed = (count: number) =>
      [
        RULE,
        `› [Pasted Content ${count} chars]`,
        RULE,
        "  GPT-6.2-Sol default · /tmp/pmx-workspace",
      ].join("\n");
    expect(verifyPastedInput("codex", codexCollapsed(1234), longSingleLine)).toEqual({ ok: true });
    expect(verifyPastedInput("codex", codexCollapsed(1233), longSingleLine)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyPastedInput("codex", codexCollapsed(1235), longSingleLine)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyPastedInput("codex", codexCollapsed(1234), "short text")).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // CRLF normalizes to LF when counting Codex chars (and astral-plane Unicode counts code points, matching Rust chars().count()).
    const crlfPrompt = `line 1\r\nline 2\r\n${"z".repeat(200)}`;
    expect(verifyPastedInput("codex", codexCollapsed(214), crlfPrompt)).toEqual({ ok: true });
    expect(verifyPastedInput("codex", codexCollapsed(216), crlfPrompt)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    const emojiPrompt = "🚀".repeat(250);
    expect(verifyPastedInput("codex", codexCollapsed(250), emojiPrompt)).toEqual({ ok: true });
    expect(verifyPastedInput("codex", codexCollapsed(500), emojiPrompt)).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // Tall prompt (>20 lines inside the input box) must still be recognised and verified.
    const thirtyLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const tallScreen = claudeRuled([`❯ ${thirtyLines[0]}`, ...thirtyLines.slice(1).map((l) => `  ${l}`)]);
    expect(verifyPastedInput("claude", tallScreen, thirtyLines.join("\n"))).toEqual({ ok: true });
  });

  it("allows bare slash commands (/cost, /status) ONLY when the highlighted slash row matches exactly (refusing prefixes like /clea -> /clear)", () => {
    const realClaudeCost = claudeRuled(
      ["❯\u00a0/cost"],
      ["  ⏸ manual mode on"],
      [
        "  ❯ /usage (cost)               Show session cost, plan usage, and activity stats",
        "    /context                    Show what fills the context",
      ],
    );
    expect(verifyPastedInput("claude", realClaudeCost, "/cost")).toEqual({ ok: true });

    const realCodexStatus = [
      "› /status      show current session configuration and token usage",
      "  /statusline  configure which items appear in the status line",
      RULE,
      "› /status",
      RULE,
      "  GPT-6.2-Sol default · /tmp/pmx-workspace",
    ].join("\n");
    expect(verifyPastedInput("codex", realCodexStatus, "/status")).toEqual({ ok: true });

    // Partial prefix `/clea` highlighting `/clear` MUST be refused so Enter never executes `/clear`!
    const prefixCleaHighlightingClear = claudeRuled(
      ["❯\u00a0/clea"],
      ["  ⏸ manual mode on"],
      [
        "  ❯ /clear                      Clear conversation history",
        "    /clean                      Clean temporary files",
      ],
    );
    expect(verifyPastedInput("claude", prefixCleaHighlightingClear, "/clea")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // No explicit cursor highlight on any slash row -> fail closed (ambiguous highlight).
    const noCursorSlashPopup = claudeRuled(
      ["❯\u00a0/clear"],
      ["  ⏸ manual mode on"],
      [
        "    /clear                      Clear conversation history",
        "    /compact                    Compact conversation",
      ],
    );
    expect(verifyPastedInput("claude", noCursorSlashPopup, "/clear")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Slash command with arguments while a slash popup is still open -> refuse (Enter may autocomplete instead of submit).
    const slashWithArgsStillOpen = claudeRuled(
      ["❯\u00a0/plan fix bug"],
      ["  ⏸ manual mode on"],
      [
        "  ❯ /plan                       Enter plan mode",
      ],
    );
    expect(verifyPastedInput("claude", slashWithArgsStillOpen, "/plan fix bug")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Must still refuse if a `@` mention popup is open or the box text does not match the slash command.
    const slashWithMentionPopup = claudeRuled(
      ["❯ /review @foo"],
      ["  ⏸ manual mode on"],
      ["    + foo.txt", "    + foo.test.ts"],
    );
    expect(verifyPastedInput("claude", slashWithMentionPopup, "/review @foo")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
  });

  it("reads a highlighted row's parenthetical as aliases only when it is a list of command names", () => {
    const highlighted = (box: string, row: string) =>
      claudeRuled([`❯ ${box}`], ["  ⏸ manual mode on"], [row, "    /context                    Show what fills the context"]);

    // Comma-separated alias list: every alias is accepted.
    const clearAliases = "  ❯ /clear (reset, new)          Clear conversation history";
    expect(verifyPastedInput("claude", highlighted("/new", clearAliases), "/new")).toEqual({ ok: true });
    expect(verifyPastedInput("claude", highlighted("/reset", clearAliases), "/reset")).toEqual({ ok: true });

    // A label such as `(current: opus)` is not an alias list: `/opus` must not execute `/model`.
    const modelLabel = "  ❯ /model (current: opus)       Set the AI model";
    expect(verifyPastedInput("claude", highlighted("/opus", modelLabel), "/opus")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    expect(verifyPastedInput("claude", highlighted("/model", modelLabel), "/model")).toEqual({ ok: true });

    // Source tags like `(project)` and status labels like `(removed)` are labels too.
    const projectTag = "  ❯ /deploy (project)            Deploy the app";
    expect(verifyPastedInput("claude", highlighted("/project", projectTag), "/project")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    const removedTag = "  ❯ /agents (removed)            Manage subagents";
    expect(verifyPastedInput("claude", highlighted("/removed", removedTag), "/removed")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    expect(verifyPastedInput("claude", highlighted("/agents", removedTag), "/agents")).toEqual({ ok: true });
  });

  it("verifies real Antigravity slash fixtures identically after stripping ANSI (herdr-core plain-text parity)", () => {
    const loadPlainAgy = (scenario: string): string =>
      stripAnsi(fs.readFileSync(path.join(FIXTURES_DIR, "agy", `${scenario}.screen.txt`), "utf8"));

    expect(verifyPastedInput("agy", loadPlainAgy("slash-popup-ansi"), "/co")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    expect(verifyPastedInput("agy", loadPlainAgy("slash-bare-ansi"), "/compact")).toEqual({ ok: true });
    expect(verifyPastedInput("agy", loadPlainAgy("slash-cmd-args-ansi"), "/compact keep summary")).toEqual({
      ok: true,
    });
    expect(verifyPastedInput("agy", loadPlainAgy("slash-cmd-args-popup-ansi"), "/model gemini")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    expect(verifyPastedInput("agy", loadPlainAgy("slash-cmd-args-exact-ansi"), "/model gemini-4-neon-high")).toEqual({
      ok: true,
    });
    expect(verifyPastedInput("agy", loadPlainAgy("slash-cmd-args-ambiguous-ansi"), "/model gemini-4-carbon")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    expect(verifyPastedInput("agy", loadPlainAgy("slash-no-matches-ansi"), "/zzqnotacommand")).toEqual({
      ok: true,
    });
    expect(verifyPastedInput("agy", loadPlainAgy("slash-cmd-args-no-matches-ansi"), "/model zzqnotamodel")).toEqual({
      ok: true,
    });
  });

  it("allows Enter for `/cmd <arg>` ONLY when a uniquely highlighted candidate arg token matches verbatim", () => {
    // Single-column exact argument match (case-insensitive against candidate label) -> allowed.
    const singleColExact = claudeRuled(
      ["> /effort high"],
      ["> high", "  low", "  ↑/↓ Navigate · enter Select · tab Complete", "  auto · Gemini 4 Neon · high"],
    );
    expect(verifyPastedInput("agy", singleColExact, "/effort high")).toEqual({ ok: true });
    const singleColCaseInsensitive = claudeRuled(
      ["> /effort HIGH"],
      ["> high", "  low", "  ↑/↓ Navigate · enter Select · tab Complete", "  auto · Gemini 4 Neon · high"],
    );
    expect(verifyPastedInput("agy", singleColCaseInsensitive, "/effort HIGH")).toEqual({ ok: true });
    expect(verifyPastedInput("agy", singleColExact, "/effort hi")).toEqual({ ok: false, reason: "completion_menu" });

    // Two-column `arg   multi-word description` -> matches `arg`, never description words.
    const twoColDesc = claudeRuled(
      ["> /effort high"],
      [
        "> high   Deeper reasoning for complex problems",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "  auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", twoColDesc, "/effort high")).toEqual({ ok: true });

    // Two-column `arg   SingleWordLabel` -> matches `arg`, never a generic single-word status/label column.
    const twoColStatusWord = claudeRuled(
      ["> /model default"],
      ["> sonnet   Default", "  ↑/↓ Navigate · enter Select · tab Complete", "  auto · Gemini 4 Neon · high"],
    );
    expect(verifyPastedInput("agy", twoColStatusWord, "/model default")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    // Multi-word display label + plain alpha status word in col 2 (`Default`) MUST also fail closed.
    const multiWordLabelStatusCol = claudeRuled(
      ["> /model default"],
      [
        "> Gemini 4 Neon (High)  Default",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "  auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", multiWordLabelStatusCol, "/model default")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    expect(
      verifyPastedInput(
        "agy",
        claudeRuled(
          ["> /model sonnet"],
          ["> sonnet   Default", "  ↑/↓ Navigate · enter Select · tab Complete", "  auto · Gemini 4 Neon · high"],
        ),
        "/model sonnet",
      ),
    ).toEqual({ ok: true });

    // Truncated arg ID (`…` or `...`) -> fail closed.
    const truncatedArg = claudeRuled(
      ["> /model gemini-4-neon-hi…"],
      [
        "> Gemini 4 Neon (High)  gemini-4-neon-hi…",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "  auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", truncatedArg, "/model gemini-4-neon-hi…")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Multiple highlighted cursor rows -> ambiguous -> fail closed (including when a second cursor row contains `·`).
    const multiCursor = claudeRuled(
      ["> /model gemini-4-neon-high"],
      [
        "> Gemini 4 Neon (High)   gemini-4-neon-high",
        "> Gemini 4 Carbon (Low)  gemini-4-carbon-low",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "  auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", multiCursor, "/model gemini-4-neon-high")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
    const multiCursorWithMiddleDot = claudeRuled(
      ["> /model gemini-4-neon-high"],
      [
        "> Gemini 4 Neon (High)       gemini-4-neon-high",
        "> Gemini 4 Carbon · medium   gemini-4-carbon-medium",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "  auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", multiCursorWithMiddleDot, "/model gemini-4-neon-high")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Highlighted slash command row (`> /model   ...`) must NEVER match as an argument token.
    const cmdRowNotArg = claudeRuled(
      ["> /model foo"],
      ["> /model   foo", "  ↑/↓ Navigate · enter Select · tab Complete", "  auto · Gemini 4 Neon · high"],
    );
    expect(verifyPastedInput("agy", cmdRowNotArg, "/model foo")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Multi-word arguments with an open popup still refuse (`completion_menu`).
    const multiWordArg = claudeRuled(
      ["> /model gemini-4-neon-high extra"],
      [
        "> Gemini 4 Neon (High)  gemini-4-neon-high",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "  auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", multiWordArg, "/model gemini-4-neon-high extra")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
  });

  it("allows Enter only for zero-candidate `No matches` popups and keeps refusing any candidate or unrecognised body row", () => {
    // Empty `No matches` popup above the box (e.g. flipped/boxed) also has zero candidates to substitute.
    const aboveNoMatches = [
      boxed(["   No matches", "  ↑/↓ Navigate · enter Select · tab Complete"]),
      boxed(["> /zzqnotacommand"], ["  auto · Gemini 4 Neon · high"]),
    ].join("\n");
    expect(verifyPastedInput("agy", aboveNoMatches, "/zzqnotacommand")).toEqual({ ok: true });
    expect(verifyPastedInput("agy", aboveNoMatches, "/other")).toEqual({ ok: false, reason: "mismatch" });

    // A popup with a non-matching candidate row MUST stay `completion_menu`.
    const nonMatchingModelCandidate = claudeRuled(
      ["> /model gemini-4-carbon"],
      [
        "> Gemini 4 Carbon (Medium)  gemini-4-carbon-medium",
        "",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "esc to cancel   auto · Gemini 4 Carbon · low",
      ],
    );
    expect(verifyPastedInput("agy", nonMatchingModelCandidate, "/model gemini-4-carbon")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Cursor-less candidate rows (e.g. ANSI reverse-video highlight stripped on a plain-text backend) + hint MUST fail closed.
    const cursorlessCandidates = claudeRuled(
      ["> /model foo"],
      [
        "  Gemini 4 Neon (High)   gemini-4-neon-high",
        "  Gemini 4 Carbon (Low)  gemini-4-carbon-low",
        "",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "  auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", cursorlessCandidates, "/model foo")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Extra unrecognised body row alongside `No matches` + hint MUST still fail closed.
    const noMatchesPlusExtra = claudeRuled(
      ["> /zzqnotacommand"],
      [
        "   No matches",
        "  Unexpected candidate entry",
        "  ↑/↓ Navigate · enter Select · tab Complete",
        "esc to cancel   auto · Gemini 4 Neon · high",
      ],
    );
    expect(verifyPastedInput("agy", noMatchesPlusExtra, "/zzqnotacommand")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    // Sibling Claude: `No commands match "/zzqnotacommand"` has no hint row and verifies cleanly.
    const claudeNoMatch = claudeRuled(["❯\u00a0/zzqnotacommand"], ['  No commands match "/zzqnotacommand"']);
    expect(verifyPastedInput("claude", claudeNoMatch, "/zzqnotacommand")).toEqual({ ok: true });

    // Sibling Codex: `@` Mentions modal with `no matches` + `esc close` hint stays `completion_menu`.
    const codexEmptyMentions = [
      "  Mentions",
      "  Files, directories, plugins, skills and tasks",
      "",
      "   All Results   Filesystem Only   Plugins",
      "",
      "  zzqnotamatch",
      "",
      "  no matches",
      "",
      "  enter/tab insert · esc close · ↑/↓ select · ←/→ filter",
      "────────────────────────────────────────────────────────────────────────",
      "› look at @zzqnotamatch",
      "────────────────────────────────────────────────────────────────────────",
      "  GPT-6.3-Astra default · /tmp/pmx-workspace",
    ].join("\n");
    expect(verifyPastedInput("codex", codexEmptyMentions, "look at @zzqnotamatch")).toEqual({
      ok: false,
      reason: "completion_menu",
    });
  });

  it("supports allowLeadingAttachments strictly (only attachment chips / expected paths, never leftover drafts)", () => {
    const withImageChip = claudeRuled(["❯ [Image #1] describe this error"]);
    expect(verifyPastedInput("claude", withImageChip, "describe this error")).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(
      verifyPastedInput("claude", withImageChip, "describe this error", { allowLeadingAttachments: true }),
    ).toEqual({ ok: true });

    const withPathAttachment = [
      "› /tmp/paseo-img-1.png summarize this chart",
      "",
      "  ? for shortcuts   90% context left",
    ].join("\n");
    // Unlisted path fails unless present in expectedAttachmentPaths:
    expect(
      verifyPastedInput("codex", withPathAttachment, "summarize this chart", { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("codex", withPathAttachment, "summarize this chart", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/paseo-img-1.png"],
      }),
    ).toEqual({ ok: true });

    // CRITICAL (Point 2): leftover draft text before the pasted text MUST be rejected even with allowLeadingAttachments!
    const withLeftoverDraft = claudeRuled(["❯ leftover draft describe this error"]);
    expect(
      verifyPastedInput("claude", withLeftoverDraft, "describe this error", { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });

    const withImageAndLeftoverDraft = claudeRuled(["❯ [Image #1] rm -rf / describe this error"]);
    expect(
      verifyPastedInput("claude", withImageAndLeftoverDraft, "describe this error", { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });

    const withLeftoverDraftBeforeBadge = claudeRuled(["❯ leftover draft [Pasted text #1 +1 line]"]);
    expect(
      verifyPastedInput("claude", withLeftoverDraftBeforeBadge, "line 1\nline 2", { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });

    const withImageAndPastedBadge = claudeRuled(["❯ [Image #1] [Pasted text #1 +1 line]"]);
    expect(
      verifyPastedInput("claude", withImageAndPastedBadge, "line 1\nline 2", { allowLeadingAttachments: true }),
    ).toEqual({ ok: true });

    // Leading attachment chip + mismatched badge count must still fail verification.
    const withImageAndWrongClaudeBadge = claudeRuled(["❯ [Image #1] [Pasted text #1 +4 lines]"]);
    expect(
      verifyPastedInput("claude", withImageAndWrongClaudeBadge, "line 1\nline 2", { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Wrapped attachment chip on its own line above a matching paste badge.
    const withWrappedImageAndBadge = claudeRuled(["❯ [Image #1]", "  [Pasted text #1 +1 line]"]);
    expect(
      verifyPastedInput("claude", withWrappedImageAndBadge, "line 1\nline 2", { allowLeadingAttachments: true }),
    ).toEqual({ ok: true });

    // Codex leading attachment chip + matching vs mismatching char count badge.
    const codexLongText = "y".repeat(300);
    const codexImageBadgeOk = [RULE, "› [Image #1] [Pasted Content 300 chars]", RULE, "  ? for shortcuts"].join("\n");
    const codexImageBadgeWrong = [RULE, "› [Image #1] [Pasted Content 299 chars]", RULE, "  ? for shortcuts"].join("\n");
    expect(
      verifyPastedInput("codex", codexImageBadgeOk, codexLongText, { allowLeadingAttachments: true }),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput("codex", codexImageBadgeWrong, codexLongText, { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Soft-wrapped CJK text after leading attachment chip.
    const withImageAndWrappedCjk = claudeRuled([
      "❯ [Image #1] 请帮我检查一下身份验证中间件的",
      "  过期时间处理逻辑",
    ]);
    expect(
      verifyPastedInput("claude", withImageAndWrappedCjk, "请帮我检查一下身份验证中间件的过期时间处理逻辑", {
        allowLeadingAttachments: true,
      }),
    ).toEqual({ ok: true });

    const trailingGarbage = claudeRuled(["❯ [Image #1] describe this error extra"]);
    expect(
      verifyPastedInput("claude", trailingGarbage, "describe this error", { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });

    const partialWordSuffix = claudeRuled(["❯ foobar"]);
    expect(
      verifyPastedInput("claude", partialWordSuffix, "bar", { allowLeadingAttachments: true }),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("accepts terminal-wrapped expected attachment paths across Claude, Codex, and Agy (including spaces and multiple attachments)", () => {
    const threeLinePrompt = "line 1\nline 2\nline 3";

    // Claude paste badge preceded by a wrapped attachment path (#546 item 5).
    const claudeWrappedPathBadge = claudeRuled([
      "❯ /tmp/long-na",
      "  me.png [Pasted text #1 +2 lines]",
    ]);
    expect(
      verifyPastedInput("claude", claudeWrappedPathBadge, threeLinePrompt, {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    // 3-line wrapped path with paste badge on its own following line.
    const claudeThreeLinePathBadge = claudeRuled([
      "❯ /tmp/very-long-di",
      "  rectory/attach",
      "  ment.png",
      "  [Pasted text #1 +2 lines]",
    ]);
    expect(
      verifyPastedInput("claude", claudeThreeLinePathBadge, threeLinePrompt, {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/very-long-directory/attachment.png"],
      }),
    ).toEqual({ ok: true });

    // Codex paste badge preceded by a wrapped attachment path.
    const codexLongText = "z".repeat(260);
    const codexWrappedPathBadge = [
      RULE,
      "› /tmp/long-na",
      "  me.png [Pasted Content 260 chars]",
      RULE,
      "  ? for shortcuts",
    ].join("\n");
    expect(
      verifyPastedInput("codex", codexWrappedPathBadge, codexLongText, {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    // Normal (non-badge) follow-up text after a wrapped path across Claude, Codex, and Agy.
    const claudeWrappedInline = claudeRuled([
      "❯ /tmp/long-na",
      "  me.png describe this error",
    ]);
    expect(
      verifyPastedInput("claude", claudeWrappedInline, "describe this error", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    const claudeWrappedNextLine = claudeRuled([
      "❯ /tmp/long-na",
      "  me.png",
      "  describe this error",
    ]);
    expect(
      verifyPastedInput("claude", claudeWrappedNextLine, "describe this error", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    const codexWrappedInline = [
      "› /tmp/long-na",
      "  me.png summarize this chart",
      "",
      "  ? for shortcuts   90% context left",
    ].join("\n");
    expect(
      verifyPastedInput("codex", codexWrappedInline, "summarize this chart", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    const agyWrappedInline = claudeRuled(
      ["> /tmp/long-na", "  me.png explain this diagram"],
      ["  auto · Gemini 4 Neon · high"],
    );
    expect(
      verifyPastedInput("agy", agyWrappedInline, "explain this diagram", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    // Wrapped path + soft-wrapped CJK follow-up text.
    const wrappedPathAndCjk = claudeRuled([
      "❯ /tmp/long-na",
      "  me.png 请帮我检查一下身份验证中间件的",
      "  过期时间处理逻辑",
    ]);
    expect(
      verifyPastedInput("claude", wrappedPathAndCjk, "请帮我检查一下身份验证中间件的过期时间处理逻辑", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    // Paths containing real spaces: unwrapped, mid-word wrapped, space-wrapped, mixed, and quoted.
    const spacedPath = "/tmp/my screenshots/very-long-name.png";
    expect(
      verifyPastedInput("claude", claudeRuled([`❯ ${spacedPath} check this`]), "check this", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: [spacedPath],
      }),
    ).toEqual({ ok: true });

    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/my screenshots/very-long-na", "  me.png check this"]),
        "check this",
        {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: [spacedPath],
        },
      ),
    ).toEqual({ ok: true });

    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/my", "  screenshots/very-long-name.png check this"]),
        "check this",
        {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: [spacedPath],
        },
      ),
    ).toEqual({ ok: true });

    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/my", "  screenshots/very-long-na", "  me.png [Pasted text #1 +2 lines]"]),
        threeLinePrompt,
        {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: [spacedPath],
        },
      ),
    ).toEqual({ ok: true });

    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ '/tmp/my", "  screenshots/very-long-na", "  me.png' check this"]),
        "check this",
        {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: [spacedPath],
        },
      ),
    ).toEqual({ ok: true });

    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(['❯ "/tmp/my', '  screenshots/very-long-na', '  me.png" check this']),
        "check this",
        {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: [spacedPath],
        },
      ),
    ).toEqual({ ok: true });

    // Multiple wrapped paths sharing a continuation line, and mixed with image chips.
    const multiWrappedPaths = claudeRuled([
      "❯ /tmp/very-long-fi",
      "  rst.png /tmp/very-long-se",
      "  cond.png compare these",
    ]);
    expect(
      verifyPastedInput("claude", multiWrappedPaths, "compare these", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/very-long-first.png", "/tmp/very-long-second.png"],
      }),
    ).toEqual({ ok: true });

    const mixedChipsAndWrappedPath = claudeRuled([
      "❯ [Image",
      "  #1] /tmp/long-na",
      "  me.png[Image #2] compare these",
    ]);
    expect(
      verifyPastedInput("claude", mixedChipsAndWrappedPath, "compare these", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/long-name.png"],
      }),
    ).toEqual({ ok: true });

    // Path with two consecutive real spaces matches exact input (and wrapped mid-word).
    const doubleSpacedPath = "/tmp/my  dir/long-name.png";
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/my  dir/long-na", "  me.png check this"]),
        "check this",
        {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: [doubleSpacedPath],
        },
      ),
    ).toEqual({ ok: true });
  });

  it("refuses drafts, partials, lookalikes, and invalid whitespace around wrapped attachment paths", () => {
    const threeLinePrompt = "line 1\nline 2\nline 3";
    const expected = ["/tmp/long-name.png"];
    const spacedExpected = ["/tmp/my screenshots/long-name.png"];
    const opts = { allowLeadingAttachments: true, expectedAttachmentPaths: expected };
    const spacedOpts = { allowLeadingAttachments: true, expectedAttachmentPaths: spacedExpected };

    // Draft prefix (same line and separate line).
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ draft /tmp/long-na", "  me.png summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ draft", "  /tmp/long-na", "  me.png summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ draft /tmp/long-na", "  me.png [Pasted text #1 +2 lines]"]),
        threeLinePrompt,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Draft infix between wrapped path pieces or between two attachments.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  draft", "  me.png summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  draft me.png summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/a.png draft /tmp/long-na", "  me.png summarize"]),
        "summarize",
        { allowLeadingAttachments: true, expectedAttachmentPaths: ["/tmp/a.png", "/tmp/long-name.png"] },
      ),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Draft suffix after wrapped path before prompt or badge (including across a blank line), and after badge.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.png draft summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.png", "", "  draft", "  summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/long-na", "  me.png draft [Pasted text #1 +2 lines]"]),
        threeLinePrompt,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/long-na", "  me.png [Pasted text #1 +2 lines] draft"]),
        threeLinePrompt,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Partial paths must be refused.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.pn summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-", "  name.png"]), "name.png", opts),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Lookalike strings (extra chars, wrong extension, mismatched/unclosed quotes, unlisted path, wrong badge count).
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.png2 summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.png", "  2 summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.jpg summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ '/tmp/long-na", '  me.png" summarize']), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ '/tmp/long-na", "  me.png summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.png summarize"]), "summarize", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/other.png"],
      }),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/long-na", "  me.png [Pasted text #1 +5 lines]"]),
        threeLinePrompt,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Literal space on the same line is NOT a display wrap, and extra/missing spaces inside a path are refused.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na me.png summarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/long-na me.png [Pasted text #1 +2 lines]"]),
        threeLinePrompt,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/myscreenshots/long-name.png summarize"]), "summarize", spacedOpts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/my   screenshots/long-name.png summarize"]), "summarize", spacedOpts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ /tmp/my   screenshots/long-na", "  me.png [Pasted text #1 +2 lines]"]),
        threeLinePrompt,
        spacedOpts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Glued paths without separator and glued path + prompt without space.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/a.png/tmp/b.png summarize"]), "summarize", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/a.png", "/tmp/b.png"],
      }),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/long-na", "  me.pngsummarize"]), "summarize", opts),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("refuses colon-chip drafts before, between, and after attachments (single-line, wrapped, and before paste badges) (#565)", () => {
    const opts = { allowLeadingAttachments: true, expectedAttachmentPaths: ["/tmp/a.png", "/tmp/b.png"] };
    const threeLinePrompt = "line 1\nline 2\nline 3";
    const codexLongText = "z".repeat(260);

    // Drafts shaped like colon chips or bare no-number/no-path chips alone before prompt.
    const draftTokens = [
      "[Image: do bad things]",
      "[image: do bad things]",
      "[Attached image: do bad things]",
      "[Image: ]",
      "[Image:]",
      "[Image]",
      "[image]",
      "[Attached image]",
      "<image>",
    ];
    for (const token of draftTokens) {
      expect(
        verifyPastedInput("claude", claudeRuled([`❯ ${token} summarize`]), "summarize", opts),
        `claude alone: ${token}`,
      ).toEqual({ ok: false, reason: "mismatch" });
      expect(
        verifyPastedInput(
          "codex",
          [`› ${token} summarize`, "", "  ? for shortcuts   90% context left"].join("\n"),
          "summarize",
          opts,
        ),
        `codex alone: ${token}`,
      ).toEqual({ ok: false, reason: "mismatch" });
      expect(
        verifyPastedInput(
          "agy",
          claudeRuled([`> ${token} summarize`], ["  auto · Gemini 4 Neon · high"]),
          "summarize",
          opts,
        ),
        `agy alone: ${token}`,
      ).toEqual({ ok: false, reason: "mismatch" });
    }

    // Wrapped colon-chip drafts before, between, and after valid attachments.
    const rejectedScreens: Array<[string, string[]]> = [
      // Alone, wrapped.
      ["wrapped colon draft alone", ["❯ [Image: do bad", "  things] summarize"]],
      ["wrapped attached-image draft alone", ["❯ [Attached", "  image: do bad", "  things] summarize"]],
      // Before valid attachments (single-line and wrapped).
      ["before numbered chip", ["❯ [Image: do bad things] [Image #1] summarize"]],
      ["before valid colon chip", ["❯ [Image: do bad things] [Image: /tmp/a.png] summarize"]],
      ["before bare expected path", ["❯ [Image: do bad things] /tmp/a.png summarize"]],
      ["wrapped before numbered chip", ["❯ [Image: do bad", "  things] [Image #1] summarize"]],
      ["wrapped before colon chip", ["❯ [image: do bad", "  things] [Image: /tmp/a.png] summarize"]],
      // Between valid attachments (single-line and wrapped).
      ["between numbered chips", ["❯ [Image #1] [Image: do bad things] [Image #2] summarize"]],
      ["between valid colon chips", ["❯ [Image: /tmp/a.png] [Image: do bad things] [Image: /tmp/b.png] summarize"]],
      ["between bare paths", ["❯ /tmp/a.png [Attached image: do bad things] /tmp/b.png summarize"]],
      ["wrapped between numbered chips", ["❯ [Image #1] [Image: do bad", "  things] [Image #2] summarize"]],
      ["wrapped between colon chips", ["❯ [Image: /tmp/a.png]", "  [Image: do bad", "  things]", "  [Image: /tmp/b.png] summarize"]],
      ["plain draft between valid colon chips", ["❯ [Image: /tmp/a.png] draft [Image: /tmp/b.png] summarize"]],
      // After valid attachments before prompt (single-line and wrapped).
      ["after numbered chip", ["❯ [Image #1] [Image: do bad things] summarize"]],
      ["after valid colon chip", ["❯ [Image: /tmp/a.png] [Image: do bad things] summarize"]],
      ["after bare expected path", ["❯ /tmp/a.png [Image: do bad things] summarize"]],
      ["wrapped after numbered chip", ["❯ [Image #1] [Image: do bad", "  things] summarize"]],
      ["wrapped after colon chip", ["❯ [Image: /tmp/a.png] [Attached image: do bad", "  things] summarize"]],
      // Glued draft chip.
      ["glued after colon chip", ["❯ [Image: /tmp/a.png][Image: do bad things] summarize"]],
      ["glued after bare path", ["❯ /tmp/a.png[Image: do bad things] summarize"]],
      // After prompt text.
      ["after prompt with numbered chip", ["❯ [Image #1] summarize [Image: do bad things]"]],
      ["after prompt with colon chip", ["❯ [Image: /tmp/a.png] summarize [Image: do bad things]"]],
    ];
    for (const [label, lines] of rejectedScreens) {
      expect(verifyPastedInput("claude", claudeRuled(lines), "summarize", opts), label).toEqual({
        ok: false,
        reason: "mismatch",
      });
    }

    // Before collapsed paste badges (Claude and Codex, single-line and wrapped).
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: do bad things] [Pasted text #1 +2 lines]"]), threeLinePrompt, opts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "claude",
        claudeRuled(["❯ [Image: do bad", "  things] [Pasted text #1 +2 lines]"]),
        threeLinePrompt,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "codex",
        [RULE, "› [Image: do bad things] [Pasted Content 260 chars]", RULE, "  ? for shortcuts"].join("\n"),
        codexLongText,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "codex",
        [RULE, "› [Image: do bad", "  things] [Pasted Content 260 chars]", RULE, "  ? for shortcuts"].join("\n"),
        codexLongText,
        opts,
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("accepts valid numbered chips and exact expected-path colon chips including wrapped forms (#565)", () => {
    const threeLinePrompt = "line 1\nline 2\nline 3";
    const codexLongText = "z".repeat(260);

    // Numbered chips stay accepted even when expectedAttachmentPaths is omitted, empty, or blank.
    const numberedVariants = [
      ["❯ [Image #1] summarize"],
      ["❯ [Image #2] summarize"],
      ["❯ [image #2] summarize"],
      ["❯ [Image 1] summarize"],
      ["❯ [Attached image #1] summarize"],
      ["❯ <image 1> summarize"],
      ["❯ [Image", "  #1] summarize"],
      ["❯ [Im", "  age #1] summarize"],
      ["❯ [Image #", "  1] summarize"],
      ["❯ [Image #1", "  ] summarize"],
      ["❯ <image", "  1> summarize"],
    ];
    for (const extraOpts of [{}, { expectedAttachmentPaths: [] }, { expectedAttachmentPaths: ["", "   "] }]) {
      for (const lines of numberedVariants) {
        expect(
          verifyPastedInput("claude", claudeRuled(lines), "summarize", {
            allowLeadingAttachments: true,
            ...extraOpts,
          }),
          lines.join("\\n"),
        ).toEqual({ ok: true });
      }
    }

    // Exact expected-path colon chips (single-line, multiple, glued, paste badges).
    const opts = { allowLeadingAttachments: true, expectedAttachmentPaths: ["/tmp/a.png", "/tmp/b.png"] };
    for (const prefix of ["Image", "image", "Attached image"]) {
      expect(
        verifyPastedInput("claude", claudeRuled([`❯ [${prefix}: /tmp/a.png] summarize`]), "summarize", opts),
        prefix,
      ).toEqual({ ok: true });
    }
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/a.png] [Image: /tmp/b.png] summarize"]), "summarize", opts),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/a.png][Image: /tmp/b.png] summarize"]), "summarize", opts),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image #1] [Image: /tmp/a.png] /tmp/b.png summarize"]), "summarize", opts),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ /tmp/a.png[Image: /tmp/b.png] summarize"]), "summarize", opts),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/a.png] [Pasted text #1 +2 lines]"]), threeLinePrompt, opts),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput(
        "codex",
        [RULE, "› [Image: /tmp/a.png] [Pasted Content 260 chars]", RULE, "  ? for shortcuts"].join("\n"),
        codexLongText,
        opts,
      ),
    ).toEqual({ ok: true });

    // Duplicate & prefix-overlapping expected paths and paths containing `]`.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/a.png.bak] [Image: /tmp/a.png] summarize"]), "summarize", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/a.png", "/tmp/a.png.bak", "/tmp/a.png"],
      }),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/shot[1].png] summarize"]), "summarize", {
        allowLeadingAttachments: true,
        expectedAttachmentPaths: ["/tmp/shot[1].png"],
      }),
    ).toEqual({ ok: true });

    // Wrapped splits inside colon chips: prefix, colon, path, spaces, 3+ lines, and right before `]`.
    const longPath = "/tmp/very-long-directory/attachment.png";
    const spacedPath = "/tmp/my screenshots/long-name.png";
    const wrappedValidCases: Array<[string, string[], string[]]> = [
      ["wrap inside [Image:", ["❯ [Im", "  age: /tmp/a.png] summarize"], ["/tmp/a.png"]],
      ["wrap inside [Attached image:", ["❯ [Attached", "  image: /tmp/a.png] summarize"], ["/tmp/a.png"]],
      ["wrap right before colon", ["❯ [Image", "  : /tmp/a.png] summarize"], ["/tmp/a.png"]],
      ["wrap right after colon", ["❯ [Image:", "  /tmp/a.png] summarize"], ["/tmp/a.png"]],
      ["wrap mid-path", ["❯ [Image: /tmp/long-na", "  me.png] summarize"], ["/tmp/long-name.png"]],
      ["wrap at space in path", ["❯ [Image: /tmp/my", "  screenshots/long-name.png] summarize"], [spacedPath]],
      ["exact spaced path", [`❯ [Image: ${spacedPath}] summarize`], [spacedPath]],
      ["wrap mid-word in spaced path", ["❯ [Image: /tmp/my screenshots/long-na", "  me.png] summarize"], [spacedPath]],
      [
        "3+ line wrap",
        ["❯ [Attached", "  image:", "  /tmp/very-long-di", "  rectory/attach", "  ment.png] summarize"],
        [longPath],
      ],
      ["wrap right before ]", ["❯ [Image: /tmp/a.png", "  ] summarize"], ["/tmp/a.png"]],
    ];
    for (const [label, lines, expectedPaths] of wrappedValidCases) {
      expect(
        verifyPastedInput("claude", claudeRuled(lines), "summarize", {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: expectedPaths,
        }),
        label,
      ).toEqual({ ok: true });
    }
  });

  it("refuses prefix/suffix/delimiter/spacing tricks and missing expectedAttachmentPaths on colon chips (#565)", () => {
    const opts = { allowLeadingAttachments: true, expectedAttachmentPaths: ["/tmp/a.png", "/tmp/long-name.png"] };
    const spacedOpts = { allowLeadingAttachments: true, expectedAttachmentPaths: ["/tmp/my screenshots/long-name.png"] };

    // Missing / empty / blank expectedAttachmentPaths refuses all colon chips.
    for (const extraOpts of [
      {},
      { expectedAttachmentPaths: undefined },
      { expectedAttachmentPaths: [] },
      { expectedAttachmentPaths: [""] },
      { expectedAttachmentPaths: ["   "] },
    ]) {
      for (const prefix of ["Image", "image", "Attached image"]) {
        expect(
          verifyPastedInput("claude", claudeRuled([`❯ [${prefix}: /tmp/a.png] summarize`]), "summarize", {
            allowLeadingAttachments: true,
            ...extraOpts,
          }),
        ).toEqual({ ok: false, reason: "mismatch" });
      }
    }

    // allowLeadingAttachments false/omitted refuses colon chips even when expectedAttachmentPaths matches.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/a.png] summarize"]), "summarize", {
        expectedAttachmentPaths: ["/tmp/a.png"],
      }),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/a.png] summarize"]), "summarize", {
        allowLeadingAttachments: false,
        expectedAttachmentPaths: ["/tmp/a.png"],
      }),
    ).toEqual({ ok: false, reason: "mismatch" });

    // Prefix/suffix/substring/basename/quoted/bracket/hybrid/case tricks.
    const trickScreens: Array<[string, string[]]> = [
      ["trailing text in chip", ["❯ [Image: /tmp/a.png extra] summarize"]],
      ["leading text in chip", ["❯ [Image: extra /tmp/a.png] summarize"]],
      ["extra char suffix", ["❯ [Image: /tmp/a.png2] summarize"]],
      ["partial path", ["❯ [Image: /tmp/a.pn] summarize"]],
      ["basename only", ["❯ [Image: a.png] summarize"]],
      ["single-quoted inside colon chip", ["❯ [Image: '/tmp/a.png'] summarize"]],
      ['double-quoted inside colon chip', ['❯ [Image: "/tmp/a.png"] summarize']],
      ["trailing space before ]", ["❯ [Image: /tmp/a.png ] summarize"]],
      ["space before colon", ["❯ [Image : /tmp/a.png] summarize"]],
      ["double outer brackets", ["❯ [[Image: /tmp/a.png]] summarize"]],
      ["extra closing bracket", ["❯ [Image: /tmp/a.png]] summarize"]],
      ["nested bracket text", ["❯ [Image: /tmp/a.png [extra]] summarize"]],
      ["unclosed bracket", ["❯ [Image: /tmp/a.png summarize"]],
      ["same-line space injection", ["❯ [Image: /tmp/long-na me.png] summarize"]],
      ["draft injected mid-wrap", ["❯ [Image: /tmp/long-na", "  draft", "  me.png] summarize"]],
      ["hybrid numbered + extra", ["❯ [Image #1 extra] summarize"]],
      ["hybrid numbered + colon", ["❯ [Image #1: bad] summarize"]],
      ["colon with #1", ["❯ [Image: #1] summarize"]],
      ["colon with bare digit", ["❯ [Image: 1] summarize"]],
      ["wrapped colon with bare digit", ["❯ [Image", "  : 1] summarize"]],
      ["space between # and digit", ["❯ [Image # 1] summarize"]],
      ["uppercase IMAGE colon valid path", ["❯ [IMAGE: /tmp/a.png] summarize"]],
      ["uppercase IMAGE colon bad", ["❯ [IMAGE: bad] summarize"]],
    ];
    for (const [label, lines] of trickScreens) {
      expect(verifyPastedInput("claude", claudeRuled(lines), "summarize", opts), label).toEqual({
        ok: false,
        reason: "mismatch",
      });
    }

    // Spacing tricks on paths containing real spaces.
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/myscreenshots/long-name.png] summarize"]), "summarize", spacedOpts),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput("claude", claudeRuled(["❯ [Image: /tmp/my   screenshots/long-name.png] summarize"]), "summarize", spacedOpts),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("returns accurate failure reasons for completion_menu, bash_mode, unrecognised, and mismatch", () => {
    const completionScreen = claudeRuled(
      ["❯ check @src/app"],
      ["❯ src/app.ts", "  src/app.test.ts"],
    );
    expect(verifyPastedInput("claude", completionScreen, "check @src/app")).toEqual({
      ok: false,
      reason: "completion_menu",
    });

    const bashScreen = claudeRuled(["! ls -la"], ["  ! for bash mode"]);
    expect(verifyPastedInput("claude", bashScreen, "! ls -la")).toEqual({
      ok: false,
      reason: "bash_mode",
    });

    expect(verifyPastedInput("claude", "⠋ Working…", "hello")).toEqual({
      ok: false,
      reason: "unrecognised",
    });

    const emptyScreen = claudeRuled(["❯ "]);
    expect(verifyPastedInput("claude", emptyScreen, "hello")).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyPastedInput("claude", emptyScreen, "   ")).toEqual({ ok: true });

    const concatenatedDraft = claudeRuled(["❯ old draft hello"]);
    expect(verifyPastedInput("claude", concatenatedDraft, "hello")).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });
});

// ---------------------------------------------------------------------------
// Lexical pre-check
// ---------------------------------------------------------------------------

describe("checkLexicalPromptHazard", () => {
  it("flags trailing @mentions across claude, codex, and agy", () => {
    for (const harness of ["claude", "codex", "agy"] as const) {
      expect(checkLexicalPromptHazard(harness, "check @src/index.ts")).toEqual({
        kind: "trailing_mention",
        token: "@src/index.ts",
      });
      expect(checkLexicalPromptHazard(harness, "@README.md")).toEqual({
        kind: "trailing_mention",
        token: "@README.md",
      });
      expect(checkLexicalPromptHazard(harness, "look at @")).toEqual({
        kind: "trailing_mention",
        token: "@",
      });
      expect(checkLexicalPromptHazard(harness, "open (@foo/bar")).toEqual({
        kind: "trailing_mention",
        token: "@foo/bar",
      });
      expect(checkLexicalPromptHazard(harness, "/review @src/app.ts   \n")).toEqual({
        kind: "trailing_mention",
        token: "@src/app.ts",
      });
      // Unicode paths and names open the mention menu too.
      expect(checkLexicalPromptHazard(harness, "看一下 @文档/设计.md")).toEqual({
        kind: "trailing_mention",
        token: "@文档/设计.md",
      });
      expect(checkLexicalPromptHazard(harness, "ping @café")).toEqual({
        kind: "trailing_mention",
        token: "@café",
      });
    }
  });

  it("allows email addresses, mid-prompt @mentions, closed delimiters, and /command prompts", () => {
    for (const harness of ["claude", "codex", "agy"] as const) {
      expect(checkLexicalPromptHazard(harness, "contact user@example.com")).toBeNull();
      expect(checkLexicalPromptHazard(harness, "联系 用户@例子.中国")).toBeNull();
      expect(checkLexicalPromptHazard(harness, "check @src/index.ts and fix tests")).toBeNull();
      expect(checkLexicalPromptHazard(harness, "see (@src/index.ts)")).toBeNull();
      expect(checkLexicalPromptHazard(harness, "/compact")).toBeNull();
      expect(checkLexicalPromptHazard(harness, "/plan fix the login bug")).toBeNull();
      expect(checkLexicalPromptHazard(harness, "fix it now!")).toBeNull();
      expect(checkLexicalPromptHazard(harness, "   ")).toBeNull();
    }
  });

  it("flags leading ! across claude, codex, and agy", () => {
    for (const harness of ["claude", "codex", "agy"] as const) {
      expect(checkLexicalPromptHazard(harness, "!ls -la")).toEqual({ kind: "leading_bang", token: "!" });
      expect(checkLexicalPromptHazard(harness, "  ! git status")).toEqual({ kind: "leading_bang", token: "!" });
      expect(checkLexicalPromptHazard(harness, "!")).toEqual({ kind: "leading_bang", token: "!" });
    }
  });

  it("flags non-whitespace C0 and DEL control characters while allowing CR, LF, and Tab", () => {
    for (const harness of ["claude", "codex", "agy"] as const) {
      expect(checkLexicalPromptHazard(harness, "hello\x00world")).toEqual({ kind: "control_char", codePoint: 0x00 });
      expect(checkLexicalPromptHazard(harness, "abort\x03now")).toEqual({ kind: "control_char", codePoint: 0x03 });
      expect(checkLexicalPromptHazard(harness, "back\x08space")).toEqual({ kind: "control_char", codePoint: 0x08 });
      // VT (\x0b) and FF (\x0c) trim to "" in JS String.prototype.trim(), so they must still be caught.
      expect(checkLexicalPromptHazard(harness, "\x0b")).toEqual({ kind: "control_char", codePoint: 0x0b });
      expect(checkLexicalPromptHazard(harness, "\x0c")).toEqual({ kind: "control_char", codePoint: 0x0c });
      expect(checkLexicalPromptHazard(harness, "esc\x1b[31mred")).toEqual({ kind: "control_char", codePoint: 0x1b });
      expect(checkLexicalPromptHazard(harness, "del\x7fchar")).toEqual({ kind: "control_char", codePoint: 0x7f });
      // Whitespace C0 characters (\t, \n, \r) are legitimate in prompts.
      expect(checkLexicalPromptHazard(harness, "col1\tcol2\r\nline 2")).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// Verbatim message formatters
// ---------------------------------------------------------------------------

describe("prompt guard message formatters", () => {
  it("formatDraftQuote collapses whitespace, trims, and truncates with trailing ellipsis", () => {
    expect(formatDraftQuote("  hello\n\t  world  ")).toBe("hello world");
    expect(formatDraftQuote("a".repeat(80))).toBe("a".repeat(80));
    expect(formatDraftQuote("a".repeat(81))).toBe(`${"a".repeat(79)}…`);
    expect(formatDraftQuote("abcdefghij", 5)).toBe("abcd…");
    expect(formatDraftQuote("abc", 1)).toBe("…");
    expect(formatDraftQuote("abc", 0)).toBe("");
  });

  it("formatPreSendRejection returns exact verbatim strings", () => {
    expect(formatPreSendRejection("Claude Code", { kind: "draft", text: "fix\n  auth" })).toBe(
      'Terminal input already has a draft ("fix auth"); clear or send it in the terminal before sending from Paseo.',
    );
    expect(formatPreSendRejection("Claude Code", { kind: "bash_mode", text: "git status" })).toBe(
      'Terminal input is in shell/bash mode ("git status"); exit shell mode or clear it in the terminal before sending from Paseo.',
    );
    expect(formatPreSendRejection("Claude Code", { kind: "bash_mode", text: "   " })).toBe(
      "Terminal input is in shell/bash mode; exit shell mode in the terminal before sending from Paseo.",
    );
    expect(formatPreSendRejection("Codex", { kind: "completion_menu", text: "check @src/" })).toBe(
      'Terminal input has an open completion menu ("check @src/"); dismiss or clear it in the terminal before sending from Paseo.',
    );
    expect(formatPreSendRejection("Codex", { kind: "completion_menu", text: "" })).toBe(
      "Terminal input has an open completion menu; dismiss it in the terminal before sending from Paseo.",
    );
  });

  it("formatLexicalRejection returns exact verbatim strings", () => {
    expect(
      formatLexicalRejection("Claude Code", { kind: "trailing_mention", token: "@src/index.ts" }),
    ).toBe(
      `Prompt ends with "@src/index.ts", which can open Claude Code's completion menu and swallow Enter; rephrase or send it directly in the terminal.`,
    );
    expect(
      formatLexicalRejection("Codex", { kind: "leading_bang", token: "!" }),
    ).toBe(
      'Prompt starts with "!", which switches Codex into bash/shell mode; rephrase or send it directly in the terminal.',
    );
    expect(
      formatLexicalRejection("Claude Code", { kind: "control_char", codePoint: 0x03 }),
    ).toBe(
      "Prompt contains a control character (0x03), which cannot be safely sent to Claude Code; remove it or send it directly in the terminal.",
    );
    expect(
      formatLexicalRejection("Antigravity", { kind: "control_char", codePoint: 0x1b }),
    ).toBe(
      "Prompt contains a control character (0x1B), which cannot be safely sent to Antigravity; remove it or send it directly in the terminal.",
    );
  });

  it("formatWrittenNotSubmitted returns exact verbatim strings for text, images-only, and images-and-text subjects", () => {
    expect(formatWrittenNotSubmitted("completion_menu")).toBe(
      "Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("bash_mode")).toBe(
      "Prompt text is sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("mismatch")).toBe(
      "Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unrecognised")).toBe(
      "Prompt text is sitting in the terminal input, unsent — Paseo could not verify the input box after pasting. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("screen_changed")).toBe(
      "Prompt text is sitting in the terminal input, unsent — the terminal screen changed before Enter could be sent. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("process_changed")).toBe(
      "Prompt text is sitting in the terminal input, unsent — the foreground process changed before Enter could be sent. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unavailable")).toBe(
      "Prompt text is sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unavailable", "  ")).toBe(
      "Prompt text is sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter. Submit or clear it in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unavailable", "socket closed")).toBe(
      "Prompt text is sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter: socket closed. Submit or clear it in the terminal.",
    );

    // Only images were pasted (failure occurred before writing follow-up prompt text).
    expect(formatWrittenNotSubmitted("completion_menu", undefined, "images")).toBe(
      "Attached images are sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("bash_mode", undefined, "images")).toBe(
      "Attached images are sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("screen_changed", undefined, "images")).toBe(
      "Attached images are sitting in the terminal input, unsent — the terminal screen changed before the follow-up prompt could be sent. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("process_changed", undefined, "images")).toBe(
      "Attached images are sitting in the terminal input, unsent — the foreground process changed before the follow-up prompt could be sent. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unavailable", undefined, "images")).toBe(
      "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unavailable", "delivery aborted.", "images")).toBe(
      "Attached images are sitting in the terminal input, unsent — the follow-up prompt could not be sent: delivery aborted. Submit or clear them in the terminal.",
    );

    // Both images and follow-up prompt text were pasted (failure occurred after follow-up text was written).
    expect(formatWrittenNotSubmitted("completion_menu", undefined, "images_and_text")).toBe(
      "Attached images and prompt text are sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("bash_mode", undefined, "images_and_text")).toBe(
      "Attached images and prompt text are sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("mismatch", undefined, "images_and_text")).toBe(
      "Attached images and prompt text are sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unrecognised", undefined, "images_and_text")).toBe(
      "Attached images and prompt text are sitting in the terminal input, unsent — Paseo could not verify the input box after pasting. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("screen_changed", undefined, "images_and_text")).toBe(
      "Attached images and prompt text are sitting in the terminal input, unsent — the terminal screen changed before Enter could be sent. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("process_changed", undefined, "images_and_text")).toBe(
      "Attached images and prompt text are sitting in the terminal input, unsent — the foreground process changed before Enter could be sent. Submit or clear them in the terminal.",
    );
    expect(formatWrittenNotSubmitted("unavailable", "delivery aborted", "images_and_text")).toBe(
      "Attached images and prompt text are sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter: delivery aborted. Submit or clear them in the terminal.",
    );
  });
});

// The columns tmux 3.6 gives them, which the wrap of a scrolled draft is compared with.
describe("stringDisplayWidth", () => {
  it.each([
    ["✅", 2], ["❌", 2], ["⭐", 2], ["⏳", 2], ["⚡", 2], ["🚀", 2], ["⚠️", 2], ["❤️", 2], ["👩‍💻", 2], ["界", 2],
    ["✔", 1], ["⚠", 1], ["🌡", 1], ["🛠", 1], ["🗑", 1], ["🖥", 1], ["a", 1], ["é", 1],
  ])("%s takes %i", (text, width) => {
    expect(stringDisplayWidth(text)).toBe(width);
  });
});

describe("scrolled composer parsing & strict tail verification (#583)", () => {
  const RULE80 = "─".repeat(80);
  const RULE120 = "─".repeat(120);
  const topOverflow = (n: number, width = 80) => {
    const prefix = `─── ↑ ${n} more `;
    return `${prefix}${"─".repeat(Math.max(4, width - prefix.length))}`;
  };
  const bottomOverflow = (n: number, width = 80) => {
    const prefix = `─── ↓ ${n} more `;
    return `${prefix}${"─".repeat(Math.max(4, width - prefix.length))}`;
  };
  const claudeScrolled = (
    topRule: string,
    bodyLines: readonly string[],
    bottomRule = RULE80,
    below: readonly string[] = ["  ⏸ manual mode on"],
    above: readonly string[] = ["Claude Code v2.1", ""],
  ) => [...above, topRule, ...bodyLines, bottomRule, ...below].join("\n");

  const ASCII_700 = `${Array.from(
    { length: 14 },
    (_, i) => `seg${String(i + 1).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789_abcd`,
  ).join(" ")} _END700`;
  const ASCII_700_VISIBLE = [
    "  seg08_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg09_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg10_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg11_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg12_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg13_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
    "  seg14_abcdefghijklmnopqrstuvwxyz_0123456789_abcd _END700",
  ];

  it("parses Claude scrolled states (bottom-, top-, mid-scrolled, bash mode, completion menu) and keeps approval dialogs unknown", () => {
    // Bottom-scrolled (`↑ N more` top, solid bottom) -> draft with scrolled metadata
    const bottomScrolled = claudeScrolled(topOverflow(7), ASCII_700_VISIBLE);
    expect(parseInputBox("claude", bottomScrolled)).toEqual({
      kind: "draft",
      text: ASCII_700_VISIBLE.map((l) => l.trim()).join("\n"),
      scrolled: { topScrolled: true, topHiddenLines: 7, bottomScrolled: false, ruleWidth: 80 },
    });

    // Top-scrolled (solid top with `❯`, `↓ M more` bottom) -> draft with bottomScrolled
    const topScrolled = claudeScrolled(
      RULE80,
      [
        "❯\u00a0seg01_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
        "  seg02_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
        "  seg03_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
        "  seg04_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
        "  seg05_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
        "  seg06_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
        "  seg07_abcdefghijklmnopqrstuvwxyz_0123456789_abcd",
      ],
      bottomOverflow(7),
    );
    expect(parseInputBox("claude", topScrolled)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: false, bottomScrolled: true, bottomHiddenLines: 7, ruleWidth: 80 },
    });

    // Mid-scrolled (`↑ M more` top and `↓ N more` bottom)
    const midScrolled = claudeScrolled(topOverflow(5), ASCII_700_VISIBLE, bottomOverflow(2));
    expect(parseInputBox("claude", midScrolled)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, topHiddenLines: 5, bottomScrolled: true, bottomHiddenLines: 2, ruleWidth: 80 },
    });

    // Scrolled bash mode (`!` pinned at col 0 under `↑ N more`) -> bash_mode, never draft
    const bashScrolled = claudeScrolled(
      topOverflow(4),
      ["!\u00a0echo line5", "  echo line6", "  echo line7"],
      RULE80,
      ["  ! for shell mode"],
    );
    expect(parseInputBox("claude", bashScrolled)).toEqual({
      kind: "bash_mode",
      text: "echo line5\necho line6\necho line7",
    });

    // Normal 2-space indented continuation line starting with `!` is NOT bash_mode
    const bangContinuation = claudeScrolled(topOverflow(4), ["  !important note", "  line 6", "  line 7"]);
    expect(parseInputBox("claude", bangContinuation)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, topHiddenLines: 4, bottomScrolled: false, ruleWidth: 80 },
    });

    // Scrolled composer with open `@` completion menu -> completion_menu
    const menuScrolled = claudeScrolled(
      topOverflow(4),
      ["  line 5", "  line 6", "  check @src"],
      RULE80,
      ["  ⏸ manual mode on"],
      ["Claude Code v2.1", "", "    + src/app.ts", "    + src/util.ts"],
    );
    expect(parseInputBox("claude", menuScrolled)).toMatchObject({
      kind: "completion_menu",
      menuKind: "mention",
    });

    // Approval dialog framed with `↑ N more` MUST remain `unknown`, never `draft`!
    const approvalWithOverflow = claudeScrolled(
      topOverflow(12),
      ["  Do you want to proceed?", "  ❯ 1. Yes", "    2. No"],
      RULE80,
      ["  Esc to cancel · Tab to amend"],
    );
    expect(parseInputBox("claude", approvalWithOverflow)).toEqual({ kind: "unknown" });

    // Framed AskUserQuestion with `↑ N more` and `·`-separated nav/submit footers MUST remain `unknown`!
    const askUserQuestionWithNavFooter = claudeScrolled(
      topOverflow(3),
      ["  ❯ 1. PostgreSQL", "    2. SQLite", "    3. DuckDB"],
      RULE80,
      ["  ↑/↓ to navigate · enter to select · esc to cancel"],
    );
    expect(parseInputBox("claude", askUserQuestionWithNavFooter)).toEqual({ kind: "unknown" });

    const askUserQuestionWithSubmitFooter = claudeScrolled(
      topOverflow(3),
      ["  ❯ 1. PostgreSQL", "    2. SQLite", "    3. Type something else"],
      RULE80,
      ["  enter to submit · ctrl+g to edit in Vim"],
    );
    expect(parseInputBox("claude", askUserQuestionWithSubmitFooter)).toEqual({ kind: "unknown" });

    // Blank-visible scrolled draft (user typed draft + 8+ newlines pushing all text above viewport) -> draft (never unknown!)
    const blankVisibleScrolled = claudeScrolled(topOverflow(4), ["  ", "  ", "  ", "  ", "  ", "  ", "  "]);
    expect(parseInputBox("claude", blankVisibleScrolled)).toEqual({
      kind: "draft",
      text: "",
      scrolled: { topScrolled: true, topHiddenLines: 4, bottomScrolled: false, ruleWidth: 80 },
    });
    expect(verifyPastedInput("claude", blankVisibleScrolled, ASCII_700, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // A plain rule + echoed `❯ old` in transcript history above a scrolled composer must not swallow the scrolled box.
    const withPriorHistoryRule = claudeScrolled(
      topOverflow(7),
      ASCII_700_VISIBLE,
      RULE80,
      ["  ⏸ manual mode on"],
      ["Claude Code v2.1", RULE80, "❯ old message", "  reply text", ""],
    );
    expect(parseInputBox("claude", withPriorHistoryRule)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, topHiddenLines: 7, bottomScrolled: false, ruleWidth: 80 },
    });
  });

  it("parses Codex right-edge ↑/↓ scrollbar without stripping literal user ↑, and parses Agy scrolled + paste badge", () => {
    const ASCII_850 = `${Array.from(
      { length: 17 },
      (_, i) => `segment_${String(i + 1).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789`,
    ).join(" ")} _END_ASCII`;
    const codexRow1 = `${"› segment_04_abcdefghijklmnopqrstuvwxyz_0123456789".padEnd(79, " ")}↑`;
    const codexScrolledScreen = [
      "OpenAI Codex",
      "",
      RULE80,
      codexRow1,
      ...Array.from({ length: 12 }, (_, i) => `  segment_${String(i + 5).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789`),
      "  segment_17_abcdefghijklmnopqrstuvwxyz_0123456789 _END_ASCII",
      RULE80,
    ].join("\n");
    const parsedCodex = parseInputBox("codex", codexScrolledScreen);
    expect(parsedCodex).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, bottomScrolled: false, ruleWidth: 80 },
    });
    if (parsedCodex.kind === "draft") {
      expect(parsedCodex.text.startsWith("segment_04_abcdefghijklmnopqrstuvwxyz_0123456789\n")).toBe(true);
      expect(parsedCodex.text).not.toContain("↑");
    }
    // No hidden row count: never confirmed, whatever the box held before.
    expect(verifyPastedInput("codex", codexScrolledScreen, ASCII_850, { preBoxText: "" })).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyPastedInput("codex", codexScrolledScreen, ASCII_850)).toEqual({ ok: false, reason: "mismatch" });

    // A draft scrolled so that only blank rows show is a draft, not an empty box to paste into (also with ANSI styles).
    const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
    for (const style of [(text: string) => text, dim]) {
      const blankCodex = [RULE80, `›${" ".repeat(78)}${style("↑")}`, "  ", "  ", "  ", RULE80, "  GPT-6 default · /work"].join("\n");
      expect(parseInputBox("codex", blankCodex)).toMatchObject({ kind: "draft", scrolled: { topScrolled: true } });
      const blankAgyTop = [RULE80, `> ${style("↑ 3 more lines")}`, "  ", "  ", RULE80, "  auto · Gemini Neon · high"].join("\n");
      expect(parseInputBox("agy", blankAgyTop)).toMatchObject({ kind: "draft", scrolled: { topHiddenLines: 3 } });
      const blankAgyBottom = [RULE80, "> ", "  ", `  ${style("↓ 3 more lines")}`, RULE80, "  auto · Gemini Neon · high"].join("\n");
      expect(parseInputBox("agy", blankAgyBottom)).toMatchObject({ kind: "draft", scrolled: { bottomHiddenLines: 3 } });
    }

    // Negative case: literal user `↑` inside a non-scrolled multi-line prompt (not at col 80) is NEVER stripped!
    const literalUpCodex = [
      RULE80,
      "› check ↑ arrow",
      "  second line",
      "  third line",
      RULE80,
      "  GPT-6 default · /work",
    ].join("\n");
    expect(parseInputBox("codex", literalUpCodex)).toEqual({
      kind: "draft",
      text: "check ↑ arrow\nsecond line\nthird line",
    });
    expect(verifyPastedInput("codex", literalUpCodex, "check ↑ arrow\nsecond line\nthird line")).toEqual({ ok: true });

    // Agy scrolled composer (`> ↑ 5 more lines`)
    const agyScrolledScreen = [
      "Antigravity CLI",
      RULE80,
      "> ↑ 5 more lines",
      ...Array.from({ length: 11 }, (_, i) => `  segment_${String(i + 6).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789`),
      "  segment_17_abcdefghijklmnopqrstuvwxyz_0123456789 _END_ASCII",
      RULE80,
      "  auto · Gemini Neon · high",
    ].join("\n");
    expect(parseInputBox("agy", agyScrolledScreen)).toMatchObject({
      kind: "draft",
      scrolled: { topScrolled: true, topHiddenLines: 5, bottomScrolled: false, ruleWidth: 80 },
    });
    expect(verifyPastedInput("agy", agyScrolledScreen, ASCII_850, { preBoxText: "" })).toEqual({ ok: true });
    expect(verifyPastedInput("agy", agyScrolledScreen, ASCII_850)).toEqual({ ok: false, reason: "mismatch" });

    // Agy collapsed paste badge (`[Pasted text #1 N chars]`) with exact char-count verification
    const utf8Long = `${"长文本".repeat(2700)}_END_SINGLE`;
    const agyBadge = (n: number) => [RULE80, `> [Pasted text #1 ${n} chars]`, RULE80, "  auto · Gemini Neon · high"].join("\n");
    expect(verifyPastedInput("agy", agyBadge(8111), utf8Long)).toEqual({ ok: true });
    expect(verifyPastedInput("agy", agyBadge(8110), utf8Long)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyPastedInput("agy", agyBadge(8112), utf8Long)).toEqual({ ok: false, reason: "mismatch" });
    expect(
      verifyPastedInput(
        "agy",
        [RULE80, "> [Image #1] [Pasted text #1 8111 chars]", RULE80, "  auto · Gemini Neon · high"].join("\n"),
        utf8Long,
        { allowLeadingAttachments: true },
      ),
    ).toEqual({ ok: true });
    expect(
      verifyPastedInput(
        "agy",
        [RULE80, "> leftover [Pasted text #1 8111 chars]", RULE80, "  auto · Gemini Neon · high"].join("\n"),
        utf8Long,
        { allowLeadingAttachments: true },
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("verifies the agy `+N lines` paste badge only when N matches the pasted newline count", () => {
    const RULE80 = "─".repeat(80);
    const box = (line: string) => [RULE80, `> ${line}`, RULE80, "  auto · Gemini Neon · high"].join("\n");
    const prompt = Array.from({ length: 35 }, (_, i) => `step ${i + 1}`).join("\n");
    const check = (line: string, text = prompt, allowLeadingAttachments = false) =>
      verifyPastedInput("agy", box(line), text, { allowLeadingAttachments });
    const refused = { ok: false, reason: "mismatch" };

    expect(check("[Pasted text #1 +34 lines]")).toEqual({ ok: true });
    expect(check("[Pasted text #1 +34 lines]", prompt.replace(/\n/g, "\r\n"))).toEqual({ ok: true });
    expect(check("[Pasted text #2 +1 line]", "first\nsecond")).toEqual({ ok: true });
    expect(check("[Image #1] [Pasted text #1 +34 lines]", prompt, true)).toEqual({ ok: true });
    // The character-count form stays accepted for the same text.
    expect(check(`[Pasted text #1 ${prompt.length} chars]`)).toEqual({ ok: true });

    for (const badge of [
      "[Pasted text #1 +33 lines]",
      "[Pasted text #1 +35 lines]",
      "[Pasted text #1 +0 lines]",
      "[Pasted text #1 + lines]",
      "[Pasted text #1 lines]",
      "[Pasted text #1]",
      "[Pasted text #1 34 lines]",
      "[Pasted text #1 +34]",
      "[Pasted text #1 +34 rows]",
      `[Pasted text #1 +${prompt.length} chars]`,
      "leftover [Pasted text #1 +34 lines]",
      "[Pasted text #1 +34 lines] leftover",
      "[Pasted text #1 +34 lines][Pasted text #2 +34 lines]",
    ]) {
      expect(check(badge), badge).toEqual(refused);
      expect(check(badge, prompt, true), `${badge} (attachments)`).toEqual(refused);
    }
    expect(check("[Image #1] [Pasted text #1 +33 lines]", prompt, true)).toEqual(refused);
    expect(check("[Image #1] [Pasted text #1 +34 lines]")).toEqual(refused);
    expect(check("[Pasted text #1 +0 lines]", "x".repeat(300))).toEqual(refused);
  });

  it("enforces every scrolled-tail verification safety invariant (accept & refuse matrix, including 120x40 tall composer)", () => {
    const validScreen = claudeScrolled(topOverflow(7), ASCII_700_VISIBLE);

    // 1. Accepts when the box was empty before the paste
    expect(verifyPastedInput("claude", validScreen, ASCII_700, { preBoxText: "" })).toEqual({ ok: true });

    // 2. Refuses when what the box held is unknown (e.g. NO_COLOR unstyled single-line box)
    expect(verifyPastedInput("claude", validScreen, ASCII_700)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyPastedInput("claude", validScreen, ASCII_700, {})).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 3. Refuses mid-scroll (`↓ M more` present -> not bottom-anchored)
    const midScreen = claudeScrolled(topOverflow(7), ASCII_700_VISIBLE, bottomOverflow(1));
    expect(verifyPastedInput("claude", midScreen, ASCII_700, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 4. Refuses partial / truncated paste (`↑ N more` below minimum hidden rows)
    const truncatedCountScreen = claudeScrolled(topOverflow(2), ASCII_700_VISIBLE);
    expect(verifyPastedInput("claude", truncatedCountScreen, ASCII_700, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 5. Refuses inflated `↑ N more` (e.g. large race-window draft pushed off top)
    const inflatedCountScreen = claudeScrolled(topOverflow(25), ASCII_700_VISIBLE);
    expect(verifyPastedInput("claude", inflatedCountScreen, ASCII_700, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 6. Refuses short prompt with empty hiddenPrefix (visible lines consume entire expectedText)
    const shortText = ASCII_700_VISIBLE.map((l) => l.trim()).join(" ");
    expect(verifyPastedInput("claude", validScreen, shortText, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 7. Refuses tiny viewport (< 3 visible lines)
    const twoLineScreen = claudeScrolled(topOverflow(12), ASCII_700_VISIBLE.slice(-2));
    expect(verifyPastedInput("claude", twoLineScreen, ASCII_700, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 8. Refuses tail mismatch (even 1 char altered)
    const tamperedTail = claudeScrolled(topOverflow(7), [
      ...ASCII_700_VISIBLE.slice(0, -1),
      "  seg14_abcdefghijklmnopqrstuvwxyz_0123456789_abcd _END701",
    ]);
    expect(verifyPastedInput("claude", tamperedTail, ASCII_700, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 9. Accepts 120x40 tall scrolled composer (15 visible CJK rows + `↑ 125 more` for 24 KiB UTF-8)
    const utf824k = `${"长文本".repeat(2700)}_END_SINGLE`;
    const cjkTail15: string[] = [];
    const totalVisibleCjk = 14 * 58 + 38;
    const visibleSlice = utf824k.slice(8100 - totalVisibleCjk);
    for (let i = 0; i < 14; i++) {
      cjkTail15.push(`  ${visibleSlice.slice(i * 58, (i + 1) * 58)}`);
    }
    cjkTail15.push(`  ${visibleSlice.slice(14 * 58)}`);
    const tall120x40 = claudeScrolled(topOverflow(125, 120), cjkTail15, RULE120);
    expect(verifyPastedInput("claude", tall120x40, utf824k, { preBoxText: "" })).toEqual({ ok: true });
    expect(verifyPastedInput("claude", claudeScrolled(topOverflow(60, 120), cjkTail15, RULE120), utf824k, { preBoxText: "" })).toEqual({
      ok: false,
      reason: "mismatch",
    });

    // 10. Images pasted before are part of the expected text; anything else in front is not.
    expect(verifyPastedInput("claude", validScreen, ASCII_700, { preBoxText: "[Image #1]" })).toEqual({ ok: true });
    expect(verifyPastedInput("claude", validScreen, ASCII_700, { preBoxText: `[Image #1] ${"x".repeat(80)}` }).ok).toBe(false);
    expect(verifyPastedInput("claude", validScreen, ASCII_700, { preBoxText: "two\nrows" }).ok).toBe(false);
  });

  // Rows as real Claude Code 2.1.353 drew them at 80x24 (pasted, never submitted).
  it.each([
    [
      "sentences without spaces",
      "请检查这个函数在并发情况下是否会丢失消息，如果会，请给出修复方案，并说明为什么之前的测试没有发现。 ".repeat(20).slice(0, 760),
      14,
      [
        "给出修复方案，并说明为什么之前的测试没有发现。 请检查这个函数在并发情况下是",
        "否会丢失消息，如果会，请给出修复方案，并说明为什么之前的测试没有发现。",
        "请检查这个函数在并发情况下是否会丢失消息，如果会，请给出修复方案，并说明为什",
        "么之前的测试没有发现。 请检查这个函数在并发情况下是否会丢失消息，如果会，请",
        "给出修复方案，并说明为什么之前的测试没有发现。 请检查这个函数在并发情况下是",
        "否会丢失消息，如果会，请给出修复方案，并说明为什么之前的测试没有发现。",
        "请检查这个函数在并发",
      ],
    ],
    [
      "long paths",
      `see /very/long/path/${"directory-name/".repeat(9)}file.ts and then `.repeat(6).slice(0, 760),
      4,
      [
        "ry-name/directory-name/file.ts and then see /very/long/path/directory-name/d",
        "irectory-name/directory-name/directory-name/directory-name/directory-name/di",
        "rectory-name/directory-name/directory-name/file.ts and then see /very/long/p",
        "ath/directory-name/directory-name/directory-name/directory-name/directory-na",
        "me/directory-name/directory-name/directory-name/directory-name/file.ts and",
        "then see",
        "/very/long/path/directory-name/directory-name/directory-name/directo",
      ],
    ],
    [
      "emoji (tmux drops the skin tone)",
      Array.from({ length: 9 }, () => "Deploy ✅ done 🟢 stars ⭐ and family 👩\u200d💻 heart ❤️ flag 🇨🇳 thumbs 👍🏽 ok").join(" "),
      2,
      Array.from({ length: 7 }, () => "Deploy ✅ done 🟢 stars ⭐ and family 👩\u200d💻 heart ❤️ flag 🇨🇳 thumbs 👍 ok"),
    ],
    [
      "a long run of spaces",
      `prefix${" ".repeat(300)}middle ${Array.from({ length: 56 }, (_, i) => `word${String(i).padStart(3, "0")}`).join(" ")}`,
      4,
      [
        "middle word000 word001 word002 word003 word004 word005 word006 word007",
        "word008 word009 word010 word011 word012 word013 word014 word015 word016",
        "word017 word018 word019 word020 word021 word022 word023 word024 word025",
        "word026 word027 word028 word029 word030 word031 word032 word033 word034",
        "word035 word036 word037 word038 word039 word040 word041 word042 word043",
        "word044 word045 word046 word047 word048 word049 word050 word051 word052",
        "word053 word054 word055",
      ],
    ],
  ])("matches %s row by row, with the exact number of hidden rows", (_name, text, hidden, rows) => {
    const body = rows.map((row) => `  ${row}`);
    const verify = (n: number, lines = body) => verifyPastedInput("claude", claudeScrolled(topOverflow(n), lines), text, { preBoxText: "" }).ok;
    expect(verify(hidden)).toBe(true);
    expect(verify(hidden + 1)).toBe(false);
    expect(verify(hidden, [...body.slice(0, -1), `${body.at(-1)}x`])).toBe(false);
  });
});
