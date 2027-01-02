/**
 * The core chat scenarios with the real Claude Code CLI on each real backend. The model is a local fake
 * (`support/fake-anthropic-api.ts`), so a run needs no login, spends no tokens and gives the same answers every time.
 * The other daemon e2e suites use `fake-claude`, which cannot notice that the real CLI changed its screen or transcript.
 *
 * Run with `npm run test:e2e:fake-model`. PR CI pins the Claude Code version (`CLAUDE_CODE_VERSION` in `ci.yml`).
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { unwrapClaudePrompt } from "../server/harness/claude/recorded-prompt.js";
import { MUX_RESUME_OPTION } from "../shared/model.js";
import { muxPendingSteersRpc, muxSteersSendNowRpc } from "../shared/pending-steers.js";
import { muxGoalGetRpc } from "../shared/goal.js";
import { muxPastSessionsRpc } from "../shared/past-sessions.js";
import { muxChatReadyRpc, muxChatResyncRpc, muxOverviewRpc } from "../shared/rpc.js";
import { type FakeAnthropicApi, PROMPT_SUGGESTION, startFakeAnthropicApi } from "./support/fake-anthropic-api.js";
import { hasBackend, hasBinary, type RealBackend, type RealCliSandbox, startRealCliSandbox, waitFor } from "./support/real-cli-sandbox.js";

const API_KEY = "sk-ant-api03-fake-model-placeholder-00000000000000000000";
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const hasCli = hasBinary("paseo") && hasBinary("claude");

async function seedClaudeConfig(home: string): Promise<void> {
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(
    join(home, ".claude", ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: [API_KEY.slice(-20)], rejected: [] } }),
  );
  // A two-row status line, as many users have: Claude Code draws it between its input box and the mode line.
  const statusLine = { type: "command", command: "printf 'model | ctx 10%% | 5h 20%%\\nproject main'" };
  await writeFile(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ model: "sonnet", statusLine, permissions: { allow: ["Bash(sleep:*)", "Monitor"] } }),
  );
}

describe.each<RealBackend>(["tmux", "herdr-core", "rex"])("real Claude Code with a fake model on %s", (backend) => {
  const runnable = hasCli && hasBackend(backend);
  if (!runnable && required) throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but paseo, claude or ${backend} is missing from PATH`);

  describe.skipIf(!runnable)("core scenarios", () => {
    let api: FakeAnthropicApi;
    let sandbox: RealCliSandbox;
    let workDir = "";
    let agentId = "";

    const snapshot = async () => (await sandbox.client.fetchAgent(agentId))?.agent;
    const overviewRow = async () => {
      const overview = muxOverviewRpc.output.parse(await sandbox.client.invokePluginRpc("paseo-mux", muxOverviewRpc.name, {}));
      return overview.workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).find((a) => a.paseoAgentId === agentId);
    };
    const rows = async (type: string, text: string) =>
      (await sandbox.client.fetchAgentTimeline(agentId)).entries.filter(({ item }) => {
        if (item.type !== type || !("text" in item) || typeof item.text !== "string") return false;
        const trimmed = item.text.trim();
        return trimmed === text || (type === "user_message" && unwrapClaudePrompt(trimmed, { pastedImages: 0 }) === text);
      });
    const send = (text: string, messageId = `msg-${text}`) => sandbox.client.sendMessage(agentId, text, { messageId });
    const waitForIdle = () =>
      waitFor("idle chat", async () => {
        const status = (await snapshot())?.status === "idle" ? (await overviewRow())?.status : undefined;
        return status === "idle" || status === "done" ? true : undefined;
      });
    const waitForReply = async (text: string) => {
      await waitFor(`"${text}" in the chat`, async () => ((await rows("assistant_message", text)).length > 0 ? true : undefined));
      await waitForIdle();
    };
    /** Answer the card whose text matches, as a person would: not within the first second after the dialog appears. */
    const answerCard = async (text: RegExp, behavior: "allow" | "deny") => {
      const card = await waitFor(`approval card ${text}`, async () =>
        (await snapshot())?.pendingPermissions?.find((p) => {
          const command = p.detail?.type === "shell" ? p.detail.command : "";
          return text.test(`${p.title} ${p.description} ${command}`);
        }),
      );
      await new Promise((r) => setTimeout(r, 1_000));
      await sandbox.client.respondToPermission(agentId, card.id, { behavior, selectedActionId: behavior });
      await waitFor("the card to close", async () => ((await snapshot())?.pendingPermissions?.length === 0 ? true : undefined));
    };

    const shownModel = async () => (await snapshot())?.runtimeInfo?.model;
    const settingsFile = () => readFile(join(sandbox.home, ".claude", "settings.json"), "utf8");

    beforeAll(async () => {
      api = await startFakeAnthropicApi();
      sandbox = await startRealCliSandbox({
        backend,
        agent: "claude",
        seed: seedClaudeConfig,
        logAllowlist: [{
          id: "model_switch_needs_confirmation",
          pattern: /session: set_agent_model_request error.*Claude Code asks you to confirm in the terminal/,
          reason: "The cached-conversation test expects this refusal.",
        }, {
          id: "send_now_waits_for_confirmation",
          pattern: /ws_slow_request .*method=mux\.steers\.send-now/,
          reason: "Send now answers only after Claude's transcript confirms it, and Rex runs one command per step.",
        }, {
          id: "bare_goal_is_refused",
          pattern: /\/goal opens an interactive panel in the terminal/,
          reason: "The /goal test expects this refusal.",
        }],
        env: (home) => ({
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          ANTHROPIC_API_KEY: API_KEY,
          ANTHROPIC_BASE_URL: api.baseUrl,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
          CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "true",
        }),
      });
      workDir = join(sandbox.root, "w");
      // A custom command, and a skill that Claude Code's `/` menu lists under its frontmatter name, not its folder's.
      await mkdir(join(workDir, ".claude", "commands"), { recursive: true });
      await mkdir(join(workDir, ".claude", "skills", "dir-name"), { recursive: true });
      await writeFile(join(workDir, ".claude", "commands", "greet.md"), "Greet $ARGUMENTS.\n");
      await writeFile(join(workDir, ".claude", "skills", "dir-name", "SKILL.md"), "---\nname: front-name\ndescription: Test skill.\n---\nDo it.\n");
    }, 120_000);

    afterEach(async ({ task }) => {
      if (task.result?.state !== "fail" || !agentId) return;
      const terminalId = (await overviewRow().catch(() => undefined))?.terminalId;
      const screen = terminalId ? await sandbox.readScreen(terminalId).catch(String) : "(no pane)";
      console.log(`[${backend}] screen when "${task.name}" failed:\n${screen}\ntyped so far: ${JSON.stringify(api.userTexts())}`);
      const logs = await sandbox.client.getPluginLogs("paseo-mux").catch(() => []);
      console.log(`plugin warnings:\n${logs.map((l) => l.message).filter((m) => /level=(warn|error)/.test(m)).join("\n")}`);
    });

    afterAll(async () => {
      await sandbox?.stop();
      await api?.close();
    }, 60_000);

    it("+ New starts Claude, and Allow on the workspace-trust card makes it ready", async () => {
      // "Always Ask": the CLI's own default mode runs commands without an approval.
      agentId = (await sandbox.client.createAgent({ provider: "mux-claude", cwd: workDir, modeId: "default" })).id;
      await answerCard(/trust/i, "allow");
      // The startup dialog counts as a turn, and messages are refused until it has ended. Neither the overview nor Paseo's
      // status tells when: the overview reads the pane on demand, ahead of the session's next poll, and Paseo can miss a
      // turn that began while the chat was opening. The plugin logs the completion of the session's own turn.
      await waitFor("the startup turn to end", async () => {
        const logs = await sandbox.client.getPluginLogs("paseo-mux");
        return logs.some((l) => l.message.includes("trigger=markTurnCompleted")) ? true : undefined;
      });
      await waitForIdle();
    }, 60_000);

    // `/model <name>` would save the model as the user's default; the settings file must stay as it is.
    it("switches the model for this session only", async () => {
      const settings = await settingsFile();
      await sandbox.client.setAgentModel(agentId, "haiku");
      await waitFor("the observed model", async () => (/^claude-haiku-\d/.test((await shownModel()) ?? "") ? true : undefined));
      await waitForIdle();
      expect(await settingsFile()).toBe(settings);
    }, 60_000);

    // On tmux the first message usually meets Claude's startup logo animation.
    it("delivers messages once and shows each reply once", async () => {
      const messages = ["hello", "first line\nsecond line", "你好，世界"];
      for (const text of messages) {
        await send(text);
        await waitForReply(`reply: ${text}`);
      }
      expect(api.userTexts()).toEqual(messages);
      expect(api.lastModel()).toMatch(/^claude-haiku-/);
      expect(await shownModel()).toBe(api.lastModel());
      for (const text of messages) {
        expect(await rows("user_message", text)).toHaveLength(1);
        expect(await rows("assistant_message", `reply: ${text}`)).toHaveLength(1);
      }
    }, 90_000);

    it("leaves the cached-conversation question about a model switch to the person at the terminal", async () => {
      const settings = await settingsFile();
      const terminalId = (await overviewRow())!.terminalId!;
      await expect(sandbox.client.setAgentModel(agentId, "opus")).rejects.toThrow(/asks you to confirm in the terminal/);
      expect(await sandbox.readScreen(terminalId)).toContain("Switch model?");
      expect(await shownModel()).toMatch(/^claude-haiku-/);

      await sandbox.pressEnter(terminalId);
      await waitFor("the confirmed model", async () => (/^claude-opus-\d/.test((await shownModel()) ?? "") ? true : undefined));
      await waitForIdle();
      await send("which model now");
      await waitForReply("reply: which model now");
      expect(api.lastModel()).toMatch(/^claude-opus-/);
      expect(await settingsFile()).toBe(settings);
    }, 90_000);

    // Issue #583: long single-line prompts that scroll past Claude's composer viewport (`↑ N more`) — both
    // ordinary ~700-char wrapped ASCII and 24 KiB unbracketed UTF-8 — must deliver once without stranding.
    it("delivers long single-line prompts that scroll the composer once and shows each reply once (#583)", async () => {
      const longAscii = `${Array.from(
        { length: 14 },
        (_, i) => `seg${String(i + 1).padStart(2, "0")}_abcdefghijklmnopqrstuvwxyz_0123456789_abcd`,
      ).join(" ")} _END700`;
      const longUtf8 = `${"长文本".repeat(2700)}_END_SINGLE`;
      const cases = [
        ["msg-scrolled-ascii", longAscii],
        ["msg-scrolled-utf8-24k", longUtf8],
      ] as const;
      for (const [messageId, text] of cases) {
        await send(text, messageId);
        await waitForReply(`reply: ${text}`);
        expect(api.userTexts().filter((t) => t === text)).toHaveLength(1);
        expect(await rows("user_message", text)).toHaveLength(1);
        expect(await rows("assistant_message", `reply: ${text}`)).toHaveLength(1);
      }
    }, 120_000);

    it("shows a command, and a skill sent by the name its menu uses, as one message each (#692)", async () => {
      const entries = async () => (await sandbox.client.fetchAgentTimeline(agentId)).entries.map(({ item }) => item);
      const commandRows = async () =>
        (await entries()).flatMap((item) => (item.type === "user_message" && /greet|-name|<command/.test(item.text) ? [item.text] : []));
      const replies = async () => (await entries()).filter((item) => item.type === "assistant_message").length;
      const run = async (text: string) => {
        const before = await replies();
        await send(text);
        await waitFor(`a reply to ${text}`, async () => ((await replies()) > before ? true : undefined));
        await waitForIdle();
      };
      await run("/greet big  world");
      expect(await commandRows()).toHaveLength(1);
      await run("/front-name y");
      expect(await commandRows()).toHaveLength(2);
    }, 90_000);

    // Claude records a `/goal` like a local command, which stays out of the chat; one that set a goal is a message.
    it("shows a /goal that set a goal as one message, from Paseo or typed, and refuses a bare one", async () => {
      const terminalId = (await overviewRow())!.terminalId!;
      const achieved = async (checks: number) => {
        await waitFor("the goal to be checked", () => (api.goalChecks() >= checks ? true : undefined));
        await waitForIdle();
      };
      const goalRows = async () =>
        (await sandbox.client.fetchAgentTimeline(agentId)).entries.flatMap(({ item }) =>
          item.type === "user_message" && item.text.includes("goal") ? [item.text] : []);

      await send("/goal finish it");
      await achieved(1);
      await sandbox.typeLine(terminalId, "/goal typed by hand");
      await achieved(2);
      const expected = ["/goal finish it", "/goal typed by hand"];
      await waitFor("both goals in the chat", async () => ((await goalRows()).length > 1 ? true : undefined));
      expect(await goalRows()).toEqual(expected);
      await sandbox.client.refreshAgent(agentId);
      await waitForIdle();
      await waitFor("both goals after a reload", async () => ((await goalRows()).length > 1 ? true : undefined));
      expect(await goalRows()).toEqual(expected);

      await expect(send("/goal")).rejects.toThrow(/opens an interactive panel/);
      expect(await sandbox.readScreen(terminalId)).not.toMatch(/❯\s\/goal\s*$/m);
    }, 90_000);

    // Each message here is sent while Claude has no goal or is mid-turn: between turns a goal's timer changes the screen
    // every second, so the guarded Enter of a message sent then can be refused (seen on Rex).
    it("clears a goal mid-turn without interrupting, and keeps it through a Stop with a notice", async () => {
      const goalStatus = async () => ((await snapshot())?.metadata?.mux as { goalStatus?: string | null } | undefined)?.goalStatus;
      const notes = async () => (await sandbox.client.fetchAgentTimeline(agentId)).entries.flatMap(({ item }) =>
        item.type === "notification" ? [item.message] : []);
      const goal = async () =>
        muxGoalGetRpc.output.parse(await sandbox.client.invokePluginRpc("paseo-mux", muxGoalGetRpc.name, { agentId }));
      /** A goal that is never met: the turn Claude starts by itself to go on is held. */
      const startGoal = async (condition: string) => {
        await send(`/goal unmet: ${condition}`);
        await waitFor("an active goal", async () => ((await goalStatus()) === "active" ? true : undefined));
        await waitFor("Claude to go on by itself", () => (api.startedHolds.has(`goal ${condition}`) ? true : undefined));
        await waitFor("a not-met row", async () => ((await notes()).includes("Goal not met yet: not yet") ? true : undefined));
      };
      const gone = () => waitFor("no goal", async () => ((await goalStatus()) === null ? true : undefined));

      await startGoal("the build passes");
      expect(await goal()).toMatchObject({ status: "active", condition: "unmet: the build passes", reason: "not yet" });
      // What `Clear goal` sends: the adapter's command, as a steer into the running turn.
      await sandbox.client.sendMessage(agentId, (await goal())!.clearCommand, { messageId: "msg-clear-goal", activeTurnBehavior: "steer" });
      await gone();
      expect((await snapshot())?.status).toBe("running");
      // An Esc would have made Claude abort this request.
      expect(api.abortedHolds.has("goal the build passes")).toBe(false);
      api.releaseHold("goal the build passes");
      await waitForIdle();
      expect((await notes()).filter((n) => n === "Goal cleared")).toHaveLength(1);
      expect(await goal()).toBeNull();

      await startGoal("the tests pass");
      await sandbox.client.cancelAgent(agentId);
      await waitFor("Claude to abort the request", () => (api.abortedHolds.has("goal the tests pass") ? true : undefined));
      await waitForIdle();
      await waitFor("the notice", async () => ((await notes()).some((n) => n.startsWith("Stopped, but the goal is still active")) ? true : undefined));
      expect(await goalStatus()).toBe("active");
      await sandbox.typeLine((await overviewRow())!.terminalId!, "/goal clear");
      await gone();
      await waitForIdle();
    }, 120_000);

    it("Allow on a tool approval runs the command, Deny does not", async () => {
      await send("bash: touch allowed.txt");
      await answerCard(/allowed\.txt/, "allow");
      await waitFor("the allowed command", () => (existsSync(join(workDir, "allowed.txt")) ? true : undefined));
      await waitForIdle();

      await send("bash: touch denied.txt");
      await answerCard(/denied\.txt/, "deny");
      await waitForIdle();

      await send("after approvals");
      await waitForReply("reply: after approvals");
      expect(existsSync(join(workDir, "denied.txt"))).toBe(false);
    }, 90_000);

    const pick = async (card: RegExp, header: string, label: string) => {
      const shown = await waitFor(`question card ${card}`, async () =>
        (await snapshot())?.pendingPermissions?.find((p) => p.kind === "question" && card.test(p.title ?? "")),
      );
      await new Promise((r) => setTimeout(r, 1_000));
      await sandbox.client.respondToPermission(agentId, shown.id, { behavior: "allow", updatedInput: { answers: { [header]: label } } });
    };

    it("answers a multi-question prompt one question at a time, and submits only on the last card", async () => {
      const questions = [
        { question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "SQLite", description: "file" }, { label: "PostgreSQL", description: "server" }] },
        { question: "Which test runner?", header: "Testing", multiSelect: false, options: [{ label: "Vitest", description: "fast" }, { label: "Node test", description: "built in" }] },
      ];

      await send(`ask: ${JSON.stringify(questions)}`);
      await pick(/^\(1\/2\) Which database/, "Database", "PostgreSQL");
      await pick(/^\(2\/2\) Which test runner/, "Testing", "Vitest");
      await pick(/Database: PostgreSQL\n- Testing: Vitest/, "Submit", "Submit answers");
      await waitFor("both answers to reach the model", async () =>
        (await sandbox.client.fetchAgentTimeline(agentId)).entries.some(({ item }) =>
          item.type === "assistant_message" && /^tool done: .*PostgreSQL.*Vitest/s.test(item.text)) ? true : undefined,
      );
      await waitForIdle();

      await send(`ask: ${JSON.stringify(questions.map((q) => ({ ...q, question: `${q.question.slice(0, -1)} now?` })))}`);
      await pick(/^\(1\/2\) Which database now/, "Database", "SQLite");
      await pick(/^\(2\/2\) Which test runner now/, "Testing", "Node test");
      await pick(/Database: SQLite\n- Testing: Node test/, "Submit", "Cancel");
      await waitForIdle();
      expect((await snapshot())?.pendingPermissions ?? []).toEqual([]);
      await send("after questions");
      await waitForReply("reply: after questions");
    }, 120_000);

    it("ticks exactly the chosen options of a multi-select question, then submits them", async () => {
      const question = (text: string) => [{
        question: text, header: "Features", multiSelect: true,
        options: [{ label: "Logging", description: "logs" }, { label: "Metrics, all of them", description: "numbers" }, { label: "Tracing", description: "spans" }],
      }];
      // Claude Code may quote an answer that contains a comma.
      const cases = [
        ["Which features?", "Logging, Tracing", /"Which features\?"="Logging, Tracing"/],
        ["Which features now?", "Metrics, all of them", /"Which features now\?"="{1,2}Metrics, all of them"/],
      ] as const;
      for (const [text, chosen, result] of cases) {
        await send(`ask: ${JSON.stringify(question(text))}`);
        await pick(new RegExp(`^${text.replace("?", "\\?")}`), "Features", chosen);
        await waitFor("exactly the chosen options to reach the model", async () =>
          (await sandbox.client.fetchAgentTimeline(agentId)).entries.some(({ item }) =>
            item.type === "assistant_message" && item.text.startsWith("tool done: ") && result.test(item.text)) ? true : undefined,
        );
        await waitForIdle();
      }
    }, 120_000);

    // Claude Code draws the same dialog on every terminal; only tmux can give this pane another size here.
    it.runIf(backend === "tmux")("answers a multi-question prompt in a phone-size pane", async () => {
      const terminalId = (await overviewRow())!.terminalId!;
      const options = (a: string, b: string) => [{ label: a, description: "first" }, { label: b, description: "second" }];
      const questions = [
        { question: "Which store?", header: "Database", multiSelect: false, options: options("SQLite", "PostgreSQL") },
        { question: "Which runner?", header: "Test runner", multiSelect: false, options: options("Vitest", "Node test") },
        { question: "Which host?", header: "Deployment", multiSelect: false, options: options("Container", "Own server") },
      ];
      onTestFinished(() => sandbox.resizeTmuxPane(terminalId, 120, 40));
      await sandbox.resizeTmuxPane(terminalId, 40, 24);

      await send(`ask: ${JSON.stringify(questions)}`);
      await pick(/^\(1\/3\) Which store/, "Database", "PostgreSQL");
      await pick(/^\(2\/3\) Which runner/, "Test runner", "Vitest");
      await pick(/^\(3\/3\) Which host/, "Deployment", "Own server");
      await pick(/Database: PostgreSQL\n- Test runner: Vitest\n- Deployment: Own server/, "Submit", "Submit answers");
      await waitFor("the answers to reach the model", async () =>
        (await sandbox.client.fetchAgentTimeline(agentId)).entries.some(({ item }) =>
          item.type === "assistant_message" && /^tool done: .*PostgreSQL.*Vitest.*Own server/s.test(item.text)) ? true : undefined,
      );
      await waitForIdle();
    }, 120_000);

    it("Stop ends a running turn, and the next message works", async () => {
      await send("hold: long-answer");
      await waitFor("the held answer", () => (api.startedHolds.has("long-answer") ? true : undefined));
      await waitFor("running chat", async () => ((await snapshot())?.status === "running" ? true : undefined));
      await sandbox.client.cancelAgent(agentId);
      await waitFor("Claude to abort the request", () => (api.abortedHolds.has("long-answer") ? true : undefined));
      await waitForIdle();

      await send("after stop");
      await waitForReply("reply: after stop");
      for (const text of ["hold: long-answer", "after stop"]) {
        expect(api.userTexts().filter((t) => t === text)).toHaveLength(1);
      }
    }, 90_000);

    // On herdr-core Claude Code then reports OSC 7501 `error`, which used to read as an unknown state (#691).
    it("the next message works after a turn that ended with an API error", async () => {
      await send("fail: bad request");
      await waitFor("the error in the chat", async () =>
        (JSON.stringify((await sandbox.client.fetchAgentTimeline(agentId)).entries).includes("fake bad request") ? true : undefined));
      // Paseo shows a chat whose last turn failed as `error`.
      await waitFor("the failed turn to end", async () => ((await snapshot())?.status !== "running" ? true : undefined));

      await send("after api error");
      await waitForReply("reply: after api error");
      expect(api.userTexts().filter((t) => t === "after api error")).toHaveLength(1);
    }, 90_000);

    // The queue hint differs by terminal (`ctrl+x ctrl+s` on tmux, `ctrl+enter` on herdr-core and Rex).
    it("Send now makes a working Claude take its queued messages at once, each shown once", async () => {
      const steers = async () =>
        muxPendingSteersRpc.output.parse(await sandbox.client.invokePluginRpc("paseo-mux", muxPendingSteersRpc.name, { agentId }));
      const terminalId = (await overviewRow())!.terminalId!;
      // A failure must not leave the turn held and messages queued for the cases that follow. Unlike a `finally`, this
      // runs after `afterEach`, which prints the screen as the failure left it.
      onTestFinished(async () => {
        if (api.abortedHolds.has("queued-behind")) return;
        api.releaseHold("queued-behind");
        await waitFor("an empty queue card", async () => ((await steers()).items.length === 0 ? true : undefined));
        await waitForIdle();
      });
      await send("hold: queued-behind");
      await waitFor("the held answer", () => (api.startedHolds.has("queued-behind") ? true : undefined));
      await waitFor("running chat", async () => ((await snapshot())?.status === "running" ? true : undefined));
      const queued = ["queued one", "queued two"];
      for (const text of queued) {
        await sandbox.client.sendMessage(agentId, text, { messageId: `msg-${text}`, activeTurnBehavior: "steer" });
      }
      await waitFor("the queue card with Send now", async () => {
        const card = await steers();
        return card.items.length === queued.length && card.canSendNow ? true : undefined;
      });
      await waitFor("the terminal's hint", async () => ((await sandbox.readScreen(terminalId)).includes("to send now") ? true : undefined));

      expect(await sandbox.client.invokePluginRpc("paseo-mux", muxSteersSendNowRpc.name, { agentId })).toEqual({ result: "sent" });
      await waitFor("Claude to abort the reply", () => (api.abortedHolds.has("queued-behind") ? true : undefined));
      await waitForReply("reply: queued two");
      await waitFor("an empty queue card", async () => ((await steers()).items.length === 0 ? true : undefined));
      for (const text of queued) {
        expect(api.userTexts().filter((t) => t === text)).toHaveLength(1);
        expect(await rows("user_message", text)).toHaveLength(1);
      }

      await send("after send now");
      await waitForReply("reply: after send now");
      expect(api.userTexts().filter((t) => t === "after send now")).toHaveLength(1);
    }, 90_000);

    // Claude Code's grey suggestion reads like a typed draft: in herdr-core's plain text (#140), and on tmux and Rex
    // when its drawn cursor over the first letter is taken for one (#581).
    it("a message and /clear go through while Claude Code shows a grey suggestion", async () => {
      const terminalId = (await overviewRow())!.terminalId!;
      const suggestionShown = () =>
        waitFor("the grey suggestion", async () =>
          (await sandbox.readScreen(terminalId)).includes(PROMPT_SUGGESTION) ? true : undefined,
        );
      await suggestionShown();
      await send("over the suggestion");
      await waitForReply("reply: over the suggestion");
      expect(api.userTexts().filter((text) => text === "over the suggestion")).toHaveLength(1);

      await suggestionShown();
      await send("/clear");
      await waitFor("the cleared screen", async () =>
        (await sandbox.readScreen(terminalId)).includes("reply: over the suggestion") ? undefined : true,
      );
      expect(api.userTexts()).not.toContain(PROMPT_SUGGESTION);
      // Claude keeps the switched model across /clear, and so does the composer (#438).
      expect(await shownModel()).toMatch(/^claude-opus-/);
    }, 90_000);

    // `/restart` (only offered with a login, so not here) leaves Claude alive without its session file for a second or two.
    it("the chat pauses while Claude Code's session file is missing, and goes on once it is back", async () => {
      const sync = async () =>
        muxChatResyncRpc.output.parse(await sandbox.client.invokePluginRpc("paseo-mux", muxChatResyncRpc.name, { agentId })).status;
      const sessionsDir = join(sandbox.home, ".claude", "sessions");
      const files = (await readdir(sessionsDir)).filter((name) => name.endsWith(".json"));
      expect(files).toHaveLength(1);
      const file = join(sessionsDir, files[0]!);
      await rename(file, `${file}.away`);
      try {
        // Not "readonly", which would be for good.
        expect(await waitFor("the chat to notice", async () => {
          const status = await sync();
          return status === "idle" ? undefined : status;
        })).toBe("unknown");
      } finally {
        await rename(`${file}.away`, file);
      }
      await waitFor("the chat to go on", async () => ((await sync()) === "idle" ? true : undefined));

      await send("after the gap");
      await waitForReply("reply: after the gap");
      expect(api.userTexts().filter((text) => text === "after the gap")).toHaveLength(1);
    }, 90_000);

    // A back-to-back no-op `/compact` finishes locally in ~5 ms without working spinner; chat must still settle idle (#593).
    it("back-to-back /compact settles idle and accepts the next message", async () => {
      await sandbox.client.sendMessage(agentId, "/compact", { messageId: "msg-compact-1" });
      await waitForIdle();
      await sandbox.client.sendMessage(agentId, "/compact", { messageId: "msg-compact-2" });
      await waitForIdle();

      await send("after double compact");
      await waitForReply("reply: after double compact");
      expect(api.userTexts().filter((text) => text === "after double compact")).toHaveLength(1);
    }, 90_000);

    // Claude Code writes an idle switch to its transcript only with the next prompt (#589).
    it("the mode selector switches the idle session with Shift+Tab", async () => {
      const mode = async () => (await snapshot())?.currentModeId;
      const screen = async () => sandbox.readScreen((await overviewRow())!.terminalId!);
      const sent = api.userTexts().length;
      await sandbox.client.setAgentMode(agentId, "plan");
      expect(await screen()).toContain("plan mode on");
      expect(await waitFor("Plan in Paseo", async () => ((await mode()) === "plan" ? true : undefined))).toBe(true);
      expect(api.userTexts()).toHaveLength(sent);

      await send("while planning");
      await waitForReply("reply: while planning");
      await waitForIdle();
      expect(await mode()).toBe("plan");

      await sandbox.client.setAgentMode(agentId, "default");
      expect(await screen()).toContain("manual mode on");
      await waitFor("Always Ask in Paseo", async () => ((await mode()) === "default" ? true : undefined));
    }, 90_000);

    // herdr-core and Rex pass on Claude's own report, which stays `working` until the last background shell exits.
    it("a background shell is counted, and does not keep the chat running", async () => {
      await send("bg: sleep 300");
      await waitFor("the shell count", async () => ((await overviewRow())?.backgroundShellCount === 1 ? true : undefined));
      await waitForIdle();
      // Longer than the 5 s for which a leftover `working` after a turn is ignored.
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 1_000));
        expect([(await snapshot())?.status, (await overviewRow())?.status]).toEqual(["idle", expect.stringMatching(/^(idle|done)$/)]);
      }

      await send("with a shell running");
      await waitForReply("reply: with a shell running");
      expect(api.userTexts().filter((text) => text === "with a shell running")).toHaveLength(1);
      expect((await overviewRow())?.backgroundShellCount).toBe(1);
    }, 90_000);

    // With an agent beside the shell, Claude's report names no shells and its footer only a total (#709).
    it("a background agent beside the shell is counted from the footer's total", async ({ onTestFinished }) => {
      // A `finally` for a failure too, after `afterEach` has printed its screen: a sub-agent left running, or Claude's
      // turn about its completion, would fail the next case as well.
      onTestFinished(async () => {
        api.releaseHold("helper");
        await waitForReply("reply:").catch(() => {});
      }, 60_000);
      await send("agent: hold: helper");
      await waitFor("the agent to run", async () => (api.startedHolds.has("helper") ? true : undefined));
      await waitFor("the task total", async () => {
        const row = await overviewRow();
        return row?.backgroundTaskCount === 2 && row.backgroundShellCount === undefined ? true : undefined;
      });
      api.releaseHold("helper");
      await waitFor("the shell count again", async () => ((await overviewRow())?.backgroundShellCount === 1 ? true : undefined));
      // Claude answers the agent's completion notice in a turn of its own.
      await waitForReply("reply:");
    }, 90_000);

    // The shell of the tests above still runs, so Claude's report names both.
    it("a monitor is counted, and does not keep the chat running", async () => {
      await send("monitor: sleep 300");
      await waitFor("the task total", async () => ((await overviewRow())?.backgroundTaskCount === 2 ? true : undefined));
      await waitForIdle();
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 1_000));
        expect([(await snapshot())?.status, (await overviewRow())?.status]).toEqual(["idle", expect.stringMatching(/^(idle|done)$/)]);
      }

      await send("with a monitor running");
      await waitForReply("reply: with a monitor running");
      expect(api.userTexts().filter((text) => text === "with a monitor running")).toHaveLength(1);
    }, 90_000);

    it("+ New resumes the conversation from before /clear with its history, once, and never the one that is open", async () => {
      const savedSessions = async () => {
        const result = await sandbox.client.invokePluginRpc("paseo-mux", muxPastSessionsRpc.name, { provider: "mux-claude", cwd: workDir });
        return muxPastSessionsRpc.output.parse(result).sessions;
      };
      const resume = (id: string, model?: string) =>
        sandbox.client.createAgent({ provider: "mux-claude", cwd: workDir, modeId: "default", ...(model ? { model } : {}), providerOptions: { [MUX_RESUME_OPTION]: id } });

      const firstChat = agentId;
      const listed = await savedSessions();
      const open = listed.find((session) => session.use === "running");
      const saved = listed.find((session) => session.title === "hello");
      expect(open?.pane?.agentId).toBe(firstChat);
      expect(saved).toMatchObject({ use: "free", refusal: null, pane: null });
      await expect(resume(open!.id)).rejects.toThrow(/already open/);

      agentId = (await resume(saved!.id, "opus")).id;
      await sandbox.client.invokePluginRpc("paseo-mux", muxChatReadyRpc.name, { agentId });
      await waitFor("the earlier conversation", async () => ((await rows("assistant_message", "reply: hello")).length > 0 ? true : undefined));
      await waitForIdle();
      expect(await rows("user_message", "hello")).toHaveLength(1);
      expect(await rows("user_message", "with a shell running")).toHaveLength(0);
      await send("after resume");
      await waitForReply("reply: after resume");
      expect(api.userTexts().filter((text) => text === "after resume")).toHaveLength(1);

      const again = await savedSessions();
      expect(again.find((session) => session.id === saved!.id)).toMatchObject({ use: "running", pane: { agentId } });
      await expect(resume(saved!.id)).rejects.toThrow(/already open/);
    }, 120_000);

    it("+ New without a mode shows the mode Claude Code started in, before the first message", async () => {
      agentId = (await sandbox.client.createAgent({ provider: "mux-claude", cwd: workDir, model: "opus", thinkingOptionId: "high" })).id;
      const sent = api.userTexts().length;
      const mode = await waitFor("a permission mode in Paseo", async () => (await snapshot())?.currentModeId ?? undefined);
      const line = { default: "manual mode on", acceptEdits: "accept edits on", plan: "plan mode on", auto: "auto mode on" }[mode];
      expect(line, mode).toBeDefined();
      expect(await sandbox.readScreen((await overviewRow())!.terminalId!)).toContain(line);
      expect((await snapshot())?.thinkingOptionId).toBe("high");
      expect(api.userTexts()).toHaveLength(sent);
    }, 60_000);
  });
});
