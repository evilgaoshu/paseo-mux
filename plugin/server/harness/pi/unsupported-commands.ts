import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { checkLexicalPromptHazard, formatLexicalRejection } from "../prompt-guards.js";
import type { HarnessCommand, PromptRejection } from "../types.js";
import { isPiBuiltinCommand, refuseUnknownPiCommand } from "./commands.js";
import { piAgentDir } from "./session-path.js";

/** `/name args` as Pi splits it, after its editor trimmed the text. */
function commandName(text: string): string | null {
  return /^\/(\S+)(?:\s|$)/.exec(text.trim())?.[1] ?? null;
}

/** Pi also loads files the menu leaves out: behind a symlink, or with a name like `评审.md`. */
async function hasTemplateFile(name: string, cwd: string | null | undefined): Promise<boolean> {
  const dirs = [join(piAgentDir({ cwd: cwd ?? process.cwd() }), "prompts"), ...(cwd ? [join(cwd, ".pi", "prompts")] : [])];
  for (const dir of dirs) {
    // Not `stat` alone: on a case-insensitive disk `/Review` would find `review.md`, which Pi does not run.
    if (!(await readdir(dir).catch((): string[] => [])).includes(`${name}.md`)) continue;
    if (await stat(join(dir, `${name}.md`)).then((info) => info.isFile(), () => false)) return true;
  }
  return false;
}

/**
 * For text handed to the input companion, which makes Pi take it literally: a prompt template would reach the
 * model as the words `/name args` and look sent (#693). Returns the refusal, `null` for anything else.
 */
export async function refusePiPromptTemplate(
  text: string,
  listedCommands: readonly HarnessCommand[] | undefined,
  cwd?: string | null,
): Promise<PromptRejection | null> {
  const name = commandName(text);
  if (name === null || isPiBuiltinCommand(name)) return null;
  const listed = listedCommands?.some((item) => item.kind === "command" && item.name === name);
  if (!listed && !(await hasTemplateFile(name, cwd))) return null;
  return {
    type: "rejected",
    message: `Mux cannot run the Pi prompt template /${name}, so nothing was sent. Run it in the terminal instead.`,
  };
}

/** Typed text that Enter would not send: after a `\` it starts a new line, and after `@word` it picks a file from the menu. */
export function refuseUnsentText(text: string): PromptRejection | null {
  const hazard = checkLexicalPromptHazard("pi", text);
  if (hazard) return { type: "rejected", message: formatLexicalRejection("Pi", hazard) };
  if (!text.trimEnd().endsWith("\\")) return null;
  return { type: "rejected", message: 'Prompt ends with "\\", which makes Enter start a new line in Pi instead of sending; rephrase or send it directly in the terminal.' };
}

/** Text Pi's editor would not take as a message, which includes `!` (runs a shell) and an unknown `/word` (can run another command). */
export function refuseTypedText(text: string, listedCommands: readonly HarnessCommand[] | undefined): PromptRejection | null {
  return refuseUnsentText(text) ?? refuseUnknownPiCommand(text, listedCommands);
}

/** Pi runs only the bare word; `/reload now` is a message. */
export function isPiReload(text: string): boolean {
  return text.trim() === "/reload";
}

/** `/reload` starts a new input companion, and a chat never moves to another one: it turns read-only (#693). */
export const PI_RELOAD_REFUSAL: PromptRejection = {
  type: "rejected",
  message:
    "/reload restarts the Pi input companion, which would make this chat read-only, so nothing was sent. " +
    "Run it in the terminal, then use Open current chat.",
};
