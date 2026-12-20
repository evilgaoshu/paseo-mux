// Chaining a user's own statusLine command behind the managed quota statusLine script.
//
// The chained form lives entirely in the standard `statusLine.command` field, so removal can restore the user's
// original command byte for byte without a side file or a non-standard settings key:
//
//   '<managed script path>' --chain '<original command>'
//
// Both parts are POSIX single-quoted (`'` inside becomes `'\''`). Anything that does not match this exact shape is
// not ours and is left alone.

export const STATUSLINE_CHAIN_FLAG = "--chain";

const SINGLE_QUOTED = String.raw`'(?:[^']|'\\'')*'`;
const CHAINED_COMMAND_RE = new RegExp(String.raw`^(${SINGLE_QUOTED}|[^\s']+) ${STATUSLINE_CHAIN_FLAG} (${SINGLE_QUOTED})$`);

/**
 * POSIX single-quote one shell word.
 * @param {string} value
 * @returns {string}
 */
export function shellSingleQuote(value) {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * @param {string} word
 * @returns {string}
 */
function unquoteWord(word) {
  if (!word.startsWith("'")) return word;
  return word.slice(1, -1).replaceAll(String.raw`'\''`, "'");
}

/**
 * @param {string} scriptPath
 * @param {string} originalCommand
 * @returns {string}
 */
export function buildChainedStatusLineCommand(scriptPath, originalCommand) {
  return `${shellSingleQuote(scriptPath)} ${STATUSLINE_CHAIN_FLAG} ${shellSingleQuote(originalCommand)}`;
}

/**
 * Parse a chained statusLine command whose script file is named `scriptName`.
 * @param {unknown} command
 * @param {string} scriptName
 * @returns {{ scriptPath: string; originalCommand: string } | null}
 */
export function parseChainedStatusLineCommand(command, scriptName) {
  if (typeof command !== "string") return null;
  const match = CHAINED_COMMAND_RE.exec(command);
  if (!match?.[1] || !match[2]) return null;
  const scriptPath = unquoteWord(match[1]);
  const originalCommand = unquoteWord(match[2]);
  if (scriptPath.split(/[\\/]/).pop() !== scriptName) return null;
  if (!originalCommand.trim()) return null;
  return { scriptPath, originalCommand };
}

/**
 * The statusLine object with the user's original command put back, or null when `statusLine` is not chained.
 * Every other key (and key order) is kept as it is.
 * @param {unknown} statusLine
 * @param {string} scriptName
 * @returns {Record<string, unknown> | null}
 */
export function unchainStatusLine(statusLine, scriptName) {
  if (typeof statusLine !== "object" || statusLine === null || Array.isArray(statusLine)) return null;
  const record = /** @type {Record<string, unknown>} */ (statusLine);
  const parsed = parseChainedStatusLineCommand(record.command, scriptName);
  if (!parsed) return null;
  return { ...record, command: parsed.originalCommand };
}
