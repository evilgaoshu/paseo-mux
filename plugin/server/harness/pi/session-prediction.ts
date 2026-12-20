import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PI_HOOK_EXT_NAME } from "../../../shared/persisted-names.js";
import type { BackendCapabilities } from "../../backend/pane-backend.js";
import type { UnresolvableSessionRefContext, UnresolvableSessionRefPrediction } from "../types.js";
import { piCompanionInstallStatus } from "./companion-install.js";
import { piAgentDir } from "./session-path.js";

export const PI_UNRESOLVED_SESSION_TITLE = "Pi history and replies are hidden in this chat";

export const PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION =
  "Pi is not reporting a session file to Paseo (no active Pi input companion, session hook, or live session ref), so prior history and replies will not appear here (messages still run in Pi in the terminal). Install the Pi input companion (Install companion on the Mux screen or Install in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen.";

export const PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION =
  "Pi is not reporting a session file to Paseo (no active Pi input companion, session hook, or live session ref), so prior history and replies will not appear here (messages still run in Pi in the terminal). Update the Pi input companion (Update companion on the Mux screen or Update in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen.";

export const PI_UNRESOLVED_SESSION_RELOAD_DESCRIPTION =
  "The Pi input companion is installed on disk but not active in this Pi process (and no session hook or live session ref is reporting a session file), so prior history and replies will not appear here (messages still run in Pi in the terminal). Run /reload in Pi (or restart it), then reopen this chat from the Mux screen.";

export const PI_NO_SESSION_DESCRIPTION =
  "Pi was started with --no-session, so no session file is saved and prior history and replies will not appear here (messages still run in Pi in the terminal). Restart Pi without --no-session to show history and replies here.";

export const PI_UNRESOLVED_SESSION_NOTICE = {
  title: PI_UNRESOLVED_SESSION_TITLE,
  description: PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION,
} as const;

export const PI_NO_SESSION_NOTICE = {
  title: PI_UNRESOLVED_SESSION_TITLE,
  description: PI_NO_SESSION_DESCRIPTION,
} as const;

const RUNTIME_WRAPPERS = new Set(["node", "nodejs", "bun", "deno"]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-P"]);
const ENV_AGENT_DIR_VARS = new Set(["PI_CODING_AGENT_DIR", "HOME"]);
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

/** Pi CLI options that consume a following separate argv token. */
const PI_VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "-m",
  "--api-key",
  "--system-prompt",
  "--append-system-prompt",
  "--mode",
  "--session",
  "-s",
  "--session-id",
  "--fork",
  "--session-dir",
  "--agent-dir",
  "--name",
  "-n",
  "--models",
  "--tools",
  "-t",
  "--exclude-tools",
  "-xt",
  "--thinking",
  "--extension",
  "-e",
  "--skill",
  "--prompt-template",
  "--theme",
  "--use-theme",
  "--export",
  "--tui-mode",
]);

interface UnwrappedPiArgv {
  readonly startIdx: number;
  readonly envOverridesAgentDir: boolean;
}

interface ParsedPiFlags {
  readonly hasNoSession: boolean;
  readonly hasSessionFlag: boolean;
  readonly hasExtensionFlag: boolean;
  readonly explicitAgentDir: string | undefined;
  readonly hasInvalidAgentDir: boolean;
}

function executableBaseName(token: string): string {
  const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return token.slice(slash + 1).replace(/^-/, "").toLowerCase();
}

/**
 * Advance past `env` and JS runtime wrappers (`node`, `nodejs`, `bun`, `deno`) to the index of the
 * first Pi CLI argument. Returns `null` when the wrapper cannot be analyzed safely (e.g. `env -S`
 * or an incomplete command). Records `envOverridesAgentDir` when `env` clears or modifies
 * `PI_CODING_AGENT_DIR` or `HOME`, which affects local agent-dir resolution but not `--no-session`.
 */
function unwrapPiArgsStart(argv: readonly string[]): UnwrappedPiArgv | null {
  let idx = 0;
  let envOverridesAgentDir = false;

  while (idx < argv.length && executableBaseName(argv[idx]!) === "env") {
    idx++;
    while (idx < argv.length) {
      const token = argv[idx]!;
      if (token === "--") {
        idx++;
        break;
      }
      if (token === "-S" || token === "--split-string" || token.startsWith("--split-string=")) {
        return null;
      }
      if (token === "-" || token === "-i" || token === "--ignore-environment") {
        envOverridesAgentDir = true;
        idx++;
        continue;
      }
      if (token === "-u" || token === "--unset") {
        const next = argv[idx + 1];
        if (!next) return null;
        if (ENV_AGENT_DIR_VARS.has(next)) envOverridesAgentDir = true;
        idx += 2;
        continue;
      }
      if (token.startsWith("--unset=")) {
        if (ENV_AGENT_DIR_VARS.has(token.slice("--unset=".length))) envOverridesAgentDir = true;
        idx++;
        continue;
      }
      if (ENV_VALUE_FLAGS.has(token)) {
        if (idx + 1 >= argv.length) return null;
        idx += 2;
        continue;
      }
      if (token.startsWith("-")) {
        idx++;
        continue;
      }
      const eq = token.indexOf("=");
      if (eq > 0) {
        if (ENV_AGENT_DIR_VARS.has(token.slice(0, eq))) envOverridesAgentDir = true;
        idx++;
        continue;
      }
      break;
    }
  }

  if (idx >= argv.length) return null;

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
    if (idx >= argv.length) return null;
    // Skip the script entrypoint (e.g. `.../cli.js`).
    idx++;
    return { startIdx: idx, envOverridesAgentDir };
  }

  // Direct `pi` executable token.
  return { startIdx: idx + 1, envOverridesAgentDir };
}

function parsePiFlags(argv: readonly string[], startIdx: number): ParsedPiFlags {
  let hasNoSession = false;
  let hasSessionFlag = false;
  let hasExtensionFlag = false;
  let explicitAgentDir: string | undefined;
  let hasInvalidAgentDir = false;

  for (let i = startIdx; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (!token.startsWith("-") || token === "-") continue;

    if (token === "--no-session") {
      hasNoSession = true;
      continue;
    }

    if (token === "--session" || token === "-s") {
      hasSessionFlag = true;
      i++;
      continue;
    }

    if (token === "--extension" || token === "-e") {
      hasExtensionFlag = true;
      i++;
      continue;
    }

    if (token === "--agent-dir") {
      const value = argv[i + 1];
      if (!value) {
        hasInvalidAgentDir = true;
      } else {
        explicitAgentDir = value;
        i++;
      }
      continue;
    }

    if (PI_VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }

    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        const flag = token.slice(0, eq);
        const value = token.slice(eq + 1);
        if (flag === "--session") {
          hasSessionFlag = true;
        } else if (flag === "--extension") {
          hasExtensionFlag = true;
        } else if (flag === "--agent-dir") {
          if (!value) hasInvalidAgentDir = true;
          else explicitAgentDir = value;
        }
      }
      continue;
    }

    // Short flag with attached `=` or inline value (e.g. `-s=abc`, `-sabc`, `-e=foo.ts`, `-efoo.ts`).
    if (token.length > 2) {
      const shortFlag = token.slice(0, 2);
      if (shortFlag === "-s") {
        hasSessionFlag = true;
      } else if (shortFlag === "-e") {
        hasExtensionFlag = true;
      }
    }
  }

  return { hasNoSession, hasSessionFlag, hasExtensionFlag, explicitAgentDir, hasInvalidAgentDir };
}

function isNonRelativeAgentDir(value: string): boolean {
  if (value === "~" || value.startsWith("~/") || isAbsolute(value)) return true;
  if (value.startsWith("file://")) {
    try {
      return isAbsolute(fileURLToPath(value));
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Predict at chat open time whether a Pi pane is deterministically unable to report a native
 * session reference on turn 1.
 *
 * - `--no-session` in unwrapped `argv` (before `--`) is deterministic on every backend without
 *   touching local disk.
 * - Remote panes (`ctx.isRemote === true`) never touch local disk and return `"unknown"`.
 * - Local `herdr-core` (`capabilities.liveSessionRef === true`) returns `false` so brand-new
 *   Turn-0 Pi panes stay quiet until Turn 1 emits OSC 7577 (or post-Turn-1 fallback fires).
 * - Local `tmux`/`Rex` (`capabilities.liveSessionRef === false`) checks whether the optional Pi
 *   session hook (`paseo-mux-tmux-session.ts`) is absent (`ENOENT`/`ENOTDIR`); any presence or
 *   read error fails closed to `"unknown"` so the post-turn fallback handles uncertain cases.
 */
export async function predictPiUnresolvableSessionRef(
  argv: readonly string[],
  capabilities: BackendCapabilities | undefined,
  ctx: UnresolvableSessionRefContext,
): Promise<UnresolvableSessionRefPrediction> {
  if (ctx.signal?.aborted) return "unknown";

  const unwrapped = argv.length > 0 ? unwrapPiArgsStart(argv) : null;
  const parsed = unwrapped ? parsePiFlags(argv, unwrapped.startIdx) : null;

  if (parsed?.hasNoSession) {
    return { unresolvable: true, notice: PI_NO_SESSION_NOTICE };
  }

  if (ctx.isRemote) return "unknown";
  if (!capabilities || typeof capabilities.liveSessionRef !== "boolean") return "unknown";
  if (capabilities.liveSessionRef === true) return false;

  if (!unwrapped || !parsed) return "unknown";
  if (unwrapped.envOverridesAgentDir) return "unknown";
  if (parsed.hasSessionFlag || parsed.hasExtensionFlag || parsed.hasInvalidAgentDir) return "unknown";
  if (parsed.explicitAgentDir !== undefined && !isNonRelativeAgentDir(parsed.explicitAgentDir)) {
    return "unknown";
  }

  const home = ctx.host?.home ?? homedir();
  const env = ctx.host?.env ?? process.env;
  if (parsed.explicitAgentDir === undefined && env.PI_CODING_AGENT_DIR && !isNonRelativeAgentDir(env.PI_CODING_AGENT_DIR)) {
    return "unknown";
  }

  let agentDir: string;
  try {
    agentDir = piAgentDir({
      cwd: home,
      env,
      home,
      ...(parsed.explicitAgentDir !== undefined ? { argv: ["--agent-dir", parsed.explicitAgentDir] } : {}),
    });
  } catch {
    return "unknown";
  }

  const hookPath = join(agentDir, "extensions", PI_HOOK_EXT_NAME);
  try {
    await lstat(hookPath);
    // Hook file/symlink exists on disk (may be racing startup or awaiting `/reload`); defer to post-turn fallback.
    return "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      // Failed read (e.g. EACCES, EPERM, ELOOP) = unknown, never freeze or guess.
      return "unknown";
    }
  }

  if (ctx.signal?.aborted) return "unknown";

  const companionEnv =
    parsed.explicitAgentDir !== undefined ? { ...env, PI_CODING_AGENT_DIR: agentDir } : env;
  let description = PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION;
  try {
    const status = await piCompanionInstallStatus(companionEnv, home);
    if (status.state === "current") {
      description = PI_UNRESOLVED_SESSION_RELOAD_DESCRIPTION;
    } else if (status.state === "outdated") {
      description = PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION;
    }
  } catch {
    description = PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION;
  }

  if (ctx.signal?.aborted) return "unknown";

  return {
    unresolvable: true,
    notice: {
      title: PI_UNRESOLVED_SESSION_TITLE,
      description,
    },
  };
}
