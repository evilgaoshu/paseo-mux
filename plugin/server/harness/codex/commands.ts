import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";
import type { HarnessCommand, HarnessHostContext } from "../types.js";
import { codexHome } from "./paths.js";

const MAX_SCAN_DEPTH = 3;
const MAX_FILES_PER_ROOT = 128;
const MAX_READ_BYTES = 16_384;
const SAFE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const CODEX_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "compact", description: "Compact conversation context to free up space", kind: "command" },
  { name: "review", description: "Review code changes in the current repository", argumentHint: "[instructions]", kind: "command" },
  { name: "diff", description: "Show git diff of current working tree changes", kind: "command" },
  { name: "plan", description: "Plan an approach before making edits", argumentHint: "[task]", kind: "command" },
  { name: "status", description: "Show session status, active model, and workspace details", kind: "command" },
  { name: "init", description: "Create an AGENTS.md guide for this repository", kind: "command" },
  { name: "mention", description: "Attach a file or directory reference to your prompt", argumentHint: "<path>", kind: "command" },
];

function sanitizeName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^\/+/, "");
  return SAFE_COMMAND_NAME.test(cleaned) ? cleaned : undefined;
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseMarkdownMeta(content: string): { name?: string; description?: string; argumentHint?: string } {
  let body = content;
  let name: string | undefined;
  let description: string | undefined;
  let argumentHint: string | undefined;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (fmMatch) {
    body = content.slice(fmMatch[0].length);
    const lines = fmMatch[1]!.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let val = kv[2]!.trim();
      // Handle folded/literal YAML scalars (`>` or `|`) across indented continuation lines.
      if (val === ">" || val === ">-" || val === "|" || val === "|-") {
        const block: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1]!)) {
          block.push(lines[++i]!.trim());
        }
        val = block.join(" ").trim();
      } else {
        val = unquoteYaml(val);
      }
      if (!val) continue;
      if (key === "name") name = val;
      else if (key === "description") description = val;
      else if (key === "argument-hint" || key === "argumenthint" || key === "argument_hint") argumentHint = val;
    }
  }

  if (!description) {
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed === "---") continue;
      description = trimmed.replace(/^#+\s*/, "").trim();
      if (description) break;
    }
  }

  if (description && description.length > 200) {
    description = `${description.slice(0, 199)}…`;
  }
  if (argumentHint && argumentHint.length > 80) {
    argumentHint = `${argumentHint.slice(0, 79)}…`;
  }

  return { name, description, argumentHint };
}

async function readRegularMarkdown(filePath: string): Promise<string | null> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.size > MAX_READ_BYTES * 8) return null;
    const raw = await readFile(filePath, "utf8");
    return raw.length > MAX_READ_BYTES ? raw.slice(0, MAX_READ_BYTES) : raw;
  } catch {
    return null;
  }
}

async function scanPromptsDir(rootDir: string): Promise<HarnessCommand[]> {
  const results: HarnessCommand[] = [];
  let visited = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || visited >= MAX_FILES_PER_ROOT) return;
    let dirStat;
    try {
      dirStat = await lstat(dir);
    } catch {
      return;
    }
    if (!dirStat.isDirectory()) return;

    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      return;
    }

    for (const entryName of names) {
      if (visited >= MAX_FILES_PER_ROOT) break;
      if (!entryName || entryName.startsWith(".")) continue;
      const fullPath = join(dir, entryName);
      let entryStat;
      try {
        entryStat = await lstat(fullPath);
      } catch {
        continue;
      }
      if (entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entryStat.isFile() && extname(entryName).toLowerCase() === ".md") {
        visited++;
        const content = await readRegularMarkdown(fullPath);
        if (content === null) continue;
        const meta = parseMarkdownMeta(content);
        const rel = relative(rootDir, fullPath).replace(/\.md$/i, "");
        const fallbackName = rel.split(/[\\/]/).filter(Boolean).join(":");
        const name = sanitizeName(meta.name) ?? sanitizeName(fallbackName);
        if (!name) continue;
        results.push({
          name,
          description: meta.description || `Run prompt ${name}`,
          ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
          kind: "command",
        });
      }
    }
  }

  await walk(rootDir, 0);
  return results;
}

async function scanSkillsDir(rootDir: string): Promise<HarnessCommand[]> {
  const results: HarnessCommand[] = [];
  let rootStat;
  try {
    rootStat = await lstat(rootDir);
  } catch {
    return results;
  }
  if (!rootStat.isDirectory()) return results;

  let entries: string[];
  try {
    entries = (await readdir(rootDir)).sort();
  } catch {
    return results;
  }

  let visited = 0;
  for (const dirName of entries) {
    if (visited >= MAX_FILES_PER_ROOT) break;
    if (!dirName || dirName.startsWith(".")) continue;
    const skillDir = join(rootDir, dirName);
    let stat;
    try {
      stat = await lstat(skillDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    visited++;

    const skillFile = join(skillDir, "SKILL.md");
    const content = await readRegularMarkdown(skillFile);
    if (content === null) continue;
    const meta = parseMarkdownMeta(content);
    const name = sanitizeName(meta.name) ?? sanitizeName(basename(skillDir));
    if (!name) continue;
    results.push({
      name,
      description: meta.description || `Use skill ${name}`,
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      kind: "skill",
    });
  }
  return results;
}

/**
 * List safe built-in Codex slash commands plus locally discovered prompts and skills:
 * - `${CODEX_HOME:-~/.codex}/prompts/**\/*.md`
 * - `${CODEX_HOME:-~/.codex}/skills/*\/SKILL.md`
 * - `<cwd>/.agents/skills/*\/SKILL.md`
 */
export async function listCodexCommands(ctx: {
  cwd: string;
  host?: HarnessHostContext;
}): Promise<readonly HarnessCommand[]> {
  const base = codexHome(ctx.host);
  const [userPrompts, userSkills, projectSkills] = await Promise.all([
    scanPromptsDir(join(base, "prompts")),
    scanSkillsDir(join(base, "skills")),
    ctx.cwd ? scanSkillsDir(join(ctx.cwd, ".agents", "skills")) : Promise.resolve([]),
  ]);

  const byKey = new Map<string, HarnessCommand>();
  const add = (cmd: HarnessCommand, overwrite: boolean) => {
    const key = cmd.name.toLowerCase();
    if (!overwrite && byKey.has(key)) return;
    byKey.set(key, cmd);
  };

  for (const cmd of CODEX_BUILTIN_COMMANDS) add(cmd, false);
  for (const cmd of userPrompts) add(cmd, false);
  for (const cmd of userSkills) add(cmd, false);
  // Project-local skills take precedence over user-global skills of the same name (never built-ins).
  const builtinKeys = new Set(CODEX_BUILTIN_COMMANDS.map((cmd) => cmd.name.toLowerCase()));
  for (const cmd of projectSkills) {
    add(cmd, !builtinKeys.has(cmd.name.toLowerCase()));
  }

  return [...byKey.values()];
}
