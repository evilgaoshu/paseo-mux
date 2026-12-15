import type { HarnessCommand, SlashCommandEffect } from "../types.js";

export interface ParsedSlashInput {
  readonly name: string;
  readonly args: string;
}

export type SlashCommandRule =
  | SlashCommandEffect
  | { readonly noArgs: SlashCommandEffect; readonly withArgs: SlashCommandEffect }
  | ((args: string) => SlashCommandEffect);

export type SlashClassifyTable = Readonly<Record<string, SlashCommandRule>>;

export interface SlashClassifyOptions {
  readonly table: SlashClassifyTable;
  readonly caseSensitive?: boolean;
  readonly allowSlashInName?: boolean;
  readonly discoveredCommands?: readonly HarnessCommand[];
}

const SLASH_NAME_NO_INNER_SLASH_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SLASH_NAME_WITH_INNER_SLASH_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const UNIX_PATH_FIRST_SEGMENTS = new Set([
  "Users",
  "Volumes",
  "Applications",
  "Library",
  "System",
  "home",
  "tmp",
  "var",
  "etc",
  "usr",
  "opt",
  "bin",
  "sbin",
  "lib",
  "dev",
  "proc",
  "sys",
  "run",
  "mnt",
  "media",
  "private",
  "root",
  "srv",
  "boot",
]);
const FILE_EXTENSION_RE = /\.[A-Za-z0-9]{1,8}$/;

function splitRawSlashToken(text: string): ParsedSlashInput | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const wsMatch = /\s/.exec(trimmed);
  const name = wsMatch ? trimmed.slice(1, wsMatch.index) : trimmed.slice(1);
  if (!name) return null;
  const args = wsMatch ? trimmed.slice(wsMatch.index).trim() : "";
  return { name, args };
}

function looksLikeUnixPathToken(token: string): boolean {
  if (token.includes("//") || token.endsWith("/")) return true;
  const segments = token.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return true;
  if (UNIX_PATH_FIRST_SEGMENTS.has(segments[0]!)) return true;
  const lastSegment = segments[segments.length - 1]!;
  if (FILE_EXTENSION_RE.test(lastSegment)) return true;
  return false;
}

/**
 * Parse a leading `/command [args]` prompt. Returns `null` for plain text, bare `/`,
 * invalid command tokens, and Unix file paths such as `/Users/foo/bar` or `/tmp/file.txt`.
 */
export function parseSlashInput(
  text: string,
  options?: { allowSlashInName?: boolean },
): ParsedSlashInput | null {
  const raw = splitRawSlashToken(text);
  if (!raw) return null;

  if (!options?.allowSlashInName) {
    return SLASH_NAME_NO_INNER_SLASH_RE.test(raw.name) ? raw : null;
  }

  if (!SLASH_NAME_WITH_INNER_SLASH_RE.test(raw.name)) return null;
  if (raw.name.includes("/") && looksLikeUnixPathToken(raw.name)) return null;
  return raw;
}

function findDiscoveredCommand(
  name: string,
  discoveredCommands: readonly HarnessCommand[] | undefined,
  caseSensitive: boolean,
): HarnessCommand | undefined {
  if (!discoveredCommands || discoveredCommands.length === 0) return undefined;
  if (caseSensitive) {
    return discoveredCommands.find((cmd) => cmd.name === name);
  }
  const needle = name.toLowerCase();
  return discoveredCommands.find((cmd) => cmd.name.toLowerCase() === needle);
}

/**
 * Classify a slash command against a harness-declared rule table and optional discovered
 * commands list. Static rules take precedence over discovered entries so argument-aware
 * built-in rules are never shadowed by command-list metadata.
 */
export function classifyWithTable(
  text: string,
  options: SlashClassifyOptions,
): SlashCommandEffect | null {
  const caseSensitive = options.caseSensitive ?? false;
  const allowSlashInName = options.allowSlashInName ?? false;

  const parsed = parseSlashInput(text, { allowSlashInName });
  if (!parsed) {
    if (allowSlashInName) {
      const raw = splitRawSlashToken(text);
      if (raw && SLASH_NAME_WITH_INNER_SLASH_RE.test(raw.name)) {
        const discovered = findDiscoveredCommand(raw.name, options.discoveredCommands, caseSensitive);
        if (discovered) return discovered.effect ?? "turn";
      }
    }
    return null;
  }

  const lookupKey = caseSensitive ? parsed.name : parsed.name.toLowerCase();
  const rule = Object.hasOwn(options.table, lookupKey) ? options.table[lookupKey] : undefined;
  if (rule !== undefined) {
    if (typeof rule === "string") return rule;
    if (typeof rule === "function") return rule(parsed.args);
    return parsed.args.length > 0 ? rule.withArgs : rule.noArgs;
  }

  const discovered = findDiscoveredCommand(parsed.name, options.discoveredCommands, caseSensitive);
  if (discovered) {
    return discovered.effect ?? "turn";
  }

  // Unrecognized tokens containing a second `/` are much more likely file paths than commands.
  if (parsed.name.includes("/")) return null;

  return "unknown";
}
