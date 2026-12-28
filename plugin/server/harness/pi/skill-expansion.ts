// The input companion hands text to Pi with `expandPromptTemplates: false`, so Pi never expands `/skill:<name>` sent that
// way. Mux expands it here, into the bytes Pi's own `_expandSkillCommand` produces (verified against Pi 1.10.0), from the
// file Pi would load. When that file cannot be established the message is refused, never sent as literal text or cut.
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createLogger } from "../../log.js";
import { readMarkdownHead } from "../kit/markdown-commands.js";
import type { HarnessCommand, PromptRejection } from "../types.js";
import { readProcEnviron } from "./input.js";
import { piAgentDir, piSessionDir, readPiHeader } from "./session-path.js";
import { piUserText } from "./to-provider-items.js";

const log = createLogger("prompt");

/** Larger skill files are refused: far above real skills, and the escaped request stays under the companion's 1 MiB. */
export const MAX_PI_SKILL_BYTES = 256 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_SCAN_ENTRIES = 2048;
const MAX_SCAN_DEPTH = 6;
const IGNORE_FILES = [".gitignore", ".ignore", ".fdignore"];

export interface PiSkillDeps {
  home?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  /** Pi's own environment, or null where it cannot be read (not Linux). */
  processEnv?(pid: number): Promise<Readonly<NodeJS.ProcessEnv> | null>;
}

export interface PiSkillTarget {
  pid: number;
  ref: { kind: string; value: string } | null;
  /** The chat's folder. */
  cwd?: string;
  /** What Paseo's `/` menu lists for that folder. */
  listedCommands?: readonly HarnessCommand[];
}

/** Why the skill could not be expanded. Never carries anything read from a file. */
class Refusal extends Error {
  constructor(readonly code: string, why: string) {
    super(why);
  }
}

const UNREADABLE = ["unreadable", "its SKILL.md could not be read"] as const;
const NOT_LOADED = ["not_loaded", "no readable SKILL.md with this name and a description was found"] as const;
const AMBIGUOUS = ["ambiguous", "another skill with this name may take precedence"] as const;
const SETTINGS = ["settings", "Pi's settings change which skills load"] as const;

interface SkillMeta {
  name?: string;
  /** Pi loads no skill without a description. */
  described: boolean;
  /** False when the frontmatter is beyond what is checked here, so Pi might read it differently or not at all. */
  sure: boolean;
  body: string;
}

/** Pi's frontmatter split, plus the two fields that decide whether and under which name it loads the file. */
function skillMeta(content: string): SkillMeta {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
  if (end === -1) return { described: false, sure: true, body: text.trim() };
  const meta: SkillMeta = { described: false, sure: true, body: text.slice(end + 4).trim() };
  const lines = text.slice(4, end).split("\n");
  const seen = new Set<string>();
  lines.forEach((line, index) => {
    if (!line.trim() || /^[ #-]/.test(line)) return;
    const match = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?: +(.*))?$/.exec(line.trimEnd());
    if (!match || seen.has(match[1]!)) {
      meta.sure = false;
      return;
    }
    const key = match[1]!;
    seen.add(key);
    const raw = (match[2] ?? "").trim();
    const value = raw.startsWith("#") ? "" : raw;
    const next = lines.slice(index + 1).find((item) => item.trim()) ?? "";
    const continued = next.startsWith(" ");
    const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')$/.test(value);
    const block = /^[|>][0-9+-]*$/.test(value);
    const flow = /^(?:\[.*\]|\{.*\})$/.test(value);
    const plain = value !== "" && !quoted && !block && !flow;
    // An unquoted `: `, an unclosed quote or bracket or an alias is a YAML error, and Pi then skips the whole file.
    if (plain && (/:(?: |$)/.test(value.replace(/ #.*$/, "")) || /^[[\]{}"'%@`,*&!|>]/.test(value))) meta.sure = false;
    const scalar = plain && !/^(?:null|true|false|~|[-+]?\.?\d[\w.+-]*)$/i.test(value);
    if (key === "description") {
      meta.described = quoted ? value.slice(1, -1).trim() !== "" : plain ? scalar : continued && !/^ +- /.test(next);
    }
    if (key === "name" && (value || continued)) {
      meta.name = value.replace(/ +#.*$/, "").replace(/^["']|["']$/g, "");
      const simple = quoted ? !/\\|''/.test(value) : scalar && !/ #/.test(value) && !continued;
      if (!simple) meta.sure = false;
    }
  });
  return meta;
}

/**
 * Every file under `root` that Pi would load as the skill `name`, found as Pi's `collectSkillEntries` does: symlinks
 * followed, a directory with a SKILL.md not searched further, and root (`pi`) or nested (`agents`) `.md` files too.
 */
async function skillFiles(root: string, mode: "pi" | "agents", name: string): Promise<string[]> {
  const found: string[] = [];
  let budget = MAX_SCAN_ENTRIES;
  const consider = async (file: string) => {
    const real = await realpath(file).catch(() => null);
    const content = real === null ? null : await readMarkdownHead(real, { maxReadBytes: MAX_PI_SKILL_BYTES });
    if (content === null) return;
    const meta = skillMeta(content);
    if (meta.described && (meta.name || basename(dirname(file))) === name) found.push(file);
  };
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((): Dirent[] => []);
    budget -= entries.length;
    if (budget < 0 || depth > MAX_SCAN_DEPTH) throw new Refusal(...AMBIGUOUS);
    const typeOf = async (entry: Dirent) =>
      entry.isSymbolicLink() ? stat(join(dir, entry.name)).catch(() => null) : entry;
    const own = entries.find((entry) => entry.name === "SKILL.md");
    if (own && (await typeOf(own))?.isFile()) return consider(join(dir, own.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const type = await typeOf(entry);
      if (type?.isDirectory()) await walk(join(dir, entry.name), depth + 1);
      else if (type?.isFile() && entry.name.endsWith(".md") && (mode === "pi") === (depth === 0)) {
        await consider(join(dir, entry.name));
      }
    }
  };
  if ((await stat(root).catch(() => null))?.isFile()) await consider(root);
  else await walk(root, 0);
  return found;
}

/** `{}` when the file does not exist. */
async function readJson(file: string): Promise<Record<string, unknown>> {
  try {
    const info = await stat(file);
    if (info.isFile() && info.size <= MAX_JSON_BYTES) {
      const value: unknown = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  }
  throw new Refusal(...SETTINGS);
}

/** Extra skill paths of a settings file. Its patterns can also switch skills off, which is not evaluated here. */
function settingsSkillPaths(settings: Record<string, unknown>, base: string, home: string): string[] {
  const entries = settings.skills ?? [];
  if (!Array.isArray(entries)) throw new Refusal(...SETTINGS);
  return entries.map((entry) => {
    if (typeof entry !== "string" || /^[!+-]|[*?]/.test(entry) || entry.startsWith("file:")) throw new Refusal(...SETTINGS);
    const path = entry.trim();
    if (path === "~") return home;
    return path.startsWith("~/") ? join(home, path.slice(2)) : resolve(base, path);
  });
}

/** Pi's saved decision for the folder, else its `defaultProjectTrust`. A session-only answer is not recorded. */
async function projectTrusted(cwd: string, agentDir: string, settings: Record<string, unknown>): Promise<boolean> {
  const store = await readJson(join(agentDir, "trust.json"));
  for (let dir = await realpath(cwd); ; dir = dirname(dir)) {
    const decision = store[dir];
    if (typeof decision === "boolean") return decision;
    if (dirname(dir) === dir) return settings.defaultProjectTrust === "always";
  }
}

/** `.agents/skills` from the folder up to its git root, as Pi collects them for a project. */
async function projectAgentsDirs(cwd: string, home: string): Promise<string[]> {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const skills = join(dir, ".agents", "skills");
    if (skills !== join(home, ".agents", "skills")) dirs.push(skills);
    if (dirname(dir) === dir || (await lstat(join(dir, ".git")).catch(() => null))) return dirs;
  }
}

/** An ignore file that could hide the skill from Pi. Globs are matched loosely, so doubt refuses. */
async function mayBeIgnored(root: string, dir: string): Promise<boolean> {
  const names = [basename(dir), "SKILL.md", `${basename(dir)}/SKILL.md`];
  for (const base of [root, dir]) {
    for (const file of IGNORE_FILES) {
      const content = await readMarkdownHead(join(base, file));
      for (const line of content?.split(/\r?\n/) ?? []) {
        const pattern = line.trim().replace(/^\//, "").replace(/\/$/, "");
        if (!pattern || /^[#!]/.test(pattern)) continue;
        const source = pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*+/g, "[^/]*").replace(/\?/g, "[^/]");
        try {
          if (names.some((name) => new RegExp(`^${source}$`, "i").test(name))) return true;
        } catch {
          return true;
        }
      }
    }
  }
  return false;
}

/** A real `<root>/<dir>/SKILL.md`, the only shape Mux lists, with no symlink in those three. */
async function isListable(root: string, file: string): Promise<boolean> {
  const dir = dirname(file);
  if (basename(file) !== "SKILL.md" || dirname(dir) !== root) return false;
  const [rootStat, dirStat, fileStat] = await Promise.all([root, dir, file].map((path) => lstat(path).catch(() => null)));
  return Boolean(rootStat?.isDirectory() && dirStat?.isDirectory() && fileStat?.isFile());
}

/** The one file Pi would load as `name`, with every source Pi ranks above it checked for the same name. */
async function locateSkill(name: string, target: PiSkillTarget, deps: PiSkillDeps): Promise<string> {
  const processEnv = await (deps.processEnv ?? readProcEnviron)(target.pid);
  const env = processEnv ?? deps.env ?? process.env;
  const home = processEnv?.HOME || (deps.home ?? homedir());
  const header = target.ref?.kind === "path" ? await readPiHeader(target.ref.value) : undefined;
  // Pi records its physical working directory; before the first turn the chat's folder stands in.
  const cwd = header?.cwd ?? (target.cwd ? await realpath(target.cwd).catch(() => null) : null);
  if (!cwd) throw new Refusal("no_folder", "the chat's folder is unknown");
  const agentDir = piAgentDir({ cwd, env, home });
  // Without Pi's environment, its session file is the evidence that it uses this configuration directory.
  if (!processEnv && target.ref?.kind === "path") {
    const dir = dirname(target.ref.value);
    if (!dir.startsWith(join(agentDir, "sessions") + sep) && dir !== (await piSessionDir({ cwd, env, home }))) {
      throw new Refusal("agent_dir", "Pi may be using another configuration directory");
    }
  }
  const userSettings = await readJson(join(agentDir, "settings.json"));
  const projectDir = join(cwd, ".pi");
  const projectSettings = await readJson(join(projectDir, "settings.json"));
  const projectRoot = join(projectDir, "skills");
  let root = projectRoot;
  let files = await skillFiles(projectRoot, "pi", name);
  const inMode = (mode: "pi" | "agents") => (path: string) => ({ path, mode });
  const others = settingsSkillPaths(projectSettings, projectDir, home).map(inMode("pi"));
  if (files.length === 0) {
    root = join(agentDir, "skills");
    files = await skillFiles(root, "pi", name);
    others.push(
      ...(await projectAgentsDirs(cwd, home)).map(inMode("agents")),
      ...settingsSkillPaths(userSettings, agentDir, home).map(inMode("pi")),
    );
  } else if (!(await projectTrusted(cwd, agentDir, userSettings))) {
    throw new Refusal("untrusted", "Mux cannot confirm that Pi trusts this folder's skills");
  }
  const [file] = files;
  if (file === undefined) throw new Refusal(...NOT_LOADED);
  if (files.length > 1) throw new Refusal(...AMBIGUOUS);
  for (const { path, mode } of others) {
    if ((await skillFiles(path, mode, name)).some((other) => other !== file)) throw new Refusal(...AMBIGUOUS);
  }
  if (!(await isListable(root, file))) {
    throw new Refusal("not_listed", "Pi would load it from a symlink or another file Mux does not list");
  }
  if (await mayBeIgnored(root, dirname(file))) throw new Refusal("ignored", "an ignore file may hide it from Pi");
  return file;
}

async function expandedSkill(name: string, args: string, target: PiSkillTarget, deps: PiSkillDeps): Promise<string> {
  const file = await locateSkill(name, target, deps);
  if ((await lstat(file)).size > MAX_PI_SKILL_BYTES) {
    throw new Refusal("too_large", `its SKILL.md is larger than ${MAX_PI_SKILL_BYTES / 1024} KiB`);
  }
  const content = await readMarkdownHead(file, { maxReadBytes: MAX_PI_SKILL_BYTES, maxFileBytes: MAX_PI_SKILL_BYTES });
  if (content === null) throw new Refusal(...UNREADABLE);
  const meta = skillMeta(content);
  if (!meta.sure || !meta.described || (meta.name || basename(dirname(file))) !== name) {
    throw new Refusal("frontmatter", "its name or description could not be checked");
  }
  const block = `<skill name="${name}" location="${file}">\nReferences are relative to ${dirname(file)}.\n\n${meta.body}\n</skill>`;
  const expanded = args ? `${block}\n\n${args}` : block;
  // The chat and the delivery match read the record back as the command; a skill that breaks that would show its file.
  if (piUserText(expanded, Number.MAX_SAFE_INTEGER) !== (args ? `/skill:${name} ${args}` : `/skill:${name}`)) {
    throw new Refusal("unfoldable", "its text cannot be shown back as the command");
  }
  return expanded;
}

/**
 * Pi trims a skill's arguments before recording it, so send them that way: the record then matches what was sent.
 * Returns `null` to send the message as it is.
 */
export function rewritePiSkillPrompt(text: string, listedCommands: readonly HarnessCommand[]): string | null {
  const match = /^(\/skill:[^ ]+) ([\s\S]*)$/.exec(text.trimEnd());
  if (!match || !listedCommands.some((item) => item.kind === "skill" && `/${item.name}` === match[1])) return null;
  const args = match[2]!.trim();
  const sent = args ? `${match[1]} ${args}` : match[1]!;
  return sent === text ? null : sent;
}

/**
 * The text to hand the companion for `text`: a listed skill's `/skill:<name> args` expanded as Pi would, anything else
 * unchanged. A rejection means nothing may be sent.
 */
export async function expandPiSkill(text: string, target: PiSkillTarget, deps: PiSkillDeps = {}): Promise<string | PromptRejection> {
  // Pi's editor trims what is typed, then ends the name at the first space.
  const typed = text.trimEnd();
  if (!typed.startsWith("/skill:")) return text;
  const space = typed.indexOf(" ");
  const command = typed.slice(1, space === -1 ? undefined : space);
  if (!target.listedCommands?.some((item) => item.kind === "skill" && item.name === command)) return text;
  try {
    return await expandedSkill(command.slice("skill:".length), space === -1 ? "" : typed.slice(space + 1).trim(), target, deps);
  } catch (error) {
    const refusal = error instanceof Refusal ? error : new Refusal(...UNREADABLE);
    log.warn("pi_skill_refused", { adapter: "pi", reason: refusal.code, wrote: false, outcome: "rejected" });
    return {
      type: "rejected",
      message: `Mux could not load this skill the way Pi would (${refusal.message}), so nothing was sent. Run it in the terminal instead.`,
    };
  }
}
