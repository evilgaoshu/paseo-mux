import { execFile } from "node:child_process";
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
// `lstart=` sits right after the single-token columns, so its position is fixed: a `ucomm` with a space (`Code Helper`)
// can never shift it, and a date inside `args` can never be taken for it. Such a `ucomm` splits into name + args, as
// before the table carried lstart.
export const PS_TABLE_ARGS = ["-ax", "-ww", "-o", "pid=,pgid=,tpgid=,stat=,tty=,lstart=,ucomm=,args="];

const LSTART_BODY =
  "(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \\d]\\d \\d\\d:\\d\\d:\\d\\d \\d{4}";

/** C-locale `ps -o lstart=`: `Thu Oct 30 22:13:44 2026` (day space-padded). Anything else (e.g. `?` for a process ps cannot inspect) is not an identity. */
export const LSTART_RE = new RegExp(`^${LSTART_BODY}$`);

const PS_TABLE_LINE_RE = new RegExp(
  `^(\\d+)\\s+(\\d+)\\s+(-?\\d+)\\s+(\\S+)\\s+(\\S+)\\s+(${LSTART_BODY})\\s+(\\S+)(?:\\s+(.*))?$`,
);
// A row whose lstart ps reports as a one-token placeholder (`-`/`?`) still names a pane process: keep it for pane
// inspection, never for identity. Any other malformed lstart leaves the ucomm/args boundary unknown, so the row is dropped.
const PS_TABLE_LINE_NO_LSTART_RE = /^(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+[-?]\s+(\S+)(?:\s+(.*))?$/;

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

export interface PsTableEntry {
  pid: number;
  pgid: number;
  tpgid: number;
  stat: string;
  ttyKey: string;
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

/** Parse `ps -ax -ww -o pid=,pgid=,tpgid=,stat=,tty=,lstart=,ucomm=,args=` output into shared pid/pgrp/tty/lstart indices. */
export function parsePsTableOutput(stdout: string, at = 0): PsTable {
  const byPid = new Map<number, PsTableEntry>();
  const byPgrp = new Map<number, PsTableEntry[]>();
  const byTty = new Map<string, PsTableEntry[]>();
  const lstartByPid = new Map<number, string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const full = PS_TABLE_LINE_RE.exec(line);
    const match = full ?? PS_TABLE_LINE_NO_LSTART_RE.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const pgid = Number(match[2]);
    const tpgid = Number(match[3]);
    const stat = match[4]!;
    const ttyRaw = match[5]!;
    const lstart = full ? match[6]! : null;
    const comm = full ? match[7]! : match[6]!;
    const rawArgs = full ? match[8] : match[7];
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(pgid) ||
      pgid < 0 ||
      !Number.isSafeInteger(tpgid)
    ) {
      continue;
    }
    if (lstart !== null) lstartByPid.set(pid, lstart);
    const ttyKey = normalizePsTty(ttyRaw);
    // Only processes attached to a controlling terminal can occupy a tmux pane; skipping `?`/`??`
    // also ignores background daemons and GUI apps in the pane-inspection indices.
    if (!ttyKey) continue;
    const argsStr = (rawArgs ?? "").trim();
    const argv = argsStr ? argsStr.split(/\s+/) : [comm];
    const entry: PsTableEntry = {
      pid,
      pgid,
      tpgid,
      stat,
      ttyKey,
      lstart,
      process: {
        pid,
        name: comm,
        argv0: argv[0] ?? comm,
        argv,
        cmdline: argsStr || comm,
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
  return { byPid, byPgrp, byTty, lstartByPid, at };
}

async function scanPsTable(deps: PsTableCacheDeps): Promise<PsTable | null> {
  try {
    const { stdout } = await deps.execFile(
      PS_PATH,
      PS_TABLE_ARGS,
      { timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } },
    );
    const table = parsePsTableOutput(stdout, deps.now());
    return table.byPid.size > 0 || table.lstartByPid.size > 0 ? table : null;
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

/** Module-level shared cache so tmux pane inspection and `processInstanceId` share macOS `ps` scans. */
export const sharedPsTableCache = new PsTableCache();
