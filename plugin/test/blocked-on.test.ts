/** What a blocked agent waits for (`blocked_on`): from the backend's evidence to the notification wording. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginNotificationSendInput } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { blockedOnOfReport, titleMsgOfReport } from "../server/backend/osc-status.js";
import type { BlockedOn } from "../server/backend/protocol.js";
import { defaultAgentProbes } from "../server/harness/registry.js";
import { createMuxNotifier, type NotifyPaneInput } from "../server/notifications.js";
import { buildInspectedBlock } from "../server/rex/block-inspect.js";
import { resolveRexCoreConfig, RexBlockRegistry } from "../server/rex/core.js";
import { createTmuxClient } from "../server/tmux/client.js";
import { TMUX_FIELD_SEP } from "../server/tmux/exec.js";
import { displayTitle } from "../shared/labels.js";
import { loadStaticTuiFixture, TUI_FIXTURES_DIR } from "./support/tui-replay.js";

const QUESTION_MSG = "answer: Which database? (SQLite · Postgres)";
const COMMAND_MSG = "approve Bash: rm -rf canary-dir";

describe("OSC 7501 blocked reports", () => {
  it("maps only the kinds that say what the agent waits for", () => {
    expect(blockedOnOfReport({ state: "blocked", kind: "permission" })).toBe("approval");
    expect(blockedOnOfReport({ state: "blocked", kind: "question" })).toBe("question");
    for (const kind of ["auth", "something-new", "", null, undefined]) {
      expect(blockedOnOfReport({ state: "blocked", kind }), String(kind)).toBeUndefined();
    }
    expect(blockedOnOfReport({ state: "working", kind: "question" })).toBeUndefined();
    expect(blockedOnOfReport(null)).toBeUndefined();
  });

  it("never offers a blocked message as a title", () => {
    expect(titleMsgOfReport({ state: "blocked", kind: "question", msg: QUESTION_MSG })).toBeNull();
    expect(titleMsgOfReport({ state: "blocked", msg: COMMAND_MSG })).toBeNull();
    expect(titleMsgOfReport({ state: "working", msg: " Fix the parser " })).toBe("Fix the parser");
  });

  it("Rex sets blocked_on from the report and keeps the message out of the title", () => {
    const inspect = (progStatus: Record<string, string>, titleRaw: string | null = null) =>
      buildInspectedBlock(
        { config: resolveRexCoreConfig({ execRex: async () => ({ stdout: "", stderr: "" }) }), blocks: new RexBlockRegistry() },
        {
          block: { id: "b1", sessionId: "s1", windowId: "w1", index: 0, focused: true, label: "" },
          pwd: "/tmp",
          titleRaw,
          progStatus: { app: "claude-code", ...progStatus },
          proc: { pane_id: "rex:block:b1", shell_pid: 1, foreground_process_group_id: 2, tty: null, foreground_processes: [] },
          agentKind: "claude",
          agentSession: null,
          stale: false,
        },
      ).agent!;

    const question = inspect({ state: "blocked", kind: "question", msg: QUESTION_MSG });
    expect(question).toMatchObject({ agent_status: "blocked", blocked_on: "question" });
    expect(displayTitle(question)).toBeNull();
    const approval = inspect({ state: "blocked", kind: "permission", msg: COMMAND_MSG }, "Fix tests");
    expect(approval).toMatchObject({ agent_status: "blocked", blocked_on: "approval", title: "Fix tests" });
    expect(inspect({ state: "blocked", kind: "auth" }).blocked_on).toBeUndefined();
    // `error` with a kind is also shown as blocked, but does not say what it waits for.
    const error = inspect({ state: "error", kind: "question" });
    expect(error.agent_status).toBe("blocked");
    expect(error.blocked_on).toBeUndefined();
    expect(inspect({ state: "working", msg: "Fix the parser" })).toMatchObject({ agent_status: "working", title: "Fix the parser" });
  });
});

describe("tmux screens", () => {
  const screens = (agent: string, scenario: RegExp) =>
    readdirSync(join(TUI_FIXTURES_DIR, agent))
      .filter((file) => file.endsWith(".screen.txt") && scenario.test(file))
      .map((file) => ({ file: `${agent}/${file}`, text: readFileSync(join(TUI_FIXTURES_DIR, agent, file), "utf8") }));

  it("recognises every captured static question as a question, and never an approval or trust dialog as one", () => {
    for (const agent of ["claude", "agy"]) {
      const questions = screens(agent, /^question-[^.]+\.screen\.txt$/);
      expect(questions.length).toBeGreaterThan(4);
      for (const { file, text } of questions) expect(defaultAgentProbes.classifyBlockedScreen!(agent, text), file).toBe("question");
    }
    for (const agent of ["claude", "codex", "agy", "pi"]) {
      for (const { file, text } of screens(agent, /^(?!question-)/)) {
        expect(defaultAgentProbes.classifyBlockedScreen!(agent, text), file).not.toBe("question");
      }
      for (const { file, text } of screens(agent, /^(?:approval-command|trust-prompt)\.screen\.txt$/)) {
        expect(defaultAgentProbes.classifyBlockedScreen!(agent, text), file).toBe("approval");
      }
    }
  });

  it("claims nothing for a menu it does not recognise or an agent without a classifier", () => {
    expect(defaultAgentProbes.classifyBlockedScreen!("agy", loadStaticTuiFixture("agy", "login-prompt").screen)).toBeNull();
    expect(defaultAgentProbes.classifyBlockedScreen!("no-such-agent", loadStaticTuiFixture("claude", "question-single-select").screen)).toBeNull();
  });

  it("sets blocked_on in agent.list only while the dialog is on screen", async () => {
    let screen: string | null = "";
    const row = ["%9", "$0", "dev", "@0", "main", "0", "1", "/repo", "10", "/dev/pts/1", "claude", "Fix tests"].join(TMUX_FIELD_SEP);
    const client = createTmuxClient({
      snapshotCacheTtlMs: 0,
      hookStore: { stateDir: join(TUI_FIXTURES_DIR, "no-such-dir"), home: "/nonexistent", env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") return { stdout: `${row}\n`, stderr: "" };
        if (args[0] === "capture-pane") {
          if (screen === null) throw new Error("capture failed");
          return { stdout: screen, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async () => ({
        pane_id: "tmux:%9",
        shell_pid: 10,
        foreground_process_group_id: 4242,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: 4242, name: "claude", argv0: "claude", argv: ["claude"], cwd: "/repo" }],
      }),
    });
    const agent = async (next: string | null) => {
      screen = next;
      return (await client.agentList()).agents[0]!;
    };
    const question = await agent(loadStaticTuiFixture("claude", "question-single-select").screen);
    expect(question).toMatchObject({ agent_status: "blocked", blocked_on: "question" });
    // An unreadable screen keeps the status but proves nothing about the dialog.
    const unreadable = await agent(null);
    expect(unreadable.agent_status).toBe("blocked");
    expect(unreadable.blocked_on).toBeUndefined();
    expect(await agent(loadStaticTuiFixture("claude", "trust-prompt").screen)).toMatchObject({ agent_status: "blocked", blocked_on: "approval" });
    expect((await agent("done\n❯ ")).blocked_on).toBeUndefined();
  });
});

describe("notification wording", () => {
  const input = (over: Partial<NotifyPaneInput>): NotifyPaneInput => ({
    terminalId: "tmux:%1",
    sessionRef: { kind: "id", value: "s1" },
    status: "blocked",
    title: "Fix tests",
    cwd: "/repo/app",
    newlyFinishedUnseen: false,
    notificationsEnabled: true,
    ...over,
  });

  it.each<[BlockedOn | null | undefined, string, string]>([
    ["approval", "Fix tests needs approval", "Waiting for approval in app"],
    ["question", "Fix tests has a question", "Waiting for an answer in app"],
    [null, "Fix tests needs you", "Waiting for you in app"],
    [undefined, "Fix tests needs you", "Waiting for you in app"],
  ])("blockedOn %s -> %s, with the same key on every backend, local and remote", (blockedOn, title, body) => {
    for (const terminalId of ["tmux:%1", "rex:block:b1", "hc:t1", "hc:lab/t1"]) {
      const send = vi.fn(async (_input: PluginNotificationSendInput) => ({ status: "sent" as const, notificationId: "n" }));
      const notifier = createMuxNotifier({ send });
      notifier.observePane(input({ terminalId, status: "working" }));
      expect(notifier.observePane(input({ terminalId, blockedOn }))).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0]).toMatchObject({
        key: `mux:blocked:${terminalId}`,
        title,
        body: terminalId.includes("/") ? `${body} · lab` : body,
        data: { kind: "blocked" },
      });
    }
  });

  it("sends once per blocked episode, however late or often the classification changes", () => {
    const send = vi.fn(async (_input: PluginNotificationSendInput) => ({ status: "sent" as const, notificationId: "n" }));
    const notifier = createMuxNotifier({ send });
    notifier.observePane(input({ status: "working" }));
    expect(notifier.observePane(input({}))).toBe(true);
    for (const blockedOn of ["question", "approval", null, "question"] as const) {
      expect(notifier.observePane(input({ blockedOn }))).toBe(false);
    }
    expect(send).toHaveBeenCalledTimes(1);
    // The next episode is a new notification with the same key.
    notifier.observePane(input({ status: "working" }));
    expect(notifier.observePane(input({ blockedOn: "question" }))).toBe(true);
    expect(send.mock.calls.map(([sent]) => sent.key)).toEqual(["mux:blocked:tmux:%1", "mux:blocked:tmux:%1"]);
  });
});
