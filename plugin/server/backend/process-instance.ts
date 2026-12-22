import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  LSTART_BODY,
  LSTART_RE,
  PS_PATH,
  PS_TIMEOUT_MS,
  sharedPsTableCache,
  type PsTableCacheLike,
  type PsTableGetOptions,
} from "./ps-table-cache.js";

export type ProcessInstanceErrorCode = "process_exited" | "probe_failed" | "invalid_pid" | "unsupported";

export class ProcessInstanceError extends Error {
  readonly code: ProcessInstanceErrorCode;
  constructor(code: ProcessInstanceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProcessInstanceError";
    this.code = code;
  }
}

/** Live local process metadata read directly from `/proc` (Linux) or targeted `ps -p` (macOS/POSIX). */
export interface LiveLocalProcess {
  pid: number;
  name: string;
  argv: string[];
  cmdline: string;
  instanceId: string;
}

const PS_LIVE_PROCESS_LINE_RE = new RegExp(`^(\\S+)\\s+(${LSTART_BODY})\\s+(\\S+)(?:\\s+(.*))?$`);

/** Freshness controls for macOS `ps`-backed process-identity reads (ignored on Linux `/proc`). */
export interface ProcessIdentityReadOptions {
  /**
   * Read the start time live instead of from the 500 ms shared macOS `ps` table: a per-pid `ps -o lstart= -p <pid>`,
   * or (when only a table cache is injected) a table scan that started after `startedAfter`.
   */
  fresh?: boolean;
  /**
   * With `fresh` and no per-pid reader: require a table scan that started strictly after this timestamp, on the
   * cache's monotonic clock (`monotonicNow` in ps-table-cache.ts). Keeps post-handshake verification off a scan that began before it.
   */
  startedAfter?: number;
}

/** Injectable seams so tests never spawn a process or read /proc. */
export interface ProcessIdentityDeps extends ProcessIdentityReadOptions {
  execFile: (file: string, args: string[], options: { timeout: number; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;
  readFile: (path: string, encoding: "utf8") => Promise<string>;
  platform: NodeJS.Platform;
  /** Shared macOS `ps` table cache (defaults to {@link sharedPsTableCache} when `execFile` is not overridden). Pass `null` to skip the cache. */
  psTableCache?: PsTableCacheLike | null;
  /** Whether `pid` exists right now (default: `kill(pid, 0)`, which sends no signal). Checked before a table-served id is returned. */
  processAlive?: (pid: number) => boolean;
}

const execFileAsync = promisify(execFile);

/** `kill(pid, 0)` delivers no signal; ESRCH means no such process, EPERM means it exists but belongs to another user. */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const defaultDeps: ProcessIdentityDeps = {
  execFile: async (file, args, options) => {
    const { stdout } = await execFileAsync(file, args, { ...options, encoding: "utf8" });
    return { stdout };
  },
  readFile: (path, encoding) => readFile(path, encoding),
  platform: process.platform,
};

function isMissingProcError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

function isTimeoutOrSignalError(error: unknown): boolean {
  const err = error as { killed?: unknown; signal?: unknown; code?: unknown } | null;
  return Boolean(err?.killed || err?.signal || err?.code === "ETIMEDOUT");
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `/proc/<pid>/stat` field 22 (starttime, clock ticks since boot). `comm` (field 2) is parenthesised and may hold spaces or parens. */
function linuxStartTime(stat: string): string {
  const close = stat.lastIndexOf(")");
  if (close < 0) throw new ProcessInstanceError("probe_failed", "malformed /proc stat: no comm terminator");
  // After the comm field: state is field 3, so starttime (field 22) is index 19.
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const start = fields[19];
  if (!start || !/^\d+$/.test(start)) throw new ProcessInstanceError("probe_failed", "malformed /proc stat: no start time");
  return start;
}

async function readPerPidLstart(
  pid: number,
  run: ProcessIdentityDeps["execFile"],
  explicitProcessAlive?: (pid: number) => boolean,
): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await run(PS_PATH, ["-o", "lstart=", "-p", String(pid)], {
      timeout: PS_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    }));
  } catch (error) {
    const code: ProcessInstanceErrorCode =
      explicitProcessAlive && !isTimeoutOrSignalError(error) && !explicitProcessAlive(pid)
        ? "process_exited"
        : "probe_failed";
    throw new ProcessInstanceError(code, errorMessageOf(error), { cause: error });
  }
  const start = stdout.trim();
  if (!start) {
    const code: ProcessInstanceErrorCode =
      explicitProcessAlive && !explicitProcessAlive(pid) ? "process_exited" : "probe_failed";
    throw new ProcessInstanceError(code, `ps returned no start time for pid ${pid}`);
  }
  if (!LSTART_RE.test(start)) {
    throw new ProcessInstanceError("probe_failed", `ps returned an unrecognised start time for pid ${pid}`);
  }
  return start;
}

/**
 * Identity of one process instance: `"<pid>@<start>"`. A reused pid has a different start time, so the id differs.
 * Throws on any failure, empty answer or unrecognised start time; an id is never guessed.
 *
 * Limits:
 * - macOS: reads `lstart` from the shared 500 ms `ps` table (falling back to per-pid `/bin/ps -o lstart= -p <pid>` on
 *   a miss or a failed scan), then confirms with `kill(pid, 0)` that the pid still exists. The table alone is not
 *   enough: validation must refuse a process that exited after the scan, as the old per-pid `ps` did. The remaining
 *   gap is a pid that exited and was reused within those 500 ms, the same risk class as `lstart`'s 1 s resolution
 *   (a pid reused within the same second is indistinguishable). `{ fresh: true }` skips the table and reads live.
 *   `lstart` also follows /etc/localtime, which `TZ` cannot override; a system timezone change makes live agents
 *   read as replaced, which fails safe.
 * - Linux: reads `/proc/<pid>/stat` directly and never spawns `ps` or touches the macOS table cache. The id is
 *   `pid@starttime-in-ticks-since-boot`, not stable across a reboot or across pid namespaces.
 * - A `ps` timeout or failure throws. Callers MUST treat a throw as "cannot validate, reject the prompt", never as
 *   "the process was replaced".
 */
export async function processInstanceId(pid: number, deps: Partial<ProcessIdentityDeps> = {}): Promise<string> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new ProcessInstanceError("invalid_pid", `invalid pid: ${pid}`);
  const platform = deps.platform ?? defaultDeps.platform;
  if (platform === "linux") {
    const read = deps.readFile ?? defaultDeps.readFile;
    let statRaw: string;
    try {
      statRaw = await read(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
      throw new ProcessInstanceError(
        isMissingProcError(error) ? "process_exited" : "probe_failed",
        errorMessageOf(error),
        { cause: error },
      );
    }
    const start = linuxStartTime(statRaw);
    return `${pid}@${start}`;
  }

  const cache: PsTableCacheLike | null =
    deps.psTableCache !== undefined
      ? deps.psTableCache
      : deps.execFile !== undefined
        ? null
        : sharedPsTableCache;
  const fallbackExec: ProcessIdentityDeps["execFile"] | null =
    deps.execFile ?? (deps.psTableCache === undefined ? defaultDeps.execFile : null);

  // A live read with a per-pid reader available never touches the table: one tiny `ps -p` beats a full `ps -ax` scan.
  if (cache && !(deps.fresh && fallbackExec)) {
    const cacheOptions: PsTableGetOptions = {};
    if (deps.fresh !== undefined) cacheOptions.fresh = deps.fresh;
    if (deps.startedAfter !== undefined) cacheOptions.startedAfter = deps.startedAfter;
    const { table } = await cache.get(cacheOptions);
    const cachedStart = table?.lstartByPid.get(pid);
    // The parser only stores validated lstarts; this guards injected PsTableCacheLike implementations.
    if (cachedStart !== undefined && LSTART_RE.test(cachedStart)) {
      if (!(deps.processAlive ?? pidExists)(pid)) {
        throw new ProcessInstanceError("process_exited", `process ${pid} is no longer running`);
      }
      return `${pid}@${cachedStart}`;
    }
    if (!fallbackExec) {
      if (!table) throw new ProcessInstanceError("probe_failed", `ps table scan failed for pid ${pid}`);
      if (cachedStart === undefined || !cachedStart.trim()) {
        const code: ProcessInstanceErrorCode =
          deps.processAlive && !deps.processAlive(pid) ? "process_exited" : "probe_failed";
        throw new ProcessInstanceError(code, `ps returned no start time for pid ${pid}`);
      }
      throw new ProcessInstanceError("probe_failed", `ps returned an unrecognised start time for pid ${pid}`);
    }
  }

  const processAlive = deps.processAlive ?? (deps.execFile === undefined ? pidExists : undefined);
  const start = await readPerPidLstart(pid, fallbackExec ?? defaultDeps.execFile, processAlive);
  return `${pid}@${start}`;
}

/**
 * Inspect a single live local process directly from the OS (never via `sharedPsTableCache`).
 * Throws on invalid PID, zombie/dead process, missing/empty cmdline, malformed output, or unsupported platform.
 */
export async function readLiveLocalProcess(
  pid: number,
  deps: Partial<ProcessIdentityDeps> = {},
): Promise<LiveLocalProcess> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new ProcessInstanceError("invalid_pid", `invalid pid: ${pid}`);
  const platform = deps.platform ?? defaultDeps.platform;
  if (platform === "win32") {
    throw new ProcessInstanceError("unsupported", `live local process inspection is unsupported on win32 (pid ${pid})`);
  }

  if (platform === "linux") {
    const read = deps.readFile ?? defaultDeps.readFile;
    let stat: string;
    let rawCmdline: string;
    try {
      [stat, rawCmdline] = await Promise.all([
        read(`/proc/${pid}/stat`, "utf8"),
        read(`/proc/${pid}/cmdline`, "utf8"),
      ]);
    } catch (error) {
      throw new ProcessInstanceError(
        isMissingProcError(error) ? "process_exited" : "probe_failed",
        errorMessageOf(error),
        { cause: error },
      );
    }
    const open = stat.indexOf("(");
    const close = stat.lastIndexOf(")");
    if (open < 0 || close <= open) {
      throw new ProcessInstanceError("probe_failed", `malformed /proc stat for pid ${pid}: missing comm`);
    }
    const comm = stat.slice(open + 1, close);
    if (!comm) {
      throw new ProcessInstanceError("probe_failed", `malformed /proc stat for pid ${pid}: empty comm`);
    }
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    const state = fields[0];
    if (!state || state === "Z" || state === "X" || state === "x") {
      throw new ProcessInstanceError("process_exited", `process ${pid} is not alive (state ${state ?? "missing"})`);
    }
    const starttime = fields[19];
    if (!starttime || !/^\d+$/.test(starttime)) {
      throw new ProcessInstanceError("probe_failed", `malformed /proc stat for pid ${pid}: no start time`);
    }
    const argv = rawCmdline.split("\0");
    while (argv.length > 0 && argv[argv.length - 1] === "") argv.pop();
    if (argv.length === 0) {
      throw new ProcessInstanceError("probe_failed", `empty /proc cmdline for pid ${pid}`);
    }
    return {
      pid,
      name: comm,
      argv,
      cmdline: argv.join(" "),
      instanceId: `${pid}@${starttime}`,
    };
  }

  const run = deps.execFile ?? defaultDeps.execFile;
  let stdout: string;
  try {
    ({ stdout } = await run(PS_PATH, ["-ww", "-p", String(pid), "-o", "stat=,lstart=,ucomm=,args="], {
      timeout: PS_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    }));
  } catch (error) {
    const code: ProcessInstanceErrorCode =
      deps.processAlive && !isTimeoutOrSignalError(error) && !deps.processAlive(pid)
        ? "process_exited"
        : "probe_failed";
    throw new ProcessInstanceError(code, errorMessageOf(error), { cause: error });
  }
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== 1) {
    throw new ProcessInstanceError("probe_failed", `ps returned unexpected output for pid ${pid}`);
  }
  const match = PS_LIVE_PROCESS_LINE_RE.exec(lines[0]!);
  if (!match) {
    throw new ProcessInstanceError("probe_failed", `ps returned an unrecognised process line for pid ${pid}`);
  }
  const stat = match[1]!;
  const lstart = match[2]!;
  const ucomm = match[3]!;
  const cmdline = (match[4] ?? "").trim();
  if (stat.startsWith("Z")) {
    throw new ProcessInstanceError("process_exited", `process ${pid} is a zombie (stat ${stat})`);
  }
  if (!cmdline) {
    throw new ProcessInstanceError("probe_failed", `ps returned empty args for pid ${pid}`);
  }
  return {
    pid,
    name: ucomm,
    argv: cmdline.split(/\s+/),
    cmdline,
    instanceId: `${pid}@${lstart}`,
  };
}
