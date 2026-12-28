/**
 * A skill picked in Paseo's `/` menu must reach the agent under the name that runs it: Pi's is `/skill:<name>`,
 * Codex's is `$<name>`. Transcript lines here are synthetic, in the shape Codex 0.177.4 and Pi 1.10.0 record.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { listCodexCommands, rewriteCodexSkillPrompt } from "../server/harness/codex/commands.js";
import { parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import { classifyPiSlashInput, listPiCommands } from "../server/harness/pi/commands.js";
import { mapPiBranchToProviderItems, piUserText } from "../server/harness/pi/to-provider-items.js";
import { createTuiPromptSupport } from "../server/harness/tui-prompt.js";
import type { HarnessAdapter, HarnessCommand, PromptDeliveryContext } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { REAL_HERDR_CORE_CAPS } from "./support/backend-caps.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function writeTree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pmx-skill-names-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const byName = (commands: readonly HarnessCommand[]) => new Map(commands.map((cmd) => [cmd.name, cmd]));
const md = (description: string) => `---\ndescription: ${description}\n---\n`;

describe("Pi skill names", () => {
  it("lists a skill as /skill:<name>, beside a prompt template of the same name, and classifies it as a turn", async () => {
    const root = await writeTree({
      "agent/skills/triage/SKILL.md": md("Skill"),
      "agent/prompts/triage.md": md("Template"),
      "work/.pi/skills/local/SKILL.md": md("Project skill"),
    });
    const listed = await listPiCommands({ cwd: join(root, "work"), host: { home: root, env: { PI_CODING_AGENT_DIR: join(root, "agent") } } });
    const commands = byName(listed);
    expect(commands.get("skill:triage")).toMatchObject({ kind: "skill", description: "Skill" });
    expect(commands.get("skill:local")).toMatchObject({ kind: "skill" });
    expect(commands.get("triage")).toMatchObject({ kind: "command", description: "Template" });
    expect(commands.has("local")).toBe(false);
    expect(commands.get("compact")?.kind).toBe("command");
    expect(classifyPiSlashInput("/skill:triage the logs", { discoveredCommands: listed })).toBe("turn");
  });

  it("shows and matches an expanded skill as the command that was typed", () => {
    const block = '<skill name="triage" location="/s/triage/SKILL.md">\nReferences are relative to /s/triage.\n\n# Steps\n</skill>';
    expect(piUserText([{ type: "text", text: `${block}\n\nthe logs\nplease` }])).toBe("/skill:triage the logs\nplease");
    expect(piUserText(block)).toBe("/skill:triage");
    // The whole file is folded before the display limit cuts anything.
    expect(piUserText(block.replace("# Steps", "x".repeat(40_000)))).toBe("/skill:triage");
    const quoted = `look at this:\n${block}`;
    expect(piUserText(quoted)).toBe(quoted);
    const { items } = mapPiBranchToProviderItems(
      [{ type: "message", id: "u1", parentId: null, timestamp: "2026-10-01T10:00:00.000Z", lineIndex: 1, message: { role: "user", content: block } } as never],
      "pi:s",
    );
    expect(items).toMatchObject([{ type: "user_message", text: "/skill:triage" }]);
  });
});

describe("Codex skill names", () => {
  it("says what a listed skill is sent as, and lets a custom prompt keep its name", async () => {
    const root = await writeTree({
      "codex/skills/review-notes/SKILL.md": md("Notes"),
      "codex/skills/status/SKILL.md": md("Named like a command"),
      "codex/prompts/deploy.md": md("Prompt"),
      "work/.agents/skills/deploy/SKILL.md": md("Project skill"),
      "work/.agents/skills/review-notes/SKILL.md": md("Project notes"),
    });
    const commands = byName(await listCodexCommands({ cwd: join(root, "work"), host: { home: root, env: { CODEX_HOME: join(root, "codex") } } }));
    expect(commands.get("review-notes")).toMatchObject({ kind: "skill", description: "Sent as $review-notes · Project notes" });
    expect(commands.get("deploy")).toMatchObject({ kind: "command", description: "Prompt" });
    expect(commands.get("status")?.description).not.toContain("$status");
  });

  it("rewrites only a listed skill's /name at the very start of the message", () => {
    const listed: HarnessCommand[] = [
      { name: "triage", description: "d", kind: "skill" },
      { name: "deploy", description: "d", kind: "command" },
      { name: "review", description: "d", kind: "command" },
      // Skills that share a name with a Codex command, in the classification table or not.
      { name: "theme", description: "d", kind: "skill" },
      { name: "Quit", description: "d", kind: "skill" },
    ];
    expect(rewriteCodexSkillPrompt("/triage", listed)).toBe("$triage ");
    expect(rewriteCodexSkillPrompt("/triage the logs", listed)).toBe("$triage the logs ");
    expect(rewriteCodexSkillPrompt("/triage\nsecond line\n", listed)).toBe("$triage\nsecond line ");
    for (const text of [
      "/review", "/deploy", "/theme", "/Quit", "/unknown", "/Triage", "/triage/notes.md", "/tmp/triage",
      "run /triage", " /triage", "$triage", "$triage args", "triage",
    ]) {
      expect(rewriteCodexSkillPrompt(text, listed), text).toBeNull();
    }
    expect(rewriteCodexSkillPrompt("/triage", [])).toBeNull();
  });

  const userLine = (text: string) =>
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const SKILL_FILE = "<skill>\n<name>triage</name>\n<path>/s/triage/SKILL.md</path>\n---\nname: triage\n---\n# Steps\n\n</skill>";

  it("does not show the skill file Codex adds as a second user row", () => {
    const rows = (...lines: string[]) =>
      parseCodexSnapshot(lines, { namespace: "codex:s" }).items.flatMap((item) => (item.type === "user_message" ? [item.text] : []));
    expect(rows(userLine("$triage the logs"), userLine(SKILL_FILE))).toEqual(["$triage the logs"]);
    for (const typed of [`what is this?\n${SKILL_FILE}`, "<skill>\n</skill>", "<skill>use it</skill>"]) {
      expect(rows(userLine(typed))).toEqual([typed]);
    }
  });

  const agentOf = (): AgentInfo => ({ terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: "idle",
    agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
    launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 });

  const event = (type: string) => JSON.stringify({ type: "event_msg", payload: { type, turn_id: "t0" } });

  async function setupSession(commands: readonly HarnessCommand[] | null) {
    const agent = agentOf();
    const lines: string[] = [event("task_started"), userLine("earlier"), event("task_complete")];
    const sent: Array<{ text: string; delivery: string; mayOpenCompletion: boolean }> = [];
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(),
      supportsSteer: true,
      imagePasteMode: "bracketed-each",
      rewritePrompt: codexAdapter.rewritePrompt,
      classifySlashInput: codexAdapter.classifySlashInput,
      listCommands: async () => {
        if (commands === null) throw new Error("unreadable");
        return commands;
      },
      openTranscript: () => ({
        snapshot: async () => ({ ...parseCodexSnapshot(lines, { namespace: "codex:s" }), extendsPrevious: () => true }),
        subscribe: () => () => {},
        close: () => {},
      }),
      submitPrompt: async (_target, text, ctx) => {
        sent.push({ text, delivery: ctx.delivery ?? "auto", mayOpenCompletion: ctx.mayOpenCompletion === true });
        return { type: "accepted" };
      },
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s", bindingOf(agent, adapter), {
      adapter, listAgents: async () => [structuredClone(agent)], imagePasteSettleMs: 0,
      request: mockBackendRequest(async (method) => method === "pane.process_info"
        ? { type: "pane_process_info", process_info: { pane_id: "pane", foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } }
        : { type: "ok" }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    cleanups.push(() => session.close());
    await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    await session.live.reconcile();
    return {
      session, sent,
      record: (text: string) => lines.push(userLine(text)),
      setStatus: (status: AgentStatus) => { agent.agent_status = status; agent.state_change_seq++; },
      send: (id: string, input: ProviderPrompt["input"], delivery: "auto" | "steer" = "auto") =>
        session.prompt({ clientMessageId: id, delivery, input }),
      rows: () => events.flatMap((e) => e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId] as const] : []),
      results: () => events.flatMap((e) => e.type === "session.prompt_result" ? [e.result.type] : []),
    };
  }

  const LISTED: HarnessCommand[] = [{ name: "triage", description: "d", kind: "skill", effect: "turn" }];
  const command = (args: string) => ({ type: "command" as const, name: "triage", arguments: args });
  const message = (text: string) => ({ type: "message" as const, content: [{ type: "text" as const, text }] });

  it("sends $name, shows one row for it, and does not resend the same message", async () => {
    const s = await setupSession(LISTED);
    await s.send("p1", command("the logs"));
    expect(s.sent).toEqual([{ text: "$triage the logs ", delivery: "auto", mayOpenCompletion: true }]);
    s.setStatus("working");
    // Codex records the typed text without the trailing space, then the skill's file.
    s.record("$triage the logs");
    s.record(SKILL_FILE);
    await s.session.live.reconcile();
    expect(s.rows()).toEqual([["$triage the logs", "p1"]]);
    await s.send("p1", command("the logs"));
    expect(s.sent).toHaveLength(1);
    expect(s.results()).toEqual(["turn", "turn"]);
  });

  it("rewrites a steer and a message with an image too, and leaves other text alone", async () => {
    const s = await setupSession(LISTED);
    await s.send("p1", { type: "message", content: [
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" },
      { type: "text", text: "/triage" },
    ] });
    expect(s.sent).toEqual([{ text: "$triage ", delivery: "auto", mayOpenCompletion: true }]);
    s.setStatus("working");
    s.record("[Image #1] $triage");
    await s.session.live.reconcile();
    await s.send("p2", message("/triage again"), "steer");
    await s.send("p3", message("$triage as typed"), "steer");
    expect(s.sent.slice(1)).toEqual([
      { text: "$triage again ", delivery: "steer", mayOpenCompletion: true },
      { text: "$triage as typed", delivery: "steer", mayOpenCompletion: false },
    ]);
  });

  it("changes nothing when the command list could not be read", async () => {
    const s = await setupSession(null);
    await s.send("p1", message("/triage the logs"));
    expect(s.sent).toEqual([{ text: "/triage the logs", delivery: "auto", mayOpenCompletion: false }]);
  });
});

describe("a rewritten skill on a plain-text backend", () => {
  const FOOTER = "  gpt-5.5 default · /work";
  const IDLE = `› Ask Codex to do anything\n\n${FOOTER}\n`;
  // Codex 0.177.4 with its `$` popup open, where Enter inserts the name instead of submitting.
  const POPUP = `› pm-echo-skill      [Skill] Echo test skill.\n  enter insert · esc close\n\n› $pm-echo-skill\n\n${FOOTER}\n`;
  const TYPED = `› $pm-echo-skill\n\n${FOOTER}\n`;

  async function submit(afterPaste: string, ctx: Partial<PromptDeliveryContext>) {
    const writes: string[] = [];
    let screen = IDLE;
    const support = createTuiPromptSupport({ harness: "codex", label: "Codex", nativeKind: "codex", pasteText: true });
    const request = mockBackendRequest(async (method) => {
      if (method === "pane.read") return { type: "pane_read", read: { pane_id: "hc:t1", text: screen } };
      if (method === "agent.get") return { type: "agent_info", agent: { ...agentLike, agent: "codex" } };
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: { pane_id: "hc:t1", foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "codex" }] } };
      }
      writes.push(method);
      if (method === "pane.send_text") screen = afterPaste;
      if (method === "pane.guarded_send_keys") { screen = IDLE; return { type: "ok", mode: "best-effort" }; }
      if (method === "agent.prompt") return { type: "agent_prompted", agent: { ...agentLike, agent: "codex" } };
      return { type: "ok" };
    });
    const delivery = await support.submitPrompt(
      { pid: 100, instanceId: "100:1", paneId: "hc:t1", terminalId: "hc:t1", ref: null },
      "$pm-echo-skill ",
      { clientMessageId: "p1", delivery: "auto", signal: new AbortController().signal, request, capabilities: () => REAL_HERDR_CORE_CAPS, promptSettleMs: 0, ...ctx },
    );
    return { delivery, writes };
  }

  const agentLike: AgentInfo = { terminal_id: "hc:t1", pane_id: "hc:t1", agent: "codex", name: "demo", agent_status: "idle",
    workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
    launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0 };

  it("is verified on screen before one Enter", async () => {
    const { delivery, writes } = await submit(TYPED, { mayOpenCompletion: true });
    expect(delivery).toEqual({ type: "accepted" });
    expect(writes).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
  });

  it("gets no Enter while the completion popup is open", async () => {
    const { delivery, writes } = await submit(POPUP, { mayOpenCompletion: true });
    expect(delivery.type).toBe("written_not_submitted");
    expect(writes).toEqual(["pane.send_text"]);
  });

  it("leaves text the user typed as $name on its usual path", async () => {
    const { writes } = await submit(TYPED, {});
    expect(writes).toEqual(["agent.prompt"]);
  });
});
