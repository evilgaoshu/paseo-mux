import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GuardedSendKeysResultSchema,
  PaneListResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  PingResultSchema,
  TabCreatedResultSchema,
  TabListResultSchema,
  WorkspaceCreatedResultSchema,
  WorkspaceListResultSchema,
} from "../server/backend/protocol.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { createAgentProbeTable } from "../server/backend/agent-probes.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { createTuiApprovalSupport } from "../server/harness/tui-approvals.js";
import type { ApprovalContext, PaneObservation } from "../server/harness/types.js";
import { launchAgent } from "../server/launch.js";
import { resetAgentInPane } from "../server/reset.js";
import { RestartError, restartAgent } from "../server/restart.js";
import { isPlainShellForeground, isShellProcess } from "../server/shell.js";
import { createTmuxClient, parseTmuxPaneId, parseTmuxWorkspaceId } from "../server/tmux/client.js";
import { createTmuxProcessInspector } from "../server/tmux/process.js";
import { expectNothingTypedOnceOnlyTheScriptIsLeft } from "./support/launch-script-smoke.js";
import { readTtyInputMode } from "../server/tmux/launch-settle.js";
import { createDirtyModeFakeCodex, DIRTY_FAKE_CODEX_READY } from "./support/dirty-mode-fake-agent.js";
import { expectGuardedShiftTab } from "./support/shift-tab-smoke.js";
import {
  launchTmuxReplayPane,
  loadRecordedTuiSequence,
  loadStaticTuiFixture,
  sequenceToReplayScript,
} from "./support/tui-replay.js";
import { owning } from "./support/origin-owner.js";

const execFileAsync = promisify(execFile);

async function waitForOutput(
  read: () => Promise<string>,
  needle: string,
  timeoutMs = 8000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    last = await read();
    if (last.includes(needle)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}

describe("TmuxClient real tmux integration smoke", () => {
  let smokeRoot: string;
  let tmuxTmpDir: string;
  let workDir: string;
  let prevTmuxTmpDir: string | undefined;
  let prevTmux: string | undefined;
  let prevZdotDir: string | undefined;

  beforeAll(async () => {
    smokeRoot = await realpath(await mkdtemp(join(tmpdir(), "paseo-tmux-smoke-")));
    // tmux puts its socket at $TMUX_TMPDIR/tmux-<uid>/default, and Unix socket paths are capped at 104 bytes on
    // macOS. os.tmpdir() there is a long /var/folders/... path, so keep the socket directory short under /tmp.
    tmuxTmpDir = await realpath(await mkdtemp("/tmp/pmx-"));
    workDir = await realpath(await mkdtemp(join(smokeRoot, "work-")));
    // Isolate zsh startup files (write a minimal .zshrc so zsh does not run host ~/.zshrc or zsh-newuser-install).
    const zdotDir = join(smokeRoot, "zdotdir");
    await mkdir(zdotDir, { recursive: true });
    await writeFile(join(zdotDir, ".zshrc"), "# isolated zshrc for tmux smoke tests\n", "utf8");

    prevTmuxTmpDir = process.env.TMUX_TMPDIR;
    prevTmux = process.env.TMUX;
    prevZdotDir = process.env.ZDOTDIR;
    process.env.TMUX_TMPDIR = tmuxTmpDir;
    process.env.ZDOTDIR = zdotDir;
    delete process.env.TMUX;
  });

  afterAll(async () => {
    try {
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
      delete cleanEnv.TMUX;
      await execFileAsync("tmux", ["kill-server"], {
        env: cleanEnv,
        timeout: 5000,
      });
    } catch {
      // Server may already be stopped when the last session closed.
    }

    if (prevTmuxTmpDir === undefined) delete process.env.TMUX_TMPDIR;
    else process.env.TMUX_TMPDIR = prevTmuxTmpDir;

    if (prevTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = prevTmux;

    if (prevZdotDir === undefined) delete process.env.ZDOTDIR;
    else process.env.ZDOTDIR = prevZdotDir;

    if (smokeRoot) {
      await rm(smokeRoot, { recursive: true, force: true });
    }
    if (tmuxTmpDir) {
      await rm(tmuxTmpDir, { recursive: true, force: true });
    }
  });

  it("exercises workspace/tab/pane lifecycle, text/key/bracketed I/O, process inspection, and observer against real tmux", async () => {
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
    });

    // 1. Installed with no running server yet
    const initialStatus = await client.tmuxStatus();
    expect(initialStatus.installed).toBe(true);
    expect(initialStatus.running).toBe(false);
    expect(initialStatus.sessions).toBe(0);
    expect(initialStatus.version).toBeTruthy();

    const ping = PingResultSchema.parse(await client.ping());
    expect(ping.type).toBe("pong");
    expect(ping.capabilities).toMatchObject({ backend: "tmux", running: false, sessions: 0 });
    expect((await client.listPanes()).panes).toEqual([]);
    expect((await client.agentList()).agents).toEqual([]);

    // 2. Create workspace (real tmux new-session)
    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "smoke" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const rootPaneId = createdWs.root_pane.pane_id;
    expect(workspaceId).toMatch(/^tmux:ws:\$\d+$/);
    expect(rootPaneId).toMatch(/^tmux:%\d+$/);

    const runningStatus = await client.tmuxStatus();
    expect(runningStatus).toMatchObject({ installed: true, running: true, sessions: 1 });

    const workspaces = WorkspaceListResultSchema.parse(await client.listWorkspaces());
    expect(workspaces.workspaces).toHaveLength(1);
    expect(workspaces.workspaces[0]).toMatchObject({
      workspace_id: workspaceId,
      label: "smoke",
      pane_count: 1,
      tab_count: 1,
    });

    // 3. Create second tab (real tmux new-window)
    const createdTab = TabCreatedResultSchema.parse(
      await client.createTab({ workspaceId, cwd: workDir, label: "second" }),
    );
    const secondTabId = createdTab.tab.tab_id;
    expect(secondTabId).toMatch(/^tmux:tab:@\d+$/);

    const tabs = TabListResultSchema.parse(await client.listTabs());
    expect(tabs.tabs).toHaveLength(2);

    const panes = PaneListResultSchema.parse(await client.listPanes());
    expect(panes.panes).toHaveLength(2);
    expect(panes.panes.map((p) => p.pane_id)).toContain(rootPaneId);

    // 4. Send literal text + Enter key and read output via capture-pane
    await client.sendText(rootPaneId, "printf '%s%s\\n' PASEO_TMUX_ SMOKE_OK", {}, false);
    await client.paneSendKeys(rootPaneId, ["Enter"]);

    const literalOut = await waitForOutput(async () => {
      const read = PaneReadResultSchema.parse(
        await client.readPane(rootPaneId, { source: "recent", lines: 50 }),
      );
      return read.read.text;
    }, "PASEO_TMUX_SMOKE_OK");
    expect(literalOut).toContain("PASEO_TMUX_SMOKE_OK");

    // 5. Send bracketed paste (set-buffer + paste-buffer -p -d) + Enter and verify execution
    await client.sendText(rootPaneId, "printf '%s%s\\n' PASEO_BRACKET_ PASTE_OK", {}, true);
    await client.paneSendKeys(rootPaneId, ["Enter"]);

    const bracketedOut = await waitForOutput(async () => {
      const read = PaneReadResultSchema.parse(
        await client.readPane(rootPaneId, { source: "recent", lines: 50 }),
      );
      return read.read.text;
    }, "PASEO_BRACKET_PASTE_OK");
    expect(bracketedOut).toContain("PASEO_BRACKET_PASTE_OK");

    // 6. Real OS process inspection for the live tmux pane
    const procResult = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(rootPaneId));
    expect(procResult.process_info.pane_id).toBe(rootPaneId);
    expect(procResult.process_info.shell_pid).toBeGreaterThan(0);
    expect(procResult.process_info.foreground_processes.length).toBeGreaterThan(0);

    // 7. Observer subscription emits observer.connected against real tmux
    const sub = client.subscribe([{ type: "pane.updated" }], { pollMs: 100 });
    try {
      const iter = sub[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);
      expect(first.value?.event).toBe("observer.connected");
    } finally {
      sub.close();
    }

    // 8. Close tab and workspace cleanly
    await client.closeTab(secondTabId);
    expect((await client.listTabs()).tabs).toHaveLength(1);

    await client.closeWorkspace(workspaceId);
    const finalStatus = await client.tmuxStatus();
    expect(finalStatus).toMatchObject({ installed: true, running: false, sessions: 0 });
  }, 20_000);

  it("guards prompt delivery against drafts, dim placeholders, lexical hazards, popups, and /cost against real tmux", async () => {
    // The split path re-checks `agent.get` before writing, so the fake TUI must be detected as Claude Code: match the
    // node process running it (tmux's `pane_current_command` fallback reports only `node`).
    const fakeClaudeProbes = createAgentProbeTable([
      {
        kind: "claude",
        isProcess: (proc) =>
          proc.foreground_processes.some(
            (p) =>
              p.pid === proc.foreground_process_group_id &&
              [p.name, p.argv0 ?? "", p.cmdline ?? ""].some(
                (value) => value.includes("fake-claude-tui.mjs") || /(?:^|\/)node$/.test(value),
              ),
          ),
      },
    ]);
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-guards"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
      probes: fakeClaudeProbes,
    });

    const fakeTuiPath = join(workDir, "fake-claude-tui.mjs");
    const logPath = join(workDir, "submitted.log");
    await writeFile(logPath, "", "utf8");
    await writeFile(
      fakeTuiPath,
      [
        'import { appendFileSync } from "node:fs";',
        "const logFile = process.argv[2];",
        'let buf = "";',
        'const rule = "\\x1b[38;5;244m" + "─".repeat(48) + "\\x1b[39m";',
        "const render = () => {",
        '  const above = ["Fake Claude Code TUI", ""];',
        '  if (buf === "/cost") {',
        '    above.push("  ❯ /usage (cost)   Show session cost and usage", "    /context        Show context usage");',
        "  } else if (buf.includes(\"#popup\")) {",
        '    above.push("    + src/foo.ts", "    + src/foobar.ts");',
        "  }",
        '  const inputLine = buf.length === 0 ? "\\x1b[39m❯ \\x1b[2mReview uncommitted changes for edge cases\\x1b[0m" : "\\x1b[39m❯ " + buf;',
        '  const lines = [...above, rule, inputLine, rule, "  ? for shortcuts"];',
        '  process.stdout.write("\\x1b[2J\\x1b[H" + lines.join("\\n") + "\\n");',
        "};",
        "process.stdin.setRawMode(true);",
        'process.stdin.setEncoding("utf8");',
        "render();",
        'process.stdin.on("data", (chunk) => {',
        '  const cleaned = chunk.replace(/\\x1b\\[20[01]~/g, "");',
        "  for (const ch of cleaned) {",
        '    if (ch === "\\x03") process.exit(0);',
        '    else if (ch === "\\x15") buf = "";',
        '    else if (ch === "\\r" || ch === "\\n") { appendFileSync(logFile, buf + "\\n", "utf8"); buf = ""; }',
        '    else if (ch === "\\x7f" || ch === "\\x08") buf = buf.slice(0, -1);',
        '    else if (ch >= " ") buf += ch;',
        "  }",
        "  render();",
        "});",
      ].join("\n"),
      "utf8",
    );

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "guards" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const paneId = createdWs.root_pane.pane_id;
    const readVisible = async () =>
      PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;

    try {
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(fakeTuiPath)} ${JSON.stringify(logPath)}`;
      await client.sendText(paneId, cmd, {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);

      const readyScreen = await waitForOutput(readVisible, "? for shortcuts");
      expect(readyScreen).toContain("Fake Claude Code TUI");
      // Confirm the arbitrary dim placeholder is visible on screen (must be treated as empty via `capture-pane -p -e`).
      expect(readyScreen).toContain("Review uncommitted changes for edge cases");

      // Wait until pane process info reports our foreground node process group PID.
      let fgPid = 0;
      const pidDeadline = Date.now() + 5000;
      while (Date.now() < pidDeadline) {
        const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        const candidate = proc.foreground_process_group_id ?? 0;
        if (candidate > 0 && candidate !== (proc.shell_pid ?? 0)) {
          fgPid = candidate;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(fgPid).toBeGreaterThan(0);

      const target = {
        pid: fgPid,
        ref: null,
        instanceId: `${fgPid}:smoke`,
        paneId,
        terminalId: paneId,
        agentKind: "claude",
      };
      const signal = new AbortController().signal;
      const request = client.request.bind(client);
      const capabilities = client.capabilities.bind(client);

      // 1. ANSI-styled real draft present in tmux pane -> rejected, nothing written
      await client.sendText(paneId, "leftover draft", {}, false);
      await waitForOutput(readVisible, "leftover draft");

      const draftResult = await claudeAdapter.submitPrompt(target, "should not write", {
        signal,
        request,
        capabilities,
        promptSettleMs: 150,
      });
      expect(draftResult.type).toBe("rejected");
      if (draftResult.type === "rejected") {
        expect(draftResult.message).toContain("leftover draft");
      }
      const afterDraftScreen = await readVisible();
      expect(afterDraftScreen).toContain("leftover draft");
      expect(afterDraftScreen).not.toContain("should not write");
      expect(await readFile(logPath, "utf8")).toBe("");

      // Clear draft with Ctrl+U -> arbitrary dim placeholder returns
      await client.paneSendKeys(paneId, ["ctrl+u"]);
      await waitForOutput(readVisible, "Review uncommitted changes for edge cases");

      // 2. Trailing @word on tmux -> rejected pre-send via lexical check (nothing written!)
      const atResult = await claudeAdapter.submitPrompt(target, "inspect @foo", {
        signal,
        request,
        capabilities,
        promptSettleMs: 150,
      });
      expect(atResult.type).toBe("rejected");
      if (atResult.type === "rejected") {
        expect(atResult.message).toContain("@foo");
      }
      expect(await readVisible()).not.toContain("inspect @foo");
      expect(await readFile(logPath, "utf8")).toBe("");

      // 3. Post-paste unexpected completion popup -> written_not_submitted, NO Enter sent
      const popupResult = await claudeAdapter.submitPrompt(target, "trigger #popup", {
        signal,
        request,
        capabilities,
        promptSettleMs: 150,
      });
      expect(popupResult.type).toBe("written_not_submitted");
      if (popupResult.type === "written_not_submitted") {
        expect(popupResult.message).toContain("completion menu");
      }
      const afterPopupScreen = await readVisible();
      expect(afterPopupScreen).toContain("trigger #popup");
      expect(afterPopupScreen).toContain("src/foo.ts");
      expect(await readFile(logPath, "utf8")).toBe("");

      // Clear unsent text with Ctrl+U
      await client.paneSendKeys(paneId, ["ctrl+u"]);
      await waitForOutput(readVisible, "Review uncommitted changes for edge cases");

      // 4. Standalone /cost with above-box slash popup -> accepted & submitted!
      const costResult = await claudeAdapter.submitPrompt(target, "/cost", {
        signal,
        request,
        capabilities,
        promptSettleMs: 150,
      });
      expect(costResult).toEqual({ type: "accepted" });
      await waitForOutput(() => readFile(logPath, "utf8"), "/cost");
      await waitForOutput(readVisible, "Review uncommitted changes for edge cases");

      // 5. Empty input box (with arbitrary dim placeholder) + normal prompt -> accepted via pane.guarded_send_keys
      const okResult = await claudeAdapter.submitPrompt(target, "hello from smoke", {
        signal,
        request,
        capabilities,
        promptSettleMs: 150,
      });
      expect(okResult).toEqual({ type: "accepted" });

      await waitForOutput(() => readFile(logPath, "utf8"), "hello from smoke");
      await waitForOutput(readVisible, "Review uncommitted changes for edge cases");

      // 6. Tmux steer fallback (`agent.prompt`) rejects a stale foreground PID without writing, then accepts the live PID.
      const wrongPidSteer = await claudeAdapter.submitPrompt(
        { ...target, pid: fgPid + 1 },
        "wrong pid steer",
        {
          delivery: "steer",
          signal,
          request,
          capabilities,
          promptSettleMs: 150,
        },
      );
      expect(wrongPidSteer).toEqual({
        type: "rejected",
        message: "The foreground process in the terminal changed; input was not sent",
      });
      expect(await readVisible()).not.toContain("wrong pid steer");
      expect(await readFile(logPath, "utf8")).not.toContain("wrong pid steer");

      const okSteer = await claudeAdapter.submitPrompt(target, "steer from smoke", {
        delivery: "steer",
        signal,
        request,
        capabilities,
        promptSettleMs: 150,
      });
      expect(okSteer).toEqual({ type: "accepted" });

      const submittedLog = await waitForOutput(() => readFile(logPath, "utf8"), "steer from smoke");
      expect(submittedLog.trim().split("\n")).toEqual(["/cost", "hello from smoke", "steer from smoke"]);
    } finally {
      await client.closeWorkspace(workspaceId).catch(() => undefined);
      client.dispose();
    }
  }, 20_000);

  it("replays recorded interactive trust-prompt sequences inside a real tmux PTY with 150ms redraw windows", async () => {
    const replayProbes = (kind: "claude" | "codex") =>
      createAgentProbeTable([
        {
          kind,
          isProcess: (proc) =>
            proc.foreground_processes.some(
              (p) =>
                p.pid === proc.foreground_process_group_id &&
                [p.name, p.argv0 ?? "", p.cmdline ?? ""].some(
                  (value) => value.includes("tui-replay-pty.mjs") || /(?:^|\/)node$/.test(value),
                ),
            ),
        },
      ]);

    // 1. Claude Code recorded trust-prompt-allow: two-step verified Down -> Enter with 150ms redraw windows.
    const claudeClient = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-replay-claude"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
      probes: replayProbes("claude"),
    });
    const claudeSeq = loadRecordedTuiSequence("claude", "trust-prompt-allow");
    const claudeScript = sequenceToReplayScript(claudeSeq, {
      1: { redrawDelayMs: 150 },
      2: {
        redrawDelayMs: 150,
        transientScreens: ["Loading workspace...\n⠋ redrawing"],
      },
    });
    const claudeReplay = await launchTmuxReplayPane(claudeClient, claudeScript, {
      workDir,
      readyNeedle: "Trust this folder?",
      label: "replay-claude",
    });
    try {
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: claudeReplay.paneId,
        paneId: () => claudeReplay.paneId,
        request: claudeClient.request.bind(claudeClient),
        signal: controller.signal,
      };
      const support = createTuiApprovalSupport({ label: "Claude Code", harness: "claude" });
      const blockedCtx: ApprovalContext = { pane, status: "blocked" };

      const snap1 = await support.snapshotApprovals!(claudeReplay.target, null, controller.signal, blockedCtx);
      expect(snap1).not.toBe("unsupported");
      if (snap1 === "unsupported") return;
      expect(snap1.pending).toHaveLength(1);
      const pending = snap1.pending[0]!;
      expect(pending.kind).toBe("tool");
      if (pending.kind === "tool") {
        expect(pending.title).toBe("Claude Code: Trust this folder?");
      }

      // Allow must send Down, wait through the 150ms PTY redraw to verify "Yes, I trust this folder", then send Enter.
      const resolved = await support.resolveApproval!(
        claudeReplay.target,
        pending.id,
        { type: "allow" },
        controller.signal,
        blockedCtx,
      );
      expect(resolved).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes, I trust this folder", optionScope: "persistent" },
      });

      // Poll immediately during the 150ms post-Enter redraw window while status is still "blocked": ZERO duplicate popup.
      const midRedraw = await support.snapshotApprovals!(claudeReplay.target, 1, controller.signal, blockedCtx);
      expect(midRedraw !== "unsupported" && midRedraw.pending).toEqual([]);

      // Wait for the real tmux PTY to finish rendering the recorded post-trust idle frame.
      const idleScreen = await waitForOutput(claudeReplay.readVisible, "Claude Code v");
      expect(idleScreen).toContain("manual mode on");
      expect(idleScreen).not.toMatch(/Is this a project you created or one you trust\?|Trust this folder\?/i);

      const keyEvents = (await claudeReplay.readKeyLog()).filter((e) => e.type === "key").map((e) => e.key);
      expect(keyEvents).toEqual(["down", "enter"]);
    } finally {
      await claudeReplay.close();
      claudeClient.dispose();
    }

    // 2. Codex recorded trust-prompt-allow: single Enter advances past prompt into real idle composer.
    const codexClient = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-replay-codex"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
      probes: replayProbes("codex"),
    });
    const codexSeq = loadRecordedTuiSequence("codex", "trust-prompt-allow");
    const codexScript = sequenceToReplayScript(codexSeq, {
      1: { redrawDelayMs: 150 },
    });
    const codexReplay = await launchTmuxReplayPane(codexClient, codexScript, {
      workDir,
      readyNeedle: "Trust this folder?",
      label: "replay-codex",
    });
    try {
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: codexReplay.paneId,
        paneId: () => codexReplay.paneId,
        request: codexClient.request.bind(codexClient),
        signal: controller.signal,
      };
      const support = createTuiApprovalSupport({ label: "Codex", harness: "codex" });
      const blockedCtx: ApprovalContext = { pane, status: "blocked" };

      const snap = await support.snapshotApprovals!(codexReplay.target, null, controller.signal, blockedCtx);
      expect(snap).not.toBe("unsupported");
      if (snap === "unsupported") return;
      expect(snap.pending).toHaveLength(1);
      expect(
        await support.resolveApproval!(codexReplay.target, snap.pending[0]!.id, { type: "allow" }, controller.signal, blockedCtx),
      ).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Trust and continue", optionScope: "persistent" },
      });

      // Poll during the 150ms redraw window -> zero duplicate popup.
      const duringRedraw = await support.snapshotApprovals!(codexReplay.target, 1, controller.signal, blockedCtx);
      expect(duringRedraw !== "unsupported" && duringRedraw.pending).toEqual([]);

      const idleScreen = await waitForOutput(codexReplay.readVisible, "Ask Codex to do anything");
      expect(idleScreen).toContain("Ask Codex to do anything");
      expect(idleScreen).not.toContain("Trust this folder?");

      const keyEvents = (await codexReplay.readKeyLog()).filter((e) => e.type === "key").map((e) => e.key);
      expect(keyEvents).toEqual(["enter"]);
    } finally {
      await codexReplay.close();
      codexClient.dispose();
    }

    // 3. Real tmux PTY with live animated spinner + ---/===/unified diff preview: approves cleanly without dialog_changed livelock (#154).
    const spinClient = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-replay-spin"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
      probes: replayProbes("claude"),
    });
    const claudeIdle = loadStaticTuiFixture("claude", "idle").screen;
    const renderSpinningDiffDialog = (spinner: string, tick: number) =>
      [
        `${spinner} Running background status check (${tick}s)`,
        "────────────────────────────────────────────────────────────────────────────────",
        " Bash command",
        "   git apply <<'EOF'",
        "   ---",
        "   ===",
        "   --- a/src/app.ts",
        "   +++ b/src/app.ts",
        "   @@ -1,2 +1,3 @@",
        "   +console.log('ok');",
        "   EOF",
        "",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. Yes, and always allow",
        "   3. No",
        " tab to amend · esc to cancel",
      ].join("\n");
    const spinFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴"].map((glyph, i) => renderSpinningDiffDialog(glyph, i + 1));
    const spinReplay = await launchTmuxReplayPane(
      spinClient,
      {
        agent: "claude",
        label: "Claude Code",
        steps: [
          {
            label: "spinning-diff-approval",
            screen: spinFrames[0]!,
            backgroundFrames: spinFrames,
            backgroundIntervalMs: 35,
            status: "blocked",
          },
          {
            label: "after-enter",
            expectKeys: ["enter"],
            redrawDelayMs: 120,
            screen: claudeIdle,
            status: "idle",
          },
        ],
      },
      {
        workDir,
        readyNeedle: "Do you want to proceed?",
        label: "replay-spin",
      },
    );
    try {
      const controller = new AbortController();
      const pane: PaneObservation = {
        terminalId: spinReplay.paneId,
        paneId: () => spinReplay.paneId,
        request: spinClient.request.bind(spinClient),
        signal: controller.signal,
      };
      const support = createTuiApprovalSupport({ label: "Claude Code", harness: "claude" });
      const blockedCtx: ApprovalContext = { pane, status: "blocked" };

      const snap = await support.snapshotApprovals!(spinReplay.target, null, controller.signal, blockedCtx);
      expect(snap).not.toBe("unsupported");
      if (snap === "unsupported") return;
      expect(snap.pending).toHaveLength(1);
      // Let the live PTY spinner tick several frames before resolving.
      await new Promise((r) => setTimeout(r, 120));
      expect(
        await support.resolveApproval!(spinReplay.target, snap.pending[0]!.id, { type: "allow" }, controller.signal, blockedCtx),
      ).toMatchObject({
        type: "resolved",
        outcome: { outcome: "approved", optionLabel: "Yes", optionScope: "once" },
      });

      const idleScreen = await waitForOutput(spinReplay.readVisible, "? for shortcuts");
      expect(idleScreen).toContain("? for shortcuts");
      const keyEvents = (await spinReplay.readKeyLog()).filter((e) => e.type === "key").map((e) => e.key);
      expect(keyEvents).toEqual(["enter"]);
    } finally {
      await spinReplay.close();
      spinClient.dispose();
    }
  }, 25_000);

  it("rejects non-enterable (chmod 000) directories via invalid_cwd and detects real tmux $HOME fallback via cwd_mismatch (#193)", async () => {
    if (process.getuid?.() === 0) return;
    const noExecDir = join(smokeRoot, "noexec-dir");
    await mkdir(noExecDir, { recursive: true });
    await chmod(noExecDir, 0o000);

    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-noexec"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
    });

    let validWorkspaceId: string | null = null;
    try {
      // 1. Default directory check fails early with `invalid_cwd` without touching tmux.
      await expect(
        launchAgent(
          { request: (method, params, opts) => client.request(method, params, opts) },
          claudeAdapter,
          { cwd: noExecDir, env: {}, mcpServers: {}, settings: {}, persist: false },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "invalid_cwd" });
      expect((await client.listWorkspaces()).workspaces).toEqual([]);

      // 2. Even if checkDirectory is bypassed (e.g. TOCTOU race), real tmux silently falls back to $HOME while
      //    echoing `noExecDir` in `#{session_path}`. TmuxLayout must observe `#{pane_current_path}` so launchAgent
      //    raises `cwd_mismatch` and closes the leaked workspace.
      await expect(
        launchAgent(
          {
            request: (method, params, opts) => client.request(method, params, opts),
            checkDirectory: async () => undefined,
          },
          claudeAdapter,
          { cwd: noExecDir, env: {}, mcpServers: {}, settings: {}, persist: false },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "cwd_mismatch" });
      expect((await client.listWorkspaces()).workspaces).toEqual([]);

      // 3. Same fallback detection for `createTab` inside an existing workspace: `cwd_mismatch` fires and closes
      //    only the leaked tab while keeping the existing workspace intact.
      const ws = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: workDir, label: "valid-ws" }));
      validWorkspaceId = ws.workspace.workspace_id;
      expect((await client.listTabs()).tabs).toHaveLength(1);

      await expect(
        launchAgent(
          {
            request: (method, params, opts) => client.request(method, params, opts),
            checkDirectory: async () => undefined,
          },
          claudeAdapter,
          {
            cwd: noExecDir,
            env: {},
            mcpServers: {},
            settings: {},
            persist: false,
            providerOptions: { muxWorkspaceId: validWorkspaceId },
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "cwd_mismatch" });
      expect((await client.listTabs()).tabs).toHaveLength(1);
    } finally {
      if (validWorkspaceId) {
        await client.closeWorkspace(validWorkspaceId).catch(() => undefined);
      }
      client.dispose();
      await chmod(noExecDir, 0o700).catch(() => undefined);
      await rm(noExecDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 20_000);

  it("refuses agentPrompt, guardedSendKeys, and sendText while a real tmux pane is in copy-mode without cancelling it, and lets raw paneSendKeys exit copy-mode (#193)", async () => {
    const fakeClaudeProbes = createAgentProbeTable([
      {
        kind: "claude",
        isProcess: (proc) =>
          proc.foreground_processes.some(
            (p) =>
              p.pid === proc.foreground_process_group_id &&
              [p.name, p.argv0 ?? "", p.cmdline ?? ""].some(
                (value) => value.includes("fake-copy-mode-tui.mjs") || /(?:^|\/)node$/.test(value),
              ),
          ),
      },
    ]);
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-copy-mode"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
      snapshotCacheTtlMs: 0,
      probes: fakeClaudeProbes,
    });

    const fakeTuiPath = join(workDir, "fake-copy-mode-tui.mjs");
    const logPath = join(workDir, "copy-mode-submitted.log");
    await writeFile(logPath, "", "utf8");
    await writeFile(
      fakeTuiPath,
      [
        'import { appendFileSync } from "node:fs";',
        "const logFile = process.argv[2];",
        'let buf = "";',
        'const rule = "\\x1b[38;5;244m" + "─".repeat(48) + "\\x1b[39m";',
        "const render = () => {",
        '  const inputLine = buf.length === 0 ? "\\x1b[39m❯ \\x1b[2mAsk anything\\x1b[0m" : "\\x1b[39m❯ " + buf;',
        '  process.stdout.write("\\x1b[2J\\x1b[H" + ["Fake Copy-Mode TUI", "", rule, inputLine, rule, "  ? for shortcuts"].join("\\n") + "\\n");',
        "};",
        "process.stdin.setRawMode(true);",
        'process.stdin.setEncoding("utf8");',
        "render();",
        'process.stdin.on("data", (chunk) => {',
        '  const cleaned = chunk.replace(/\\x1b\\[20[01]~/g, "");',
        "  for (const ch of cleaned) {",
        '    if (ch === "\\x03") process.exit(0);',
        '    else if (ch === "\\r" || ch === "\\n") { appendFileSync(logFile, buf + "\\n", "utf8"); buf = ""; }',
        '    else if (ch >= " ") buf += ch;',
        "  }",
        "  render();",
        "});",
      ].join("\n"),
      "utf8",
    );

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "copy-mode" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const paneId = createdWs.root_pane.pane_id;
    const rawPaneId = parseTmuxPaneId(paneId)!;
    const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
    delete tmuxEnv.TMUX;

    const readPaneInMode = async (): Promise<string> => {
      const { stdout } = await execFileAsync("tmux", ["display-message", "-p", "-t", rawPaneId, "#{pane_in_mode}"], {
        env: tmuxEnv,
        timeout: 5000,
      });
      return stdout.trim();
    };
    const readVisible = async () =>
      PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;

    try {
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(fakeTuiPath)} ${JSON.stringify(logPath)}`;
      await client.sendText(paneId, cmd, {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);

      const readyScreen = await waitForOutput(readVisible, "? for shortcuts");
      expect(readyScreen).toContain("Fake Copy-Mode TUI");

      let fgPid = 0;
      const pidDeadline = Date.now() + 5000;
      while (Date.now() < pidDeadline) {
        const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        const candidate = proc.foreground_process_group_id ?? 0;
        if (candidate > 0 && candidate !== (proc.shell_pid ?? 0)) {
          fgPid = candidate;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(fgPid).toBeGreaterThan(0);

      const expectedHash = hashGuardedScreen(await readVisible());

      // Enter real tmux copy-mode on the pane.
      await execFileAsync("tmux", ["copy-mode", "-t", rawPaneId], { env: tmuxEnv, timeout: 5000 });
      expect(await readPaneInMode()).toBe("1");

      // 1. agentPrompt refuses with agent_not_ready without cancelling copy-mode or writing input
      await expect(client.agentPrompt({ target: paneId, text: "blocked prompt" })).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(/copy-mode/i),
      });

      // 2. guardedSendKeys refuses with rejected even though capture-pane still matches expectedHash
      const guarded = GuardedSendKeysResultSchema.parse(
        await client.guardedSendKeys(paneId, expectedHash, ["enter"], { expectedPid: fgPid }),
      );
      expect(guarded).toMatchObject({
        type: "rejected",
        mode: "best-effort",
        code: "unavailable",
        message: expect.stringMatching(/copy-mode/i),
      });

      // 3. sendText (literal & bracketed) refuses with a descriptive Error
      await expect(client.sendText(paneId, "blocked literal", {}, false)).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(/copy-mode/i),
      });
      await expect(client.sendText(paneId, "blocked bracketed", {}, true)).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(/copy-mode/i),
      });

      // 3b. Guarded paneSendKeys (used by Stop fallback and pre-SIGTERM restart checks) also refuses copy-mode
      await expect(
        client.paneSendKeys(paneId, ["esc"], { checkWritable: true, expectedPid: fgPid }),
      ).rejects.toMatchObject({
        code: "agent_not_ready",
        message: expect.stringMatching(/copy-mode/i),
      });

      // Copy-mode must still be active and zero input delivered to the TUI.
      expect(await readPaneInMode()).toBe("1");
      expect(await readFile(logPath, "utf8")).toBe("");

      // 4. Raw paneSendKeys still works so a user can send `q` to exit copy-mode manually.
      await client.paneSendKeys(paneId, ["q"]);
      const modeAfterQuit = await waitForOutput(readPaneInMode, "0", 5000);
      expect(modeAfterQuit).toBe("0");

      // 5. Once copy-mode is exited, agentPrompt delivers cleanly.
      await client.agentPrompt({ target: paneId, text: "delivered after copy-mode" });
      const submitted = await waitForOutput(() => readFile(logPath, "utf8"), "delivered after copy-mode");
      expect(submitted.trim()).toBe("delivered after copy-mode");
    } finally {
      await client.closeWorkspace(workspaceId).catch(() => undefined);
      client.dispose();
    }
  }, 20_000);

  it("delivers one guarded shift+tab as a back-tab, and none for a stale screen or another PID (#589)", async () => {
    const client = createTmuxClient({ hookStore: { stateDir: join(smokeRoot, "hooks-shift-tab"), home: smokeRoot, env: {} }, observerPollMs: 100 });
    try {
      await expectGuardedShiftTab(client, workDir);
    } finally {
      client.dispose();
    }
  }, 30_000);

  it("refuses restartAgent on direct-launch and sh -c wrapper tmux panes while keeping the process and pane alive", async () => {
    const claudeDir = join(workDir, "claude");
    await mkdir(claudeDir, { recursive: true });
    const fakeAgentPath = join(claudeDir, "cli.mjs");
    await writeFile(
      fakeAgentPath,
      [
        'const rule = "─".repeat(60);',
        'process.stdout.write("\\x1b]7501;app=claude:state=idle\\x1b\\\\");',
        'process.stdout.write(["Fake Direct Claude", "", rule, "❯ ", rule, "  ? for shortcuts"].join("\\n") + "\\n");',
        "setInterval(() => {}, 10_000);",
      ].join("\n") + "\n",
      "utf8",
    );

    const probes = createAgentProbeTable([
      {
        kind: "claude",
        appHints: ["claude-code"],
        isProcess: (proc) => claudeAdapter.isOccupant(proc),
      },
    ]);
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-direct-restart"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      snapshotCacheTtlMs: 0,
      probes,
    });

    const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
    delete tmuxEnv.TMUX;
    const sessionUuid = "11111111-2222-4333-8444-555555555555";
    const createdWorkspaces: string[] = [];

    const waitForReadyAgent = async (paneId: string) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const listed = await client.agentList();
        const agent = listed.agents.find((a) => a.pane_id === paneId);
        if (agent && agent.agent === "claude" && agent.agent_status === "idle" && agent.agent_session?.value === sessionUuid) {
          return agent;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting for fake claude agent in ${paneId}`);
    };

    try {
      // 1. Direct-launch pane (no outer shell): pane_pid === foreground_process_group_id
      const { stdout: directOut } = await execFileAsync(
        "tmux",
        [
          "new-session",
          "-d",
          "-s",
          "direct-restart",
          "-c",
          workDir,
          "-P",
          "-F",
          "#{session_id}\t#{pane_id}",
          "--",
          process.execPath,
          fakeAgentPath,
          "--resume",
          sessionUuid,
        ],
        { env: tmuxEnv, timeout: 5000 },
      );
      const [directWsRaw, directPaneRaw] = directOut.trim().split("\t");
      const directWsId = `tmux:ws:${directWsRaw}`;
      const directPaneId = `tmux:${directPaneRaw}`;
      createdWorkspaces.push(directWsId);

      await waitForReadyAgent(directPaneId);
      const directProc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(directPaneId)).process_info;
      expect(directProc.shell_pid).toBeGreaterThan(0);
      expect(directProc.shell_pid).toBe(directProc.foreground_process_group_id);
      const directPid = directProc.foreground_process_group_id!;

      const directErr = await restartAgent(
        { request: client.request.bind(client) },
        claudeAdapter,
        { terminalId: directPaneId, paneId: directPaneId },
      ).catch((e: unknown) => e);
      expect(directErr).toBeInstanceOf(RestartError);
      expect(String(directErr)).toMatch(/running directly as the pane's root process.*close the pane/);

      // Process and pane MUST still be alive!
      expect(() => process.kill(directPid, 0)).not.toThrow();
      expect((await client.listPanes()).panes.some((p) => p.pane_id === directPaneId)).toBe(true);

      // 2. Wrapper root process (`sh -c 'set -m; ...; true'` enables job control so node owns its own foreground pgrp while sh -c stays root)
      const shellCmd = `set -m; ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAgentPath)} --resume ${sessionUuid}; true`;
      const { stdout: wrapperOut } = await execFileAsync(
        "tmux",
        [
          "new-session",
          "-d",
          "-s",
          "wrapper-restart",
          "-c",
          workDir,
          "-P",
          "-F",
          "#{session_id}\t#{pane_id}",
          "--",
          "/bin/sh",
          "-c",
          shellCmd,
        ],
        { env: tmuxEnv, timeout: 5000 },
      );
      const [wrapperWsRaw, wrapperPaneRaw] = wrapperOut.trim().split("\t");
      const wrapperWsId = `tmux:ws:${wrapperWsRaw}`;
      const wrapperPaneId = `tmux:${wrapperPaneRaw}`;
      createdWorkspaces.push(wrapperWsId);

      await waitForReadyAgent(wrapperPaneId);
      const wrapperProc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(wrapperPaneId)).process_info;
      expect(wrapperProc.shell_pid).toBeGreaterThan(0);
      expect(wrapperProc.foreground_process_group_id).toBeGreaterThan(0);
      expect(wrapperProc.shell_pid).not.toBe(wrapperProc.foreground_process_group_id);
      const wrapperAgentPid = wrapperProc.foreground_process_group_id!;

      const wrapperErr = await restartAgent(
        { request: client.request.bind(client) },
        claudeAdapter,
        { terminalId: wrapperPaneId, paneId: wrapperPaneId },
      ).catch((e: unknown) => e);
      expect(wrapperErr).toBeInstanceOf(RestartError);
      expect(String(wrapperErr)).toMatch(/root process is not an interactive shell.*close the pane/);

      // Process and pane MUST still be alive!
      expect(() => process.kill(wrapperAgentPid, 0)).not.toThrow();
      expect((await client.listPanes()).panes.some((p) => p.pane_id === wrapperPaneId)).toBe(true);
    } finally {
      for (const wsId of createdWorkspaces) {
        await client.closeWorkspace(wsId).catch(() => undefined);
      }
      client.dispose();
    }
  }, 20_000);

  it("reads the terminal input mode and reports an agent that exits without reading input as exited, not ready", async () => {
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-early-exit"), home: smokeRoot, env: {} },
      snapshotCacheTtlMs: 0,
    });
    const binDir = await mkdtemp(join(smokeRoot, "bin-"));
    const cwd = await realpath(await mkdtemp(join(smokeRoot, "early-exit-")));
    const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
    delete tmuxEnv.TMUX;
    const holder = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: workDir, label: "holder" }));
    const tmux = (...args: string[]) => execFileAsync("tmux", args, { env: tmuxEnv, timeout: 5000 });
    const ttyOf = async (paneId: string) =>
      (await tmux("display-message", "-p", "-t", parseTmuxPaneId(paneId)!, "#{pane_tty}")).stdout.trim();
    const modeBecomes = async (tty: string, mode: string) => {
      for (const end = Date.now() + 5000; Date.now() < end; ) {
        if ((await readTtyInputMode(tty)) === mode) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    try {
      const tty = await ttyOf(holder.root_pane.pane_id);
      const readHolderVisible = async () =>
        PaneReadResultSchema.parse(await client.readPane(holder.root_pane.pane_id, { source: "visible", stripAnsi: true })).read.text;
      // Wait for user shell startup files (e.g. a slow ~/.zshrc) so `modeBecomes(tty, "line")` observes `sleep 2`
      // and startup latency does not eat into `modeBecomes(tty, "raw")`'s timeout.
      await client.sendText(holder.root_pane.pane_id, "printf '%s%s\\n' PASEO_TTY_ READY; sleep 2; stty raw; sleep 30", {}, false);
      await client.paneSendKeys(holder.root_pane.pane_id, ["Enter"]);
      expect(await waitForOutput(readHolderVisible, "PASEO_TTY_READY")).toContain("PASEO_TTY_READY");
      expect(await modeBecomes(tty, "line")).toBe(true);
      expect(await modeBecomes(tty, "raw")).toBe(true);
      expect(await readTtyInputMode("/dev/pmx-no-such-tty")).toBe("unknown");

      const codex = join(binDir, "codex");
      await writeFile(codex, "#!/bin/bash\nexec -a codex sleep 2\n", "utf8");
      await chmod(codex, 0o755);
      // A login shell may reset PATH from /etc/profile, so start panes with a shell that reads no startup files.
      await tmux("set-option", "-g", "default-command", `PATH="${binDir}:$PATH" exec bash --norc --noprofile`);
      await expect(
        launchAgent(
          { request: client.request.bind(client) },
          codexAdapter,
          { cwd, env: {}, mcpServers: {}, settings: {}, persist: true },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "exited" });
    } finally {
      await tmux("set-option", "-gu", "default-command").catch(() => undefined);
      for (const ws of WorkspaceListResultSchema.parse(await client.listWorkspaces()).workspaces) {
        await client.request("workspace.close", { workspace_id: ws.workspace_id }).catch(() => undefined);
      }
    }
  }, 30_000);

  it("refuses startAgent in a real tmux pane running sh -c 'sleep 30; true' with zero command injected (#271 P0-3)", async () => {
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-sh-c-busy"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      snapshotCacheTtlMs: 0,
    });
    const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
    delete tmuxEnv.TMUX;

    let workspaceId: string | null = null;
    try {
      // `; true` prevents `/bin/sh -c` from implicit-execing `sleep`, keeping `sh -c ...` as the foreground pgrp leader.
      const { stdout } = await execFileAsync(
        "tmux",
        [
          "new-session",
          "-d",
          "-s",
          "sh-c-busy",
          "-c",
          workDir,
          "-P",
          "-F",
          "#{session_id}\t#{pane_id}",
          "--",
          "/bin/sh",
          "-c",
          "sleep 30; true",
        ],
        { env: tmuxEnv, timeout: 5000 },
      );
      const [wsRaw, paneRaw] = stdout.trim().split("\t");
      workspaceId = `tmux:ws:${wsRaw}`;
      const paneId = `tmux:${paneRaw}`;

      // Wait until process inspection observes a non-plain shell leader (the leader is a shell process,
      // `isPlainShellForeground` false — e.g. macOS reports ucomm="bash" for `/bin/sh -c`).
      const deadline = Date.now() + 5000;
      let observedNonPlainShell = false;
      while (Date.now() < deadline) {
        const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        const leader = proc.foreground_processes.find((p) => p.pid === proc.foreground_process_group_id);
        if (leader && isShellProcess(leader) && !isPlainShellForeground(proc)) {
          observedNonPlainShell = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(observedNonPlainShell).toBe(true);

      await expect(
        client.startAgent({ kind: "claude", paneId, name: "should-not-start" }),
      ).rejects.toMatchObject({ code: "agent_pane_busy" });

      // Verify zero launch text reached the pane screen.
      const screen = PaneReadResultSchema.parse(
        await client.readPane(paneId, { source: "visible", stripAnsi: true }),
      ).read.text;
      expect(screen).not.toContain("PASEO_MUX_TMUX_PANE");
      expect(screen).not.toContain("claude");
    } finally {
      if (workspaceId) {
        await client.closeWorkspace(workspaceId).catch(() => undefined);
      }
      client.dispose();
    }
  }, 15_000);

  // Linux only: how a shebang script is named to `ps` and tmux on macOS has not been checked.
  it.runIf(process.platform === "linux").each(["/bin/sh", "/bin/bash"])(
    "delivers agent.prompt to an agent a %s script runs without exec, and refuses once only the script is left (#657)",
    async (interpreter) => {
      const root = await mkdtemp(join(smokeRoot, "wrapper-"));
      const packageDir = join(root, "@anthropic-ai", "claude-code");
      await mkdir(packageDir, { recursive: true });
      const agentPath = join(packageDir, "cli.mjs");
      const logPath = join(root, "submitted.log");
      await writeFile(logPath, "", "utf8");
      await writeFile(
        agentPath,
        [
          'import { appendFileSync } from "node:fs";',
          'let buf = "";',
          "process.stdin.setRawMode(true);",
          'process.stdin.setEncoding("utf8");',
          'process.stdout.write("FAKE AGENT READY\\n");',
          'process.stdin.on("data", (chunk) => {',
          "  for (const ch of chunk) {",
          '    if (ch !== "\\r") { buf += ch; continue; }',
          `    appendFileSync(${JSON.stringify(logPath)}, buf + "\\n");`,
          '    if (buf === "quit") process.exit(0);',
          '    buf = "";',
          "  }",
          "});",
        ].join("\n"),
        "utf8",
      );
      // Named like the agent, so the kernel names the script's process `claude` while tmux reports its interpreter.
      const wrapper = join(root, "claude");
      await writeFile(
        wrapper,
        `#!${interpreter}\n'${process.execPath}' '${agentPath}'\necho SCRIPT STILL RUNNING\nread -r line\necho "$line" >> '${logPath}'\n`,
        "utf8",
      );
      await chmod(wrapper, 0o755);

      const client = createTmuxClient({
        hookStore: { stateDir: join(root, "hooks"), home: root, env: {} },
        promptEnterDelayMs: 50,
        snapshotCacheTtlMs: 0,
      });
      const created = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd: root, label: "wrapper" }));
      const paneId = created.root_pane.pane_id;
      const readVisible = async () =>
        PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;
      const submitted = () => readFile(logPath, "utf8");
      const prompt = (text: string) => client.request("agent.prompt", { target: paneId, text, allowWorking: true });
      try {
        await client.sendText(paneId, `'${wrapper}'`, {}, false);
        await client.paneSendKeys(paneId, ["Enter"]);
        expect(await waitForOutput(readVisible, "FAKE AGENT READY")).toContain("FAKE AGENT READY");

        await prompt("hello through the script");
        expect(await waitForOutput(submitted, "hello through the script\n")).toBe("hello through the script\n");

        await prompt("quit");
        expect(await waitForOutput(readVisible, "SCRIPT STILL RUNNING")).toContain("SCRIPT STILL RUNNING");
        await expect(prompt("rm -rf build")).rejects.toMatchObject({ code: "agent_not_ready" });
        // The script's `read` would have taken anything typed, with its Enter.
        await client.paneSendKeys(paneId, ["Enter"]);
        expect(await waitForOutput(submitted, "quit\n\n")).toBe("hello through the script\nquit\n\n");
      } finally {
        await client.closeWorkspace(created.workspace.workspace_id).catch(() => undefined);
        client.dispose();
      }
    },
    20_000,
  );

  // Linux only: how a shebang script is named on macOS has not been checked.
  it.runIf(process.platform === "linux")("types nothing once only the script that ran the agent is left (#657)", async () => {
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-script"), home: smokeRoot, env: {} },
      promptEnterDelayMs: 50,
      snapshotCacheTtlMs: 0,
    });
    try {
      await expectNothingTypedOnceOnlyTheScriptIsLeft(client, smokeRoot);
    } finally {
      client.dispose();
    }
  }, 40_000);

  it("restarts and /clear-resets a dirty-mode agent cleanly in /bin/sh under extended-keys on + csi-u with stale shell buffer and quoted/spaced args (#498, #501)", async () => {
    const fakeCodex = await createDirtyModeFakeCodex(workDir);
    const sessionUuid = "55555555-6666-4777-8888-999999999999";
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-dirty-sh"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      snapshotCacheTtlMs: 0,
      probes: createAgentProbeTable([
        {
          kind: "codex",
          appHints: ["codex"],
          isProcess: (proc) => codexAdapter.isOccupant(proc),
        },
      ]),
    });
    const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
    delete tmuxEnv.TMUX;
    const tmux = (...args: string[]) => execFileAsync("tmux", args, { env: tmuxEnv, timeout: 5000 });

    let workspaceId: string | null = null;
    try {
      const { stdout } = await tmux(
        "new-session",
        "-d",
        "-s",
        "dirty-sh",
        "-c",
        workDir,
        "-P",
        "-F",
        "#{session_id}\t#{pane_id}",
        "--",
        "/bin/sh",
      );
      const [wsRaw, paneRaw] = stdout.trim().split("\t");
      workspaceId = `tmux:ws:${wsRaw}`;
      const paneId = `tmux:${paneRaw}`;

      // Enable extended-keys + csi-u (common ~/.tmux.conf that triggers CSI-u encoding of C-e/C-u/Enter when modifyOtherKeys=2 is left dirty).
      await tmux("set-option", "-s", "extended-keys", "on");
      await tmux("set-option", "-s", "extended-keys-format", "csi-u");

      const waitForCodexPid = async (excludePid = 0, expectSession?: string): Promise<number> => {
        const deadline = Date.now() + 12_000;
        let lastAgent: unknown = null;
        let lastProc: unknown = null;
        while (Date.now() < deadline) {
          // Read the screen before the status. Until the TUI has drawn, the pane still shows the shell, which reads as
          // idle; the empty alternate screen that follows then reads as `working`, and the restart refuses.
          const visible = PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;
          const listed = await client.agentList({}, paneId, true);
          const agent = listed.agents.find((a) => a.pane_id === paneId);
          const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
          lastAgent = agent ?? null;
          lastProc = proc;
          const pid = proc.foreground_process_group_id ?? 0;
          if (
            visible.includes(DIRTY_FAKE_CODEX_READY) &&
            agent?.agent === "codex" &&
            agent.agent_status === "idle" &&
            !agent.launch_pending &&
            pid > 0 &&
            pid !== excludePid &&
            codexAdapter.isOccupant(proc) &&
            (!expectSession || agent.agent_session?.value === expectSession)
          ) {
            return pid;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        const screen = await client.readPane(paneId, { source: "recent", lines: 40 }).then((r) => r.read.text).catch(() => "");
        throw new Error(`Timed out waiting for fake codex on ${paneId}: agent=${JSON.stringify(lastAgent)}; proc=${JSON.stringify(lastProc)}; screen=${JSON.stringify(screen)}`);
      };

      await client.sendText(paneId, `export PATH='${fakeCodex.binDir}':"$PATH"; codex --no-daemon resume ${sessionUuid}`, {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);
      const pid1 = await waitForCodexPid(0, sessionUuid);

      // 1. Restart via `restartAgent` under extended-keys on + csi-u + dirty modifyOtherKeys=2 / 2004 / 1049h.
      const restarted = await restartAgent(
        { request: client.request.bind(client), capabilities: client.capabilities.bind(client) },
        codexAdapter,
        { terminalId: paneId, paneId },
      );
      expect(restarted.pid).not.toBe(pid1);

      // 2. Stage 2 `/clear` reset via `resetAgentInPane`.
      const stage2Adapter = { ...codexAdapter, checkPromptInput: async () => null, checkResetInput: async () => null };
      const resetRes = await resetAgentInPane(
        { request: client.request.bind(client), capabilities: client.capabilities.bind(client) },
        stage2Adapter,
        { cwd: workDir, env: {}, mcpServers: {}, settings: {}, persist: true },
        { terminalId: paneId, paneId, owner: owning(sessionUuid) },
        new AbortController().signal,
      );
      expect(resetRes).not.toBeNull();
      const pid3 = await waitForCodexPid(restarted.pid);

      // 3. Stale shell buffer + dirty modes + quoted/spaced args via `startAgent` (-H 05 15, -l, -H 0d).
      process.kill(pid3, "SIGTERM");
      const shellDeadline = Date.now() + 5_000;
      let shellPid = 0;
      while (Date.now() < shellDeadline) {
        const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        if (!proc.foreground_unknown && isPlainShellForeground(proc) && proc.foreground_process_group_id) {
          shellPid = proc.foreground_process_group_id;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(shellPid).toBeGreaterThan(0);
      await client.sendText(paneId, "STALE_JUNK_TMUX_LINE", { expectedPid: shellPid }, false);
      await client.startAgent({
        paneId,
        kind: "codex",
        name: "codex-quoted-tmux",
        args: ["-c", "approval_policy=on-request", "resume", "sess with space"],
        expectedPid: shellPid,
      });
      const pid4 = await waitForCodexPid(pid3);

      const launches = await fakeCodex.readLaunches();
      expect(launches.length).toBeGreaterThanOrEqual(4);
      expect(launches.at(-1)).toEqual({
        pid: pid4,
        argv: ["--no-daemon", "-c", "approval_policy=on-request", "resume", "sess with space"],
      });
      const screen = PaneReadResultSchema.parse(await client.readPane(paneId, { source: "recent", lines: 80 })).read.text;
      expect(screen).not.toContain("command not found");
      expect(screen).not.toContain("01;5u");
      expect(screen).not.toContain("STALE_JUNK_TMUX_LINE");
    } finally {
      await tmux("set-option", "-su", "extended-keys").catch(() => undefined);
      await tmux("set-option", "-su", "extended-keys-format").catch(() => undefined);
      if (workspaceId) {
        await client.closeWorkspace(workspaceId).catch(() => undefined);
      }
      client.dispose();
    }
  }, 30_000);

  it("delivers 180,000-byte UTF-8 text via load-buffer in bracketed, literal, and agentPrompt modes against real tmux without stray buffers (#546)", async () => {
    const probes = createAgentProbeTable([
      {
        kind: "claude",
        isProcess: (proc) =>
          proc.foreground_processes.some(
            (p) =>
              p.pid === proc.foreground_process_group_id &&
              [p.name, p.argv0 ?? "", p.cmdline ?? ""].some(
                (value) => value.includes("long-utf8-receiver.mjs") || /(?:^|\/)node$/.test(value),
              ),
          ),
      },
    ]);
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-long-utf8"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      promptEnterDelayMs: 50,
      snapshotCacheTtlMs: 0,
      probes,
    });
    const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
    delete tmuxEnv.TMUX;

    const recvScript = join(workDir, "long-utf8-receiver.mjs");
    const captureFile = join(workDir, "long-utf8-captured.bin");
    await writeFile(captureFile, "", "utf8");
    await writeFile(
      recvScript,
      [
        'import { appendFileSync } from "node:fs";',
        "const outPath = process.argv[2];",
        "process.stdin.setRawMode(true);",
        // Enable DECSET 2004 bracketed-paste mode so we can prove literal mode omits paste brackets while bracketed mode includes them.
        'process.stdout.write("\\x1b[?2004hReady\\n? for shortcuts\\n");',
        'process.stdin.on("data", (chunk) => appendFileSync(outPath, chunk));',
        "setInterval(() => {}, 10_000);",
      ].join("\n"),
      "utf8",
    );

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "long-utf8" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const paneId = createdWs.root_pane.pane_id;
    const readVisible = async () =>
      PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;

    const waitForBytes = async (expectedBytes: number, timeoutMs = 10_000): Promise<Buffer> => {
      const deadline = Date.now() + timeoutMs;
      let buf = Buffer.alloc(0);
      while (Date.now() < deadline) {
        buf = await readFile(captureFile);
        if (buf.byteLength >= expectedBytes) return buf;
        await new Promise((r) => setTimeout(r, 50));
      }
      return buf;
    };

    try {
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(recvScript)} ${JSON.stringify(captureFile)}`;
      await client.sendText(paneId, cmd, {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);
      await waitForOutput(readVisible, "? for shortcuts");

      let fgPid = 0;
      const pidDeadline = Date.now() + 5000;
      while (Date.now() < pidDeadline) {
        const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        const candidate = proc.foreground_process_group_id ?? 0;
        if (candidate > 0 && candidate !== (proc.shell_pid ?? 0)) {
          fgPid = candidate;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(fgPid).toBeGreaterThan(0);

      const longUtf8 = "长文本".repeat(20000);
      expect(Buffer.byteLength(longUtf8, "utf8")).toBe(180000);

      // 1. Bracketed sendText (180,000 UTF-8 bytes) arrives wrapped in DECSET 2004 brackets.
      await writeFile(captureFile, "", "utf8");
      await client.sendText(paneId, longUtf8, { expectedPid: fgPid }, true);
      const expectedBracketed = Buffer.from(`\x1b[200~${longUtf8}\x1b[201~`, "utf8");
      const gotBracketed = await waitForBytes(expectedBracketed.byteLength);
      expect(gotBracketed.equals(expectedBracketed)).toBe(true);

      // 2. Literal sendText (180,016 UTF-8 bytes with LF/CR/Tab) arrives verbatim with LF preserved as 0x0a and NO paste brackets.
      await writeFile(captureFile, "", "utf8");
      const longLiteral = `line1\nline2\rc\td${longUtf8}`;
      await client.sendText(paneId, longLiteral, { expectedPid: fgPid }, false);
      const expectedLiteral = Buffer.from(longLiteral, "utf8");
      const gotLiteral = await waitForBytes(expectedLiteral.byteLength);
      expect(gotLiteral.equals(expectedLiteral)).toBe(true);

      // 3. Single-line agentPrompt (180,000 UTF-8 bytes, bracketed unset) arrives verbatim followed by one CR (Enter).
      await writeFile(captureFile, "", "utf8");
      await client.agentPrompt({ target: paneId, text: longUtf8, expectedPid: fgPid });
      const expectedPrompt = Buffer.from(`${longUtf8}\r`, "utf8");
      const gotPrompt = await waitForBytes(expectedPrompt.byteLength);
      expect(gotPrompt.equals(expectedPrompt)).toBe(true);

      // 4. Named paste buffers were cleaned up on completion (no stray `p4h-*` buffers left in tmux).
      const buffersOut = await execFileAsync("tmux", ["list-buffers"], { env: tmuxEnv, timeout: 5000 })
        .then((r) => r.stdout)
        .catch(() => "");
      expect(buffersOut).not.toContain("p4h-");
    } finally {
      await client.closeWorkspace(workspaceId).catch(() => undefined);
      client.dispose();
    }
  }, 25_000);

  it("cleans up the named paste buffer on real tmux when client.dispose() fires between load-buffer and paste-buffer without writing to the pane (#565)", async () => {
    const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
    delete tmuxEnv.TMUX;
    const listBuffers = () =>
      execFileAsync("tmux", ["list-buffers"], { env: tmuxEnv, timeout: 5000 })
        .then((r) => r.stdout)
        .catch(() => "");

    const realInspectProcess = createTmuxProcessInspector();
    let disposeOnSecondInspect = false;
    let inspectCount = 0;
    let bufferSeenBeforeDispose = false;

    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-dispose-buffer"), home: smokeRoot, env: {} },
      observerPollMs: 100,
      snapshotCacheTtlMs: 0,
      inspectProcess: async (seed, opts) => {
        if (disposeOnSecondInspect) {
          inspectCount += 1;
          if (inspectCount === 2) {
            const buffersNow = await listBuffers();
            bufferSeenBeforeDispose = buffersNow.includes("p4h-");
            client.dispose();
          }
        }
        return realInspectProcess(seed, opts);
      },
    });

    const recvScript = join(workDir, "dispose-buffer-receiver.mjs");
    const captureFile = join(workDir, "dispose-buffer-captured.bin");
    await writeFile(captureFile, "", "utf8");
    await writeFile(
      recvScript,
      [
        'import { appendFileSync } from "node:fs";',
        "const outPath = process.argv[2];",
        "process.stdin.setRawMode(true);",
        'process.stdout.write("Ready\\n? for shortcuts\\n");',
        'process.stdin.on("data", (chunk) => appendFileSync(outPath, chunk));',
        "setInterval(() => {}, 10_000);",
      ].join("\n"),
      "utf8",
    );

    const createdWs = WorkspaceCreatedResultSchema.parse(
      await client.createWorkspace({ cwd: workDir, label: "dispose-buf" }),
    );
    const workspaceId = createdWs.workspace.workspace_id;
    const rawSessionId = parseTmuxWorkspaceId(workspaceId)!;
    const paneId = createdWs.root_pane.pane_id;
    const readVisible = async () =>
      PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;

    try {
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(recvScript)} ${JSON.stringify(captureFile)}`;
      await client.sendText(paneId, cmd, {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);
      await waitForOutput(readVisible, "? for shortcuts");

      let fgPid = 0;
      const pidDeadline = Date.now() + 5000;
      while (Date.now() < pidDeadline) {
        const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        const candidate = proc.foreground_process_group_id ?? 0;
        if (candidate > 0 && candidate !== (proc.shell_pid ?? 0)) {
          fgPid = candidate;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(fgPid).toBeGreaterThan(0);

      await writeFile(captureFile, "", "utf8");
      const longPayload = "长文本".repeat(2000);
      expect(Buffer.byteLength(longPayload, "utf8")).toBe(18000);

      // Intercept verifyBeforePaste (2nd inspectProcess call inside sendText) after real load-buffer
      // has staged the named buffer in tmux, and dispose the client before paste-buffer runs.
      disposeOnSecondInspect = true;
      await expect(
        client.sendText(paneId, longPayload, { expectedPid: fgPid }, true),
      ).rejects.toMatchObject({ code: "aborted" });

      expect(inspectCount).toBe(2);
      expect(bufferSeenBeforeDispose).toBe(true);

      // The named buffer must have been deleted even though the client is already disposed.
      const buffersAfterDispose = await listBuffers();
      expect(buffersAfterDispose).not.toContain("p4h-");

      // Nothing was written to the pane.
      await new Promise((r) => setTimeout(r, 100));
      expect((await readFile(captureFile)).byteLength).toBe(0);
    } finally {
      client.dispose();
      await execFileAsync("tmux", ["kill-session", "-t", rawSessionId], { env: tmuxEnv, timeout: 5000 }).catch(
        () => undefined,
      );
    }
  }, 20_000);

  it("reads and writes tab-separated and UTF-8 text on a fresh server with LC_ALL=C and no LANG (#603)", async () => {
    const localeVars = ["LC_ALL", "LC_CTYPE", "LANG"] as const;
    const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, ...Object.fromEntries(localeVars.map((k) => [k, process.env[k]])) };
    const cTmpDir = await realpath(await mkdtemp("/tmp/pmx-c-"));
    const cwd = join(workDir, "目录-é");
    const received = join(cwd, "received.txt");
    await mkdir(cwd);
    for (const key of localeVars) delete process.env[key];
    process.env.LC_ALL = "C";
    process.env.TMUX_TMPDIR = cTmpDir;
    const client = createTmuxClient({
      hookStore: { stateDir: join(smokeRoot, "hooks-c-locale"), home: smokeRoot, env: {} },
    });
    // Setup and ASCII-only reads, so these calls do not need the client's `-u`.
    const rawTmux = async (...args: string[]) => (await execFileAsync("tmux", args, { timeout: 5000 })).stdout;

    try {
      // This `new-session` starts the server, so the server's environment is the client's.
      const created = WorkspaceCreatedResultSchema.parse(await client.createWorkspace({ cwd, label: "c-locale" }));
      const paneId = created.root_pane.pane_id;
      expect(created.workspace.workspace_id).toMatch(/^tmux:ws:\$\d+$/);
      expect(created.tab.tab_id).toMatch(/^tmux:tab:@\d+$/);
      expect(paneId).toMatch(/^tmux:%\d+$/);
      expect(created.root_pane.cwd).toBe(cwd);

      const tab = TabCreatedResultSchema.parse(
        await client.createTab({ workspaceId: created.workspace.workspace_id, cwd }),
      );
      await rawTmux("rename-window", "-t", parseTmuxPaneId(tab.root_pane.pane_id)!, "标签");
      expect(TabListResultSchema.parse(await client.listTabs()).tabs.map((t) => t.label)).toContain("标签");
      const { panes } = PaneListResultSchema.parse(await client.listPanes());
      expect(panes.map((p) => p.pane_id).sort()).toEqual([paneId, tab.root_pane.pane_id].sort());
      expect(panes.find((p) => p.pane_id === paneId)).toMatchObject({ cwd });

      // The fix must not hand a locale to the server, and through it to every shell the user opens there.
      const serverEnv = (await rawTmux("show-environment", "-g")).split("\n");
      expect(serverEnv.filter((line) => /^(?:LANG|LC_)/.test(line))).toEqual(["LC_ALL=C"]);

      // One line per write path: `send-keys -l`, `set-buffer`, and `load-buffer` (over 8 KiB in total).
      // Lines stay under 1024 bytes: `cat` reads in canonical mode, where macOS accepts no longer line (Linux: 4096).
      const literal = "键盘 é ─ 😀";
      const pasted = "粘贴 é ─ 😀";
      const long = Array.from({ length: 12 }, (_, i) => `${i}${"长文本".repeat(100)}`);
      const readVisible = async (stripAnsi: boolean) =>
        PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi })).read.text;
      const readReceived = () =>
        readFile(received, "utf8").catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? "" : Promise.reject(err)));
      // Wait for user shell startup files (e.g. a slow ~/.zshrc) to finish and `cat` to take the foreground
      // before sending test input; otherwise kernel PTY echo satisfies `readVisible` before `cat` even starts.
      await client.sendText(paneId, "printf '%s%s\\n' PASEO_CAT_ READY; cat > received.txt", {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);
      expect(await waitForOutput(() => readVisible(true), "PASEO_CAT_READY")).toContain("PASEO_CAT_READY");
      const catDeadline = Date.now() + 5000;
      let catRunning = false;
      while (Date.now() < catDeadline) {
        const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
        const isPrintf = proc.foreground_processes.some((p) => /(?:^|\/)printf$/.test(p.name));
        const hasCat =
          !isPrintf &&
          (proc.foreground_processes.some((p) => /(?:^|\/)cat$/.test(p.name)) ||
            ((proc.foreground_process_group_id ?? 0) > 0 && proc.foreground_process_group_id !== (proc.shell_pid ?? 0)));
        if (hasCat && (await readFile(received, "utf8").then(() => true, () => false))) {
          catRunning = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(catRunning).toBe(true);
      await client.sendText(paneId, literal, {}, false);
      await client.paneSendKeys(paneId, ["Enter"]);
      await client.sendText(paneId, pasted, {}, true);
      await client.paneSendKeys(paneId, ["Enter"]);
      expect(await waitForOutput(() => readVisible(true), pasted)).toContain(literal);
      expect(await readVisible(false)).toContain(pasted);
      await client.sendText(paneId, long.join("\n"), {}, true);
      await client.paneSendKeys(paneId, ["Enter"]);
      const expected = `${[literal, pasted, ...long].join("\n")}\n`;
      expect(await waitForOutput(readReceived, expected)).toBe(expected);
    } finally {
      client.dispose();
      await rawTmux("kill-server").catch(() => undefined);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(cTmpDir, { recursive: true, force: true });
    }
  }, 20_000);
});
