import { constants as fsConstants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { BackendCapabilities } from "../../backend/pane-backend.js";
import type { UnresolvableSessionRefContext, UnresolvableSessionRefPrediction } from "../types.js";
import { codexHome, type CodexPathContext } from "./paths.js";

const MAX_CONFIG_TOML_BYTES = 256 * 1024;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

export const CODEX_UNRESOLVED_SESSION_TITLE = "Codex replies are hidden in this chat";
export const CODEX_NO_LIVE_CHANNEL_DESCRIPTION =
  "This terminal backend can't report Codex's session ID to Paseo, so replies will not appear here. Restart Codex with `codex --no-daemon`, or launch it from Mux (+ New).";
export const CODEX_SUPPRESSED_FLAG_DESCRIPTION =
  "Codex was started with a flag that hides its session ID from this terminal, so replies will not appear here. Restart Codex with `codex --no-daemon`, or launch it from Mux (+ New).";

const RUNTIME_WRAPPERS = new Set(["node", "nodejs", "bun", "deno"]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-P"]);
const RUNTIME_VALUE_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--conditions",
  "-C",
  "--config",
  "--env-file",
  "--env-file-if-exists",
  "--preload",
  "--cwd",
  "--import-map",
  "--lock",
]);

/** Codex CLI options that consume a following separate argv token. */
const CODEX_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "--enable",
  "--disable",
  "--remote",
  "--remote-auth-token-env",
  "--env",
  "-i",
  "--image",
  "-m",
  "--model",
  "--local-provider",
  "-p",
  "--profile",
  "-s",
  "--sandbox",
  "-C",
  "--cd",
  "--add-dir",
  "-a",
  "--ask-for-approval",
]);

/** Codex CLI options that force embedded (non-daemon) mode so the foreground PID owns its rollout/lock FDs. */
const EMBEDDED_FORCING_FLAGS = new Set([
  "--no-daemon",
  "-c",
  "--config",
  "--enable",
  "--disable",
  "--strict-config",
  "--oss",
  "--dangerously-bypass-hook-trust",
]);

const FEATURES_HEADER_RE = /^\[\s*(?:features|"features"|'features')\s*\]$/;
const DAEMON_AUTO_START_ENTRY_RE = /^(?:daemon_auto_start|"daemon_auto_start"|'daemon_auto_start')\s*=\s*(.+)$/;
const DOTTED_DAEMON_AUTO_START_RE =
  /^(?:features|"features"|'features')\s*\.\s*(?:daemon_auto_start|"daemon_auto_start"|'daemon_auto_start')\s*=\s*(.+)$/;
const ROOT_FEATURES_ASSIGN_RE = /^(?:features|"features"|'features')\s*=\s*(.+)$/;

function executableBaseName(token: string): string {
  const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return token.slice(slash + 1).replace(/^-/, "").toLowerCase();
}

/** Strip a `#` TOML comment outside single/double quotes and track triple-quoted multiline strings. */
function stripTomlLineComment(
  line: string,
  multilineDelim: '"""' | "'''" | null,
): { code: string; multilineDelim: '"""' | "'''" | null } {
  let active = multilineDelim;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let out = "";

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (active === '"""') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (line.startsWith('"""', i)) {
        active = null;
        i += 2;
      }
      continue;
    }
    if (active === "'''") {
      if (line.startsWith("'''", i)) {
        active = null;
        i += 2;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      active = '"""';
      out += '""';
      i += 2;
      continue;
    }
    if (line.startsWith("'''", i)) {
      active = "'''";
      out += "''";
      i += 2;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    out += ch;
  }

  return { code: out, multilineDelim: active };
}

function parseBooleanLiteral(raw: string): "enabled" | "disabled" | "unknown" {
  const trimmed = raw.trim();
  if (trimmed === "true") return "enabled";
  if (trimmed === "false") return "disabled";
  return "unknown";
}

/** Parse a single-line TOML inline table `{ ... }` for `daemon_auto_start`. */
function parseInlineFeaturesTable(rhs: string): "enabled" | "disabled" | "absent" | "unknown" {
  const trimmed = rhs.trim();
  if (!trimmed.startsWith("{")) return "unknown";

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let closeIdx = -1;
  const entries: string[] = [];
  let entryStart = 1;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        if (ch !== "}") return "unknown";
        entries.push(trimmed.slice(entryStart, i));
        closeIdx = i;
        break;
      }
      if (depth < 0) return "unknown";
      continue;
    }
    if (ch === "," && depth === 1) {
      entries.push(trimmed.slice(entryStart, i));
      entryStart = i + 1;
    }
  }

  if (closeIdx === -1 || trimmed.slice(closeIdx + 1).trim().length > 0) {
    return "unknown";
  }

  let result: "enabled" | "disabled" | "absent" = "absent";
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const match = DAEMON_AUTO_START_ENTRY_RE.exec(entry);
    if (!match) continue;
    const parsed = parseBooleanLiteral(match[1]!);
    if (parsed === "unknown") return "unknown";
    if (result !== "absent" && result !== parsed) return "unknown";
    result = parsed;
  }
  return result;
}

/**
 * Inspect Codex `config.toml` for `features.daemon_auto_start`.
 * - `"enabled"`: explicitly `true` or absent (Codex 0.177.3 default is `true`).
 * - `"disabled"`: explicitly `false`.
 * - `"unknown"`: non-boolean value, unterminated/multiline inline table, or conflicting declarations.
 */
export function parseCodexDaemonAutoStartConfig(raw: string): "enabled" | "disabled" | "unknown" {
  let inRoot = true;
  let inFeaturesSection = false;
  let multilineDelim: '"""' | "'''" | null = null;
  let seen: "enabled" | "disabled" | null = null;

  const record = (value: "enabled" | "disabled" | "unknown"): boolean => {
    if (value === "unknown") return false;
    if (seen !== null && seen !== value) return false;
    seen = value;
    return true;
  };

  for (const line of raw.split(/\r?\n/)) {
    const stripped = stripTomlLineComment(line, multilineDelim);
    multilineDelim = stripped.multilineDelim;
    const trimmed = stripped.code.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("[")) {
      inRoot = false;
      inFeaturesSection = FEATURES_HEADER_RE.test(trimmed);
      continue;
    }

    if (inFeaturesSection) {
      const match = DAEMON_AUTO_START_ENTRY_RE.exec(trimmed);
      if (match) {
        if (!record(parseBooleanLiteral(match[1]!))) return "unknown";
      }
      continue;
    }

    if (inRoot) {
      const dotted = DOTTED_DAEMON_AUTO_START_RE.exec(trimmed);
      if (dotted) {
        if (!record(parseBooleanLiteral(dotted[1]!))) return "unknown";
        continue;
      }
      const inline = ROOT_FEATURES_ASSIGN_RE.exec(trimmed);
      if (inline) {
        const parsed = parseInlineFeaturesTable(inline[1]!);
        if (parsed === "unknown") return "unknown";
        if (parsed !== "absent" && !record(parsed)) return "unknown";
      }
    }
  }

  if (multilineDelim !== null) return "unknown";
  return seen ?? "enabled";
}

/**
 * Safely read `$CODEX_HOME/config.toml` (no symlinks, non-blocking, <= 256 KiB) to determine
 * whether `features.daemon_auto_start` is enabled, disabled, or unknown.
 */
export async function readCodexDaemonAutoStart(
  host?: CodexPathContext,
  signal?: AbortSignal,
): Promise<"enabled" | "disabled" | "unknown"> {
  if (signal?.aborted) return "unknown";
  const filePath = join(codexHome(host), "config.toml");
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CONFIG_TOML_BYTES) return "unknown";
    if (info.size === 0) return "enabled";
    const raw = await handle.readFile("utf8");
    if (signal?.aborted) return "unknown";
    return parseCodexDaemonAutoStartConfig(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "enabled";
    return "unknown";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Advance past `env` and JS runtime wrappers (`node`, `nodejs`, `bun`, `deno`) to the index of the
 * first Codex CLI argument. Returns `-1` when the wrapper cannot be analyzed safely (e.g. `env -S`
 * or `env CODEX_HOME=...` overriding the config location).
 */
function findCodexArgsStart(argv: readonly string[]): number {
  let idx = 0;

  while (idx < argv.length && executableBaseName(argv[idx]!) === "env") {
    idx++;
    while (idx < argv.length) {
      const token = argv[idx]!;
      if (token === "--") {
        idx++;
        break;
      }
      if (token === "-" || token === "-i" || token === "--ignore-environment") {
        // Environment cleared: pane's CODEX_HOME / env may differ from daemon's.
        return -1;
      }
      if (token === "-S" || token === "--split-string" || token.startsWith("--split-string=")) {
        return -1;
      }
      if (token === "-u" || token === "--unset") {
        const next = argv[idx + 1];
        if (!next || next === "CODEX_HOME") return -1;
        idx += 2;
        continue;
      }
      if (token.startsWith("--unset=")) {
        if (token.slice("--unset=".length) === "CODEX_HOME") return -1;
        idx++;
        continue;
      }
      if (ENV_VALUE_FLAGS.has(token)) {
        idx += 2;
        continue;
      }
      if (token.startsWith("-")) {
        idx++;
        continue;
      }
      if (token.includes("=")) {
        if (token.startsWith("CODEX_HOME=")) return -1;
        idx++;
        continue;
      }
      break;
    }
  }

  if (idx >= argv.length) return -1;

  const execName = executableBaseName(argv[idx]!);
  if (RUNTIME_WRAPPERS.has(execName)) {
    idx++;
    const skipRuntimeFlags = () => {
      while (idx < argv.length) {
        const token = argv[idx]!;
        if (token === "--") {
          idx++;
          return;
        }
        if (token.startsWith("-")) {
          if (RUNTIME_VALUE_FLAGS.has(token) && idx + 1 < argv.length) {
            idx += 2;
          } else {
            idx++;
          }
          continue;
        }
        return;
      }
    };
    skipRuntimeFlags();
    if (execName === "deno" && idx < argv.length && argv[idx] === "run") {
      idx++;
      skipRuntimeFlags();
    }
    if (idx >= argv.length) return -1;
    // Skip the script entrypoint (e.g. `.../codex.js`).
    idx++;
    return idx;
  }

  // Direct `codex` executable token.
  return idx + 1;
}

/**
 * Predict at chat open time whether a local Codex pane is deterministically unable to report a
 * native session reference on turn 1. Never reads local files for remote panes and fails closed
 * to `"unknown"` on any ambiguity (missing capability, `-p/--profile`, unreadable config, or
 * `daemon_auto_start = false`) so the post-turn fallback notice handles uncertain cases instead.
 */
export async function predictCodexUnresolvableSessionRef(
  argv: readonly string[],
  capabilities: BackendCapabilities | undefined,
  ctx: UnresolvableSessionRefContext,
): Promise<UnresolvableSessionRefPrediction> {
  if (ctx.isRemote) return "unknown";
  if (!capabilities || typeof capabilities.liveSessionRef !== "boolean") return "unknown";
  if (argv.length === 0) return "unknown";

  const startIdx = findCodexArgsStart(argv);
  if (startIdx < 0) return "unknown";

  let hasEmbeddedForcing = false;
  let hasProfile = false;
  let hasBypassFlag = false;
  let lastApprovalPolicy: string | null = null;

  for (let i = startIdx; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (!token.startsWith("-") || token === "-") continue;

    if (token === "--dangerously-bypass-approvals-and-sandbox" || token === "--yolo") {
      hasBypassFlag = true;
      continue;
    }

    if (EMBEDDED_FORCING_FLAGS.has(token)) {
      hasEmbeddedForcing = true;
      if (CODEX_VALUE_FLAGS.has(token)) i++;
      continue;
    }

    if (token === "-p" || token === "--profile") {
      hasProfile = true;
      i++;
      continue;
    }

    if (token === "-a" || token === "--ask-for-approval") {
      if (i + 1 < argv.length) {
        lastApprovalPolicy = argv[++i]!.toLowerCase();
      }
      continue;
    }

    if (CODEX_VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }

    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        const flag = token.slice(0, eq);
        const value = token.slice(eq + 1);
        if (EMBEDDED_FORCING_FLAGS.has(flag)) {
          hasEmbeddedForcing = true;
        } else if (flag === "--profile") {
          hasProfile = true;
        } else if (flag === "--ask-for-approval") {
          lastApprovalPolicy = value.toLowerCase();
        }
      }
      continue;
    }

    // Short flag with attached `=` or inline value (e.g. `-a=never`, `-anever`, `-cfoo=bar`, `-pwork`).
    if (token.length > 2) {
      const shortFlag = token.slice(0, 2);
      const rest = token[2] === "=" ? token.slice(3) : token.slice(2);
      if (shortFlag === "-a") {
        lastApprovalPolicy = rest.toLowerCase();
      } else if (shortFlag === "-c") {
        hasEmbeddedForcing = true;
      } else if (shortFlag === "-p") {
        hasProfile = true;
      }
    }
  }

  if (hasEmbeddedForcing) return false;
  if (hasProfile) return "unknown";

  const suppressesLiveRef = hasBypassFlag || lastApprovalPolicy === "never";
  if (capabilities.liveSessionRef === true && !suppressesLiveRef) {
    return false;
  }

  const daemonAutoStart = await readCodexDaemonAutoStart(ctx.host, ctx.signal);
  if (daemonAutoStart !== "enabled") {
    return "unknown";
  }

  return {
    unresolvable: true,
    notice: {
      title: CODEX_UNRESOLVED_SESSION_TITLE,
      description:
        capabilities.liveSessionRef === false
          ? CODEX_NO_LIVE_CHANNEL_DESCRIPTION
          : CODEX_SUPPRESSED_FLAG_DESCRIPTION,
    },
  };
}
