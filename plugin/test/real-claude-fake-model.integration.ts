/**
 * The core chat scenarios with the real Claude Code CLI on each real backend. The model is a local fake
 * (`support/fake-anthropic-api.ts`), so a run needs no login, spends no tokens and gives the same answers every time.
 * The other daemon e2e suites use `fake-claude`, which cannot notice that the real CLI changed its screen or transcript.
 *
 * Run with `npm run test:e2e:fake-model`. PR CI pins the Claude Code version (`CLAUDE_CODE_VERSION` in `ci.yml`).
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { muxOverviewRpc } from "../shared/rpc.js";
import { type FakeAnthropicApi, startFakeAnthropicApi } from "./support/fake-anthropic-api.js";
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
  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ model: "sonnet" }));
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
      (await sandbox.client.fetchAgentTimeline(agentId)).entries.filter(
        ({ item }) => item.type === type && "text" in item && typeof item.text === "string" && item.text.trim() === text,
      );
    const send = (text: string) => sandbox.client.sendMessage(agentId, text, { messageId: `msg-${text}` });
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
        (await snapshot())?.pendingPermissions?.find((p) => text.test(`${p.title} ${p.description}`)),
      );
      await new Promise((r) => setTimeout(r, 1_000));
      await sandbox.client.respondToPermission(agentId, card.id, { behavior, selectedActionId: behavior });
      await waitFor("the card to close", async () => ((await snapshot())?.pendingPermissions?.length === 0 ? true : undefined));
    };

    beforeAll(async () => {
      api = await startFakeAnthropicApi();
      sandbox = await startRealCliSandbox({
        backend,
        agent: "claude",
        seed: seedClaudeConfig,
        env: (home) => ({
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          ANTHROPIC_API_KEY: API_KEY,
          ANTHROPIC_BASE_URL: api.baseUrl,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        }),
      });
      workDir = join(sandbox.root, "w");
      await mkdir(workDir);
    }, 120_000);

    afterEach(async ({ task }) => {
      if (task.result?.state !== "fail" || !agentId) return;
      const terminalId = (await overviewRow().catch(() => undefined))?.terminalId;
      const screen = terminalId ? await sandbox.readScreen(terminalId).catch(String) : "(no pane)";
      console.log(`[${backend}] screen when "${task.name}" failed:\n${screen}\ntyped so far: ${JSON.stringify(api.userTexts())}`);
    });

    afterAll(async () => {
      await sandbox?.stop();
      await api?.close();
    }, 60_000);

    it("+ New starts Claude, and Allow on the workspace-trust card makes it ready", async () => {
      // "Always Ask": the CLI's own default mode runs commands without an approval.
      agentId = (await sandbox.client.createAgent({ provider: "mux-claude", cwd: workDir, modeId: "default" })).id;
      await answerCard(/trust/i, "allow");
      // The startup dialog counts as a turn, and messages are refused until it has ended.
      await waitFor("the startup turn to end", async () => ((await overviewRow())?.finishedUnseen ? true : undefined));
      await waitForIdle();
      // Claude plays a logo animation for about a second after it starts. On tmux and Rex a message sent meanwhile can
      // stay unsent in the input box, because Enter is refused once anything on the screen has changed. That is a
      // known product bug; drop this wait when it is fixed.
      const { terminalId } = (await overviewRow())!;
      await waitFor("the startup animation to end", async () => {
        const before = await sandbox.readScreen(terminalId);
        await new Promise((r) => setTimeout(r, 1_000));
        return (await sandbox.readScreen(terminalId)) === before ? true : undefined;
      });
    }, 60_000);

    it("delivers messages once and shows each reply once", async () => {
      const messages = ["hello", "first line\nsecond line", "你好，世界"];
      for (const text of messages) {
        await send(text);
        await waitForReply(`reply: ${text}`);
      }
      expect(api.userTexts()).toEqual(messages);
      for (const text of messages) {
        expect(await rows("user_message", text)).toHaveLength(1);
        expect(await rows("assistant_message", `reply: ${text}`)).toHaveLength(1);
      }
    }, 90_000);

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
  });
});
