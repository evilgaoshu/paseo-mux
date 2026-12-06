import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import type { HarnessCommand, HarnessHostContext } from "../types.js";
import { piAgentDir } from "./session-path.js";

const MAX_SCAN_DEPTH = 3;
const MAX_FILES_PER_ROOT = 128;
const MAX_READ_BYTES = 16 * 1024;
const VALID_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Safe built-in Pi slash commands (excludes session-resetting commands like `/new` or `/quit`). */
export const PI_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "compact", description: "Compact conversation context to free up the context window", argumentHint: "[instructions]", kind: "command" },
  { name: "tree", description: "Navigate conversation branches in the session tree", kind: "command" },
  { name: "reload", description: "Reload Pi extensions, skills, and prompt templates", kind: "command" },
  { name: "settings", description: "View or update Pi settings", kind: "command" },
  { name: "scoped-models", description: "Manage models available for quick cycling", kind: "command" },
];

async function readPrefix(filePath: string): Promise<string | null> {
  try {
    const st = await lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const handle = await open(filePath, "r");
    try {
      const length = Math.min(st.size, MAX_READ_BYTES);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, 0);
      return buf.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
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
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fm) {
    body = content.slice(fm[0].length);
    for (const line of fm[1]!.split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const val = unquoteYaml(m[2]!);
      if (!val) continue;
      if (key === "name") name = val;
      else if (key === "description") description = val;
      else if (key === "argument-hint" || key === "argumenthint") argumentHint = val;
    }
  }
  if (!description) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("```")) continue;
      description = line.slice(0, 200);
      break;
    }
  }
  return { name, description, argumentHint };
}

function normalizeName(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\/+/, "");
  return VALID_COMMAND_NAME.test(cleaned) ? cleaned : null;
}

async function scanPromptsDir(rootDir: string, commands: Map<string, HarnessCommand>): Promise<void> {
  let visited = 0;
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || visited >= MAX_FILES_PER_ROOT) return;
    let st;
    try { st = await lstat(dir); } catch { return; }
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (visited >= MAX_FILES_PER_ROOT) break;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        visited++;
        const content = await readPrefix(full);
        if (content === null) continue;
        const meta = parseMarkdownMeta(content);
        const rel = relative(rootDir, full).replace(/\.md$/i, "").replace(/\\/g, "/");
        const fallbackName = rel.split("/").join(":");
        const name = normalizeName(meta.name ?? fallbackName);
        if (!name) continue;
        commands.set(name, {
          name,
          description: meta.description || `Pi prompt template (${basename(full)})`,
          ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
          kind: "command",
        });
      }
    }
  }
  await walk(rootDir, 0);
}

async function scanSkillsDir(rootDir: string, commands: Map<string, HarnessCommand>): Promise<void> {
  let st;
  try { st = await lstat(rootDir); } catch { return; }
  if (!st.isDirectory() || st.isSymbolicLink()) return;
  let entries;
  try { entries = await readdir(rootDir, { withFileTypes: true }); } catch { return; }
  let count = 0;
  for (const entry of entries) {
    if (count >= MAX_FILES_PER_ROOT) break;
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const skillPath = join(rootDir, entry.name, "SKILL.md");
    const content = await readPrefix(skillPath);
    if (content === null) continue;
    count++;
    const meta = parseMarkdownMeta(content);
    const name = normalizeName(meta.name ?? entry.name);
    if (!name) continue;
    commands.set(name, {
      name,
      description: meta.description || `Pi skill (${entry.name})`,
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      kind: "skill",
    });
  }
}

export async function listPiCommands(ctx: { cwd: string; host?: HarnessHostContext }): Promise<readonly HarnessCommand[]> {
  const home = ctx.host?.home ?? homedir();
  const env = ctx.host?.env ?? process.env;
  const agentDir = piAgentDir({ cwd: ctx.cwd, env, home });
  const commands = new Map<string, HarnessCommand>();
  for (const cmd of PI_BUILTIN_COMMANDS) commands.set(cmd.name, cmd);
  await scanPromptsDir(join(agentDir, "prompts"), commands);
  await scanSkillsDir(join(agentDir, "skills"), commands);
  if (ctx.cwd) {
    await scanPromptsDir(join(ctx.cwd, ".pi", "prompts"), commands);
    await scanSkillsDir(join(ctx.cwd, ".pi", "skills"), commands);
  }
  return [...commands.values()];
}
