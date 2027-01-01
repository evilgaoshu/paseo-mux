import { homedir } from "node:os";
import { join } from "node:path";
import { discoverMarkdownCommands, type MarkdownCommandRoot } from "../kit/markdown-commands.js";
import { classifyWithTable, type SlashClassifyTable } from "../kit/slash-classify.js";
import type { HarnessCommand, HarnessHostContext, PromptRejection, SlashCommandEffect } from "../types.js";
import { piCompanionInstalled } from "./companion-install.js";
import { piAgentDir } from "./session-path.js";

const MAX_FILES_PER_ROOT = 128;
const MAX_READ_BYTES = 16 * 1024;
const VALID_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** Safe built-in Pi slash commands (excludes session-resetting commands like `/new` or `/quit`). */
export const PI_BUILTIN_COMMANDS: readonly HarnessCommand[] = [
  { name: "compact", description: "Compact conversation context to free up the context window", argumentHint: "[instructions]", kind: "command", effect: "local" },
  { name: "tree", description: "Navigate conversation branches in the session tree", kind: "command", effect: "panel" },
  { name: "reload", description: "Reload Pi extensions, skills, and prompt templates", kind: "command", effect: "local" },
  { name: "settings", description: "View or update Pi settings", kind: "command", effect: "panel" },
  { name: "scoped-models", description: "Manage models available for quick cycling", kind: "command", effect: "panel" },
];

// Verified against Pi 1.10.0 (PR #417 / test/fixtures/slash-effects/observed.json).
const PI_SLASH_RULES: SlashClassifyTable = {
  // Interactive panels (and state-dependent panels)
  // State-dependent: prints inline on an empty session, opens Fork picker once messages exist.
  fork: "panel",
  login: "panel",
  logout: "panel",
  mcp: "panel",
  "scoped-models": "panel",
  settings: "panel",
  share: "panel",
  tree: "panel",
  trust: "panel",
  // Argument-dependent commands
  import: { noArgs: "local", withArgs: "session" },
  model: { noArgs: "panel", withArgs: "local" },
  // In Pi 1.10.0 `/resume` takes no arguments; `/resume <arg>` is sent verbatim to the model as a prompt.
  resume: { noArgs: "panel", withArgs: "turn" },
  thinking: { noArgs: "panel", withArgs: "local" },
  // Local commands
  changelog: "local",
  // Typed into Pi: the input companion would hand it to the model as text. Pi reports `working` while it compacts.
  compact: "local",
  copy: "local",
  export: "local",
  hotkeys: "local",
  llama: "local",
  name: "local",
  reload: "local",
  session: "local",
  // Session resets / switches
  // State-dependent: prints an error on an empty unsaved session, clones to a new session file when active.
  clone: "session",
  new: "session",
};

/** A command of Pi itself, which wins over a prompt template with the same name. */
export function isPiBuiltinCommand(name: string): boolean {
  return Object.hasOwn(PI_SLASH_RULES, name);
}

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

/** One `/word`: no arguments and no second `/`, so the slash menu Pi opens for it lists command names. */
const PI_BARE_COMMAND_RE = /^\/[^\s/]*$/;

/**
 * For input typed into Pi's editor (no input companion): Pi's autocomplete takes the Enter and runs the highlighted
 * row, so a `/word` that is neither a built-in above nor in `listedCommands` can run another command (`/ne` runs
 * `/new`, `/` runs `/settings`). Returns the refusal for such text, `null` for anything else.
 */
export function refuseUnknownPiCommand(
  text: string,
  listedCommands: readonly HarnessCommand[] | undefined,
): PromptRejection | null {
  const typed = text.trim();
  if (!PI_BARE_COMMAND_RE.test(typed)) return null;
  const effect = classifyPiSlashInput(typed, { discoveredCommands: listedCommands });
  if (effect !== null && effect !== "unknown") return null;
  const label = typed.length > 48 ? `${typed.slice(0, 47)}…` : typed;
  return {
    type: "rejected",
    message:
      `Mux does not know ${label} as a Pi command, so nothing was sent: without the Pi input companion, ` +
      "Pi's autocomplete could run a different command. Run it in the terminal instead.",
  };
}

/** Pi loads the `.md` files directly in the folder and names each after its file, whatever its frontmatter says. */
function piPromptRoot(dir: string): MarkdownCommandRoot {
  return {
    dir,
    layout: "flat-md",
    kind: "command",
    ignoreFrontmatterName: true,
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
    // Pi runs a skill only as `/skill:<name>`; a plain `/<name>` is ordinary text to it.
    namePrefix: "skill:",
    maxEntries: MAX_FILES_PER_ROOT,
    limitAccounting: "matched-file",
    merge: "overwrite-all",
    fallbackDescription: ({ entryName }) => `Pi skill (${entryName})`,
  };
}

export async function listPiCommands(ctx: {
  cwd: string;
  host?: HarnessHostContext;
  remote?: boolean;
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

  // Mux refuses `/reload` where it starts a companion, so the menu does not offer it there.
  const noReload = !ctx.remote && (await piCompanionInstalled(env, home));
  return discoverMarkdownCommands({
    builtins: noReload ? PI_BUILTIN_COMMANDS.filter((item) => item.name !== "reload") : PI_BUILTIN_COMMANDS,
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
