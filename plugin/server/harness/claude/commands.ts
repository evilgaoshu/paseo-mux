import { join } from "node:path";
import {
  discoverMarkdownCommands,
  extractBodyDescription,
  formatCommandText,
  parseMarkdownFrontmatter,
  type BodyDescriptionOptions,
  type FrontmatterOptions,
  type MarkdownCommandRoot,
} from "../kit/markdown-commands.js";
import { classifyWithTable, type SlashClassifyTable } from "../kit/slash-classify.js";
import type { HarnessCommand, SlashCommandEffect } from "../types.js";
import { claudeConfigDir, type ClaudePathContext } from "./paths.js";
import { latestFolderSkills, userInvocableSkills, type ListedSkill } from "./skill-listing.js";

export interface ClaudeCommand {
  name: string;
  description: string;
  argumentHint?: string;
  kind?: "command" | "skill";
  effect?: SlashCommandEffect;
}

const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_FILES = 200;
const MAX_READ_BYTES = 16 * 1024;
const COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const CLAUDE_FRONTMATTER: FrontmatterOptions = {
  fenceMode: "prefix-scan",
  trimLines: true,
  blockScalars: "none",
  strictQuotes: true,
  emptyOverwrites: false,
  readUserInvocable: true,
};

const CLAUDE_BODY_FALLBACK: BodyDescriptionOptions = {
  headings: "strip",
  skipHorizontalRule: true,
  skipCodeFence: false,
};

export const CLAUDE_BUILTIN_COMMANDS: readonly ClaudeCommand[] = [
  { name: "compact", description: "Compact conversation history to free up context", argumentHint: "[focus instructions]", kind: "command", effect: "turn" },
  { name: "plan", description: "Toggle plan mode or design before editing", argumentHint: "[prompt]", kind: "command", effect: "local" },
  { name: "review", description: "Review pull request or local changes", argumentHint: "[PR number or scope]", kind: "command", effect: "turn" },
  { name: "cost", description: "Show token usage and session cost", kind: "command", effect: "panel" },
  { name: "context", description: "Inspect current context window usage", kind: "command", effect: "local" },
  { name: "memory", description: "Inspect or edit CLAUDE.md memory files", kind: "command", effect: "panel" },
  { name: "doctor", description: "Check Claude Code installation and configuration health", kind: "command", effect: "turn" },
  { name: "init", description: "Initialize a CLAUDE.md project guide", kind: "command", effect: "turn" },
  { name: "goal", description: "Keep Claude working until a condition is met", argumentHint: "[condition|clear]", kind: "command", effect: "panel" },
  { name: "pr-comments", description: "Fetch and review GitHub pull request comments", argumentHint: "[PR number]", kind: "command", effect: "turn" },
  { name: "security-review", description: "Run a security review of pending changes", kind: "command", effect: "turn" },
];

// Verified against Claude Code 2.1.345 (PR #417 / test/fixtures/slash-effects/observed.json).
const CLAUDE_SLASH_RULES: SlashClassifyTable = {
  // Interactive panels (and external-editor / state-dependent panels)
  "add-dir": "panel",
  autocompact: "panel",
  changelog: "panel",
  // Subscription-gated: prints an auth notice under API key auth, opens panel under Claude OAuth.
  chrome: "panel",
  config: "panel",
  cost: "panel", // hidden CLI alias for /usage
  diff: "panel",
  // Both bare /effort (slider panel) and /effort <arg> (cache-invalidation confirm panel after a turn) open panels.
  effort: "panel",
  fast: "panel",
  help: "panel",
  hooks: "panel",
  ide: "panel",
  keybindings: "panel", // spawns external editor (vi) that Esc cannot close
  // State-dependent: prints inline when 0 MCP servers are configured, opens MCP panel otherwise.
  mcp: "panel",
  memory: "panel",
  permissions: "panel",
  plugin: "panel",
  plugins: "panel", // hidden CLI alias for /plugin
  rewind: "panel",
  sandbox: "panel",
  settings: "panel", // hidden CLI alias for /config
  skills: "panel",
  stats: "panel", // hidden CLI alias for /usage
  status: "panel",
  tasks: "panel",
  theme: "panel",
  usage: "panel",
  workflows: "panel",
  // Argument-dependent commands
  // `/goal <text>` stays unknown on purpose: it may start a turn (a new goal) or only print a line (`clear`, or hooks
  // turned off), and unlike `local` it may be sent while a turn is running.
  goal: { noArgs: "panel", withArgs: "unknown" },
  btw: { noArgs: "local", withArgs: "panel" },
  export: { noArgs: "panel", withArgs: "local" },
  model: { noArgs: "panel", withArgs: "local" },
  plan: { noArgs: "local", withArgs: "turn" },
  resume: { noArgs: "panel", withArgs: "session" },
  // Local commands
  cd: "local",
  color: "local",
  context: "local",
  copy: "local",
  focus: "local",
  "list-agents": "local",
  "output-style": "local",
  "reload-plugins": "local",
  "reload-skills": "local",
  rename: "local",
  tui: "local",
  // Session resets / switches
  // State-dependent: prints an error on an empty session, branches to a new session when history exists.
  branch: "session",
  clear: "session",
  new: "session", // hidden CLI alias for /clear
  // Built-in turn commands
  compact: "turn",
  doctor: "turn",
  init: "turn",
  "pr-comments": "turn",
  review: "turn",
  "security-review": "turn",
};

/** Classify a Claude Code slash command into its behavioral effect, or `null` for non-slash input. */
export function classifyClaudeSlashInput(
  text: string,
  ctx?: { discoveredCommands?: readonly HarnessCommand[] },
): SlashCommandEffect | null {
  return classifyWithTable(text, {
    table: CLAUDE_SLASH_RULES,
    caseSensitive: false,
    allowSlashInName: false,
    discoveredCommands: ctx?.discoveredCommands,
  });
}

interface ParsedMarkdownMeta {
  name?: string;
  description?: string;
  argumentHint?: string;
}

export function parseMarkdownCommandMeta(content: string): ParsedMarkdownMeta {
  const fm = parseMarkdownFrontmatter(content, CLAUDE_FRONTMATTER);
  const rawDescription = fm.description ?? extractBodyDescription(fm.body, CLAUDE_BODY_FALLBACK);
  const description = rawDescription ? formatCommandText(rawDescription, { maxChars: 160 }) : undefined;
  const argumentHint = fm.argumentHint ? formatCommandText(fm.argumentHint, { maxChars: 120 }) : undefined;
  return {
    ...(fm.name ? { name: fm.name } : {}),
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
  };
}

function claudeCommandRoot(dir: string): MarkdownCommandRoot {
  return {
    dir,
    layout: "recursive-md",
    kind: "command",
    maxDepth: MAX_SCAN_DEPTH,
    limitAccounting: "skill-dir",
    merge: "overwrite-all",
    fallbackDescription: ({ name }) => `Custom Claude Code command (${name})`,
  };
}

function claudeSkillRoot(dir: string): MarkdownCommandRoot {
  return {
    dir,
    layout: "skills",
    kind: "skill",
    limitAccounting: "skill-dir",
    merge: "overwrite-all",
    fallbackDescription: ({ name }) => `Claude Code skill (${name})`,
  };
}

export interface ListClaudeCommandsContext extends ClaudePathContext {
  cwd?: string;
  /** The skills this conversation's own transcript lists, when it has a listing. */
  session?: readonly HarnessCommand[];
  /** The pane is on another host: no local transcript says anything about it. */
  remote?: boolean;
}

/**
 * The listed skills that are not in `found` yet. `found` wins a name clash, and a name the rule table knows is a
 * built-in of the CLI, which would be classified by the table whatever a skill of the same name does.
 */
async function listedSkillCommands(
  skills: readonly ListedSkill[],
  found: readonly HarnessCommand[],
  ctx: ClaudePathContext,
): Promise<ClaudeCommand[]> {
  const taken = new Set(found.map((command) => command.name.toLowerCase()));
  const added: ClaudeCommand[] = [];
  for (const { listedAs, ...skill } of await userInvocableSkills(skills, ctx)) {
    const names = [skill.name, listedAs ?? skill.name].map((name) => name.toLowerCase());
    if (names.some((name) => taken.has(name) || Object.hasOwn(CLAUDE_SLASH_RULES, name))) continue;
    taken.add(names[0]!);
    added.push(skill);
  }
  return added;
}

/**
 * Discover Claude Code slash commands and skills:
 * built-ins + `${CLAUDE_CONFIG_DIR:-~/.claude}/{commands,skills}` + `<cwd>/.claude/{commands,skills}`, then the skills
 * Claude Code lists for this conversation, or else for the latest session of the same folder.
 */
export async function listClaudeCommands(ctx: ListClaudeCommandsContext = {}): Promise<ClaudeCommand[]> {
  const configDir = claudeConfigDir(ctx);
  const roots: MarkdownCommandRoot[] = [
    claudeCommandRoot(join(configDir, "commands")),
    claudeSkillRoot(join(configDir, "skills")),
  ];

  if (ctx.cwd) {
    const projectClaudeDir = join(ctx.cwd, ".claude");
    if (projectClaudeDir !== configDir) {
      roots.push(
        claudeCommandRoot(join(projectClaudeDir, "commands")),
        claudeSkillRoot(join(projectClaudeDir, "skills")),
      );
    }
  }

  const found = await discoverMarkdownCommands({
    builtins: CLAUDE_BUILTIN_COMMANDS,
    roots,
    parallel: false,
    sharedMaxFiles: MAX_SCAN_FILES,
    sortEntries: false,
    skipDotEntries: false,
    caseInsensitiveExtension: true,
    namePattern: COMMAND_NAME_RE,
    invalidFrontmatterName: "drop",
    dedupCase: "insensitive",
    frontmatter: CLAUDE_FRONTMATTER,
    bodyFallback: CLAUDE_BODY_FALLBACK,
    descriptionFormat: { maxChars: 160, scope: "parsed" },
    argumentHintFormat: { maxChars: 120 },
    read: { maxReadBytes: MAX_READ_BYTES },
  });
  const commands = found.flatMap(({ userInvocable, ...command }) => (userInvocable === false ? [] : [command]));
  if (ctx.remote) return commands;
  try {
    const skills = ctx.session ?? (ctx.cwd ? await latestFolderSkills(ctx.cwd, ctx) : undefined);
    // `found`, not `commands`: a skill its own file hides must not come back through the listing.
    return skills ? [...commands, ...(await listedSkillCommands(skills, found, ctx))] : commands;
  } catch {
    return commands;
  }
}
