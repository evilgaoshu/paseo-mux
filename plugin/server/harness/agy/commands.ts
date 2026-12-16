import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  discoverMarkdownCommands,
  parseMarkdownFrontmatter as parseKitFrontmatter,
  type FrontmatterOptions,
  type MarkdownCommandRoot,
} from "../kit/markdown-commands.js";
import { classifyWithTable, type SlashClassifyTable } from "../kit/slash-classify.js";
import type { HarnessCommand, HarnessHostContext, SlashCommandEffect } from "../types.js";
import { agyDataDir } from "./paths.js";

const MAX_DIR_ENTRIES = 200;
const MAX_FRONTMATTER_BYTES = 16_384;
const MAX_DESCRIPTION_CHARS = 180;
const SAFE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const AGY_FRONTMATTER: FrontmatterOptions = {
  fenceMode: "line-trimmed",
  trimLines: false,
  blockScalars: "allow-blank",
  strictQuotes: true,
  emptyOverwrites: true,
  argumentHintKeys: ["argument-hint", "argumenthint"],
  argumentHintPrecedence: "key-priority",
  readDisableSlashCommand: true,
};

/** Safe built-in Antigravity CLI slash commands advertised to Paseo's composer autocomplete. */
export const AGY_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "plan", description: "Create a step-by-step plan before execution", kind: "command", effect: "turn" },
  { name: "compact", description: "Compact or summarize conversation context", kind: "command", effect: "turn" },
  { name: "swarm", description: "Launch or coordinate a multi-agent swarm", kind: "skill", effect: "turn" },
  { name: "goal", description: "Run a thorough long-running goal until completion", kind: "command", effect: "turn" },
  { name: "grill-me", description: "Align on a plan via interactive design questions", kind: "command", effect: "turn" },
  { name: "boost", description: "Boost reasoning effort for the current task", kind: "command", effect: "turn" },
  { name: "learn", description: "Persist a correction or setup behavior for future tasks", kind: "command", effect: "turn" },
  { name: "schedule", description: "Schedule a one-shot timer or recurring task", kind: "command", effect: "turn" },
  { name: "browser", description: "Interact with or inspect pages in the browser", kind: "command", effect: "turn" },
  { name: "teamwork", description: "Collaborate across specialized agents on a task", kind: "command", effect: "turn" },
];

// Verified against agy 1.5.31 (PR #417 / test/fixtures/slash-effects/observed.json).
const AGY_SLASH_RULES: SlashClassifyTable = {
  // Interactive panels (and external-editor / prefix-trap panels)
  agents: "panel",
  artifact: "panel",
  changelog: "panel",
  config: "panel",
  context: "panel",
  credits: "panel",
  diff: "panel",
  help: "panel",
  hooks: "panel",
  keybindings: "panel", // spawns external editor (vi) that Esc cannot close
  mcp: "panel",
  permissions: "panel",
  plugin: "panel",
  projects: "panel",
  quota: "panel", // alias of /usage
  rewind: "panel",
  settings: "panel", // alias of /config
  skills: "panel",
  // Removed from agy 1.5.31 popup, but prefix-matches `/statusline`! Pressing Enter autocompletes to
  // `/statusline` which toggles a persistent host setting, so keep refused as `panel` (not in AGY_BUILTIN_COMMANDS).
  status: "panel",
  switch: "panel", // alias of /resume
  tasks: "panel",
  theme: "panel",
  undo: "panel", // alias of /rewind
  usage: "panel",
  // Argument-dependent commands
  btw: { noArgs: "local", withArgs: "panel" },
  effort: { noArgs: "panel", withArgs: "local" },
  model: { noArgs: "panel", withArgs: "local" },
  resume: { noArgs: "panel", withArgs: "session" },
  // Local commands
  "add-dir": "local",
  copy: "local",
  open: "local",
  rename: "local",
  // Session resets / switches
  // State-dependent: prints error on an empty conversation, branches to a new session when active.
  branch: "session", // alias of /fork
  clear: "session",
  fork: "session",
  new: "session", // alias of /clear
  // Built-in turn commands
  plan: "turn",
  compact: "turn",
  // State-dependent: `/swarm board` prints inline without an active swarm, opens the board panel when one exists.
  swarm: (args) => (args.split(/\s+/, 1)[0]?.toLowerCase() === "board" ? "panel" : "turn"),
  goal: "turn",
  "grill-me": "turn",
  boost: "turn",
  learn: "turn",
  schedule: "turn",
  browser: "turn",
  teamwork: "turn",
};

/** Classify an Antigravity CLI slash command into its behavioral effect, or `null` for non-slash input. */
export function classifyAgySlashInput(
  text: string,
  ctx?: { discoveredCommands?: readonly HarnessCommand[] },
): SlashCommandEffect | null {
  return classifyWithTable(text, {
    table: AGY_SLASH_RULES,
    caseSensitive: false,
    allowSlashInName: false,
    discoveredCommands: ctx?.discoveredCommands,
  });
}

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  argumentHint?: string;
  disableSlashCommand?: boolean;
  bodyStartIndex: number;
}

/**
 * Minimal, dependency-free YAML frontmatter parser for `SKILL.md` and `.agent/workflows/*.md`.
 * Supports single-line scalar values and folded/literal block scalars (`>`, `>-`, `|`, `|-`).
 */
export function parseMarkdownFrontmatter(raw: string): ParsedFrontmatter {
  const parsed = parseKitFrontmatter(raw, AGY_FRONTMATTER);
  if (parsed.bodyStartLine === 0) {
    return { bodyStartIndex: 0 };
  }
  return {
    name: parsed.name,
    description: parsed.description,
    argumentHint: parsed.argumentHint,
    disableSlashCommand: parsed.disableSlashCommand,
    bodyStartIndex: parsed.bodyStartLine,
  };
}

function agySkillRoot(dir: string): MarkdownCommandRoot {
  return {
    dir,
    layout: "skills",
    kind: "skill",
    maxEntries: MAX_DIR_ENTRIES,
    limitAccounting: "raw-entries",
    merge: "keep-existing",
    fallbackDescription: ({ name }) => `Antigravity skill: ${name}`,
  };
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

  const roots: MarkdownCommandRoot[] = [];
  if (safeWorkspace) {
    roots.push(
      {
        dir: join(safeWorkspace, ".agent", "workflows"),
        layout: "flat-md",
        kind: "command",
        maxEntries: MAX_DIR_ENTRIES,
        limitAccounting: "raw-entries",
        merge: "keep-existing",
        fallbackDescription: ({ name }) => `Antigravity workflow: ${name}`,
      },
      agySkillRoot(join(safeWorkspace, ".agents", "skills")),
      agySkillRoot(join(safeWorkspace, ".agent", "skills")),
    );
  }
  roots.push(
    agySkillRoot(join(home, ".gemini", "config", "skills")),
    agySkillRoot(join(dataDir, "skills")),
    agySkillRoot(join(dataDir, "builtin", "skills")),
  );

  return discoverMarkdownCommands({
    builtins: AGY_BUILTIN_COMMANDS,
    roots,
    parallel: true,
    sortEntries: false,
    skipDotEntries: false,
    caseInsensitiveExtension: false,
    namePattern: SAFE_COMMAND_NAME,
    invalidFrontmatterName: "drop",
    dedupCase: "insensitive",
    frontmatter: AGY_FRONTMATTER,
    bodyFallback: {
      headings: "skip",
      skipHorizontalRule: true,
      skipCodeFence: false,
    },
    descriptionFormat: {
      maxChars: MAX_DESCRIPTION_CHARS,
      ellipsis: "…",
      collapseWhitespace: true,
      trimBeforeEllipsis: true,
      scope: "all",
    },
    read: { maxReadBytes: MAX_FRONTMATTER_BYTES },
  });
}
