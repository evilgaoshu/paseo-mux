import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { HarnessCommand, HarnessHostContext } from "../types.js";
import { agyDataDir } from "./paths.js";

const MAX_DIR_ENTRIES = 200;
const MAX_FRONTMATTER_BYTES = 16_384;
const MAX_DESCRIPTION_CHARS = 180;
const SAFE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Safe built-in Antigravity CLI slash commands advertised to Paseo's composer autocomplete. */
export const AGY_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "plan", description: "Create a step-by-step plan before execution", kind: "command" },
  { name: "compact", description: "Compact or summarize conversation context", kind: "command" },
  { name: "swarm", description: "Launch or coordinate a multi-agent swarm", kind: "skill" },
  { name: "goal", description: "Run a thorough long-running goal until completion", kind: "command" },
  { name: "grill-me", description: "Align on a plan via interactive design questions", kind: "command" },
  { name: "boost", description: "Boost reasoning effort for the current task", kind: "command" },
  { name: "learn", description: "Persist a correction or setup behavior for future tasks", kind: "command" },
  { name: "schedule", description: "Schedule a one-shot timer or recurring task", kind: "command" },
  { name: "browser", description: "Interact with or inspect pages in the browser", kind: "command" },
  { name: "teamwork", description: "Collaborate across specialized agents on a task", kind: "command" },
];

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  argumentHint?: string;
  disableSlashCommand?: boolean;
  bodyStartIndex: number;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function truncateDescription(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_DESCRIPTION_CHARS) return normalized;
  return `${normalized.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd()}…`;
}

/**
 * Minimal, dependency-free YAML frontmatter parser for `SKILL.md` and `.agent/workflows/*.md`.
 * Supports single-line scalar values and folded/literal block scalars (`>`, `>-`, `|`, `|-`).
 */
export function parseMarkdownFrontmatter(raw: string): ParsedFrontmatter {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { bodyStartIndex: 0 };

  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) return { bodyStartIndex: 0 };

  const fields = new Map<string, string>();
  for (let i = 1; i < endIndex; ) {
    const line = lines[i]!;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) {
      i++;
      continue;
    }
    const key = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const blockLines: string[] = [];
      i++;
      while (i < endIndex) {
        const nextLine = lines[i]!;
        if (nextLine.trim() === "") {
          blockLines.push("");
          i++;
          continue;
        }
        if (!/^[ \t]+/.test(nextLine)) break;
        blockLines.push(nextLine.trim());
        i++;
      }
      fields.set(key, blockLines.join(" ").trim());
      continue;
    }
    fields.set(key, stripQuotes(rest));
    i++;
  }

  const disableRaw = fields.get("disable-slash-command")?.toLowerCase();
  return {
    name: fields.get("name") || undefined,
    description: fields.get("description") || undefined,
    argumentHint: fields.get("argument-hint") || fields.get("argumenthint") || undefined,
    disableSlashCommand: disableRaw === "true" || disableRaw === "yes",
    bodyStartIndex: endIndex + 1,
  };
}

function fallbackBodyDescription(raw: string, bodyStartIndex: number): string | undefined {
  const lines = raw.split(/\r?\n/).slice(bodyStartIndex);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    return trimmed;
  }
  return undefined;
}

async function readRegularFileHead(filePath: string): Promise<string | null> {
  try {
    const st = await lstat(filePath);
    if (!st.isFile()) return null;
    const handle = await open(filePath, "r");
    try {
      const length = Math.min(st.size, MAX_FRONTMATTER_BYTES);
      if (length <= 0) return "";
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function isRealDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await lstat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

function normalizeCommandName(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!SAFE_COMMAND_NAME.test(trimmed)) return null;
  return trimmed;
}

async function scanSkillsDir(skillsDir: string): Promise<HarnessCommand[]> {
  if (!(await isRealDirectory(skillsDir))) return [];
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const commands: HarnessCommand[] = [];
  for (const entry of entries.slice(0, MAX_DIR_ENTRIES)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const skillDir = join(skillsDir, entry.name);
    if (!(await isRealDirectory(skillDir))) continue;
    const content = await readRegularFileHead(join(skillDir, "SKILL.md"));
    if (content === null) continue;

    const fm = parseMarkdownFrontmatter(content);
    if (fm.disableSlashCommand) continue;
    const name = normalizeCommandName(fm.name ?? entry.name);
    if (!name) continue;
    const description = truncateDescription(
      fm.description ?? fallbackBodyDescription(content, fm.bodyStartIndex) ?? `Antigravity skill: ${name}`,
    );
    commands.push({
      name,
      description,
      ...(fm.argumentHint ? { argumentHint: fm.argumentHint } : {}),
      kind: "skill",
    });
  }
  return commands;
}

async function scanWorkflowsDir(workflowsDir: string): Promise<HarnessCommand[]> {
  if (!(await isRealDirectory(workflowsDir))) return [];
  let entries;
  try {
    entries = await readdir(workflowsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const commands: HarnessCommand[] = [];
  for (const entry of entries.slice(0, MAX_DIR_ENTRIES)) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".md")) continue;
    const content = await readRegularFileHead(join(workflowsDir, entry.name));
    if (content === null) continue;

    const fm = parseMarkdownFrontmatter(content);
    if (fm.disableSlashCommand) continue;
    const stem = basename(entry.name, ".md");
    const name = normalizeCommandName(fm.name ?? stem);
    if (!name) continue;
    const description = truncateDescription(
      fm.description ?? fallbackBodyDescription(content, fm.bodyStartIndex) ?? `Antigravity workflow: ${name}`,
    );
    commands.push({
      name,
      description,
      ...(fm.argumentHint ? { argumentHint: fm.argumentHint } : {}),
      kind: "command",
    });
  }
  return commands;
}

/**
 * List Antigravity slash commands, workspace workflows, and local/builtin skills.
 * Read-only, bounded, and symlink-safe.
 */
export async function listAgyCommands(ctx: {
  cwd: string;
  host?: HarnessHostContext;
}): Promise<HarnessCommand[]> {
  const home = ctx.host?.home ?? homedir();
  const dataDir = agyDataDir(ctx.host);
  const safeWorkspace =
    ctx.cwd && isAbsolute(ctx.cwd) && !ctx.cwd.split(/[\\/]/).includes("..")
      ? ctx.cwd
      : null;

  const [
    workflows,
    workspaceAgentsSkills,
    workspaceAgentSkills,
    configSkills,
    dataSkills,
    builtinSkills,
  ] = await Promise.all([
    safeWorkspace ? scanWorkflowsDir(join(safeWorkspace, ".agent", "workflows")) : Promise.resolve([]),
    safeWorkspace ? scanSkillsDir(join(safeWorkspace, ".agents", "skills")) : Promise.resolve([]),
    safeWorkspace ? scanSkillsDir(join(safeWorkspace, ".agent", "skills")) : Promise.resolve([]),
    scanSkillsDir(join(home, ".gemini", "config", "skills")),
    scanSkillsDir(join(dataDir, "skills")),
    scanSkillsDir(join(dataDir, "builtin", "skills")),
  ]);

  const seen = new Set<string>();
  const result: HarnessCommand[] = [];
  const add = (cmd: HarnessCommand) => {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(cmd);
  };

  for (const cmd of AGY_BUILTIN_COMMANDS) add(cmd);
  for (const cmd of workflows) add(cmd);
  for (const cmd of workspaceAgentsSkills) add(cmd);
  for (const cmd of workspaceAgentSkills) add(cmd);
  for (const cmd of configSkills) add(cmd);
  for (const cmd of dataSkills) add(cmd);
  for (const cmd of builtinSkills) add(cmd);
  return result;
}
