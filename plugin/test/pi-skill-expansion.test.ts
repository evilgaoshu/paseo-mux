/**
 * A skill sent through the Pi input companion must reach the model expanded as Pi expands it itself, because the
 * companion turns Pi's own expansion off. Runs the real companion over a real socket against a fake Pi.
 */
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderEvent, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, AgentStatus } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { listPiCommands } from "../server/harness/pi/commands.js";
import { inspectPiInput, piInputReachable, submitPiInput } from "../server/harness/pi/input.js";
import { submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { MAX_PI_SKILL_BYTES, type PiSkillDeps } from "../server/harness/pi/skill-expansion.js";
import { mapPiBranchToProviderItems } from "../server/harness/pi/to-provider-items.js";
import type { HarnessAdapter, PromptDeliveryContext } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { cleanupPi, startPi, waitFor } from "./pi-fake.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await cleanupPi();
});

const skill = (body: string, head = "description: Sort the logs") => `---\n${head}\n---\n\n${body}\n`;
const SECRET = "SECRET-SKILL-BODY";
const IDLE_SCREEN = `\n${"─".repeat(40)}\n\n${"─".repeat(40)}\n~/work\n`;

async function tree(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pmx-pi-skill-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries({ "work/keep": "", ...files })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

async function setup(files: Record<string, string>, after?: (root: string) => Promise<unknown>) {
  const root = await tree(files);
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  const env = { PI_CODING_AGENT_DIR: agentDir };
  // What the menu showed; taken before `after` breaks a file, as when it changes under an open chat.
  const listedCommands = await listPiCommands({ cwd, host: { home: root, env } });
  await after?.(root);
  const companion = await startPi();
  const ref = { kind: "path" as const, value: join(agentDir, "sessions", "--work--", "s.jsonl") };
  companion.pi.sessionFile = ref.value;
  await waitFor(() => piInputReachable(process.pid, companion.deps));
  const { instanceId } = await inspectPiInput(process.pid, ref, undefined, companion.deps);
  const skillDeps: PiSkillDeps = { home: root, env, processEnv: async () => ({ ...env, HOME: root }) };
  const writes: string[] = [];
  const request = mockBackendRequest(async (method, params) => {
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: "pane", text: IDLE_SCREEN } };
    writes.push(`${method}:${(params as { text?: string }).text ?? ""}`);
    return { type: "ok" };
  });
  const target = { pid: process.pid, instanceId, paneId: "pane", terminalId: "terminal", ref };
  const send = (text: string, ctx: Partial<PromptDeliveryContext> = {}, overrides: Partial<PiSkillDeps> = {}) =>
    submitPiPrompt(
      target,
      text,
      { delivery: "auto", signal: new AbortController().signal, request, cwd, listedCommands, ...ctx },
      { inputDeps: companion.deps, skillDeps: { ...skillDeps, ...overrides } },
    );
  /** What Pi 1.10.0's `_expandSkillCommand` produces for the file at `path` under the temp root. */
  const block = (name: string, path: string, body: string) =>
    `<skill name="${name}" location="${join(root, path)}">\nReferences are relative to ${dirname(join(root, path))}.\n\n${body}\n</skill>`;
  return { root, cwd, listedCommands, companion, instanceId, send, block, writes, skillDeps, ref };
}

const sent = (s: Awaited<ReturnType<typeof setup>>) => s.companion.pi.sent.map((item) => item.text);
const refused = (why: RegExp) => ({ type: "rejected", message: expect.stringMatching(why) });
async function trustWork(root: string, value: boolean) {
  await writeFile(join(root, "agent", "trust.json"), JSON.stringify({ [join(root, "work")]: value }));
}

describe("a skill sent through the Pi input companion", () => {
  it("is expanded to Pi's bytes, with and without arguments", async () => {
    const s = await setup({ "agent/skills/triage/SKILL.md": `\uFEFF---\r\nname: triage\r\ndescription: "Sort: the logs"\r\n---\r\n\r\n# Steps\r\n\r\n1. read\r\n` });
    const body = "# Steps\n\n1. read";
    const file = "agent/skills/triage/SKILL.md";
    expect(await s.send("/skill:triage")).toEqual({ type: "accepted" });
    expect(await s.send("/skill:triage   the logs\nand  the traces\n  ")).toEqual({ type: "accepted" });
    expect(sent(s)).toEqual([s.block("triage", file, body), `${s.block("triage", file, body)}\n\nthe logs\nand  the traces`]);
    expect(s.companion.pi.sent[0]!.options).toEqual({ expandPromptTemplates: false });
    expect(s.writes).toEqual([]);
  });

  it("is expanded for a steer too", async () => {
    const s = await setup({ "agent/skills/triage/SKILL.md": skill("# Steps") });
    s.companion.pi.idle = false;
    expect(await s.send("/skill:triage now", { delivery: "steer" })).toEqual({ type: "accepted" });
    expect(sent(s)).toEqual([`${s.block("triage", "agent/skills/triage/SKILL.md", "# Steps")}\n\nnow`]);
    expect(s.companion.pi.sent[0]!.options).toEqual({ expandPromptTemplates: false, deliverAs: "steer" });
  });

  it("sends an unlisted skill and ordinary text as they are", async () => {
    const s = await setup({ "agent/skills/triage/SKILL.md": skill("# Steps"), "agent/prompts/note.md": "Note" });
    const texts = ["/skill:xyz do it", "/skill:triage\nsecond line", "look at /skill:triage", "/note", "/skill:Triage"];
    for (const text of texts) expect(await s.send(text)).toEqual({ type: "accepted" });
    expect(await s.send("/skill:triage", { listedCommands: undefined })).toEqual({ type: "accepted" });
    expect(sent(s)).toEqual([...texts, "/skill:triage"]);
  });

  const both = { "agent/skills/triage/SKILL.md": skill("user copy"), "work/.pi/skills/triage/SKILL.md": skill("project copy") };

  it("takes the project's skill over the user's in a trusted folder, and refuses when trust is not recorded", async () => {
    const s = await setup(both);
    expect(await s.send("/skill:triage")).toEqual(refused(/trusts this folder/));
    await trustWork(s.root, false);
    expect(await s.send("/skill:triage")).toEqual(refused(/trusts this folder/));
    await trustWork(s.root, true);
    expect(await s.send("/skill:triage")).toEqual({ type: "accepted" });
    expect(sent(s)).toEqual([s.block("triage", "work/.pi/skills/triage/SKILL.md", "project copy")]);
  });

  it("follows the session's recorded folder and Pi's own configuration directory", async () => {
    const s = await setup({
      "agent/skills/triage/SKILL.md": skill("daemon's copy"),
      "other/skills/triage/SKILL.md": skill("Pi's copy"),
    });
    const processEnv = async () => ({ PI_CODING_AGENT_DIR: join(s.root, "other"), HOME: s.root });
    expect(await s.send("/skill:triage", {}, { processEnv })).toEqual({ type: "accepted" });
    expect(sent(s)).toEqual([s.block("triage", "other/skills/triage/SKILL.md", "Pi's copy")]);
  });

  it("needs the session file under the configuration directory when Pi's environment cannot be read", async () => {
    const s = await setup({ "agent/skills/triage/SKILL.md": skill("# Steps") });
    const processEnv = async () => null;
    expect(await s.send("/skill:triage", {}, { processEnv })).toEqual({ type: "accepted" });
    expect(await s.send("/skill:triage", {}, { processEnv, env: { PI_CODING_AGENT_DIR: join(s.root, "elsewhere") } }))
      .toEqual(refused(/another configuration directory/));
    expect(sent(s)).toHaveLength(1);
  });

  const user = { "agent/skills/triage/SKILL.md": skill(SECRET) };
  const file = (root: string) => join(root, "agent", "skills", "triage", "SKILL.md");

  it.each<[string, Record<string, string>, RegExp, ((root: string) => Promise<unknown>)?]>([
    ["became a symlink", user, /symlink/, async (root) => {
      await writeFile(join(root, "real.md"), skill(SECRET));
      await rm(file(root));
      await symlink(join(root, "real.md"), file(root));
    }],
    ["is gone", user, /with this name and a description/, (root) => rm(file(root))],
    ["is larger than the limit", { "agent/skills/triage/SKILL.md": skill(`${SECRET}${"x".repeat(MAX_PI_SKILL_BYTES)}`) }, /larger than 256 KiB/],
    ["has no description", { "agent/skills/triage/SKILL.md": `---\nname: triage\n---\n${SECRET}\n` }, /description/],
    ["has frontmatter Pi cannot parse", { "agent/skills/triage/SKILL.md": skill(SECRET, "description: Use when: asked") }, /could not be checked/],
    ["would not fold back into the command", { "agent/skills/triage/SKILL.md": skill(`${SECRET}\n</skill>\n\nmore`) }, /shown back/],
    ["has a twin in the same folder", { ...user, "agent/skills/group/other/SKILL.md": skill("twin", "name: triage\ndescription: d") }, /precedence/],
    ["has a namesake in the project's .agents", { ...user, "work/.agents/skills/triage/SKILL.md": skill("twin") }, /precedence/],
    ["has a namesake nested in the project", { ...user, "work/.pi/skills/a/triage/SKILL.md": skill("twin") }, /trusts/],
    ["has a namesake in a settings path", {
      ...user, "agent/settings.json": JSON.stringify({ skills: ["../shared"] }), "shared/triage/SKILL.md": skill("twin"),
    }, /precedence/],
    ["meets a settings pattern", { ...user, "agent/settings.json": JSON.stringify({ skills: ["!triage"] }) }, /settings/],
    ["meets an ignore rule", { ...user, "agent/skills/.gitignore": "tri*\n" }, /ignore file/],
  ])("refuses with nothing sent when the file %s", async (_name, files, why, after) => {
    const logs: string[] = [];
    const spies = (["log", "error", "warn"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args) => void logs.push(args.join(" "))));
    cleanups.push(() => {
      for (const spy of spies) spy.mockRestore();
    });
    const s = await setup(files, after);
    const result = await s.send("/skill:triage the logs");
    expect(result).toEqual(refused(why));
    expect(sent(s)).toEqual([]);
    expect(s.writes).toEqual([]);
    expect(`${JSON.stringify(result)}${logs.join("\n")}`).not.toContain(SECRET);
    expect(logs.join("\n")).toContain("event=pi_skill_refused");
  });

  it.runIf(process.getuid?.() !== 0)("refuses a file that can no longer be read", async () => {
    const s = await setup(user, (root) => chmod(file(root), 0o000));
    expect(await s.send("/skill:triage")).toEqual(refused(/nothing was sent/));
    expect(sent(s)).toEqual([]);
  });

  it("ignores ignore rules and settings paths that cannot affect it", async () => {
    const s = await setup({
      ...user,
      "agent/skills/triage/.gitignore": "node_modules/\n*.log\n",
      "agent/settings.json": JSON.stringify({ skills: ["../shared"] }),
      "shared/other/SKILL.md": skill("other"),
    });
    expect(await s.send("/skill:triage")).toEqual({ type: "accepted" });
  });

  it("sends the literal command where Pi expands it itself: terminal and remote panes", async () => {
    const s = await setup(user);
    const ctx = { delivery: "auto" as const, signal: new AbortController().signal, cwd: s.cwd, listedCommands: s.listedCommands };
    for (const [instanceId, paneId] of [["backend:1", "pane"], ["backend:remote:box:1", "hc:box/pane"]]) {
      const writes: unknown[] = [];
      const request = mockBackendRequest(async (method, params) => {
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: IDLE_SCREEN } };
        writes.push((params as { text?: string }).text);
        return { type: "ok" };
      });
      await submitPiPrompt(
        { pid: process.pid, instanceId: instanceId!, paneId: paneId!, terminalId: paneId!, ref: s.ref },
        "/skill:triage",
        { ...ctx, request },
        { inputDeps: s.companion.deps, skillDeps: s.skillDeps },
      );
      expect(writes).toEqual(["/skill:triage"]);
    }
    expect(sent(s)).toEqual([]);
  });

  it("accepts a large request within the companion's limit and refuses one over it as not written", async () => {
    const s = await setup({ "agent/skills/triage/SKILL.md": skill("line \"quoted\"\n".repeat(17_000)) });
    expect(await s.send("/skill:triage")).toEqual({ type: "accepted" });
    expect(sent(s)[0]!.length).toBeGreaterThan(230_000);
    const big = "x".repeat(1024 * 1024);
    expect(await submitPiInput(process.pid, s.ref, s.instanceId, big, undefined, s.companion.deps))
      .toEqual({ type: "rejected", message: expect.stringMatching(/too large/) });
    expect(sent(s)).toHaveLength(1);
  });
});

describe("a chat that sends a skill", () => {
  it("shows one row with the command, matches Pi's expanded record and does not resend", async () => {
    const s = await setup({ "agent/skills/triage/SKILL.md": skill(SECRET) });
    const agent: AgentInfo = { terminal_id: "terminal", pane_id: "pane", agent: "fake", name: "demo", agent_status: "idle",
      agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: "fake-session-1" },
      workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
      launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: s.cwd, revision: 0 };
    const entries: unknown[] = [];
    const record = (content: unknown, role = "user") => entries.push({ type: "message", id: `e${entries.length}`, parentId: null,
      timestamp: "2026-10-01T10:00:00.000Z", lineIndex: entries.length + 1, message: { role, content, stopReason: "stop" } });
    const adapter: HarnessAdapter = {
      ...makeFakeAdapter(),
      supportsSteer: true,
      listCommands: async () => s.listedCommands,
      rewritePrompt: piAdapter.rewritePrompt,
      openTranscript: () => ({
        snapshot: async () => ({ ...mapPiBranchToProviderItems(entries as never, "pi:s"), turnState: "idle", chainHead: null,
          chainIds: [], extendsPrevious: () => true }),
        subscribe: () => () => {},
        close: () => {},
      }),
      submitPrompt: (_target, text, ctx) => s.send(text, ctx),
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s", bindingOf(agent, adapter), {
      adapter, listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => method === "pane.process_info"
        ? { type: "pane_process_info", process_info: { pane_id: "pane", foreground_process_group_id: 100, tty: "/dev/pts/fake", foreground_processes: [{ pid: 100, name: "fake" }] } }
        : method === "pane.read" ? { type: "pane_read", read: { pane_id: "pane", text: IDLE_SCREEN } } : { type: "ok" }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    cleanups.push(() => session.close());
    await session.open({ cwd: s.cwd, env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    await session.live.reconcile();
    const setStatus = (status: AgentStatus) => { agent.agent_status = status; agent.state_change_seq++; };
    const send = (id: string, input: ProviderPrompt["input"], delivery: "auto" | "steer" = "auto") =>
      session.prompt({ clientMessageId: id, delivery, input });
    const rows = () => events.flatMap((e) => e.type === "timeline.item" && e.item.type === "user_message" ? [[e.item.text, e.item.clientMessageId]] : []);

    const command = { type: "command" as const, name: "skill:triage", arguments: "the logs" };
    await send("p1", command);
    expect(sent(s)).toEqual([`${s.block("triage", "agent/skills/triage/SKILL.md", SECRET)}\n\nthe logs`]);
    setStatus("working");
    record(sent(s)[0]);
    await session.live.reconcile();
    expect(rows()).toEqual([["/skill:triage the logs", "p1"]]);
    await send("p1", command);
    expect(sent(s)).toHaveLength(1);

    s.companion.pi.idle = false;
    // Pi trims the arguments before recording them; the row must still link.
    await send("p2", { type: "message", content: [{ type: "text", text: "/skill:triage  \nagain" }] }, "steer");
    record(sent(s)[1]);
    await session.live.reconcile();
    expect(rows()).toEqual([["/skill:triage the logs", "p1"], ["/skill:triage again", "p2"]]);
    expect(events.filter((e) => e.type === "session.prompt_result").map((e) => e.result.type)).toEqual(["turn", "turn", "steer"]);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});
