import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "../herdr/schema.js";

const execFileAsync = promisify(execFile);
const PS_TIMEOUT_MS = 2000;
const PROC_SCAN_DEADLINE_MS = 2000;
const PS_PATH = "/bin/ps";

export interface TmuxPaneSeed {
  paneId: string;
  panePid: number;
  paneTty: string;
  paneCurrentCommand: string;
  paneCurrentPath: string;
}

export interface ProcessInspectDeps {
  platform: NodeJS.Platform;
  readdir: (path: string) => Promise<string[]>;
  readFile: (path: string, encoding: "utf8") => Promise<string>;
  readlink: (path: string) => Promise<string>;
  execFile: (file: string, args: string[], options: { timeout: number; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;
  now: () => number;
}

const defaultDeps: ProcessInspectDeps = {
  platform: process.platform,
  readdir: (path) => readdir(path),
  readFile: (path, encoding) => readFile(path, encoding),
  readlink: (path) => readlink(path),
  execFile: async (file, args, options) => {
    const { stdout } = await execFileAsync(file, args, { ...options, encoding: "utf8" });
    return { stdout };
  },
  now: () => Date.now(),
};

interface LinuxStatFields {
  comm: string;
  pgrp: number;
  tpgid: number;
}

/**
 * Parse `/proc/<pid>/stat` fields needed for foreground-group discovery:
 * field 2 = (comm), field 3 = state, field 4 = ppid, field 5 = pgrp, field 8 = tpgid.
 */
export function parseLinuxProcStat(stat: string): LinuxStatFields | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close <= open) return null;
  const comm = stat.slice(open + 1, close);
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  // After comm: index 0 = state(3), 1 = ppid(4), 2 = pgrp(5), 3 = session(6), 4 = tty_nr(7), 5 = tpgid(8)
  const pgrp = Number(fields[2]);
  const tpgid = Number(fields[5]);
  if (!Number.isSafeInteger(pgrp) || pgrp < 0 || !Number.isSafeInteger(tpgid)) return null;
  return { comm, pgrp, tpgid };
}

function parseCmdline(raw: string): { argv: string[]; argv0: string | null; cmdline: string | null } {
  if (!raw) return { argv: [], argv0: null, cmdline: null };
  const parts = raw.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  if (!parts.length) return { argv: [], argv0: null, cmdline: null };
  return { argv: parts, argv0: parts[0] ?? null, cmdline: parts.join(" ") };
}

async function inspectLinux(seed: TmuxPaneSeed, deps: ProcessInspectDeps): Promise<PaneProcessInfo | null> {
  if (!Number.isSafeInteger(seed.panePid) || seed.panePid <= 0) return null;
  let shellStatRaw: string;
  try {
    shellStatRaw = await deps.readFile(`/proc/${seed.panePid}/stat`, "utf8");
  } catch {
    return null;
  }
  const shellStat = parseLinuxProcStat(shellStatRaw);
  if (!shellStat) return null;

  const fgPgid = shellStat.tpgid > 0 ? shellStat.tpgid : shellStat.pgrp;
  if (fgPgid <= 0) return null;

  let entries: string[];
  try {
    entries = await deps.readdir("/proc");
  } catch {
    return null;
  }

  const deadline = deps.now() + PROC_SCAN_DEADLINE_MS;
  const fgProcesses: PaneProcessInfoProcess[] = [];

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    if (deps.now() > deadline) break;
    const pid = Number(name);
    let statRaw: string;
    try {
      statRaw = await deps.readFile(`/proc/${pid}/stat`, "utf8");
    } catch {
      continue;
    }
    const parsed = parseLinuxProcStat(statRaw);
    if (!parsed || parsed.pgrp !== fgPgid) continue;

    const [cmdlineRaw, cwd] = await Promise.all([
      deps.readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
      deps.readlink(`/proc/${pid}/cwd`).catch(() => null),
    ]);
    const { argv, argv0, cmdline } = parseCmdline(cmdlineRaw);
    fgProcesses.push({
      pid,
      name: parsed.comm,
      argv0,
      argv: argv.length > 0 ? argv : null,
      cmdline,
      cwd,
    });
  }

  // Ensure the group leader appears first when present.
  fgProcesses.sort((a, b) => (a.pid === fgPgid ? -1 : b.pid === fgPgid ? 1 : a.pid - b.pid));

  return {
    pane_id: seed.paneId,
    shell_pid: seed.panePid,
    foreground_process_group_id: fgPgid,
    tty: seed.paneTty || null,
    foreground_processes: fgProcesses,
  };
}

/** Parse `ps -t <tty> -o pid=,pgid=,stat=,comm=,args=` output into foreground processes (stat containing `+`). */
export function parsePsTtyOutput(stdout: string): { pgid: number | null; processes: PaneProcessInfoProcess[] } {
  const processes: PaneProcessInfoProcess[] = [];
  let pgid: number | null = null;
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const procPgid = Number(match[2]);
    const stat = match[3]!;
    const comm = match[4]!;
    const argsStr = (match[5] ?? "").trim();
    if (!stat.includes("+")) continue;
    if (pgid === null) pgid = procPgid;
    if (procPgid !== pgid) continue;
    const argv = argsStr ? argsStr.split(/\s+/) : [comm];
    processes.push({
      pid,
      name: comm,
      argv0: argv[0] ?? comm,
      argv,
      cmdline: argsStr || comm,
      cwd: null,
    });
  }
  if (pgid !== null) {
    processes.sort((a, b) => (a.pid === pgid ? -1 : b.pid === pgid ? 1 : a.pid - b.pid));
  }
  return { pgid, processes };
}

async function inspectViaPs(seed: TmuxPaneSeed, deps: ProcessInspectDeps): Promise<PaneProcessInfo | null> {
  if (!seed.paneTty) return null;
  const ttyArg = seed.paneTty.replace(/^\/dev\//, "");
  if (!ttyArg || !/^[A-Za-z0-9/._-]+$/.test(ttyArg)) return null;
  try {
    const { stdout } = await deps.execFile(
      PS_PATH,
      ["-t", ttyArg, "-o", "pid=,pgid=,stat=,comm=,args="],
      { timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } },
    );
    const parsed = parsePsTtyOutput(stdout);
    if (parsed.pgid === null) return null;
    return {
      pane_id: seed.paneId,
      shell_pid: seed.panePid > 0 ? seed.panePid : null,
      foreground_process_group_id: parsed.pgid,
      tty: seed.paneTty,
      foreground_processes: parsed.processes,
    };
  } catch {
    return null;
  }
}

/**
 * Inspect the live foreground process group inside a tmux pane.
 * Uses `/proc` on Linux (zero subprocesses) and `/bin/ps -t <tty>` on macOS/BSD.
 * Falls back cleanly to tmux's reported `pane_pid` + `pane_current_command` if process inspection is unavailable.
 */
export async function inspectTmuxPaneProcess(
  seed: TmuxPaneSeed,
  overrides: Partial<ProcessInspectDeps> = {},
): Promise<PaneProcessInfo> {
  const deps: ProcessInspectDeps = { ...defaultDeps, ...overrides };
  const detected =
    deps.platform === "linux"
      ? (await inspectLinux(seed, deps)) ?? (await inspectViaPs(seed, deps))
      : await inspectViaPs(seed, deps);
  if (detected && detected.foreground_processes.length > 0) return detected;

  // Conservative fallback when OS process inspection is restricted: report pane_pid + pane_current_command.
  const fallbackPid = Number.isSafeInteger(seed.panePid) && seed.panePid > 0 ? seed.panePid : null;
  const cmd = seed.paneCurrentCommand.trim();
  return {
    pane_id: seed.paneId,
    shell_pid: fallbackPid,
    foreground_process_group_id: fallbackPid,
    tty: seed.paneTty || null,
    foreground_processes:
      fallbackPid && cmd
        ? [
            {
              pid: fallbackPid,
              name: cmd,
              argv0: cmd,
              argv: [cmd],
              cmdline: cmd,
              cwd: seed.paneCurrentPath || null,
            },
          ]
        : [],
  };
}
