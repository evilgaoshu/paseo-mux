// The skills Claude Code itself reports having, read from the `skill_listing` records it writes into a transcript.
// They cover what a disk scan of the config and project folders cannot see: bundled, account-synced and plugin skills.
// The record is not a documented contract, so anything of another shape is left out, never reported as an error.
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { formatCommandText, parseMarkdownFrontmatter, readMarkdownHead } from "../kit/markdown-commands.js";
import {
  folderMatcher,
  isUuidSessionId,
  listNames,
  newestFiles,
  parseObject,
  readFileEdges,
  ScanBudget,
  type ScanLimits,
} from "../kit/past-session-scan.js";
import type { HarnessCommand } from "../types.js";
import { claudeConfigDir, claudeProjectsDir, encodeClaudeCwd, type ClaudePathContext } from "./paths.js";

/** A listed skill under the name Claude Code's `/` menu shows for it. */
export interface ListedSkill extends HarnessCommand {
  /** The listing's own key when the menu shows another name (`ship-local (ship)`). Claude Code runs both. */
  listedAs?: string;
}

const MAX_SKILLS = 500;
const MAX_LISTING_CHARS = 512 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** `- name: text` or `- name (menu name): text`, one per skill. */
const ITEM_RE = /^- (\S+?)(?: \(([^()\s]+)\))?(?:: (.*))?$/;
/** Claude Code joins a description and its "when to use" text, which is written for the model, with ` - `. */
const MODEL_NOTE_RE = /(?<=[.!?])\s+-\s+.*$|\s+-\s+Never call it yourself\b.*$/;

/** Bundled skills Claude Code lists but refuses from the user ("can only be invoked by Claude"). */
const BUNDLED_MODEL_ONLY = new Set(["keybindings-help"]);

function cleanDescription(text: string): string {
  const plain = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(MODEL_NOTE_RE, "");
  return formatCommandText(plain, { maxChars: 160, collapseWhitespace: true });
}

/** One `skill_listing` attachment: `full` replaces what was known, otherwise it only adds. Null for any other shape. */
function readListing(attachment: Record<string, unknown>): { full: boolean; skills: ListedSkill[] } | null {
  const { isInitial, names, content } = attachment;
  if (typeof isInitial !== "boolean" || !Array.isArray(names) || names.length > MAX_SKILLS) return null;
  if (typeof content !== "string" || content.length > MAX_LISTING_CHARS) return null;
  const known = new Set(names.filter((name): name is string => typeof name === "string" && NAME_RE.test(name)));
  const items = new Map<string, { menuName?: string; text: string }>();
  for (const line of content.split("\n")) {
    const [, name, menuName, text = ""] = ITEM_RE.exec(line) ?? [];
    if (name && known.has(name) && !items.has(name)) items.set(name, { menuName, text });
  }
  // Names without a single item line: the text has another format now.
  if (items.size === 0) return null;
  const skills = [...known].map((key): ListedSkill => {
    const item = items.get(key);
    const name = item?.menuName && NAME_RE.test(item.menuName) ? item.menuName : key;
    return {
      name,
      description: cleanDescription(item?.text ?? "") || `Claude Code skill (${name})`,
      kind: "skill",
      effect: "turn",
      ...(name !== key ? { listedAs: key } : {}),
    };
  });
  return { full: isInitial, skills };
}

/**
 * The skills known after transcript record `row`; `known` itself when the record says nothing usable. A partial listing
 * (`isInitial: false`, the skills that appeared mid-session) never stands in for a full one.
 */
export function foldSkillListing(
  known: readonly ListedSkill[] | undefined,
  row: Record<string, unknown>,
): readonly ListedSkill[] | undefined {
  const attachment = row.attachment as Record<string, unknown> | null | undefined;
  if (row.type !== "attachment" || row.isSidechain === true || attachment?.type !== "skill_listing") return known;
  const listing = readListing(attachment);
  if (!listing) return known;
  if (listing.full) return listing.skills;
  if (!known) return undefined;
  return [...new Map([...known, ...listing.skills].map((skill) => [skill.listedAs ?? skill.name, skill])).values()];
}

/**
 * For each command row, every name that runs its command, the recorded one first. Claude Code records a skill under its
 * listing key, whichever name it was typed as (`dir-name (front-name)`). A menu name that is also a listed skill's key
 * runs that skill instead, so it is not an alias.
 */
export function commandRowNames(
  rows: Readonly<Record<string, string>>,
  skills: readonly ListedSkill[] | undefined,
): Record<string, string[]> {
  const keys = new Set(skills?.map((skill) => skill.listedAs ?? skill.name));
  return Object.fromEntries(
    Object.entries(rows).map(([id, key]) => {
      const aliases = skills?.filter((skill) => skill.listedAs === key && !keys.has(skill.name)) ?? [];
      return [id, [key, ...aliases.map((skill) => skill.name)]];
    }),
  );
}

/** Bounds for reading other sessions of a folder while a chat is opening. */
export const FALLBACK_LIMITS: ScanLimits = { files: 8, bytes: 8 * 1024 * 1024, ms: 500, entries: 5000 };
const HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 256 * 1024;

/**
 * The listing of the most recently written local session of `cwd` that has one. Only that folder's project directory is
 * read, and only records made in that folder count (`/a/b-c` and `/a/b/c` share one directory).
 */
export async function latestFolderSkills(
  cwd: string,
  ctx: ClaudePathContext,
  limits: ScanLimits = FALLBACK_LIMITS,
): Promise<readonly ListedSkill[] | undefined> {
  const budget = new ScanBudget(limits, ctx.signal);
  const inFolder = await folderMatcher(cwd);
  const folders = new Set([cwd, await realpath(cwd).catch(() => cwd)].map(encodeClaudeCwd));
  const candidates: { path: string; data: null }[] = [];
  for (const folder of folders) {
    const dir = join(claudeProjectsDir(ctx), folder);
    for (const name of await listNames(dir)) {
      // Sub-agent transcripts are not named by a UUID.
      if (name.endsWith(".jsonl") && isUuidSessionId(name.slice(0, -".jsonl".length))) {
        candidates.push({ path: join(dir, name), data: null });
      }
    }
  }
  for (const { path } of await newestFiles(candidates, budget)) {
    const edges = await readFileEdges(path, budget, HEAD_BYTES, TAIL_BYTES);
    let skills: readonly ListedSkill[] | undefined;
    for (const line of edges ? [...edges.head, ...edges.tail] : []) {
      if (!line.includes('"skill_listing"')) continue;
      const row = parseObject(line);
      if (row && inFolder(row.cwd)) skills = foldSkillListing(skills, row);
    }
    if (skills || budget.exhausted) return skills;
  }
  return undefined;
}

const MAX_PLUGIN_INDEX_BYTES = 1024 * 1024;
const MAX_PLUGIN_SKILL_READS = 200;
const MAX_INSTALLS_PER_PLUGIN = 4;

/** Install folders by plugin name, from Claude Code's `plugins/installed_plugins.json`. */
async function pluginInstalls(ctx: ClaudePathContext): Promise<Map<string, string[]>> {
  const installs = new Map<string, string[]>();
  const path = join(claudeConfigDir(ctx), "plugins", "installed_plugins.json");
  const text = await readMarkdownHead(path, { maxFileBytes: MAX_PLUGIN_INDEX_BYTES, maxReadBytes: MAX_PLUGIN_INDEX_BYTES });
  const plugins = text ? parseObject(text)?.plugins : undefined;
  if (!plugins || typeof plugins !== "object") return installs;
  for (const [id, entries] of Object.entries(plugins)) {
    const name = id.split("@", 1)[0]!;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const installPath = (entry as { installPath?: unknown } | null)?.installPath;
      if (typeof installPath !== "string" || !isAbsolute(installPath)) continue;
      const known = installs.get(name) ?? [];
      if (known.length < MAX_INSTALLS_PER_PLUGIN) installs.set(name, [...known, installPath]);
    }
  }
  return installs;
}

/**
 * `skills` without those a user cannot run. The listing is what the model may call, so it also holds skills marked
 * `user-invocable: false`; for installed plugins that mark is read from their files.
 */
export async function userInvocableSkills(
  skills: readonly ListedSkill[],
  ctx: ClaudePathContext,
): Promise<ListedSkill[]> {
  const installs = await pluginInstalls(ctx);
  let reads = 0;
  const hidden = async (key: string): Promise<boolean> => {
    if (BUNDLED_MODEL_ONLY.has(key)) return true;
    const [plugin, ...rest] = key.split(":");
    if (rest.length === 0 || rest.some((part) => part === "" || part === "." || part === "..")) return false;
    for (const root of installs.get(plugin!) ?? []) {
      for (const file of [join(root, "skills", rest.join(":"), "SKILL.md"), `${join(root, "commands", ...rest)}.md`]) {
        if (reads++ >= MAX_PLUGIN_SKILL_READS) return false;
        const content = await readMarkdownHead(file);
        if (content === null) continue;
        const meta = parseMarkdownFrontmatter(content, { fenceMode: "prefix-scan", trimLines: true, readUserInvocable: true });
        if (meta.userInvocable === false) return true;
      }
    }
    return false;
  };
  const shown: ListedSkill[] = [];
  for (const skill of skills) {
    if (!(await hidden(skill.listedAs ?? skill.name))) shown.push(skill);
  }
  return shown;
}
