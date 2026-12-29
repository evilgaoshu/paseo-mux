import { readdir, readFile } from "node:fs/promises";
import { isPlainShellProcess, isShellProcess, looksLikeShell, programName } from "../shell.js";
import type { AgentProbeTable } from "./agent-probes.js";
import { monotonicNow, resolveLocalProcessTty, sharedPsTableCache, type PsTableCacheLike } from "./ps-table-cache.js";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "./protocol.js";
import { readTtyInputMode, type TtyInputModeReader } from "./tty-input-mode.js";
import { BackendError } from "./types.js";

const PROC_SCAN_DEADLINE_MS = 2_000;
const PROC_SCAN_CONCURRENCY = 64;

export interface LaunchScriptDeps {
  platform?: NodeJS.Platform;
  /** The live members of a local process group, scanned now; `null` when the scan failed or may be incomplete. */
  listProcessGroup?: (pgid: number) => Promise<PaneProcessInfoProcess[] | null>;
  readTty?: (pid: number) => Promise<string | null>;
  readTtyInputMode?: TtyInputModeReader;
  psTableCache?: PsTableCacheLike;
}

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
};

async function listLinuxProcessGroup(pgid: number): Promise<PaneProcessInfoProcess[] | null> {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const deadline = monotonicNow() + PROC_SCAN_DEADLINE_MS;
  const members: PaneProcessInfoProcess[] = [];
  for (let i = 0; i < pids.length; i += PROC_SCAN_CONCURRENCY) {
    if (monotonicNow() > deadline) return null;
    await Promise.all(
      pids.slice(i, i + PROC_SCAN_CONCURRENCY).map(async (pid) => {
        try {
          const stat = await readFile(`/proc/${pid}/stat`, "utf8");
          const close = stat.lastIndexOf(")");
          const [state, , pgrp] = stat.slice(close + 2).split(" ");
          if (Number(pgrp) !== pgid || state === "Z" || state === "X") return;
          const name = stat.slice(stat.indexOf("(") + 1, close);
          const argv = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
          members.push({ pid: Number(pid), name, argv0: argv[0] ?? null, argv, cmdline: argv.join(" "), cwd: null });
        } catch (error) {
          if (!isMissing(error)) throw error; // Anything but "it has exited" leaves the group unknown.
        }
      }),
    );
  }
  return members;
}

async function listPsProcessGroup(pgid: number, cache: PsTableCacheLike): Promise<PaneProcessInfoProcess[] | null> {
  const { table } = await cache.get({ fresh: true, startedAfter: monotonicNow() });
  if (!table) return null;
  return (table.byPgrp.get(pgid) ?? []).filter((entry) => !entry.stat.startsWith("Z")).map((entry) => entry.process);
}

/**
 * True when a script leads the pane's foreground (`#!/bin/sh` run as the agent's name, without `exec`) and the agent it
 * started is no longer there to read what is typed: the script would, or the shell once the script ends. The script
 * keeps the leader's PID and name, so no other check sees this. Local processes only.
 *
 * Positive evidence only, from a scan made now: nothing but shells is left in the script's group, or none of the other
 * programs there is the agent while the terminal reads by the line, which no agent TUI does. A program that cannot be
 * recognised as the agent and reads keys itself (raw mode) may be the agent, and so may anything a failed or partial
 * scan did not show: both are `false`. Reads nothing unless the leader is a shell.
 */
export async function isOnlyLaunchScriptLeft(
  proc: PaneProcessInfo,
  probes: AgentProbeTable,
  deps: LaunchScriptDeps = {},
): Promise<boolean> {
  const pgid = proc.foreground_process_group_id;
  const leader = proc.foreground_processes.find((candidate) => candidate.pid === pgid);
  if (!pgid || !leader) return false;
  // The script's process can be named after the script, so `argv[0]` comes first. This only gates the scan below.
  if (!isShellProcess({ name: programName(leader.argv0 || leader.argv?.[0] || leader.name) })) return false;
  try {
    const platform = deps.platform ?? process.platform;
    const listGroup =
      deps.listProcessGroup ??
      ((group: number) =>
        platform === "linux" ? listLinuxProcessGroup(group) : listPsProcessGroup(group, deps.psTableCache ?? sharedPsTableCache));
    const members = await listGroup(pgid);
    // Backends report a partial argv, so the script is judged by the scanned one. A scan without it proves nothing.
    const script = members?.find((member) => member.pid === pgid);
    if (!members || !script?.argv?.length) return false;
    const shell = programName(script.argv[0]!);
    if (!isShellProcess({ name: shell }) || isPlainShellProcess({ name: shell, argv: script.argv })) return false;
    const programs = members.filter((member) => member.pid !== pgid && !looksLikeShell(member));
    if (programs.length === 0) return true;
    const kind = probes.detectFromProcess(proc);
    const agentIsThere = programs.some((program) => {
      const found = probes.detectFromProcess({ ...proc, foreground_process_group_id: program.pid, foreground_processes: [program] });
      return found !== null && (kind === null || found === kind);
    });
    if (agentIsThere) return false;
    const tty = proc.tty ?? (await (deps.readTty ?? resolveLocalProcessTty)(pgid));
    return tty !== null && (await (deps.readTtyInputMode ?? readTtyInputMode)(tty)) === "line";
  } catch {
    return false;
  }
}

/** Refuses, before a write, a local pane where only the launch script is left ({@link isOnlyLaunchScriptLeft}). */
export async function assertAgentStillRunsUnderScript(
  proc: PaneProcessInfo,
  probes: AgentProbeTable,
  deps?: LaunchScriptDeps,
): Promise<void> {
  if (await isOnlyLaunchScriptLeft(proc, probes, deps)) {
    throw new BackendError(
      "agent_not_ready",
      "The agent is no longer running in this terminal; only the script that started it is left",
      { preWrite: true },
    );
  }
}
