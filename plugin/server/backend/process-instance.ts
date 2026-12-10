import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  LSTART_RE,
  PS_PATH,
  PS_TIMEOUT_MS,
  sharedPsTableCache,
  type PsTableCacheLike,
  type PsTableGetOptions,
} from "./ps-table-cache.js";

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
function pidExists(pid: number): boolean {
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

/** `/proc/<pid>/stat` field 22 (starttime, clock ticks since boot). `comm` (field 2) is parenthesised and may hold spaces or parens. */
function linuxStartTime(stat: string): string {
  const close = stat.lastIndexOf(")");
  if (close < 0) throw new Error("malformed /proc stat: no comm terminator");
  // After the comm field: state is field 3, so starttime (field 22) is index 19.
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const start = fields[19];
  if (!start || !/^\d+$/.test(start)) throw new Error("malformed /proc stat: no start time");
  return start;
}

async function readPerPidLstart(pid: number, run: ProcessIdentityDeps["execFile"]): Promise<string> {
  const { stdout } = await run(PS_PATH, ["-o", "lstart=", "-p", String(pid)], {
    timeout: PS_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C" },
  });
  const start = stdout.trim();
  if (!start) throw new Error(`ps returned no start time for pid ${pid}`);
  if (!LSTART_RE.test(start)) throw new Error(`ps returned an unrecognised start time for pid ${pid}`);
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
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`invalid pid: ${pid}`);
  const platform = deps.platform ?? defaultDeps.platform;
  if (platform === "linux") {
    const read = deps.readFile ?? defaultDeps.readFile;
    const start = linuxStartTime(await read(`/proc/${pid}/stat`, "utf8"));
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
      if (!(deps.processAlive ?? pidExists)(pid)) throw new Error(`process ${pid} is no longer running`);
      return `${pid}@${cachedStart}`;
    }
    if (!fallbackExec) {
      if (!table) throw new Error(`ps table scan failed for pid ${pid}`);
      if (cachedStart === undefined || !cachedStart.trim()) throw new Error(`ps returned no start time for pid ${pid}`);
      throw new Error(`ps returned an unrecognised start time for pid ${pid}`);
    }
  }

  const start = await readPerPidLstart(pid, fallbackExec ?? defaultDeps.execFile);
  return `${pid}@${start}`;
}
