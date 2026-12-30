/**
 * Opt-in: a message to an archived chat whose pane is gone resumes the session of the real CLI, in the same chat.
 *
 * Spends LLM tokens (two short prompts per agent), so it is gated on `PASEO_MUX_REAL_CLI_PROMPTS=1` and is part of
 * neither PR CI nor `npm test`. Run from `plugin/`:
 *   PASEO_MUX_REAL_CLI_PROMPTS=1 npm run test:e2e:real-cli-resume
 * As root, `herdr-core` does not report Pi's session by id, so the Pi case cannot meet the two ways of naming one
 * session. To cover that, run it as another user, for example from a root shell:
 *   unshare --user --map-user=1000 --map-group=1000 -- env PASEO_MUX_REAL_CLI_PROMPTS=1 npm run test:e2e:real-cli-resume
 */
import { randomInt } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { muxCompanionRpc, muxOverviewRpc } from "../shared/rpc.js";
import { createSlashSandbox, HC_BIN, hasBinary, PLUGIN_ID, readBinaryVersion, resolveHostClaudeAuth, type SlashSandbox, waitFor } from "./support/real-cli-slash-harness.js";

const runnable = process.env.PASEO_MUX_REAL_CLI_PROMPTS === "1" && hasBinary("paseo", ["--version"]) && hasBinary(HC_BIN, ["--version"]);

const readJson = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path, "utf8").catch(() => "{}")) as Record<string, unknown>;
const pick = (from: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));

describe.skipIf(!runnable)("real CLI: resume an archived chat (opt-in, spends tokens)", () => {
  let sb: SlashSandbox;

  beforeAll(async () => {
    sb = await createSlashSandbox();
    // A host that signs in through its settings (a helper or a gateway) needs them in the sandbox too.
    if (!resolveHostClaudeAuth()) {
      const settings = join(sb.homeDir, ".claude", "settings.json");
      const host = pick(await readJson(join(homedir(), ".claude", "settings.json")), ["apiKeyHelper", "env", "model"]);
      await writeFile(settings, JSON.stringify({ ...(await readJson(settings)), ...host }), { mode: 0o600 });
    }
    const piSettings = join(sb.piAgentDir, "settings.json");
    const hostPi = await readJson(join(homedir(), ".pi", "agent", "settings.json"));
    await writeFile(piSettings, JSON.stringify({ ...(await readJson(piSettings)), ...pick(hostPi, ["defaultProvider", "defaultModel"]) }));
    console.log(`[real-cli-resume] paseo=${readBinaryVersion("paseo")} claude=${readBinaryVersion("claude")} codex=${readBinaryVersion("codex")} pi=${readBinaryVersion("pi")} screens=${sb.screensDir}`);
  }, 180_000);

  afterAll(async () => { await sb?.teardown(); }, 90_000);

  const terminalOf = async (agentId: string): Promise<string | undefined> =>
    ((await sb.client.fetchAgent(agentId)) as { agent?: { metadata?: { mux?: { terminalId?: string } } } } | null)?.agent?.metadata?.mux?.terminalId;
  const texts = async (agentId: string, terminalId: string) => (await sb.inspectPaseoState(agentId, terminalId)).timelineTexts;
  const replied = (agentId: string, terminalId: string, from: number, word: string) =>
    waitFor(`a reply with ${word}`, async () => {
      const rows = (await texts(agentId, terminalId)).slice(from);
      return rows.some((row) => row.type === "assistant_message" && row.text.includes(word)) ? rows : undefined;
    }, 90_000, 500).catch(async (error) => {
      const state = await sb.inspectPaseoState(agentId, terminalId);
      const screen = await sb.readScreen(terminalId.replace(/^hc:/, "")).catch(String);
      console.log(`[real-cli-resume] no reply: from=${from} status=${state.status} notices=${JSON.stringify(state.notices)}\nrows=${JSON.stringify(state.timelineTexts)}\n${(await resumeLogs()).join("\n")}\n${screen}`);
      throw error;
    });
  const agentRows = async (kind: string) =>
    (await sb.call(muxOverviewRpc, {})).workspaces.flatMap((w) => w.tabs.flatMap((t) => t.agents)).filter((a) => a.kind === kind);

  /** Opens a chat, lets the agent learn a word, archives the chat and closes its pane. */
  async function archivedChat(id: string, cwd: string) {
    const word = `PELICAN${randomInt(1000, 9999)}`;
    const { id: agentId } = await sb.client.createAgent({ provider: `mux-${id}`, cwd });
    const first = await sb.sendViaPaseo(agentId, `The code word is ${word}. Do not use tools. Reply with only the code word.`);
    expect(first.delivery, first.message ?? "").toBe("accepted");
    const oldTerminal = await waitFor("the chat's terminal", () => terminalOf(agentId));
    await replied(agentId, oldTerminal, 0, word);
    await waitFor("idle", async () => ((await sb.inspectPaseoState(agentId, oldTerminal)).status === "idle" ? true : undefined), 60_000, 500);
    // The model Paseo records for the chat is what a resume could wrongly ask for (a gateway's own name).
    await waitFor("the chat's model", async () => ((await sb.client.fetchAgent(agentId)) as { agent?: { model?: string | null } } | null)?.agent?.model || undefined, 20_000);
    const before = await texts(agentId, oldTerminal);
    await sb.client.archiveAgent(agentId);
    await sb.killHcTerminal(oldTerminal.replace(/^hc:/, ""));
    await waitFor("the pane to be gone", async () => ((await agentRows(id)).some((a) => a.terminalId === oldTerminal) ? undefined : true));
    return { agentId, oldTerminal, word, before };
  }

  const resumeLogs = async () => (await sb.client.getPluginLogs(PLUGIN_ID)).map((entry) => entry.message).filter((m) => /resum|frozen|delivery_/.test(m)).slice(-8);

  for (const spec of [
    { id: "claude", cwd: () => sb.claudeWorkDir },
    { id: "codex", cwd: () => sb.codexWorkDir },
    { id: "pi", cwd: () => sb.piWorkDir },
  ]) {
    it.skipIf(!hasBinary(spec.id, ["--version"]))(`${spec.id}: remembers the conversation, in the same chat and a new pane`, async () => {
      if (spec.id === "pi") {
        expect((await sb.call(muxCompanionRpc, { action: "install" })).state).toBe("current");
        if (process.getuid?.() === 0) console.warn("[real-cli-resume] running as root: NOT covered for Pi naming its session by id (see the file header)");
      }
      const { agentId, oldTerminal, word, before } = await archivedChat(spec.id, spec.cwd());

      const startedAt = Date.now();
      const sent = await sb.sendViaPaseo(agentId, "What is the code word? Do not use tools. Reply with only the code word.");
      console.log(`[real-cli-resume] ${spec.id} ${Date.now() - startedAt}ms ${JSON.stringify(sent)}\n${(await resumeLogs()).join("\n")}`);
      const terminal = await terminalOf(agentId);
      if (terminal) await sb.saveScreen(spec.id, "resume", "after", await sb.readScreen(terminal.replace(/^hc:/, "")), { ...sent });
      expect(sent.delivery, sent.message ?? "").toBe("accepted");
      expect(terminal).not.toBe(oldTerminal);
      const added = await replied(agentId, terminal!, before.length, word);

      expect(added.filter((row) => row.type === "user_message")).toHaveLength(1);
      expect((await texts(agentId, terminal!)).slice(0, before.length)).toEqual(before);
      expect((await agentRows(spec.id)).map((a) => a.terminalId)).toEqual([terminal]);
    }, 240_000);
  }
});
