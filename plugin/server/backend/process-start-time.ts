import { readFile } from "node:fs/promises";
import { LSTART_RE, sharedPsTableCache, type PsTableCacheLike } from "./ps-table-cache.js";

const DEFAULT_LINUX_CLK_TCK = 100;

const MONTHS: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const LSTART_PARTS_RE =
  /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/;

/**
 * Strictly parse C-locale `ps -o lstart=` (e.g. `"Thu Oct  3 22:13:44 2026"`) into local epoch milliseconds.
 * Returns `null` on unrecognised formats or calendar rollover (e.g. Feb 30).
 */
export function parsePsLstartToMs(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!LSTART_RE.test(trimmed)) return null;
  const match = LSTART_PARTS_RE.exec(trimmed);
  if (!match) return null;
  const month = MONTHS[match[1]!];
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4]);
  const second = Number(match[5]);
  const year = Number(match[6]);
  if (month === undefined || hour > 23 || minute > 59 || second > 59 || day < 1 || day > 31) return null;
  const dt = new Date(year, month, day, hour, minute, second, 0);
  if (
    dt.getFullYear() !== year ||
    dt.getMonth() !== month ||
    dt.getDate() !== day ||
    dt.getHours() !== hour ||
    dt.getMinutes() !== minute ||
    dt.getSeconds() !== second
  ) {
    return null;
  }
  const ms = dt.getTime();
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/** Parse Linux `/proc/stat` `btime <unix_seconds>` (boot time in Unix epoch seconds). */
export function parseLinuxBootTimeSec(procStatRaw: string): number | null {
  for (const line of procStatRaw.split("\n")) {
    const match = /^btime\s+(\d+)\s*$/.exec(line.trim());
    if (match) {
      const sec = Number(match[1]);
      return Number.isSafeInteger(sec) && sec > 0 ? sec : null;
    }
  }
  return null;
}

/** Parse `/proc/<pid>/stat` field 22 (`starttime` in clock ticks since boot). */
export function parseLinuxStartTimeTicks(pidStatRaw: string): number | null {
  const close = pidStatRaw.lastIndexOf(")");
  if (close < 0) return null;
  const fields = pidStatRaw.slice(close + 1).trim().split(/\s+/);
  const raw = fields[19];
  if (!raw || !/^\d+$/.test(raw)) return null;
  const ticks = Number(raw);
  return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null;
}

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ProcessStartTimeDeps {
  platform?: NodeJS.Platform;
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
  psTableCache?: PsTableCacheLike;
  processAlive?: (pid: number) => boolean;
  clkTck?: number;
}

let cachedLinuxBootTimeSec: number | null = null;

/**
 * Read a live local process's start time in Unix epoch milliseconds.
 * - Linux: `/proc/<pid>/stat` field 22 + cached `/proc/stat` `btime` (zero subprocesses).
 * - macOS/POSIX: reuses `sharedPsTableCache`'s `lstart` (already scanned during tmux polling) + `kill(pid, 0)`.
 * - Fail-closed: returns `null` on invalid PID, unsupported platform, exited process, or read error. Never throws.
 * - Callers MUST NOT call this with a remote pane's PID.
 */
export async function readLocalProcessStartTimeMs(
  pid: number,
  deps: ProcessStartTimeDeps = {},
): Promise<number | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return null;

  if (platform === "linux") {
    const read = deps.readFile ?? ((p: string, enc: "utf8") => readFile(p, enc));
    const clkTck = deps.clkTck ?? DEFAULT_LINUX_CLK_TCK;
    if (!Number.isFinite(clkTck) || clkTck <= 0) return null;
    try {
      let btimeSec = deps.readFile ? null : cachedLinuxBootTimeSec;
      if (btimeSec === null) {
        btimeSec = parseLinuxBootTimeSec(await read("/proc/stat", "utf8"));
        if (btimeSec === null) return null;
        if (!deps.readFile) cachedLinuxBootTimeSec = btimeSec;
      }
      const statRaw = await read(`/proc/${pid}/stat`, "utf8");
      const ticks = parseLinuxStartTimeTicks(statRaw);
      if (ticks === null) return null;
      const ms = btimeSec * 1000 + Math.floor((ticks / clkTck) * 1000);
      return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
    } catch {
      return null;
    }
  }

  const cache = deps.psTableCache ?? sharedPsTableCache;
  const isAlive = deps.processAlive ?? defaultProcessAlive;
  try {
    const first = await cache.get();
    let lstart = first.table?.lstartByPid.get(pid);
    if (lstart === undefined && first.fromCache) {
      const refreshed = await cache.get({ fresh: true });
      lstart = refreshed.table?.lstartByPid.get(pid);
    }
    if (!lstart || !isAlive(pid)) return null;
    return parsePsLstartToMs(lstart);
  } catch {
    return null;
  }
}
