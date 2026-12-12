import type { PaneProcessInfo } from "./backend/protocol.js";

/** Foreground leaders that execute whatever is typed at them as commands. */
const COMMAND_SHELLS: Record<string, true> = Object.fromEntries(
  ["bash", "zsh", "fish", "sh", "dash", "ash", "ksh", "csh", "tcsh", "nu", "pwsh", "xonsh", "elvish"].map((name) => [name, true]),
);

/** `-zsh` (login shell), `/bin/zsh` and `zsh` all name the shell `zsh`. */
export const programName = (value: string | null | undefined): string => (value ?? "").replace(/^.*\//, "").replace(/^-/, "");

/** Kernel process name only: `argv0` is whatever a program chose to be started as (`exec -a zsh vim`). */
export const isShellProcess = (process: { name: string }): boolean => Object.hasOwn(COMMAND_SHELLS, programName(process.name));

/** Either name looks like a command shell. Refusal only (never a reason to type): a spoofed argv0 can at worst refuse a program. */
export const looksLikeShell = (process: { name: string; argv0?: string | null }): boolean =>
  [process.name, process.argv0].some((value) => Object.hasOwn(COMMAND_SHELLS, programName(value)));

/** True when the pane's foreground process group leader is a recognized command shell (kernel name only). */
export function isShellForeground(proc: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes">): boolean {
  const pgid = proc.foreground_process_group_id;
  if (!pgid) return false;
  const leader = proc.foreground_processes.find((p) => p.pid === pgid);
  return leader ? isShellProcess(leader) : false;
}

const SHELL_COMMAND_FLAG_RE = /^-[A-Za-z]*c[A-Za-z]*$/;
const SHELL_COMMAND_LONG_FLAGS = new Set(["--command", "-command", "-file"]);
const SHELL_OPTION_WITH_ARG = new Set([
  "-o",
  "+o",
  "-O",
  "+O",
  "--rcfile",
  "--init-file",
  "--init-command",
  "--config",
  "--env-config",
]);

/**
 * True when a single process is a plain interactive shell rather than a shell wrapper
 * (`sh -c ...`, `bash wrapper.sh`, `fish --command ...`, or a non-shell executable).
 */
export function isPlainShellProcess(process: {
  name: string;
  argv?: readonly string[] | null;
  cmdline?: string | null;
}): boolean {
  if (!isShellProcess(process)) return false;
  const shellName = programName(process.name);
  const rawArgv =
    process.argv && process.argv.length > 0
      ? process.argv
      : process.cmdline?.trim()
        ? process.cmdline.trim().split(/\s+/)
        : [];
  const args = rawArgv.slice(1);
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg) continue;
    if (afterDoubleDash) return false;
    if (arg === "--" || arg === "-") {
      afterDoubleDash = true;
      continue;
    }
    const lower = arg.toLowerCase();
    if (
      SHELL_COMMAND_FLAG_RE.test(arg) ||
      SHELL_COMMAND_LONG_FLAGS.has(lower) ||
      lower.startsWith("--command=") ||
      lower.startsWith("-command=") ||
      lower.startsWith("-file=")
    ) {
      return false;
    }
    // `-C` takes an init-command operand in `fish`, whereas in POSIX shells (`sh`/`bash`/`zsh`) it is boolean `noclobber`.
    if (SHELL_OPTION_WITH_ARG.has(arg) || (arg === "-C" && shellName === "fish")) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-") || arg.startsWith("+")) {
      continue;
    }
    return false;
  }
  return true;
}

/**
 * True when the foreground process group is a plain interactive shell rather than a shell wrapper
 * (`sh -c ...`, `bash wrapper.sh`, or a shell group containing a non-shell child process).
 */
export function isPlainShellForeground(
  proc: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes">,
): boolean {
  const pgid = proc.foreground_process_group_id;
  if (!pgid) return false;
  const leader = proc.foreground_processes.find((p) => p.pid === pgid);
  if (!leader || !isPlainShellProcess(leader)) return false;
  if (proc.foreground_processes.some((p) => p.pid !== leader.pid && !isShellProcess(p))) {
    return false;
  }
  return true;
}
