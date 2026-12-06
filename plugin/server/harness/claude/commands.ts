import { lstat, open, opendir } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";
import { claudeConfigDir, type ClaudePathContext } from "./paths.js";

export interface ClaudeCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind?: "command" | "skill";
}

const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_FILES = 200;
const MAX_READ_BYTES = 16 * 1024;
const COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const CLAUDE_BUILTIN_COMMANDS: readonly ClaudeCommand[] = [
  { name: "compact", description: "Compact conversation history to free up context", argumentHint: "[focus instructions]", kind: "command" },
  { name: "plan", description: "Enter plan mode to design before editing", kind: "command" },
  { name: "review", description: "Review pull request or local changes", argumentHint: "[PR number or scope]", kind: "command" },
  { name: "cost", description: "Show token usage and session cost", kind: "command" },
  { name: "context", description: "Inspect current context window usage", kind: "command" },
  { name: "memory", description: "Inspect or edit CLAUDE.md memory files", kind: "command" },
  { name: "doctor", description: "Check Claude Code installation and configuration health", kind: "command" },
  { name: "init", description: "Initialize a CLAUDE.md project guide", kind: "command" },
  { name: "pr-comments", description: "Fetch and review GitHub pull request comments", argumentHint: "[PR number]", kind: "command" },
  { name: "security-review", description: "Run a security review of pending changes", kind: "command" },
];

async function readHeadUtf8(filePath: string): Promise<string | null> {
  let handle;
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile()) return null;
    handle = await open(filePath, "r");
    const size = Math.min(stat.size, MAX_READ_BYTES);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

interface ParsedMarkdownMeta {
  name?: string;
  description?: string;
  argumentHint?: string;
}

export function parseMarkdownCommandMeta(content: string): ParsedMarkdownMeta {
  const normalized = content.replace(/\r\n/g, "\n");
  let body = normalized;
  let name: string | undefined;
  let description: string | undefined;
  let argumentHint: string | undefined;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx !== -1) {
      const fm = normalized.slice(4, endIdx);
      const afterFence = normalized.indexOf("\n", endIdx + 4);
      body = afterFence === -1 ? "" : normalized.slice(afterFence + 1);
      for (const line of fm.split("\n")) {
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
        if (!match) continue;
        const key = match[1]!.toLowerCase();
        const val = unquoteYaml(match[2]!);
        if (!val) continue;
        if (key === "name") name = val;
        else if (key === "description") description = val;
        else if (key === "argument-hint" || key === "argumenthint") argumentHint = val;
      }
    }
  }

  if (!description) {
    for (const rawLine of body.split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed === "---") continue;
      const cleaned = trimmed.replace(/^#+\s*/, "").trim();
      if (cleaned) {
        description = cleaned.slice(0, 160);
        break;
      }
    }
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description: description.slice(0, 160) } : {}),
    ...(argumentHint ? { argumentHint: argumentHint.slice(0, 120) } : {}),
  };
}

function normalizeCommandName(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\/+/, "");
  return COMMAND_NAME_RE.test(cleaned) ? cleaned : null;
}

async function scanCommandsDir(
  rootDir: string,
  budget: { remaining: number },
  out: ClaudeCommand[],
): Promise<void> {
  try {
    const rootStat = await lstat(rootDir);
    if (!rootStat.isDirectory()) return;
  } catch {
    return;
  }

  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || budget.remaining <= 0) return;
    let dir;
    try {
      dir = await opendir(currentDir);
    } catch {
      return;
    }
    try {
      for await (const entry of dir) {
        if (budget.remaining <= 0) break;
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".md") continue;
        budget.remaining--;

        const text = await readHeadUtf8(fullPath);
        if (text === null) continue;
        const meta = parseMarkdownCommandMeta(text);
        const rel = relative(rootDir, fullPath).replace(/\\/g, "/");
        const fallbackName = rel.replace(/\.md$/i, "").split("/").filter(Boolean).join(":");
        const name = normalizeCommandName(meta.name ?? fallbackName);
        if (!name) continue;
        out.push({
          name,
          description: meta.description || `Custom Claude Code command (${name})`,
          ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
          kind: "command",
        });
      }
    } catch {
      // Non-fatal directory iteration failure.
    }
  };

  await walk(rootDir, 0);
}

async function scanSkillsDir(
  rootDir: string,
  budget: { remaining: number },
  out: ClaudeCommand[],
): Promise<void> {
  try {
    const rootStat = await lstat(rootDir);
    if (!rootStat.isDirectory()) return;
  } catch {
    return;
  }

  let dir;
  try {
    dir = await opendir(rootDir);
  } catch {
    return;
  }

  try {
    for await (const entry of dir) {
      if (budget.remaining <= 0) break;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const skillFile = join(rootDir, entry.name, "SKILL.md");
      budget.remaining--;
      const text = await readHeadUtf8(skillFile);
      if (text === null) continue;
      const meta = parseMarkdownCommandMeta(text);
      const name = normalizeCommandName(meta.name ?? basename(entry.name));
      if (!name) continue;
      out.push({
        name,
        description: meta.description || `Claude Code skill (${name})`,
        ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
        kind: "skill",
      });
    }
  } catch {
    // Non-fatal directory iteration failure.
  }
}

/**
 * Discover Claude Code slash commands and skills:
 * built-ins + `${CLAUDE_CONFIG_DIR:-~/.claude}/{commands,skills}` + `<cwd>/.claude/{commands,skills}`.
 */
export async function listClaudeCommands(
  ctx: ClaudePathContext & { cwd?: string } = {},
): Promise<ClaudeCommand[]> {
  const byName = new Map<string, ClaudeCommand>();
  for (const cmd of CLAUDE_BUILTIN_COMMANDS) {
    byName.set(cmd.name.toLowerCase(), cmd);
  }

  const budget = { remaining: MAX_SCAN_FILES };
  const discovered: ClaudeCommand[] = [];
  const configDir = claudeConfigDir(ctx);

  await scanCommandsDir(join(configDir, "commands"), budget, discovered);
  await scanSkillsDir(join(configDir, "skills"), budget, discovered);

  if (ctx.cwd) {
    const projectClaudeDir = join(ctx.cwd, ".claude");
    if (projectClaudeDir !== configDir) {
      await scanCommandsDir(join(projectClaudeDir, "commands"), budget, discovered);
      await scanSkillsDir(join(projectClaudeDir, "skills"), budget, discovered);
    }
  }

  for (const cmd of discovered) {
    byName.set(cmd.name.toLowerCase(), cmd);
  }

  return [...byName.values()];
}
