import type { AgentStatus } from "./protocol.js";
import { BackendError } from "./types.js";

/** Quote an argument for POSIX shells, leaving safe bare tokens unquoted. */
export function posixQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Always wrap a value in POSIX single quotes (escaping embedded single quotes). */
export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Strip bracketed-paste escape sequences (`\x1b[200~`, `\x1b[201~`) and NUL bytes. */
export function sanitizeBracketedText(text: string): string {
  return text.replace(/\x1b\[20[01]~|\0/g, "");
}

/** Non-whitespace C0 control characters (`0x00..0x1f` excluding `\t`, `\n`, `\r`), DEL (`0x7f`), and 8-bit C1 controls (`U+0080..U+009F`). */
export const DISALLOWED_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/;

/** Return the first disallowed C0/DEL/C1 control character code point in `text`, or `null` when clean. */
export function findDisallowedControlChar(text: string): number | null {
  const match = text.match(DISALLOWED_CONTROL_CHAR_RE);
  return match ? match[0]!.charCodeAt(0) : null;
}

/** Strip ANSI CSI/OSC escape sequences from captured terminal output or window titles. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
}

/** Cap on spaces expanded from a single CSI Cursor Forward (`ESC[nC`) sequence to bound memory on malformed input. */
export const MAX_CURSOR_FORWARD_SPACES = 512;

/**
 * Expand ANSI CSI Cursor Forward (`ESC[nC`) sequences into literal spaces so VT screen captures that encode
 * untouched cells as cursor moves preserve word boundaries for both plain-text and ANSI-aware parsers.
 */
export function expandCursorForward(text: string, maxSpaces = MAX_CURSOR_FORWARD_SPACES): string {
  const cap = Math.max(1, Math.trunc(maxSpaces));
  return text.replace(/\u001b\[(\d*)C/g, (_match, raw: string) => {
    const parsed = raw.length > 0 ? Number.parseInt(raw, 10) : 1;
    const count = Number.isNaN(parsed) || parsed <= 0 ? 1 : parsed;
    return " ".repeat(Math.min(count, cap));
  });
}

/** Aggregate multiple pane/agent statuses with blocked > working > done > idle > unknown priority. */
export function rollupStatus(statuses: readonly AgentStatus[]): AgentStatus {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("working")) return "working";
  if (statuses.includes("done")) return "done";
  if (statuses.includes("idle")) return "idle";
  return "unknown";
}

export interface MapAgentExecutableOptions {
  /** Backend name used in `unsupported_agent_kind` error messages (e.g. `"tmux"`, `"herdr-core"`, `"Rex"`). */
  backendLabel?: string;
  /** Prepend `--no-daemon` for Codex unless already present before `--` (defaults to `true`). */
  codexNoDaemon?: boolean;
  /** Accept trimmed/lowercased aliases (`claude-code`, `antigravity`, `antigravity-cli`). */
  allowAliases?: boolean;
}

/** Resolve the CLI argv (`[executable, ...args]`) to launch a supported coding agent kind. */
export function mapAgentExecutable(
  kind: string,
  extraArgs: readonly string[],
  options: MapAgentExecutableOptions = {},
): string[] {
  const key = options.allowAliases ? kind.trim().toLowerCase() : kind;
  switch (key) {
    case "claude":
      return ["claude", ...extraArgs];
    case "claude-code":
      if (options.allowAliases) return ["claude", ...extraArgs];
      break;
    case "codex":
      if (options.codexNoDaemon !== false) {
        const separatorIdx = extraArgs.indexOf("--");
        const flagArgs = separatorIdx === -1 ? extraArgs : extraArgs.slice(0, separatorIdx);
        return flagArgs.includes("--no-daemon") ? ["codex", ...extraArgs] : ["codex", "--no-daemon", ...extraArgs];
      }
      return ["codex", ...extraArgs];
    case "agy":
      return ["agy", ...extraArgs];
    case "antigravity":
    case "antigravity-cli":
      if (options.allowAliases) return ["agy", ...extraArgs];
      break;
    case "pi":
      return ["pi", ...extraArgs];
    default:
      break;
  }
  const label = options.backendLabel ?? "backend";
  throw new BackendError("unsupported_agent_kind", `Unsupported ${label} agent kind: ${kind}`);
}
