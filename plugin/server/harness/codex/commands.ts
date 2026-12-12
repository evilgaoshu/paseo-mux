import { join } from "node:path";
import { discoverMarkdownCommands, type MarkdownCommandRoot } from "../kit/markdown-commands.js";
import type { HarnessCommand, HarnessHostContext } from "../types.js";
import { codexHome } from "./paths.js";

const MAX_SCAN_DEPTH = 3;
const MAX_FILES_PER_ROOT = 128;
const MAX_READ_BYTES = 16_384;
const SAFE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export const CODEX_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "compact", description: "Compact conversation context to free up space", kind: "command" },
  { name: "review", description: "Review code changes in the current repository", argumentHint: "[instructions]", kind: "command" },
  { name: "diff", description: "Show git diff of current working tree changes", kind: "command" },
  { name: "plan", description: "Plan an approach before making edits", argumentHint: "[task]", kind: "command" },
  { name: "status", description: "Show session status, active model, and workspace details", kind: "command" },
  { name: "init", description: "Create an AGENTS.md guide for this repository", kind: "command" },
  { name: "mention", description: "Attach a file or directory reference to your prompt", argumentHint: "<path>", kind: "command" },
];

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
