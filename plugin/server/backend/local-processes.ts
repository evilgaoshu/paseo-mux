import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { PS_MAX_BUFFER_BYTES, PS_PATH, PS_TIMEOUT_MS } from "./ps-table-cache.js";

const execFileAsync = promisify(execFile);
const LSOF_PATH = "/usr/sbin/lsof";
const LSOF_TIMEOUT_MS = 2000;
/** `/proc` entries read at the same time. */
const PROC_READ_CONCURRENCY = 32;

/** One live process of this user on this host. */
export interface LocalProcess {
  readonly pid: number;
  readonly ppid: number;
  /** Executable name (`comm` / `ucomm`). */
  readonly name: string;
  readonly argv: readonly string[];
}

export interface LocalProcessDeps {
  platform?: NodeJS.Platform;
  procRoot?: string;
  uid?: number | undefined;
  execFile?: (file: string, args: readonly string[]) => Promise<{ stdout: string }>;
}

const defaultExecFile = (file: string, args: readonly string[]) =>
  execFileAsync(file, [...args], {
    encoding: "utf8",
    timeout: file === PS_PATH ? PS_TIMEOUT_MS : LSOF_TIMEOUT_MS,
    maxBuffer: PS_MAX_BUFFER_BYTES,
    env: { ...process.env, LC_ALL: "C" },
  });

const isGone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH" || code === "ENOTDIR";
};

async function readLinuxProcess(procRoot: string, pid: number, uid: number | undefined): Promise<LocalProcess | null> {
  const dir = join(procRoot, String(pid));
  try {
    if (uid !== undefined && uid !== 0 && (await stat(dir)).uid !== uid) return null;
    const [statRaw, cmdline] = await Promise.all([readFile(join(dir, "stat"), "utf8"), readFile(join(dir, "cmdline"), "utf8")]);
    const close = statRaw.lastIndexOf(")");
    const [state, ppid] = statRaw.slice(close + 1).trim().split(/\s+/);
    if (state === "Z" || state === "X" || state === "x") return null;
    const argv = cmdline.split("\0").filter((arg) => arg.length > 0);
    return { pid, ppid: Number(ppid), name: statRaw.slice(statRaw.indexOf("(") + 1, close), argv };
  } catch (error) {
    if (isGone(error)) return null; // Exited while the table was read.
    throw error;
  }
}

async function listLinuxProcesses(procRoot: string, uid: number | undefined): Promise<LocalProcess[]> {
  const pids = (await readdir(procRoot)).filter((name) => /^\d+$/.test(name)).map(Number);
  const found: LocalProcess[] = [];
  for (let i = 0; i < pids.length; i += PROC_READ_CONCURRENCY) {
    const batch = await Promise.all(pids.slice(i, i + PROC_READ_CONCURRENCY).map((pid) => readLinuxProcess(procRoot, pid, uid)));
    for (const entry of batch) if (entry) found.push(entry);
  }
  return found;
}

/** Parse `ps -o pid=,ppid=,uid=,stat=,ucomm=,args=`. `argv` is split on spaces, so only space-free arguments are exact. */
export function parseLocalProcesses(stdout: string, uid: number | undefined): LocalProcess[] {
  const found: LocalProcess[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    if (uid !== undefined && uid !== 0 && Number(match[3]) !== uid) continue;
    if (match[4]!.startsWith("Z")) continue;
    found.push({ pid: Number(match[1]), ppid: Number(match[2]), name: match[5]!, argv: match[6]!.split(/\s+/).filter(Boolean) });
  }
  return found;
}

/**
 * This user's live processes, read now (never from a cache). Throws when the process table can't be read: an empty
 * answer would otherwise read as "nothing is running".
 */
export async function listLocalProcesses(deps: LocalProcessDeps = {}): Promise<LocalProcess[]> {
  const platform = deps.platform ?? process.platform;
  const uid = "uid" in deps ? deps.uid : process.getuid?.();
  if (platform === "win32") throw new Error("Listing local processes is unsupported on win32");
  const processes =
    platform === "linux"
      ? await listLinuxProcesses(deps.procRoot ?? "/proc", uid)
      : parseLocalProcesses((await (deps.execFile ?? defaultExecFile)(PS_PATH, ["-ax", "-ww", "-o", "pid=,ppid=,uid=,stat=,ucomm=,args="])).stdout, uid);
  // This daemon is itself one of them, so an empty table is a failed read.
  if (processes.length === 0) throw new Error("The process table could not be read");
  return processes;
}

/** Working directory of a live process, or null when it can't be read. */
export async function readLocalProcessCwd(pid: number, deps: LocalProcessDeps = {}): Promise<string | null> {
  try {
    if ((deps.platform ?? process.platform) === "linux") return await readlink(join(deps.procRoot ?? "/proc", String(pid), "cwd"));
    const { stdout } = await (deps.execFile ?? defaultExecFile)(LSOF_PATH, ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
    return stdout.split("\n").find((line) => line.startsWith("n/"))?.slice(1) ?? null;
  } catch {
    return null;
  }
}

/** Environment of a live process (Linux only), or null when it can't be read. */
export async function readLocalProcessEnv(pid: number, deps: LocalProcessDeps = {}): Promise<Readonly<Record<string, string>> | null> {
  if ((deps.platform ?? process.platform) !== "linux") return null;
  try {
    const env: Record<string, string> = {};
    for (const entry of (await readFile(join(deps.procRoot ?? "/proc", String(pid), "environ"), "utf8")).split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return Object.keys(env).length > 0 ? env : null;
  } catch {
    return null;
  }
}
