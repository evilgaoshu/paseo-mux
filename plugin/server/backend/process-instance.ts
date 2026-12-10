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
  /** Bypass the 500 ms shared macOS `ps` table cache. */
  fresh?: boolean;
  /**
   * Require a macOS `ps` scan that started strictly after this timestamp (`now()`).
   * Prevents post-handshake verification from joining an in-flight scan that began before the handshake started.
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
}

const execFileAsync = promisify(execFile);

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
 * - macOS: reads from the shared 500 ms `ps` table cache (falling back to per-pid `/bin/ps -o lstart= -p <pid>` on
 *   a cache miss or scan failure). Staleness of up to 500 ms is acceptable because macOS `lstart` already has 1 s
 *   resolution (a pid reused within the same second is indistinguishable); callers needing a live post-event check
 *   (such as post-handshake verification) pass `{ fresh: true, startedAfter }`. `lstart` also follows
 *   /etc/localtime, which `TZ` cannot override; a system timezone change makes live agents read as replaced, which
 *   fails safe.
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

  if (cache) {
    const cacheOptions: PsTableGetOptions = {};
    if (deps.fresh !== undefined) cacheOptions.fresh = deps.fresh;
    if (deps.startedAfter !== undefined) cacheOptions.startedAfter = deps.startedAfter;
    const { table } = await cache.get(cacheOptions);
    if (table) {
      const cachedStart = table.lstartByPid.get(pid);
      if (cachedStart !== undefined) {
        if (LSTART_RE.test(cachedStart)) return `${pid}@${cachedStart}`;
        if (!fallbackExec) {
          if (!cachedStart.trim()) throw new Error(`ps returned no start time for pid ${pid}`);
          throw new Error(`ps returned an unrecognised start time for pid ${pid}`);
        }
      }
    }
    if (!fallbackExec) {
      if (!table) throw new Error(`ps table scan failed for pid ${pid}`);
      throw new Error(`ps returned no start time for pid ${pid}`);
    }
  }

  const start = await readPerPidLstart(pid, fallbackExec ?? defaultDeps.execFile);
  return `${pid}@${start}`;
}
