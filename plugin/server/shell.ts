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
