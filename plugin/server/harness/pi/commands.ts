import { homedir } from "node:os";
import { join } from "node:path";
import { discoverMarkdownCommands, type MarkdownCommandRoot } from "../kit/markdown-commands.js";
import { classifyWithTable, type SlashClassifyTable } from "../kit/slash-classify.js";
import type { HarnessCommand, HarnessHostContext, SlashCommandEffect } from "../types.js";
import { piAgentDir } from "./session-path.js";

const MAX_SCAN_DEPTH = 3;
const MAX_FILES_PER_ROOT = 128;
const MAX_READ_BYTES = 16 * 1024;
const VALID_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Safe built-in Pi slash commands (excludes session-resetting commands like `/new` or `/quit`). */
export const PI_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "compact", description: "Compact conversation context to free up the context window", argumentHint: "[instructions]", kind: "command", effect: "turn" },
  { name: "tree", description: "Navigate conversation branches in the session tree", kind: "command", effect: "panel" },
  { name: "reload", description: "Reload Pi extensions, skills, and prompt templates", kind: "command", effect: "local" },
  { name: "settings", description: "View or update Pi settings", kind: "command", effect: "panel" },
  { name: "scoped-models", description: "Manage models available for quick cycling", kind: "command", effect: "panel" },
];

const PI_SLASH_RULES: SlashClassifyTable = {
  // Interactive panels
  tree: "panel",
  settings: "panel",
  "scoped-models": "panel",
  config: "panel",
  mcp: "panel",
  agents: "panel",
  permissions: "panel",
  usage: "panel",
  login: "panel",
  logout: "panel",
  fork: "panel",
  share: "panel",
  session: "panel",
  help: "panel",
  model: { noArgs: "panel", withArgs: "local" },
  resume: { noArgs: "panel", withArgs: "session" },
  // Local commands
  reload: "local",
  name: "local",
  export: "local",
  copy: "local",
  hotkeys: "local",
  // Session resets / switches
  new: "session",
  clear: "session",
  // Built-in turn commands
  compact: "turn",
};

/** Classify a Pi slash command into its behavioral effect, or `null` for non-slash input. */
export function classifyPiSlashInput(
  text: string,
  ctx?: { discoveredCommands?: readonly HarnessCommand[] },
): SlashCommandEffect | null {
  return classifyWithTable(text, {
    table: PI_SLASH_RULES,
    caseSensitive: true,
    allowSlashInName: true,
    discoveredCommands: ctx?.discoveredCommands,
  });
}

function piPromptRoot(dir: string): MarkdownCommandRoot {
  return {
    dir,
    layout: "recursive-md",
    kind: "command",
    maxDepth: MAX_SCAN_DEPTH,
    maxEntries: MAX_FILES_PER_ROOT,
    limitAccounting: "matched-file",
    merge: "overwrite-all",
    fallbackDescription: ({ fileName }) => `Pi prompt template (${fileName})`,
  };
}

function piSkillRoot(dir: string): MarkdownCommandRoot {
  return {
    dir,
    layout: "skills",
    kind: "skill",
    maxEntries: MAX_FILES_PER_ROOT,
    limitAccounting: "matched-file",
    merge: "overwrite-all",
    fallbackDescription: ({ entryName }) => `Pi skill (${entryName})`,
  };
}

export async function listPiCommands(ctx: {
  cwd: string;
  host?: HarnessHostContext;
}): Promise<readonly HarnessCommand[]> {
  const home = ctx.host?.home ?? homedir();
  const env = ctx.host?.env ?? process.env;
  const agentDir = piAgentDir({ cwd: ctx.cwd, env, home });

  const roots: MarkdownCommandRoot[] = [
    piPromptRoot(join(agentDir, "prompts")),
    piSkillRoot(join(agentDir, "skills")),
  ];
  if (ctx.cwd) {
    roots.push(
      piPromptRoot(join(ctx.cwd, ".pi", "prompts")),
      piSkillRoot(join(ctx.cwd, ".pi", "skills")),
    );
  }

  return discoverMarkdownCommands({
    builtins: PI_BUILTIN_COMMANDS,
    roots,
    parallel: false,
    sortEntries: false,
    skipDotEntries: false,
    caseInsensitiveExtension: false,
    namePattern: VALID_COMMAND_NAME,
    invalidFrontmatterName: "drop",
    dedupCase: "sensitive",
    frontmatter: {
      fenceMode: "strict-line",
      trimLines: false,
      blockScalars: "none",
      strictQuotes: false,
      emptyOverwrites: false,
    },
    bodyFallback: {
      headings: "skip",
      skipHorizontalRule: false,
      skipCodeFence: true,
    },
    descriptionFormat: { maxChars: 200, scope: "body-only" },
    read: { maxReadBytes: MAX_READ_BYTES },
  });
}
