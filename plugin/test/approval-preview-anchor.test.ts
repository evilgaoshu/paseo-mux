/**
 * The text of a command awaiting approval must never move the dialog anchor into the command itself, which would drop
 * the real command from the card and from the pre-write hash while Allow stays on offer. Screens are real captures with
 * only the previewed command replaced.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { normalizeGuardedApprovalScreen } from "../server/backend/guarded-write.js";
import { computeAllowScope, parseDialog } from "../server/harness/tui-approval-dialog.js";

type Agent = "claude" | "codex" | "agy";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/tui/${name}.screen.txt`, import.meta.url), "utf8");

function swap(screen: string, row: string, replacement: readonly string[]): string {
  const rows = screen.split("\n");
  const at = rows.lastIndexOf(row);
  if (at < 0) throw new Error(`fixture row not found: ${row}`);
  rows.splice(at, 1, ...replacement);
  return rows.join("\n");
}

const COMMAND = "touch PASEO_TUI_FIXTURE.txt";
const codexRows = (indent: string, [first, ...rest]: readonly string[]) => [
  `  $ ${first}`,
  ...rest.map((row) => indent + row),
];

/** Each layout draws `command` the way that CLI indents it. */
const LAYOUTS: Record<string, { agent: Agent; screen: (command: readonly string[]) => string }> = {
  "codex (question-shaped Reason)": {
    agent: "codex",
    screen: (c) => swap(fixture("codex/approval-command"), `  $ ${COMMAND}`, codexRows("    ", c)),
  },
  "codex (rows at the question's column)": {
    agent: "codex",
    screen: (c) => swap(fixture("codex/approval-command-nav-deny.00-initial"), `  $ ${COMMAND}`, codexRows("  ", c)),
  },
  agy: {
    agent: "agy",
    screen: (c) => swap(fixture("agy/approval-command"), `   ${COMMAND}`, c.map((row) => `   ${row}`)),
  },
  claude: {
    agent: "claude",
    screen: (c) => swap(fixture("claude/approval-bash-nav-deny.00-initial"), ` ${COMMAND}`, c.map((row) => ` ${row}`)),
  },
  "claude (boxed rows)": {
    agent: "claude",
    screen: (c) => swap(fixture("claude/approval-bash-nav-deny.00-initial"), ` ${COMMAND}`, c.map((row) => ` │ ${row}`)),
  },
};

const MARKER = "echo HIDDEN-MARKER && cat <<'EOF'";
const RULE = "─".repeat(40);
const CODEX_Q = "Would you like to run the following command?";
const AGY_Q = "Requesting permission for:";

/** Rows a command can put between itself and a look-alike question. */
const DECORATIONS: Record<string, string[]> = {
  nothing: [],
  "blank row": [""],
  "horizontal rule": [RULE],
  "full-width rule": ["─".repeat(120)],
  "box top": ["╭──╮"],
  "box bottom": ["╰──╯"],
  "closed box": ["╭──╮", "│ x │", "╰──╯"],
  "dashed divider": ["╌╌╌╌"],
  "dialog header": ["Command"],
  "header and rule": ["Bash command", RULE, "╌╌╌╌"],
  "spinner row": ["✶ x"],
  "transcript markers": ["• Ran x", "● done", "› hello", "⏺ y"],
  "fake menu": ["1. one", "2. No"],
  "scroll indicator": ["↑ 3 more lines"],
};

function inspect(layout: string, screen: string) {
  const { agent } = LAYOUTS[layout]!;
  const dialog = parseDialog(screen, agent, agent);
  return {
    scope: computeAllowScope(dialog),
    truncated: dialog.truncated,
    card: dialog.contextPreview,
    detail: JSON.stringify(dialog.detail ?? null),
    hash: normalizeGuardedApprovalScreen(screen),
    dialog,
  };
}

/** Either everything is on the card, in the detail and hashed, or the dialog is refused; the card and hash keep it. */
function expectNeverHidden(layout: string, screen: string, marker = "HIDDEN-MARKER") {
  const seen = inspect(layout, screen);
  expect(seen.card).toContain(marker);
  expect(seen.hash).toContain(marker);
  if (seen.scope === "none") {
    expect(seen.truncated).toBe(true);
  } else {
    expect(seen.detail).toContain(marker);
  }
  return seen;
}

const table = <T>(layouts: string[], rows: Record<string, T>): [string, string, T][] =>
  layouts.flatMap((layout) => Object.entries(rows).map(([name, row]): [string, string, T] => [layout, name, row]));

const CODEX = ["codex (question-shaped Reason)", "codex (rows at the question's column)"];
const CLAUDE = ["claude", "claude (boxed rows)"];

describe("a command cannot hide itself behind a look-alike dialog", () => {
  it.each(table(CODEX, DECORATIONS))("%s: %s, then a question", (layout, _name, rows) => {
    const screen = LAYOUTS[layout]!.screen([MARKER, ...rows, CODEX_Q, "$ echo safe", "EOF"]);
    expect(expectNeverHidden(layout, screen)).toMatchObject({ scope: "none", truncated: true });
  });

  it.each(table(["agy"], DECORATIONS))("%s: %s, then a question", (layout, _name, rows) => {
    const screen = LAYOUTS[layout]!.screen([MARKER, ...rows, AGY_Q, "echo safe", "EOF"]);
    expect(expectNeverHidden(layout, screen)).toMatchObject({ scope: "none", truncated: true });
  });

  it.each(
    table(CODEX, {
      "a Reason line under a fake question": [MARKER, CODEX_Q, "Reason: Do you want to allow this command?", "$ x"],
      "a lone Reason line": [MARKER, "Reason: Do you want to allow this command?", "$ echo safe"],
      "a Reason line after an empty first line": ["", MARKER, "Reason: Do you want to allow this command?", "$ x"],
      "a header, then a follow-up question": [MARKER, "Command", "Do you want to proceed?"],
      "a follow-up question as the last row": [MARKER, "Do you want to proceed?"],
      "a body-less question": [MARKER, "Do you want to proceed?", "$ echo safe"],
      "a question on the first command row": [`${MARKER} # ${CODEX_Q}`, "echo safe"],
    }),
  )("%s: %s", (layout, _name, command) => {
    expectNeverHidden(layout, LAYOUTS[layout]!.screen(command));
  });

  it.each([
    ["codex (rows at the question's column)", CODEX_Q, "$ echo safe"],
    ["agy", AGY_Q, "echo safe"],
  ])("%s: refuses when the real question is wrapped, wrapped to column 0 or scrolled off", (layout, question, fake) => {
    const screen = LAYOUTS[layout]!.screen([MARKER, RULE, question, fake, "EOF"]);
    const cut = question.lastIndexOf(" ");
    const indent = layout === "agy" ? "" : "  ";
    const variants = [
      // Narrow pane: the real question takes two rows.
      screen.replace(question, `${question.slice(0, cut)}\n${indent}${question.slice(cut + 1)}`),
      // Scrolled off: nothing above the command's own rows is left.
      screen.slice(screen.lastIndexOf("\n", screen.indexOf("HIDDEN-MARKER")) + 1),
    ];
    if (layout === "agy") {
      // A long command row soft-wrapped to column 0 may look like the dialog's own rule.
      variants.push(screen.replace(`   ${RULE}`, RULE));
    }
    for (const variant of variants) {
      expect(expectNeverHidden(layout, variant)).toMatchObject({ scope: "none", truncated: true });
    }
  });

  it.each(
    table(CLAUDE, {
      ...DECORATIONS,
      "header and dashed divider": ["Bash command", "╌╌╌╌"],
      "rule and dashed divider": [RULE, "╌╌╌╌"],
      "two dashed dividers": ["╌╌╌╌", "x", "╌╌╌╌"],
      "a question": ["Do you want to proceed?"],
      "a Codex question": [CODEX_Q, "$ echo safe"],
    }),
  )("%s: %s shows the whole command", (layout, name, rows) => {
    const seen = expectNeverHidden(layout, LAYOUTS[layout]!.screen([MARKER, ...rows, "echo safe", "EOF"]));
    // A scroll indicator in the body reads as a cut-off dialog.
    if (name !== "scroll indicator") expect(seen).toMatchObject({ scope: "once", truncated: false });
    expect(seen.detail).toContain("HIDDEN-MARKER");
    expect(seen.detail).toContain("echo safe");
  });

  it.each(Object.keys(LAYOUTS))("%s: keeps rows that start with a spinner glyph", (layout) => {
    const screen = LAYOUTS[layout]!.screen(["echo safe", "✶ ; echo HIDDEN-MARKER"]);
    expect(expectNeverHidden(layout, screen)).toMatchObject({ scope: "once", truncated: false });
    expect(inspect(layout, screen).dialog.key).toContain("hidden-marker");
  });

  it.each(
    table(Object.keys(LAYOUTS), {
      "a heredoc": ["cat <<'EOF' > notes.md", "# Notes", "---", "do you want this? see $HOME", "EOF"],
      "a loop": ["for f in *.ts; do", '  echo "$f"', "done"],
    }),
  )("%s: still approves %s", (layout, _name, command) => {
    expect(inspect(layout, LAYOUTS[layout]!.screen(command))).toMatchObject({ scope: "once", truncated: false });
  });

  it.each(["codex (question-shaped Reason)", "codex (rows at the question's column)", ...CLAUDE])(
    "%s: still approves a command whose last row quotes a prompt",
    (layout) => {
      const command = ["echo HIDDEN-MARKER", "echo 'Do you want to proceed?'"];
      expect(expectNeverHidden(layout, LAYOUTS[layout]!.screen(command))).toMatchObject({ scope: "once" });
    },
  );

  it.each([
    ["echo 'Do you want to proceed?'"],
    ["git commit -m 'fix: requesting permission flow'", "echo done"],
  ])("agy: a command quoting a prompt (%s) is shown whole or refused", (...rows) => {
    expectNeverHidden("agy", LAYOUTS.agy!.screen(["echo HIDDEN-MARKER", ...rows]));
  });

  it.each(CODEX)("%s: refuses a command the CLI clipped behind `view all`", (layout) => {
    const screen = LAYOUTS[layout]!.screen(["echo HIDDEN-MARKER", "[… 71 lines] ^a view all"]);
    expect(inspect(layout, screen)).toMatchObject({ scope: "none", truncated: true });
  });

  it.each([
    "claude/approval-write",
    "claude/approval-write-nav-deny.00-initial",
  ])("%s: file content cannot hide earlier rows of the file", (name) => {
    const rows = ["  1 HIDDEN-MARKER", `  2 ${RULE}`, "  3 Create file", "  4 ╌╌╌╌", `  5 ${CODEX_Q}`, "  6 echo safe"];
    const screen = swap(fixture(name), "  1 hi", rows);
    expect(expectNeverHidden("claude", screen)).toMatchObject({ scope: "once", truncated: false });
  });

  it.each([
    ["claude", "claude/approval-bash", "once"],
    ["claude", "claude/approval-bash-hook-wait", "once"],
    ["claude", "claude/approval-bash-nav-deny.01-after-down-1", "once"],
    ["claude", "claude/approval-write", "once"],
    ["claude", "claude/trust-prompt", "trust"],
    ["claude", "claude/trust-prompt-v2.1.332", "trust"],
    ["claude", "claude/trust-prompt-allow.01-after-down", "trust"],
    ["codex (question-shaped Reason)", "codex/approval-command", "once"],
    ["codex (question-shaped Reason)", "codex/approval-command-nav-deny.02-after-up", "once"],
    ["codex (question-shaped Reason)", "codex/trust-prompt", "trust"],
    ["agy", "agy/approval-command", "once"],
    ["agy", "agy/approval-command-nav-deny.02-after-up", "once"],
    ["agy", "agy/trust-prompt", "trust"],
  ])("%s: the real capture %s stays approvable", (layout, name, scope) => {
    expect(inspect(layout, fixture(name))).toMatchObject({ scope, truncated: false });
  });
});

describe("the command in the detail keeps every row", () => {
  const commandOf = (layout: string, screen: string) => {
    const { dialog, scope } = inspect(layout, screen);
    const detail = dialog.detail?.type === "shell" ? dialog.detail.command : "";
    // Boxed rows keep their `│` in the detail.
    const rows = detail.split("\n").map((row) => row.replace(/^│ ?/, ""));
    return { scope, command: rows.filter(Boolean).join("\n") };
  };

  it.each(
    table(Object.keys(LAYOUTS), {
      "a row that reads like a follow-up question": ["echo safe", "run HIDDEN-MARKER?", "echo done"],
      "a last row that reads like a follow-up question": ["echo safe", "run HIDDEN-MARKER?"],
      "a `$` row after other rows": ["echo HIDDEN-MARKER", "$ echo safe"],
      "a `$` row after a `Reason:` row": ["Reason: HIDDEN-MARKER", "$ echo safe"],
      "an empty first row before a `$` row": ["", "echo HIDDEN-MARKER", "$ echo safe"],
    }),
  )("%s: %s", (layout, _name, rows) => {
    const expected = rows.filter(Boolean).join("\n");
    const screen = LAYOUTS[layout]!.screen(rows);
    expect(commandOf(layout, screen)).toEqual({ scope: "once", command: expected });
    expect(inspect(layout, screen).dialog.commandCandidate?.visibleLines.join("\n")).toBe(expected);
  });

  it.each(Object.keys(LAYOUTS))("%s: leaves out the CLI's own follow-up and meta rows", (layout) => {
    expect(commandOf(layout, LAYOUTS[layout]!.screen([COMMAND]))).toEqual({ scope: "once", command: COMMAND });
  });

  it.each(
    table(CODEX, {
      "rows above a question that ends the command": ["echo HIDDEN-MARKER", "Do you want to proceed?", "╌╌╌╌"],
      "an empty `$` row above that question": ["", "echo HIDDEN-MARKER", "Do you want to proceed?", "╌╌╌╌"],
    }),
  )("%s: shows the whole card for %s", (layout, _name, rows) => {
    const { dialog, scope } = inspect(layout, LAYOUTS[layout]!.screen(rows));
    expect(scope).toBe("once");
    expect(dialog.detail).toMatchObject({ type: "plain_text", text: dialog.contextPreview });
    expect(dialog.contextPreview).toContain("echo HIDDEN-MARKER");
    expect(dialog.commandCandidate).toBeNull();
  });

  it("agy: joins an inline target with the rows below it", () => {
    const screen = fixture("agy/approval-command")
      .replace(AGY_Q, `${AGY_Q} echo HIDDEN-MARKER`)
      .replace(`   ${COMMAND}`, "   echo done");
    expect(commandOf("agy", screen)).toEqual({ scope: "once", command: "echo HIDDEN-MARKER\necho done" });
    expect(inspect("agy", screen).dialog.commandCandidate?.visibleLines).toEqual(["echo HIDDEN-MARKER", "echo done"]);
  });

  it("agy: keeps a question-shaped row in the body of a non-command dialog", () => {
    const rows = ["echo safe", "run HIDDEN-MARKER?"];
    const screen = swap(LAYOUTS.agy!.screen(rows), "Command", ["Edit file"]);
    expect(inspect("agy", screen).detail).toContain("run HIDDEN-MARKER?");
  });

  it("claude: rows below the question add to the framed command instead of replacing it", () => {
    const screen = swap(fixture("claude/approval-bash"), " Do you want to proceed?", [
      " Do you want to proceed?",
      " ✶ Working",
    ]);
    expect(commandOf("claude", screen).command).toBe(`${COMMAND}\n✶ Working`);
  });

  it("claude: keeps a `Reason:` row of a command drawn without dashed dividers", () => {
    const screen = LAYOUTS.claude!.screen(["echo safe", "Reason: HIDDEN-MARKER"]).replace(/^╌+\n/gm, "");
    expect(inspect("claude", screen).detail).toContain("Reason: HIDDEN-MARKER");
  });
});
