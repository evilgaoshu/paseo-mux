import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS } from "../server/backend/types.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { classifyPromptDelivery } from "../server/prompt.js";
import { createRexClient } from "../server/rex/client.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { TMUX_FIELD_SEP } from "../server/tmux/exec.js";

const readFixture = (relPath: string): string =>
  readFileSync(new URL(`./fixtures/tui/${relPath}.screen.txt`, import.meta.url), "utf8");

const CLAUDE_WORKING_SCREEN = readFixture("claude/working");
const CLAUDE_WORKING_DRAFT_SCREEN = readFixture("claude/working-draft");
const CLAUDE_APPROVAL_SCREEN = readFixture("claude/approval-bash");
const CODEX_WORKING_SCREEN = readFixture("codex/working");
const CODEX_WORKING_DRAFT_SCREEN = readFixture("codex/working-draft");

function replaceComposerDraft(screen: string, promptGlyph: "❯" | "›", draftLines: readonly string[]): string {
  const rows = screen.split("\n");
  const idx = rows.findLastIndex((row) => row.includes("follow-up note"));
  if (idx < 0) throw new Error("Expected working-draft fixture to contain 'follow-up note'");
  rows.splice(idx, 1, `${promptGlyph} ${draftLines[0]!}`, ...draftLines.slice(1).map((line) => `  ${line}`));
  return rows.join("\n");
}

function makeTmuxHarness(options: {
  kind?: "claude" | "codex" | "agy" | "pi";
  initialScreen: string;
  onCapture?: (captureCount: number) => string;
  onSend?: (args: readonly string[]) => void;
}) {
  const kind = options.kind ?? "claude";
  let fgPid = 4242;
  let fgCmd: string = kind;
  let fgArgv: string[] = [kind];
  let paneInMode = "0";
  let screen = options.initialScreen;
  let captures = 0;
  let failNextCapture = false;
  const writes: string[][] = [];

  const client = createTmuxClient({
    promptEnterDelayMs: 5,
    snapshotCacheTtlMs: 0,
    hookStore: { stateDir: "/nonexistent-pmx-test-dir", home: "/nonexistent-pmx-test-home", env: {} },
    execTmux: async (args) => {
      if (args[0] === "list-panes") {
        const row = [
          "%5",
          "$0",
          "dev",
          "@0",
          "main",
          "0",
          "1",
          "/repo",
          "100",
          "/dev/pts/5",
          fgCmd,
          paneInMode,
          "0",
          "0",
          "120",
          "40",
          "worker",
        ].join(TMUX_FIELD_SEP);
        return { stdout: `${row}\n`, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        captures += 1;
        if (failNextCapture) {
          throw new Error("capture-pane timed out");
        }
        if (options.onCapture) {
          screen = options.onCapture(captures);
        }
        return { stdout: screen, stderr: "" };
      }
      if (args[0] === "send-keys" || args[0] === "set-buffer" || args[0] === "load-buffer" || args[0] === "paste-buffer") {
        writes.push([...args]);
        options.onSend?.(args);
      }
      return { stdout: "", stderr: "" };
    },
    inspectProcess: async () => ({
      pane_id: "tmux:%5",
      shell_pid: 100,
      foreground_process_group_id: fgPid,
      tty: "/dev/pts/5",
      foreground_processes: [
        { pid: fgPid, name: fgCmd, argv0: fgCmd, argv: fgArgv, cmdline: fgArgv.join(" "), cwd: "/repo" },
      ],
    }),
  });

  const submitSteer = (text: string) => {
    const adapter = kind === "claude" ? claudeAdapter : codexAdapter;
    return adapter.submitPrompt(
      { paneId: "tmux:%5", terminalId: "tmux:%5", pid: 4242, ref: null, instanceId: "inst-1" },
      text,
      {
        delivery: "steer",
        signal: new AbortController().signal,
        request: client.request.bind(client),
        capabilities: client.capabilities.bind(client),
      },
    );
  };

  return {
    client,
    writes,
    submitSteer,
    setScreen: (next: string) => {
      screen = next;
    },
    exitToShell: () => {
      fgPid = 100;
      fgCmd = "bash";
      fgArgv = ["-bash"];
    },
    enterCopyMode: () => {
      paneInMode = "1";
    },
    failCaptures: () => {
      failNextCapture = true;
    },
  };
}

function makeRexHarness(options: {
  kind?: "claude" | "codex" | "agy" | "pi";
  initialScreen: string;
  onPaste?: () => void;
}) {
  let fgPid = 5150;
  let fgName: string = options.kind ?? "claude";
  let fgArgv: string[] = [fgName];
  let oscState = "working";
  let inputMode: { echo: boolean; canonical: boolean; signals: boolean } = {
    echo: true,
    canonical: false,
    signals: true,
  };
  let screen = options.initialScreen;
  let failScreenRead = false;
  const writes: string[][] = [];

  const client = createRexClient({
    promptEnterDelayMs: 5,
    localCacheTtlMs: 0,
    hookStateDir: "/nonexistent-pmx-test-dir",
    home: "/nonexistent-pmx-test-home",
    env: {},
    execRex: async (args) => {
      const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
      const cmd = rest[0];
      if (cmd === "ls") {
        return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
      }
      if (cmd === "window" && rest[1] === "ls") {
        return {
          stdout: JSON.stringify({
            revision: 1,
            session_id: "session:s-1",
            label: "Work",
            active_window_id: "window:w-1",
            windows: [{ window_id: "window:w-1", label: "Main", focused_block_id: "block:b-1" }],
          }),
          stderr: "",
        };
      }
      if (cmd === "block" && rest[1] === "ls") {
        return {
          stdout: JSON.stringify({
            blocks: [
              {
                block_id: "block:b-1",
                window_id: "window:w-1",
                creator_name: "com.superlogical.terminal",
                label: "claude",
                placement: "placed",
              },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd === "block" && rest[1] === "call") {
        const bIdx = rest.indexOf("-b");
        const method = rest[bIdx + 2]!;
        if (method === "process") {
          return {
            stdout: JSON.stringify({
              child: { pid: 5000, name: "zsh" },
              foreground: { pid: fgPid, name: fgName, argv0: fgName, argv: fgArgv, cwd: "/repo" },
            }),
            stderr: "",
          };
        }
        if (method === "program_status") {
          return { stdout: JSON.stringify({ records: [{ app: "claude-code", state: oscState }] }), stderr: "" };
        }
        if (method === "pwd") {
          return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
        }
        if (method === "title") {
          return { stdout: JSON.stringify({ title: "Claude" }), stderr: "" };
        }
        if (method === "input_mode") {
          return { stdout: JSON.stringify(inputMode), stderr: "" };
        }
        if (method === "modes") {
          return { stdout: JSON.stringify({ screen: "primary", bracketed_paste: true }), stderr: "" };
        }
        if (method === "size") {
          return { stdout: JSON.stringify({ columns: 120, rows: 40 }), stderr: "" };
        }
        if (method === "format") {
          if (failScreenRead) throw new Error("format failed");
          return { stdout: JSON.stringify({ content: screen, eof: true }), stderr: "" };
        }
      }
      if (cmd === "capture") {
        if (failScreenRead) throw new Error("capture failed");
        return { stdout: screen, stderr: "" };
      }
      if (cmd === "api" && rest[1] === "call" && rest[4] === "block.event") {
        writes.push([...rest]);
        options.onPaste?.();
        return { stdout: "{}", stderr: "" };
      }
      if (cmd === "send" || cmd === "send-key") {
        writes.push([...rest]);
        return { stdout: "{}", stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    },
  });

  const submitSteer = (text: string) =>
    claudeAdapter.submitPrompt(
      { paneId: "rex:block:b-1", terminalId: "rex:block:b-1", pid: 5150, ref: null, instanceId: "inst-1" },
      text,
      {
        delivery: "steer",
        signal: new AbortController().signal,
        request: client.request.bind(client),
        capabilities: client.capabilities.bind(client),
      },
    );

  return {
    client,
    writes,
    submitSteer,
    setScreen: (next: string) => {
      screen = next;
    },
    setOscBlocked: () => {
      oscState = "blocked";
    },
    exitToShell: () => {
      fgPid = 5000;
      fgName = "zsh";
      fgArgv = ["-zsh"];
    },
    enterPasswordMode: () => {
      inputMode = { echo: false, canonical: true, signals: true };
    },
    failScreenReads: () => {
      failScreenRead = true;
    },
  };
}

describe("pre-write and pre-Enter rechecks on tmux and Rex", () => {
  it("keeps written_not_submitted outside DEFINITE_PRE_WRITE_ERRORS and classifies it as written_not_submitted", () => {
    expect(DEFINITE_PRE_WRITE_ERRORS.has("written_not_submitted")).toBe(false);
    const delivery = classifyPromptDelivery(
      undefined,
      new BackendError("written_not_submitted", "Prompt text was typed in the terminal, but Enter was not sent"),
      { terminalId: "tmux:%5", sessionRef: null, accepts: (kind) => kind === "claude" },
    );
    expect(delivery).toEqual({
      type: "written_not_submitted",
      message: "Prompt text was typed in the terminal, but Enter was not sent",
    });
  });

  it("tmux: refuses short single-line write with process_changed / rejected and 0 bytes when agent exits during pre-write screen read", async () => {
    // Direct backend call: capture #1 is snapshots.getAgent; capture #2 is agentPrompt's own pre-write screen check.
    // Agent exits right as capture #2 finishes, right before the short single-line write.
    let direct!: ReturnType<typeof makeTmuxHarness>;
    direct = makeTmuxHarness({
      initialScreen: CLAUDE_WORKING_SCREEN,
      onCapture: (count) => {
        if (count === 2) direct.exitToShell();
        return CLAUDE_WORKING_SCREEN;
      },
    });
    await expect(
      direct.client.request("agent.prompt", {
        target: "tmux:%5",
        text: "short command",
        allowWorking: true,
        expected_pid: 4242,
      }),
    ).rejects.toMatchObject({ code: "process_changed" });
    expect(direct.writes).toEqual([]);

    // Same race observed through the adapter layer: capture #1 pre-send read, #2 verifyOccupant agent.get,
    // #3 agentPrompt snapshots.getAgent, #4 agentPrompt pre-write screen read.
    let viaAdapter!: ReturnType<typeof makeTmuxHarness>;
    viaAdapter = makeTmuxHarness({
      initialScreen: CLAUDE_WORKING_SCREEN,
      onCapture: (count) => {
        if (count === 4) viaAdapter.exitToShell();
        return CLAUDE_WORKING_SCREEN;
      },
    });
    const outcome = await viaAdapter.submitSteer("short command");
    expect(outcome.type).toBe("rejected");
    expect(viaAdapter.writes).toEqual([]);
  });

  it("tmux: withholds Enter and reports written_not_submitted when a dialog opens, agent exits, copy-mode activates, or capture fails after typing", async () => {
    const scenarios = [
      { name: "approval dialog appears", trigger: (h: ReturnType<typeof makeTmuxHarness>) => h.setScreen(CLAUDE_APPROVAL_SCREEN) },
      { name: "agent exits to shell", trigger: (h: ReturnType<typeof makeTmuxHarness>) => h.exitToShell() },
      { name: "pane enters copy-mode", trigger: (h: ReturnType<typeof makeTmuxHarness>) => h.enterCopyMode() },
      { name: "screen read fails", trigger: (h: ReturnType<typeof makeTmuxHarness>) => h.failCaptures() },
    ] as const;

    for (const { name, trigger } of scenarios) {
      let triggered = false;
      let harness!: ReturnType<typeof makeTmuxHarness>;
      harness = makeTmuxHarness({
        initialScreen: CLAUDE_WORKING_SCREEN,
        onSend: (args) => {
          if (!triggered && (args[0] === "send-keys" || args[0] === "paste-buffer")) {
            triggered = true;
            trigger(harness);
          }
        },
      });

      const outcome = await harness.submitSteer("also check the logs");
      expect(outcome.type, name).toBe("written_not_submitted");
      expect(
        harness.writes.some((w) => w[0] === "send-keys" && w.includes("Enter")),
        `${name} must not send Enter`,
      ).toBe(false);
    }
  });

  it("tmux: accepts normal steer across spinner repaints, numbered-list steers, and steers quoting approval phrasing", async () => {
    // 1. Plain steer with spinner animating between pre-write and pre-Enter (never relies on screen hash equality).
    let repainted = false;
    const plain = makeTmuxHarness({
      initialScreen: CLAUDE_WORKING_SCREEN,
      onCapture: () => {
        if (repainted) return CLAUDE_WORKING_SCREEN.replace("Moseying…", "Thinking…");
        return CLAUDE_WORKING_SCREEN;
      },
      onSend: () => {
        repainted = true;
      },
    });
    expect(await plain.submitSteer("also check the tests")).toEqual({ type: "accepted" });
    expect(plain.writes.some((w) => w[0] === "send-keys" && w.includes("Enter"))).toBe(true);

    // 2. Numbered-list steer on Claude working composer (depends on composer-tail guard).
    const numberedClaudeScreen = replaceComposerDraft(CLAUDE_WORKING_DRAFT_SCREEN, "❯", [
      "1. check logs",
      "2. run tests",
    ]);
    let claudeNumbered!: ReturnType<typeof makeTmuxHarness>;
    claudeNumbered = makeTmuxHarness({
      kind: "claude",
      initialScreen: CLAUDE_WORKING_SCREEN,
      onSend: (args) => {
        if (args[0] === "paste-buffer") claudeNumbered.setScreen(numberedClaudeScreen);
      },
    });
    expect(await claudeNumbered.submitSteer("1. check logs\n2. run tests")).toEqual({ type: "accepted" });
    expect(claudeNumbered.writes.some((w) => w[0] === "send-keys" && w.includes("Enter"))).toBe(true);

    // 3. Numbered-list steer on Codex working composer (`tab to queue message` footer).
    const numberedCodexScreen = replaceComposerDraft(CODEX_WORKING_DRAFT_SCREEN, "›", [
      "1. check logs",
      "2. run tests",
    ]);
    let codexNumbered!: ReturnType<typeof makeTmuxHarness>;
    codexNumbered = makeTmuxHarness({
      kind: "codex",
      initialScreen: CODEX_WORKING_SCREEN,
      onSend: (args) => {
        if (args[0] === "paste-buffer") codexNumbered.setScreen(numberedCodexScreen);
      },
    });
    expect(await codexNumbered.submitSteer("1. check logs\n2. run tests")).toEqual({ type: "accepted" });
    expect(codexNumbered.writes.some((w) => w[0] === "send-keys" && w.includes("Enter"))).toBe(true);

    // 4. Steer quoting an approval phrase inside an active working composer.
    const quotedScreen = replaceComposerDraft(CLAUDE_WORKING_DRAFT_SCREEN, "❯", [
      "Why did it ask Do you want to proceed?",
    ]);
    let claudeQuoted!: ReturnType<typeof makeTmuxHarness>;
    claudeQuoted = makeTmuxHarness({
      kind: "claude",
      initialScreen: CLAUDE_WORKING_SCREEN,
      onSend: () => {
        claudeQuoted.setScreen(quotedScreen);
      },
    });
    expect(await claudeQuoted.submitSteer("Why did it ask Do you want to proceed?")).toEqual({ type: "accepted" });
    expect(claudeQuoted.writes.some((w) => w[0] === "send-keys" && w.includes("Enter"))).toBe(true);
  });

  it("rex: withholds Enter and reports written_not_submitted when a dialog opens, OSC blocks, agent exits, password mode activates, or capture fails after paste", async () => {
    const scenarios = [
      { name: "screen shows approval dialog", trigger: (h: ReturnType<typeof makeRexHarness>) => h.setScreen(CLAUDE_APPROVAL_SCREEN) },
      { name: "OSC 7501 reports blocked", trigger: (h: ReturnType<typeof makeRexHarness>) => h.setOscBlocked() },
      { name: "agent exits to shell", trigger: (h: ReturnType<typeof makeRexHarness>) => h.exitToShell() },
      { name: "password input mode activates", trigger: (h: ReturnType<typeof makeRexHarness>) => h.enterPasswordMode() },
      { name: "screen read fails", trigger: (h: ReturnType<typeof makeRexHarness>) => h.failScreenReads() },
    ] as const;

    for (const { name, trigger } of scenarios) {
      let harness!: ReturnType<typeof makeRexHarness>;
      harness = makeRexHarness({
        initialScreen: CLAUDE_WORKING_SCREEN,
        onPaste: () => trigger(harness),
      });

      const outcome = await harness.submitSteer("also check the logs");
      expect(outcome.type, name).toBe("written_not_submitted");
      expect(
        harness.writes.some((w) => w[0] === "send-key" && w.includes("enter")),
        `${name} must not send enter`,
      ).toBe(false);
    }
  });

  it("rex: accepts normal steer, numbered-list steer, and steer quoting approval phrasing", async () => {
    const numberedScreen = replaceComposerDraft(CLAUDE_WORKING_DRAFT_SCREEN, "❯", [
      "1. check logs",
      "2. run tests",
    ]);
    const quotedScreen = replaceComposerDraft(CLAUDE_WORKING_DRAFT_SCREEN, "❯", [
      "Why did it ask Do you want to proceed?",
    ]);

    for (const [label, text, postScreen] of [
      ["plain steer", "also check the tests", CLAUDE_WORKING_DRAFT_SCREEN],
      ["numbered-list steer", "1. check logs\n2. run tests", numberedScreen],
      ["quoted-approval steer", "Why did it ask Do you want to proceed?", quotedScreen],
    ] as const) {
      let harness!: ReturnType<typeof makeRexHarness>;
      harness = makeRexHarness({
        initialScreen: CLAUDE_WORKING_SCREEN,
        onPaste: () => harness.setScreen(postScreen),
      });
      expect(await harness.submitSteer(text), label).toEqual({ type: "accepted" });
      expect(
        harness.writes.some((w) => w[0] === "send-key" && w.includes("enter")),
        `${label} should send enter`,
      ).toBe(true);
    }
  });
});

type Kind = "claude" | "codex" | "agy" | "pi";

/** `fixture` with the row holding `needle` (its input box) rewritten to `draft`, after the agent's prompt glyph. */
function withBoxText(fixture: string, needle: string, glyph: string, draft: string): string {
  const rows = readFixture(fixture).split("\n");
  const idx = rows.findLastIndex((row) => stripAnsi(row).includes(needle));
  if (idx < 0) throw new Error(`Expected ${fixture} to contain ${needle}`);
  const [first = "", ...rest] = draft.split("\n");
  rows.splice(idx, 1, glyph ? `${glyph} ${first}` : first, ...rest.map((line) => `  ${line}`));
  return rows.join("\n");
}

const NUMBERED = "1. check logs\n2. run tests";
const SCROLLED_END = "_END700 do you want to proceed?";
const scrolled = readFixture("claude/composer-scrolled-working");
const scrolledRows = stripAnsi(scrolled)
  .split("\n")
  .filter((row) => row.includes("seg"))
  .map((row) => row.trim());

/** Steers whose own text, once in the input box, reads as a dialog or a menu. */
const OWN_TEXT_CASES: ReadonlyArray<{ name: string; kind: Kind; before: string; text: string; typed: string }> = [
  {
    name: "agy while working, numbered list",
    kind: "agy",
    before: withBoxText("agy/working-draft", "follow-up note", ">", ""),
    text: NUMBERED,
    typed: withBoxText("agy/working-draft", "follow-up note", ">", NUMBERED),
  },
  {
    name: "agy while working, quoted approval phrase",
    kind: "agy",
    before: withBoxText("agy/working-draft", "follow-up note", ">", ""),
    text: "why did it print Requesting permission for: rm?",
    typed: withBoxText("agy/working-draft", "follow-up note", ">", "why did it print Requesting permission for: rm?"),
  },
  {
    name: "claude with a tall statusline, numbered list",
    kind: "claude",
    before: readFixture("claude/statusline-tall-working"),
    text: NUMBERED,
    typed: withBoxText("claude/statusline-tall-working", "❯\u00a0", "❯", NUMBERED),
  },
  {
    name: "claude scrolled input box, quoted approval phrase",
    kind: "claude",
    before: CLAUDE_WORKING_SCREEN,
    text: `earlier lines that scrolled away\n${scrolledRows.join("\n")} do you want to proceed?`,
    typed: scrolled.replace("_END700", SCROLLED_END),
  },
  {
    name: "codex input box without rules, numbered list",
    kind: "codex",
    before: withBoxText("codex/input-draft", "fix the failing", "›", ""),
    text: NUMBERED,
    typed: withBoxText("codex/input-draft", "fix the failing", "›", NUMBERED),
  },
  {
    name: "pi, quoted approval phrase",
    kind: "pi",
    before: withBoxText("pi/working-draft", "follow-up note", "", ""),
    text: "Why did it ask Do you want to allow this?",
    typed: withBoxText("pi/working-draft", "follow-up note", "", "Why did it ask Do you want to allow this?"),
  },
];

const promptTmux = async (kind: Kind, before: string, typed: string, text: string) => {
  let harness!: ReturnType<typeof makeTmuxHarness>;
  harness = makeTmuxHarness({
    kind,
    initialScreen: before,
    onSend: (args) => {
      if (args[0] !== "send-keys" || !args.includes("Enter")) harness.setScreen(typed);
    },
  });
  const result = harness.client.request("agent.prompt", { target: "tmux:%5", text, allowWorking: true });
  return { result, sentEnter: () => harness.writes.some((w) => w[0] === "send-keys" && w.includes("Enter")) };
};

const promptRex = async (kind: Kind, before: string, typed: string, text: string) => {
  let harness!: ReturnType<typeof makeRexHarness>;
  harness = makeRexHarness({ kind, initialScreen: before, onPaste: () => harness.setScreen(typed) });
  const result = harness.client.request("agent.prompt", { target: "rex:block:b-1", text, allowWorking: true });
  return { result, sentEnter: () => harness.writes.some((w) => w[0] === "send-key" && w.includes("enter")) };
};

describe.each([
  ["tmux", promptTmux],
  ["rex", promptRex],
] as const)("%s pre-Enter check and the user's own text", (_backend, prompt) => {
  it.each(OWN_TEXT_CASES)("presses Enter: $name", async ({ kind, before, text, typed }) => {
    // Without the user's text set aside, this screen reads as a dialog.
    expect(detectScreenBlockedPrompt(kind, stripAnsi(typed))).not.toBeNull();
    const run = await prompt(kind, before, typed, text);
    await expect(run.result).resolves.toMatchObject({ type: "agent_prompted" });
    expect(run.sentEnter()).toBe(true);
  });

  it.each([
    { name: "claude approval", kind: "claude", fixture: "claude/approval-bash", quoted: "touch PASEO_TUI_FIXTURE.txt" },
    { name: "agy approval", kind: "agy", fixture: "agy/approval-command", quoted: "touch PASEO_TUI_FIXTURE.txt" },
    { name: "codex approval", kind: "codex", fixture: "codex/approval-command", quoted: "$ touch PASEO_TUI_FIXTURE.txt" },
    { name: "agy question", kind: "agy", fixture: "agy/question-single-select", quoted: "1. SQLite (Lightweight embedded single-file database)" },
    { name: "pi trust", kind: "pi", fixture: "pi/trust-prompt", quoted: "Trust project folder?" },
  ] as const)("withholds Enter when a dialog quoting the typed text opens: $name", async ({ kind, fixture, quoted }) => {
    const working = OWN_TEXT_CASES.find((c) => c.kind === kind)!.before;
    const run = await prompt(kind, working, readFixture(fixture), quoted);
    await expect(run.result).rejects.toMatchObject({
      code: "written_not_submitted",
      message: expect.stringContaining("Submit or clear it in the terminal."),
    });
    expect(run.sentEnter()).toBe(false);
  });
});
