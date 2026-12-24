import { describe, expect, it } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { parseDialog } from "../server/harness/tui-approval-dialog.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import type { ApprovalContext, ConfigTarget, PendingApproval } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";

const NOTICE_PREFIX = "⚠ Claude Code will automatically block this request in ";
const NOTICE_SUFFIX = ", to avoid holding up an unattended session";

function countdownNotice(time: string): string {
  return ` ${NOTICE_PREFIX}${time}${NOTICE_SUFFIX}`;
}

function bashCountdownFrame(time: string, commandLines: readonly string[] = [" │ echo alpha"]): string {
  return [
    "─".repeat(70),
    " Bash command",
    " Run checks",
    "╌".repeat(70),
    ...commandLines,
    "╌".repeat(70),
    " │ Review this command",
    countdownNotice(time),
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
  ].join("\n");
}

function makeApprovalRig(initialScreen: string) {
  let screen = initialScreen;
  const support = createTuiApprovalSupport({
    label: "Claude Code",
    harness: "claude",
    allowNonOnceOptionTargets: true,
    hookWaitDelaysMs: [],
    readProcessInstanceId: async (pid) => `proc:${pid}:1000`,
  });
  const target: ConfigTarget = {
    pid: 4242,
    ref: { kind: "id", value: "session-countdown-test" },
    instanceId: "proc:4242:1000",
  };
  const request = mockBackendRequest(async (method) => {
    if (method === "pane.read") {
      return { type: "pane_read", read: { pane_id: "tmux:%1", text: screen } };
    }
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: "tmux:%1",
          foreground_process_group_id: target.pid,
          tty: "/dev/ttys001",
          foreground_processes: [{ pid: target.pid, name: "claude" }],
        },
      };
    }
    if (method === "agent.get") {
      const agent: AgentInfo = {
        terminal_id: "tmux:%1",
        pane_id: "tmux:%1",
        agent: "claude",
        name: "claude",
        agent_status: "blocked",
        workspace_id: "w1",
        tab_id: "t1",
        focused: true,
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        launch_pending: false,
        interactive_ready: true,
        state_change_seq: 1,
        completion_seq: null,
        cwd: "/tmp/pmx-workspace",
        revision: 1,
      };
      return { type: "agent_info", agent };
    }
    throw new Error(`unexpected method: ${method}`);
  });
  const ctx: ApprovalContext = {
    pane: {
      terminalId: "tmux:%1",
      paneId: () => "tmux:%1",
      signal: new AbortController().signal,
      request,
    },
    status: "blocked",
  };
  return {
    setScreen(next: string) {
      screen = next;
    },
    async snap() {
      const res = await support.snapshotApprovals!(target, null, undefined, ctx);
      if (res === "unsupported") throw new Error("unexpected unsupported");
      return res;
    },
  };
}

describe("Claude approval countdown notice key stability (#592)", () => {
  it("keeps dialog.key identical across ticking countdown time formats without dropping the notice line", () => {
    const base = parseDialog(bashCountdownFrame("1:01"), "Claude Code", "claude");
    expect(base.truncated).toBe(false);
    expect(base.key).not.toBeNull();
    expect(base.key).toContain("claude code will automatically block this request in <countdown>, to avoid holding up an unattended session");

    for (const time of ["1:00", "0:59", "0:05", "12:34", "1:02:03", "59s", "5s", "1m 01s", "2m"]) {
      const next = parseDialog(bashCountdownFrame(time), "Claude Code", "claude");
      expect(next.truncated).toBe(false);
      expect(next.optionsKey).toBe(base.optionsKey);
      expect(next.key, `expected identical key for time=${time}`).toBe(base.key);
    }

    // Also works when harness is inferred from label ("Claude Code").
    const inferred = parseDialog(bashCountdownFrame("0:58"), "Claude Code");
    expect(inferred.key).toBe(base.key);

    // Never drops the notice line: removing the notice altogether produces a different dialog.key.
    const withoutNotice = [
      "─".repeat(70),
      " Bash command",
      " Run checks",
      "╌".repeat(70),
      " │ echo alpha",
      "╌".repeat(70),
      " │ Review this command",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
    ].join("\n");
    expect(parseDialog(withoutNotice, "Claude Code", "claude").key).not.toBe(base.key);
  });

  it("keeps a single approval card id across countdown ticks and emits a new card when the command changes", async () => {
    const rig = makeApprovalRig(bashCountdownFrame("1:02"));
    const [first] = (await rig.snap()).pending as PendingApproval[];
    expect(first).toMatchObject({ kind: "tool", allowScope: "once" });
    expect(first.truncated).toBeUndefined();

    for (const time of ["1:01", "1:00", "0:59"]) {
      rig.setScreen(bashCountdownFrame(time));
      const [card] = (await rig.snap()).pending as PendingApproval[];
      expect(card.id).toBe(first.id);
      expect(card.allowScope).toBe("once");
    }

    // Changing the actual command still produces a distinct card id.
    rig.setScreen(bashCountdownFrame("0:58", [" │ echo beta"]));
    const [different] = (await rig.snap()).pending as PendingApproval[];
    expect(different.id).not.toBe(first.id);
  });

  it("handles narrow-terminal wrapped countdown notices including wrap-boundary shifts (10:00 -> 9:59)", () => {
    const unwrapped = parseDialog(bashCountdownFrame("1:01"), "Claude Code", "claude");

    const wrappedTwoLines = [
      "─".repeat(70),
      " Bash command",
      " Run checks",
      "╌".repeat(70),
      " │ echo alpha",
      "╌".repeat(70),
      " │ Review this command",
      " ⚠ Claude Code will automatically block this request in 10:00, to",
      "   avoid holding up an unattended session",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
    ].join("\n");

    const wrappedShifted = [
      "─".repeat(70),
      " Bash command",
      " Run checks",
      "╌".repeat(70),
      " │ echo alpha",
      "╌".repeat(70),
      " │ Review this command",
      " ⚠ Claude Code will automatically block this request in 9:59, to avoid",
      "   holding up an unattended session",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
    ].join("\n");

    const wrappedTimeOnLine2 = [
      "─".repeat(70),
      " Bash command",
      " Run checks",
      "╌".repeat(70),
      " │ echo alpha",
      "╌".repeat(70),
      " │ Review this command",
      " ⚠ Claude Code will automatically block",
      "   this request in 1m",
      "   01s, to avoid holding up an unattended session",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
    ].join("\n");

    expect(parseDialog(wrappedTwoLines, "Claude Code", "claude").key).toBe(unwrapped.key);
    expect(parseDialog(wrappedShifted, "Claude Code", "claude").key).toBe(unwrapped.key);
    expect(parseDialog(wrappedTimeOnLine2, "Claude Code", "claude").key).toBe(unwrapped.key);
  });

  it("handles cut-off dialogs that retain only the closing dashed divider", () => {
    const cutoff = (time: string) =>
      [
        " │ echo line-078 >> out.txt",
        " │ echo line-079 >> out.txt",
        "╌".repeat(70),
        countdownNotice(time),
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
        " ↑ 55 more lines",
        " Esc to cancel · Tab to amend",
      ].join("\n");

    const a = parseDialog(cutoff("1:01"), "Claude Code", "claude");
    const b = parseDialog(cutoff("1:00"), "Claude Code", "claude");
    expect(a.screenCutOff).toBe(true);
    expect(b.screenCutOff).toBe(true);
    expect(a.key).toBe(b.key);
  });

  it("NEVER normalizes the exact notice text inside a command, heredoc, unframed body, boxed line, question, or option", () => {
    // 1. Quoted command inside dashed block.
    const quotedCmd = (time: string) =>
      [
        "─".repeat(70),
        " Bash command",
        " Echo notice",
        "╌".repeat(70),
        ` │ echo '${NOTICE_PREFIX}${time}${NOTICE_SUFFIX}'`,
        "╌".repeat(70),
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
      ].join("\n");
    expect(parseDialog(quotedCmd("1:01"), "Claude Code", "claude").key).not.toBe(
      parseDialog(quotedCmd("1:00"), "Claude Code", "claude").key,
    );

    // 2. Bare unquoted line inside dashed block matching the notice verbatim (e.g. heredoc / diff body),
    //    even alongside a real post-divider countdown notice.
    const bareCmdWithRealNotice = (cmdTime: string, noticeTime: string) =>
      [
        "─".repeat(70),
        " Bash command",
        " Print verbatim notice",
        "╌".repeat(70),
        countdownNotice(cmdTime),
        "╌".repeat(70),
        countdownNotice(noticeTime),
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
      ].join("\n");
    // Ticking real notice keeps key stable...
    expect(parseDialog(bareCmdWithRealNotice("5:00", "1:01"), "Claude Code", "claude").key).toBe(
      parseDialog(bareCmdWithRealNotice("5:00", "1:00"), "Claude Code", "claude").key,
    );
    // ...while changing the identical text inside the command STILL changes key!
    expect(parseDialog(bareCmdWithRealNotice("5:00", "1:01"), "Claude Code", "claude").key).not.toBe(
      parseDialog(bareCmdWithRealNotice("4:59", "1:01"), "Claude Code", "claude").key,
    );

    // 3. Unframed command without dashed dividers containing the exact notice verbatim.
    const unframedCmd = (time: string) =>
      [
        "─".repeat(70),
        " Bash command",
        countdownNotice(time),
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
      ].join("\n");
    expect(parseDialog(unframedCmd("1:01"), "Claude Code", "claude").key).not.toBe(
      parseDialog(unframedCmd("1:00"), "Claude Code", "claude").key,
    );

    // 4. Box-prefixed (`│`) line after closing dashed divider.
    const boxedPostDivider = (time: string) =>
      [
        "─".repeat(70),
        " Bash command",
        " Run checks",
        "╌".repeat(70),
        " │ echo alpha",
        "╌".repeat(70),
        ` │ ${NOTICE_PREFIX}${time}${NOTICE_SUFFIX}`,
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
      ].join("\n");
    expect(parseDialog(boxedPostDivider("1:01"), "Claude Code", "claude").key).not.toBe(
      parseDialog(boxedPostDivider("1:00"), "Claude Code", "claude").key,
    );

    // 5. Question (`titleLine`) containing the exact notice text.
    const inQuestion = (time: string) =>
      [
        "─".repeat(70),
        " Bash command",
        "╌".repeat(70),
        " echo alpha",
        "╌".repeat(70),
        ` Do you want to run ${NOTICE_PREFIX}${time}${NOTICE_SUFFIX}?`,
        " ❯ 1. Yes",
        "   2. No",
      ].join("\n");
    expect(parseDialog(inQuestion("1:01"), "Claude Code", "claude").key).not.toBe(
      parseDialog(inQuestion("1:00"), "Claude Code", "claude").key,
    );

    // 6. Below-body command containing the exact notice text.
    const inBelow = (time: string) =>
      [
        " Would you like to run the following command?",
        ` $ echo '${NOTICE_PREFIX}${time}${NOTICE_SUFFIX}'`,
        " ❯ 1. Yes",
        "   2. No",
      ].join("\n");
    expect(parseDialog(inBelow("1:01"), "Claude Code", "claude").key).not.toBe(
      parseDialog(inBelow("1:00"), "Claude Code", "claude").key,
    );

    // 7. Option label containing the exact notice text still changes `optionsKey`.
    const inOption = (time: string) =>
      [
        "─".repeat(70),
        " Bash command",
        "╌".repeat(70),
        " echo alpha",
        "╌".repeat(70),
        " Do you want to proceed?",
        " ❯ 1. Yes",
        `   2. Yes, and don't ask again for ${NOTICE_PREFIX}${time}${NOTICE_SUFFIX}`,
        "   3. No",
      ].join("\n");
    expect(parseDialog(inOption("1:01"), "Claude Code", "claude").optionsKey).not.toBe(
      parseDialog(inOption("1:00"), "Claude Code", "claude").optionsKey,
    );
  });

  it("refuses to normalize altered notice wording, invalid time tokens, or non-Claude harnesses", () => {
    const customNoticeFrame = (noticeLine: string) =>
      [
        "─".repeat(70),
        " Bash command",
        " Run checks",
        "╌".repeat(70),
        " │ echo alpha",
        "╌".repeat(70),
        noticeLine,
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
      ].join("\n");

    // Different verb ("allow" instead of "block").
    expect(
      parseDialog(
        customNoticeFrame(" ⚠ Claude Code will automatically allow this request in 1:01, to avoid holding up an unattended session"),
        "Claude Code",
        "claude",
      ).key,
    ).not.toBe(
      parseDialog(
        customNoticeFrame(" ⚠ Claude Code will automatically allow this request in 1:00, to avoid holding up an unattended session"),
        "Claude Code",
        "claude",
      ).key,
    );

    // Missing required suffix.
    expect(
      parseDialog(customNoticeFrame(" ⚠ Claude Code will automatically block this request in 1:01"), "Claude Code", "claude").key,
    ).not.toBe(
      parseDialog(customNoticeFrame(" ⚠ Claude Code will automatically block this request in 1:00"), "Claude Code", "claude").key,
    );

    // Trailing extra text after the exact sentence.
    expect(
      parseDialog(customNoticeFrame(`${countdownNotice("1:01")} extra`), "Claude Code", "claude").key,
    ).not.toBe(
      parseDialog(customNoticeFrame(`${countdownNotice("1:00")} extra`), "Claude Code", "claude").key,
    );

    // Invalid time token (`1:1`, `soon`).
    expect(parseDialog(customNoticeFrame(countdownNotice("1:1")), "Claude Code", "claude").key).not.toBe(
      parseDialog(customNoticeFrame(countdownNotice("1:0")), "Claude Code", "claude").key,
    );
    expect(parseDialog(customNoticeFrame(countdownNotice("soon")), "Claude Code", "claude").key).not.toBe(
      parseDialog(customNoticeFrame(countdownNotice("later")), "Claude Code", "claude").key,
    );

    // Non-Claude harnesses (`codex`, `agy`) never apply Claude countdown normalization.
    expect(parseDialog(bashCountdownFrame("1:01"), "Codex", "codex").key).not.toBe(
      parseDialog(bashCountdownFrame("1:00"), "Codex", "codex").key,
    );
    expect(parseDialog(bashCountdownFrame("1:01"), "Antigravity", "agy").key).not.toBe(
      parseDialog(bashCountdownFrame("1:00"), "Antigravity", "agy").key,
    );

    // Variation selector (⚠️) and omitted warning glyph still normalize cleanly on exact sentence.
    const plain = parseDialog(
      customNoticeFrame(" Claude Code will automatically block this request in 1:01, to avoid holding up an unattended session"),
      "Claude Code",
      "claude",
    );
    const plainNext = parseDialog(
      customNoticeFrame(" Claude Code will automatically block this request in 1:00, to avoid holding up an unattended session"),
      "Claude Code",
      "claude",
    );
    expect(plain.key).toBe(plainNext.key);

    const emojiVs = parseDialog(
      customNoticeFrame(" ⚠️ Claude Code will automatically block this request in 1:01, to avoid holding up an unattended session"),
      "Claude Code",
      "claude",
    );
    const emojiVsNext = parseDialog(
      customNoticeFrame(" ⚠️ Claude Code will automatically block this request in 1:00, to avoid holding up an unattended session"),
      "Claude Code",
      "claude",
    );
    expect(emojiVs.key).toBe(emojiVsNext.key);
  });
});
