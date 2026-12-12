import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";
import type { BlockingSubprocess } from "../../shared/rpc.js";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "./protocol.js";
import { stripAnsi } from "./shell-quote.js";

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

// ---------------------------------------------------------------------------
// Blocking-subprocess diagnostics (display-only; never used for control flow)
// ---------------------------------------------------------------------------

const MAX_SUBPROCESS_LABEL_LEN = 60;
const MAX_SUBCOMMAND_TOKEN_LEN = 24;
const MAX_MODULE_TOKEN_LEN = 32;
const MAX_DESCENDANT_NODES = 512;
const LINUX_PROC_DEADLINE_MS = 2000;
const LINUX_PROC_CONCURRENCY = 64;
const DEFAULT_LINUX_CLK_TCK = 100;

/** Interactive/wrapper shells skipped when they have at least one live non-zombie child. */
const SHELL_WRAPPER_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "ash",
  "csh",
  "tcsh",
]);

/** Extended command shell set used when distinguishing shell leaders from agent processes. */
const FOREGROUND_SHELL_NAMES = new Set([
  ...SHELL_WRAPPER_NAMES,
  "nu",
  "pwsh",
  "xonsh",
  "elvish",
]);

/** First-position subcommands that take a second safe sub-action/script token (e.g. `npm run build`, `docker compose up`). */
const TWO_TOKEN_SUBCOMMANDS = new Set([
  "run",
  "exec",
  "compose",
  "script",
  "task",
  "dlx",
]);

/** Executables whose first two non-flag tokens are safe command+subcommand pairs (e.g. `npx vitest run`). */
const TWO_TOKEN_RUNNERS = new Set([
  "npx",
  "pnpx",
  "bunx",
  "uvx",
]);

const MODULE_FLAG_EXECUTABLES_RE = /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*|uv|node|deno|bun)$/i;
const SAFE_SUBCOMMAND_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]*(?::[A-Za-z][A-Za-z0-9._-]*)?$/;
const SAFE_MODULE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

function sanitizeDisplayToken(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return stripAnsi(raw).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}

function executableBasename(raw: string): string {
  const cleaned = sanitizeDisplayToken(raw);
  if (!cleaned) return "";
  const segments = cleaned.split(/[/\\]/).filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  return last.replace(/^-+/, "").trim();
}

function isShellWrapperName(comm: string): boolean {
  return SHELL_WRAPPER_NAMES.has(executableBasename(comm).toLowerCase());
}

function isForegroundShellName(comm: string): boolean {
  return FOREGROUND_SHELL_NAMES.has(executableBasename(comm).toLowerCase());
}

function isZombieStat(stat: string): boolean {
  return stat.trimStart().startsWith("Z");
}

function isUnsafeArgToken(token: string): boolean {
  if (!token || token.startsWith("-")) return true;
  if (
    token.includes("/") ||
    token.includes("\\") ||
    token.includes("~") ||
    token.includes("=") ||
    token.includes("://")
  ) {
    return true;
  }
  return false;
}

function isSafeSubcommandToken(token: string): boolean {
  if (isUnsafeArgToken(token)) return false;
  if (token.length > MAX_SUBCOMMAND_TOKEN_LEN) return false;
  return SAFE_SUBCOMMAND_TOKEN_RE.test(token);
}

function isSafeModuleToken(token: string): boolean {
  if (isUnsafeArgToken(token)) return false;
  if (token.length > MAX_MODULE_TOKEN_LEN) return false;
  return SAFE_MODULE_TOKEN_RE.test(token);
}

/**
 * Format a privacy-safe, display-only short label (at most 60 chars, ANSI/control chars stripped) for a
 * blocking subprocess: executable basename plus at most 1-2 safe subcommand tokens (or `-m <module>` for
 * python/node-like module invocations). Never includes flags, paths, `KEY=VAL`, URLs, or arbitrary args.
 */
export function formatSubprocessCommand(comm: string, argv?: readonly string[] | null): string {
  const execName = executableBasename(comm) || executableBasename(argv?.[0] ?? "");
  if (!execName) return "subprocess";

  const parts: string[] = [execName];
  const lowerExec = execName.toLowerCase();
  const rawArgs = argv && argv.length > 1 ? argv.slice(1) : [];

  if (rawArgs.length > 0 && !SHELL_WRAPPER_NAMES.has(lowerExec)) {
    const first = sanitizeDisplayToken(rawArgs[0] ?? "");
    if (first === "-m" && MODULE_FLAG_EXECUTABLES_RE.test(execName)) {
      const mod = sanitizeDisplayToken(rawArgs[1] ?? "");
      if (isSafeModuleToken(mod)) {
        parts.push("-m", mod);
      }
    } else if (isSafeSubcommandToken(first)) {
      parts.push(first);
      const allowSecond = TWO_TOKEN_SUBCOMMANDS.has(first.toLowerCase()) || TWO_TOKEN_RUNNERS.has(lowerExec);
      if (allowSecond && rawArgs.length > 1) {
        const second = sanitizeDisplayToken(rawArgs[1] ?? "");
        if (isSafeSubcommandToken(second)) {
          parts.push(second);
        }
      }
    }
  }

  const label = parts.join(" ").trim();
  if (label.length <= MAX_SUBPROCESS_LABEL_LEN) return label;
  return label.slice(0, MAX_SUBPROCESS_LABEL_LEN).trimEnd();
}

/**
 * Find the longest-running live descendant subprocess under `rootPid` via bounded BFS (max 512 nodes,
 * cycle-safe, never returning `rootPid` itself).
 *
 * - Skips zombie processes (`stat` starting with `"Z"`).
 * - Skips intermediate shell wrappers (`sh`/`bash`/`zsh`/etc.) when they have at least one live non-zombie child;
 *   a leaf shell with no live children remains a candidate.
 * - Selects the candidate with the largest `elapsedSec` (`null` treated as `-1`), tie-breaking by smaller depth
 *   (preferring e.g. `npm test` over its internal child `esbuild`), then smaller `pid`.
 */
export function findLongestRunningDescendant(
  childrenByPpid: ReadonlyMap<number, readonly PsProcessNode[]>,
  rootPid: number,
): BlockingSubprocess | null {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;

  const visited = new Set<number>([rootPid]);
  const queue: Array<{ node: PsProcessNode; depth: number }> = [];
  const enqueue = (node: PsProcessNode, depth: number) => {
    if (!Number.isSafeInteger(node.pid) || node.pid <= 0) return;
    if (visited.has(node.pid) || visited.size > MAX_DESCENDANT_NODES) return;
    visited.add(node.pid);
    queue.push({ node, depth });
  };

  for (const child of childrenByPpid.get(rootPid) ?? []) {
    enqueue(child, 1);
  }

  let best: { node: PsProcessNode; depth: number } | null = null;
  let cursor = 0;
  while (cursor < queue.length) {
    const { node, depth } = queue[cursor++]!;
    if (isZombieStat(node.stat)) continue;

    const children = childrenByPpid.get(node.pid) ?? [];
    let hasLiveChild = false;
    for (const child of children) {
      if (!Number.isSafeInteger(child.pid) || child.pid <= 0) continue;
      if (child.pid !== node.pid && child.pid !== rootPid && !isZombieStat(child.stat)) {
        hasLiveChild = true;
      }
      enqueue(child, depth + 1);
    }

    if (isShellWrapperName(node.comm) && hasLiveChild) {
      continue;
    }

    if (!best) {
      best = { node, depth };
      continue;
    }
    const score = node.elapsedSec ?? -1;
    const bestScore = best.node.elapsedSec ?? -1;
    if (
      score > bestScore ||
      (score === bestScore && (depth < best.depth || (depth === best.depth && node.pid < best.node.pid)))
    ) {
      best = { node, depth };
    }
  }

  if (!best) return null;
  return {
    command: formatSubprocessCommand(best.node.comm, best.node.argv),
    elapsedSec: best.node.elapsedSec,
  };
}

/**
 * Pick the agent process PID from a pane's foreground process snapshot.
 * If the foreground process group leader is a shell and a non-shell process exists in `foreground_processes`,
 * prefer the first non-shell process; otherwise use `foreground_process_group_id` (if > 0) or the first process PID.
 */
export function extractAgentRootPid(
  info: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes"> | null | undefined,
): number | null {
  if (!info) return null;
  const fgPgid =
    typeof info.foreground_process_group_id === "number" &&
    Number.isSafeInteger(info.foreground_process_group_id) &&
    info.foreground_process_group_id > 0
      ? info.foreground_process_group_id
      : null;
  const procs = info.foreground_processes ?? [];

  if (fgPgid !== null) {
    const leader = procs.find((p) => p.pid === fgPgid);
    if (leader && isForegroundShellName(leader.name)) {
      const nonShell = procs.find((p) => Number.isSafeInteger(p.pid) && p.pid > 0 && !isForegroundShellName(p.name));
      if (nonShell) return nonShell.pid;
    }
    return fgPgid;
  }

  const first = procs.find((p) => Number.isSafeInteger(p.pid) && p.pid > 0);
  return first ? first.pid : null;
}

export interface BlockingSubprocessDeps {
  platform?: NodeJS.Platform;
  psTableCache?: PsTableCacheLike;
  readdir?: (path: string) => Promise<string[]>;
  readFile?: (path: string, encoding: "utf8") => Promise<string>;
  now?: () => number;
  clkTck?: number;
}

export type BlockingSubprocessReader = (
  rootPid: number,
  deps?: BlockingSubprocessDeps,
) => Promise<BlockingSubprocess | null>;

let defaultBlockingSubprocessReader: BlockingSubprocessReader | null = null;

/** Sentinel reader used by unit-test setup to skip local blocking-subprocess probes completely. */
export const DISABLED_BLOCKING_SUBPROCESS_READER: BlockingSubprocessReader = async () => null;

/** Override the default blocking-subprocess reader (primarily for deterministic unit tests). Pass `null` to restore. */
export function setDefaultBlockingSubprocessReader(reader: BlockingSubprocessReader | null): void {
  defaultBlockingSubprocessReader = reader;
}

/** True when the default blocking-subprocess reader has been explicitly disabled (test setup). */
export function isDefaultBlockingSubprocessReaderDisabled(): boolean {
  return defaultBlockingSubprocessReader === DISABLED_BLOCKING_SUBPROCESS_READER;
}

interface LinuxSubprocessStat {
  comm: string;
  state: string;
  ppid: number;
  startTimeTicks: number | null;
}

function parseLinuxSubprocessStat(stat: string): LinuxSubprocessStat | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close <= open) return null;
  const comm = stat.slice(open + 1, close);
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  const ppid = Number(fields[1]);
  if (!state || !Number.isSafeInteger(ppid) || ppid < 0) return null;
  const startRaw = fields[19];
  let startTimeTicks: number | null = null;
  if (startRaw !== undefined && /^\d+$/.test(startRaw)) {
    const parsedStart = Number(startRaw);
    if (Number.isSafeInteger(parsedStart) && parsedStart >= 0) {
      startTimeTicks = parsedStart;
    }
  }
  return { comm, state, ppid, startTimeTicks };
}

function parseLinuxCmdline(raw: string): { argv: string[]; cmdline: string } {
  if (!raw) return { argv: [], cmdline: "" };
  const parts = raw.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return { argv: parts, cmdline: parts.join(" ") };
}

function parseLinuxChildPids(raw: string): number[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const pids: number[] = [];
  for (const token of trimmed.split(/\s+/)) {
    if (!/^\d+$/.test(token)) continue;
    const pid = Number(token);
    if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

function isMissingProcFile(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

async function readLinuxTaskChildren(
  pid: number,
  readFileFn: (path: string, encoding: "utf8") => Promise<string>,
  readdirFn: (path: string) => Promise<string[]>,
  nowFn: () => number,
  deadline: number,
): Promise<{ children: number[]; missing: boolean; incomplete: boolean }> {
  let mainRaw: string;
  try {
    mainRaw = await readFileFn(`/proc/${pid}/task/${pid}/children`, "utf8");
  } catch (err) {
    if (isMissingProcFile(err)) return { children: [], missing: true, incomplete: false };
    return { children: [], missing: false, incomplete: true };
  }
  if (nowFn() > deadline) return { children: [], missing: false, incomplete: true };

  const childPids = new Set<number>(parseLinuxChildPids(mainRaw));
  const mainTid = String(pid);
  let tids: string[];
  try {
    tids = await readdirFn(`/proc/${pid}/task`);
  } catch (err) {
    if (isMissingProcFile(err)) return { children: [...childPids], missing: false, incomplete: false };
    return { children: [...childPids], missing: false, incomplete: true };
  }

  const extraTids = tids.filter((tid) => tid !== mainTid && /^\d+$/.test(tid));
  for (let i = 0; i < extraTids.length; i += LINUX_PROC_CONCURRENCY) {
    if (nowFn() > deadline) return { children: [...childPids], missing: false, incomplete: true };
    const batch = extraTids.slice(i, i + LINUX_PROC_CONCURRENCY);
    const results = await Promise.all(
      batch.map((tid) => readFileFn(`/proc/${pid}/task/${tid}/children`, "utf8").catch(() => "")),
    );
    for (const raw of results) {
      for (const childPid of parseLinuxChildPids(raw)) {
        childPids.add(childPid);
      }
    }
  }
  return { children: [...childPids], missing: false, incomplete: false };
}

async function scanLinuxProcFallback(
  rootPid: number,
  uptimeSec: number | null,
  clkTck: number,
  readFileFn: (path: string, encoding: "utf8") => Promise<string>,
  readdirFn: (path: string) => Promise<string[]>,
  nowFn: () => number,
  deadline: number,
): Promise<BlockingSubprocess | null> {
  let entries: string[];
  try {
    entries = await readdirFn("/proc");
  } catch {
    return null;
  }
  const pids = entries.filter((name) => /^\d+$/.test(name));
  const rawByPpid = new Map<number, Array<{ pid: number; stat: LinuxSubprocessStat }>>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pids.length) {
      if (nowFn() > deadline) return;
      const name = pids[next++]!;
      const pid = Number(name);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      let statRaw: string;
      try {
        statRaw = await readFileFn(`/proc/${name}/stat`, "utf8");
      } catch {
        continue;
      }
      const parsed = parseLinuxSubprocessStat(statRaw);
      if (!parsed) continue;
      const siblings = rawByPpid.get(parsed.ppid);
      if (siblings) siblings.push({ pid, stat: parsed });
      else rawByPpid.set(parsed.ppid, [{ pid, stat: parsed }]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LINUX_PROC_CONCURRENCY, pids.length) }, worker));

  const rootChildren = rawByPpid.get(rootPid);
  if (!rootChildren || rootChildren.length === 0) return null;

  // Read `/proc/<pid>/cmdline` only for descendants of `rootPid` (bounded by MAX_DESCENDANT_NODES and deadline).
  const visited = new Set<number>([rootPid]);
  const subtree: Array<{ pid: number; stat: LinuxSubprocessStat }> = [];
  const enqueue = (item: { pid: number; stat: LinuxSubprocessStat }) => {
    if (visited.has(item.pid) || visited.size > MAX_DESCENDANT_NODES) return;
    visited.add(item.pid);
    subtree.push(item);
  };
  for (const child of rootChildren) enqueue(child);
  for (let i = 0; i < subtree.length; i++) {
    const current = subtree[i]!;
    if (isZombieStat(current.stat.state)) continue;
    for (const child of rawByPpid.get(current.pid) ?? []) enqueue(child);
  }

  const childrenByPpid = new Map<number, PsProcessNode[]>();
  for (let i = 0; i < subtree.length; i += LINUX_PROC_CONCURRENCY) {
    if (nowFn() > deadline) break;
    const batch = subtree.slice(i, i + LINUX_PROC_CONCURRENCY);
    const nodes = await Promise.all(
      batch.map(async ({ pid, stat }): Promise<PsProcessNode> => {
        const cmdlineRaw = await readFileFn(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
        const parsedCmd = parseLinuxCmdline(cmdlineRaw);
        const argv = parsedCmd.argv.length > 0 ? parsedCmd.argv : [stat.comm];
        const cmdline = parsedCmd.cmdline || stat.comm;
        const elapsedSec =
          uptimeSec !== null && stat.startTimeTicks !== null
            ? Math.max(0, Math.floor(uptimeSec - stat.startTimeTicks / clkTck))
            : null;
        return {
          pid,
          ppid: stat.ppid,
          stat: stat.state,
          elapsedSec: elapsedSec !== null && Number.isSafeInteger(elapsedSec) ? elapsedSec : null,
          comm: stat.comm,
          argv,
          cmdline,
        };
      }),
    );
    for (const node of nodes) {
      const siblings = childrenByPpid.get(node.ppid);
      if (siblings) siblings.push(node);
      else childrenByPpid.set(node.ppid, [node]);
    }
  }
  return findLongestRunningDescendant(childrenByPpid, rootPid);
}

async function readLinuxBlockingSubprocess(
  rootPid: number,
  deps: BlockingSubprocessDeps,
): Promise<BlockingSubprocess | null> {
  const readFileFn = deps.readFile ?? ((path, encoding) => readFile(path, encoding));
  const readdirFn = deps.readdir ?? ((path) => readdir(path));
  const nowFn = deps.now ?? monotonicNow;
  const clkTck = deps.clkTck && deps.clkTck > 0 ? deps.clkTck : DEFAULT_LINUX_CLK_TCK;
  const deadline = nowFn() + LINUX_PROC_DEADLINE_MS;

  let uptimeSec: number | null = null;
  try {
    const rawUptime = await readFileFn("/proc/uptime", "utf8");
    const parsed = Number.parseFloat(rawUptime.trim().split(/\s+/)[0] ?? "");
    if (Number.isFinite(parsed) && parsed >= 0) uptimeSec = parsed;
  } catch {
    // Uptime unavailable: leave elapsedSec null so command label can still be returned.
  }

  const rootRes = await readLinuxTaskChildren(rootPid, readFileFn, readdirFn, nowFn, deadline);
  if (rootRes.missing || rootRes.incomplete) {
    return scanLinuxProcFallback(rootPid, uptimeSec, clkTck, readFileFn, readdirFn, nowFn, deadline);
  }
  if (rootRes.children.length === 0) return null;

  const visited = new Set<number>([rootPid]);
  const queue: number[] = [];
  const enqueue = (pid: number) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    if (visited.has(pid) || visited.size > MAX_DESCENDANT_NODES) return;
    visited.add(pid);
    queue.push(pid);
  };
  for (const childPid of rootRes.children) enqueue(childPid);

  const childrenByPpid = new Map<number, PsProcessNode[]>();
  let cursor = 0;
  while (cursor < queue.length) {
    if (nowFn() > deadline) break;
    const batch = queue.slice(cursor, cursor + LINUX_PROC_CONCURRENCY);
    cursor += batch.length;
    const results = await Promise.all(
      batch.map(async (pid) => {
        let statRaw: string;
        try {
          statRaw = await readFileFn(`/proc/${pid}/stat`, "utf8");
        } catch {
          return null;
        }
        const stat = parseLinuxSubprocessStat(statRaw);
        if (!stat) return null;
        const [cmdlineRaw, childRes] = await Promise.all([
          readFileFn(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
          isZombieStat(stat.state)
            ? Promise.resolve({ children: [] as number[], missing: false, incomplete: false })
            : readLinuxTaskChildren(pid, readFileFn, readdirFn, nowFn, deadline),
        ]);
        const parsedCmd = parseLinuxCmdline(cmdlineRaw);
        const argv = parsedCmd.argv.length > 0 ? parsedCmd.argv : [stat.comm];
        const cmdline = parsedCmd.cmdline || stat.comm;
        const elapsedSec =
          uptimeSec !== null && stat.startTimeTicks !== null
            ? Math.max(0, Math.floor(uptimeSec - stat.startTimeTicks / clkTck))
            : null;
        const node: PsProcessNode = {
          pid,
          ppid: stat.ppid,
          stat: stat.state,
          elapsedSec: elapsedSec !== null && Number.isSafeInteger(elapsedSec) ? elapsedSec : null,
          comm: stat.comm,
          argv,
          cmdline,
        };
        return { node, children: childRes.children };
      }),
    );
    for (const res of results) {
      if (!res) continue;
      const siblings = childrenByPpid.get(res.node.ppid);
      if (siblings) siblings.push(res.node);
      else childrenByPpid.set(res.node.ppid, [res.node]);
      for (const childPid of res.children) enqueue(childPid);
    }
  }

  return findLongestRunningDescendant(childrenByPpid, rootPid);
}

/**
 * Resolve the longest-running descendant subprocess under a local agent PID (display-only, never throws):
 * - macOS/BSD: reuses `sharedPsTableCache.get()` (zero extra subprocesses).
 * - Linux: walks `/proc/<pid>/task/<tid>/children` (O(subtree), zero subprocesses, bounded by 512 nodes & 2s deadline),
 *   falling back to scanning `/proc` pids once when `task/<pid>/children` is unavailable.
 * - Windows: returns `null`.
 */
export async function readLocalBlockingSubprocess(
  rootPid: number,
  deps?: BlockingSubprocessDeps,
): Promise<BlockingSubprocess | null> {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;
  if (deps === undefined && defaultBlockingSubprocessReader !== null) {
    try {
      return await defaultBlockingSubprocessReader(rootPid);
    } catch {
      return null;
    }
  }
  const effectiveDeps = deps ?? {};
  const platform = effectiveDeps.platform ?? process.platform;
  if (platform === "win32") return null;

  try {
    if (platform === "linux") {
      return await readLinuxBlockingSubprocess(rootPid, effectiveDeps);
    }
    const cache = effectiveDeps.psTableCache ?? sharedPsTableCache;
    const { table } = await cache.get();
    if (!table) return null;
    return findLongestRunningDescendant(table.childrenByPpid, rootPid);
  } catch {
    return null;
  }
}
