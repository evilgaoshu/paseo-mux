import { describe, expect, it } from "vitest";
import {
  classifyTmuxScreenStatus,
  detectTmuxAgentKind,
  detectTmuxScreenStatus,
  stripAnsi,
  TmuxStateTracker,
} from "../server/tmux/detect.js";
import { locateApprovalDialog } from "../server/backend/approval-anchor.js";
import {
  isTmuxId,
  parseTmuxPaneId,
  parseTmuxTabId,
  parseTmuxWorkspaceId,
  TMUX_ID_PREFIX,
  tmuxAttachArgs,
  tmuxAttachCommand,
  toTmuxPaneId,
  toTmuxTabId,
  toTmuxWorkspaceId,
} from "../server/tmux/ids.js";
import {
  inspectTmuxPaneProcess,
  parseLinuxProcStat,
  parsePsTtyOutput,
} from "../server/tmux/process.js";

describe("tmux ID namespacing & attach helpers", () => {
  it("namespaces and parses pane, workspace, and tab IDs safely", () => {
    expect(TMUX_ID_PREFIX).toBe("tmux:");
    expect(isTmuxId("tmux:%3")).toBe(true);
    expect(isTmuxId("w1:p1")).toBe(false);

    expect(toTmuxPaneId("%3")).toBe("tmux:%3");
    expect(toTmuxPaneId("tmux:%3")).toBe("tmux:%3");
    expect(parseTmuxPaneId("tmux:%3")).toBe("%3");
    expect(parseTmuxPaneId("%12")).toBe("%12");
    expect(parseTmuxPaneId("tmux:%3;rm -rf /")).toBeNull();
    expect(parseTmuxPaneId("w1:p1")).toBeNull();

    expect(toTmuxWorkspaceId("$0")).toBe("tmux:ws:$0");
    expect(parseTmuxWorkspaceId("tmux:ws:$0")).toBe("$0");
    expect(parseTmuxWorkspaceId("tmux:ws:bad;cmd")).toBeNull();

    expect(toTmuxTabId("@4")).toBe("tmux:tab:@4");
    expect(parseTmuxTabId("tmux:tab:@4")).toBe("@4");
    expect(parseTmuxTabId("tmux:tab:@x")).toBeNull();
  });

  it("builds safe argv and display command for tmux attach", () => {
    expect(tmuxAttachArgs("tmux:%3", { workspaceId: "tmux:ws:$1", tabId: "tmux:tab:@2" })).toEqual([
      "attach-session",
      "-t",
      "$1",
      ";",
      "select-window",
      "-t",
      "@2",
      ";",
      "select-pane",
      "-t",
      "%3",
    ]);
    expect(tmuxAttachArgs("tmux:%7")).toEqual(["attach-session", "-t", "%7", ";", "select-pane", "-t", "%7"]);
    expect(tmuxAttachCommand("tmux:%3", { workspaceId: "tmux:ws:$1" })).toBe(
      "tmux attach-session -t '$1' \\; select-pane -t '%3'",
    );
    expect(() => tmuxAttachArgs("tmux:%3;evil")).toThrow("Invalid tmux pane id");
  });
});

describe("tmux process inspection & agent detection", () => {
  it("parses Linux /proc/<pid>/stat (including parens/spaces in comm) and resolves foreground group", async () => {
    const parsed = parseLinuxProcStat("200 (claude (v2)) S 100 200 100 34817 200 4194304 0 0 0 0");
    expect(parsed).toEqual({ comm: "claude (v2)", ppid: 100, pgrp: 200, tpgid: 200, startTimeTicks: null });

    const files: Record<string, string> = {
      "/proc/100/stat": "100 (zsh) S 1 100 100 34817 200 4194304 0 0 0 0",
      "/proc/200/stat": "200 (claude) S 100 200 100 34817 200 4194304 0 0 0 0",
      "/proc/200/cmdline": "claude\0--model\0sonnet\0",
      "/proc/300/stat": "300 (other) S 1 300 300 0 -1 4194304 0 0 0 0",
    };
    const info = await inspectTmuxPaneProcess(
      { paneId: "tmux:%1", panePid: 100, paneTty: "/dev/pts/1", paneCurrentCommand: "claude", paneCurrentPath: "/repo" },
      {
        platform: "linux",
        readdir: async () => ["100", "200", "300", "self"],
        readFile: async (p) => {
          if (!(p in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return files[p]!;
        },
        readlink: async (p) => (p === "/proc/200/cwd" ? "/repo/sub" : "/repo"),
        now: () => 1000,
      },
    );

    expect(info.shell_pid).toBe(100);
    expect(info.foreground_process_group_id).toBe(200);
    expect(info.tty).toBe("/dev/pts/1");
    expect(info.foreground_processes).toEqual([
      {
        pid: 200,
        name: "claude",
        argv0: "claude",
        argv: ["claude", "--model", "sonnet"],
        cmdline: "claude --model sonnet",
        cwd: "/repo/sub",
      },
    ]);
    expect(detectTmuxAgentKind(info)).toBe("claude");
  });

  it("parses macOS/BSD ps -t output for foreground processes (+ flag)", async () => {
    const psOut = [
      "100 100 Ss zsh -zsh",
      "250 250 S+ codex codex --model gpt-5",
      "251 250 S+ helper helper --child",
    ].join("\n");
    const parsed = parsePsTtyOutput(psOut);
    expect(parsed.pgid).toBe(250);
    expect(parsed.processes.map((p) => p.pid)).toEqual([250, 251]);

    const info = await inspectTmuxPaneProcess(
      { paneId: "tmux:%2", panePid: 100, paneTty: "/dev/ttys003", paneCurrentCommand: "codex", paneCurrentPath: "/repo" },
      {
        platform: "darwin",
        execFile: async () => ({ stdout: psOut }),
      },
    );
    expect(detectTmuxAgentKind(info)).toBe("codex");
  });

  it("detects claude, codex, agy, pi and excludes shells and non-TUI subcommands", () => {
    const makeProc = (name: string, argv: string[]) => ({
      pane_id: "tmux:%1",
      shell_pid: 10,
      foreground_process_group_id: 20,
      tty: "/dev/pts/1",
      foreground_processes: [{ pid: 20, name, argv0: argv[0], argv, cmdline: argv.join(" "), cwd: "/repo" }],
    });

    expect(detectTmuxAgentKind(makeProc("2.1.337", ["/home/u/.local/share/claude/versions/2.1.337"]))).toBe("claude");
    expect(detectTmuxAgentKind(makeProc("codex", ["codex", "resume", "abc"]))).toBe("codex");
    expect(detectTmuxAgentKind(makeProc("codex", ["codex", "app-server"]))).toBeNull();
    expect(detectTmuxAgentKind(makeProc("agy", ["agy"]))).toBe("agy");
    expect(detectTmuxAgentKind(makeProc("agy", ["agy", "acp"]))).toBeNull();
    expect(detectTmuxAgentKind(makeProc("pi", ["pi"]))).toBe("pi");
    expect(detectTmuxAgentKind(makeProc("zsh", ["-zsh"]))).toBeNull();
  });

  it("classifies blocked, working, and idle screen states and tracks monotonic seq counters", () => {
    expect(stripAnsi("\u001b[32mHello\u001b[0m")).toBe("Hello");
    expect(detectTmuxScreenStatus("claude", "Bash: rm -rf dist\nDo you want to proceed?\n1. Yes\n2. No\nEsc to cancel")).toBe("blocked");
    expect(detectTmuxScreenStatus("codex", "Would you like to run the following command?\nYes, proceed\nNo, and tell Codex")).toBe("blocked");
    expect(detectTmuxScreenStatus("agy", "Permission\n↑/↓ Navigate · tab Amend · f full diff\nesc to cancel")).toBe("blocked");
    expect(detectTmuxScreenStatus("claude", "⠋ Thinking...\n─── esc to cancel")).toBe("working");
    expect(detectTmuxScreenStatus("agy", "All done.\n? for shortcuts")).toBe("idle");
    // Reworded dialogs still block: a cursor on one of several numbered options is a menu, whatever it says
    expect(detectTmuxScreenStatus("claude", "Run this tool?\n  npm publish\n❯ 1. Sure\n  2. Nope")).toBe("blocked");
    expect(detectTmuxScreenStatus("codex", "Execute?\n› 1. Go ahead (y)\n  2. Stop (esc)")).toBe("blocked");
    // …but a numbered list in the answer, or the empty input prompt, does not
    expect(detectTmuxScreenStatus("claude", "Plan:\n1. Fix tests\n2. Run lint\n❯ ")).toBe("idle");
    expect(detectTmuxScreenStatus("claude", "Done.\n> 1. is my favourite number")).toBe("idle");

    // Claude bypassPermissions first-launch warning must classify as blocked (not working via esc_cancel_footer)
    // while keeping locateApprovalDialog null so remote Allow stays refused (confirm in terminal only).
    const bypassStartupWarning = [
      "WARNING: Claude Code running in Bypass Permissions mode",
      "",
      "In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.",
      "This mode should only be used in a sandboxed container/VM that has restricted internet access.",
      "",
      "❯ No, exit",
      "  Yes, I accept",
      "",
      "enter to confirm · esc to cancel",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", bypassStartupWarning)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });
    expect(locateApprovalDialog(bypassStartupWarning.split("\n"))).toBeNull();

    const tracker = new TmuxStateTracker();
    const t1 = tracker.observe("tmux:%1", "claude", "⠋ Working...\nesc to cancel");
    expect(t1.state.status).toBe("working");
    expect(t1.state.stateChangeSeq).toBe(1);
    expect(t1.state.completionSeq).toBeNull();

    const t2 = tracker.observe("tmux:%1", "claude", "Done.\n? for shortcuts");
    expect(t2.statusChanged).toBe(true);
    expect(t2.state.status).toBe("idle");
    expect(t2.state.stateChangeSeq).toBe(2);
    expect(t2.state.completionSeq).toBe(2);
  });

  it("detects Claude Code 2.1.353+ and legacy workspace trust prompts while rejecting false positives (#476)", () => {
    const newTrustCursorNo = [
      "────────────────────────────────────────────────────────────────────────",
      " Trust this folder?",
      "",
      " /tmp/pmx-workspace",
      "",
      " Files here can run code without asking. Learn more",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " enter to confirm · esc to cancel",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", newTrustCursorNo)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });

    const newTrustCursorYes = newTrustCursorNo.replace(
      " ❯ No, exit\n   Yes, I trust this folder",
      "   No, exit\n ❯ Yes, I trust this folder",
    );
    expect(classifyTmuxScreenStatus("claude", newTrustCursorYes)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });

    // Narrow-terminal wrapping (48-col and ultra-narrow wrapped question, path, explanation, option, and footer)
    const narrowWrapped48 = [
      "────────────────────────────────────────────────",
      " Trust this folder?",
      "",
      " │ /private/var/folders/p2/long-dir-segment/sub",
      " │ /another-very-long-workspace-directory-name",
      "",
      " Files here can run code without asking.",
      " Learn more",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " enter to confirm · esc to cancel",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", narrowWrapped48)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });

    const ultraNarrowWrapped = [
      "────────────────────────────",
      " Trust this",
      " folder?",
      "",
      " │ /tmp/pmx-workspace",
      "",
      " Files here can run code",
      " without asking. Learn more",
      "",
      " ❯ No, exit",
      "   Yes, I trust",
      "   this folder",
      "",
      " enter to confirm ·",
      " esc to cancel",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", ultraNarrowWrapped)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });

    // Legacy 2.1.332 / 2.1.352 and older "Do you trust the files in this folder?" copy remain blocked
    const oldTrust352 = [
      "────────────────────────────────────────────────────────────────────────",
      " Accessing workspace:",
      "",
      " /tmp/pmx-workspace",
      "",
      " Quick safety check: Is this a project you created or one you trust?",
      " Files here can run code and change settings without asking. Security guide",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " enter to confirm · esc to cancel",
    ].join("\n");
    expect(classifyTmuxScreenStatus("claude", oldTrust352)).toEqual({
      status: "blocked",
      rule: "blocked_prompt",
    });

    // False positive 1: Bare `enter to confirm · esc to cancel` on a Claude selector/picker must NOT be blocked
    const claudePicker = [
      "────────────────────────────────────────────────────────────────────────",
      " Select output style",
      "",
      " ❯ Default",
      "   Explanatory",
      "",
      " enter to confirm · esc to cancel",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", claudePicker)).not.toBe("blocked");

    // False positive 2: Assistant output quoting `Trust this folder?` (even a full trust dialog) above an idle composer
    const quotedTrustInChat = [
      "● Claude Code 2.1.353 changed the prompt to:",
      "  Trust this folder?",
      "  ❯ No, exit",
      "    Yes, I trust this folder",
      "  enter to confirm · esc to cancel",
      "────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────",
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", quotedTrustInChat)).toBe("idle");

    // False positive 3: User draft containing `Trust this folder?` in the composer
    const draftWithTrustQuestion = [
      "────────────────────────────────────────────────────────────────────────",
      "❯ Fix the Trust this folder? detection bug",
      "────────────────────────────────────────────────────────────────────────",
      "  ⏸ manual mode on · ? for shortcuts",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", draftWithTrustQuestion)).toBe("idle");

    // False positive 4: Output mentioning `Trust this folder?` + `esc to cancel` without the trust options/confirm footer
    const workingMentioningTrust = [
      "● Checking why Trust this folder? appears during startup...",
      "⠋ Working...",
      "esc to cancel",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", workingMentioningTrust)).toBe("working");

    // False positive 5: Question + options without the `enter to confirm · esc to cancel` footer
    const quotedWithoutFooter = [
      "Trust this folder?",
      "❯ No, exit",
      "  Yes, I trust this folder",
      "? for shortcuts",
    ].join("\n");
    expect(detectTmuxScreenStatus("claude", quotedWithoutFooter)).toBe("idle");
  });
});
