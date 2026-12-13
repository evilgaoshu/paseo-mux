import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";
import { promisify } from "node:util";
import type { PaneProcessInfoProcess } from "./protocol.js";

const execFileAsync = promisify(execFile);

export const PS_PATH = "/bin/ps";
export const PS_TIMEOUT_MS = 2000;
export const PS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** One `ps -axww` table serves every tmux pane and process-identity lookup within this window. */
export const PS_TABLE_TTL_MS = 500;
// `ucomm` (the executable's basename) rather than `comm`: macOS `comm` is the full executable path, and a path with
// a space (`~/Library/Application Support/...`) would bleed into `args` and shift argv. Linux procps maps both to comm.
// `ppid=` and `etime=` are single non-space tokens right before `lstart=`, so `lstart=` stays at a fixed position:
// a `ucomm` with a space (`Code Helper`) can never shift it, and a date inside `args` can never be taken for it.
// Such a `ucomm` splits into name + args, as before the table carried lstart.
export const PS_TABLE_ARGS = [
  "-ax",
  "-ww",
  "-o",
  "pid=,ppid=,pgid=,tpgid=,stat=,tty=,etime=,lstart=,ucomm=,args=",
];

const ETIME_BODY = "(?:(?:\\d+-)?(?:\\d+:)?\\d+:\\d{2}|[-?])";

export const LSTART_BODY =
  "(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \\d]\\d \\d\\d:\\d\\d:\\d\\d \\d{4}";

/** C-locale `ps -o lstart=`: `Thu Oct 30 22:13:44 2026` (day space-padded). Anything else (e.g. `?` for a process ps cannot inspect) is not an identity. */
export const LSTART_RE = new RegExp(`^${LSTART_BODY}$`);

const PS_TABLE_LINE_RE = new RegExp(
  `^(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(-?\\d+)\\s+(\\S+)\\s+(\\S+)\\s+(${ETIME_BODY})\\s+(${LSTART_BODY})\\s+(\\S+)(?:\\s+(.*))?$`,
);
// A row whose lstart ps reports as a one-token placeholder (`-`/`?`) still names a pane process: keep it for pane
// inspection, never for identity. Any other malformed lstart leaves the ucomm/args boundary unknown, so the row is dropped.
const PS_TABLE_LINE_NO_LSTART_RE = new RegExp(
  `^(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(-?\\d+)\\s+(\\S+)\\s+(\\S+)\\s+(${ETIME_BODY})\\s+[-?]\\s+(\\S+)(?:\\s+(.*))?$`,
);

/** Monotonic milliseconds for TTLs and scan ordering: a wall-clock step must never make an old scan look new. */
export const monotonicNow = (): number => performance.now();

export type PsTableExecFile = (
  file: string,
  args: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string }>;

export interface PsTableCacheDeps {
  execFile: PsTableExecFile;
  now: () => number;
}

const defaultDeps: PsTableCacheDeps = {
  execFile: async (file, args, options) => {
    const { stdout } = await execFileAsync(file, args, {
      ...options,
      encoding: "utf8",
      maxBuffer: PS_MAX_BUFFER_BYTES,
    });
    return { stdout };
  },
  now: monotonicNow,
};

/** Normalize tmux/ps tty names so `/dev/ttys003`, `ttys003`, and macOS `ps`'s `s003` share one key. */
export function normalizePsTty(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\/dev\//, "");
  if (!trimmed || trimmed === "?" || trimmed === "??" || trimmed === "-") return null;
  const macShort = /^tty(s\d+)$/.exec(trimmed);
  return macShort ? macShort[1]! : trimmed;
}

/**
 * Convert a `ps`/tmux/Rex tty name (`s003`, `ttys003`, `/dev/ttys003`, `pts/4`, `/dev/pts/4`, `tty1`)
 * into the canonical `/dev/...` device path used by `tmux` (`#{pane_tty}`), Linux `/proc/<pid>/fd/0`,
 * and `composite.ts` cross-backend deduplication.
 */
export function canonicalTtyDevicePath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const key = normalizePsTty(raw);
  if (!key) return null;
  if (/^s\d+$/.test(key)) return `/dev/tty${key}`;
  return `/dev/${key}`;
}

/**
 * Parse POSIX `ps -o etime=` elapsed wall-clock time (`mm:ss`, `hh:mm:ss`, `dd-hh:mm:ss`) into seconds.
 * Returns `null` for placeholders (`-`, `?`) or malformed strings.
 */
export function parsePsEtime(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "-" || trimmed === "?") return null;

  const daysMatch = /^(\d+)-(\d{1,2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (daysMatch) {
    const days = Number(daysMatch[1]);
    const hours = Number(daysMatch[2]);
    const mins = Number(daysMatch[3]);
    const secs = Number(daysMatch[4]);
    if (hours >= 24 || mins >= 60 || secs >= 60) return null;
    const total = days * 86_400 + hours * 3_600 + mins * 60 + secs;
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  }

  const hoursMatch = /^(\d+):(\d{2}):(\d{2})$/.exec(trimmed);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    const mins = Number(hoursMatch[2]);
    const secs = Number(hoursMatch[3]);
    if (mins >= 60 || secs >= 60) return null;
    const total = hours * 3_600 + mins * 60 + secs;
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  }

  const minsMatch = /^(\d+):(\d{2})$/.exec(trimmed);
  if (minsMatch) {
    const mins = Number(minsMatch[1]);
    const secs = Number(minsMatch[2]);
    if (secs >= 60) return null;
    const total = mins * 60 + secs;
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
  }

  return null;
}

/** Lightweight process-tree node recorded for every parsed process (including detached `??`/`?` processes). */
export interface PsProcessNode {
  pid: number;
  ppid: number;
  stat: string;
  elapsedSec: number | null;
  comm: string;
  argv: string[];
  cmdline: string;
}

export interface PsTableEntry {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  stat: string;
  ttyKey: string;
  elapsedSec: number | null;
  /** Validated C-locale `lstart` string (e.g. `Thu Oct  3 22:13:44 2026`), or null when ps reported none. */
  lstart: string | null;
  process: PaneProcessInfoProcess;
}

export interface PsTable {
  byPid: Map<number, PsTableEntry>;
  byPgrp: Map<number, PsTableEntry[]>;
  /** Foreground (`stat` containing `+`) processes grouped by normalized tty key. */
  byTty: Map<string, PsTableEntry[]>;
  /** Validated C-locale `lstart` for every parsed pid, including detached (`??`) processes. */
  lstartByPid: Map<number, string>;
  /** Every parsed process (including detached `??`/`?` processes) keyed by pid. */
  allByPid: Map<number, PsProcessNode>;
  /** Every parsed process (including detached `??`/`?` processes) grouped by parent pid. */
  childrenByPpid: Map<number, PsProcessNode[]>;
  at: number;
}

export interface PsTableGetOptions {
  /** Bypass the 500 ms cached table and read from an in-flight or newly started scan. */
  fresh?: boolean;
  /**
   * Require the scan to have started strictly after this timestamp, on the cache's monotonic clock (`deps.now()`).
   * Neither a cached table nor an in-flight scan started at or before `startedAfter` is reused.
   */
  startedAfter?: number;
}

export interface PsTableResult {
  table: PsTable | null;
  fromCache: boolean;
}

export interface PsTableCacheLike {
  get(options?: PsTableGetOptions): Promise<PsTableResult>;
}

/** Parse `ps -ax -ww -o pid=,ppid=,pgid=,tpgid=,stat=,tty=,etime=,lstart=,ucomm=,args=` output into shared indices. */
export function parsePsTableOutput(stdout: string, at = 0): PsTable {
  const byPid = new Map<number, PsTableEntry>();
  const byPgrp = new Map<number, PsTableEntry[]>();
  const byTty = new Map<string, PsTableEntry[]>();
  const lstartByPid = new Map<number, string>();
  const allByPid = new Map<number, PsProcessNode>();
  const childrenByPpid = new Map<number, PsProcessNode[]>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const full = PS_TABLE_LINE_RE.exec(line);
    const match = full ?? PS_TABLE_LINE_NO_LSTART_RE.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    const tpgid = Number(match[4]);
    const stat = match[5]!;
    const ttyRaw = match[6]!;
    const etimeRaw = match[7]!;
    const lstart = full ? match[8]! : null;
    const comm = full ? match[9]! : match[8]!;
    const rawArgs = full ? match[10] : match[9];
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0 ||
      !Number.isSafeInteger(pgid) ||
      pgid < 0 ||
      !Number.isSafeInteger(tpgid)
    ) {
      continue;
    }
    if (lstart !== null) lstartByPid.set(pid, lstart);
    const elapsedSec = parsePsEtime(etimeRaw);
    const argsStr = (rawArgs ?? "").trim();
    const argv = argsStr ? argsStr.split(/\s+/) : [comm];
    const cmdline = argsStr || comm;
    const node: PsProcessNode = {
      pid,
      ppid,
      stat,
      elapsedSec,
      comm,
      argv,
      cmdline,
    };
    allByPid.set(pid, node);
    const siblings = childrenByPpid.get(ppid);
    if (siblings) siblings.push(node);
    else childrenByPpid.set(ppid, [node]);

    const ttyKey = normalizePsTty(ttyRaw);
    // Only processes attached to a controlling terminal can occupy a tmux pane; skipping `?`/`??`
    // also ignores background daemons and GUI apps in the pane-inspection indices.
    if (!ttyKey) continue;
    const entry: PsTableEntry = {
      pid,
      ppid,
      pgid,
      tpgid,
      stat,
      ttyKey,
      elapsedSec,
      lstart,
      process: {
        pid,
        name: comm,
        argv0: argv[0] ?? comm,
        argv,
        cmdline,
        cwd: null,
      },
    };
    byPid.set(pid, entry);
    const group = byPgrp.get(pgid);
    if (group) group.push(entry);
    else byPgrp.set(pgid, [entry]);
    if (stat.includes("+")) {
      const ttyGroup = byTty.get(ttyKey);
      if (ttyGroup) ttyGroup.push(entry);
      else byTty.set(ttyKey, [entry]);
    }
  }
  return { byPid, byPgrp, byTty, lstartByPid, allByPid, childrenByPpid, at };
}

async function scanPsTable(deps: PsTableCacheDeps): Promise<PsTable | null> {
  try {
    const { stdout } = await deps.execFile(
      PS_PATH,
      PS_TABLE_ARGS,
      { timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } },
    );
    const table = parsePsTableOutput(stdout, deps.now());
    return table.allByPid.size > 0 ? table : null;
  } catch {
    return null;
  }
}

interface InflightScan {
  seq: number;
  startedAt: number;
  promise: Promise<PsTable | null>;
}

/** Shares one in-flight / recent `ps -axww` scan between tmux pane inspection and process-identity reads on non-Linux hosts. */
export class PsTableCache implements PsTableCacheLike {
  private readonly deps: PsTableCacheDeps;
  private table: PsTable | null = null;
  private tableStartedAt = -Infinity;
  private latestCompletedSeq = 0;
  private nextSeq = 0;
  private inflight: InflightScan | null = null;

  constructor(overrides: Partial<PsTableCacheDeps> = {}) {
    this.deps = { ...defaultDeps, ...overrides };
  }

  /**
   * A table at most {@link PS_TABLE_TTL_MS} old, or a fresh scan when `fresh` or `startedAfter` requires one.
   * When `startedAfter` is set, an in-flight scan is joined only if it started strictly after `startedAfter`.
   */
  get(options: PsTableGetOptions = {}): Promise<PsTableResult> {
    const { fresh = false, startedAfter } = options;
    const now = this.deps.now();
    if (
      !fresh &&
      this.table &&
      now - this.table.at <= PS_TABLE_TTL_MS &&
      (startedAfter === undefined || this.tableStartedAt > startedAfter)
    ) {
      return Promise.resolve({ table: this.table, fromCache: true });
    }
    if (this.inflight && (startedAfter === undefined || this.inflight.startedAt > startedAfter)) {
      return this.inflight.promise.then((table) => ({ table, fromCache: false }));
    }
    const seq = ++this.nextSeq;
    const startedAt = now;
    const promise = scanPsTable(this.deps).then(
      (table) => {
        if (seq > this.latestCompletedSeq) {
          this.latestCompletedSeq = seq;
          this.table = table;
          this.tableStartedAt = startedAt;
        }
        if (this.inflight?.seq === seq) {
          this.inflight = null;
        }
        return table;
      },
      () => {
        if (this.inflight?.seq === seq) {
          this.inflight = null;
        }
        return null;
      },
    );
    this.inflight = { seq, startedAt, promise };
    return promise.then((table) => ({ table, fromCache: false }));
  }
}

/** Module-level shared cache so tmux pane inspection, `processInstanceId`, herdr-core, and Rex share macOS `ps` scans. */
export const sharedPsTableCache = new PsTableCache();

/**
 * Look up a live local process in a shared `PsTableCache` by PID, rescanning once if a cached
 * snapshot predates the process (i.e. the PID was absent from both `byPid` and `lstartByPid`).
 */
export async function lookupPsTableEntryByPid(
  pid: number,
  cache: PsTableCacheLike = sharedPsTableCache,
): Promise<PsTableEntry | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const first = await cache.get();
  if (!first.table) return null;
  const hit = first.table.byPid.get(pid);
  if (hit) return hit;
  // If `pid` was seen in `lstartByPid` or `allByPid` without a controlling tty (`??`), a rescan won't invent one.
  if (!first.fromCache || first.table.lstartByPid.has(pid) || first.table.allByPid.has(pid)) return null;
  const refreshed = await cache.get({ fresh: true });
  return refreshed.table?.byPid.get(pid) ?? null;
}

export interface ResolveLocalTtyDeps {
  platform?: NodeJS.Platform;
  readlink?: (path: string) => Promise<string>;
  psTableCache?: PsTableCacheLike;
}

/**
 * Resolve the canonical controlling TTY device path (`/dev/pts/N`, `/dev/ttysNNN`, `/dev/ttyN`)
 * for a local PID:
 * - Linux: reads `/proc/<pid>/fd/0` first; if unreadable (non-ENOENT/ESRCH) or redirected away from a TTY,
 *   falls back to `sharedPsTableCache`.
 * - macOS & other POSIX: reuses `sharedPsTableCache` (`ps -ax -ww`) so herdr-core, Rex, and tmux share scans.
 * - Windows: returns `null`.
 */
export async function resolveLocalProcessTty(pid: number, deps: ResolveLocalTtyDeps = {}): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return null;

  if (platform === "linux") {
    const readLinkFn = deps.readlink ?? readlink;
    try {
      const target = await readLinkFn(`/proc/${pid}/fd/0`);
      if (target.startsWith("/dev/pts/") || target.startsWith("/dev/tty")) {
        return canonicalTtyDevicePath(target);
      }
      // fd/0 points to a pipe/socket/file (not a tty): fall back to controlling tty from `ps`.
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // Process does not exist or fd/0 is absent: avoid spawning `ps` on Linux for a missing PID.
      if (code === "ENOENT" || code === "ESRCH") return null;
    }
  }

  const entry = await lookupPsTableEntryByPid(pid, deps.psTableCache ?? sharedPsTableCache);
  return entry ? canonicalTtyDevicePath(entry.ttyKey) : null;
}
