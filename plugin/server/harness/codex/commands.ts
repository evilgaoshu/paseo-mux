import { join } from "node:path";
import { discoverMarkdownCommands, type MarkdownCommandRoot } from "../kit/markdown-commands.js";
import { classifyWithTable, type SlashClassifyTable } from "../kit/slash-classify.js";
import type { HarnessCommand, HarnessHostContext, SlashCommandEffect } from "../types.js";
import { codexHome } from "./paths.js";

const MAX_SCAN_DEPTH = 3;
const MAX_FILES_PER_ROOT = 128;
const MAX_READ_BYTES = 16_384;
const SAFE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const CODEX_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "compact", description: "Compact conversation context to free up space", kind: "command", effect: "turn" },
  { name: "review", description: "Review code changes in the current repository", argumentHint: "[instructions]", kind: "command", effect: "turn" },
  { name: "diff", description: "Show git diff of current working tree changes", kind: "command", effect: "panel" },
  { name: "plan", description: "Toggle plan mode or plan an approach before making edits", argumentHint: "[task]", kind: "command", effect: "local" },
  { name: "status", description: "Show session status, active model, and workspace details", kind: "command", effect: "panel" },
  { name: "init", description: "Create an AGENTS.md guide for this repository", kind: "command", effect: "turn" },
  { name: "mention", description: "Attach a file or directory reference to your prompt", argumentHint: "<path>", kind: "command", effect: "panel" },
];

// Verified against codex-cli 0.177.4 (PR #417 / test/fixtures/slash-effects/observed.json).
const CODEX_SLASH_RULES: SlashClassifyTable = {
  // Interactive panels (and state-dependent panels)
  agents: "panel",
  archive: "panel",
  btw: "panel", // alias of /side; opens right-hand sidebar (requires 2 Esc)
  config: "panel",
  delete: "panel",
  diff: "panel",
  experimental: "panel",
  export: "panel",
  fork: "panel",
  hooks: "panel",
  keymap: "panel",
  // State-dependent: kept restrictive as panel.
  mcp: "panel",
  memories: "panel",
  // State-dependent: opens a worktree picker in Git repos instead of resetting directly.
  new: "panel",
  permissions: "panel",
  pets: "panel",
  plugins: "panel",
  presets: "panel",
  rename: "panel",
  side: "panel",
  skills: "panel",
  status: "panel",
  statusline: "panel",
  subagents: "panel", // state-dependent: opens picker when main thread is initialized
  theme: "panel",
  title: "panel",
  tui: "panel",
  usage: "panel",
  warnings: "panel",
  worktree: "panel",
  // Argument-dependent commands
  mention: { noArgs: "panel", withArgs: "turn" },
  model: { noArgs: "panel", withArgs: "local" },
  plan: { noArgs: "local", withArgs: "turn" },
  resume: { noArgs: "panel", withArgs: "session" },
  // Local commands
  approve: "local",
  cd: "local",
  copy: "local",
  fast: "local",
  ps: "local",
  pwd: "local",
  raw: "local",
  stop: "local",
  vim: "local",
  // Session resets / switches
  clear: "session",
  // Built-in turn commands
  compact: "turn",
  init: "turn",
  // Prints an inline notice on an empty session, summarizes via model turn when history exists.
  recap: "turn",
  review: "turn",
};

/** Classify a Codex CLI slash command into its behavioral effect, or `null` for non-slash input. */
export function classifyCodexSlashInput(
  text: string,
  ctx?: { discoveredCommands?: readonly HarnessCommand[] },
): SlashCommandEffect | null {
  return classifyWithTable(text, {
    table: CODEX_SLASH_RULES,
    caseSensitive: false,
    allowSlashInName: false,
    discoveredCommands: ctx?.discoveredCommands,
  });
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
  const roots: MarkdownCommandRoot[] = [
    {
      dir: join(base, "prompts"),
      layout: "recursive-md",
      kind: "command",
      maxDepth: MAX_SCAN_DEPTH,
      maxEntries: MAX_FILES_PER_ROOT,
      limitAccounting: "skill-dir",
      merge: "keep-existing",
      fallbackDescription: ({ name }) => `Run prompt ${name}`,
    },
    {
      dir: join(base, "skills"),
      layout: "skills",
      kind: "skill",
      maxEntries: MAX_FILES_PER_ROOT,
      limitAccounting: "skill-dir",
      merge: "keep-existing",
      fallbackDescription: ({ name }) => `Use skill ${name}`,
    },
  ];

  if (ctx.cwd) {
    // Project-local skills take precedence over user-global entries of the same name (never built-ins).
    roots.push({
      dir: join(ctx.cwd, ".agents", "skills"),
      layout: "skills",
      kind: "skill",
      maxEntries: MAX_FILES_PER_ROOT,
      limitAccounting: "skill-dir",
      merge: "overwrite-non-builtin",
      fallbackDescription: ({ name }) => `Use skill ${name}`,
    });
  }

  return discoverMarkdownCommands({
    builtins: CODEX_BUILTIN_COMMANDS,
    roots,
    parallel: true,
    sortEntries: true,
    skipDotEntries: true,
    caseInsensitiveExtension: true,
    namePattern: SAFE_COMMAND_NAME,
    invalidFrontmatterName: "fallback",
    dedupCase: "insensitive",
    frontmatter: {
      fenceMode: "strict-line",
      trimLines: false,
      blockScalars: "stop-on-blank",
      strictQuotes: false,
      emptyOverwrites: false,
      argumentHintKeys: ["argument-hint", "argumenthint", "argument_hint"],
      argumentHintPrecedence: "last-line",
    },
    bodyFallback: {
      headings: "strip",
      skipHorizontalRule: true,
      skipCodeFence: false,
    },
    descriptionFormat: { maxChars: 200, ellipsis: "…", scope: "parsed" },
    argumentHintFormat: { maxChars: 80, ellipsis: "…" },
    read: { maxReadBytes: MAX_READ_BYTES, maxFileBytes: MAX_READ_BYTES * 8 },
  });
}
