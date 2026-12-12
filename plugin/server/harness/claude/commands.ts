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

const CLAUDE_FRONTMATTER: FrontmatterOptions = {
  fenceMode: "prefix-scan",
  trimLines: true,
  blockScalars: "none",
  strictQuotes: true,
  emptyOverwrites: false,
};

const CLAUDE_BODY_FALLBACK: BodyDescriptionOptions = {
  headings: "strip",
  skipHorizontalRule: true,
  skipCodeFence: false,
};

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

/**
 * Discover Claude Code slash commands and skills:
 * built-ins + `${CLAUDE_CONFIG_DIR:-~/.claude}/{commands,skills}` + `<cwd>/.claude/{commands,skills}`.
 */
export async function listClaudeCommands(
  ctx: ClaudePathContext & { cwd?: string } = {},
): Promise<ClaudeCommand[]> {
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

  return discoverMarkdownCommands({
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
}
