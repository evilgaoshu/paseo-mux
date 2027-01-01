import type { HarnessCommand, PromptRejection } from "../types.js";
import { isPiBuiltinCommand } from "./commands.js";

/** `/name args` as Pi splits it, after its editor trimmed the text. */
function commandName(text: string): string | null {
  return /^\/(\S+)(?:\s|$)/.exec(text.trim())?.[1] ?? null;
}

/**
 * For text handed to the input companion, which makes Pi take it literally: a listed prompt template would reach the
 * model as the words `/name args` and look sent (#693). Returns the refusal, `null` for anything else.
 */
export function refusePiPromptTemplate(
  text: string,
  listedCommands: readonly HarnessCommand[] | undefined,
): PromptRejection | null {
  const name = commandName(text);
  if (name === null || isPiBuiltinCommand(name)) return null;
  if (!listedCommands?.some((item) => item.kind === "command" && item.name === name)) return null;
  return {
    type: "rejected",
    message: `Mux cannot run the Pi prompt template /${name}, so nothing was sent. Run it in the terminal instead.`,
  };
}

export function isPiReload(text: string): boolean {
  return commandName(text) === "reload";
}

/** `/reload` starts a new input companion, and a chat never moves to another one: it turns read-only (#693). */
export const PI_RELOAD_REFUSAL: PromptRejection = {
  type: "rejected",
  message:
    "/reload restarts the Pi input companion, which would make this chat read-only, so nothing was sent. " +
    "Run it in the terminal, then use Open current chat.",
};
