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

/** A running Pi retitles itself `pi`, so Mux cannot see `--no-session`; every notice names it as one possible cause. */
const PI_NO_SESSION_HINT =
  " If Pi was started with --no-session, no session file is saved at all: restart Pi without it.";

const PI_NOT_REPORTING =
  "Pi is not reporting a session file to Paseo (no active Pi input companion, session hook, or live session ref), so prior history and replies will not appear here (messages still run in Pi in the terminal).";

export const PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION =
  `${PI_NOT_REPORTING} Install the Pi input companion (Install companion on the Mux screen or Install in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen.${PI_NO_SESSION_HINT}`;

export const PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION =
  `${PI_NOT_REPORTING} Update the Pi input companion (Update companion on the Mux screen or Update in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen.${PI_NO_SESSION_HINT}`;

export const PI_UNRESOLVED_SESSION_FOREIGN_DESCRIPTION =
  `${PI_NOT_REPORTING} A file that is not this plugin's companion is in the companion's place: inspect it, then press Replace file on the Mux screen (or Replace in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen.${PI_NO_SESSION_HINT}`;

export const PI_UNRESOLVED_SESSION_RELOAD_DESCRIPTION =
  `The Pi input companion is installed on disk but not active in this Pi process (and no session hook or live session ref is reporting a session file), so prior history and replies will not appear here (messages still run in Pi in the terminal). Run /reload in Pi (or restart it), then reopen this chat from the Mux screen.${PI_NO_SESSION_HINT}`;

/**
 * Remote pane: the Mux install buttons only act on the Paseo host, and this daemon reads the companion socket, the
 * session hook file and live session refs only for local panes, so installing them on the remote machine does not help
 * this chat either. Only a Paseo daemon on Pi's own machine (cross-host attach) can see Pi's session file.
 */
export const PI_UNRESOLVED_SESSION_REMOTE_DESCRIPTION =
  `${PI_NOT_REPORTING} This Pi runs on a remote machine. Mux reads a Pi session file only for panes on the machine running this Paseo daemon, so Install companion on the Mux screen and Install in Settings → Plugins → Mux → Pi input companion do not apply, and installing the companion or session hook on the remote machine does not reach this chat either. Run Paseo with paseo-mux on the machine where Pi runs and connect it as a host in Paseo, open this Pi from the Mux screen (the chat then runs on that host; use Map host if the machine name does not match), and install the Pi input companion on that host.${PI_NO_SESSION_HINT}`;

export const PI_UNRESOLVED_SESSION_NOTICE = {
  title: PI_UNRESOLVED_SESSION_TITLE,
  description: PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION,
} as const;

export function piUnresolvedSessionNoticeFor(ctx: { readonly isRemote: boolean }): { readonly title: string; readonly description: string } {
  return ctx.isRemote
    ? { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_REMOTE_DESCRIPTION }
    : PI_UNRESOLVED_SESSION_NOTICE;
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
 * Pi retitles itself `pi` at startup (`process.title = "pi"`), which rewrites its command line, so the
 * `argv` Mux sees is `["pi"]` and carries no flags: nothing here reads it.
 *
 * - Remote panes (`ctx.isRemote === true`) never touch local disk and return `"unknown"`.
 * - Local `herdr-core` (`capabilities.liveSessionRef === true`) returns `false` so brand-new
 *   Turn-0 Pi panes stay quiet until Turn 1 emits OSC 7577 (or post-Turn-1 fallback fires).
 * - Local `tmux`/`Rex` (`capabilities.liveSessionRef === false`) checks whether the optional Pi
 *   session hook (`paseo-mux-tmux-session.ts`) is absent (`ENOENT`/`ENOTDIR`); any presence or
 *   read error (hook or companion file) fails closed to `"unknown"` so the post-turn fallback handles uncertain cases.
 */
export async function predictPiUnresolvableSessionRef(
  _argv: readonly string[],
  capabilities: BackendCapabilities | undefined,
  ctx: UnresolvableSessionRefContext,
): Promise<UnresolvableSessionRefPrediction> {
  if (ctx.signal?.aborted || ctx.isRemote) return "unknown";
  if (!capabilities || typeof capabilities.liveSessionRef !== "boolean") return "unknown";
  if (capabilities.liveSessionRef === true) return false;

  const home = ctx.host?.home ?? homedir();
  const env = ctx.host?.env ?? process.env;
  // The Install / Update / Replace buttons act on the daemon's own agent dir.
  if (env.PI_CODING_AGENT_DIR && !isNonRelativeAgentDir(env.PI_CODING_AGENT_DIR)) return "unknown";

  let agentDir: string;
  try {
    agentDir = piAgentDir({ cwd: home, env, home });
  } catch {
    return "unknown";
  }

  try {
    await lstat(join(agentDir, "extensions", PI_HOOK_EXT_NAME));
    // Hook file/symlink exists on disk (may be racing startup or awaiting `/reload`); defer to post-turn fallback.
    return "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    // Failed read (e.g. EACCES, EPERM, ELOOP) = unknown, never freeze or guess.
    if (code !== "ENOENT" && code !== "ENOTDIR") return "unknown";
  }

  if (ctx.signal?.aborted) return "unknown";

  let description: string;
  try {
    const status = await piCompanionInstallStatus(env, home);
    description =
      status.state === "current"
        ? PI_UNRESOLVED_SESSION_RELOAD_DESCRIPTION
        : status.state === "outdated"
          ? PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION
          : status.state === "foreign"
            ? PI_UNRESOLVED_SESSION_FOREIGN_DESCRIPTION
            : PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION;
  } catch {
    // An unreadable companion file says nothing about which step fixes it: stay quiet and let the post-turn notice speak.
    return "unknown";
  }

  if (ctx.signal?.aborted) return "unknown";

  return { unresolvable: true, notice: { title: PI_UNRESOLVED_SESSION_TITLE, description } };
}
