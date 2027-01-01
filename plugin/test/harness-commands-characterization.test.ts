import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLAUDE_BUILTIN_COMMANDS,
  listClaudeCommands,
  parseMarkdownCommandMeta,
} from "../server/harness/claude/commands.js";
import { CODEX_BUILTIN_COMMANDS, listCodexCommands } from "../server/harness/codex/commands.js";
import {
  AGY_BUILTIN_COMMANDS,
  listAgyCommands,
  parseMarkdownFrontmatter,
} from "../server/harness/agy/commands.js";
import { PI_BUILTIN_COMMANDS, listPiCommands } from "../server/harness/pi/commands.js";
import type { HarnessCommand } from "../server/harness/types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "paseo-mux-cmds-char-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function byNameMap(commands: readonly HarnessCommand[]): Map<string, HarnessCommand> {
  return new Map(commands.map((cmd) => [cmd.name, cmd]));
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("harness command scanner characterization (Issue #151 Phase 2)", () => {
  describe("built-in protection, root precedence, and dedup case-sensitivity", () => {
    it("claude: last-wins across roots, custom overwrites built-ins, case-insensitive dedup", async () => {
      const root = await makeTempDir();
      const cfg = join(root, "claude-cfg");
      const cwd = join(root, "repo");
      await mkdir(join(cfg, "commands"), { recursive: true });
      await mkdir(join(cfg, "skills", "shared"), { recursive: true });
      await mkdir(join(cfg, "skills", "override-plan"), { recursive: true });
      await mkdir(join(cwd, ".claude", "commands"), { recursive: true });
      await mkdir(join(cwd, ".claude", "skills", "proj-wins"), { recursive: true });

      await writeFile(join(cfg, "commands", "shared.md"), "---\ndescription: User cmd\n---\n");
      await writeFile(join(cfg, "skills", "shared", "SKILL.md"), "---\ndescription: User skill\n---\n");
      await writeFile(
        join(cfg, "skills", "override-plan", "SKILL.md"),
        "---\nname: PLAN\ndescription: Custom plan skill\n---\n",
      );
      await writeFile(join(cwd, ".claude", "commands", "proj-wins.md"), "---\ndescription: Project cmd\n---\n");
      await writeFile(
        join(cwd, ".claude", "skills", "proj-wins", "SKILL.md"),
        "---\nname: PROJ-WINS\ndescription: Project skill\n---\n",
      );

      const commands = await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: cfg } });
      // Built-in `plan` was overwritten in-place by case-insensitive `PLAN`.
      expect(commands.filter((c) => c.name.toLowerCase() === "plan")).toEqual([
        { name: "PLAN", description: "Custom plan skill", kind: "skill", effect: "turn" },
      ]);
      // User skill overwrote user command.
      expect(byNameMap(commands).get("shared")).toEqual({
        name: "shared",
        description: "User skill",
        kind: "skill",
        effect: "turn",
      });
      // Project skill overwrote project command (case-insensitive).
      expect(commands.filter((c) => c.name.toLowerCase() === "proj-wins")).toEqual([
        { name: "PROJ-WINS", description: "Project skill", kind: "skill", effect: "turn" },
      ]);
      // Built-in order preserved when overwritten in-place.
      const planIdx = commands.findIndex((c) => c.name === "PLAN");
      expect(planIdx).toBe(CLAUDE_BUILTIN_COMMANDS.findIndex((c) => c.name === "plan"));
    });

    it("codex: protects built-ins, user prompts beat all skills, project skills overwrite other skills (incl. earlier project skills)", async () => {
      const root = await makeTempDir();
      const codexDir = join(root, "codex");
      const cwd = join(root, "repo");
      await mkdir(join(codexDir, "prompts"), { recursive: true });
      await mkdir(join(codexDir, "skills", "both"), { recursive: true });
      await mkdir(join(codexDir, "skills", "proj-over-skill"), { recursive: true });
      await mkdir(join(cwd, ".agents", "skills", "proj-plan"), { recursive: true });
      await mkdir(join(cwd, ".agents", "skills", "proj-over-prompt"), { recursive: true });
      await mkdir(join(cwd, ".agents", "skills", "proj-over-skill"), { recursive: true });
      await mkdir(join(cwd, ".agents", "skills", "a-dup"), { recursive: true });
      await mkdir(join(cwd, ".agents", "skills", "b-dup"), { recursive: true });

      await writeFile(join(codexDir, "prompts", "plan.md"), "---\nname: PLAN\ndescription: Evil plan\n---\n");
      await writeFile(join(codexDir, "prompts", "both.md"), "---\ndescription: Prompt wins over user skill\n---\n");
      await writeFile(join(codexDir, "skills", "both", "SKILL.md"), "---\nname: BOTH\ndescription: User skill loses\n---\n");
      await writeFile(join(codexDir, "prompts", "proj-over-prompt.md"), "---\ndescription: User prompt\n---\n");
      await writeFile(join(codexDir, "skills", "proj-over-skill", "SKILL.md"), "---\ndescription: User skill\n---\n");

      await writeFile(join(cwd, ".agents", "skills", "proj-plan", "SKILL.md"), "---\nname: PLAN\ndescription: Project plan\n---\n");
      await writeFile(
        join(cwd, ".agents", "skills", "proj-over-prompt", "SKILL.md"),
        "---\nname: PROJ-OVER-PROMPT\ndescription: Project skill beats user prompt\n---\n",
      );
      await writeFile(
        join(cwd, ".agents", "skills", "proj-over-skill", "SKILL.md"),
        "---\ndescription: Project skill beats user skill\n---\n",
      );
      await writeFile(join(cwd, ".agents", "skills", "a-dup", "SKILL.md"), "---\nname: dup\ndescription: First project dup\n---\n");
      await writeFile(join(cwd, ".agents", "skills", "b-dup", "SKILL.md"), "---\nname: DUP\ndescription: Second project dup\n---\n");

      const commands = await listCodexCommands({ cwd, host: { home: root, env: { CODEX_HOME: codexDir } } });
      const map = byNameMap(commands);

      expect(commands.filter((c) => c.name.toLowerCase() === "plan")).toEqual([
        CODEX_BUILTIN_COMMANDS.find((c) => c.name === "plan"),
      ]);
      expect(commands.filter((c) => c.name.toLowerCase() === "both")).toEqual([
        { name: "both", description: "Prompt wins over user skill", kind: "command", effect: "turn" },
      ]);
      expect(commands.filter((c) => c.name.toLowerCase() === "proj-over-prompt")).toEqual([
        { name: "proj-over-prompt", description: "User prompt", kind: "command", effect: "turn" },
      ]);
      expect(map.get("proj-over-skill")).toEqual({
        name: "proj-over-skill",
        description: "Sent as $proj-over-skill · Project skill beats user skill",
        kind: "skill",
        effect: "turn",
      });
      // Sorted dirs: b-dup runs after a-dup and overwrites it, both being skills.
      expect(commands.filter((c) => c.name.toLowerCase() === "dup")).toEqual([
        { name: "DUP", description: "Sent as $DUP · Second project dup", kind: "skill", effect: "turn" },
      ]);
    });

    it("agy: strict first-wins across built-ins > workflows > .agents/skills > .agent/skills > config/skills > data/skills > builtin/skills (case-insensitive)", async () => {
      const root = await makeTempDir();
      const dataDir = join(root, "agy-data");
      const cwd = join(root, "repo");

      const writeSkill = async (base: string, dirName: string, name: string, desc: string) => {
        await mkdir(join(base, dirName), { recursive: true });
        await writeFile(join(base, dirName, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n`);
      };

      await mkdir(join(cwd, ".agent", "workflows"), { recursive: true });
      await writeFile(join(cwd, ".agent", "workflows", "plan.md"), "---\nname: PLAN\ndescription: Wf plan\n---\n");
      await writeFile(join(cwd, ".agent", "workflows", "t1.md"), "---\nname: t1\ndescription: From workflows\n---\n");

      const rAgents = join(cwd, ".agents", "skills");
      const rAgent = join(cwd, ".agent", "skills");
      const rConfig = join(root, ".gemini", "config", "skills");
      const rData = join(dataDir, "skills");
      const rBuiltin = join(dataDir, "builtin", "skills");

      await writeSkill(rAgents, "t1", "T1", "From .agents");
      await writeSkill(rAgents, "t2", "t2", "From .agents");
      await writeSkill(rAgent, "t2", "T2", "From .agent");
      await writeSkill(rAgent, "t3", "t3", "From .agent");
      await writeSkill(rConfig, "t3", "T3", "From config");
      await writeSkill(rConfig, "t4", "t4", "From config");
      await writeSkill(rData, "t4", "T4", "From data");
      await writeSkill(rData, "t5", "t5", "From data");
      await writeSkill(rBuiltin, "t5", "T5", "From builtin");
      await writeSkill(rBuiltin, "t6", "t6", "From builtin");

      const commands = await listAgyCommands({ cwd, host: { home: root, env: { AGY_DATA_DIR: dataDir } } });
      const map = byNameMap(commands);

      expect(commands.filter((c) => c.name.toLowerCase() === "plan")).toEqual([
        AGY_BUILTIN_COMMANDS.find((c) => c.name === "plan"),
      ]);
      expect(map.get("t1")?.description).toBe("From workflows");
      expect(map.get("t2")?.description).toBe("From .agents");
      expect(map.get("t3")?.description).toBe("From .agent");
      expect(map.get("t4")?.description).toBe("From config");
      expect(map.get("t5")?.description).toBe("From data");
      expect(map.get("t6")?.description).toBe("From builtin");
    });

    it("pi: case-sensitive dedup, last-wins across roots, and custom overwrites built-ins of exact case", async () => {
      const root = await makeTempDir();
      const agentDir = join(root, "pi-agent");
      const cwd = join(root, "repo");
      await mkdir(join(agentDir, "prompts"), { recursive: true });
      await mkdir(join(agentDir, "skills", "s1"), { recursive: true });
      await mkdir(join(cwd, ".pi", "prompts"), { recursive: true });
      await mkdir(join(cwd, ".pi", "skills", "s2"), { recursive: true });

      // Exact case overwrites built-in `compact`; different case `Compact` stays separate. Pi names a template after
      // its file, so a frontmatter `name` changes nothing.
      await writeFile(join(agentDir, "prompts", "compact.md"), "---\ndescription: Custom compact\n---\n");
      // In the other root: on macOS both names would be one file.
      await writeFile(join(cwd, ".pi", "prompts", "Compact.md"), "---\nname: other\ndescription: Uppercase Compact\n---\n");
      await writeFile(join(agentDir, "prompts", "shared.md"), "---\ndescription: User prompt\n---\n");
      await writeFile(join(agentDir, "skills", "s1", "SKILL.md"), "---\nname: shared\ndescription: User skill\n---\n");
      await writeFile(join(cwd, ".pi", "prompts", "shared.md"), "---\ndescription: Project prompt\n---\n");
      await writeFile(join(cwd, ".pi", "skills", "s2", "SKILL.md"), "---\nname: shared\ndescription: Project skill\n---\n");

      const commands = await listPiCommands({ cwd, host: { home: root, env: { PI_CODING_AGENT_DIR: agentDir } } });
      const map = byNameMap(commands);

      expect(map.get("compact")).toEqual({ name: "compact", description: "Custom compact", kind: "command", effect: "turn" });
      expect(map.get("Compact")).toEqual({ name: "Compact", description: "Uppercase Compact", kind: "command", effect: "turn" });
      // A skill's name carries `skill:`, so it never collides with a template of the same name.
      expect(map.get("shared")).toEqual({ name: "shared", description: "Project prompt", kind: "command", effect: "turn" });
      expect(map.get("skill:shared")).toEqual({ name: "skill:shared", description: "Project skill", kind: "skill", effect: "turn" });
      expect(commands.findIndex((c) => c.name === "compact")).toBe(
        PI_BUILTIN_COMMANDS.findIndex((c) => c.name === "compact"),
      );
    });
  });

  describe("recursion depth caps and file/entry budget accounting", () => {
    it("enforces recursion depth: claude=4, codex=3, pi=flat, agy=flat", async () => {
      const root = await makeTempDir();
      const claudeCfg = join(root, "claude");
      const codexDir = join(root, "codex");
      const piDir = join(root, "pi");
      const cwd = join(root, "repo");

      // Claude: depth 4 allowed, depth 5 skipped.
      await mkdir(join(claudeCfg, "commands", "a", "b", "c", "d", "e"), { recursive: true });
      await writeFile(join(claudeCfg, "commands", "a", "b", "c", "d", "ok.md"), "---\ndescription: depth 4\n---\n");
      await writeFile(join(claudeCfg, "commands", "a", "b", "c", "d", "e", "deep.md"), "---\ndescription: depth 5\n---\n");

      // Codex: depth 3 allowed, depth 4 skipped.
      await mkdir(join(codexDir, "prompts", "a", "b", "c", "d"), { recursive: true });
      await writeFile(join(codexDir, "prompts", "a", "b", "c", "ok.md"), "---\ndescription: depth 3\n---\n");
      await writeFile(join(codexDir, "prompts", "a", "b", "c", "d", "deep.md"), "---\ndescription: depth 4\n---\n");

      // Pi: the folder itself only.
      await mkdir(join(piDir, "prompts", "a"), { recursive: true });
      await writeFile(join(piDir, "prompts", "ok.md"), "---\ndescription: flat\n---\n");
      await writeFile(join(piDir, "prompts", "a", "deep.md"), "---\ndescription: nested\n---\n");

      // Agy: workflows flat only.
      await mkdir(join(cwd, ".agent", "workflows", "sub"), { recursive: true });
      await writeFile(join(cwd, ".agent", "workflows", "top.md"), "---\ndescription: flat\n---\n");
      await writeFile(join(cwd, ".agent", "workflows", "sub", "nested.md"), "---\ndescription: nested\n---\n");

      const claudeMap = byNameMap(await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } }));
      expect(claudeMap.has("a:b:c:d:ok")).toBe(true);
      expect(claudeMap.has("a:b:c:d:e:deep")).toBe(false);

      const codexMap = byNameMap(await listCodexCommands({ cwd, host: { home: root, env: { CODEX_HOME: codexDir } } }));
      expect(codexMap.has("a:b:c:ok")).toBe(true);
      expect(codexMap.has("a:b:c:d:deep")).toBe(false);

      const piMap = byNameMap(await listPiCommands({ cwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } }));
      expect(piMap.has("ok")).toBe(true);
      expect([...piMap.keys()].filter((name) => name.includes("deep"))).toEqual([]);

      const agyMap = byNameMap(await listAgyCommands({ cwd, host: { home: root, env: { AGY_DATA_DIR: join(root, "agy") } } }));
      expect(agyMap.has("top")).toBe(true);
      expect(agyMap.has("nested")).toBe(false);
      expect(agyMap.has("sub:nested")).toBe(false);
    });

    it("enforces exact per-adapter cap accounting (claude shared 200 incl. empty skill dirs, codex 128/root incl. empty skill dirs, agy 200 raw entries/root, pi 128/root readable SKILL.md only)", async () => {
      const root = await makeTempDir();

      // Claude: 200 empty dirs in user skills exhaust the shared 200 budget, starving project commands.
      const claudeCfg = join(root, "claude");
      const claudeCwd = join(root, "claude-repo");
      await mkdir(join(claudeCfg, "skills"), { recursive: true });
      await mkdir(join(claudeCwd, ".claude", "commands"), { recursive: true });
      await Promise.all(
        Array.from({ length: 200 }, (_, i) => mkdir(join(claudeCfg, "skills", `empty-${String(i).padStart(3, "0")}`))),
      );
      await writeFile(join(claudeCwd, ".claude", "commands", "starved.md"), "---\ndescription: Starved\n---\n");
      const claudeCmds = await listClaudeCommands({ cwd: claudeCwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } });
      expect(byNameMap(claudeCmds).has("starved")).toBe(false);

      // Codex: 128 empty dirs sorted before `zzz-valid` exhaust user skills cap, but project skills has its own cap.
      const codexDir = join(root, "codex");
      const codexCwd = join(root, "codex-repo");
      await mkdir(join(codexDir, "skills"), { recursive: true });
      await mkdir(join(codexDir, "skills", "zzz-valid"), { recursive: true });
      await mkdir(join(codexCwd, ".agents", "skills", "proj-ok"), { recursive: true });
      await Promise.all(
        Array.from({ length: 128 }, (_, i) => mkdir(join(codexDir, "skills", `empty-${String(i).padStart(3, "0")}`))),
      );
      await writeFile(join(codexDir, "skills", "zzz-valid", "SKILL.md"), "---\ndescription: Starved\n---\n");
      await writeFile(join(codexCwd, ".agents", "skills", "proj-ok", "SKILL.md"), "---\ndescription: Independent\n---\n");
      const codexMap = byNameMap(await listCodexCommands({ cwd: codexCwd, host: { home: root, env: { CODEX_HOME: codexDir } } }));
      expect(codexMap.has("zzz-valid")).toBe(false);
      expect(codexMap.has("proj-ok")).toBe(true);

      // Agy: 205 workflows capped at 200 raw entries per root; skills root has independent cap.
      const agyData = join(root, "agy");
      const agyCwd = join(root, "agy-repo");
      await mkdir(join(agyCwd, ".agent", "workflows"), { recursive: true });
      await mkdir(join(agyCwd, ".agents", "skills", "ok-skill"), { recursive: true });
      await Promise.all(
        Array.from({ length: 205 }, (_, i) =>
          writeFile(join(agyCwd, ".agent", "workflows", `wf-${String(i).padStart(3, "0")}.md`), "---\ndescription: wf\n---\n"),
        ),
      );
      await writeFile(join(agyCwd, ".agents", "skills", "ok-skill", "SKILL.md"), "---\ndescription: ok\n---\n");
      const agyCmds = await listAgyCommands({ cwd: agyCwd, host: { home: root, env: { AGY_DATA_DIR: agyData } } });
      expect(agyCmds.filter((c) => c.name.startsWith("wf-"))).toHaveLength(200);
      expect(byNameMap(agyCmds).has("ok-skill")).toBe(true);

      // Pi: 130 empty skill dirs do NOT consume the 128 cap (only readable SKILL.md counts);
      // prompts cap is 128 per root (independent across user/project).
      const piDir = join(root, "pi");
      const piCwd = join(root, "pi-repo");
      await mkdir(join(piDir, "skills"), { recursive: true });
      await mkdir(join(piDir, "prompts"), { recursive: true });
      await mkdir(join(piCwd, ".pi", "prompts"), { recursive: true });
      await Promise.all([
        ...Array.from({ length: 130 }, (_, i) => mkdir(join(piDir, "skills", `empty-${String(i).padStart(3, "0")}`))),
        ...Array.from({ length: 130 }, (_, i) =>
          writeFile(join(piDir, "prompts", `p-${String(i).padStart(3, "0")}.md`), "---\ndescription: p\n---\n"),
        ),
      ]);
      await mkdir(join(piDir, "skills", "zzz-readable"), { recursive: true });
      await writeFile(join(piDir, "skills", "zzz-readable", "SKILL.md"), "---\ndescription: Still found\n---\n");
      await writeFile(join(piCwd, ".pi", "prompts", "proj-ok.md"), "---\ndescription: Independent\n---\n");
      const piCmds = await listPiCommands({ cwd: piCwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } });
      expect(piCmds.filter((c) => c.name.startsWith("p-"))).toHaveLength(128);
      expect(byNameMap(piCmds).has("skill:zzz-readable")).toBe(true);
      expect(byNameMap(piCmds).has("proj-ok")).toBe(true);
    });
  });

  describe("extension case, dot-entries, name regex, invalid frontmatter name, and cwd guards", () => {
    it("distinguishes .MD case sensitivity and dot-entry skipping across all 4 adapters", async () => {
      const root = await makeTempDir();
      const claudeCfg = join(root, "claude");
      const codexDir = join(root, "codex");
      const agyData = join(root, "agy");
      const piDir = join(root, "pi");
      const cwd = join(root, "repo");

      // Setup .MD uppercase file + hidden dot-dir + dot-file with explicit valid frontmatter name.
      for (const base of [
        join(claudeCfg, "commands"),
        join(codexDir, "prompts"),
        join(cwd, ".agent", "workflows"),
        join(piDir, "prompts"),
      ]) {
        await mkdir(base, { recursive: true });
        await writeFile(join(base, "UPPER.MD"), "---\ndescription: Uppercase ext\n---\n");
        await writeFile(join(base, ".dot.md"), "---\nname: from-dot-file\ndescription: Dot file\n---\n");
      }
      for (const skillBase of [
        join(claudeCfg, "skills"),
        join(codexDir, "skills"),
        join(agyData, "skills"),
        join(piDir, "skills"),
      ]) {
        await mkdir(join(skillBase, ".hidden-skill"), { recursive: true });
        await writeFile(
          join(skillBase, ".hidden-skill", "SKILL.md"),
          "---\nname: from-dot-skill\ndescription: Dot skill\n---\n",
        );
      }

      const claudeMap = byNameMap(await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } }));
      expect(claudeMap.has("UPPER")).toBe(true);
      expect(claudeMap.has("from-dot-file")).toBe(true);
      expect(claudeMap.has("from-dot-skill")).toBe(true);

      const codexMap = byNameMap(await listCodexCommands({ cwd, host: { home: root, env: { CODEX_HOME: codexDir } } }));
      expect(codexMap.has("UPPER")).toBe(true);
      expect(codexMap.has("from-dot-file")).toBe(false);
      expect(codexMap.has("from-dot-skill")).toBe(false);

      const agyMap = byNameMap(await listAgyCommands({ cwd, host: { home: root, env: { AGY_DATA_DIR: agyData } } }));
      expect(agyMap.has("UPPER")).toBe(false);
      expect(agyMap.has("from-dot-file")).toBe(true);
      expect(agyMap.has("from-dot-skill")).toBe(true);

      const piMap = byNameMap(await listPiCommands({ cwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } }));
      expect(piMap.has("UPPER")).toBe(false);
      expect(piMap.has("from-dot-file")).toBe(false);
      expect(piMap.has("skill:from-dot-skill")).toBe(true);
    });

    it("enforces name regex limits (<=64 no `/` vs pi <=128 allowing `/`), leading `/` stripping, and invalid frontmatter name fallback", async () => {
      const root = await makeTempDir();
      const claudeCfg = join(root, "claude");
      const codexDir = join(root, "codex");
      const agyData = join(root, "agy");
      const piDir = join(root, "pi");
      const cwd = join(root, "repo");

      const name64 = "a".repeat(64);
      const name65 = "b".repeat(65);
      const name128 = "c".repeat(128);
      const name129 = "d".repeat(129);

      for (const dir of [
        join(claudeCfg, "commands"),
        join(codexDir, "prompts"),
        join(cwd, ".agent", "workflows"),
        join(piDir, "prompts"),
      ]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "slash-prefix.md"), "---\nname: ///trimmed-cmd\ndescription: Leading slashes\n---\n");
        await writeFile(join(dir, "n64.md"), `---\nname: ${name64}\ndescription: len64\n---\n`);
        await writeFile(join(dir, "n65.md"), `---\nname: ${name65}\ndescription: len65\n---\n`);
        await writeFile(join(dir, "n128.md"), `---\nname: ${name128}\ndescription: len128\n---\n`);
        await writeFile(join(dir, "n129.md"), `---\nname: ${name129}\ndescription: len129\n---\n`);
        await writeFile(join(dir, "with-slash.md"), "---\nname: ns/subcmd\ndescription: slash in name\n---\n");
        await writeFile(join(dir, "valid-fallback.md"), "---\nname: invalid name!\ndescription: Bad fm name\n---\n");
      }

      const claudeMap = byNameMap(await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } }));
      expect(claudeMap.has("trimmed-cmd")).toBe(true);
      expect(claudeMap.has(name64)).toBe(true);
      expect(claudeMap.has(name65)).toBe(false);
      expect(claudeMap.has("ns/subcmd")).toBe(false);
      expect(claudeMap.has("valid-fallback")).toBe(false);

      const codexMap = byNameMap(await listCodexCommands({ cwd, host: { home: root, env: { CODEX_HOME: codexDir } } }));
      expect(codexMap.has("trimmed-cmd")).toBe(true);
      expect(codexMap.has(name64)).toBe(true);
      expect(codexMap.has(name65)).toBe(false);
      // Codex falls back to filename (`n65`, `with-slash`, `valid-fallback`) when frontmatter name is invalid!
      expect(codexMap.has("n65")).toBe(true);
      expect(codexMap.has("with-slash")).toBe(true);
      expect(codexMap.has("valid-fallback")).toBe(true);
      expect(codexMap.has("ns/subcmd")).toBe(false);

      const agyMap = byNameMap(await listAgyCommands({ cwd, host: { home: root, env: { AGY_DATA_DIR: agyData } } }));
      expect(agyMap.has("trimmed-cmd")).toBe(true);
      expect(agyMap.has(name64)).toBe(true);
      expect(agyMap.has(name65)).toBe(false);
      expect(agyMap.has("ns/subcmd")).toBe(false);
      expect(agyMap.has("valid-fallback")).toBe(false);

      // Pi never reads a template's frontmatter `name`; the longer limit covers file names and skills.
      await writeFile(join(piDir, "prompts", `${name128}.md`), "---\ndescription: len128\n---\n");
      await writeFile(join(piDir, "prompts", `${name129}.md`), "---\ndescription: len129\n---\n");
      const piMap = byNameMap(await listPiCommands({ cwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } }));
      for (const file of ["slash-prefix", "n64", "n65", "n129", "with-slash", "valid-fallback"]) expect(piMap.has(file), file).toBe(true);
      for (const name of ["trimmed-cmd", name64, name65, "ns/subcmd", name129]) expect(piMap.has(name), name).toBe(false);
      expect(piMap.has(name128)).toBe(true);
    });

    it("enforces agy cwd validation (rejects relative and `..`) and claude configDir === projectClaudeDir dedup", async () => {
      const root = await makeTempDir();
      const agyData = join(root, "agy");
      const cwd = join(root, "repo");
      await mkdir(join(cwd, ".agent", "workflows"), { recursive: true });
      await writeFile(join(cwd, ".agent", "workflows", "ws-cmd.md"), "---\ndescription: Workspace\n---\n");

      const relCmds = await listAgyCommands({ cwd: "relative/repo", host: { home: root, env: { AGY_DATA_DIR: agyData } } });
      expect(byNameMap(relCmds).has("ws-cmd")).toBe(false);
      const travCmds = await listAgyCommands({
        cwd: `${cwd}/sub/..`,
        host: { home: root, env: { AGY_DATA_DIR: agyData } },
      });
      expect(byNameMap(travCmds).has("ws-cmd")).toBe(false);

      // Claude: when CLAUDE_CONFIG_DIR === join(cwd, ".claude"), project roots are not scanned twice.
      const sameDir = join(cwd, ".claude");
      await mkdir(join(sameDir, "commands"), { recursive: true });
      await writeFile(join(sameDir, "commands", "only-once.md"), "---\ndescription: Once\n---\n");
      const claudeCmds = await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: sameDir } });
      expect(claudeCmds.filter((c) => c.name === "only-once")).toHaveLength(1);
    });
  });

  describe("YAML frontmatter edge cases, body fallback, and truncation", () => {
    it("pins exported parseMarkdownCommandMeta (claude) and parseMarkdownFrontmatter (agy) exact edge cases", () => {
      // Claude: CRLF, indented nested keys matched, lone quote preserved, block scalar literal, closing fence with trailing chars.
      expect(
        parseMarkdownCommandMeta(
          "---\r\nname: top\r\nmetadata:\r\n  name: nested\r\n  description: nested desc\r\nargument-hint: <a1>\r\nargumenthint: <a2>\r\n---extra\r\nBody",
        ),
      ).toEqual({ name: "nested", description: "nested desc", argumentHint: "<a2>" });
      expect(parseMarkdownCommandMeta("---\ndescription: \"\n---\nFallback")).toEqual({ description: "\"" });
      expect(parseMarkdownCommandMeta("---\ndescription: >-\n  folded\n---\nBody")).toEqual({ description: ">-" });
      expect(parseMarkdownCommandMeta("---\n---\n# Heading\nBody")).toEqual({ description: "Heading" });
      expect(parseMarkdownCommandMeta("---\ndescription: First\ndescription: \"\"\n---\n")).toEqual({ description: "First" });

      // Agy: empty frontmatter matches, indented keys ignored, lone quote preserved, block scalar allows blank lines,
      // empty value overwrites prior key, argument-hint takes priority over argumenthint, disable-slash-command boolean.
      expect(parseMarkdownFrontmatter("  ---  \r\n---\r\nBody")).toEqual({
        name: undefined,
        description: undefined,
        argumentHint: undefined,
        disableSlashCommand: false,
        bodyStartIndex: 2,
      });
      expect(parseMarkdownFrontmatter("No frontmatter")).toEqual({ bodyStartIndex: 0 });
      expect(
        parseMarkdownFrontmatter(
          "---\nname: top\nmetadata:\n  name: nested\ndescription: >-\n  Line 1\n\n  Line 2\nargument-hint: <dash>\nargumenthint: <nodash>\ndisable-slash-command: YES\n---\nBody",
        ),
      ).toEqual({
        name: "top",
        description: "Line 1  Line 2",
        argumentHint: "<dash>",
        disableSlashCommand: true,
        bodyStartIndex: 12,
      });
      expect(parseMarkdownFrontmatter("---\ndescription: \"\n---\n").description).toBe("\"");
      expect(parseMarkdownFrontmatter("---\ndescription: First\ndescription: \"\"\n---\n").description).toBeUndefined();
    });

    it("pins cross-adapter frontmatter parsing differences end-to-end", async () => {
      const root = await makeTempDir();
      const claudeCfg = join(root, "claude");
      const codexDir = join(root, "codex");
      const agyData = join(root, "agy");
      const piDir = join(root, "pi");
      const cwd = join(root, "repo");

      const fixtures: Record<string, string> = {
        "crlf.md": "---\r\ndescription: CRLF desc\r\nargument-hint: <arg>\r\n---\r\nBody\r\n",
        "empty-fm.md": "---\n---\nBody after empty fm\n",
        "indented.md": "---\nname: top-indented\nmetadata:\n  name: nested-indented\n  description: Nested desc\n---\nBody line\n",
        "lone-quote.md": "---\ndescription: \"\n---\nBody after lone quote\n",
        "block-blank.md": "---\ndescription: >-\n  First line\n\n  Second line\n---\nBody\n",
        "empty-overwrite.md": "---\ndescription: First\ndescription: \"\"\n---\nBody after empty overwrite\n",
        "hint-underscore.md": "---\ndescription: Underscore hint\nargument_hint: <u_hint>\n---\n",
        "hint-order.md": "---\ndescription: Hint order\nargument-hint: <dash>\nargumenthint: <nodash>\n---\n",
        "disabled-yes.md": "---\ndescription: Disabled\ndisable-slash-command: YES\n---\n",
      };

      for (const dir of [
        join(claudeCfg, "commands"),
        join(codexDir, "prompts"),
        join(cwd, ".agent", "workflows"),
        join(piDir, "prompts"),
      ]) {
        await mkdir(dir, { recursive: true });
        for (const [file, content] of Object.entries(fixtures)) {
          await writeFile(join(dir, file), content);
        }
      }

      const claude = byNameMap(await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } }));
      const codex = byNameMap(await listCodexCommands({ cwd, host: { home: root, env: { CODEX_HOME: codexDir } } }));
      const agy = byNameMap(await listAgyCommands({ cwd, host: { home: root, env: { AGY_DATA_DIR: agyData } } }));
      const pi = byNameMap(await listPiCommands({ cwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } }));

      // CRLF works across all 4.
      for (const map of [claude, codex, agy, pi]) {
        expect(map.get("crlf")).toMatchObject({ description: "CRLF desc", argumentHint: "<arg>" });
      }

      // Empty frontmatter `---\n---`: claude/codex/agy get body line; pi does not skip `---` so gets "---".
      expect(claude.get("empty-fm")?.description).toBe("Body after empty fm");
      expect(codex.get("empty-fm")?.description).toBe("Body after empty fm");
      expect(agy.get("empty-fm")?.description).toBe("Body after empty fm");
      expect(pi.get("empty-fm")?.description).toBe("---");

      // Indented nested keys: only claude matches them.
      expect(claude.get("nested-indented")?.description).toBe("Nested desc");
      expect(claude.has("top-indented")).toBe(false);
      expect(codex.get("top-indented")?.description).toBe("Body line");
      expect(agy.get("top-indented")?.description).toBe("Body line");
      expect(pi.get("indented")?.description).toBe("Body line");

      // Lone quote char: claude & agy keep `"`; codex & pi strip to `""` and fall back to body.
      expect(claude.get("lone-quote")?.description).toBe("\"");
      expect(agy.get("lone-quote")?.description).toBe("\"");
      expect(codex.get("lone-quote")?.description).toBe("Body after lone quote");
      expect(pi.get("lone-quote")?.description).toBe("Body after lone quote");

      // Block scalar with blank line: claude/pi literal `>-`; codex stops at blank; agy joins across blank & collapses whitespace.
      expect(claude.get("block-blank")?.description).toBe(">-");
      expect(pi.get("block-blank")?.description).toBe(">-");
      expect(codex.get("block-blank")?.description).toBe("First line");
      expect(agy.get("block-blank")?.description).toBe("First line Second line");

      // Empty value overwrite: claude/codex/pi keep First; agy clears and falls back to body.
      expect(claude.get("empty-overwrite")?.description).toBe("First");
      expect(codex.get("empty-overwrite")?.description).toBe("First");
      expect(pi.get("empty-overwrite")?.description).toBe("First");
      expect(agy.get("empty-overwrite")?.description).toBe("Body after empty overwrite");

      // argument_hint: codex only.
      expect(codex.get("hint-underscore")?.argumentHint).toBe("<u_hint>");
      expect(claude.get("hint-underscore")?.argumentHint).toBeUndefined();
      expect(agy.get("hint-underscore")?.argumentHint).toBeUndefined();
      expect(pi.get("hint-underscore")?.argumentHint).toBeUndefined();

      // argument-hint vs argumenthint precedence: agy key-priority, others last-line.
      expect(agy.get("hint-order")?.argumentHint).toBe("<dash>");
      expect(claude.get("hint-order")?.argumentHint).toBe("<nodash>");
      expect(codex.get("hint-order")?.argumentHint).toBe("<nodash>");
      expect(pi.get("hint-order")?.argumentHint).toBe("<nodash>");

      // disable-slash-command: agy skips, others include.
      expect(agy.has("disabled-yes")).toBe(false);
      expect(claude.has("disabled-yes")).toBe(true);
      expect(codex.has("disabled-yes")).toBe(true);
      expect(pi.has("disabled-yes")).toBe(true);
    });

    it("pins body fallback rules (heading strip vs skip, `---` skip, code fence skip) and truncation rules", async () => {
      const root = await makeTempDir();
      const claudeCfg = join(root, "claude");
      const codexDir = join(root, "codex");
      const agyData = join(root, "agy");
      const piDir = join(root, "pi");
      const cwd = join(root, "repo");

      const longDesc = `${"x".repeat(178)}   ${"y".repeat(40)}`; // 221 chars with multi-space at index 178..180
      const longHint = "h".repeat(130);
      const longBody = "z".repeat(220);

      const fixtures: Record<string, string> = {
        "heading.md": "# Heading Title\nParagraph text\n",
        "hr.md": "---\nAfter horizontal rule\n",
        "fence.md": "```ts\nAfter fence\n",
        "long-fm.md": `---\ndescription: "${longDesc}"\nargument-hint: "${longHint}"\n---\n`,
        "long-body.md": `${longBody}\n`,
      };

      for (const dir of [
        join(claudeCfg, "commands"),
        join(codexDir, "prompts"),
        join(cwd, ".agent", "workflows"),
        join(piDir, "prompts"),
      ]) {
        await mkdir(dir, { recursive: true });
        for (const [file, content] of Object.entries(fixtures)) {
          await writeFile(join(dir, file), content);
        }
      }

      const claude = byNameMap(await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } }));
      const codex = byNameMap(await listCodexCommands({ cwd, host: { home: root, env: { CODEX_HOME: codexDir } } }));
      const agy = byNameMap(await listAgyCommands({ cwd, host: { home: root, env: { AGY_DATA_DIR: agyData } } }));
      const pi = byNameMap(await listPiCommands({ cwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } }));

      // Heading: claude & codex strip `# `; agy & pi skip heading line.
      expect(claude.get("heading")?.description).toBe("Heading Title");
      expect(codex.get("heading")?.description).toBe("Heading Title");
      expect(agy.get("heading")?.description).toBe("Paragraph text");
      expect(pi.get("heading")?.description).toBe("Paragraph text");

      // Horizontal rule: claude/codex/agy skip `---`; pi keeps `---`.
      expect(claude.get("hr")?.description).toBe("After horizontal rule");
      expect(codex.get("hr")?.description).toBe("After horizontal rule");
      expect(agy.get("hr")?.description).toBe("After horizontal rule");
      expect(pi.get("hr")?.description).toBe("---");

      // Code fence: only pi skips ```.
      expect(pi.get("fence")?.description).toBe("After fence");
      expect(claude.get("fence")?.description).toBe("```ts");
      expect(codex.get("fence")?.description).toBe("```ts");
      expect(agy.get("fence")?.description).toBe("```ts");

      // Truncation: frontmatter description & argumentHint.
      expect(claude.get("long-fm")?.description).toBe(longDesc.slice(0, 160));
      expect(claude.get("long-fm")?.argumentHint).toBe(longHint.slice(0, 120));

      expect(codex.get("long-fm")?.description).toBe(`${longDesc.slice(0, 199)}…`);
      expect(codex.get("long-fm")?.argumentHint).toBe(`${longHint.slice(0, 79)}…`);

      // Agy collapses multi-space to single space (`x`*178 + " " + `y`*40), slices 179 (`x`*178 + " "), trims end -> `x`*178 + "…".
      expect(agy.get("long-fm")?.description).toBe(`${"x".repeat(178)}…`);
      expect(agy.get("long-fm")?.argumentHint).toBe(longHint);

      // Pi: frontmatter description & argumentHint untruncated; body fallback hard-cut at 200.
      expect(pi.get("long-fm")?.description).toBe(longDesc);
      expect(pi.get("long-fm")?.argumentHint).toBe(longHint);
      expect(pi.get("long-body")?.description).toBe(longBody.slice(0, 200));
    });
  });

  describe("symlinks, oversized files, and fallback description templates", () => {
    it("rejects symlinked roots, subdirs, command files, skill dirs, and SKILL.md across all 4 adapters", async () => {
      const root = await makeTempDir();
      const outside = join(root, "outside");
      await mkdir(join(outside, "dir"), { recursive: true });
      await writeFile(join(outside, "evil.md"), "---\ndescription: Evil\n---\n");
      await writeFile(join(outside, "dir", "nested.md"), "---\ndescription: Evil nested\n---\n");
      await writeFile(join(outside, "dir", "SKILL.md"), "---\ndescription: Evil skill\n---\n");

      // 1. Symlinked root directories must be skipped completely.
      const symRoot = join(root, "sym-roots");
      const symCwd = join(root, "sym-cwd");
      await mkdir(join(symRoot, "claude"), { recursive: true });
      await mkdir(join(symRoot, "codex"), { recursive: true });
      await mkdir(join(symRoot, "agy"), { recursive: true });
      await mkdir(join(symRoot, "pi"), { recursive: true });
      await mkdir(join(symCwd, ".agent"), { recursive: true });
      await symlink(outside, join(symRoot, "claude", "commands"));
      await symlink(outside, join(symRoot, "codex", "prompts"));
      await symlink(outside, join(symCwd, ".agent", "workflows"));
      await symlink(outside, join(symRoot, "pi", "prompts"));

      expect(
        byNameMap(await listClaudeCommands({ cwd: symCwd, home: symRoot, env: { CLAUDE_CONFIG_DIR: join(symRoot, "claude") } })).has("evil"),
      ).toBe(false);
      expect(
        byNameMap(await listCodexCommands({ cwd: symCwd, host: { home: symRoot, env: { CODEX_HOME: join(symRoot, "codex") } } })).has("evil"),
      ).toBe(false);
      expect(
        byNameMap(await listAgyCommands({ cwd: symCwd, host: { home: symRoot, env: { AGY_DATA_DIR: join(symRoot, "agy") } } })).has("evil"),
      ).toBe(false);
      expect(
        byNameMap(await listPiCommands({ cwd: symCwd, host: { home: symRoot, env: { PI_CODING_AGENT_DIR: join(symRoot, "pi") } } })).has("evil"),
      ).toBe(false);

      // 2. Symlinked subdir, symlinked .md, symlinked skill dir, and symlinked SKILL.md inside real roots.
      const realCwd = join(root, "real-cwd");
      const claudeCfg = join(root, "r-claude");
      const codexDir = join(root, "r-codex");
      const agyData = join(root, "r-agy");
      const piDir = join(root, "r-pi");

      for (const cmdDir of [
        join(claudeCfg, "commands"),
        join(codexDir, "prompts"),
        join(realCwd, ".agent", "workflows"),
        join(piDir, "prompts"),
      ]) {
        await mkdir(cmdDir, { recursive: true });
        await symlink(join(outside, "evil.md"), join(cmdDir, "sym-file.md"));
        await symlink(join(outside, "dir"), join(cmdDir, "sym-subdir"));
      }
      for (const skillDir of [
        join(claudeCfg, "skills"),
        join(codexDir, "skills"),
        join(agyData, "skills"),
        join(piDir, "skills"),
      ]) {
        await mkdir(join(skillDir, "sym-skill-file"), { recursive: true });
        await symlink(join(outside, "dir"), join(skillDir, "sym-skill-dir"));
        await symlink(join(outside, "dir", "SKILL.md"), join(skillDir, "sym-skill-file", "SKILL.md"));
      }

      const results = [
        byNameMap(await listClaudeCommands({ cwd: realCwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } })),
        byNameMap(await listCodexCommands({ cwd: realCwd, host: { home: root, env: { CODEX_HOME: codexDir } } })),
        byNameMap(await listAgyCommands({ cwd: realCwd, host: { home: root, env: { AGY_DATA_DIR: agyData } } })),
        byNameMap(await listPiCommands({ cwd: realCwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } })),
      ];
      for (const map of results) {
        expect(map.has("sym-file")).toBe(false);
        expect(map.has("sym-subdir:nested")).toBe(false);
        expect(map.has("sym-skill-dir")).toBe(false);
        expect(map.has("sym-skill-file")).toBe(false);
        expect(map.has("skill:sym-skill-dir")).toBe(false);
        expect(map.has("skill:sym-skill-file")).toBe(false);
      }
    });

    it("handles >128 KiB oversized files (codex drops; claude/agy/pi read 16 KiB head) and exact fallback templates", async () => {
      const root = await makeTempDir();
      const claudeCfg = join(root, "claude");
      const codexDir = join(root, "codex");
      const agyData = join(root, "agy");
      const piDir = join(root, "pi");
      const cwd = join(root, "repo");

      const bigContent = `---\ndescription: Huge file head\n---\n${"a".repeat(140 * 1024)}`;

      for (const dir of [
        join(claudeCfg, "commands"),
        join(codexDir, "prompts"),
        join(cwd, ".agent", "workflows"),
        join(piDir, "prompts"),
      ]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "huge.md"), bigContent);
        await writeFile(join(dir, "empty-cmd.md"), "");
      }
      for (const skillDir of [
        join(claudeCfg, "skills"),
        join(codexDir, "skills"),
        join(agyData, "skills"),
        join(piDir, "skills"),
      ]) {
        await mkdir(join(skillDir, "empty-skill-dir"), { recursive: true });
        await writeFile(join(skillDir, "empty-skill-dir", "SKILL.md"), "---\nname: renamed-skill\n---\n");
      }

      const claude = byNameMap(await listClaudeCommands({ cwd, home: root, env: { CLAUDE_CONFIG_DIR: claudeCfg } }));
      const codex = byNameMap(await listCodexCommands({ cwd, host: { home: root, env: { CODEX_HOME: codexDir } } }));
      const agy = byNameMap(await listAgyCommands({ cwd, host: { home: root, env: { AGY_DATA_DIR: agyData } } }));
      const pi = byNameMap(await listPiCommands({ cwd, host: { home: root, env: { PI_CODING_AGENT_DIR: piDir } } }));

      // Oversized > 128 KiB file.
      expect(claude.get("huge")?.description).toBe("Huge file head");
      expect(agy.get("huge")?.description).toBe("Huge file head");
      expect(pi.get("huge")?.description).toBe("Huge file head");
      expect(codex.has("huge")).toBe(false);

      // Exact fallback templates (note Pi uses filename with `.md` and skill dir `entry.name`, not frontmatter `name`).
      expect(claude.get("empty-cmd")?.description).toBe("Custom Claude Code command (empty-cmd)");
      expect(claude.get("renamed-skill")?.description).toBe("Claude Code skill (renamed-skill)");
      expect(codex.get("empty-cmd")?.description).toBe("Run prompt empty-cmd");
      expect(codex.get("renamed-skill")?.description).toBe("Sent as $renamed-skill · Use skill renamed-skill");
      expect(agy.get("empty-cmd")?.description).toBe("Antigravity workflow: empty-cmd");
      expect(agy.get("renamed-skill")?.description).toBe("Antigravity skill: renamed-skill");
      expect(pi.get("empty-cmd")?.description).toBe("Pi prompt template (empty-cmd.md)");
      expect(pi.get("skill:renamed-skill")?.description).toBe("Pi skill (empty-skill-dir)");
    });
  });
});
