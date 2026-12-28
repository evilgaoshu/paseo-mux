// The `skill_listing` records below are synthetic, in the shape Claude Code 2.1.353 writes them.
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter, openClaudeTranscript } from "../server/harness/claude/adapter.js";
import { classifyClaudeSlashInput, listClaudeCommands } from "../server/harness/claude/commands.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { FALLBACK_LIMITS, foldSkillListing, latestFolderSkills, type ListedSkill } from "../server/harness/claude/skill-listing.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import { discoverProviderCommands } from "../server/provider-commands.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const OWN = "11111111-1111-4111-8111-111111111111";
const OLDER = "22222222-2222-4222-8222-222222222222";
const NEWER = "33333333-3333-4333-8333-333333333333";

let root: string;
let cwd: string;
let configDir: string;
const sessions: MuxHarnessSession[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "claude-skill-listing-")));
  cwd = join(root, "work", "repo");
  configDir = join(root, "config");
  await mkdir(cwd, { recursive: true });
  await mkdir(configDir, { recursive: true });
  vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  lastUuid = null;
});

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const ctx = () => ({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: configDir } });

/** `items` are the text's item heads, e.g. `"ship-local (ship)"`, each with its description. */
function attachment(items: Record<string, string>, isInitial = true) {
  return {
    type: "skill_listing",
    names: Object.keys(items).map((head) => head.split(" ")[0]),
    content: Object.entries(items).map(([head, text]) => `- ${head}: ${text}`).join("\n"),
    skillCount: Object.keys(items).length,
    isInitial,
    digests: [],
  };
}

let lastUuid: string | null = null;
let uuids = 0;
/** One transcript record, chained to the one made before it as Claude Code chains them. */
const record = (value: unknown, extra: Record<string, unknown> = {}) => {
  const parentUuid = lastUuid;
  lastUuid = `att-${++uuids}`;
  return { type: "attachment", uuid: lastUuid, parentUuid, isSidechain: false, cwd, attachment: value, ...extra };
};

async function writeSession(
  id: string,
  records: unknown[],
  { folder = cwd, mtime }: { folder?: string; mtime?: number } = {},
): Promise<string> {
  const dir = join(configDir, "projects", encodeClaudeCwd(folder));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  await writeFile(file, records.map((value) => `${JSON.stringify(value)}\n`).join(""));
  if (mtime !== undefined) await utimes(file, mtime, mtime);
  return file;
}

async function skillFile(path: string, frontmatter: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `---\n${frontmatter}\n---\nbody\n`);
}

const listed = async (extra: Parameters<typeof listClaudeCommands>[0] = {}) => listClaudeCommands({ ...ctx(), ...extra });
const names = (commands: readonly { name: string }[]) => commands.map((command) => command.name);

describe("skill_listing records", () => {
  const fold = (rows: unknown[], known?: readonly ListedSkill[]) =>
    rows.reduce<readonly ListedSkill[] | undefined>((acc, row) => foldSkillListing(acc, row as Record<string, unknown>), known);

  it("takes the name the `/` menu shows and drops the text written for the model", () => {
    const skills = fold([record(attachment({
      "code-review": "Review the current diff. - When the user asks for a review.",
      "ship-local (ship)": "Commit and push. Claude is told never to merge it. - Never call it yourself: only a typed line starts it.",
      "anthropic-skills:pdf": `Work with PDF files - including forms. ${"x".repeat(300)}`,
    }))])!;
    expect(skills.map(({ name, listedAs }) => [name, listedAs])).toEqual([
      ["code-review", undefined], ["ship", "ship-local"], ["anthropic-skills:pdf", undefined],
    ]);
    expect(skills[0]!.description).toBe("Review the current diff.");
    expect(skills[1]!.description).toBe("Commit and push. Claude is told never to merge it.");
    // A dash inside a description is kept, and the length is the menu's usual cut.
    expect(skills[2]!.description).toHaveLength(160);
    expect(skills[2]!.description.startsWith("Work with PDF files - including forms.")).toBe(true);
    expect(skills.every((skill) => skill.kind === "skill" && skill.effect === "turn")).toBe(true);
  });

  it("adds a partial listing to the full one and never stands it in for one", () => {
    const partial = record(attachment({ "artifact-design": "Design pages." }, false));
    expect(fold([partial])).toBeUndefined();
    const full = record(attachment({ alpha: "A.", beta: "B." }));
    expect(names(fold([full, partial])!)).toEqual(["alpha", "beta", "artifact-design"]);
    expect(names(fold([full, partial, record(attachment({ gamma: "C." }))])!)).toEqual(["gamma"]);
  });

  it.each<[string, unknown]>([
    ["no isInitial", { ...attachment({ a: "A." }), isInitial: undefined }],
    ["names that are not a list", { ...attachment({ a: "A." }), names: "a" }],
    ["content that is not text", { ...attachment({ a: "A." }), content: ["- a: A."] }],
    ["oversized content", { ...attachment({ a: "A." }), content: `- a: ${"x".repeat(600 * 1024)}` }],
    ["too many names", { ...attachment({ a: "A." }), names: Array.from({ length: 501 }, (_, i) => `s${i}`) }],
    ["text in another format", { ...attachment({ a: "A." }), content: "* a - A." }],
    ["another attachment type", { ...attachment({ a: "A." }), type: "something_else" }],
  ])("ignores a record with %s", (_label, value) => {
    expect(fold([record(value)])).toBeUndefined();
    const known = fold([record(attachment({ kept: "K." }))])!;
    expect(fold([record(value)], known)).toBe(known);
  });

  it("skips invalid names and sub-agent records", () => {
    const value = attachment({ ok: "Fine." });
    value.names.push("../x", "with space", 3 as unknown as string);
    expect(names(fold([record(value)])!)).toEqual(["ok"]);
    expect(fold([record(attachment({ a: "A." }), { isSidechain: true })])).toBeUndefined();
  });

  it("is carried by the transcript snapshot, unchanged until another listing is written", async () => {
    const file = await writeSession(OWN, [record(attachment({ alpha: "A." }))]);
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: OWN }, { pollMs: 10_000 });
    const first = await reader.snapshot();
    expect(names(first.commands!)).toEqual(["alpha"]);
    await appendFile(file, `${JSON.stringify(record({ type: "date" }))}\n`);
    const second = await reader.snapshot();
    expect(second).not.toBe(first);
    expect(second.commands).toBe(first.commands);
    reader.close();
  });
});

describe("Claude Code skills in the command list", () => {
  const listing = () => record(attachment({
    "code-review": "Review the diff.",
    "compact": "A skill with a built-in's name.",
    "config": "A skill with a panel command's name.",
    "mine": "The listing's text for a disk skill.",
    "dir-name (menu-name)": "Disk skill listed under both names.",
    "anthropic-skills:pdf": "Work with PDF files.",
  }));

  it("merges the latest listing of the folder; built-ins and disk entries win", async () => {
    await skillFile(join(configDir, "skills", "mine", "SKILL.md"), "description: From disk");
    await skillFile(join(cwd, ".claude", "skills", "dir-name", "SKILL.md"), "name: menu-name\ndescription: From disk too");
    const today = await listed();
    await writeSession(OLDER, [listing()]);
    const commands = await listed();
    expect(commands.slice(0, today.length)).toEqual(today);
    expect(names(commands.slice(today.length))).toEqual(["code-review", "anthropic-skills:pdf"]);
    expect(commands.find((command) => command.name === "mine")!.description).toBe("From disk");
  });

  it("uses the conversation's own listing over another session's", async () => {
    await writeSession(OLDER, [record(attachment({ "from-folder": "F." }))]);
    const own = foldSkillListing(undefined, record(attachment({ "from-session": "S." })));
    const commands = await listed({ session: own });
    expect(names(commands)).toContain("from-session");
    expect(names(commands)).not.toContain("from-folder");
  });

  it("reads the most recently written session that has a listing, and never a sub-agent file", async () => {
    await writeSession(OLDER, [record(attachment({ old: "O." }))], { mtime: 1_000 });
    await writeSession(NEWER, [record(attachment({ recent: "R." }))], { mtime: 2_000 });
    // Newer still, but without a listing.
    await writeSession(OWN, [record({ type: "date" })], { mtime: 3_000 });
    await writeSession("agent-a1", [record(attachment({ sub: "S." }))], { mtime: 4_000 });
    expect(names((await latestFolderSkills(cwd, ctx()))!)).toEqual(["recent"]);
  });

  it("bounds the files it opens", async () => {
    await writeSession(OLDER, [record(attachment({ old: "O." }))], { mtime: 1_000 });
    await writeSession(OWN, [record({ type: "date" })], { mtime: 3_000 });
    expect(await latestFolderSkills(cwd, ctx(), { ...FALLBACK_LIMITS, files: 1 })).toBeUndefined();
    expect(await latestFolderSkills(cwd, ctx(), { ...FALLBACK_LIMITS, bytes: 10 })).toBeUndefined();
    expect(names((await latestFolderSkills(cwd, ctx()))!)).toEqual(["old"]);
  });

  it("reads only the folder's own sessions, also when two folders share a project directory", async () => {
    // `/x/work/repo` and `/x/work-repo` encode to the same project directory name.
    const colliding = join(root, "work-repo");
    await writeSession(OLDER, [record(attachment({ theirs: "T." }), { cwd: colliding })]);
    await writeSession(NEWER, [record(attachment({ elsewhere: "E." }), { cwd: join(root, "other") })], { folder: join(root, "other") });
    expect(encodeClaudeCwd(colliding)).toBe(encodeClaudeCwd(cwd));
    expect(await latestFolderSkills(cwd, ctx())).toBeUndefined();
    expect(await listed()).toEqual(await listed({ remote: true }));
  });

  it("finds sessions recorded under the real path of a linked folder", async () => {
    const link = join(root, "link");
    await symlink(cwd, link);
    await writeSession(OLDER, [record(attachment({ linked: "L." }))]);
    expect(names((await latestFolderSkills(link, ctx()))!)).toEqual(["linked"]);
  });

  it("reads no transcript for a remote pane", async () => {
    const today = await listed();
    await writeSession(OLDER, [record(attachment({ local: "L." }))]);
    const own = foldSkillListing(undefined, record(attachment({ mine: "M." })));
    expect(await listed({ remote: true, session: own })).toEqual(today);
    expect(await listed({ remote: true })).toEqual(today);
  });

  it("leaves today's list when a transcript is broken", async () => {
    const today = await listed();
    const file = await writeSession(OLDER, []);
    await writeFile(file, '{"type":"attachment","attachment":{"type":"skill_listing"\nnot json "skill_listing"\n');
    expect(await listed()).toEqual(today);
  });

  it("does not offer a skill the user cannot run", async () => {
    await skillFile(join(configDir, "skills", "model-only", "SKILL.md"), "description: D\nuser-invocable: false");
    await skillFile(join(cwd, ".claude", "skills", "folder", "SKILL.md"), "name: renamed\nuser-invocable: false");
    const install = join(configDir, "plugins", "cache", "market", "tool", "1.0.0");
    await skillFile(join(install, "skills", "quiet", "SKILL.md"), "description: D\nuser-invocable: false");
    await skillFile(join(install, "skills", "loud", "SKILL.md"), "description: D");
    await skillFile(join(install, "skills", "dir", "SKILL.md"), "name: alias\nuser-invocable: no");
    await skillFile(join(install, "commands", "sub", "quiet.md"), "description: D\nuser-invocable: false");
    await writeFile(join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: { "tool@market": [{ scope: "user", installPath: install, version: "1.0.0" }] },
    }));
    await writeSession(OLDER, [record(attachment({
      "keybindings-help": "Bundled, model-only.",
      "model-only": "M.",
      "folder (renamed)": "F.",
      "tool:quiet": "Q.",
      "tool:loud": "L.",
      "tool:dir (tool:alias)": "A.",
      "tool:sub:quiet": "S.",
      "synced:pdf": "No files here to say otherwise.",
    }))]);
    const commands = names(await listed());
    for (const hidden of ["keybindings-help", "model-only", "folder", "renamed", "tool:quiet", "tool:alias", "tool:dir", "tool:sub:quiet"]) {
      expect(commands).not.toContain(hidden);
    }
    expect(commands).toEqual(expect.arrayContaining(["tool:loud", "synced:pdf"]));
  });

  it("keeps panel commands refused", async () => {
    await writeSession(OLDER, [listing()]);
    const found = await discoverProviderCommands(claudeAdapter, cwd, { home: root, env: { CLAUDE_CONFIG_DIR: configDir } });
    expect(names(found!.commands)).toContain("anthropic-skills:pdf");
    expect(names(found!.commands)).not.toContain("config");
    const classify = (text: string) => classifyClaudeSlashInput(text, { discoveredCommands: found!.listed });
    expect(classify("/config")).toBe("panel");
    expect(classify("/anthropic-skills:pdf merge these")).toBe("turn");
    // Even a list that did hold a skill of that name does not unlock it.
    expect(classifyClaudeSlashInput("/config", { discoveredCommands: [{ name: "config", description: "d", effect: "turn" }] })).toBe("panel");
  });
});

describe("session.commands of an open Claude chat", () => {
  async function openChat(terminalId = "tmux:%1") {
    const agent: AgentInfo = {
      terminal_id: terminalId, pane_id: terminalId, agent: "claude", name: "claude-test", agent_status: "idle",
      agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: OWN },
      workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", focused: true, screen_detection_skipped: false,
      state_labels: {}, tokens: {}, launch_pending: false, interactive_ready: true, state_change_seq: 1,
      completion_seq: 1, cwd, revision: 1,
    };
    const adapter: HarnessAdapter = {
      ...claudeAdapter,
      openTranscript: (locator) => openClaudeTranscript(locator, { pollMs: 20 }),
      inspectInput: async () => ({ mode: "backend", pid: 200, instanceId: "200:1" }),
      isOccupant: () => true,
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s1", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [structuredClone(agent)],
      request: mockBackendRequest(async (method) => method === "pane.process_info"
        ? { type: "pane_process_info", process_info: { pane_id: agent.pane_id, foreground_process_group_id: 200, tty: "/dev/ttys001", foreground_processes: [{ pid: 200, name: "claude" }] } }
        : { type: "ok" }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    sessions.push(session);
    await session.open({ cwd, env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
    const published = () => events.flatMap((event) => (event.type === "session.commands" ? [names(event.commands)] : []));
    return { session, published };
  }

  it("starts from the folder's latest session and sends the list again only when its own listing changes it", async () => {
    await writeSession(OLDER, [record(attachment({ "from-folder": "F." }))]);
    const { session, published } = await openChat();
    expect(published()).toHaveLength(1);
    expect(published()[0]).toContain("from-folder");

    const file = await writeSession(OWN, [record(attachment({ "from-session": "S." }))]);
    await vi.waitFor(async () => {
      await session.live.reconcile();
      expect(published()).toHaveLength(2);
    });
    expect(published()[1]).toContain("from-session");
    expect(published()[1]).not.toContain("from-folder");

    // Other records, and the same listing written again (as after a compaction), send nothing.
    for (const value of [{ type: "date" }, attachment({ "from-session": "S." })]) {
      await appendFile(file, `${JSON.stringify(record(value))}\n`);
      await session.live.reconcile();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(published()).toHaveLength(2);

    await appendFile(file, `${JSON.stringify(record(attachment({ added: "New." }, false)))}\n`);
    await vi.waitFor(async () => {
      await session.live.reconcile();
      expect(published()).toHaveLength(3);
    });
    expect(published()[2]).toEqual(expect.arrayContaining(["from-session", "added"]));
    // The new names are what slash input is classified against.
    expect(names(session.state.discoveredCommands)).toContain("added");
  });
});
